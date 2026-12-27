use serde_json::json;
use std::fs;
use tauri::{ipc::Channel, Manager, Runtime};

use super::python_preprocessing::{run_python, run_python_script};
use crate::{
    conditions::{blocking, case_directory, image_names, raw_directory},
    experiment::{directory_exists, stage_name, STAGES},
    mask_editor::native_geometry,
    piv_batch::{batch_image_prefix, configuration, dat_stage, finish_dat, prepare_with_matlab, BatchOutcome, Event, Progress},
    piv_checkpoint as checkpoint,
    piv_dat::{Engine, ExportOptions, RunEngines},
    piv_preprocessed::PreparedImages,
    pivlab::{job_id, JobDirectory, Settings, PIV_JOB},
    pivlab_calculation::{effective_calculation, Calculation, Trial, TrialImages},
    pivlab_config::{batch_roi, load_roi},
};

pub fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("python-piv-preview")
        .invoke_handler(tauri::generate_handler![trial, analyze])
        .build()
}

#[tauri::command]
async fn trial<R: Runtime>(
    app: tauri::AppHandle<R>, root: String, case: String, pair: usize,
    preprocessing: Settings, settings: Calculation, python_preprocessing: Option<bool>,
) -> Result<Trial, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有预览正在生成。")?;
        preprocessing.validate()?;
        settings.validate()?;
        let images = TrialImages::load(&root, &case, pair, &preprocessing)?;
        let (files, first_frame) = if preprocessing.background == "off" && python_preprocessing != Some(false) {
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
        let prepared = if python_preprocessing == Some(false) {
            let prepared = JobDirectory::create(&job.0, "prepared")?;
            prepare_with_matlab(&prepared.0, files, first_frame, 2, &preprocessing, &root, &case,
                geometry.as_deref(), None, false, |_| {})?;
            Some(prepared)
        } else { None };
        let mut request = json!({
            "files": files, "settings": preprocessing, "roi": legacy,
            "calculation": settings, "firstFrame": first_frame,
        });
        if let Some(prepared) = &prepared {
            request["prepared"] = json!(prepared.0);
        }
        run_python(&job.0, request, geometry.as_deref(), None)?;
        Trial::read(&job.0, images.names)
    }).await
}

