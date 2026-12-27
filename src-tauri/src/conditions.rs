use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, ImageReader, Limits};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    io::{Cursor, Read},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};
use walkdir::{DirEntry, WalkDir};

use crate::experiment::{
    directory_exists, is_link, is_shared_experiment_folder, pod_stage_name, read_case_capture_rates, stage_name,
    write_case_capture_rate, ANALYSIS_STAGES, LEGACY_POD_STAGE, LEGACY_PREPROCESSED_STAGE, RESULTS_STAGE, STAGES,
    TECPLOT_STAGE,
};

const RAW: &str = "00_raw";
pub(crate) const RAW_SOURCE_FILE: &str = "00_raw_source.json";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RawSourcePointer {
    pub(crate) version: u32,
    pub(crate) path: String,
    #[serde(default = "default_read_only")]
    pub(crate) read_only: bool,
}

fn default_read_only() -> bool { true }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Condition {
    name: String,
    path: String,
    raw_path: String,
    external_raw: bool,
    frames: usize,
    capture_fps: Option<f64>,
    dat: usize,
    png: usize,
    pod: Option<PodSummary>,
    formats: BTreeSet<String>,
    sample: Option<String>,
    modified: Option<u64>,
    status: &'static str,
    problem: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PodSummary {
    frames: usize,
    modes: usize,
}

#[derive(Deserialize)]
struct PodManifest {
    schema_version: u32,
    algorithm: String,
    status: String,
    frame_count: usize,
    modes_kept: usize,
}

#[derive(Serialize)]
pub struct ConditionsSnapshot {
    root: String,
    name: String,
    cases: Vec<Condition>,
    #[serde(rename = "captureFpsProblem")]
    capture_fps_problem: Option<String>,
}

pub(crate) fn experiment_root(value: &str) -> Result<PathBuf, String> {
    let path = Path::new(value.trim().trim_matches('"').trim());
    if !path.is_absolute() {
        return Err("请填写实验目录的绝对路径。".into());
    }
    let root = dunce::canonicalize(path)
        .map_err(|error| format!("无法读取实验目录 {}：{error}", path.display()))?;
    if !directory_exists(&root)? {
        return Err(format!("实验目录不存在：{}", root.display()));
    }
    Ok(root)
}

fn digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn digits_or_hundredths(value: &str) -> bool {
    match value.split_once('.') {
        Some((whole, fraction)) => digits(whole) && fraction.len() <= 2 && digits(fraction),
        None => digits(value),
    }
}

fn has_case_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let parts: Vec<_> = name.split('_').collect();
    match parts.as_slice() {
        [mode, power] => matches!(*mode, "gain" | "nogain") && digits_or_hundredths(power),
        [angle, mode, power, group] => {
            matches!(*mode, "gain" | "nogain")
                && angle.strip_prefix('d').is_some_and(digits_or_hundredths)
                && power.strip_prefix('v').is_some_and(digits_or_hundredths)
                && group.strip_prefix('r').is_some_and(digits)
        }
        _ => false,
    }
}

fn is_case(path: &Path, name: &str) -> bool {
    !is_shared_experiment_folder(name)
        && !name.starts_with('.')
        && (has_case_name(name)
            || fs::symlink_metadata(path.join(RAW_SOURCE_FILE)).is_ok()
            || STAGES.iter()
                .flat_map(|(stage, aliases)| std::iter::once(*stage).chain(aliases.iter().copied()))
                .chain([LEGACY_PREPROCESSED_STAGE, LEGACY_POD_STAGE])
                .chain(ANALYSIS_STAGES.iter().copied())
                .any(|stage| fs::symlink_metadata(path.join(stage)).is_ok()))
}

fn child(root: &Path, name: &str) -> Result<PathBuf, String> {
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(part)), None) if part == name => Ok(root.join(part)),
        _ => Err("工况名称无效。".into()),
    }
}

pub(crate) fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

pub(crate) fn is_raw_image(extension: &str) -> bool {
    matches!(extension, "tif" | "tiff" | "png" | "jpg" | "jpeg" | "bmp")
}

