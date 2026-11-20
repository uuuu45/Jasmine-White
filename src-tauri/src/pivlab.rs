use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

use crate::{
    conditions::{blocking, image_names, raw_directory},
    experiment::{directory_exists, stage_name, STAGES},
    mask_editor::native_geometry,
    matlab_desktop,
    toolchain::{detect, detect_mask_python, detect_python, hidden_command},
    pivlab_config::{batch_configuration, batch_roi, load_roi, Roi},
};

static MATLAB_JOB: Mutex<()> = Mutex::new(());
static PREVIEW_JOB: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub(crate) pairing: String,
    pub(crate) background: String,
    pub(crate) auto_contrast: bool,
    pub(crate) clahe: bool,
    pub(crate) clahe_size: u32,
    pub(crate) highpass: bool,
    pub(crate) highpass_size: u32,
    pub(crate) wiener: bool,
    pub(crate) wiener_size: u32,
}

impl Settings {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if !matches!(self.pairing.as_str(), "adjacent" | "pairwise")
            || !matches!(self.background.as_str(), "off" | "mean" | "minimum")
            || !(2..=4096).contains(&self.clahe_size)
            || !(1..=255).contains(&self.highpass_size)
            || !(1..=255).contains(&self.wiener_size)
        {
            return Err("PIVlab 预处理参数超出支持范围。".into());
        }
        Ok(())
    }
}

pub(crate) struct JobDirectory(pub(crate) PathBuf);

impl JobDirectory {
    pub(crate) fn create(parent: &Path, name: &str) -> Result<Self, String> {
        let parent = dunce::canonicalize(parent).map_err(|error| error.to_string())?;
        let path = parent.join(name);
        fs::create_dir(&path).map_err(|error| format!("无法创建 {}：{error}", path.display()))?;
        Ok(Self(path))
    }
}

