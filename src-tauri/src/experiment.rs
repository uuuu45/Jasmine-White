use serde::{Deserialize, Serialize};
use std::{
    fs, io::{self, Write},
    path::{Path, PathBuf},
};
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

const PREVIEW_LIMIT: usize = 12;
const MAX_CASES: u64 = 20_000;
// Keep canonical names and aliases aligned with Gradio's directory_layout.json.
pub(crate) const TECPLOT_STAGE: (&str, &[&str]) = ("02_tecplot", &["002_TECPLOT"]);
pub(crate) const RESULTS_STAGE: (&str, &[&str]) = ("03_result", &["003_result", "003_results"]);
pub(crate) const POD_STAGE: &str = "04_POD";
pub(crate) const PREPROCESSED_STAGE: (&str, &[&str]) = ("01_preprocessed", &[]);
pub(crate) const STAGES: &[(&str, &[&str])] = &[
    ("00_raw", &[]),
    ("01_pivlab", &["01__pivlab"]),
    PREPROCESSED_STAGE,
    TECPLOT_STAGE,
    RESULTS_STAGE,
    (POD_STAGE, &[]),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentDraft {
    parent: String,
    date: String,
    angle: String,
    start: String,
    maximum: String,
    step: String,
    repeats: String,
    gain: bool,
    nogain: bool,
    config: bool,
    #[serde(default)]
    velocity_sample_rate_hz: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CasePreview {
    name: String,
    stages: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryPreview {
    root: String,
    date: String,
    shared: Vec<&'static str>,
    cases: Vec<CasePreview>,
    case_count: u64,
    directory_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationResult {
    preview: DirectoryPreview,
    created: usize,
    existing: usize,
    pod_settings_created: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PodSettings {
    schema_version: u8,
    velocity_sample_rate_hz: Option<f64>,
    case_settings: std::collections::BTreeMap<String, serde_json::Value>,
}

struct Plan {
    parent: PathBuf,
    preview: DirectoryPreview,
    paths: Vec<PathBuf>,
    pod_settings: Option<PodSettings>,
}

fn number(value: &str, label: &str) -> Result<u64, String> {
    value
        .trim()
        .parse()
        .map_err(|_| format!("{label}必须填写非负整数。"))
}

fn validate_date(date: &str) -> Result<(), String> {
    if date.len() != 6 || !date.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("日期请使用六位数字（YYMMDD）。".into());
    }
    let year = number(&date[..2], "年份")?;
    let month = number(&date[2..4], "月份")?;
    let day = number(&date[4..], "日期")?;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 => 29,
        2 => 28,
        _ => 0,
    };
    if day == 0 || day > days {
        return Err("日期无效，请检查年月日。".into());
    }
    Ok(())
}

pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

// Inspect the entry itself so a linked stage or date directory cannot redirect creation.
pub(crate) fn directory_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => Ok(true),
        Ok(_) => Err(format!("目标路径被文件或链接占用：{}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查目录 {}：{error}", path.display())),
    }
}

pub(crate) fn stage_name(
    case: &Path,
    name: &'static str,
    aliases: &[&'static str],
) -> Result<&'static str, String> {
    let mut existing = None;
    for candidate in std::iter::once(name).chain(aliases.iter().copied()) {
        if directory_exists(&case.join(candidate))? && existing.replace(candidate).is_some() {
            return Err(format!(
                "同一阶段同时存在多个新旧目录，请先确认数据归属：{}",
                case.display()
            ));
        }
    }
    Ok(existing.unwrap_or(name))
}

fn build_plan(draft: ExperimentDraft) -> Result<Plan, String> {
    let date = draft.date.trim();
    validate_date(date)?;
    let angle = number(&draft.angle, "角度")?;
    let start = number(&draft.start, "起始功率")?;
    let maximum = number(&draft.maximum, "最大功率")?;
    let step = number(&draft.step, "功率步长")?;
    let repeats = number(&draft.repeats, "每工况组数")?;
    let pod_settings = if draft.config {
        let input = draft.velocity_sample_rate_hz.trim();
        let velocity_sample_rate_hz = if input.is_empty() {
            None
        } else {
            Some(input.parse::<f64>().ok().filter(|rate| rate.is_finite() && *rate > 0.0)
                .ok_or("PIV 速度场采样率须为有限正数，或留空。")?)
        };
        Some(PodSettings { schema_version: 1, velocity_sample_rate_hz, case_settings: Default::default() })
    } else {
        None
    };

    if angle > 360 {
        return Err("角度需要在 0～360 之间。".into());
    }
    if start > maximum || maximum > 999_999 {
        return Err("功率编号需满足 0 ≤ 起始功率 ≤ 最大功率 ≤ 999999。".into());
    }
    if step == 0 || !(1..=999).contains(&repeats) {
        return Err("步长必须大于 0，每工况组数须在 1～999 之间。".into());
    }
    if (maximum - start) % step != 0 {
        return Err("按当前步长无法到达最大功率，请调整最大值或步长。".into());
    }
    let modes: Vec<_> = [("gain", draft.gain), ("nogain", draft.nogain)]
        .into_iter()
        .filter_map(|(mode, selected)| selected.then_some(mode))
        .collect();
    if modes.is_empty() {
        return Err("请至少选择一种增益状态。".into());
    }
    let steps = (maximum - start) / step;
    let case_count = (steps + 1) * repeats * modes.len() as u64;
    if case_count > MAX_CASES {
        return Err("一次最多生成 20000 组，请缩小范围。".into());
    }

    let input = draft.parent.trim().trim_matches('"').trim();
    if input.is_empty() {
        return Err("请选择或填写实验父目录。".into());
    }
    let parent = Path::new(input);
    if !parent.is_absolute() {
        return Err("请填写实验父目录的绝对路径。".into());
    }
    let parent = dunce::canonicalize(parent)
        .map_err(|error| format!("无法打开实验父目录 {input}：{error}"))?;
    if !parent.is_dir() {
        return Err("请选择一个已存在的实验父目录。".into());
    }

    let root = parent.join(date);
    directory_exists(&root)?;
    let mut paths = vec![root.clone()];
    let mut shared = Vec::new();
    if draft.config {
        shared.push("00_config");
    }
    shared.push("01_raw_videos");
    for &folder in &shared {
        let path = root.join(folder);
        directory_exists(&path)?;
        paths.push(path);
    }

    let mut cases = Vec::new();
    for mode in modes {
        for step_index in 0..=steps {
            let power = start + step_index * step;
            for run in 1..=repeats {
                let name = format!("d{angle:03}_{mode}_v{power:03}_r{run:02}");
                let case = root.join(&name);
                directory_exists(&case)?;
                paths.push(case.clone());
                let mut stages = Vec::new();
                for &(canonical, aliases) in STAGES {
                    let stage = stage_name(&case, canonical, aliases)?;
                    paths.push(case.join(stage));
                    if cases.len() < PREVIEW_LIMIT {
                        stages.push(stage.to_owned());
                    }
                }
                if cases.len() < PREVIEW_LIMIT {
                    cases.push(CasePreview { name, stages });
                }
            }
        }
    }

    let preview = DirectoryPreview {
        root: root.display().to_string(),
        date: date.to_owned(),
        shared,
        cases,
        case_count,
        directory_count: paths.len(),
    };
    Ok(Plan {
        parent,
        preview,
        paths,
        pod_settings,
    })
}

fn require_directory(path: &Path) -> Result<(), String> {
    if directory_exists(path)? {
        Ok(())
    } else {
        Err(format!("父目录已不可用：{}", path.display()))
    }
}

fn create_directory(path: &Path, selected_parent: &Path) -> Result<bool, String> {
    let relative_parent = path
        .parent()
        .and_then(|parent| parent.strip_prefix(selected_parent).ok())
        .ok_or_else(|| "目标目录不属于实验父目录。".to_string())?;
    let mut checked = selected_parent.to_path_buf();
    require_directory(&checked)?;
    for segment in relative_parent {
        checked.push(segment);
        require_directory(&checked)?;
    }
    if directory_exists(path)? {
        return Ok(false);
    }
    match fs::create_dir(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if directory_exists(path)? {
                Ok(false)
            } else {
                Err(format!("目标目录在生成期间发生变化：{}", path.display()))
            }
        }
        Err(error) => Err(format!("无法创建目录 {}：{error}", path.display())),
    }
}