pub(crate) fn scan_files(
    root: &Path,
    skip_directory: impl Fn(&Path) -> bool,
    mut count: impl FnMut(&DirEntry),
) -> Result<(), String> {
    if !directory_exists(root)? {
        return Ok(());
    }
    let mut walker = WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry) = walker.next() {
        let entry = entry.map_err(|error| format!("读取 {} 失败：{error}", root.display()))?;
        let metadata = entry
            .metadata()
            .map_err(|error| format!("无法读取 {}：{error}", entry.path().display()))?;
        if is_link(&metadata) || (metadata.is_dir() && skip_directory(entry.path())) {
            if metadata.is_dir() {
                walker.skip_current_dir();
            }
        } else if metadata.is_file() {
            count(&entry);
        }
    }
    Ok(())
}

fn published_pngs(root: &Path) -> Result<usize, String> {
    if !directory_exists(root)? {
        return Ok(0);
    }
    let mut render_copies = HashSet::new();
    for entry in
        fs::read_dir(root).map_err(|error| format!("无法读取 {}：{error}", root.display()))?
    {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry.file_name().to_string_lossy().starts_with("时均")
            || !fs::symlink_metadata(entry.path())
                .is_ok_and(|meta| meta.is_dir() && !is_link(&meta))
        {
            continue;
        }
        let manifest = entry.path().join("设置与来源.json");
        if !fs::symlink_metadata(&manifest).is_ok_and(|meta| meta.is_file() && !is_link(&meta)) {
            continue;
        }
        if let Ok(file) = fs::File::open(manifest) {
            if let Ok(document) =
                serde_json::from_reader::<_, serde_json::Value>(file.take(4 * 1024 * 1024))
            {
                if let Some(images) = document.get("images").and_then(|images| images.as_array()) {
                    for path in images
                        .iter()
                        .filter_map(|image| image.get("source").and_then(|source| source.as_str()))
                    {
                        render_copies.insert(PathBuf::from(path));
                    }
                }
            }
        }
    }

    let mut total = 0;
    scan_files(
        root,
        |path| {
            if path == root {
                return false;
            }
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            let parent = path.parent().unwrap_or(root);
            let parent_name = parent.file_name().unwrap_or_default().to_string_lossy();
            name.starts_with('.')
                || crate::tecplot_batch::render_pending(path)
                || (name == "data"
                    && parent.parent() == Some(root)
                    && (parent_name == "mean" || parent_name.starts_with("mean_first_")))
        },
        |file| {
            if extension(file.path()) == "png" && !render_copies.contains(file.path()) {
                total += 1;
            }
        },
    )?;
    Ok(total)
}

pub(crate) fn external_raw_path(case: &Path) -> Result<Option<PathBuf>, String> {
    let pointer_path = case.join(RAW_SOURCE_FILE);
    let meta = match fs::symlink_metadata(&pointer_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("无法读取原图挂载配置：{error}")),
    };
    if !meta.is_file() || is_link(&meta) || meta.len() > 16 * 1024 {
        return Err(format!("原图挂载配置无效：{}", pointer_path.display()));
    }
    let pointer: RawSourcePointer = serde_json::from_slice(
        &fs::read(&pointer_path).map_err(|error| format!("无法读取原图挂载配置：{error}"))?,
    )
    .map_err(|error| format!("原图挂载配置格式错误：{error}"))?;
    let target = PathBuf::from(pointer.path.trim());
    if !target.is_absolute() {
        return Err("外部原图挂载路径必须是绝对路径。".into());
    }
    let resolved = dunce::canonicalize(&target)
        .map_err(|error| format!("找不到外部原图目录 {}：{error}", target.display()))?;
    if !directory_exists(&resolved)? {
        return Err(format!("外部原图目录不存在或不是普通目录：{}", resolved.display()));
    }
    Ok(Some(resolved))
}

pub(crate) fn resolve_raw_directory(case: &Path) -> Result<(PathBuf, bool), String> {
    if let Some(external) = external_raw_path(case)? {
        Ok((external, true))
    } else {
        Ok((case.join(RAW), false))
    }
}

