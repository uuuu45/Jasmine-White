use serde::{Deserialize, Serialize};
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    io,
    path::{Path, PathBuf},
};

use crate::{
    experiment::{
        directory_exists, is_link, publish_export, stage_name, LEGACY_PREPROCESSED_STAGE,
        PIVLAB_STAGE, PREPROCESSED_FOLDER,
    },
    piv_checkpoint::lock_job,
    pivlab::{job_id, JobDirectory, Settings},
};

const MANIFEST: &str = "preprocessing.json";
const READY: &str = "images-ready";
const REUSED: &str = "images-reused";

#[derive(Serialize, Deserialize)]
struct Manifest {
    version: u32,
    run: String,
    signature: String,
    frames: usize,
}

pub(crate) struct PreparedImages {
    stage: PathBuf,
    pub(crate) directory: PathBuf,
    manifest: Manifest,
    background_groups: usize,
    pub(crate) reused: bool,
}

impl PreparedImages {
    pub(crate) fn open(
        case: &Path, raw: &Path, names: &[String], settings: &Settings, geometry: Option<&Path>, legacy: Option<&[u8]>,
        directory: PathBuf, run: &str, frames: usize, reuse: bool,
    ) -> Result<Self, String> {
        let legacy_stage = case.join(LEGACY_PREPROCESSED_STAGE);
        let stage = if directory_exists(&legacy_stage)? {
            legacy_stage
        } else {
            let pivlab = case.join(stage_name(case, PIVLAB_STAGE.0, PIVLAB_STAGE.1)?);
            ensure_directory(&pivlab)?;
            let stage = pivlab.join(PREPROCESSED_FOLDER);
            ensure_directory(&stage)?;
            stage
        };
        let background_groups = match (settings.background.as_str(), settings.pairing.as_str()) {
            ("off", _) => 0,
            (_, "pairwise") => 2,
            _ => 1,
        };
        let mut digest = DefaultHasher::new();
        serde_json::to_string(settings).map_err(|error| error.to_string())?.hash(&mut digest);
        legacy.hash(&mut digest);
        if let Some(geometry) = geometry {
            fs::read(geometry).map_err(|error| error.to_string())?.hash(&mut digest);
        }
        for name in names {
            let path = raw.join(name);
            let meta = fs::symlink_metadata(&path).map_err(|error| format!("无法检查 {}：{error}", path.display()))?;
            if !meta.is_file() || is_link(&meta) { return Err("原图路径发生变化，请刷新工况。".into()); }
            (name, meta.len(), meta.modified().map_err(|error| error.to_string())?).hash(&mut digest);
        }
        let mut cache = Self {
            stage, directory, background_groups, reused: false,
            manifest: Manifest { version: 1, run: run.into(), signature: format!("{:016x}", digest.finish()), frames },
        };
        if directory_exists(&cache.directory)? {
            cache.reused = cache.directory.join(REUSED).is_file();
            return Ok(cache);
        }

        let published = cache.stage.join("matlab");
        if directory_exists(&published)? {
            let _lock = lock_job(&cache.stage, true)?;
            if !directory_exists(&published)? {
                ensure_directory(&cache.directory)?;
                return Ok(cache);
            }
            if reuse {
                let reuse_error = |detail: String| format!("无法复用 MATLAB 预处理图片：{detail} 可选择「删除旧图并重新预处理」。");
                let old = read_manifest(&published).map_err(reuse_error)?;
                if old.version != cache.manifest.version || old.signature != cache.manifest.signature || old.frames < frames {
                    return Err(reuse_error("已保存的序列与当前原图、参数或帧数不匹配。".into()));
                }
                let parent = cache.directory.parent().ok_or("任务目录无效。")?;
                let staging = JobDirectory::create(parent, &format!(".prepared-{}", job_id()?))?;
                cache.copy_pixels(&published, &staging.0).map_err(reuse_error)?;
                fs::write(staging.0.join(REUSED), []).map_err(|error| error.to_string())?;
                publish_export(&staging.0, &cache.directory).map_err(|error| format!("无法载入预处理图片：{error}"))?;
                cache.reused = true;
                return Ok(cache);
            }
            remove_published(&published)?;
        }
        ensure_directory(&cache.directory)?;
        Ok(cache)
    }

