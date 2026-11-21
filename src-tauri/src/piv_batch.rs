use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};
use tauri::ipc::Channel;

use crate::{
    conditions::{blocking, image_names, raw_directory},
    experiment::{directory_exists, stage_name, STAGES, TECPLOT_STAGE},
    mask_editor::native_geometry,
    pivlab::{copy_geometry, job_id, run_matlab, JobDirectory, Settings, PIV_JOB},
    piv_checkpoint::{self, Checkpoint},
    piv_dat,
    pivlab_calculation::{effective_calculation, write_vector_scripts, EffectiveCalculation, Trial},
    pivlab_config::{batch_roi, load_roi, roi_dir, write_preprocessing},
    plugins::python_preprocessing::run_python_script,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    pub(crate) phase: String,
    completed: usize,
    total: usize,
    elapsed_seconds: f64,
    #[serde(default)]
    skipped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    configuration: Option<Value>,
}

impl Progress {
    pub(crate) fn step(channel: &Channel<Event>, phase: &str, completed: usize, total: usize) {
        let _ = channel.send(Event {
            progress: Self { phase: phase.into(), completed, total, elapsed_seconds: 0.0, skipped: false, configuration: None },
            preview: None,
        });
    }
    pub(crate) fn configuration(channel: &Channel<Event>, configuration: Value) {
        let _ = channel.send(Event {
            progress: Self {
                phase: "configuration".into(), completed: 0, total: 0, elapsed_seconds: 0.0,
                skipped: false, configuration: Some(configuration),
            },
            preview: None,
        });
    }

}

#[derive(Serialize)]
pub(crate) struct Event {
    #[serde(flatten)]
    pub(crate) progress: Progress,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) preview: Option<Trial>,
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
pub(crate) struct BatchResult {
    path: PathBuf,
    format: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    sessions: Option<SessionFiles>,
    #[serde(flatten)]
    summary: Summary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionFiles {
    fft: PathBuf,
    image_validation: PathBuf,
}

impl SessionFiles {
    fn in_directory(path: &Path) -> Option<Self> {
        let fft = path.join("01_fft_session.mat");
        let image_validation = path.join("02_image_validation_session.mat");
        if fft.is_file() && image_validation.is_file() {
            Some(Self { fft, image_validation })
        } else {
            None
        }
    }

