use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{BufRead, BufReader},
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::UNIX_EPOCH,
};
use tauri::{ipc::Channel, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

use crate::{
    conditions::{blocking, experiment_root},
    experiment::{is_link, publish_export, read_case_capture_rates, LEGACY_PREPROCESSED_STAGE, PIVLAB_STAGE, PREPROCESSED_FOLDER},
    piv_checkpoint::lock_job,
    pivlab::{job_id, JobDirectory},
    toolchain::{hidden_command, installed_exe},
};

pub(crate) static EXPORT: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Raw,
    Preprocessed,
    Tecplot,
}

impl Source {
    fn stage(self, name: &str) -> bool {
        match self {
            Self::Raw => matches!(name, "00_raw" | "raw"),
            Self::Preprocessed => Self::preprocessed_frames(name).is_some(),
            Self::Tecplot => matches!(name, "03_result" | "003_result" | "003_results" | "02_tecplot" | "002_TECPLOT"),
        }
    }

    fn preprocessed_frames(stage: &str) -> Option<&'static [&'static str]> {
        if stage == LEGACY_PREPROCESSED_STAGE {
            Some(&["matlab", "frames"])
        } else if stage == PIVLAB_STAGE.0 || PIVLAB_STAGE.1.contains(&stage) {
            Some(&[PREPROCESSED_FOLDER, "matlab", "frames"])
        } else {
            None
        }
    }

    fn preprocessed_path(folder: &Path, require_frames: bool) -> bool {
        let mut parts = folder.iter().skip(1);
        let Some(expected) = parts.next().and_then(|stage| stage.to_str()).and_then(Self::preprocessed_frames) else {
            return false;
        };
        for name in expected {
            match parts.next() {
                Some(actual) if actual == *name => (),
                Some(_) => return false,
                None => return !require_frames,
            }
        }
        parts.next().is_none()
    }

    fn accepts(self, folder: &Path) -> bool {
        match self {
            Self::Raw => true,
            Self::Preprocessed => Self::preprocessed_path(folder, true),
            Self::Tecplot => folder.file_name().and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("png_")),
        }
    }
}

#[derive(Serialize)]
pub struct Sequence {
    folder: String,
    label: String,
    format: String,
    fingerprint: String,
    frames: usize,
    width: u32,
    height: u32,
    #[serde(rename = "captureFps")]
    capture_fps: Option<f64>,
}

fn format(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "tif" | "tiff" => Some("TIFF"),
        "png" => Some("PNG"),
        "jpg" | "jpeg" => Some("JPEG"),
        "bmp" => Some("BMP"),
        _ => None,
    }
}

fn natural_key(path: &Path) -> Vec<(u8, usize, String)> {
    let name = path.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
    let mut start = 0;
    let mut digits = name.as_bytes().first().is_some_and(u8::is_ascii_digit);
    let mut pieces = Vec::new();
    for (index, character) in name.char_indices().chain(std::iter::once((name.len(), '\0'))) {
        let next = character.is_ascii_digit();
        if index == name.len() || next != digits {
            let value = &name[start..index];
            if digits {
                let without_zeros = value.trim_start_matches('0');
                pieces.push((1, without_zeros.len(), without_zeros.to_string()));
            } else if !value.is_empty() {
                pieces.push((0, 0, value.to_string()));
            }
            start = index;
            digits = next;
        }
    }
    pieces
}

fn local_images(folder: &Path, kind: Option<&str>) -> Result<Vec<PathBuf>, String> {
    let entries = fs::read_dir(folder).map_err(|error| format!("无法读取 {}：{error}", folder.display()))?;
    let mut images = Vec::new();
    for entry in entries {
        let path = entry.map_err(|error| error.to_string())?.path();
        if format(&path).is_some_and(|value| kind.is_none_or(|wanted| wanted == value)) {
            let meta = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
            if meta.is_file() && !is_link(&meta) {
                images.push(path);
            }
        }
    }
    images.sort_by_cached_key(|path| (natural_key(path), path.clone()));
    Ok(images)
}