fn inspect_case(case: &Path, name: String) -> Condition {
    let resolved_raw = resolve_raw_directory(case);
    let (raw_display, external_raw) = match &resolved_raw {
        Ok((path, external)) => (path.display().to_string(), *external),
        Err(_) => (case.join(RAW).display().to_string(), case.join(RAW_SOURCE_FILE).is_file()),
    };
    let mut row = Condition {
        name,
        path: case.display().to_string(),
        raw_path: raw_display,
        external_raw,
        frames: 0,
        capture_fps: None,
        dat: 0,
        png: 0,
        pod: inspect_pod(case),
        formats: BTreeSet::new(),
        sample: None,
        modified: fs::metadata(case)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|date| date.duration_since(UNIX_EPOCH).ok())
            .map(|elapsed| elapsed.as_secs()),
        status: "empty",
        problem: None,
    };
    let counts = (|| {
        let (raw, _) = resolved_raw?;
        scan_files(
            &raw,
            |_| false,
            |file| {
                let ext = extension(file.path());
                if is_raw_image(&ext) {
                    row.frames += 1;
                    row.formats.insert(ext.to_ascii_uppercase());
                    if row.sample.is_none() {
                        row.sample = file
                            .path()
                            .strip_prefix(&raw)
                            .ok()
                            .and_then(Path::to_str)
                            .map(str::to_owned);
                    }
                }
            },
        )?;
        let tecplot = case.join(stage_name(case, TECPLOT_STAGE.0, TECPLOT_STAGE.1)?);
        scan_files(
            &tecplot,
            |_| false,
            |file| {
                if extension(file.path()) == "dat" {
                    row.dat += 1;
                }
            },
        )?;
        let results = case.join(stage_name(case, RESULTS_STAGE.0, RESULTS_STAGE.1)?);
        row.png = published_pngs(&results)?;
        Ok::<_, String>(())
    })();
    row.status = match (counts, row.frames, row.dat, row.png) {
        (Err(error), ..) => {
            row.problem = Some(error);
            "error"
        }
        (Ok(()), 0, ..) => "empty",
        (Ok(()), _, _, png) if png > 0 => "rendered",
        (Ok(()), _, dat, _) if dat > 0 => "renderable",
        (Ok(()), frames, ..) if frames >= 2 => "ready",
        _ => "insufficient",
    };
    row
}

fn inspect_pod(case: &Path) -> Option<PodSummary> {
    let primary = || {
        let root = case.parent()?;
        let stage = root.join(pod_stage_name(root).ok()?);
        if !directory_exists(&stage).ok()? {
            return None;
        }
        read_pod_summary(&stage.join(case.file_name()?))
    };
    primary().or_else(|| read_pod_summary(&case.join(pod_stage_name(case).ok()?)))
}

fn read_pod_summary(pod: &Path) -> Option<PodSummary> {
    let data = pod.join("00_data");
    if !directory_exists(pod).ok()? || !directory_exists(&data).ok()? {
        return None;
    }
    let manifest_path = pod.join("run_info.json");
    for path in [&manifest_path, &data.join("POD_modes.mat")] {
        let metadata = fs::symlink_metadata(path).ok()?;
        if !metadata.is_file() || is_link(&metadata) || metadata.len() == 0 {
            return None;
        }
    }
    let run: PodManifest = serde_json::from_slice(&fs::read(manifest_path).ok()?).ok()?;
    (run.schema_version == 1
        && run.algorithm == "piv_velocity_vector_snapshot_pod"
        && run.status == "completed"
        && run.frame_count >= 2
        && run.modes_kept > 0
        && run.modes_kept <= run.frame_count)
        .then_some(PodSummary { frames: run.frame_count, modes: run.modes_kept })
}

pub(crate) fn case_directories(root: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let mut cases = Vec::new();
    for entry in
        fs::read_dir(root).map_err(|error| format!("无法读取 {}：{error}", root.display()))?
    {
        let entry = entry.map_err(|error| error.to_string())?;
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let path = entry.path();
        if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir() && !is_link(&meta))
            || !is_case(&path, name)
        {
            continue;
        }
        cases.push((name.to_owned(), path));
    }
    cases.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(cases)
}

fn scan(root: String) -> Result<ConditionsSnapshot, String> {
    let root = experiment_root(&root)?;
    let (capture_rates, capture_fps_problem) = match read_case_capture_rates(&root) {
        Ok(rates) => (rates, None),
        Err(error) => (Default::default(), Some(error)),
    };
    let cases = case_directories(&root)?.into_iter().map(|(name, path)| {
        let capture_fps = capture_rates.get(&name).copied();
        let mut row = inspect_case(&path, name);
        row.capture_fps = capture_fps;
        row
    }).collect();
    Ok(ConditionsSnapshot {
        name: root.file_name().map_or_else(
            || root.display().to_string(),
            |name| name.to_string_lossy().into_owned(),
        ),
        root: root.display().to_string(),
        cases,
        capture_fps_problem,
    })
}

fn save_capture_fps(root: &str, name: &str, value: &str) -> Result<Option<f64>, String> {
    let root = experiment_root(root)?;
    let case = child(&root, name)?;
    if !directory_exists(&case)? || !is_case(&case, name) {
        return Err("工况目录已不存在或不是有效工况，请刷新。".into());
    }
    write_case_capture_rate(&root, name, value)
}