#[tauri::command]
async fn analyze(
    root: String, case: String, images: usize, preprocessing: Settings,
    on_progress: Channel<Event>, python_preprocessing: Option<bool>, run_id: Option<String>, reuse_preprocessed: Option<bool>,
    dat_format: Option<String>, performance_mode: Option<String>,
) -> Result<BatchOutcome, String> {
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有 Python 任务正在运行。")?;
        let id = checkpoint::batch_id(run_id)?;
        preprocessing.validate()?;
        let options = effective_calculation(&root, &case)?;
        Progress::step(&on_progress, "read", 0, images);
        let available = image_names(&root, &case)?;
        let stride = if preprocessing.pairing == "pairwise" { 2 } else { 1 };
        let names = batch_image_prefix(&available, images, stride)?;
        let mut export = ExportOptions::parse(dat_format.as_deref(), performance_mode.as_deref())?;
        Progress::step(&on_progress, "read", images, images);
        let raw = raw_directory(&root, &case)?;
        let case_folder = case_directory(&root, &case)?;
        let stage = case_folder.join(stage_name(&case_folder, STAGES[1].0, STAGES[1].1)?);
        if !directory_exists(&stage)? {
            match fs::create_dir(&stage) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && directory_exists(&stage)? => (),
                Err(error) => return Err(error.to_string()),
            }
        }
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { load_roi(&root, &case)? } else { None };
        let files: Vec<_> = names.iter().map(|file| raw.join(file)).collect();
        let backgrounds: Vec<_> = if preprocessing.background == "off" {
            Vec::new()
        } else {
            available.iter().map(|name| raw.join(name)).collect()
        };
        let job = checkpoint::Checkpoint::open(&stage, &id, "python")?;
        let directory = &job.directory;
        let output = dat_stage(&case_folder)?;
        let mut request = json!({
            "files": files, "sourceDirectory": raw, "backgroundFiles": backgrounds, "settings": preprocessing,
            "roi": legacy, "calculation": &options.settings,
        });
        let prepared = if python_preprocessing == Some(false) { Some(directory.join("prepared")) } else { None };
        let engines = RunEngines {
            preprocessing: Engine::from_python(prepared.is_none()),
            vectors: Engine::Python,
        };
        if let Some(prepared) = &prepared {
            request["prepared"] = json!(prepared);
            if let Some(reuse) = reuse_preprocessed { request["reusePreprocessed"] = json!(reuse); }
        }
        let sources = if backgrounds.is_empty() { &files } else { &backgrounds };
        if export.format == crate::piv_dat::DatFormat::Compact5 {
            request["datFormat"] = json!(export.format);
        }
        if let Err(error) = job.set_signature(&request, sources, geometry.as_deref()) {
            // Pre-compact checkpoints have no format in their signature.
            if dat_format.is_some() { return Err(error); }
            request.as_object_mut().unwrap().remove("datFormat");
            job.set_signature(&request, sources, geometry.as_deref())?;
            export.format = crate::piv_dat::DatFormat::Extended14;
        }
        Progress::configuration(&on_progress, configuration(&root, &case, Ok(&options)));
        if directory.join("summary.json").is_file() {
            return finish_dat(directory, &output, &id, names, stride, Some(&job), None, engines, export, &on_progress);
        }
        fs::write(directory.join("jasmine_vector_trial.py"), include_bytes!("jasmine_vector_trial.py"))
            .map_err(|error| error.to_string())?;
        fs::write(directory.join("jasmine_batch.py"), include_bytes!("jasmine_batch.py"))
            .map_err(|error| error.to_string())?;
        if let Some(prepared) = prepared {
            let cache = if let Some(reuse) = reuse_preprocessed {
                let legacy = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
                Some(PreparedImages::open(&case_folder, &raw, &available, &preprocessing, geometry.as_deref(),
                    legacy.as_deref(), prepared.clone(), &id, images, reuse)?)
            } else { None };
            if !directory_exists(&prepared)? {
                fs::create_dir(&prepared).map_err(|error| error.to_string())?;
            }
            let complete = prepared.join("complete");
            let reused = cache.as_ref().is_some_and(|cache| cache.reused);
            if !complete.is_file() && !cache.as_ref().is_some_and(PreparedImages::ready) {
                checkpoint::clear_pause(&prepared)?;
                prepare_with_matlab(&prepared, sources, 0, images, &preprocessing, &root, &case,
                    geometry.as_deref(), Some(&job.pause_file()), cache.is_some(), |progress| {
                        let _ = on_progress.send(Event { progress, preview: None });
                    })?;
                if prepared.join("paused.json").is_file() {
                    return Ok(BatchOutcome::Paused { paused: true });
                }
                fs::write(complete, []).map_err(|error| error.to_string())?;
            }
            if let Some(cache) = &cache {
                if reused { Progress::notice(&on_progress, "复用工况已保存的 MATLAB 预处理图片。"); }
                if cache.publish()? { Progress::notice(&on_progress, "MATLAB 预处理图片已保存，可在视频页扫描。"); }
            }
            if !backgrounds.is_empty() {
                let count = if preprocessing.pairing == "pairwise" { backgrounds.len() / 2 * 2 } else { backgrounds.len() };
                Progress::step(&on_progress, "background", count, count);
            }
            Progress::step(&on_progress, "preprocess", images, images);
        }
        run_python_script(directory, request, geometry.as_deref(), "jasmine_batch.py", |line| {
            if let Ok(progress) = serde_json::from_str::<Progress>(line) {
                let preview = if progress.phase == "sample" {
                    Trial::read(directory, [names[0].clone(), names[1].clone()]).ok()
                } else { None };
                let _ = on_progress.send(Event { progress, preview });
            }
        })?;
        if directory.join("paused.json").is_file() {
            return Ok(BatchOutcome::Paused { paused: true });
        }
        finish_dat(directory, &output, &id, names, stride, Some(&job), None, engines, export, &on_progress)
    }).await
}