// Use stable file identities so queued entries remain valid after an app restart.
fn fingerprint(files: &[PathBuf]) -> Result<String, String> {
    let mut hash = 0xcbf29ce484222325_u64;
    for file in files {
        let meta = fs::symlink_metadata(file).map_err(|error| error.to_string())?;
        let modified = meta.modified().map_err(|error| error.to_string())?;
        let timestamp = match modified.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_nanos() as i128,
            Err(error) => -(error.duration().as_nanos() as i128),
        };
        let name = file.file_name().unwrap_or_default().to_string_lossy();
        for byte in name.bytes().chain([0]).chain(meta.len().to_le_bytes()).chain(timestamp.to_le_bytes()) {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
    }
    Ok(format!("{hash:016x}"))
}

fn label(folder: &Path, source: Source) -> String {
    folder.components().enumerate().filter(|(index, item)| {
        !(*index == 1 && source.stage(&item.as_os_str().to_string_lossy()) || source == Source::Preprocessed && *index > 1)
    }).map(|(_, item)| item.as_os_str().to_string_lossy()).collect::<Vec<_>>().join(" / ")
}

fn video_file_name(folder: &Path, source: Source) -> String {
    let prefix = match source { Source::Raw => "raw", Source::Preprocessed => "preprocessed", Source::Tecplot => "tecplot" };
    let parts = folder.components().enumerate().filter_map(|(index, item)| {
        let part = item.as_os_str().to_str()?;
        if index == 1 && source.stage(part) || source == Source::Preprocessed && index > 1 {
            return None;
        }
        if source == Source::Tecplot && index > 1 {
            if part.starts_with("Tecplot_") {
                return None;
            }
            if let Some((group, _)) = part.split_once('_') {
                match group {
                    "00" => return Some("combined"),
                    "01" => return Some("speed_streamlines"),
                    "02" => return Some("u_velocity"),
                    "03" => return Some("v_velocity"),
                    "04" => return Some("vorticity"),
                    _ => {}
                }
            }
            return Some(part.strip_prefix("png_high_").or_else(|| part.strip_prefix("png_")).unwrap_or(part));
        }
        Some(part)
    }).collect::<Vec<_>>().join("_");
    let mut name = parts.split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>().join("_").to_ascii_lowercase();
    name.truncate(100);
    let name = name.trim_end_matches('_');
    let name = if name.is_empty() { "sequence" } else { name };
    format!("{prefix}_{name}.mp4")
}

fn publish_video(pending: &Path, output: &Path, filename: &str) -> Result<PathBuf, String> {
    let stem = filename.strip_suffix(".mp4").ok_or("无效的 MP4 文件名。")?;
    for number in 1..=u32::MAX {
        let path = if number == 1 { output.join(filename) } else { output.join(format!("{stem}_{number:02}.mp4")) };
        match publish_export(pending, &path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("无法保存 MP4：{error}")),
        }
    }
    Err("MP4 输出编号已用完。".into())
}