#[derive(Serialize)]
pub struct CaseImage {
    url: String,
    width: u32,
    height: u32,
}

pub(crate) fn case_directory(root: &str, name: &str) -> Result<PathBuf, String> {
    let root = experiment_root(root)?;
    let case = child(&root, name)?;
    if !directory_exists(&case)? {
        return Err("工况目录已不存在，请刷新。".into());
    }
    Ok(case)
}

pub(crate) fn raw_directory(root: &str, name: &str) -> Result<PathBuf, String> {
    let case = case_directory(root, name)?;
    resolve_raw_directory(&case).map(|(path, _)| path)
}

pub(crate) fn image_names(root: &str, name: &str) -> Result<Vec<String>, String> {
    let raw = raw_directory(root, name)?;
    let mut names = Vec::new();
    scan_files(
        &raw,
        |_| false,
        |file| {
            if is_raw_image(&extension(file.path())) {
                if let Some(name) = file.path().strip_prefix(&raw).ok().and_then(Path::to_str) {
                    names.push(name.to_owned());
                }
            }
        },
    )?;
    Ok(names)
}

pub(crate) fn condition_image_path(root: &str, name: &str, sample: &str) -> Result<PathBuf, String> {
    let mut path = raw_directory(root, name)?;
    let relative = Path::new(sample);
    for component in relative.components() {
        if !directory_exists(&path)? {
            return Err("原始图像目录已变化，请刷新。".into());
        }
        let Component::Normal(part) = component else {
            return Err("图像路径无效。".into());
        };
        path.push(part);
    }
    let metadata = fs::symlink_metadata(&path).map_err(|error| format!("无法读取图像：{error}"))?;
    if !metadata.is_file() || is_link(&metadata) || metadata.len() > 128 * 1024 * 1024 {
        return Err("图像不可预览或超过 128 MB。".into());
    }
    Ok(path)
}

fn read_image(root: String, name: String, sample: String, detailed: bool) -> Result<CaseImage, String> {
    let path = condition_image_path(&root, &name, &sample)?;
    let mut reader = ImageReader::open(&path)
        .and_then(ImageReader::with_guessed_format)
        .map_err(|error| format!("无法读取图像：{error}"))?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|error| format!("无法解码图像：{error}"))?;
    let (width, height) = (image.width(), image.height());
    let (max_width, max_height) = if detailed { (4096, 4096) } else { (1440, 1080) };
    let preview = if width > max_width || height > max_height {
        image.thumbnail(max_width, max_height)
    } else {
        image
    };
    let mut encoded = Cursor::new(Vec::new());
    preview
        .write_to(&mut encoded, ImageFormat::Png)
        .map_err(|error| format!("无法生成图像预览：{error}"))?;
    Ok(CaseImage {
        url: format!(
            "data:image/png;base64,{}",
            STANDARD.encode(encoded.into_inner())
        ),
        width,
        height,
    })
}

#[derive(Deserialize, Serialize)]
struct EmptyCase {
    name: String,
    directories: Vec<PathBuf>,
}

#[derive(Deserialize, Serialize)]
struct SkippedCase {
    name: String,
    reason: String,
}

#[derive(Deserialize, Serialize)]
pub struct CleanupPlan {
    root: String,
    targets: Vec<EmptyCase>,
    skipped: Vec<SkippedCase>,
}

#[derive(Serialize)]
pub struct CleanupResult {
    removed: Vec<String>,
    failures: Vec<SkippedCase>,
}

fn empty_case(root: &Path, name: &str) -> Result<Vec<PathBuf>, String> {
    let path = child(root, name)?;
    if !directory_exists(&path)? || !is_case(&path, name) {
        return Err("工况不存在或不属于可清理范围。".into());
    }
    for stage in ANALYSIS_STAGES {
        let archive = root.join(crate::experiment::pod_output_stage_name(root, stage)?);
        if directory_exists(&archive)? && directory_exists(&archive.join(name))?
            && fs::read_dir(archive.join(name)).map_err(|error| error.to_string())?.next().is_some() {
            return Err("有已归档的分析结果，已保留工况。".into());
        }
    }
    let mut directories = Vec::new();
    for entry in WalkDir::new(&path).follow_links(false).sort_by_file_name() {
        let entry = entry.map_err(|error| error.to_string())?;
        let meta = entry.metadata().map_err(|error| error.to_string())?;
        if !meta.is_dir() || is_link(&meta) {
            return Err("含文件或链接，已保留。".into());
        }
        directories.push(
            entry
                .path()
                .strip_prefix(root)
                .map_err(|error| error.to_string())?
                .to_path_buf(),
        );
    }
    directories.reverse();
    Ok(directories)
}

