use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
    process::Stdio,
};
use tauri::{ipc::Channel, Manager, Runtime};

use crate::{
    conditions::{blocking, image_names, raw_directory},
    mask_editor::native_geometry,
    piv_batch::run_matlab_reporting,
    pivlab::{copy_geometry, job_id, JobDirectory, Settings, PIV_JOB},
    pivlab_config::{batch_roi, load_roi, write_preprocessing},
    toolchain::hidden_command,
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
    let python = crate::builtin_python::executable()?;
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
    #[serde(rename = "backgroundSample", skip_serializing_if = "Option::is_none")]
    background_sample: Option<BackgroundSample>,
}

#[derive(Serialize)]
struct BackgroundSample {
    used: usize,
    available: usize,
}

fn preview_background_indices(images: usize, stride: usize) -> Vec<usize> {
    let groups = images / stride;
    let sample = groups.min((500 / stride).max(groups.saturating_mul(3).div_ceil(10)));
    if sample == groups {
        return (0..groups * stride).collect();
    }
    // A fixed seed makes repeated previews comparable across the two engines.
    let mut sampled = fastrand::Rng::with_seed(0).choose_multiple(0..groups, sample);
    sampled.sort_unstable();
    sampled.into_iter().flat_map(|group| group * stride..(group + 1) * stride).collect()
}

fn preview_background(raw: &Path, names: &[String], settings: &Settings) -> (Vec<PathBuf>, Option<BackgroundSample>) {
    if settings.background == "off" {
        return (Vec::new(), None);
    }
    let stride = if settings.pairing == "pairwise" { 2 } else { 1 };
    let files: Vec<_> = preview_background_indices(names.len(), stride).into_iter()
        .map(|index| raw.join(&names[index])).collect();
    let sample = BackgroundSample { used: files.len(), available: names.len() / stride * stride };
    (files, Some(sample))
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
        let files: Vec<_> = names.iter().take(10).map(|name| raw.join(name)).collect();
        let (background_files, sample) = preview_background(&raw, &names, &settings);
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let directory = JobDirectory::create(&cache, &format!("piv-preview-{}", job_id()?))?;
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { load_roi(&root, &case)? } else { None };
        run_python(&directory.0, json!({"files": files, "backgroundFiles": background_files,
            "settings": settings, "roi": legacy}),
            geometry.as_deref(), Some(&on_progress))?;
        read_preview(&directory.0, &names, &settings, sample)
    })
    .await
}

fn read_preview(directory: &Path, names: &[String], settings: &Settings, background_sample: Option<BackgroundSample>) -> Result<Preview, String> {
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
    Ok(Preview { frames, backgrounds, background_sample })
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
        let files: Vec<_> = names.iter().take(10).map(|name| raw.join(name)).collect();
        let (background_files, sample) = preview_background(&raw, &names, &settings);
        let geometry = native_geometry(&root, &case)?;
        let roi = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let job = JobDirectory::create(&cache, &format!("matlab-preview-{}", job_id()?))?;
        let directory = &job.0;
        copy_geometry(directory, roi.as_deref(), geometry.as_deref())?;
        write_preprocessing(directory, &settings)?;
        let frames = files.len();
        let backgrounds = background_files.len();
        run_matlab_reporting(directory, &json!({
            "files": files, "backgroundFiles": background_files, "destination": directory, "previewImages": frames,
            "hasRoi": roi.is_some(), "nativeGeometry": geometry.is_some(),
        }), |progress: PreviewProgress| {
            let completed = progress.completed + if progress.phase == "frames" { backgrounds } else { 0 };
            let _ = on_progress.send(PreviewProgress { completed, total: backgrounds + frames, ..progress });
        })?;
        read_preview(directory, &names, &settings, sample)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_only_large_preview_backgrounds_and_preserves_pairs() {
        let small: Vec<_> = (0..500).collect();
        assert_eq!(preview_background_indices(small.len(), 1), small);
        assert_eq!(preview_background_indices(501, 1).len(), 500);
        let sample = preview_background_indices(3000, 1);
        assert_eq!(sample.len(), 900);
        assert!(sample.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(sample.last().is_some_and(|last| *last >= 900));
        assert_eq!(sample, preview_background_indices(3000, 1));
        let pairs = preview_background_indices(3001, 2);
        assert_eq!(pairs.len(), 900);
        assert!(pairs.chunks_exact(2).all(|pair| pair[0] % 2 == 0 && pair[1] == pair[0] + 1 && pair[1] < 3000));
    }
}