#[tauri::command]
pub async fn scan_video_sequences(root: String, source: Source) -> Result<Vec<Sequence>, String> {
    blocking(move || {
        let root = experiment_root(&root)?;
        // Capture frequency is optional. A missing or unreadable setting still allows video export.
        let capture_rates = if source == Source::Raw {
            read_case_capture_rates(&root).unwrap_or_default()
        } else {
            Default::default()
        };
        let mut sequences = Vec::new();
        let walk = WalkDir::new(&root).follow_links(false).sort_by_file_name().into_iter()
            .filter_entry(|entry| {
                if entry.depth() == 0 { return true; }
                let name = entry.file_name().to_string_lossy();
                entry.file_type().is_dir() && !name.starts_with('.') &&
                    (source != Source::Tecplot || !crate::tecplot_batch::render_pending(entry.path())) &&
                    (entry.depth() != 2 || source.stage(&name)) &&
                    (entry.depth() <= 2 || source != Source::Preprocessed ||
                        entry.path().strip_prefix(&root).is_ok_and(|path| Source::preprocessed_path(path, false))) &&
                    entry.metadata().is_ok_and(|meta| !is_link(&meta))
            });
        for entry in walk {
            let entry = entry.map_err(|error| error.to_string())?;
            if entry.depth() < 2 { continue; }
            let relative = entry.path().strip_prefix(&root).map_err(|error| error.to_string())?;
            if !source.accepts(relative) { continue; }
            let capture_fps = relative.iter().next().and_then(|case| case.to_str())
                .and_then(|case| capture_rates.get(case).copied());
            let files = local_images(entry.path(), None)?;
            let mut groups: std::collections::BTreeMap<&str, Vec<PathBuf>> = Default::default();
            for file in files {
                if let Some(kind) = format(&file) {
                    groups.entry(kind).or_default().push(file);
                }
            }
            let several = groups.len() > 1;
            for (format, frames) in groups {
                let Some((width, height)) = frames.iter().find_map(|path| image::image_dimensions(path).ok()) else { continue; };
                let label = label(relative, source);
                sequences.push(Sequence { folder: relative.to_string_lossy().into_owned(),
                    label: if several { format!("{label} · {format}") } else { label },
                    format: format.into(), fingerprint: fingerprint(&frames)?, frames: frames.len(), width, height, capture_fps });
            }
        }
        Ok(sequences)
    }).await
}

fn ffmpeg_path() -> Option<PathBuf> {
    installed_exe("FFmpeg", "ffmpeg.exe", Vec::new())
}

#[tauri::command]
pub async fn detect_video_encoder() -> Result<Option<PathBuf>, String> {
    blocking(|| Ok(ffmpeg_path())).await
}

