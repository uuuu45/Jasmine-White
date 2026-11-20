use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

use crate::{
    conditions::blocking,
    experiment::directory_exists,
    pivlab::{job_id, JobDirectory},
    pivlab_config::{config_dir, roi_dir},
};

const PROFILE: &str = "tecplot.json";
const MAX_JSON_SIZE: u64 = 64 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PathKind {
    Input,
    Output,
    Template,
    Calibration,
}

#[tauri::command]
pub async fn choose_tecplot_path(window: WebviewWindow, kind: PathKind, current: String) -> Result<Option<String>, String> {
    blocking(move || {
        let title = match kind {
            PathKind::Input => "选择 DAT 输入目录",
            PathKind::Output => "选择 Tecplot 输出目录",
            PathKind::Template => "选择 Tecplot 模板",
            PathKind::Calibration => "选择 PIVlab 校准 JSON",
        };
        let mut picker = window.dialog().file().set_parent(&window).set_title(title);
        let path = clean_path(&current);
        let initial = if path.is_dir() { Some(path) } else { path.parent() };
        if let Some(directory) = initial.filter(|path| path.is_absolute() && path.is_dir()) {
            picker = picker.set_directory(directory);
        }
        let picked = match kind {
            PathKind::Input | PathKind::Output => picker.blocking_pick_folder(),
            PathKind::Template => picker.add_filter("Tecplot 模板", &["lpk", "lay", "tpl"]).blocking_pick_file(),
            PathKind::Calibration => picker.add_filter("校准 JSON", &["json"]).blocking_pick_file(),
        };
        picked.map(|entry| entry.into_path().map(|path| path.display().to_string())
            .map_err(|error| error.to_string())).transpose()
    }).await
}

fn clean_path(value: &str) -> &Path {
    Path::new(value.trim().trim_matches('"').trim())
}

fn file_with_extension(path: &Path, allowed: &[&str]) -> bool {
    path.is_absolute() && path.is_file() && path.extension().and_then(|ext| ext.to_str())
        .is_some_and(|ext| allowed.iter().any(|option| ext.eq_ignore_ascii_case(option)))
}

fn read_json(path: &Path) -> Result<Option<Value>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !meta.is_file() || meta.len() > MAX_JSON_SIZE {
        return Err(format!("无法读取 JSON 文件：{}", path.display()));
    }
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
        .map(Some).map_err(|error| error.to_string())
}

#[derive(Deserialize, Serialize)]
pub struct Calibration {
    mm_per_px: f64,
    calibration_length_mm: Option<f64>,
    reference_length_px: Option<f64>,
    interval_ms: Option<f64>,
    #[serde(default)]
    warnings: Vec<String>,
}

fn read_calibration(path: &Path) -> Result<Calibration, String> {
    if !file_with_extension(path, &["json"]) {
        return Err("请选择有效的 PIVlab 校准 JSON。".into());
    }
    let value = read_json(path)?.ok_or("校准文件已不存在。")?;
    let calibration: Calibration = serde_json::from_value(value)
        .map_err(|_| "校准 JSON 缺少有效的空间分辨率 mm_per_px。")?;
    if !calibration.mm_per_px.is_finite() || calibration.mm_per_px <= 0.0 {
        return Err("校准空间分辨率必须为正数。".into());
    }
    if !calibration.interval_ms.is_some_and(|interval| interval.is_finite() && interval > 0.0) {
        return Err("物理速度出图需要大于零的校准时间间隔 interval_ms。".into());
    }
    Ok(calibration)
}

#[derive(Serialize)]
pub struct Inspection {
    issues: Vec<String>,
    calibration: Option<Calibration>,
}

#[tauri::command]
pub async fn inspect_tecplot_paths(
    input: String,
    output: String,
    templates: Vec<(String, String)>,
    calibration: Option<String>,
) -> Result<Inspection, String> {
    blocking(move || {
        let mut issues = Vec::new();
        for (value, label) in [(input, "DAT 输入目录"), (output, "输出目录")] {
            let path = clean_path(&value);
            if !path.is_absolute() || !path.is_dir() {
                issues.push(format!("请选择有效的{label}。"));
            }
        }
        for (label, path) in templates {
            if !file_with_extension(clean_path(&path), &["lpk", "lay", "tpl"]) {
                issues.push(format!("请选择有效的{label}。"));
            }
        }
        let calibration = calibration.and_then(|path| match read_calibration(clean_path(&path)) {
            Ok(info) => Some(info),
            Err(error) => { issues.push(error); None }
        });
        Ok(Inspection { issues, calibration })
    }).await
}

fn profile_directory(root: &str, case: Option<&str>) -> Result<PathBuf, String> {
    match case {
        Some(name) => roi_dir(root, name),
        None => config_dir(root),
    }
}

#[derive(Serialize)]
pub struct Profile {
    path: PathBuf,
    settings: Value,
}

#[tauri::command]
pub async fn load_tecplot_configuration(root: String, case: Option<String>) -> Result<Option<Profile>, String> {
    blocking(move || {
        let path = profile_directory(&root, case.as_deref())?.join(PROFILE);
        Ok(read_json(&path)?.map(|settings| Profile { path, settings }))
    }).await
}

#[tauri::command]
pub async fn save_tecplot_configuration(
    root: String,
    case: Option<String>,
    settings: Value,
) -> Result<Profile, String> {
    blocking(move || {
        let data = serde_json::to_vec_pretty(&settings).map_err(|error| error.to_string())?;
        if !settings.is_object() || data.len() as u64 > MAX_JSON_SIZE {
            return Err("Tecplot 配置格式或大小无效。".into());
        }
        let directory = profile_directory(&root, case.as_deref())?;
        if !directory_exists(&directory)? {
            match fs::create_dir(&directory) {
                Ok(()) => (),
                Err(error) if error.kind() == ErrorKind::AlreadyExists && directory_exists(&directory)? => (),
                Err(error) => return Err(error.to_string()),
            }
        }
        let temp = JobDirectory::create(&directory, &format!(".tecplot-{}", job_id()?))?;
        let pending = temp.0.join(PROFILE);
        let path = directory.join(PROFILE);
        fs::write(&pending, data).map_err(|error| error.to_string())?;
        fs::rename(&pending, &path).map_err(|error| format!("无法保存 {}：{error}", path.display()))?;
        Ok(Profile { path, settings })
    }).await
}