    pub(crate) fn publish(&self) -> Result<bool, String> {
        if self.reused || !self.directory.join(READY).is_file() { return Ok(false); }
        let published = self.stage.join("matlab");
        if directory_exists(&published)? && read_manifest(&published)?.run == self.manifest.run { return Ok(false); }
        let _lock = lock_job(&self.stage, true)?;
        if directory_exists(&published)? {
            if read_manifest(&published)?.run == self.manifest.run { return Ok(false); }
            return Err("此工况已有另一任务保存的 MATLAB 预处理图片。".into());
        }
        let staging = JobDirectory::create(&self.stage, &format!(".images-{}", job_id()?))?;
        let images = staging.0.join("frames");
        ensure_directory(&images)?;
        self.copy_pixels(&self.directory, &staging.0)?;
        let source = self.directory.join("frames");
        if !directory_exists(&source)? { return Err("缺少 MATLAB 预处理输出目录。".into()); }
        for index in 1..=self.manifest.frames {
            let name = format!("{index:08}.png");
            keep_file(&source.join(&name), &images.join(name))?;
        }
        let manifest = serde_json::to_vec(&self.manifest).map_err(|error| error.to_string())?;
        fs::write(staging.0.join(MANIFEST), manifest).map_err(|error| error.to_string())?;
        publish_export(&staging.0, &published).map_err(|error| format!("无法发布 MATLAB 预处理图片：{error}"))?;
        Ok(true)
    }

    pub(crate) fn ready(&self) -> bool {
        self.reused || self.directory.join(READY).is_file()
    }

    fn copy_pixels(&self, source: &Path, target: &Path) -> Result<(), String> {
        for name in (1..=self.manifest.frames).map(|index| format!("{index:08}.pixels"))
            .chain((0..self.background_groups).map(|index| format!("background-{index}.pixels")))
        {
            keep_file(&source.join(&name), &target.join(name))?;
        }
        Ok(())
    }
}

fn ensure_directory(path: &Path) -> Result<(), String> {
    if !directory_exists(path)? {
        match fs::create_dir(path) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && directory_exists(path)? => (),
            Err(error) => return Err(format!("无法创建 {}：{error}", path.display())),
        }
    }
    Ok(())
}

fn read_manifest(directory: &Path) -> Result<Manifest, String> {
    let path = directory.join(MANIFEST);
    let invalid = || format!("无法识别工作站生成的预处理序列：{}", directory.display());
    if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file() && !is_link(&meta) && meta.len() < 4096) {
        return Err(invalid());
    }
    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    serde_json::from_reader(file).map_err(|_| invalid())
}

fn remove_published(directory: &Path) -> Result<(), String> {
    let remove_error = |error| format!("无法删除旧预处理图片：{error}");
    if dunce::canonicalize(directory).map_err(remove_error)? != directory {
        return Err("预处理目录路径已变化。".into());
    }
    let contains_only = |folder: &Path, accepts: fn(&str, &fs::Metadata) -> bool| -> Result<(), String> {
        for entry in fs::read_dir(folder).map_err(remove_error)? {
            let entry = entry.map_err(remove_error)?;
            let meta = fs::symlink_metadata(entry.path()).map_err(remove_error)?;
            if is_link(&meta) || !entry.file_name().to_str().is_some_and(|name| accepts(name, &meta)) {
                return Err(format!("预处理目录含有其他文件或链接：{}", entry.path().display()));
            }
        }
        Ok(())
    };
    fn frame_name(name: &str, suffix: &str) -> bool {
        name.strip_suffix(suffix).is_some_and(|index| index.len() == 8 && index.bytes().all(|byte| byte.is_ascii_digit()))
    }
    contains_only(directory, |name, meta| {
        if name == "frames" { return meta.is_dir(); }
        meta.is_file() && (matches!(name, MANIFEST | "background-0.pixels" | "background-1.pixels") || frame_name(name, ".pixels"))
    })?;
    let frames = directory.join("frames");
    if directory_exists(&frames)? {
        contains_only(&frames, |name, meta| meta.is_file() && frame_name(name, ".png"))?;
    }
    fs::remove_dir_all(directory).map_err(remove_error)
}