fn generate(draft: ExperimentDraft) -> Result<GenerationResult, String> {
    let Plan {
        parent,
        preview,
        paths,
        pod_settings,
    } = build_plan(draft)?;
    let mut created = 0;
    let mut existing = 0;
    for path in paths {
        match create_directory(&path, &parent) {
            Ok(true) => created += 1,
            Ok(false) => existing += 1,
            Err(error) if created > 0 => {
                return Err(format!(
                    "{error}。本次已新建 {created} 个目录；排除问题后可重试。"
                ))
            }
            Err(error) => return Err(error),
        }
    }
    let pod_settings_created = pod_settings
        .map(|settings| write_pod_settings(&parent.join(&preview.date).join("00_config"), &settings))
        .transpose()?;
    Ok(GenerationResult {
        preview,
        created,
        existing,
        pod_settings_created,
    })
}

fn write_pod_settings(folder: &Path, settings: &PodSettings) -> Result<bool, String> {
    require_directory(folder)?;
    let target = folder.join("pivpod.json");
    let existing = || match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.is_file() && !is_link(&metadata) => Ok(true),
        Ok(_) => Err(format!("PIVPOD 设置路径被目录或链接占用：{}", target.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查 {}：{error}", target.display())),
    };
    if existing()? {
        return Ok(false);
    }
    let temporary = folder.join(format!(".pivpod-{:016x}.tmp", fastrand::u64(..)));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)
        .map_err(|error| format!("无法创建 {}：{error}", temporary.display()))?;
    let write_result = serde_json::to_vec_pretty(settings)
        .map_err(io::Error::other)
        .and_then(|content| file.write_all(&content).and_then(|()| file.write_all(b"\n")));
    drop(file);
    let published = write_result.and_then(|()| publish_export(&temporary, &target));
    let _ = fs::remove_file(&temporary);
    match published {
        Ok(()) => Ok(true),
        Err(_) if existing()? => Ok(false),
        Err(error) => Err(format!("无法保存 {}：{error}", target.display())),
    }
}

