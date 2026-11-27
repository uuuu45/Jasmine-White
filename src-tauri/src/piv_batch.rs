use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    thread,
    time::{Duration, SystemTime},
};
use tauri::ipc::Channel;

use crate::{
    conditions::{blocking, case_directories, experiment_root, image_names, raw_directory},
    experiment::{directory_exists, is_link, stage_name, STAGES, TECPLOT_STAGE},
    mask_editor::native_geometry,
    pivlab::{copy_geometry, run_matlab_worker, JobDirectory, MatlabFailure, Settings, PIV_JOB},
    piv_checkpoint::{self, Checkpoint},
    piv_dat::{self, Engine, RunEngines},
    piv_preprocessed::PreparedImages,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    output_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

impl Progress {
    pub(crate) fn new(phase: &str, completed: usize, total: usize) -> Self {
        Self { phase: phase.into(), completed, total, elapsed_seconds: 0.0, skipped: false,
            configuration: None, output_path: None, message: None }
    }

    pub(crate) fn step(channel: &Channel<Event>, phase: &str, completed: usize, total: usize) {
        let _ = channel.send(Event {
            progress: Self::new(phase, completed, total),
            preview: None,
        });
    }
    pub(crate) fn configuration(channel: &Channel<Event>, configuration: Value) {
        let _ = channel.send(Event {
            progress: Self { configuration: Some(configuration), ..Self::new("configuration", 0, 0) },
            preview: None,
        });
    }

    pub(crate) fn notice(channel: &Channel<Event>, message: &str) {
        let _ = channel.send(Event {
            progress: Self { message: Some(message.into()), ..Self::new("notice", 0, 0) },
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
    #[serde(deserialize_with = "deserialize_counts")]
    counts: [u64; 4],
    elapsed_seconds: f64,
}

fn deserialize_counts<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<[u64; 4], D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Count {
        Integer(u64),
        MatlabNumber(f64),
    }

    let values = <[Count; 4]>::deserialize(deserializer)?;
    let mut counts = [0; 4];
    for (count, value) in counts.iter_mut().zip(values) {
        *count = match value {
            Count::Integer(value) => value,
            Count::MatlabNumber(value) if (0.0..=9_007_199_254_740_991.0).contains(&value) && value.fract() == 0.0 => value as u64,
            Count::MatlabNumber(_) => return Err(serde::de::Error::custom("矢量数量必须是可精确表示的非负整数")),
        };
    }
    Ok(counts)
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
    const FFT: &'static str = "01_fft_session.mat";
    const VALIDATED: &'static str = "02_image_validation_session.mat";

    pub(crate) fn in_directory(path: &Path) -> Option<Self> {
        Some(Self { fft: Self::path(path, "fftSession")?, image_validation: Self::path(path, "session")? })
    }

    fn path(directory: &Path, phase: &str) -> Option<PathBuf> {
        let name = match phase {
            "fftSession" => Self::FFT,
            "session" => Self::VALIDATED,
            _ => return None,
        };
        let path = directory.join(name);
        fs::symlink_metadata(&path).ok().filter(|file| file.is_file() && file.len() > 0).map(|_| path)
    }

    fn publish_staged(working: &Path, output: &Path) -> Result<(), String> {
        let parent = output.parent().ok_or("找不到 PIVlab Session 目录。")?;
        for path in [parent, output] {
            if !directory_exists(path)? {
                match fs::create_dir(path) {
                    Ok(()) => (),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && directory_exists(path)? => (),
                    Err(error) => return Err(format!("无法创建 PIVlab Session 目录：{error}")),
                }
            }
        }
        let staging = working.join("session");
        for phase in ["fftSession", "session"] {
            if let Some(staged) = Self::path(&staging, phase) {
                let target = output.join(staged.file_name().ok_or("无效的 PIVlab Session 文件名。")?);
                if !target.exists() {
                    fs::rename(staged, target).map_err(|error| format!("无法发布 PIVlab Session：{error}"))?;
                }
            }
        }
        Ok(())
    }

    fn report_existing(directory: &Path, channel: &Channel<Event>) {
        for phase in ["fftSession", "session"] {
            if let Some(path) = Self::path(directory, phase) {
                let _ = channel.send(Event {
                    progress: Progress { output_path: Some(path), ..Progress::new(phase, 1, 1) },
                    preview: None,
                });
            }
        }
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedRequest {
    checkpoint: bool,
    analysis_images: usize,
    preprocessing: Settings,
    reuse_preprocessed: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveredBatch {
    name: String,
    id: String,
    images: usize,
    preprocessing: Settings,
    reuse_preprocessed: Option<bool>,
    paused: bool,
    error: Option<String>,
    progress: Vec<Progress>,
}

#[derive(Deserialize)]
struct SavedVectorCursor {
    fft: usize,
    total: usize,
}

fn checkpoint_file(path: &Path) -> Option<fs::Metadata> {
    fs::symlink_metadata(path).ok().filter(|meta| meta.is_file() && !is_link(meta) && meta.len() > 0)
}

fn read_checkpoint_text(path: &Path, max_bytes: u64) -> Option<String> {
    if checkpoint_file(path)?.len() > max_bytes { return None; }
    let mut text = String::new();
    fs::File::open(path).ok()?.take(max_bytes + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 <= max_bytes).then_some(text)
}

fn recover_matlab_directory(name: &str, stage: &Path, directory: &Path) -> Option<(SystemTime, RecoveredBatch)> {
    let id = directory.file_name()?.to_str()?.strip_prefix(".matlab-piv-")?;
    piv_checkpoint::validate_id(id).ok()?;
    if !directory_exists(directory).ok()? { return None; }
    let signature = read_checkpoint_text(&directory.join("inputs.signature"), 64)?;
    let digest = signature.strip_prefix(piv_checkpoint::FORMAT)?;
    if digest.len() != 16 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) { return None; }
    let request_path = directory.join("request.json");
    let request: SavedRequest = serde_json::from_str(&read_checkpoint_text(&request_path, 8 * 1024 * 1024)?).ok()?;
    let paused = checkpoint_file(&directory.join("paused.json")).is_some()
        || fs::symlink_metadata(directory.join("pause.request")).is_ok_and(|meta| meta.is_file() && !is_link(&meta));
    if !request.checkpoint || request.analysis_images < 2 || request.preprocessing.validate().is_err()
        || (!paused && ["background-checkpoint.mat", "vector-checkpoint.json", "dat-grid.bin"].iter()
            .all(|file| checkpoint_file(&directory.join(file)).is_none())
            && !directory_exists(&directory.join("prepared-matlab")).ok()?)
    { return None; }

    let mut progress = vec![Progress::new("read", request.analysis_images, request.analysis_images)];
    let progress_path = directory.join("progress.ndjson");
    if let Some(text) = read_checkpoint_text(&progress_path, 8 * 1024 * 1024) {
        for mut entry in text.lines().filter_map(|line| serde_json::from_str::<Progress>(line).ok()) {
            if !matches!(entry.phase.as_str(), "background" | "preprocess" | "analysis" | "fftSession" | "velocityValidation" | "imageValidation" | "session") {
                continue;
            }
            entry.output_path = None;
            if let Some(previous) = progress.iter_mut().find(|previous| previous.phase == entry.phase) {
                if entry.completed >= previous.completed { *previous = entry; }
            } else { progress.push(entry); }
        }
    }
    if let Some(cursor) = read_checkpoint_text(&directory.join("vector-checkpoint.json"), 8192)
        .and_then(|text| serde_json::from_str::<SavedVectorCursor>(&text).ok())
        .filter(|cursor| cursor.fft <= cursor.total && cursor.total < request.analysis_images)
    {
        if let Some(step) = progress.iter_mut().find(|step| step.phase == "analysis") {
            step.completed = cursor.fft;
            step.total = cursor.total;
        } else { progress.push(Progress::new("analysis", cursor.fft, cursor.total)); }
    }
    let published_parent = stage.join("session");
    let published = published_parent.join(id);
    let staged = directory.join("session");
    for phase in ["fftSession", "session"] {
        let path = (directory_exists(&published_parent).unwrap_or(false) && directory_exists(&published).unwrap_or(false))
            .then(|| SessionFiles::path(&published, phase)).flatten()
            .or_else(|| directory_exists(&staged).unwrap_or(false).then(|| SessionFiles::path(&staged, phase)).flatten());
        if let Some(output_path) = path {
            if let Some(entry) = progress.iter_mut().find(|entry| entry.phase == phase) {
                entry.completed = 1;
                entry.total = 1;
                entry.output_path = Some(output_path);
            } else {
                progress.push(Progress { output_path: Some(output_path), ..Progress::new(phase, 1, 1) });
            }
        }
    }
    let modified = [request_path, progress_path].into_iter().filter_map(|path| checkpoint_file(&path)?.modified().ok())
        .max().unwrap_or(SystemTime::UNIX_EPOCH);
    let error = read_checkpoint_text(&directory.join("last-error.txt"), 65536);
    Some((modified, RecoveredBatch { name: name.into(), id: id.into(), images: request.analysis_images,
        preprocessing: request.preprocessing, reuse_preprocessed: request.reuse_preprocessed, paused, error, progress }))
}

#[tauri::command]
pub(crate) async fn recover_matlab_batches(root: String) -> Result<Vec<RecoveredBatch>, String> {
    blocking(move || {
        let root = experiment_root(&root)?;
        let mut recovered = Vec::new();
        for (name, case) in case_directories(&root)? {
            let Ok(stage) = stage_name(&case, STAGES[1].0, STAGES[1].1) else { continue; };
            let stage = case.join(stage);
            if !directory_exists(&stage).unwrap_or(false) { continue; }
            let Ok(entries) = fs::read_dir(&stage) else { continue; };
            if let Some((_, latest)) = entries.flatten().filter_map(|entry| recover_matlab_directory(&name, &stage, &entry.path()))
                .max_by(|(left_time, left), (right_time, right)| (left_time, &left.id).cmp(&(right_time, &right.id)))
            { recovered.push(latest); }
        }
        Ok(recovered)
    }).await
}

fn reset_case_progress(case: &Path) -> Result<(), String> {
    let stage = case.join(stage_name(case, STAGES[1].0, STAGES[1].1)?);
    let dat_output = dat_stage(case)?;
    let mut workspaces = Vec::new();
    let mut locks = Vec::new();
    let sessions = stage.join("session");
    let mut session_targets = Vec::new();
    if directory_exists(&stage)? {
        for entry in fs::read_dir(&stage).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|name| name.strip_prefix(".matlab-piv-").or_else(|| name.strip_prefix(".python-piv-"))) else { continue; };
            if piv_checkpoint::validate_id(id).is_ok() && directory_exists(&entry.path())? {
                locks.push(piv_checkpoint::lock_job(&entry.path(), false)?);
                workspaces.push(entry.path());
            }
        }
        if directory_exists(&sessions)? {
            for entry in fs::read_dir(&sessions).map_err(|error| error.to_string())? {
                let entry = entry.map_err(|error| error.to_string())?;
                if entry.file_name().to_str().is_some_and(|id| piv_checkpoint::validate_id(id).is_ok()) && directory_exists(&entry.path())? {
                    let mut files = Vec::new();
                    for filename in [SessionFiles::FFT, SessionFiles::VALIDATED] {
                        let path = entry.path().join(filename);
                        match fs::symlink_metadata(&path) {
                            Ok(metadata) if metadata.is_file() && !is_link(&metadata) => files.push(path),
                            Ok(_) => return Err(format!("拒绝清理异常的 Session 路径：{}", path.display())),
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                            Err(error) => return Err(error.to_string()),
                        }
                    }
                    session_targets.push((entry.path(), files));
                }
            }
        }
    }
    let dat_targets = piv_dat::reset_files(&dat_output)?;
    let remove = |path: &Path, error| format!("清理失败：{}：{error}。关闭占用该文件的软件后，可再次重置。", path.display());
    for (folder, files) in session_targets.into_iter().chain(dat_targets) {
        for file in files {
            fs::remove_file(&file).map_err(|error| remove(&file, error))?;
        }
        if folder != dat_output && fs::read_dir(&folder).map_err(|error| remove(&folder, error))?.next().is_none() {
            fs::remove_dir(&folder).map_err(|error| remove(&folder, error))?;
        }
    }
    for (workspace, lock) in workspaces.into_iter().zip(locks) {
        if let Err(error) = fs::remove_dir_all(&workspace) {
            if lock.is_none() || !matches!(error.kind(), std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::DirectoryNotEmpty) {
                return Err(remove(&workspace, error));
            }
            drop(lock);
            fs::remove_dir_all(&workspace).map_err(|error| remove(&workspace, error))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn reset_piv_case(root: String, case: String) -> Result<(), String> {
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有 PIV 任务正在运行，不能重置。")?;
        let raw = raw_directory(&root, &case)?;
        reset_case_progress(raw.parent().ok_or("无法读取工况目录。")?)
    }).await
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

pub(crate) fn batch_image_prefix<T>(names: &[T], images: usize) -> Result<&[T], String> {
    if !(2..=names.len()).contains(&images) || images % 2 != 0 {
        return Err("请选择工况内至少 2 张图像，实际处理张数必须为偶数。".into());
    }
    Ok(&names[..images])
}

#[tauri::command]
pub(crate) async fn analyze_pivlab_batch(
    root: String, case: String, images: usize, preprocessing: Settings, python_preprocessing: Option<bool>,
    on_progress: Channel<Event>, run_id: Option<String>, matlab_workers: Option<usize>, reuse_preprocessed: Option<bool>,
) -> Result<BatchOutcome, String> {
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有 PIVlab 任务正在运行。")?;
        let matlab_workers = matlab_workers.unwrap_or(0);
        if matlab_workers > 32 { return Err("MATLAB 并行数必须在 0 到 32 之间。".into()); }
        preprocessing.validate()?;
        let options = effective_calculation(&root, &case)?;
        Progress::step(&on_progress, "read", 0, images);
        let raw = raw_directory(&root, &case)?;
        let available = image_names(&root, &case)?;
        let stride = if preprocessing.pairing == "pairwise" { 2 } else { 1 };
        let names = batch_image_prefix(&available, images)?;
        let sources = if preprocessing.background == "off" { names } else { &available[..] };
        Progress::step(&on_progress, "read", images, images);
        let files: Vec<_> = sources.iter().map(|name| raw.join(name)).collect();
        let folder = raw.parent().ok_or("无法读取工况目录。")?;
        let stage = folder.join(stage_name(folder, STAGES[1].0, STAGES[1].1)?);
        if !directory_exists(&stage)? {
            fs::create_dir(&stage).map_err(|error| format!("无法创建 PIVlab 目录：{error}"))?;
        }
        let id = piv_checkpoint::batch_id(run_id)?;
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
        let _temporary_lock = if temporary.is_some() { piv_checkpoint::lock_job(directory, true)? } else { None };
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
        let session_output = stage.join("session").join(&id);
        let mut request = json!({
            "files": files, "names": sources, "sourceDirectory": raw, "destination": directory,
            "hasRoi": legacy.is_some(), "nativeGeometry": geometry.is_some(),
            "analysis": &options.settings, "analysisImages": images, "preprocessing": preprocessing,
        });
        let reuse_preprocessed = reuse_preprocessed.filter(|_| python_preprocessing != Some(true));
        if let Some(reuse) = reuse_preprocessed { request["reusePreprocessed"] = json!(reuse); }
        if let Some(job) = &checkpoint {
            request["checkpoint"] = json!(true);
            request["pauseFile"] = json!(job.pause_file());
            request["legacyRoi"] = json!(if geometry.is_none() { load_roi(&root, &case)? } else { None });
            job.set_signature(&request, &files, geometry.as_deref())?;
        }
        Progress::configuration(&on_progress, configuration(&root, &case, Ok(&options)));
        SessionFiles::publish_staged(directory, &session_output)?;
        SessionFiles::report_existing(&session_output, &on_progress);
        request["sessionOutput"] = json!(session_output);
        request["validationWorkers"] = json!(matlab_workers);
        request["validationCpuCount"] = json!(thread::available_parallelism().map_or(1, |count| count.get()));
        let summary_path = directory.join("summary.json");
        let paused_path = directory.join("paused.json");
        let last_error = directory.join("last-error.txt");
        if checkpoint_file(&last_error).is_some() { let _ = fs::remove_file(&last_error); }
        let remember_failure = |error: String| {
            if checkpoint.is_some() { let _ = fs::write(&last_error, &error); }
            error
        };
        let engines = RunEngines {
            preprocessing: Engine::from_python(python_preprocessing == Some(true)),
            vectors: Engine::Matlab,
        };
        let export = |sessions| finish_dat(directory, &output, &id, names, stride, checkpoint.as_ref(), sessions, engines, &on_progress)
            .map_err(remember_failure);
        let prepared_directory = directory.join("prepared-matlab");
        let cache = reuse_preprocessed.filter(|_| !summary_path.is_file() || prepared_directory.is_dir())
            .map(|reuse| PreparedImages::open(&raw, &available, &preprocessing, geometry.as_deref(), legacy.as_deref(),
                prepared_directory, &id, images, reuse)).transpose().map_err(remember_failure)?;
        let publish_preprocessed = || -> Result<(), String> {
            if let Some(cache) = &cache {
                if cache.publish()? { Progress::notice(&on_progress, "MATLAB 预处理图片已保存，可在视频页扫描。"); }
            }
            Ok(())
        };
        if summary_path.is_file() {
            publish_preprocessed().map_err(remember_failure)?;
            if let Some(sessions) = SessionFiles::in_directory(&session_output) {
                return export(Some(sessions));
            }
            // An older completed DAT job may be reported again after its workspace has been cleaned.
            if !directory.join("dat-grid.bin").exists() {
                return export(None);
            }
        }
        stage_matlab_batch(directory, &preprocessing, legacy.as_deref(), geometry.as_deref())?;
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
        let publication_file = directory.join("prepared-publication.txt");
        if let Some(cache) = &cache {
            if cache.ready() {
                publish_preprocessed().map_err(remember_failure)?;
                request["reusePrepared"] = json!(cache.directory);
                if cache.reused { Progress::notice(&on_progress, "复用工况已保存的 MATLAB 预处理图片。"); }
            } else {
                request["savePreparedImages"] = json!(true);
                request["preparedPublication"] = json!(publication_file);
            }
        }
        let mut publication = Ok(());
        let mut report = |mut progress: Progress| {
            if progress.phase == "preparedImages" {
                let saved = publish_preprocessed();
                let status = if saved.is_ok() { "ok" } else { "error" };
                let pending = publication_file.with_extension("pending");
                let acknowledgement = fs::write(&pending, status).and_then(|()| fs::rename(pending, &publication_file))
                    .map_err(|error| format!("无法确认预处理图片的发布状态：{error}"));
                publication = saved.and(acknowledgement);
                return;
            }
            let preview = if progress.phase == "sample" {
                Trial::read(directory, [names[0].clone(), names[1].clone()]).ok()
            } else { None };
            if progress.completed == progress.total && progress.total > 0 {
                progress.output_path = SessionFiles::path(&session_output, &progress.phase);
            }
            let _ = on_progress.send(Event { progress, preview });
        };
        let run = (|| {
            for attempt in 0..=1 {
                if request.get("preparedPublication").is_some() {
                    match fs::remove_file(&publication_file) {
                        Ok(()) => (),
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                        Err(error) => return Err(remember_failure(error.to_string())),
                    }
                }
                match run_matlab_events(directory, &request, &mut report) {
                    Ok(()) => break,
                    Err(error) if error.heap_corruption() => {
                        if summary_path.is_file() && SessionFiles::in_directory(&session_output).is_some() {
                            Progress::notice(&on_progress, "MATLAB 退出时发生堆损坏 (0xC0000374)；已保存矢量和 Session，继续核验并导出 DAT。");
                            break;
                        }
                        if paused_path.is_file() { break; }
                        if attempt == 1 || checkpoint.is_none() { return Err(remember_failure(error.message)); }
                        fs::rename(directory.join("matlab.log"), directory.join("matlab-before-retry.log"))
                            .or_else(|error| if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error) })
                            .map_err(|error| format!("无法保留 MATLAB 崩溃日志：{error}"))?;
                        Progress::notice(&on_progress, "MATLAB 原生进程崩溃 (0xC0000374)；从已保存的断点自动续跑一次。");
                    }
                    Err(error) => return Err(remember_failure(error.message)),
                }
            }
            Ok(())
        })();
        publication.map_err(remember_failure)?;
        run?;
        if paused_path.is_file() {
            return Ok(BatchOutcome::Paused { paused: true });
        }
        let sessions = SessionFiles::in_directory(&session_output)
            .ok_or_else(|| remember_failure("MATLAB 未保存完整的 FFT 和图像校核 Session。".into()))?;
        export(Some(sessions))
    }).await
}

pub(crate) fn stage_matlab_batch(directory: &Path, settings: &Settings, legacy: Option<&[u8]>, geometry: Option<&Path>) -> Result<(), String> {
    copy_geometry(directory, legacy, geometry)?;
    write_preprocessing(directory, settings)?;
    write_vector_scripts(directory)?;
    for (file, script) in [
        ("jasmine_batch_vectors.m", include_str!("jasmine_batch_vectors.m")),
        ("jasmine_save_sessions.m", include_str!("jasmine_save_sessions.m")),
        ("jasmine_session_results.m", include_str!("jasmine_session_results.m")),
    ] {
        fs::write(directory.join(file), script).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn validate_matlab_summary(directory: &Path, images: usize, stride: usize) -> Result<(), String> {
    read_summary(directory, images, stride).map(|_| ())
}

fn read_summary(directory: &Path, images: usize, stride: usize) -> Result<Summary, String> {
    let summary: Summary = serde_json::from_slice(
        &fs::read(directory.join("summary.json")).map_err(|error| error.to_string())?,
    ).map_err(|error| format!("无法读取处理摘要：{error}"))?;
    if summary.images != images || summary.pairs != (images - 2) / stride + 1 {
        return Err("生成的矢量结果数量不完整。".into());
    }
    Ok(summary)
}

pub(crate) fn finish_dat(
    directory: &Path, output: &Path, id: &str, names: &[String], stride: usize,
    checkpoint: Option<&Checkpoint>, sessions: Option<SessionFiles>, engines: RunEngines, channel: &Channel<Event>,
) -> Result<BatchOutcome, String> {
    let summary = read_summary(directory, names.len(), stride)?;
    let pause_file = checkpoint.map(Checkpoint::pause_file);
    let path = piv_dat::export(directory, output, id, names, stride, pause_file.as_deref(), engines,
        |done, total| Progress::step(channel, "export", done, total))?;
    let Some(path) = path else { return Ok(BatchOutcome::Paused { paused: true }); };
    if let Some(job) = checkpoint { job.cleanup(); }
    Ok(BatchOutcome::Finished(BatchResult { path, format: "dat", sessions, summary }))
}

pub(crate) fn run_matlab_reporting<T: DeserializeOwned>(
    directory: &Path, request: &serde_json::Value, report: impl FnMut(T),
) -> Result<(), String> {
    run_matlab_events(directory, request, report).map_err(|error| error.message)
}

fn run_matlab_events<T: DeserializeOwned>(
    directory: &Path, request: &serde_json::Value, mut report: impl FnMut(T),
) -> Result<(), MatlabFailure> {
    let path = directory.join("progress.ndjson");
    match fs::remove_file(&path) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(error.to_string().into()),
    }
    thread::scope(|scope| {
        let worker = scope.spawn(|| run_matlab_worker(directory, request));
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
                return worker.join().map_err(|_| "MATLAB 进程异常退出。".to_owned())?;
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
    root: &str, case: &str, geometry: Option<&Path>, pause_file: Option<&Path>, save_images: bool, report: impl FnMut(Progress),
) -> Result<(), String> {
    let roi = if geometry.is_none() { batch_roi(root, case)? } else { None };
    copy_geometry(directory, roi.as_deref(), geometry)?;
    write_preprocessing(directory, settings)?;
    let mut request = json!({
        "files": files, "destination": directory, "firstFrame": start + 1, "prepareImages": images,
        "hasRoi": roi.is_some(), "nativeGeometry": geometry.is_some(),
    });
    if save_images { request["savePreparedImages"] = json!(true); }
    if let Some(pause_file) = pause_file {
        request["checkpoint"] = json!(true);
        request["pauseFile"] = json!(pause_file);
    }
    run_matlab_reporting(directory, &request, report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pivlab::job_id;

    #[test]
    fn workbench_accepts_even_counts_up_to_the_available_images() {
        let names: Vec<_> = (1..=412).collect();
        assert_eq!(batch_image_prefix(&names, 412), Ok(&names[..]));
        assert_eq!(batch_image_prefix(&names, 60), Ok(&names[..60]));
        assert!(batch_image_prefix(&names, 411).is_err());
        assert!(batch_image_prefix(&names, 49).is_err());
        assert!(batch_image_prefix(&names, 0).is_err());
        assert!(batch_image_prefix(&names, 1).is_err());
        assert!(batch_image_prefix(&names[..12], 14).is_err());
    }

    #[test]
    fn reads_existing_matlab_scientific_notation_summary() -> Result<(), String> {
        let summary: Summary = serde_json::from_str(
            r#"{"images":3000,"pairs":2999,"counts":[9.500832E+6,8.176436E+7,0,4.270952E+6],"elapsedSeconds":6401.2545468}"#,
        ).map_err(|error| error.to_string())?;
        assert_eq!(summary.counts, [9_500_832, 81_764_360, 0, 4_270_952]);
        assert_eq!(serde_json::to_value(summary).unwrap()["counts"], json!([9_500_832, 81_764_360, 0, 4_270_952]));
        Ok(())
    }

    #[test]
    fn summary_counts_remain_nonnegative_integers() {
        let parse = |count| serde_json::from_str::<Summary>(
            &format!(r#"{{"images":2,"pairs":1,"counts":[{count},0,0,0],"elapsedSeconds":1}}"#)
        );
        assert_eq!(parse("9500832.0").unwrap().counts[0], 9_500_832);
        assert_eq!(parse("18446744073709551615").unwrap().counts[0], u64::MAX);
        for invalid in ["1.5", "-1", "-1.0", "1e20", "9007199254740992.0", r#""100""#, "null"] {
            assert!(parse(invalid).is_err(), "accepted {invalid}");
        }
    }

    #[test]
    fn reset_removes_only_selected_cases_generated_files() -> Result<(), String> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-reset-{}", job_id()?))?;
        let case = fixture.0.join("gain12");
        let id = "0123456789abcdef0123456789abcdef";
        let workspace = case.join(format!("01_pivlab/.matlab-piv-{id}"));
        let python = case.join(format!("01_pivlab/.python-piv-{id}"));
        let session = case.join(format!("01_pivlab/session/{id}"));
        let dat = case.join("02_tecplot");
        let alternate = dat.join(format!("PIVlab_{id}"));
        let owned = [workspace.join("prepared-matlab/00000001.pixels"), python.join("vector-checkpoint.json"),
            session.join(SessionFiles::FFT), session.join(SessionFiles::VALIDATED), dat.join("PIVlab_0001.dat"),
            alternate.join("PIVlab_0001.dat")];
        let preserved = [fixture.0.join("00_config/roi_mask.mat"), fixture.0.join("gain15/02_tecplot/PIVlab_0001.dat"),
            case.join("00_raw/images.tiff"), case.join("01_pivlab/roi.mat"), case.join("01_pivlab/dat-export.lock"),
            dat.join("manual.dat"), dat.join("manual/PIVlab_0001.dat")];
        for path in owned.iter().chain(&preserved) {
            fs::create_dir_all(path.parent().unwrap()).and_then(|()| fs::write(path, b"image or data")).map_err(|error| error.to_string())?;
        }
        for folder in [&dat, &alternate] {
            fs::write(folder.join(".jasmine-piv-export"), id).map_err(|error| error.to_string())?;
        }
        let lock = piv_checkpoint::lock_job(&workspace, true)?.unwrap();
        assert!(reset_case_progress(&case).is_err());
        assert!(owned.iter().all(|path| path.exists()));
        drop(lock);
        reset_case_progress(&case)?;
        reset_case_progress(&case)?;
        assert!([workspace, python, session, alternate, dat.join(".jasmine-piv-export")].iter().all(|path| !path.exists()));
        assert!(owned.iter().all(|path| !path.exists()));
        assert!(preserved.iter().all(|path| fs::read(path).is_ok_and(|contents| contents == b"image or data")));
        Ok(())
    }

    #[test]
    fn recovers_existing_matlab_checkpoints_without_ui_history() -> Result<(), String> {
        let temporary = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-recover-{}", job_id()?))?;
        let id = "0123456789abcdef0123456789abcdef".to_owned();
        let directory = JobDirectory::create(&temporary.0, &format!(".matlab-piv-{id}"))?;
        let write = |name: &str, value: &str| fs::write(directory.0.join(name), value).map_err(|error| error.to_string());
        let recover = || recover_matlab_directory("example", &temporary.0, &directory.0).map(|(_, item)| item);
        write("inputs.signature", &format!("{}0123456789abcdef", piv_checkpoint::FORMAT))?;
        write("request.json", &json!({"checkpoint": true, "analysisImages": 3000, "preprocessing": {
            "pairing": "adjacent", "background": "mean", "autoContrast": true, "clahe": true, "claheSize": 64,
            "highpass": false, "highpassSize": 15, "wiener": false, "wienerSize": 3
        }}).to_string())?;
        assert!(recover().is_none());
        write("vector-checkpoint.json", "{\"fft\":70,\"total\":2999}")?;
        write("last-error.txt", "MATLAB worker stopped")?;
        write("progress.ndjson", concat!(
            "{\"phase\":\"analysis\",\"completed\":70,\"total\":2999,\"elapsedSeconds\":559}\n",
            "{\"phase\":\"analysis\",\"completed\":10,\"total\":2999,\"elapsedSeconds\":2}\n",
            "{\"phase\":\"analysis\",\"completed\":"
        ))?;
        let saved = recover().ok_or("missing checkpoint")?;
        assert_eq!((saved.id, saved.images, saved.paused), (id, 3000, false));
        assert_eq!(saved.error.as_deref(), Some("MATLAB worker stopped"));
        assert!(saved.progress.iter().any(|step| step.phase == "analysis" && step.completed == 70));
        write("paused.json", "{}")?;
        assert!(recover().is_some_and(|saved| saved.paused));
        write("inputs.signature", "old-format:0123456789abcdef")?;
        assert!(recover().is_none());
        Ok(())
    }

    #[test]
    fn publishes_each_session_without_waiting_for_the_other() -> Result<(), String> {
        let temporary = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-session-{}", job_id()?))?;
        let staged = temporary.0.join("session");
        let output = temporary.0.join("published").join("run");
        fs::create_dir(&staged).map_err(|error| error.to_string())?;
        let fft = "01_fft_session.mat";
        let validated = "02_image_validation_session.mat";
        fs::write(staged.join(fft), b"FFT").map_err(|error| error.to_string())?;
        fs::write(staged.join(format!("{validated}.pending.mat")), b"pending").map_err(|error| error.to_string())?;
        SessionFiles::publish_staged(&temporary.0, &output)?;
        assert!(output.join(fft).is_file());
        assert!(!output.join(validated).exists());
        assert!(SessionFiles::in_directory(&output).is_none());

        fs::write(staged.join(validated), b"validated").map_err(|error| error.to_string())?;
        SessionFiles::publish_staged(&temporary.0, &output)?;
        SessionFiles::publish_staged(&temporary.0, &output)?;
        assert!(SessionFiles::in_directory(&output).is_some());
        Ok(())
    }
}
