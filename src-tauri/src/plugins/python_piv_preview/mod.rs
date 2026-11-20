use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{fs, path::PathBuf};
use tauri::{ipc::Channel, Manager, Runtime};

use super::python_preprocessing::{run_python, run_python_script, PREVIEW_JOB};
use crate::{
    conditions::{blocking, image_names, raw_directory},
    experiment::{directory_exists, stage_name, STAGES},
    mask_editor::native_geometry,
    pivlab::{job_id, JobDirectory, Settings},
    pivlab_calculation::{effective_calculation, Calculation, Trial, TrialImages},
    pivlab_config::load_roi,
};

pub fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("python-piv-preview")
        .invoke_handler(tauri::generate_handler![trial, analyze])
        .build()
}

#[tauri::command]
async fn trial<R: Runtime>(
    app: tauri::AppHandle<R>, root: String, case: String, pair: usize,
    preprocessing: Settings, settings: Calculation,
) -> Result<Trial, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || {
        let _guard = PREVIEW_JOB.try_lock().map_err(|_| "已有预览正在生成。")?;
        preprocessing.validate()?;
        settings.validate()?;
        let images = TrialImages::load(&root, &case, pair, &preprocessing)?;
        let (files, first_frame) = if preprocessing.background == "off" {
            (&images.files[images.start..images.start + 2], 0)
        } else {
            (&images.files[..], images.start)
        };
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { load_roi(&root, &case)? } else { None };
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let job = JobDirectory::create(&cache, &format!("piv-preview-{}", job_id()?))?;
        fs::write(job.0.join("jasmine_vector_trial.py"), include_bytes!("jasmine_vector_trial.py"))
            .map_err(|error| error.to_string())?;
        run_python(&job.0, json!({
            "files": files, "settings": preprocessing, "roi": legacy,
            "calculation": settings, "firstFrame": first_frame,
        }), geometry.as_deref(), None)?;
        Trial::read(&job.0, images.names)
    }).await
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    phase: String,
    completed: usize,
    total: usize,
    elapsed_seconds: f64,
}

#[derive(Serialize)]
struct Event {
    #[serde(flatten)]
    progress: Progress,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<Trial>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    images: usize,
    pairs: usize,
    counts: [u64; 4],
    elapsed_seconds: f64,
}

#[derive(Serialize)]
struct AnalysisResult {
    path: PathBuf,
    #[serde(flatten)]
    summary: Summary,
}

#[tauri::command]
async fn analyze(
    root: String, case: String, images: usize, preprocessing: Settings,
    on_progress: Channel<Event>,
) -> Result<AnalysisResult, String> {
    blocking(move || {
        let _guard = PREVIEW_JOB.try_lock().map_err(|_| "已有 Python 任务正在运行。")?;
        preprocessing.validate()?;
        let options = effective_calculation(&root, &case)?;
        let names = image_names(&root, &case)?;
        if !(2..=names.len()).contains(&images) {
            return Err("请输入工况内可用的图像数量，至少 2 张。".into());
        }
        if preprocessing.pairing == "pairwise" && images % 2 != 0 {
            return Err("间隔配对需要偶数张图像。".into());
        }
        let raw = raw_directory(&root, &case)?;
        let case_folder = raw.parent().ok_or("无法读取工况目录。")?;
        let stage = case_folder.join(stage_name(case_folder, STAGES[1].0, STAGES[1].1)?);
        if !directory_exists(&stage)? {
            match fs::create_dir(&stage) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && directory_exists(&stage)? => (),
                Err(error) => return Err(error.to_string()),
            }
        }
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { load_roi(&root, &case)? } else { None };
        let files: Vec<_> = names[..images].iter().map(|file| raw.join(file)).collect();
        let backgrounds: Vec<_> = if preprocessing.background == "off" {
            Vec::new()
        } else {
            names.iter().map(|file| raw.join(file)).collect()
        };
        let id = job_id()?;
        let job = JobDirectory::create(&stage, &format!(".python-piv-{id}"))?;
        fs::write(job.0.join("jasmine_vector_trial.py"), include_bytes!("jasmine_vector_trial.py"))
            .map_err(|error| error.to_string())?;
        fs::write(job.0.join("jasmine_batch.py"), include_bytes!("jasmine_batch.py"))
            .map_err(|error| error.to_string())?;
        run_python_script(&job.0, json!({
            "files": files, "sourceDirectory": raw, "backgroundFiles": backgrounds, "settings": preprocessing,
            "roi": legacy, "calculation": options,
        }), geometry.as_deref(), "jasmine_batch.py", |line| {
            if let Ok(progress) = serde_json::from_str::<Progress>(line) {
                let preview = if progress.phase == "sample" {
                    Trial::read(&job.0, [names[0].clone(), names[1].clone()]).ok()
                } else { None };
                let _ = on_progress.send(Event { progress, preview });
            }
        })?;
        let summary: Summary = serde_json::from_slice(
            &fs::read(job.0.join("summary.json")).map_err(|error| error.to_string())?
        ).map_err(|error| format!("无法读取处理摘要：{error}"))?;
        let pairs = if preprocessing.pairing == "pairwise" { images / 2 } else { images - 1 };
        if summary.images != images || summary.pairs != pairs {
            return Err("生成的结果数量不完整。".into());
        }
        let path = stage.join(format!("python-piv-{id}.mat"));
        fs::rename(job.0.join("vectors.mat"), &path)
            .map_err(|error| format!("无法发布 MAT 结果：{error}"))?;
        Ok(AnalysisResult { path, summary })
    }).await
}
