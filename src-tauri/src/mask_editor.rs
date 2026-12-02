use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, fs::{self, File, OpenOptions}, io, path::{Path, PathBuf}, sync::Mutex};
use tauri::Manager;

use crate::{
    conditions::{blocking, condition_image_path, image_names, raw_directory},
    experiment::{directory_exists, is_link},
    pivlab::{job_id, JobDirectory},
    pivlab_config::{config_dir, load_roi},
    toolchain::hidden_command,
};

static WRITE_GEOMETRY: Mutex<()> = Mutex::new(());
const NATIVE: &str = "roi_mask.mat";
const PROJECT: &str = "piv_mask_project.json";
const SHARED: &str = "roi_mask_shared";
const ASSIGNED: &str = "roi_mask_case";

#[derive(Deserialize)]
struct CaseTarget {
    name: String,
    sample: Option<String>,
}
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

fn project_size(directory: &Path) -> Result<Option<(u32, u32)>, String> {
    #[derive(Deserialize)]
    struct Dimensions {
        width: u32,
        height: u32,
    }
    let Some(path) = regular_file(directory.join(PROJECT))? else { return Ok(None); };
    let text = fs::read_to_string(&path).map_err(|error| format!("无法读取 {}：{error}", path.display()))?;
    let size: Dimensions = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| format!("无法读取 ROI / Mask 尺寸：{error}"))?;
    Ok(Some((size.width, size.height)))
}

fn image_size(path: &Path) -> Result<(u32, u32), String> {
    image::image_dimensions(path).map_err(|error| format!("无法读取图像尺寸 {}：{error}", path.display()))
}

fn native_size(path: &Path) -> Result<(u32, u32), String> {
    let python = crate::builtin_python::executable()?;
    let output = hidden_command(&python)
        .args(["-I", "-B", "-X", "utf8", "-c",
            "import h5py,json,sys; f=h5py.File(sys.argv[1],'r'); size=f['expected_image_size'][()].ravel(); f.close(); h,w=size; print(json.dumps([int(w),int(h)]))"])
        .arg(path).output()
        .map_err(|error| format!("无法读取已应用的 ROI / Mask 尺寸：{error}"))?;
    if !output.status.success() {
        return Err(format!("无法读取已应用的 ROI / Mask 尺寸：{}", path.display()));
    }
    match serde_json::from_slice::<(u32, u32)>(&output.stdout) {
        Ok((width, height)) if width > 0 && height > 0 => Ok((width, height)),
        _ => Err(format!("已应用的 ROI / Mask 尺寸无效：{}", path.display())),
    }
}

fn shared_size(directory: &Path, native: &Path) -> Result<(u32, u32), String> {
    match project_size(directory)? {
        Some(size) => Ok(size),
        None => native_size(native),
    }
}

fn assigned_native(folder: &Path) -> Result<Option<PathBuf>, String> {
    let directory = folder.join(ASSIGNED);
    if directory_exists(&directory)? {
        regular_file(directory.join(NATIVE))
    } else {
        Ok(None)
    }
}

fn target_image(root: &str, target: &CaseTarget) -> Result<PathBuf, String> {
    let sample = target.sample.as_deref().ok_or_else(|| format!("工况 {} 没有原图。", target.name))?;
    condition_image_path(root, &target.name, sample)
}

fn prepare_assignments(root: &str, targets: Vec<CaseTarget>, size: (u32, u32)) -> Result<Vec<Value>, String> {
    if targets.is_empty() {
        return Err("请至少选择一个工况。".into());
    }
    let mut planned = Vec::new();
    let mut names = HashSet::new();
    for target in &targets {
        if !names.insert(&target.name) {
            continue;
        }
        let image = target_image(root, target)?;
        let actual = image_size(&image)?;
        if actual != size {
            return Err(format!("工况 {} 为 {} × {}，与当前配置的 {} × {} 不同。",
                target.name, actual.0, actual.1, size.0, size.1));
        }
        let raw = raw_directory(root, &target.name)?;
        let directory = case_directory(&raw)?.join(ASSIGNED);
        let exists = directory_exists(&directory)?;
        if exists {
            regular_file(directory.join(PROJECT))?;
            regular_file(directory.join(NATIVE))?;
        }
        planned.push((target, image, directory, exists));
    }
    let mut assignments = Vec::new();
    for (target, image, directory, exists) in planned {
        if !exists {
            fs::create_dir(&directory).map_err(|error| format!("无法创建 {}：{error}", directory.display()))?;
        }
        assignments.push(json!({"name": target.name, "image": image, "directory": directory}));
    }
    Ok(assignments)
}

