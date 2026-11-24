use serde_json::json;
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::Mutex,
};

use crate::{
    conditions::{image_names, raw_directory},
    experiment::{directory_exists, is_link, stage_name, STAGES},
    mask_editor::native_geometry,
    piv_batch::{run_matlab_reporting, stage_matlab_batch, validate_matlab_summary, Progress},
    piv_checkpoint::{batch_id, lock_job},
    piv_dat::{self, Engine, RunEngines},
    pivlab::{job_id, JobDirectory, Settings},
    pivlab_calculation::{effective_calculation, Calculation},
    pivlab_config::batch_roi,
};

const CACHE_DIR: &str = "tecplot_preview";
const MAX_PAIRS: usize = 10;
pub(crate) static PREVIEW_JOB: Mutex<()> = Mutex::new(());

fn image_count(available: usize, stride: usize) -> usize {
    let ceiling = 2 + (MAX_PAIRS - 1) * stride;
    available.min(ceiling) / stride * stride
}

fn analysis_stage(case: &Path) -> Result<PathBuf, String> {
    Ok(case.join(stage_name(case, STAGES[1].0, STAGES[1].1)?))
}

pub(crate) fn has_cache(case: &Path) -> Result<bool, String> {
    let cache = analysis_stage(case)?.join(CACHE_DIR);
    if !directory_exists(&cache)? { return Ok(false); }
    Ok(fs::read_dir(cache).map_err(|error| error.to_string())?.any(|entry| {
        entry.is_ok_and(|entry| entry.file_name().to_string_lossy().starts_with("preview-"))
    }))
}

struct Preview {
    root: PathBuf,
    cache: PathBuf,
    destination: PathBuf,
    names: Vec<String>,
    files: Vec<PathBuf>,
    stride: usize,
    calculation: Calculation,
    legacy: Option<Vec<u8>>,
    geometry: Option<PathBuf>,
}

impl Preview {
    fn read(root: &str, case: &str, settings: &Settings) -> Result<Self, String> {
        settings.validate()?;
        let raw = raw_directory(root, case)?;
        let folder = raw.parent().ok_or("无法读取工况目录。")?;
        let cache = analysis_stage(folder)?.join(CACHE_DIR);
        let available = image_names(root, case)?;
        let stride = if settings.pairing == "pairwise" { 2 } else { 1 };
        let count = image_count(available.len(), stride);
        if count < 2 { return Err("至少需要一对原图才能生成预览 DAT。".into()); }
        let sources = if settings.background == "off" { &available[..count] } else { &available[..] };
        let files: Vec<_> = sources.iter().map(|name| raw.join(name)).collect();
        let calculation = effective_calculation(root, case)?.settings;
        let geometry = native_geometry(root, case)?;
        let legacy = if geometry.is_none() { batch_roi(root, case)? } else { None };
        let mut signature = DefaultHasher::new();
        "matlab-tecplot-preview-v1".hash(&mut signature);
        count.hash(&mut signature);
        json!([settings, &calculation]).to_string().hash(&mut signature);
        legacy.hash(&mut signature);
        if let Some(path) = &geometry {
            fs::read(path).map_err(|error| error.to_string())?.hash(&mut signature);
        }
        for file in &files {
            let meta = fs::symlink_metadata(file).map_err(|error| error.to_string())?;
            if !meta.is_file() || is_link(&meta) { return Err("预览原图已移除或不是普通文件。".into()); }
            (file.file_name(), meta.len(), meta.modified().map_err(|error| error.to_string())?).hash(&mut signature);
        }
        let destination = cache.join(format!("preview-{:016x}", signature.finish()));
        Ok(Self { root: raw, cache, destination, names: available[..count].to_vec(),
            files, stride, calculation, legacy, geometry })
    }

    fn complete(&self) -> Result<bool, String> {
        if !directory_exists(&self.cache)? || !directory_exists(&self.destination)?
            || piv_dat::published_marker(&self.destination)?.is_none()
        {
            return Ok(false);
        }
        let pairs = (self.names.len() - 2) / self.stride + 1;
        Ok((1..=pairs).all(|frame| {
            fs::symlink_metadata(self.destination.join(format!("PIVlab_{frame:04}.dat")))
                .is_ok_and(|meta| meta.is_file() && !is_link(&meta) && meta.len() > 0)
        }))
    }
}

pub(crate) fn cached(root: &str, case: &str, settings: &Settings) -> Result<Option<PathBuf>, String> {
    let preview = Preview::read(root, case, settings)?;
    Ok(preview.complete()?.then_some(preview.destination))
}

pub(crate) fn generate(
    root: &str, case: &str, settings: &Settings, validate: impl Fn(&Path) -> bool, mut report: impl FnMut(Progress),
) -> Result<PathBuf, String> {
    let preview = Preview::read(root, case, settings)?;
    let stage = preview.cache.parent().ok_or("无法读取 PIVlab 阶段目录。")?;
    for path in [stage, &preview.cache] {
        if !directory_exists(path)? { fs::create_dir(path).map_err(|error| error.to_string())?; }
    }
    let _lock = lock_job(&preview.cache, true)?;
    if preview.complete().unwrap_or(false) && validate(&preview.destination) { return Ok(preview.destination); }

    let job = JobDirectory::create(&preview.cache, &format!(".work-{}", job_id()?))?;
    stage_matlab_batch(&job.0, settings, preview.legacy.as_deref(), preview.geometry.as_deref())?;
    let request = json!({
        "files": preview.files, "sourceDirectory": preview.root, "destination": job.0,
        "hasRoi": preview.legacy.is_some(), "nativeGeometry": preview.geometry.is_some(),
        "analysis": preview.calculation, "analysisImages": preview.names.len(), "preprocessing": settings,
        "tecplotPreview": true, "validationWorkers": 1,
    });
    run_matlab_reporting(&job.0, &request, &mut report)?;
    validate_matlab_summary(&job.0, preview.names.len(), preview.stride)?;
    if Preview::read(root, case, settings)?.destination != preview.destination {
        return Err("原图或 PIV 配置在计算期间发生变化，请重新生成预览 DAT。".into());
    }
    let engines = RunEngines { preprocessing: Engine::Matlab, vectors: Engine::Matlab };
    let staged = piv_dat::export(&job.0, &job.0.join("dat"), &batch_id(None)?, &preview.names, preview.stride,
        None, engines, |done, total| report(Progress::new("export", done, total)))?.ok_or("未生成预览 DAT。")?;
    if directory_exists(&preview.destination)? {
        fs::rename(&preview.destination, preview.cache.join(format!("invalid-{}", job_id()?)))
            .map_err(|error| error.to_string())?;
    }
    fs::rename(staged, &preview.destination).map_err(|error| error.to_string())?;
    Ok(preview.destination)
}

#[cfg(test)]
mod tests {
    use super::image_count;

    #[test]
    fn preview_calculates_up_to_ten_pairs_for_each_pairing_mode() {
        assert_eq!(image_count(200, 1), 11);
        assert_eq!(image_count(200, 2), 20);
        assert_eq!(image_count(5, 1), 5);
        assert_eq!(image_count(5, 2), 4);
        assert!(image_count(1, 1) < 2);
        assert!(image_count(1, 2) < 2);
    }
}
