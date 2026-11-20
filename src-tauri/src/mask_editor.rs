use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}, sync::Mutex};
use tauri::Manager;

use crate::{
    conditions::{blocking, condition_image_path, raw_directory},
    experiment::is_link,
    pivlab::{job_id, JobDirectory},
    pivlab_config::load_roi,
    toolchain::{detect_mask_python, hidden_command},
};

static WRITE_GEOMETRY: Mutex<()> = Mutex::new(());
const NATIVE: &str = "roi_mask.mat";
const PROJECT: &str = "piv_mask_project.json";
const SOURCES: &[(&str, &[u8])] = &[
    ("jasmine_geometry.py", include_bytes!("mask_editor/jasmine_geometry.py")),
    ("piv_mask/__init__.py", include_bytes!("mask_editor/piv_mask/__init__.py")),
    ("piv_mask/core.py", include_bytes!("mask_editor/piv_mask/core.py")),
    ("piv_mask/geometry.py", include_bytes!("mask_editor/piv_mask/geometry.py")),
    ("piv_mask/project.py", include_bytes!("mask_editor/piv_mask/project.py")),
];

fn case_directory(raw: &Path) -> Result<&Path, String> {
    raw.parent().ok_or("工况目录无效。".into())
}

fn regular_file(path: PathBuf) -> Result<Option<PathBuf>, String> {
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !is_link(&meta) => Ok(Some(path)),
        Ok(_) => Err(format!("路径不是普通文件：{}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn native_geometry(root: &str, case: &str) -> Result<Option<PathBuf>, String> {
    let raw = raw_directory(root, case)?;
    regular_file(case_directory(&raw)?.join(NATIVE))
}

#[tauri::command]
pub async fn edit_mask_geometry(
    app: tauri::AppHandle,
    root: String,
    case: String,
    sample: String,
    action: String,
    data: Option<Value>,
) -> Result<Value, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || {
        if !matches!(action.as_str(), "load" | "validate" | "offset" | "parallel" | "collinear" | "align" | "review" | "save" | "apply") {
            return Err("未知的 ROI / Mask 操作。".into());
        }
        let _write = if matches!(action.as_str(), "save" | "apply") {
            Some(WRITE_GEOMETRY.lock().map_err(|error| error.to_string())?)
        } else {
            None
        };
        let image = condition_image_path(&root, &case, &sample)?;
        let raw = raw_directory(&root, &case)?;
        let folder = case_directory(&raw)?;
        let native = regular_file(folder.join(NATIVE))?;
        let project = regular_file(folder.join(PROJECT))?;
        let legacy = if action == "load" && native.is_none() && project.is_none() { load_roi(&root, &case)? } else { None };
        let python = detect_mask_python().ok_or("请在设置 → 工具链检测 ROI / Mask 编辑环境。")?;
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let job = JobDirectory::create(&cache, &format!("geometry-{}", job_id()?))?;
        fs::create_dir(job.0.join("piv_mask")).map_err(|error| error.to_string())?;
        for (file, bytes) in SOURCES {
            fs::write(job.0.join(file), bytes).map_err(|error| error.to_string())?;
        }
        let request = json!({"case": folder, "image": image, "action": action, "legacy": legacy, "data": data});
        fs::write(job.0.join("request.json"), request.to_string()).map_err(|error| error.to_string())?;
        let output = hidden_command(&python)
            .current_dir(&job.0)
            .args(["-I", "-B", "-X", "utf8", "-c",
                "import runpy,sys; sys.path.insert(0,'.'); runpy.run_path('jasmine_geometry.py',run_name='__main__')"])
            .output().map_err(|error| error.to_string())?;
        if !output.status.success() {
            let error = String::from_utf8_lossy(&output.stderr);
            return Err(error.lines().rfind(|line| !line.trim().is_empty()).unwrap_or("处理 ROI / Mask 失败。").into());
        }
        serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())
    }).await
}