pub(crate) fn native_geometry(root: &str, case: &str) -> Result<Option<PathBuf>, String> {
    let raw = raw_directory(root, case)?;
    let folder = case_directory(&raw)?;
    if let Some(native) = assigned_native(folder)? {
        if let Some(sample) = image_names(root, case)?.first() {
            let actual = image_size(&condition_image_path(root, case, sample)?)?;
            let expected = native_size(&native)?;
            if actual != expected {
                return Err(format!("工况 {case} 的原图尺寸已变，请重新应用该工况的 ROI / Mask。"));
            }
        }
        return Ok(Some(native));
    }
    let shared = shared_directory(root, false)?;
    if let Some(native) = regular_file(shared.join(NATIVE))? {
        if let Some(sample) = image_names(root, case)?.first() {
            let actual = image_size(&condition_image_path(root, case, sample)?)?;
            let expected = shared_size(&shared, &native)?;
            if actual != expected {
                if let Some(local) = regular_file(folder.join(NATIVE))? {
                    if native_size(&local)? == actual {
                        return Ok(Some(local));
                    }
                }
                return Err(format!("工况原图为 {} × {}，实验共享 ROI / Mask 为 {} × {}。请先在「ROI 与 Mask」为当前工况应用独立配置。",
                    actual.0, actual.1, expected.0, expected.1));
            }
        }
        return Ok(Some(native));
    }
    regular_file(folder.join(NATIVE))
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
        if !matches!(action.as_str(), "load" | "validate" | "offset" | "parallel" | "collinear" | "align" | "review" | "save" | "apply" | "targets" | "assign") {
            return Err("未知的 ROI / Mask 操作。".into());
        }
        let _write = if matches!(action.as_str(), "save" | "apply" | "assign") {
            Some(WRITE_GEOMETRY.lock().map_err(|error| error.to_string())?)
        } else {
            None
        };
        let image = condition_image_path(&root, &case, &sample)?;
        let targets = || {
            let cases = data.as_ref().and_then(|value| value.get("cases")).ok_or("缺少目标工况。")?;
            serde_json::from_value::<Vec<CaseTarget>>(cases.clone()).map_err(|error| error.to_string())
        };
        if action == "targets" {
            let selected_size = image_size(&image)?;
            let selections: Vec<_> = targets()?.into_iter().map(|target| {
                let size = target_image(&root, &target).and_then(|path| image_size(&path)).ok();
                json!({"name": target.name, "size": size, "eligible": size == Some(selected_size)})
            }).collect();
            return Ok(json!(selections));
        }
        let assignments = if action == "assign" {
            prepare_assignments(&root, targets()?, image_size(&image)?)?
        } else {
            Vec::new()
        };
        let raw = raw_directory(&root, &case)?;
        let original_folder = case_directory(&raw)?;
        let assigned = assigned_native(original_folder)?.is_some();
        let folder = if assigned { original_folder.join(ASSIGNED) } else { original_folder.to_path_buf() };
        let python = crate::builtin_python::executable()?;
        let shared = shared_directory(&root, action == "apply")?;
        let shared_native = regular_file(shared.join(NATIVE))?;
        let shared_applied = shared_native.is_some();
        let _shared_write = if action == "apply" || (action == "save" && shared_applied) {
            Some(lock_shared_write(&shared)?)
        } else {
            None
        };
        let local_only = if assigned {
            true
        } else if let Some(native) = &shared_native {
            image_size(&image)? != shared_size(&shared, native)?
        } else {
            false
        };
        if action == "apply" && !local_only {
            regular_file(shared.join(PROJECT))?;
        }
        let legacy = if shared_applied && !local_only {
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
        let request = json!({"case": folder, "shared": shared, "image": image, "action": action, "legacy": legacy,
            "localOnly": local_only, "assigned": assigned, "assignments": assignments, "data": data});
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

#[cfg(test)]
mod tests {
    use super::*;

    fn write_test_native(path: &Path, height: u32) {
        let python = crate::builtin_python::executable().unwrap();
        let output = hidden_command(&python)
            .args(["-I", "-B", "-X", "utf8", "-c",
                "import h5py,sys; f=h5py.File(sys.argv[1],'w'); f['expected_image_size']=[[int(sys.argv[2]),1936]]; f.close()"])
            .arg(path).arg(height.to_string()).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn native_geometry_keeps_shared_roi_on_matching_sizes_and_requires_local_on_mismatch() {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("roi-scope-{}", job_id().unwrap())).unwrap();
        let root = fixture.0.to_str().unwrap();
        let shared = fixture.0.join("00_config").join(SHARED);
        fs::create_dir_all(&shared).unwrap();
        let shared_native = shared.join(NATIVE);
        write_test_native(&shared_native, 1472);
        fs::write(shared.join(PROJECT), br#"{"width":1936,"height":1472}"#).unwrap();
        for (case, height) in [("tall", 1472), ("short", 932)] {
            let raw = fixture.0.join(case).join("00_raw");
            fs::create_dir_all(&raw).unwrap();
            image::GrayImage::new(1936, height).save(raw.join("sample.png")).unwrap();
        }

        assert_eq!(native_geometry(root, "tall").unwrap(), Some(shared_native.clone()));
        assert!(native_geometry(root, "short").is_err());
        let select = |name: &str| CaseTarget { name: name.into(), sample: Some("sample.png".into()) };
        assert!(prepare_assignments(root, vec![select("tall"), select("short")], (1936, 1472)).is_err());
        assert!(!fixture.0.join("tall").join(ASSIGNED).exists());
        let targets = prepare_assignments(root, vec![select("tall")], (1936, 1472)).unwrap();
        assert_eq!(targets.len(), 1);
        let override_mat = fixture.0.join("tall").join(ASSIGNED).join(NATIVE);
        write_test_native(&override_mat, 1472);
        assert_eq!(native_geometry(root, "tall").unwrap(), Some(override_mat.clone()));
        fs::remove_file(override_mat).unwrap();
        fs::remove_file(shared.join(PROJECT)).unwrap();
        assert_eq!(native_geometry(root, "tall").unwrap(), Some(shared_native));
        assert!(native_geometry(root, "short").is_err());

        let local = fixture.0.join("short").join(NATIVE);
        write_test_native(&local, 1472);
        fs::write(fixture.0.join("short").join(PROJECT), br#"{"width":1936,"height":932}"#).unwrap();
        assert!(native_geometry(root, "short").is_err());
        write_test_native(&local, 932);
        assert_eq!(native_geometry(root, "short").unwrap(), Some(local));
    }
}