#[tauri::command]
pub async fn preview_experiment(draft: ExperimentDraft) -> Result<DirectoryPreview, String> {
    tauri::async_runtime::spawn_blocking(move || build_plan(draft).map(|plan| plan.preview))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn generate_experiment(draft: ExperimentDraft) -> Result<GenerationResult, String> {
    tauri::async_runtime::spawn_blocking(move || generate(draft))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn choose_experiment_directory(
    window: WebviewWindow,
    parent: String,
    picking_parent: bool,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut picker = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(if picking_parent {
                "选择实验父目录"
            } else {
                "选择当前实验目录"
            });
        let current = Path::new(parent.trim().trim_matches('"'));
        if current.is_absolute() && current.is_dir() {
            picker = picker.set_directory(current);
        }
        picker
            .blocking_pick_folder()
            .map(|entry| {
                entry
                    .into_path()
                    .map(|path| path.display().to_string())
                    .map_err(|error| error.to_string())
            })
            .transpose()
    })
    .await
    .map_err(|error| error.to_string())?
}

// Publish atomically without replacing another completed export on Windows.
pub(crate) fn publish_export(source: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileW;
        let source: Vec<_> = fs::canonicalize(source)?.as_os_str().encode_wide().chain([0]).collect();
        let parent = target.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
        let name = target.file_name().ok_or(std::io::ErrorKind::InvalidInput)?;
        let target: Vec<_> = fs::canonicalize(parent)?.join(name).as_os_str().encode_wide().chain([0]).collect();
        if unsafe { MoveFileW(source.as_ptr(), target.as_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        if source.is_file() {
            fs::hard_link(source, target)
        } else if target.symlink_metadata().is_ok() {
            Err(std::io::ErrorKind::AlreadyExists.into())
        } else {
            fs::rename(source, target)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pivlab::{job_id, JobDirectory};

    #[test]
    fn prepares_pod_stage_and_preserves_existing_settings() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-pod-{}", job_id()?))?;
        let draft = |rate: &str, config: bool| ExperimentDraft {
            parent: fixture.0.display().to_string(),
            date: "261130".into(), angle: "90".into(),
            start: "10".into(), maximum: "10".into(), step: "10".into(), repeats: "1".into(),
            gain: true, nogain: false, config, velocity_sample_rate_hz: rate.into(),
        };
        let root = fixture.0.join("261130");
        assert!(build_plan(draft("0", true)).is_err());
        assert!(build_plan(draft("inf", true)).is_err());
        let preview = build_plan(draft("125.5", true))?.preview;
        assert!(preview.cases[0].stages.iter().any(|stage| stage == POD_STAGE));
        assert!(!root.exists());
        let created = generate(draft("125.5", true))?;
        assert_eq!(created.pod_settings_created, Some(true));
        assert!(root.join("d090_gain_v010_r01").join(POD_STAGE).is_dir());
        let settings_path = root.join("00_config/pivpod.json");
        let original = fs::read(&settings_path)?;
        let settings: serde_json::Value = serde_json::from_slice(&original)?;
        assert_eq!(settings, serde_json::json!({
            "schemaVersion": 1, "velocitySampleRateHz": 125.5, "caseSettings": {}
        }));
        let repeated = generate(draft("200", true))?;
        assert_eq!(repeated.pod_settings_created, Some(false));
        assert_eq!(repeated.created, 0);
        assert_eq!(fs::read(&settings_path)?, original);
        fs::remove_file(settings_path)?;
        fs::remove_dir(root.join("00_config"))?;
        assert_eq!(generate(draft("", false))?.pod_settings_created, None);
        assert!(!root.join("00_config").exists());
        Ok(())
    }
}