fn cleanup_plan(root: String, names: Vec<String>) -> Result<CleanupPlan, String> {
    let root = experiment_root(&root)?;
    let mut plan = CleanupPlan {
        root: root.display().to_string(),
        targets: Vec::new(),
        skipped: Vec::new(),
    };
    for name in names.into_iter().collect::<BTreeSet<_>>() {
        match empty_case(&root, &name) {
            Ok(directories) => plan.targets.push(EmptyCase { name, directories }),
            Err(reason) => plan.skipped.push(SkippedCase { name, reason }),
        }
    }
    Ok(plan)
}

fn execute_cleanup(plan: CleanupPlan) -> Result<CleanupResult, String> {
    let root = experiment_root(&plan.root)?;
    if root != Path::new(&plan.root) || plan.targets.is_empty() {
        return Err("清理范围已变化，请重新生成计划。".into());
    }
    for target in &plan.targets {
        if !empty_case(&root, &target.name).is_ok_and(|current| current == target.directories) {
            return Err(format!(
                "工况 {} 的目录内容已变化，请重新生成清理计划。",
                target.name
            ));
        }
    }
    let mut result = CleanupResult {
        removed: Vec::new(),
        failures: Vec::new(),
    };
    for target in plan.targets {
        let mut removed_count = 0;
        let attempt = (|| {
            for relative in &target.directories {
                let mut path = root.clone();
                for segment in relative {
                    path.push(segment);
                    if !directory_exists(&path)? {
                        return Err(format!("目录已变化：{}", path.display()));
                    }
                }
                fs::remove_dir(&path).map_err(|error| format!("{}：{error}", path.display()))?;
                removed_count += 1;
            }
            Ok::<_, String>(())
        })();
        match attempt {
            Ok(()) => result.removed.push(target.name),
            Err(reason) => result.failures.push(SkippedCase {
                name: target.name,
                reason: format!("已移除 {removed_count} 个空目录后停止。{reason}"),
            }),
        }
    }
    Ok(result)
}

pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn scan_conditions(root: String, restoring: Option<bool>) -> Result<Option<ConditionsSnapshot>, String> {
    blocking(move || {
        if restoring == Some(true) {
            match fs::metadata(&root) {
                Ok(metadata) if !metadata.is_dir() => return Ok(None),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                _ => (),
            }
        }
        scan(root).map(Some)
    }).await
}

#[tauri::command]
pub async fn save_condition_capture_fps(root: String, name: String, value: String) -> Result<Option<f64>, String> {
    blocking(move || save_capture_fps(&root, &name, &value)).await
}

#[tauri::command]
pub async fn list_condition_images(root: String, name: String) -> Result<Vec<String>, String> {
    blocking(move || image_names(&root, &name)).await
}

#[tauri::command]
pub async fn preview_condition_image(
    root: String,
    name: String,
    sample: String,
    detailed: Option<bool>,
) -> Result<CaseImage, String> {
    blocking(move || read_image(root, name, sample, detailed.unwrap_or(false))).await
}

#[tauri::command]
pub async fn plan_empty_case_cleanup(
    root: String,
    names: Vec<String>,
) -> Result<CleanupPlan, String> {
    blocking(move || cleanup_plan(root, names)).await
}

