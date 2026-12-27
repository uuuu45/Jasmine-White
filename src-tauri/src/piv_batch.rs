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
    conditions::{blocking, case_directories, case_directory, experiment_root, image_names, raw_directory},
    experiment::{directory_exists, is_link, stage_name, STAGES, TECPLOT_STAGE},
    mask_editor::native_geometry,
    pivlab::{copy_geometry, run_matlab_worker, JobDirectory, MatlabFailure, Settings, PIV_JOB},
    piv_checkpoint::{self, Checkpoint},
    piv_dat::{self, DatFormat, Engine, ExportOptions, PerformanceMode, RunEngines},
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) chunk_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) chunk_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pair_start: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pair_end: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) frame_start: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) frame_end: Option<usize>,

}

impl Progress {
    pub(crate) fn new(phase: &str, completed: usize, total: usize) -> Self {
        Self { phase: phase.into(), completed, total, elapsed_seconds: 0.0, skipped: false,
            configuration: None, output_path: None, message: None,
            chunk_index: None, chunk_count: None, pair_start: None, pair_end: None, frame_start: None, frame_end: None }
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

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChunkSessionInfo {
    pub(crate) chunk_index: usize,
    pub(crate) pair_start: usize,
    pub(crate) pair_end: usize,
    pub(crate) frame_start: usize,
    pub(crate) frame_end: usize,
    pub(crate) path: PathBuf,
}

fn chunk_name(index: usize, start: usize, end: usize) -> String {
    format!("chunk_{index:04}_{start:04}-{end:04}.mat")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ChunkMode {
    Adaptive,
    Pairs,
    Count,
    None,
}

impl ChunkMode {
    fn parse(raw: Option<&str>, chunk_pairs: Option<usize>) -> Result<Self, String> {
        match raw {
            Some("adaptive") => Ok(Self::Adaptive),
            Some("pairs") => Ok(Self::Pairs),
            Some("count") => Ok(Self::Count),
            Some("none") => Ok(Self::None),
            Some(other) => Err(format!("不支持的分段模式：{other}。")),
            None => Ok(if chunk_pairs.is_some_and(|c| c > 0) { Self::Pairs } else { Self::None }),
        }
    }
}

#[cfg(test)]
fn chunk_plan(directory: &Path, total: usize, stride: usize, chunk_pairs: Option<usize>) -> Vec<ChunkSessionInfo> {
    chunk_plan_with_mode(directory, total, stride, ChunkMode::parse(None, chunk_pairs).unwrap_or(ChunkMode::None), chunk_pairs.unwrap_or(0))
}

fn build_chunks_from_ranges(directory: &Path, total: usize, stride: usize, ranges: Vec<(usize, usize)>) -> Vec<ChunkSessionInfo> {
    let single = ranges.len() == 1;
    ranges.into_iter().enumerate().map(|(i, (start, end))| ChunkSessionInfo {
        chunk_index: i + 1,
        pair_start: start,
        pair_end: end,
        frame_start: 1 + (start - 1) * stride,
        frame_end: 2 + (end - 1) * stride,
        path: directory.join(if single && end == total {
            SessionFiles::VALIDATED.into()
        } else {
            chunk_name(i + 1, start, end)
        }),
    }).collect()
}

fn split_by_size_with_tail(total: usize, size: usize, absorb_tail: bool) -> Vec<(usize, usize)> {
    if size == 0 || size >= total {
        return vec![(1, total)];
    }
    let mut ranges = Vec::new();
    let mut start = 1;
    while start <= total {
        let end = start.saturating_add(size - 1).min(total);
        ranges.push((start, end));
        start = end + 1;
    }
    if absorb_tail && ranges.len() >= 2 {
        let last_len = ranges.last().map_or(0, |(s, e)| e - s + 1);
        if last_len <= size / 4 {
            let last_end = ranges.pop().unwrap().1;
            ranges.last_mut().unwrap().1 = last_end;
        }
    }
    ranges
}

fn chunk_plan_with_mode(directory: &Path, total: usize, stride: usize, mode: ChunkMode, value: usize) -> Vec<ChunkSessionInfo> {
    let ranges = match mode {
        ChunkMode::None => vec![(1, total)],
        ChunkMode::Adaptive => {
            if total <= 1200 {
                vec![(1, total)]
            } else {
                let target = if total <= 3000 { 500 } else { 1000 };
                split_by_size_with_tail(total, target, true)
            }
        }
        ChunkMode::Pairs => {
            // Absorb tiny orphan tails for production chunk sizes (>= 50); keep exact splits for small values.
            split_by_size_with_tail(total, value, value >= 50)
        }
        ChunkMode::Count => {
            let k = value.clamp(1, total.max(1));
            if k <= 1 {
                vec![(1, total)]
            } else {
                let rounded = ((total + (k - 1) / 2) / k).max(1);
                let base = if (k - 1).saturating_mul(rounded) < total { rounded } else { (total / k).max(1) };
                let mut out = Vec::with_capacity(k);
                let mut start = 1;
                for idx in 0..k {
                    let end = if idx + 1 == k { total } else { start + base - 1 };
                    out.push((start, end));
                    start = end + 1;
                }
                out
            }
        }
    };
    build_chunks_from_ranges(directory, total, stride, ranges)
}

impl ChunkSessionInfo {
    fn progress(&self, total: usize) -> Progress {
        Progress {
            chunk_index: Some(self.chunk_index), chunk_count: Some(total),
            pair_start: Some(self.pair_start), pair_end: Some(self.pair_end),
            frame_start: Some(self.frame_start), frame_end: Some(self.frame_end),
            output_path: Some(self.path.clone()), ..Progress::new("session", self.chunk_index, total)
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionFiles {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) fft: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) image_validation: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) chunks: Vec<ChunkSessionInfo>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    chunks: Vec<ChunkSessionInfo>,
    final_session_only: bool,
}

impl SessionFiles {
    const FFT: &'static str = "01_fft_session.mat";
    const VALIDATED: &'static str = "02_image_validation_session.mat";
    const MANIFEST: &'static str = "manifest.json";

    fn read_manifest(directory: &Path) -> Option<Manifest> {
        let text = read_checkpoint_text(&directory.join(Self::MANIFEST), 64 * 1024 * 1024)?;
        let mut manifest: Manifest = serde_json::from_str(&text).ok()?;
        // Never follow a stored absolute path. Rebuild filenames even after an experiment moves.
        let stride = manifest.chunks.get(1)?.frame_start.checked_sub(1)? / manifest.chunks[0].pair_end.max(1);
        if !matches!(stride, 1 | 2) { return None; }
        let mut next = 1;
        for (index, chunk) in manifest.chunks.iter_mut().enumerate() {
            if chunk.chunk_index != index + 1 || chunk.pair_start != next || chunk.pair_end < next
                || chunk.frame_start != (next - 1).checked_mul(stride)?.checked_add(1)?
                || chunk.frame_end != (chunk.pair_end - 1).checked_mul(stride)?.checked_add(2)?
            { return None; }
            next = chunk.pair_end.checked_add(1)?;
            chunk.path = directory.join(chunk_name(index + 1, chunk.pair_start, chunk.pair_end));
        }
        Some(manifest)
    }

    fn ensure_manifest(directory: &Path, chunks: &[ChunkSessionInfo], final_session_only: bool) -> Result<(), String> {
        let path = directory.join(Self::MANIFEST);
        if path.try_exists().map_err(|e| e.to_string())? {
            if Self::read_manifest(directory).is_some_and(|m| m.chunks == chunks && m.final_session_only == final_session_only) {
                return Ok(());
            }
            return Err("Session 分段清单与当前任务不符。".into());
        }
        if chunks.len() > 1 {
            let pending = path.with_extension("pending");
            let data = serde_json::to_vec(&Manifest { chunks: chunks.to_vec(), final_session_only }).map_err(|e| e.to_string())?;
            fs::write(&pending, data).and_then(|()| fs::rename(pending, path)).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn in_directory(path: &Path) -> Option<Self> {
        let fft = Self::path(path, "fftSession");
        if path.join(Self::MANIFEST).try_exists().ok()? {
            let manifest = Self::read_manifest(path)?;
            if (!manifest.final_session_only && fft.is_none())
                || manifest.chunks.iter().any(|chunk| checkpoint_file(&chunk.path).is_none()) { return None; }
            return Some(Self { fft, image_validation: None, chunks: manifest.chunks });
        }
        Some(Self { fft, image_validation: Some(Self::path(path, "session")?), chunks: Vec::new() })
    }

    fn path(directory: &Path, phase: &str) -> Option<PathBuf> {
        let name = match phase {
            "fftSession" => Self::FFT,
            "session" => Self::VALIDATED,
            _ => return None,
        };
        let path = directory.join(name);
        checkpoint_file(&path).map(|_| path)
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
        if !directory_exists(&staging)? { return Ok(()); }
        if let Some(manifest) = Self::read_manifest(&staging).or_else(|| Self::read_manifest(output)) {
            let mut chunks = manifest.chunks;
            for chunk in &mut chunks {
                chunk.path = output.join(chunk_name(chunk.chunk_index, chunk.pair_start, chunk.pair_end));
            }
            Self::ensure_manifest(output, &chunks, manifest.final_session_only)?;
            for chunk in &chunks {
                let staged = staging.join(chunk_name(chunk.chunk_index, chunk.pair_start, chunk.pair_end));
                if checkpoint_file(&staged).is_some() && !chunk.path.exists() {
                    fs::rename(staged, &chunk.path).map_err(|error| format!("无法发布分段 Session：{error}"))?;
                }
            }
        }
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
        if let Some(manifest) = Self::read_manifest(directory) {
            for chunk in &manifest.chunks {
                if checkpoint_file(&chunk.path).is_some() {
                    let _ = channel.send(Event { progress: chunk.progress(manifest.chunks.len()), preview: None });
                }
            }
        }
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
    performance_mode: Option<PerformanceMode>,
    chunk_mode: Option<ChunkMode>,
    chunk_pairs: Option<usize>,
    dat_format: Option<DatFormat>,
    stream_preprocess: Option<bool>,
    final_session_only: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveredBatch {
    name: String,
    id: String,
    images: usize,
    preprocessing: Settings,
    reuse_preprocessed: Option<bool>,
    performance_mode: PerformanceMode,
    chunk_mode: ChunkMode,
    chunk_pairs: usize,
    dat_format: DatFormat,
    stream_preprocess: bool,
    final_session_only: bool,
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
    let request: SavedRequest = serde_json::from_str(&read_checkpoint_text(&request_path, 64 * 1024 * 1024)?).ok()?;
    let paused = checkpoint_file(&directory.join("paused.json")).is_some()
        || fs::symlink_metadata(directory.join("pause.request")).is_ok_and(|meta| meta.is_file() && !is_link(&meta));
    if !request.checkpoint || request.analysis_images < 2 || request.preprocessing.validate().is_err()
        || (!paused && ["background-checkpoint.mat", "vector-checkpoint.json", "dat-grid.bin"].iter()
            .all(|file| checkpoint_file(&directory.join(file)).is_none())
            && !directory_exists(&directory.join("prepared-matlab")).ok()?
            && !directory_exists(&directory.join("session")).ok()?)
    { return None; }

    let mut progress = vec![Progress::new("read", request.analysis_images, request.analysis_images)];
    let progress_path = directory.join("progress.ndjson");
    if let Some(text) = read_checkpoint_text(&progress_path, 64 * 1024 * 1024) {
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
    // The log can end mid-write, or refer to files removed after a crash.
    // Recover Session completion from committed files only.
    progress.retain(|e| !matches!(e.phase.as_str(), "fftSession" | "session"));
    let published_parent = stage.join("session");
    let published = published_parent.join(id);
    let staged = directory.join("session");
    for phase in ["fftSession", "session"] {
        let path = (directory_exists(&published_parent).unwrap_or(false) && directory_exists(&published).unwrap_or(false))
            .then(|| SessionFiles::path(&published, phase)).flatten()
            .or_else(|| directory_exists(&staged).unwrap_or(false).then(|| SessionFiles::path(&staged, phase)).flatten());
        if let Some(output_path) = path {
            progress.push(Progress { output_path: Some(output_path), ..Progress::new(phase, 1, 1) });
        }
    }
    for folder in [&published, &staged] {
        if folder == &published && !directory_exists(&published_parent).unwrap_or(false) { continue; }
        if !directory_exists(folder).unwrap_or(false) { continue; }
        if let Some(manifest) = SessionFiles::read_manifest(folder) {
            if let Some(chunk) = manifest.chunks.iter().take_while(|c| checkpoint_file(&c.path).is_some()).last() {
                progress.retain(|e| e.phase != "session");
                progress.push(chunk.progress(manifest.chunks.len()));
                break;
            }
        }
    }
    let modified = [request_path, progress_path].into_iter().filter_map(|path| checkpoint_file(&path)?.modified().ok())
        .max().unwrap_or(SystemTime::UNIX_EPOCH);
    let error = read_checkpoint_text(&directory.join("last-error.txt"), 65536);
    Some((modified, RecoveredBatch { name: name.into(), id: id.into(), images: request.analysis_images,
        preprocessing: request.preprocessing, reuse_preprocessed: request.reuse_preprocessed,
        performance_mode: request.performance_mode.unwrap_or_default(),
        chunk_mode: request.chunk_mode.unwrap_or_else(|| if request.chunk_pairs.unwrap_or(0) > 0 { ChunkMode::Pairs } else { ChunkMode::None }),
        chunk_pairs: request.chunk_pairs.unwrap_or(0),
        dat_format: request.dat_format.unwrap_or(DatFormat::Extended14),
        stream_preprocess: request.stream_preprocess.unwrap_or(false),
        final_session_only: request.final_session_only.unwrap_or(false), paused, error, progress }))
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
                    let mut targets = vec![entry.path().join(SessionFiles::FFT), entry.path().join(SessionFiles::VALIDATED)];
                    if let Some(manifest) = SessionFiles::read_manifest(&entry.path()) {
                        targets.extend(manifest.chunks.into_iter().map(|chunk| chunk.path));
                        targets.push(entry.path().join(SessionFiles::MANIFEST));
                    }
                    for path in targets {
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
        let folder = case_directory(&root, &case)?;
        reset_case_progress(&folder)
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

pub(crate) fn batch_image_prefix<T>(names: &[T], images: usize, stride: usize) -> Result<&[T], String> {
    if !(2..=names.len()).contains(&images) || (stride == 2 && images % 2 != 0) {
        return Err("请选择工况内至少 2 张图像，独立配对时张数必须为偶数。".into());
    }
    Ok(&names[..images])
}

#[tauri::command]
pub(crate) async fn analyze_pivlab_batch(
    root: String, case: String, images: usize, preprocessing: Settings, python_preprocessing: Option<bool>,
    on_progress: Channel<Event>, run_id: Option<String>, matlab_workers: Option<usize>, reuse_preprocessed: Option<bool>,
    performance_mode: Option<String>, chunk_mode: Option<String>, chunk_pairs: Option<usize>, dat_format: Option<String>,
    stream_preprocess: Option<bool>, final_session_only: Option<bool>,
) -> Result<BatchOutcome, String> {
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有 PIVlab 任务正在运行。")?;
        let mut export_options = ExportOptions::parse(dat_format.as_deref(), performance_mode.as_deref())?;
        let resolved_chunk_mode = ChunkMode::parse(chunk_mode.as_deref(), chunk_pairs)?;
        let matlab_workers = matlab_workers.unwrap_or(0);
        if matlab_workers > 32 { return Err("MATLAB 并行数必须在 0 到 32 之间。".into()); }
        preprocessing.validate()?;
        let options = effective_calculation(&root, &case)?;
        Progress::step(&on_progress, "read", 0, images);
        let raw = raw_directory(&root, &case)?;
        let available = image_names(&root, &case)?;
        let stride = if preprocessing.pairing == "pairwise" { 2 } else { 1 };
        let names = batch_image_prefix(&available, images, stride)?;
        let sources = if preprocessing.background == "off" { names } else { &available[..] };
        Progress::step(&on_progress, "read", images, images);
        let files: Vec<_> = sources.iter().map(|name| raw.join(name)).collect();
        let folder = case_directory(&root, &case)?;
        let stage = folder.join(stage_name(&folder, STAGES[1].0, STAGES[1].1)?);
        if !directory_exists(&stage)? {
            fs::create_dir(&stage).map_err(|error| format!("无法创建 PIVlab 目录：{error}"))?;
        }
        let id = piv_checkpoint::batch_id(run_id)?;
        let output = dat_stage(&folder)?;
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
        let chunks = chunk_plan_with_mode(&session_output, (images - 2) / stride + 1, stride, resolved_chunk_mode, chunk_pairs.unwrap_or(0));
        // v3 jobs created before chunking signed only the original request fields.
        let old_request = read_checkpoint_text(&directory.join("request.json"), 64 * 1024 * 1024)
            .and_then(|text| serde_json::from_str::<SavedRequest>(&text).ok());
        let legacy_job = old_request.as_ref().is_some_and(|r| r.dat_format.is_none());
        if legacy_job && dat_format.is_none() { export_options.format = DatFormat::Extended14; }
        let stream = python_preprocessing != Some(true) && stream_preprocess.unwrap_or(!legacy_job);
        let final_only = final_session_only.unwrap_or(!legacy_job);
        let mut request = json!({
            "files": files, "names": sources, "sourceDirectory": raw, "destination": directory,
            "hasRoi": legacy.is_some(), "nativeGeometry": geometry.is_some(),
            "analysis": &options.settings, "analysisImages": images, "preprocessing": preprocessing,
        });
        let cache_choice = reuse_preprocessed.filter(|_| python_preprocessing != Some(true) && stream_preprocess == Some(false));
        if let Some(reuse) = cache_choice { request["reusePreprocessed"] = json!(reuse); }
        if let Some(job) = &checkpoint {
            request["checkpoint"] = json!(true);
            request["pauseFile"] = json!(job.pause_file());
            request["legacyRoi"] = json!(if geometry.is_none() { load_roi(&root, &case)? } else { None });
            let mut signature = request.clone();
            // Match a legacy cache choice when validating an old ID. Opening a
            // PreparedImages cache still requires an explicit streamPreprocess=false.
            if legacy_job && stream_preprocess.is_none() {
                if let Some(reuse) = old_request.as_ref().and_then(|old| old.reuse_preprocessed) {
                    signature["reusePreprocessed"] = json!(reuse);
                    request["reusePreprocessed"] = json!(reuse);
                }
            }
            if stream || final_only || chunks.len() > 1 || export_options.format != DatFormat::Extended14 {
                signature["streamPreprocess"] = json!(stream);
                signature["finalSessionOnly"] = json!(final_only);
                signature["datFormat"] = json!(export_options.format);
                signature["chunkBounds"] = json!(chunks.iter().map(|c| [c.pair_start, c.pair_end]).collect::<Vec<_>>());
            }
            if let Err(error) = job.set_signature(&signature, &files, geometry.as_deref()) {
                // A completed pre-chunk job keeps only its original signature and summary.
                if old_request.is_some() || !directory.join("summary.json").is_file()
                    || dat_format.is_some() || stream_preprocess.is_some() || final_session_only.is_some()
                    || chunks.len() > 1 { return Err(error); }
                if let Some(reuse) = reuse_preprocessed { request["reusePreprocessed"] = json!(reuse); }
                job.set_signature(&request, &files, geometry.as_deref())?;
                export_options.format = DatFormat::Extended14;
            }
        }
        Progress::configuration(&on_progress, configuration(&root, &case, Ok(&options)));
        SessionFiles::publish_staged(directory, &session_output)?;
        SessionFiles::ensure_manifest(&session_output, &chunks, final_only)?;
        let complete_sessions = || SessionFiles::in_directory(&session_output)
            .filter(|sessions| final_only || sessions.fft.is_some());
        request["chunks"] = json!(chunks);
        request["chunkMode"] = json!(resolved_chunk_mode);
        request["chunkPairs"] = json!(chunk_pairs.unwrap_or(0));
        request["performanceMode"] = json!(export_options.mode);
        request["datFormat"] = json!(export_options.format);
        request["streamPreprocess"] = json!(stream);
        request["finalSessionOnly"] = json!(final_only);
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
        let export = |sessions| finish_dat(directory, &output, &id, names, stride, checkpoint.as_ref(), sessions, engines, export_options, &on_progress)
            .map_err(remember_failure);
        let prepared_directory = directory.join("prepared-matlab");
        let cache = cache_choice.filter(|_| !summary_path.is_file() || prepared_directory.is_dir())
            .map(|reuse| PreparedImages::open(&folder, &raw, &available, &preprocessing, geometry.as_deref(), legacy.as_deref(),
                prepared_directory, &id, images, reuse)).transpose().map_err(remember_failure)?;
        let publish_preprocessed = || -> Result<(), String> {
            if let Some(cache) = &cache {
                if cache.publish()? { Progress::notice(&on_progress, "MATLAB 预处理图片已保存，可在视频页扫描。"); }
            }
            Ok(())
        };
        if summary_path.is_file() {
            publish_preprocessed().map_err(remember_failure)?;
            if let Some(sessions) = complete_sessions() {
                return export(Some(sessions));
            }
            // An older completed DAT job may be reported again after its workspace has been cleaned.
            if old_request.is_none() && !directory.join("dat-grid.bin").exists() {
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
            if progress.phase == "session" && chunks.len() > 1 {
                progress.output_path = progress.chunk_index.and_then(|n| chunks.get(n.checked_sub(1)?))
                    .filter(|chunk| checkpoint_file(&chunk.path).is_some()).map(|chunk| chunk.path.clone());
            } else if progress.completed == progress.total && progress.total > 0 {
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
                        if summary_path.is_file() && complete_sessions().is_some() {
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
        let sessions = complete_sessions()
            .ok_or_else(|| remember_failure("MATLAB 未保存全部请求的 Session。".into()))?;
        export(Some(sessions))
    }).await
}

pub(crate) fn stage_matlab_batch(directory: &Path, settings: &Settings, legacy: Option<&[u8]>, geometry: Option<&Path>) -> Result<(), String> {
    copy_geometry(directory, legacy, geometry)?;
    write_preprocessing(directory, settings)?;
    crate::pivlab::stage_preprocessing_scripts(directory)?;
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
    checkpoint: Option<&Checkpoint>, sessions: Option<SessionFiles>, engines: RunEngines, options: ExportOptions, channel: &Channel<Event>,
) -> Result<BatchOutcome, String> {
    let summary = read_summary(directory, names.len(), stride)?;
    let pause_file = checkpoint.map(Checkpoint::pause_file);
    let path = piv_dat::export(directory, output, id, names, stride, pause_file.as_deref(), engines, options,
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
        assert_eq!(batch_image_prefix(&names, 412, 2), Ok(&names[..]));
        assert_eq!(batch_image_prefix(&names, 60, 2), Ok(&names[..60]));
        assert!(batch_image_prefix(&names, 411, 2).is_err());
        assert!(batch_image_prefix(&names, 49, 2).is_err());
        assert!(batch_image_prefix(&names, 0, 2).is_err());
        assert!(batch_image_prefix(&names, 1, 2).is_err());
        assert!(batch_image_prefix(&names[..12], 14, 2).is_err());
    }

    #[test]
    fn contiguous_chunks_cover_every_pair_and_last_frame() {
        for (images, stride) in [(35, 1), (9999, 1), (36, 1), (36, 2), (2, 2), (2, 1)] {
            let names = vec![(); images];
            assert!(batch_image_prefix(&names, images, stride).is_ok());
            let pairs = if stride == 1 { images - 1 } else { images / 2 };
            for size in [None, Some(0), Some(1), Some(17), Some(33), Some(1000), Some(pairs), Some(usize::MAX)] {
                let chunks = chunk_plan(Path::new("."), pairs, stride, size);
                let width = size.filter(|&c| c > 0).unwrap_or(pairs);
                assert_eq!(chunks.len(), pairs.div_ceil(width));
                assert_eq!(chunks.last().unwrap().frame_end, images);
                assert_eq!(chunks.iter().flat_map(|c| c.pair_start..=c.pair_end).collect::<Vec<_>>(), (1..=pairs).collect::<Vec<_>>());
                for c in &chunks {
                    assert_eq!(c.frame_start, (c.pair_start - 1) * stride + 1);
                    assert_eq!(c.frame_end, (c.pair_end - 1) * stride + 2);
                }
                for w in chunks.windows(2) { assert_eq!(w[0].frame_end + 1 - w[1].frame_start, 2 - stride); }
            }
        }
    }

    #[test]
    fn only_complete_manifests_and_final_only_sessions_are_accepted() -> Result<(), Box<dyn std::error::Error>> {
        let temp = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-chunks-{}", job_id()?))?;
        let case = temp.0.join("case");
        let dir = case.join("01_pivlab/session/0123456789abcdef0123456789abcdef");
        fs::create_dir_all(&dir)?;
        fs::write(dir.join(SessionFiles::VALIDATED), b"final")?;
        assert!(SessionFiles::in_directory(&dir).unwrap().fft.is_none());
        fs::remove_file(dir.join(SessionFiles::VALIDATED))?;
        let chunks = chunk_plan(&dir, 34, 1, Some(33));
        SessionFiles::ensure_manifest(&dir, &chunks, true)?;
        fs::write(&chunks[0].path, b"first")?;
        assert!(SessionFiles::in_directory(&dir).is_none());
        fs::write(&chunks[1].path, b"last")?;
        assert_eq!(SessionFiles::in_directory(&dir).unwrap().chunks, chunks);
        fs::write(dir.join("manual.mat"), b"keep")?;
        reset_case_progress(&case)?;
        assert!(dir.join("manual.mat").exists());
        assert!(!dir.join(SessionFiles::MANIFEST).exists());
        assert!(chunks.iter().all(|c| !c.path.exists()));
        Ok(())
    }

    #[test]
    fn recovers_chunk_progress_and_serializes_camel_case() -> Result<(), Box<dyn std::error::Error>> {
        let root = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-recover-chunks-{}", job_id()?))?;
        let id = "0123456789abcdef0123456789abcdef";
        let work = root.0.join(format!(".matlab-piv-{id}"));
        let published = root.0.join("session").join(id);
        let staged = work.join("session");
        fs::create_dir_all(&staged)?;
        fs::write(work.join("inputs.signature"), format!("{}0123456789abcdef", piv_checkpoint::FORMAT))?;
        fs::write(work.join("request.json"), json!({
            "checkpoint":true, "analysisImages":35, "performanceMode":"fast", "chunkPairs":33,
            "streamPreprocess":true, "finalSessionOnly":true, "datFormat":"compact5",
            "preprocessing":{"pairing":"adjacent","background":"off","autoContrast":true,
                "clahe":true,"claheSize":64,"highpass":false,"highpassSize":15,"wiener":false,"wienerSize":3}
        }).to_string())?;
        let plan = chunk_plan(&staged, 34, 1, Some(33));
        SessionFiles::ensure_manifest(&staged, &plan, true)?;
        fs::write(&plan[0].path, b"first")?;
        SessionFiles::publish_staged(&work, &published)?;
        let (_, recovered) = recover_matlab_directory("case", &root.0, &work).unwrap();
        let saved = serde_json::to_value(recovered)?;
        assert_eq!(saved["datFormat"], "compact5");
        assert_eq!(saved["performanceMode"], "fast");
        let event = &saved["progress"][1];
        assert_eq!(event["chunkIndex"], 1);
        assert_eq!(event["chunkCount"], 2);
        assert_eq!(event["pairStart"], 1);
        assert_eq!(event["pairEnd"], 33);
        assert_eq!(event["frameStart"], 1);
        assert_eq!(event["frameEnd"], 34);
        assert_eq!(event["outputPath"], json!(published.join("chunk_0001_0001-0033.mat")));
        fs::write(&plan[1].path, b"second")?;
        SessionFiles::publish_staged(&work, &published)?;
        let sessions = serde_json::to_value(SessionFiles::in_directory(&published).unwrap())?;
        assert!(sessions.get("fft").is_none() && sessions.get("imageValidation").is_none());
        assert_eq!(sessions["chunks"][1]["frameStart"], 34);
        Ok(())
    }

    #[test]
    fn adaptive_and_count_chunks_place_remainder_in_last_chunk() {
        let dir = Path::new("session");
        let small = chunk_plan_with_mode(dir, 999, 1, ChunkMode::Adaptive, 0);
        assert_eq!(small.len(), 1);
        assert_eq!((small[0].pair_start, small[0].pair_end), (1, 999));

        let m2 = chunk_plan_with_mode(dir, 9998, 1, ChunkMode::Adaptive, 0);
        assert_eq!(m2.len(), 10);
        assert!(m2[..9].iter().all(|c| c.pair_end - c.pair_start + 1 == 1000));
        assert_eq!((m2[9].pair_start, m2[9].pair_end, m2[9].frame_end), (9001, 9998, 9999));

        let absorbed = chunk_plan_with_mode(dir, 10049, 1, ChunkMode::Adaptive, 0);
        assert_eq!(absorbed.len(), 10);
        assert!(absorbed[..9].iter().all(|c| c.pair_end - c.pair_start + 1 == 1000));
        assert_eq!((absorbed[9].pair_start, absorbed[9].pair_end), (9001, 10049));

        let by_count = chunk_plan_with_mode(dir, 9998, 1, ChunkMode::Count, 10);
        assert_eq!(by_count.len(), 10);
        assert!(by_count[..9].iter().all(|c| c.pair_end - c.pair_start + 1 == 1000));
        assert_eq!((by_count[9].pair_start, by_count[9].pair_end), (9001, 9998));

        let small_count = chunk_plan_with_mode(dir, 34, 1, ChunkMode::Count, 4);
        assert_eq!(small_count.len(), 4);
        assert_eq!(small_count.iter().map(|c| c.pair_end - c.pair_start + 1).collect::<Vec<_>>(), vec![8, 8, 8, 10]);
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