    fn publish(working: &Path, output: &Path) -> Result<Self, String> {
        if directory_exists(output)? {
            return Self::in_directory(output).ok_or_else(|| format!("PIVlab Session 批次不完整：{}", output.display()));
        }
        let staging = working.join("session");
        if Self::in_directory(&staging).is_none() {
            return Err("MATLAB 未保存完整的 FFT 和图像校核 Session。".into());
        }
        let parent = output.parent().ok_or("找不到 PIVlab Session 目录。")?;
        if !directory_exists(parent)? {
            match fs::create_dir(parent) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && directory_exists(parent)? => (),
                Err(error) => return Err(format!("无法创建 PIVlab Session 目录：{error}")),
            }
        }
        fs::rename(staging, output).map_err(|error| format!("无法发布 PIVlab Session：{error}"))?;
        Self::in_directory(output).ok_or_else(|| format!("未找到两份 PIVlab Session：{}", output.display()))
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum BatchOutcome {
    Finished(BatchResult),
    Paused { paused: bool },
}

#[tauri::command]
pub(crate) fn pause_piv_batch(run_id: String) -> Result<(), String> {
    piv_checkpoint::request_pause(run_id)
}

fn geometry_source(root: &str, case: &str) -> Result<Value, String> {
    if let Some(path) = native_geometry(root, case)? {
        Ok(json!({ "source": "native", "path": path }))
    } else if let Some(roi) = load_roi(root, case)? {
        Ok(json!({ "source": "legacy", "path": roi_dir(root, case)?.join("roi.mat"), "rect": roi.rect }))
    } else {
        Ok(json!({ "source": "none" }))
    }
}

pub(crate) fn configuration(root: &str, case: &str, calculation: Result<&EffectiveCalculation, &str>) -> Value {
    let geometry = geometry_source(root, case);
    let issues = calibration_issues(calculation.as_ref().err().copied(), geometry.as_ref().err());
    json!({ "calculation": calculation.ok(), "geometry": geometry.ok(), "issues": issues })
}

fn calibration_issues(calculation: Option<&str>, geometry: Option<&String>) -> Vec<String> {
    let mut issues = Vec::new();
    if let Some(error) = calculation {
        issues.push(format!("计算参数读取失败：{error}"));
    }
    if let Some(error) = geometry {
        issues.push(format!("ROI / Mask 读取失败：{error}"));
    }
    issues
}

#[tauri::command]
pub(crate) async fn inspect_piv_batch(root: String, case: String) -> Result<Value, String> {
    blocking(move || {
        let calculation = effective_calculation(&root, &case);
        Ok(configuration(&root, &case, calculation.as_ref().map_err(String::as_str)))
    }).await
}

pub(crate) fn dat_stage(case: &Path) -> Result<PathBuf, String> {
    Ok(case.join(stage_name(case, TECPLOT_STAGE.0, TECPLOT_STAGE.1)?))
}

#[tauri::command]
pub(crate) async fn analyze_pivlab_batch(
    root: String, case: String, images: usize, preprocessing: Settings, python_preprocessing: Option<bool>,
    on_progress: Channel<Event>, run_id: Option<String>,
) -> Result<BatchOutcome, String> {
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有 PIVlab 任务正在运行。")?;
        preprocessing.validate()?;
        let options = effective_calculation(&root, &case)?;
        Progress::step(&on_progress, "read", 0, images);
        let raw = raw_directory(&root, &case)?;
        let names = image_names(&root, &case)?;
        let stride = if preprocessing.pairing == "pairwise" { 2 } else { 1 };
        if !(2..=names.len()).contains(&images) || images % stride != 0 {
            return Err("图像数量超出工况范围，间隔配对需要偶数张图像。".into());
        }
        Progress::step(&on_progress, "read", images, images);
        let files: Vec<_> = names.iter().map(|name| raw.join(name)).collect();
        let folder = raw.parent().ok_or("无法读取工况目录。")?;
        let stage = folder.join(stage_name(folder, STAGES[1].0, STAGES[1].1)?);
        if !directory_exists(&stage)? {
            fs::create_dir(&stage).map_err(|error| format!("无法创建 PIVlab 目录：{error}"))?;
        }
        let id = match run_id {
            Some(id) => { piv_checkpoint::validate_id(&id)?; id }
            None => job_id()?,
        };
        let output = dat_stage(folder)?;
        let (checkpoint, temporary) = if python_preprocessing == Some(true) {
            (None, Some(JobDirectory::create(&stage, &format!(".matlab-piv-{id}"))?))
        } else {
            (Some(Checkpoint::open(&stage, &id, "matlab")?), None)
        };
        let directory = match (&checkpoint, &temporary) {
            (Some(job), _) => &job.directory,
            (_, Some(job)) => &job.0,
            _ => unreachable!("batch job always has one working directory"),
        };
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
        let session_output = stage.join("session").join(&id);
        let mut request = json!({
            "files": files, "names": names, "sourceDirectory": raw, "destination": directory,
            "hasRoi": legacy.is_some(), "nativeGeometry": geometry.is_some(),
            "analysis": &options.settings, "analysisImages": images, "preprocessing": preprocessing,
        });
        if let Some(job) = &checkpoint {
            request["checkpoint"] = json!(true);
            request["pauseFile"] = json!(job.pause_file());
            request["legacyRoi"] = json!(if geometry.is_none() { load_roi(&root, &case)? } else { None });
            let sources = if preprocessing.background == "off" { &files[..images] } else { &files[..] };
            job.set_signature(&request, sources, geometry.as_deref())?;
        }
        Progress::configuration(&on_progress, configuration(&root, &case, Ok(&options)));
        if directory.join("summary.json").is_file() {
            if SessionFiles::in_directory(&session_output).is_some() || SessionFiles::in_directory(&directory.join("session")).is_some() {
                let sessions = SessionFiles::publish(directory, &session_output)?;
                Progress::step(&on_progress, "fftSession", 1, 1);
                Progress::step(&on_progress, "session", 1, 1);
                return finish_dat(directory, &output, &id, &names[..images], stride, checkpoint.as_ref(), Some(sessions), &on_progress);
            }
            // An older completed DAT job may be reported again after its workspace has been cleaned.
            if !directory.join("dat-grid.bin").exists() {
                return finish_dat(directory, &output, &id, &names[..images], stride, checkpoint.as_ref(), None, &on_progress);
            }
        }
        copy_geometry(directory, legacy.as_deref(), geometry.as_deref())?;
        write_preprocessing(directory, &preprocessing)?;
        write_vector_scripts(directory)?;
        for (file, script) in [
            ("jasmine_batch_vectors.m", include_str!("jasmine_batch_vectors.m")),
            ("jasmine_save_sessions.m", include_str!("jasmine_save_sessions.m")),
            ("jasmine_session_results.m", include_str!("jasmine_session_results.m")),
        ] {
            fs::write(directory.join(file), script).map_err(|error| error.to_string())?;
        }
        let prepared = if python_preprocessing == Some(true) {
            let prepared = JobDirectory::create(directory, "prepared")?;
            prepare_with_python(&prepared.0, &files, 0, images, &preprocessing, &root, &case,
                geometry.as_deref(), |progress| {
                    let _ = on_progress.send(Event { progress, preview: None });
                })?;
            Some(prepared)
        } else { None };
        if let Some(prepared) = &prepared {
            request["prepared"] = json!(prepared.0);
        }
        run_matlab_reporting(directory, &request, |progress: Progress| {
            let preview = if progress.phase == "sample" {
                Trial::read(directory, [names[0].clone(), names[1].clone()]).ok()
            } else { None };
            let _ = on_progress.send(Event { progress, preview });
        })?;
        if directory.join("paused.json").is_file() {
            return Ok(BatchOutcome::Paused { paused: true });
        }
        let sessions = SessionFiles::publish(directory, &session_output)?;
        finish_dat(directory, &output, &id, &names[..images], stride, checkpoint.as_ref(), Some(sessions), &on_progress)
    }).await
}