#[tauri::command]
pub async fn remove_empty_cases(plan: CleanupPlan) -> Result<CleanupResult, String> {
    blocking(move || execute_cleanup(plan)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pivlab::{job_id, JobDirectory};

    #[test]
    fn capture_frequency_is_independent_per_existing_case() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-capture-{}", job_id()?))?;
        let root = fixture.0.display().to_string();
        let first = "d090_gain_v010_r01";
        let second = "custom";
        fs::create_dir(fixture.0.join(first))?;
        fs::create_dir_all(fixture.0.join(second).join(RAW))?;
        let config = fixture.0.join("00_config/pivpod.json");

        assert!(scan(root.clone())?.cases.iter().all(|row| row.capture_fps.is_none()));
        assert_eq!(save_capture_fps(&root, first, "")?, None);
        for (name, value) in [(first, "0"), (first, "inf"), ("../custom", "120"), ("missing", "120")] {
            assert!(save_capture_fps(&root, name, value).is_err());
        }
        assert!(!config.exists());
        assert_eq!(save_capture_fps(&root, first, "125.5")?, Some(125.5));
        let mut settings: serde_json::Value = serde_json::from_slice(&fs::read(&config)?)?;
        settings["caseSettings"][first]["velocitySampleRateHz"] = serde_json::json!(60);
        settings["caseSettings"][first]["note"] = serde_json::json!("keep");
        fs::write(&config, serde_json::to_vec(&settings)?)?;
        assert_eq!(save_capture_fps(&root, second, "250")?, Some(250.0));
        let snapshot = scan(root.clone())?;
        assert_eq!(snapshot.cases[0].capture_fps, Some(250.0));
        assert_eq!(snapshot.cases[1].capture_fps, Some(125.5));
        assert_eq!(save_capture_fps(&root, first, " ")?, None);
        let settings: serde_json::Value = serde_json::from_slice(&fs::read(&config)?)?;
        assert_eq!(settings["caseSettings"][first], serde_json::json!({"velocitySampleRateHz":60.0,"note":"keep"}));
        assert_eq!(settings["caseSettings"][second]["captureFps"], 250.0);

        fs::write(&config, b"invalid json")?;
        assert!(scan(root.clone())?.capture_fps_problem.is_some());
        assert!(save_capture_fps(&root, first, "125").is_err());
        assert_eq!(fs::read(&config)?, b"invalid json");
        Ok(())
    }

    #[test]
    fn pod_status_requires_complete_manifest_and_modes_file() -> Result<(), Box<dyn std::error::Error>> {
        for stage in ["04_pod", "04_POD"] {
            verify_pod_status(stage)?;
        }
        Ok(())
    }

    #[test]
    fn pod_status_finds_root_archive_by_exact_case() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-root-pod-{}", job_id()?))?;
        let root = &fixture.0;
        let name = "d090_gain_v010_r01";
        let other = "d090_gain_v010_r02";
        fs::create_dir(root.join(name))?;
        fs::create_dir(root.join(other))?;
        let pod = root.join("04_pod").join(name);
        fs::create_dir_all(pod.join("00_data"))?;
        fs::write(pod.join("00_data/POD_modes.mat"), b"modes")?;
        fs::write(pod.join("run_info.json"), br#"{"schema_version":1,"algorithm":"piv_velocity_vector_snapshot_pod","status":"completed","frame_count":5,"modes_kept":2}"#)?;
        assert!(inspect_pod(&root.join(name)).is_some());
        assert!(inspect_pod(&root.join(other)).is_none());
        assert!(empty_case(root, name).is_err());
        assert!(empty_case(root, other).is_ok());
        Ok(())
    }

    fn verify_pod_status(stage: &str) -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-pod-status-{}", job_id()?))?;
        let name = "d090_gain_v010_r01";
        let case = fixture.0.join(name);
        let pod = case.join(stage);
        fs::create_dir(&case)?;
        assert!(inspect_case(&case, name.into()).pod.is_none());
        assert_eq!(fs::read_dir(&case)?.count(), 0);
        let data = pod.join("00_data");
        fs::create_dir_all(&data)?;
        assert!(inspect_case(&case, name.into()).pod.is_none());
        assert!(empty_case(&fixture.0, name).is_ok());
        let manifest = pod.join("run_info.json");
        fs::write(&manifest, br#"{"schema_version":1,"algorithm":"piv_velocity_vector_snapshot_pod","status":"completed","frame_count":5,"modes_kept":2}"#)?;
        assert!(inspect_case(&case, name.into()).pod.is_none());
        fs::write(data.join("POD_modes.mat"), b"modes")?;
        let summary = inspect_case(&case, name.into()).pod.unwrap();
        assert_eq!((summary.frames, summary.modes), (5, 2));
        assert!(empty_case(&fixture.0, name).is_err());
        fs::write(manifest, br#"{"status":"running"}"#)?;
        assert!(inspect_case(&case, name.into()).pod.is_none());
        Ok(())
    }

    #[test]
    fn recognizes_custom_case_with_only_legacy_preprocessing() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-legacy-case-{}", job_id()?))?;
        let case = fixture.0.join("custom");
        fs::create_dir_all(case.join("01_preprocessed"))?;
        assert_eq!(case_directories(&fixture.0)?, [("custom".to_owned(), case)]);
        Ok(())
    }
}