impl Drop for JobDirectory {
    fn drop(&mut self) {
        if directory_exists(&self.0).unwrap_or(false)
            && dunce::canonicalize(&self.0).is_ok_and(|resolved| resolved == self.0)
        {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

pub(crate) fn job_id() -> Result<String, String> {
    let time = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|error| error.to_string())?;
    Ok(format!("{}-{}", std::process::id(), time.as_nanos()))
}

struct Job {
    directory: JobDirectory,
    files: Vec<String>,
    names: Vec<String>,
    stage: Option<PathBuf>,
    id: String,
}

impl Job {
    fn new(cache: &Path, root: &str, case: &str, batch: bool) -> Result<Self, String> {
        let raw = raw_directory(root, case)?;
        let names = image_names(root, case)?;
        if names.len() < 2 {
            return Err("此工况至少需要两张原始图像。".into());
        }
        let files = names
            .iter()
            .map(|name| raw.join(name).to_string_lossy().into_owned())
            .collect();
        let id = job_id()?;
        fs::create_dir_all(cache).map_err(|error| error.to_string())?;
        let stage = if batch {
            let case = raw.parent().ok_or("工况目录无效。")?;
            let stage = case.join(stage_name(case, STAGES[1].0, STAGES[1].1)?);
            if !directory_exists(&stage)? {
                fs::create_dir(&stage).map_err(|error| format!("无法创建 PIVlab 目录：{error}"))?;
            }
            Some(stage)
        } else {
            None
        };
        Ok(Self {
            directory: JobDirectory::create(cache, &format!("piv-{id}"))?,
            files,
            names,
            stage,
            id,
        })
    }

    fn run_preview(&self, settings: &Settings, roi: Option<Roi>, geometry: Option<&Path>) -> Result<(), String> {
        let python = if geometry.is_some() {
            detect_mask_python().ok_or("预览原生 ROI / Mask 需要工具链中的编辑环境。")?
        } else {
            detect_python().ok_or("未检测到可使用 NumPy 和 Pillow 的 Python。")?
        };
        let directory = &self.directory.0;
        let files = if settings.background == "off" {
            &self.files[..self.files.len().min(10)]
        } else {
            &self.files
        };
        if let Some(geometry) = geometry {
            fs::copy(geometry, directory.join("roi_mask.mat")).map_err(|error| error.to_string())?;
        }
        let request = serde_json::json!({"files": files, "settings": settings, "roi": roi, "nativeGeometry": geometry.is_some()});
        fs::write(directory.join("request.json"), request.to_string())
            .map_err(|error| error.to_string())?;
        fs::write(directory.join("jasmine_preview.py"), include_str!("jasmine_preview.py"))
            .map_err(|error| error.to_string())?;
        let output = hidden_command(&python)
            .current_dir(directory)
            .args(["-I", "-B", "-X", "utf8", "jasmine_preview.py"])
            .output()
            .map_err(|error| format!("无法启动 Python：{error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let detail = stderr.lines().rfind(|line| !line.trim().is_empty());
            return Err(format!("Python 预览失败：{}", detail.unwrap_or("处理进程异常退出。")));
        }
        Ok(())
    }

    fn run_batch(&self, destination: &Path, configuration: &[u8], roi: Option<&[u8]>, geometry: Option<&Path>) -> Result<(), String> {
        let tools = detect();
        let matlab = tools
            .matlab
            .ok_or("未检测到 MATLAB，请在设置的工具链页检查安装。")?;
        let pivlab = tools
            .pivlab
            .ok_or("未检测到兼容的 PIVlab，请在设置的工具链页检查安装。")?;
        let directory = &self.directory.0;
        let request = serde_json::json!({"files": self.files, "destination": destination, "hasRoi": roi.is_some(), "nativeGeometry": geometry.is_some()});
        let config_path = destination.join("pivlab_preprocessing.mat");
        fs::write(config_path, configuration).map_err(|error| error.to_string())?;
        if let Some(geometry) = geometry {
            fs::copy(geometry, destination.join("roi_mask.mat")).map_err(|error| error.to_string())?;
        }
        if let Some(roi) = roi {
            fs::write(destination.join("roi.mat"), roi).map_err(|error| error.to_string())?;
        }
        fs::write(directory.join("request.json"), request.to_string())
            .map_err(|error| error.to_string())?;
        fs::write(
            directory.join("jasmine_preprocess.m"),
            include_str!("jasmine_preprocess.m").trim_start_matches('\u{feff}'),
        )
        .map_err(|error| error.to_string())?;
        let mut command = hidden_command(&matlab);
        command.current_dir(directory)
            .env("JASMINE_PIVLAB_ROOT", pivlab)
            .env("JASMINE_PIV_JOB", directory)
            .args([
                "-nosplash",
                "-logfile",
                "matlab.log",
                "-r",
                r"try; cd(getenv('JASMINE_PIV_JOB')); jasmine_preprocess; exit(0); catch err; fprintf(2,'%s\n',getReport(err)); exit(1); end",
            ]);
        let output = matlab_desktop::output(&mut command)
            .map_err(|error| format!("无法运行 MATLAB：{error}"))?;
        if !output.status.success() {
            let log = fs::read_to_string(directory.join("matlab.log"))
                .unwrap_or_else(|_| String::from_utf8_lossy(&output.stderr).into_owned());
            let mut tail: Vec<_> = log
                .lines()
                .rev()
                .filter(|line| !line.trim().is_empty())
                .take(12)
                .collect();
            tail.reverse();
            return Err(format!(
                "PIVlab 处理失败（{}）\n{}",
                output.status,
                tail.join("\n")
            ));
        }
        Ok(())
    }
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

#[tauri::command]
pub async fn preview_pivlab(
    app: tauri::AppHandle,
    root: String,
    case: String,
    settings: Settings,
) -> Result<Preview, String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?;
    blocking(move || {
        let _guard = PREVIEW_JOB
            .try_lock()
            .map_err(|_| "已有预览正在生成。")?;
        settings.validate()?;
        let job = Job::new(&cache, &root, &case, false)?;
        let geometry = native_geometry(&root, &case)?;
        let legacy = if geometry.is_none() { load_roi(&root, &case)? } else { None };
        job.run_preview(&settings, legacy, geometry.as_deref())?;
        let frames = job.names
            .iter()
            .take(10)
            .enumerate()
            .map(|(index, name)| {
                Ok(Frame {
                    name: name.clone(),
                    raw: preview_image(&job.directory.0, index + 1, "raw")?,
                    processed: preview_image(&job.directory.0, index + 1, "processed")?,
                })
            })
            .collect::<Result<_, String>>()?;
        let background_count = match (settings.background.as_str(), settings.pairing.as_str()) {
            ("off", _) => 0,
            (_, "pairwise") => 2,
            _ => 1,
        };
        let backgrounds = (1..=background_count)
            .map(|index| preview_image(&job.directory.0, index, "background"))
            .collect::<Result<_, String>>()?;
        Ok(Preview { frames, backgrounds })
    })
    .await
}

#[derive(Serialize)]
pub struct BatchResult {
    path: PathBuf,
    frames: usize,
}

#[tauri::command]
pub async fn batch_pivlab(
    app: tauri::AppHandle,
    root: String,
    case: String,
) -> Result<BatchResult, String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?;
    blocking(move || {
        let _guard = MATLAB_JOB
            .try_lock()
            .map_err(|_| "已有 PIVlab 任务正在运行。")?;
        let (configuration, settings) = batch_configuration(&root)?;
        let geometry = native_geometry(&root, &case)?;
        let roi = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
        let job = Job::new(&cache, &root, &case, true)?;
        let stage = job.stage.as_deref().ok_or("PIVlab 目录无效。")?;
        let output = JobDirectory::create(stage, &format!(".preprocess-{}", job.id))?;
        job.run_batch(&output.0, &configuration, roi.as_deref(), geometry.as_deref())?;
        let frames = if settings.pairing == "pairwise" {
            job.files.len() / 2 * 2
        } else {
            job.files.len()
        };
        if !output.0.join(format!("{frames:08}.tif")).is_file() {
            return Err("PIVlab 批量处理未生成完整图像序列。".into());
        }
        let manifest =
            serde_json::json!({"settings": settings, "sourceFiles": &job.names[..frames]});
        fs::write(output.0.join("preprocessing.json"), manifest.to_string())
            .map_err(|error| error.to_string())?;
        let path = stage.join(format!("preprocess-{}", job.id));
        fs::rename(&output.0, &path).map_err(|error| format!("无法发布预处理结果：{error}"))?;
        Ok(BatchResult { path, frames })
    })
    .await
}
