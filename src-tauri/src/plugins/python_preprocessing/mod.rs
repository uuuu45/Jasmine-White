use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead, BufReader},
    path::Path,
    process::Stdio,
};
use tauri::{ipc::Channel, Manager, Runtime};

use crate::{
    conditions::{blocking, image_names, raw_directory},
    mask_editor::native_geometry,
    piv_batch::run_matlab_reporting,
    pivlab::{copy_geometry, job_id, JobDirectory, Settings, PIV_JOB},
    pivlab_config::{batch_roi, load_roi, write_preprocessing},
    toolchain::{detect_mask_python, detect_python, hidden_command},
};

pub fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("python-preprocessing")
        .invoke_handler(tauri::generate_handler![preview])
        .build()
}

pub(super) fn run_python(
    directory: &Path, request: Value, geometry: Option<&Path>, on_progress: Option<&Channel<PreviewProgress>>,
) -> Result<(), String> {
    run_python_script(directory, request, geometry, "jasmine_preview.py", |line| {
        if let (Some(on_progress), Ok(progress)) = (on_progress, serde_json::from_str::<PreviewProgress>(line)) {
            let _ = on_progress.send(progress);
        }
    })
}

pub(crate) fn run_python_script(
    directory: &Path, mut request: Value, geometry: Option<&Path>, script: &str, mut on_message: impl FnMut(&str),
) -> Result<(), String> {
    let python = if geometry.is_some() {
        detect_mask_python().ok_or("读取已应用的 ROI / Mask 需要工具链中的编辑环境。")?
    } else {
        detect_python().or_else(detect_mask_python).ok_or("未检测到可使用 NumPy 和 Pillow 的 Python。")?
    };
    if let Some(geometry) = geometry {
        fs::copy(geometry, directory.join("roi_mask.mat")).map_err(|error| error.to_string())?;
    }
    request["nativeGeometry"] = json!(geometry.is_some());
    fs::write(directory.join("request.json"), request.to_string()).map_err(|error| error.to_string())?;
    fs::write(directory.join("jasmine_preview.py"), include_bytes!("jasmine_preview.py"))
        .map_err(|error| error.to_string())?;
    let log = directory.join("preview-error.log");
    let stderr = fs::File::create(&log).map_err(|error| error.to_string())?;
    let mut child = hidden_command(&python)
        .current_dir(directory)
        .env("OPENBLAS_NUM_THREADS", "1")
        .env("OMP_NUM_THREADS", "1")
        .env("MKL_NUM_THREADS", "1")
        .args(["-I", "-B", "-X", "utf8", script])
        .stdout(Stdio::piped())
        .stderr(Stdio::from(stderr))
        .spawn()
        .map_err(|error| format!("无法启动 Python：{error}"))?;
    let stdout = child.stdout.take().expect("piped preview stdout");
    let reported = BufReader::new(stdout).lines().try_for_each(|line| -> io::Result<()> {
        on_message(&line?);
        Ok(())
    });
    let status = child.wait().map_err(|error| error.to_string())?;
    if !status.success() {
        let stderr = fs::read_to_string(log).unwrap_or_default();
        let detail = stderr.lines().rfind(|line| !line.trim().is_empty());
        return Err(format!("Python 处理失败：{}", detail.unwrap_or("处理进程异常退出。")));
    }
    reported.map_err(|error| error.to_string())?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct ImageData {
    width: u32,
    height: u32,
    histogram: Vec<f64>,
    #[serde(default)]
    url: String,
}

fn preview_image(directory: &Path, index: usize, kind: &str) -> Result<ImageData, String> {
    let file = directory.join(format!("{kind}-{index}"));
    let metadata = fs::read(file.with_extension("json"))
        .map_err(|error| format!("预览元数据未生成：{error}"))?;
    let mut data: ImageData =
        serde_json::from_slice(&metadata).map_err(|error| error.to_string())?;
    let image = fs::read(file.with_extension("png")).map_err(|error| error.to_string())?;
    data.url = format!("data:image/png;base64,{}", STANDARD.encode(image));
    Ok(data)
}

#[derive(Serialize)]
pub struct Frame {
    name: String,
    raw: ImageData,
    processed: ImageData,
}

#[derive(Serialize)]
pub struct Preview {
    frames: Vec<Frame>,
    backgrounds: Vec<ImageData>,
}

#[derive(Serialize, Deserialize)]
pub struct PreviewProgress {
    phase: String,
    completed: usize,
    total: usize,
}

#[tauri::command]
async fn preview<R: Runtime>(
    app: tauri::AppHandle<R>,
    root: String,
    case: String,
    settings: Settings,
    on_progress: Channel<PreviewProgress>,
) -> Result<Preview, String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?;
    blocking(move || {
        let _guard = PIV_JOB
            .try_lock()
            .map_err(|_| "已有预览正在生成。")?;
        settings.validate()?;
        let raw = raw_directory(&root, &case)?;
        let names = image_names(&root, &case)?;
        if names.len() < 2 {
            return Err("此工况至少需要两张原始图像。".into());
        }
        let files = names.iter().map(|name| raw.join(name).to_string_lossy().into_owned()).collect::<Vec<_>>();
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let directory = JobDirectory::create(&cache, &format!("piv-preview-{}", job_id()?))?;
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { load_roi(&root, &case)? } else { None };
        let sources = if settings.background == "off" { &files[..files.len().min(10)] } else { &files[..] };
        run_python(&directory.0, json!({"files": sources, "settings": settings, "roi": legacy}),
            geometry.as_deref(), Some(&on_progress))?;
        read_preview(&directory.0, &names, &settings)
    })
    .await
}