#[tauri::command]
pub async fn choose_video_path(window: WebviewWindow, current: String, purpose: String) -> Result<Option<String>, String> {
    blocking(move || {
        let title = match purpose.as_str() {
            "source" => "选择实验目录",
            "output" => "选择 MP4 输出目录",
            "encoder" => "选择 ffmpeg.exe",
            _ => return Err("未知的路径类型。".into()),
        };
        let mut picker = window.dialog().file().set_parent(&window).set_title(title);
        let path = Path::new(current.trim().trim_matches('"'));
        if let Some(dir) = (if path.is_dir() { Some(path) } else { path.parent() }).filter(|path| path.is_absolute() && path.is_dir()) {
            picker = picker.set_directory(dir);
        }
        let entry = if purpose == "encoder" { picker.add_filter("FFmpeg", &["exe"]).blocking_pick_file() } else { picker.blocking_pick_folder() };
        entry.map(|entry| entry.into_path().map(|path| path.display().to_string()).map_err(|error| error.to_string())).transpose()
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Export {
    root: String,
    source: Source,
    folder: String,
    format: String,
    #[serde(default)]
    fingerprint: String,
    frames: usize,
    start: usize,
    limit: usize,
    fps: Option<f64>,
    capture_fps: Option<f64>,
    duration: Option<f64>,
    playback_seconds: Option<f64>,
    output: String,
    encoder: String,
}

fn plan(files: &[PathBuf], request: &Export) -> Result<(Vec<PathBuf>, f64), String> {
    let positive = |value: f64| value.is_finite() && value > 0.0;
    if request.source == Source::Raw && request.capture_fps.is_some_and(|fps| !positive(fps)) {
        return Err("RAW 原图的采集 FPS 必须为正数。".into());
    }
    let start = request.start.checked_sub(1).filter(|&offset| offset < files.len()).ok_or("起始序号超出序列范围。")?;
    let available = files.len() - start;
    let count = if request.limit == 0 { available } else { available.min(request.limit) };
    let fps = if let Some(seconds) = request.playback_seconds {
        if !positive(seconds) || request.duration.is_some() {
            return Err("请为全帧导出填写有效的播放时长。".into());
        }
        count as f64 / seconds
    } else {
        request.fps.unwrap_or(0.0)
    };
    if !positive(fps) || !positive(count as f64 / fps) {
        return Err("视频播放 FPS 必须为有效的正数。".into());
    }
    let selected = match request.duration {
        Some(seconds) if positive(seconds) => {
            let target = (seconds * fps).round();
            if target < if count == 1 { 1.0 } else { 2.0 } || target > count as f64 {
                return Err("目标时长需要的帧数超出可抽帧范围。".into());
            }
            target as usize
        }
        Some(_) => return Err("目标时长必须为正数。".into()),
        None => count,
    };
    let frames = (0..selected).map(|index| {
        let offset = if selected == 1 { 0 } else { (index as f64 * (count - 1) as f64 / (selected - 1) as f64).round() as usize };
        files[start + offset].clone()
    }).collect();
    Ok((frames, fps))
}

#[derive(Serialize, Clone)]
pub struct Progress {
    completed: usize,
    total: usize,
}

#[derive(Serialize)]
pub struct Output {
    path: PathBuf,
    frames: usize,
    seconds: f64,
}

#[tauri::command]
pub async fn export_video(request: Export, on_progress: Channel<Progress>) -> Result<Output, String> {
    blocking(move || {
        let _guard = EXPORT.try_lock().map_err(|_| "已有视频正在导出。")?;
        let root = experiment_root(&request.root)?;
        let relative = Path::new(&request.folder);
        if relative.components().any(|part| !matches!(part, Component::Normal(_))) ||
            !relative.components().nth(1).is_some_and(|part| request.source.stage(&part.as_os_str().to_string_lossy())) {
            return Err("图片序列路径无效。".into());
        }
        let folder = root.join(relative);
        let resolved = dunce::canonicalize(&folder).map_err(|error| error.to_string())?;
        if resolved != folder || !request.source.accepts(relative) {
            return Err("图片序列路径发生变化，请重新扫描。".into());
        }
        if request.source == Source::Tecplot && folder.ancestors().take_while(|path| *path != root)
            .any(crate::tecplot_batch::render_pending)
        {
            return Err("Tecplot 出图尚未完成。".into());
        }
        let _sequence = if request.source == Source::Preprocessed {
            let stage = folder.parent().and_then(Path::parent).ok_or("预处理目录无效。")?;
            lock_job(stage, true)?
        } else { None };
        let files = local_images(&folder, Some(&request.format))?;
        if files.len() != request.frames || fingerprint(&files)? != request.fingerprint {
            return Err("图片序列已变化，请重新扫描后加入队列。".into());
        }
        let (frames, fps) = plan(&files, &request)?;
        let dimensions = image::image_dimensions(&frames[0]).map_err(|error| error.to_string())?;
        for frame in &frames[1..] {
            let size = image::image_dimensions(frame)
                .map_err(|error| format!("无法读取 {}：{error}", frame.display()))?;
            if size != dimensions {
                return Err(format!("{} 的尺寸为 {} × {}，首帧为 {} × {}。",
                    frame.file_name().unwrap_or_default().to_string_lossy(), size.0, size.1, dimensions.0, dimensions.1));
            }
        }
        let encoder = if request.encoder.trim().is_empty() { ffmpeg_path() } else { Some(PathBuf::from(request.encoder.trim().trim_matches('"'))) }
            .filter(|path| path.is_absolute() && path.is_file() && path.file_name().is_some_and(|name| name.eq_ignore_ascii_case("ffmpeg.exe")))
            .ok_or("未找到 ffmpeg.exe。")?;
        let output = Path::new(request.output.trim().trim_matches('"'));
        if !output.is_absolute() { return Err("请选择输出目录的绝对路径。".into()); }
        fs::create_dir_all(output).map_err(|error| format!("无法创建输出目录：{error}"))?;
        let output = dunce::canonicalize(output).map_err(|error| error.to_string())?;
        let id = job_id()?;
        let stage = JobDirectory::create(&output,&format!(".video-{id}"))?;
        let list = stage.0.join("frames.ffconcat");
        let mut content = String::new();
        for frame in &frames {
            let path = frame.to_string_lossy().replace('\\', "/");
            if path.contains(['\n','\r']) { return Err("图片路径包含不支持的换行符。".into()); }
            content.push_str(&format!("file '{}'\n", path.replace('\'', "'\\''")));
        }
        fs::write(&list,content).map_err(|error| error.to_string())?;
        let pending = stage.0.join("output.mp4");
        let log = stage.0.join("ffmpeg.log");
        let stderr = fs::File::create(&log).map_err(|error| error.to_string())?;
        let mut child = hidden_command(&encoder).current_dir(&stage.0)
            .args(["-hide_banner", "-nostdin", "-n", "-r", &fps.to_string(),
                "-f", "concat", "-safe", "0", "-i", "frames.ffconcat",
                "-an", "-c:v", "libx264", "-preset", "fast", "-crf", "18",
                "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-pix_fmt", "yuv420p",
                "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", "output.mp4"])
            .stdout(Stdio::piped()).stderr(Stdio::from(stderr)).spawn()
            .map_err(|error| format!("无法启动 FFmpeg：{error}"))?;
        let mut completed = 0;
        let stream = child.stdout.take().ok_or("无法读取 FFmpeg 进度。")?;
        for line in BufReader::new(stream).lines().map_while(Result::ok) {
            if let Some(value) = line.strip_prefix("frame=").and_then(|value| value.trim().parse::<usize>().ok()) {
                completed = value;
                let _ = on_progress.send(Progress { completed: value.min(frames.len()), total: frames.len() });
            }
        }
        let status = child.wait().map_err(|error| error.to_string())?;
        if !status.success() || completed != frames.len() || !pending.is_file() {
            let detail = fs::read_to_string(&log).unwrap_or_default().lines().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
            return Err(format!("FFmpeg 导出未完成（{completed}/{} 帧）。\n{detail}", frames.len()));
        }
        let after = local_images(&folder, Some(&request.format))?;
        if fingerprint(&after)? != request.fingerprint {
            return Err("导出期间图片序列发生变化，请重新扫描。".into());
        }
        let path = publish_video(&pending, &output, &video_file_name(relative, request.source))?;
        Ok(Output { path, frames: frames.len(), seconds: frames.len() as f64 / fps })
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_sequences_read_their_own_capture_frequency() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &job_id()?)?;
        for folder in ["case_a/00_raw/subfolder", "case_b/raw", "case_c/00_raw"] {
            let directory = fixture.0.join(folder);
            fs::create_dir_all(&directory)?;
            image::GrayImage::new(2, 3).save(directory.join("00000001.png"))?;
        }
        let scan = || tauri::async_runtime::block_on(scan_video_sequences(
            fixture.0.to_string_lossy().into_owned(), Source::Raw,
        ));
        assert!(scan()?.iter().all(|sequence| sequence.capture_fps.is_none()));
        crate::experiment::write_case_capture_rate(&fixture.0, "case_a", "125.5")?;
        crate::experiment::write_case_capture_rate(&fixture.0, "case_b", "250")?;
        let rates: Vec<_> = scan()?.iter().map(|sequence| sequence.capture_fps).collect();
        assert_eq!(rates, [Some(125.5), Some(250.0), None]);
        crate::experiment::write_case_capture_rate(&fixture.0, "case_b", "")?;
        assert!(scan()?[1].capture_fps.is_none());
        Ok(())
    }

    #[test]
    fn scans_preprocessed_sequences_in_current_and_legacy_folders() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &job_id()?)?;
        let sequences = [
            "case_a/01_pivlab/preprocessed/matlab/frames",
            "case_b/01_preprocessed/matlab/frames",
            "case_c/01__pivlab/preprocessed/matlab/frames",
        ];
        let unrelated = [
            "case_a/01_pivlab/session/matlab/frames",
            "case_b/01_preprocessed/other/matlab/frames",
        ];
        for folder in sequences.into_iter().chain(unrelated) {
            let directory = fixture.0.join(folder);
            fs::create_dir_all(&directory)?;
            image::GrayImage::new(2, 3).save(directory.join("00000001.png"))?;
        }
        let scanned = tauri::async_runtime::block_on(scan_video_sequences(
            fixture.0.to_string_lossy().into_owned(), Source::Preprocessed,
        ))?;
        assert_eq!(scanned.len(), sequences.len());
        for (sequence, folder) in scanned.into_iter().zip(sequences) {
            assert_eq!(Path::new(&sequence.folder), Path::new(folder));
            assert_eq!(sequence.label, folder.split('/').next().unwrap());
            assert_eq!((sequence.frames, sequence.width, sequence.height), (1, 2, 3));
        }
        Ok(())
    }

    #[test]
    fn playback_duration_keeps_the_selected_frames_and_derives_fps() {
        let files: Vec<_> = (1..=6).map(|index| PathBuf::from(format!("{index}.png"))).collect();
        let request: Export = serde_json::from_value(serde_json::json!({
            "root": "", "source": "raw", "folder": "", "format": "PNG", "frames": 6,
            "start": 2, "limit": 3, "playbackSeconds": 2, "output": "", "encoder": ""
        })).unwrap();
        let (selected, fps) = plan(&files, &request).unwrap();
        assert_eq!(selected, files[1..4]);
        assert_eq!(fps, 1.5);
    }

    #[test]
    fn video_sampling_preserves_old_queue_requests_and_capture_fps_is_optional() {
        let files: Vec<_> = (1..=5).map(|index| PathBuf::from(format!("{index}.png"))).collect();
        let mut params = serde_json::json!({
            "root": "", "source": "tecplot", "folder": "", "format": "png", "frames": 5,
            "start": 1, "limit": 0, "fps": 8, "output": "", "encoder": ""
        });
        let parse = |value: &serde_json::Value| serde_json::from_value::<Export>(value.clone());
        assert_eq!(plan(&files, &parse(&params).unwrap()).unwrap().0, files);
        params["duration"] = serde_json::json!(0.375);
        assert_eq!(plan(&files, &parse(&params).unwrap()).unwrap().0, [
            files[0].clone(), files[2].clone(), files[4].clone(),
        ]);
        params["source"] = serde_json::json!("raw");
        assert!(plan(&files, &parse(&params).unwrap()).is_ok());
        params["captureFps"] = serde_json::json!(0);
        assert!(plan(&files, &parse(&params).unwrap()).is_err());
        params["captureFps"] = serde_json::json!(250);
        assert_eq!(plan(&files, &parse(&params).unwrap()).unwrap().0.len(), 3);
        params["fps"] = serde_json::json!(0);
        assert!(plan(&files, &parse(&params).unwrap()).is_err());
    }

    #[test]
    fn publish_video_keeps_existing_export() -> Result<(), String> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &job_id()?)?;
        let pending = fixture.0.join("pending.mp4");
        let original = fixture.0.join("raw_case.mp4");
        fs::write(&pending, b"new").map_err(|error| error.to_string())?;
        fs::write(&original, b"old").map_err(|error| error.to_string())?;
        let result = publish_video(&pending, &fixture.0, "raw_case.mp4")?;
        assert_eq!(result, fixture.0.join("raw_case_02.mp4"));
        assert_eq!(fs::read(original).unwrap(), b"old");
        assert_eq!(fs::read(result).unwrap(), b"new");
        Ok(())
    }

    #[test]
    fn video_names_keep_case_plot_and_resolution() {
        let raw = Path::new("工况 D090_gain_v010_r01/00_raw/相机 A");
        assert_eq!(video_file_name(raw, Source::Raw), "raw_d090_gain_v010_r01_a.mp4");
        for batch in ["Tecplot_123-456", "Tecplot_01"] {
            let plot = PathBuf::from("D090_GAIN_V010_R01/03_result").join(batch)
                .join("04_vorticity/png_high_3840px");
            assert_eq!(video_file_name(&plot, Source::Tecplot),
                "tecplot_d090_gain_v010_r01_vorticity_3840px.mp4");
        }
    }

    #[test]
    fn video_names_cover_non_ascii_and_long_sequences() {
        let non_ascii = Path::new("实验组/00_raw/图像序列");
        assert_eq!(video_file_name(non_ascii, Source::Raw), "raw_sequence.mp4");
        let folder = PathBuf::from("A".repeat(120)).join("00_raw");
        assert_eq!(video_file_name(&folder, Source::Raw),
            format!("raw_{}.mp4", "a".repeat(100)));
    }
}
