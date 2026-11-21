use serde_json::{json, Value};
use std::{fs::{self, File, OpenOptions}, io, path::{Path, PathBuf}, sync::Mutex};
use tauri::Manager;

use crate::{
    conditions::{blocking, condition_image_path, raw_directory},
    experiment::{directory_exists, is_link},
    pivlab::{job_id, JobDirectory},
    pivlab_config::{config_dir, load_roi},
    toolchain::{detect_mask_python, hidden_command},
};

static WRITE_GEOMETRY: Mutex<()> = Mutex::new(());
const NATIVE: &str = "roi_mask.mat";
const PROJECT: &str = "piv_mask_project.json";
const SHARED: &str = "roi_mask_shared";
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

fn shared_directory(root: &str, create: bool) -> Result<PathBuf, String> {
    let config = config_dir(root)?;
    let shared = config.join(SHARED);
    for directory in [&config, &shared] {
        if !directory_exists(directory)? && create {
            match fs::create_dir(directory) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(format!("无法创建 {}：{error}", directory.display())),
            }
            if !directory_exists(directory)? {
                return Err(format!("共享参数目录已不存在：{}", directory.display()));
            }
        }
    }
    Ok(shared)
}

fn lock_shared_write(directory: &Path) -> Result<File, String> {
    let path = directory.join(".write.lock");
    regular_file(path.clone())?;
    let lock = OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(path).map_err(|error| format!("无法锁定实验 ROI / Mask：{error}"))?;
    lock.lock().map_err(|error| format!("无法锁定实验 ROI / Mask：{error}"))?;
    Ok(lock)
}

pub(crate) fn native_geometry(root: &str, case: &str) -> Result<Option<PathBuf>, String> {
    let raw = raw_directory(root, case)?;
    if let Some(shared) = regular_file(shared_directory(root, false)?.join(NATIVE))? {
        return Ok(Some(shared));
    }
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
        let python = detect_mask_python().ok_or("请在设置 → 工具链检测 ROI / Mask 编辑环境。")?;
        let shared = shared_directory(&root, action == "apply")?;
        let shared_applied = regular_file(shared.join(NATIVE))?.is_some();
        let _shared_write = if action == "apply" || (action == "save" && shared_applied) {
            Some(lock_shared_write(&shared)?)
        } else {
            None
        };
        if shared_applied || action == "apply" {
            regular_file(shared.join(PROJECT))?;
        }
        let legacy = if shared_applied {
            None
        } else {
            let native = regular_file(folder.join(NATIVE))?;
            let project = regular_file(folder.join(PROJECT))?;
            if action == "load" && native.is_none() && project.is_none() {
                load_roi(&root, &case)?
            } else {
                None
            }
        };
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let job = JobDirectory::create(&cache, &format!("geometry-{}", job_id()?))?;
        fs::create_dir(job.0.join("piv_mask")).map_err(|error| error.to_string())?;
        for (file, bytes) in SOURCES {
            fs::write(job.0.join(file), bytes).map_err(|error| error.to_string())?;
        }
        let request = json!({"case": folder, "shared": shared, "image": image, "action": action, "legacy": legacy, "data": data});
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