fn read_preview(directory: &Path, names: &[String], settings: &Settings) -> Result<Preview, String> {
    let frames = names
        .iter()
        .take(10)
        .enumerate()
        .map(|(index, name)| {
            Ok(Frame {
                name: name.clone(),
                raw: preview_image(directory, index + 1, "raw")?,
                processed: preview_image(directory, index + 1, "processed")?,
            })
        })
        .collect::<Result<_, String>>()?;
    let background_count = match (settings.background.as_str(), settings.pairing.as_str()) {
        ("off", _) => 0,
        (_, "pairwise") => 2,
        _ => 1,
    };
    let backgrounds = (1..=background_count)
        .map(|index| preview_image(directory, index, "background"))
        .collect::<Result<_, String>>()?;
    Ok(Preview { frames, backgrounds })
}

#[tauri::command]
pub async fn preview_matlab_preprocessing(
    app: tauri::AppHandle, root: String, case: String, settings: Settings, on_progress: Channel<PreviewProgress>,
) -> Result<Preview, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有 PIV 任务正在运行。")?;
        settings.validate()?;
        let raw = raw_directory(&root, &case)?;
        let names = image_names(&root, &case)?;
        if names.len() < 2 {
            return Err("此工况至少需要两张原始图像。".into());
        }
        let files: Vec<_> = names.iter().map(|name| raw.join(name)).collect();
        let geometry = native_geometry(&root, &case)?;
        let roi = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let job = JobDirectory::create(&cache, &format!("matlab-preview-{}", job_id()?))?;
        let directory = &job.0;
        copy_geometry(directory, roi.as_deref(), geometry.as_deref())?;
        write_preprocessing(directory, &settings)?;
        let frames = names.len().min(10);
        let sources = if settings.pairing == "pairwise" { names.len()/2*2 } else { names.len() };
        let backgrounds = if settings.background == "off" { 0 } else { sources };
        run_matlab_reporting(directory, &json!({
            "files": files, "destination": directory, "previewImages": frames,
            "hasRoi": roi.is_some(), "nativeGeometry": geometry.is_some(),
        }), |progress: PreviewProgress| {
            let completed = progress.completed + if progress.phase == "frames" { backgrounds } else { 0 };
            let _ = on_progress.send(PreviewProgress { completed, total: backgrounds + frames, ..progress });
        })?;
        read_preview(directory, &names, &settings)
    }).await
}