fn keep_file(source: &Path, target: &Path) -> Result<(), String> {
    let valid = fs::symlink_metadata(source).is_ok_and(|meta| meta.is_file() && !is_link(&meta) && meta.len() > 0);
    if !valid { return Err(format!("缺少完整的预处理文件：{}", source.display())); }
    fs::hard_link(source, target).or_else(|_| fs::copy(source, target).map(|_| ()))
        .map_err(|error| format!("无法保存 {}：{error}", target.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishes_only_complete_images_then_reuses_or_regenerates_the_case_cache() -> Result<(), String> {
        for (existing_stage, published_stage) in [
            (None, "01_pivlab/preprocessed"),
            (Some("01__pivlab"), "01__pivlab/preprocessed"),
            (Some("01_preprocessed"), "01_preprocessed"),
        ] {
            verify_cache_lifecycle(existing_stage, published_stage)?;
        }
        Ok(())
    }

    fn verify_cache_lifecycle(existing_stage: Option<&str>, published_stage: &str) -> Result<(), String> {
        let case = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-prepared-{}", job_id()?))?;
        let raw = case.0.join("00_raw");
        ensure_directory(&raw)?;
        if let Some(stage) = existing_stage {
            ensure_directory(&case.0.join(stage))?;
        }
        let names: Vec<_> = (1..=3).map(|index| format!("{index}.tif")).collect();
        for name in &names {
            fs::write(raw.join(name), b"raw").map_err(|error| error.to_string())?;
        }
        let mut settings: Settings = serde_json::from_value(serde_json::json!({
            "pairing": "pairwise", "background": "mean", "autoContrast": false,
            "clahe": false, "claheSize": 64, "highpass": false, "highpassSize": 15,
            "wiener": false, "wienerSize": 3,
        })).map_err(|error| error.to_string())?;
        let cache = PreparedImages::open(&case.0, &raw, &names, &settings, None, None, case.0.join("first"), "first", 2, true)?;
        let published = case.0.join(published_stage).join("matlab");
        assert!(!cache.publish()?);
        assert!(!published.exists());
        ensure_directory(&cache.directory.join("frames"))?;
        for name in ["00000001.pixels", "00000002.pixels", "background-0.pixels", "background-1.pixels",
            "frames/00000001.png", "frames/00000002.png", READY]
        {
            fs::write(cache.directory.join(name), b"data").map_err(|error| error.to_string())?;
        }
        assert!(cache.publish()?);
        assert!(published.join("frames/00000002.png").is_file());
        if existing_stage != Some("01_preprocessed") {
            assert!(!case.0.join("01_preprocessed").exists());
        }
        assert!(!cache.publish()?);
        let reuse = PreparedImages::open(&case.0, &raw, &names, &settings, None, None, case.0.join("second"), "second", 2, true)?;
        assert!(reuse.ready() && reuse.reused);
        assert!(reuse.directory.join("background-1.pixels").is_file());
        assert!(reuse.directory.join("00000002.pixels").is_file());
        settings.clahe = true;
        let next = case.0.join("third");
        assert!(PreparedImages::open(&case.0, &raw, &names, &settings, None, None, next.clone(), "third", 2, true).is_err());
        assert!(published.join("frames/00000002.png").is_file());
        fs::write(published.join(MANIFEST), b"damaged").map_err(|error| error.to_string())?;
        let manual = published.join("notes.txt");
        fs::write(&manual, b"keep").map_err(|error| error.to_string())?;
        assert!(PreparedImages::open(&case.0, &raw, &names, &settings, None, None, next.clone(), "third", 2, false).is_err());
        assert!(manual.is_file());
        fs::remove_file(manual).map_err(|error| error.to_string())?;
        let regenerate = PreparedImages::open(&case.0, &raw, &names, &settings, None, None, next, "third", 2, false)?;
        assert!(!regenerate.ready());
        assert!(!published.exists());
        assert!(reuse.directory.join("00000002.pixels").is_file());
        assert!(raw.join(&names[0]).is_file());
        Ok(())
    }
}
