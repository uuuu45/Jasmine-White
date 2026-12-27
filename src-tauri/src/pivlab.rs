use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

use crate::{
    conditions::{blocking, case_directory, image_names, raw_directory},
    experiment::{directory_exists, stage_name, STAGES},
    mask_editor::native_geometry,
    matlab_desktop,
    pivlab_config::{batch_configuration, batch_roi},
    toolchain::{detect_matlab, detect_pivlab, hidden_command},
};

pub(crate) static PIV_JOB: Mutex<()> = Mutex::new(());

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

pub(crate) fn copy_geometry(destination: &Path, roi: Option<&[u8]>, geometry: Option<&Path>) -> Result<(), String> {
    if let Some(geometry) = geometry {
        fs::copy(geometry, destination.join("roi_mask.mat")).map_err(|error| error.to_string())?;
    }
    if let Some(roi) = roi {
        fs::write(destination.join("roi.mat"), roi).map_err(|error| error.to_string())?;
    }
    Ok(())
}

struct Job {
    directory: JobDirectory,
    files: Vec<String>,
    names: Vec<String>,
    stage: PathBuf,
    id: String,
}

impl Job {
    fn new(cache: &Path, root: &str, case: &str) -> Result<Self, String> {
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
        let case = case_directory(root, case)?;
        let stage = case.join(stage_name(&case, STAGES[1].0, STAGES[1].1)?);
        if !directory_exists(&stage)? {
            fs::create_dir(&stage).map_err(|error| format!("无法创建 PIVlab 目录：{error}"))?;
        }
        Ok(Self {
            directory: JobDirectory::create(cache, &format!("piv-{id}"))?,
            files,
            names,
            stage,
            id,
        })
    }

    fn run_batch(&self, destination: &Path, configuration: &[u8], roi: Option<&[u8]>, geometry: Option<&Path>) -> Result<(), String> {
        let directory = &self.directory.0;
        let request = serde_json::json!({"files": self.files, "destination": destination, "hasRoi": roi.is_some(), "nativeGeometry": geometry.is_some()});
        let config_path = destination.join("pivlab_preprocessing.mat");
        fs::write(config_path, configuration).map_err(|error| error.to_string())?;
        copy_geometry(destination, roi, geometry)?;
        run_matlab(directory, &request)
    }
}

pub(crate) fn run_matlab(directory: &Path, request: &serde_json::Value) -> Result<(), String> {
    run_matlab_worker(directory, request).map_err(|error| error.message)
}

pub(crate) struct MatlabFailure {
    pub(crate) message: String,
    code: Option<i32>,
}

impl MatlabFailure {
    pub(crate) fn heap_corruption(&self) -> bool {
        cfg!(windows) && self.code == Some(0xc000_0374_u32 as i32)
    }
}

impl From<String> for MatlabFailure {
    fn from(message: String) -> Self { Self { message, code: None } }
}

pub(crate) fn stage_preprocessing_scripts(directory: &Path) -> Result<(), String> {
    for (name, source) in [
        ("jasmine_prepare_frame.m", include_str!("jasmine_prepare_frame.m")),
        ("jasmine_preprocess.m", include_str!("jasmine_preprocess.m")),
        ("jasmine_read_piv_pixels.m", include_str!("jasmine_read_piv_pixels.m")),
    ] {
        fs::write(directory.join(name), source.trim_start_matches('\u{feff}'))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn run_matlab_worker(directory: &Path, request: &serde_json::Value) -> Result<(), MatlabFailure> {
    let matlab = detect_matlab().ok_or_else(|| "未检测到 MATLAB，请在设置的工具链页检查安装。".to_owned())?;
    let pivlab = detect_pivlab().ok_or_else(|| "未检测到兼容的 PIVlab，请在设置的工具链页检查安装。".to_owned())?;
    fs::write(directory.join("request.json"), request.to_string())
        .map_err(|error| error.to_string())?;
    if request.get("analysis").is_none() {
        stage_preprocessing_scripts(directory)?;
    }
    let mut command = hidden_command(&matlab);
    command.current_dir(directory)
        .env("JASMINE_PIVLAB_ROOT", pivlab)
        .env("JASMINE_PIV_JOB", directory)
        .args(["-nosplash", "-logfile", "matlab.log"]);
    let output = if request.get("analysis").is_some() {
        #[cfg(windows)]
        command.args(["-wait", "-noFigureWindows"]);
        command.args(["-batch", "cd(getenv('JASMINE_PIV_JOB')); jasmine_preprocess"]).output()
    } else {
        command.args([
            "-r",
            r"try; cd(getenv('JASMINE_PIV_JOB')); jasmine_preprocess; exit(0); catch err; fprintf(2,'%s\n',getReport(err,'extended','hyperlinks','off')); exit(1); end",
        ]);
        matlab_desktop::output(&mut command)
    }.map_err(|error| format!("无法运行 MATLAB：{error}"))?;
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
        return Err(MatlabFailure {
            message: format!("PIVlab 处理失败（{}）\n{}", output.status, tail.join("\n")),
            code: output.status.code(),
        });
    }
    Ok(())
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
        let _guard = PIV_JOB
            .try_lock()
            .map_err(|_| "已有 PIVlab 任务正在运行。")?;
        let (configuration, settings) = batch_configuration(&root)?;
        let geometry = native_geometry(&root, &case)?;
        let roi = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
        let job = Job::new(&cache, &root, &case)?;
        let stage = &job.stage;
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