pub(crate) fn finish_dat(
    directory: &Path, output: &Path, id: &str, names: &[String], stride: usize,
    checkpoint: Option<&Checkpoint>, sessions: Option<SessionFiles>, channel: &Channel<Event>,
) -> Result<BatchOutcome, String> {
    let summary: Summary = serde_json::from_slice(
        &fs::read(directory.join("summary.json")).map_err(|error| error.to_string())?,
    ).map_err(|error| format!("无法读取处理摘要：{error}"))?;
    if summary.images != names.len() || summary.pairs != (names.len() - 2) / stride + 1 {
        return Err("生成的矢量结果数量不完整。".into());
    }
    let pause_file = checkpoint.map(Checkpoint::pause_file);
    let path = piv_dat::export(directory, output, id, names, stride, pause_file.as_deref(),
        |done, total| Progress::step(channel, "export", done, total))?;
    let Some(path) = path else { return Ok(BatchOutcome::Paused { paused: true }); };
    if let Some(job) = checkpoint { job.cleanup(); }
    Ok(BatchOutcome::Finished(BatchResult { path, format: "dat", sessions, summary }))
}

pub(crate) fn run_matlab_reporting<T: DeserializeOwned>(
    directory: &Path, request: &serde_json::Value, mut report: impl FnMut(T),
) -> Result<(), String> {
    let path = directory.join("progress.ndjson");
    match fs::remove_file(&path) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(error.to_string()),
    }
    thread::scope(|scope| {
        let worker = scope.spawn(|| run_matlab(directory, request));
        let mut file = None;
        let mut pending = Vec::new();
        loop {
            let finished = worker.is_finished();
            if file.is_none() {
                file = fs::File::open(&path).ok();
            }
            if let Some(file) = &mut file {
                let _ = file.read_to_end(&mut pending);
                if let Some(end) = pending.iter().rposition(|&byte| byte == b'\n') {
                    for line in pending[..end].split(|&byte| byte == b'\n') {
                        if let Ok(progress) = serde_json::from_slice(line) {
                            report(progress);
                        }
                    }
                    pending.drain(..=end);
                }
            }
            if finished {
                return worker.join().map_err(|_| "MATLAB 进程异常退出。")?;
            }
            thread::sleep(Duration::from_millis(250));
        }
    })
}

pub(crate) fn prepare_with_python(
    directory: &Path, files: &[PathBuf], start: usize, images: usize, settings: &Settings,
    root: &str, case: &str, geometry: Option<&Path>, mut report: impl FnMut(Progress),
) -> Result<(), String> {
    let roi = if geometry.is_none() { crate::pivlab_config::load_roi(root, case)? } else { None };
    run_python_script(directory, json!({
        "files": files, "settings": settings, "roi": roi, "firstFrame": start, "prepareImages": images,
    }), geometry, "jasmine_preview.py", |line| {
        if let Ok(progress) = serde_json::from_str(line) {
            report(progress);
        }
    })
}

pub(crate) fn prepare_with_matlab(
    directory: &Path, files: &[PathBuf], start: usize, images: usize, settings: &Settings,
    root: &str, case: &str, geometry: Option<&Path>, pause_file: Option<&Path>, report: impl FnMut(Progress),
) -> Result<(), String> {
    let roi = if geometry.is_none() { batch_roi(root, case)? } else { None };
    copy_geometry(directory, roi.as_deref(), geometry)?;
    write_preprocessing(directory, settings)?;
    let mut request = json!({
        "files": files, "destination": directory, "firstFrame": start + 1, "prepareImages": images,
        "hasRoi": roi.is_some(), "nativeGeometry": geometry.is_some(),
    });
    if let Some(pause_file) = pause_file {
        request["checkpoint"] = json!(true);
        request["pauseFile"] = json!(pause_file);
    }
    run_matlab_reporting(directory, &request, report)
}
