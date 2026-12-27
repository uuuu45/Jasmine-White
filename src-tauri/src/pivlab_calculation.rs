use std::{fs, path::{Path, PathBuf}};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tauri::Manager;

use serde::{Deserialize, Serialize};

use crate::{
    conditions::{blocking, image_names, raw_directory},
    mask_editor::native_geometry,
    piv_batch::prepare_with_python,
    pivlab::{copy_geometry, job_id, run_matlab, JobDirectory, Settings, PIV_JOB},
    pivlab_config::{batch_roi, write_preprocessing, config_dir, decode_mat, read_mat_file, roi_dir, scalar, write_mat_file},
};

const CALCULATION: &str = "pivlab_calculation.mat";

fn default_velocity_auto_scale() -> f64 { 1.0 }

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Calculation {
    windows: Vec<u32>,
    first_step: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    first_overlap_percent: Option<f64>,
    velocity_auto: bool,
    #[serde(default = "default_velocity_auto_scale")]
    velocity_auto_scale: f64,
    interpolate: bool,
    local_median: bool,
    median_threshold: f64,
    correlation: bool,
    correlation_threshold: f64,
}

impl Default for Calculation {
    fn default() -> Self {
        Self { windows: vec![64, 32, 16], first_step: 32, first_overlap_percent: Some(50.0),
            velocity_auto: true, velocity_auto_scale: 1.2, interpolate: true, local_median: false, median_threshold: 3.0,
            correlation: true, correlation_threshold: 0.5 }
    }
}

#[derive(Serialize)]
pub(crate) struct EffectiveCalculation {
    source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<PathBuf>,
    pub(crate) settings: Calculation,
}

pub(crate) fn effective_calculation(root: &str, case: &str) -> Result<EffectiveCalculation, String> {
    for (directory, source) in [(roi_dir(root, case)?, "case"), (config_dir(root)?, "experiment")] {
        let path = directory.join(CALCULATION);
        if let Some(bytes) = read_mat_file(&path)? {
            return Ok(EffectiveCalculation { source, path: Some(path), settings: Calculation::decode(&bytes)? });
        }
    }
    Ok(EffectiveCalculation { source: "default", path: None, settings: Calculation::default() })
}

impl Calculation {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if !(1..=4).contains(&self.windows.len())
            || self.windows.iter().any(|value| !(8..=512).contains(value) || !value.is_power_of_two())
            || self.windows.windows(2).any(|pair| pair[0] < pair[1])
        {
            return Err("FFT 窗口需为 1–4 个从大到小排列的 2 的幂（8–512 px）。".into());
        }
        if self.first_step < 2 || self.first_step > self.windows[0] || self.first_step % 2 != 0 {
            return Err("首轮步长需为 2 到首轮窗口之间的偶数。".into());
        }
        if let Some(overlap) = self.first_overlap_percent {
            if !(0.0..=100.0).contains(&overlap) {
                return Err("首轮重叠率需在 0–100% 范围内。".into());
            }
            let step = (f64::from(self.windows[0]) * (100.0 - overlap) / 200.0).round() as u32 * 2;
            if self.first_step != step.max(2) {
                return Err("首轮重叠率与换算后的像素步长不一致。".into());
            }
        }
        if !self.velocity_auto_scale.is_finite() || !(1.0..=2.0).contains(&self.velocity_auto_scale) {
            return Err("速度 Auto 外扩倍率需在 1.0–2.0 范围内。".into());
        }
        if !(0.5..=10.0).contains(&self.median_threshold)
            || !(0.0..=1.0).contains(&self.correlation_threshold)
        {
            return Err("局部中值阈值需在 0.5–10，相关阈值需在 0–1。".into());
        }
        Ok(())
    }

    fn decode(bytes: &[u8]) -> Result<Self, String> {
        let mat = decode_mat(bytes)?;
        let number = |name: &str| match mat.get(name).map(Vec::as_slice) {
            Some([value]) => Ok(*value),
            _ => Err(format!("MAT 配置中的 {name} 无效。")),
        };
        let windows = mat.get("interrogation_windows").ok_or("MAT 配置缺少 FFT 窗口。")?
            .iter().map(|value| {
                if value.fract() != 0.0 || !(8.0..=512.0).contains(value) {
                    return Err("MAT 配置中的 FFT 窗口无效。");
                }
                Ok(*value as u32)
            }).collect::<Result<_, _>>()?;
        let settings = Self {
            windows,
            first_step: scalar(&mat, "first_step", 2, 512)?,
            first_overlap_percent: mat.contains_key("first_overlap_percent")
                .then(|| number("first_overlap_percent")).transpose()?,
            velocity_auto: scalar(&mat, "velocity_auto", 0, 1)? == 1,
            velocity_auto_scale: if mat.contains_key("velocity_auto_scale") {
                number("velocity_auto_scale")?
            } else {
                1.0
            },
            interpolate: scalar(&mat, "interpolate", 0, 1)? == 1,
            local_median: scalar(&mat, "local_median", 0, 1)? == 1,
            median_threshold: number("median_threshold")?,
            correlation: scalar(&mat, "correlation", 0, 1)? == 1,
            correlation_threshold: number("correlation_threshold")?,
        };
        settings.validate()?;
        Ok(settings)
    }
}

#[derive(Serialize)]
pub struct Configuration {
    path: String,
    settings: Calculation,
}

fn settings_directory(root: &str, case: Option<&str>) -> Result<PathBuf, String> {
    match case {
        Some(case) => roi_dir(root, case),
        None => config_dir(root),
    }
}

#[tauri::command]
pub async fn load_piv_calculation(root: String, case: Option<String>) -> Result<Option<Configuration>, String> {
    blocking(move || {
        let path = settings_directory(&root, case.as_deref())?.join(CALCULATION);
        read_mat_file(&path)?.map(|bytes| {
            Ok(Configuration { path: path.display().to_string(), settings: Calculation::decode(&bytes)? })
        }).transpose()
    }).await
}

#[tauri::command]
pub async fn save_piv_calculation(root: String, case: Option<String>, settings: Calculation) -> Result<Configuration, String> {
    blocking(move || {
        settings.validate()?;
        let windows: Vec<_> = settings.windows.iter().copied().map(f64::from).collect();
        let flag = |value| f64::from(u8::from(value));
        let overlap = settings.first_overlap_percent.unwrap_or_else(|| {
            f64::from(settings.windows[0] - settings.first_step) / f64::from(settings.windows[0]) * 100.0
        });
        let path = write_mat_file(&settings_directory(&root, case.as_deref())?, CALCULATION, &[
            ("interrogation_windows", &windows),
            ("first_step", &[settings.first_step.into()]),
            ("first_overlap_percent", &[overlap]),
            ("velocity_auto", &[flag(settings.velocity_auto)]),
            ("velocity_auto_scale", &[settings.velocity_auto_scale]),
            ("interpolate", &[flag(settings.interpolate)]),
            ("local_median", &[flag(settings.local_median)]),
            ("median_threshold", &[settings.median_threshold]),
            ("correlation", &[flag(settings.correlation)]),
            ("correlation_threshold", &[settings.correlation_threshold]),
        ])?;
        Ok(Configuration { path, settings })
    }).await
}


pub(crate) struct TrialImages {
    pub files: Vec<PathBuf>,
    pub start: usize,
    pub names: [String; 2],
}

impl TrialImages {
    pub(crate) fn load(root: &str, case: &str, pair: usize, preprocessing: &Settings) -> Result<Self, String> {
        let raw = raw_directory(root, case)?;
        let names = image_names(root, case)?;
        let stride = if preprocessing.pairing == "pairwise" { 2 } else { 1 };
        let start = pair.checked_mul(stride).filter(|start| *start < names.len().saturating_sub(1))
            .ok_or("图像对已不存在，请刷新工况。")?;
        Ok(Self {
            files: names.iter().map(|name| raw.join(name)).collect(),
            names: [names[start].clone(), names[start + 1].clone()],
            start,
        })
    }
}

#[derive(Serialize)]
pub struct Trial {
    names: [String; 2],
    #[serde(rename = "overlayUrl")]
    overlay_url: String,
    #[serde(flatten)]
    result: Value,
}

impl Trial {
    pub(crate) fn read(directory: &Path, names: [String; 2]) -> Result<Self, String> {
        let file = fs::File::open(directory.join("trial.json")).map_err(|error| error.to_string())?;
        let result = serde_json::from_reader(file).map_err(|error| format!("无法读取试算矢量：{error}"))?;
        let png = fs::read(directory.join("overlay.png")).map_err(|error| error.to_string())?;
        Ok(Self { names, overlay_url: format!("data:image/png;base64,{}", STANDARD.encode(png)), result })
    }
}

#[tauri::command]
pub async fn trial_pivlab(
    app: tauri::AppHandle, root: String, case: String, pair: usize,
    preprocessing: Settings, settings: Calculation, python_preprocessing: Option<bool>,
) -> Result<Trial, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || {
        let _guard = PIV_JOB.try_lock().map_err(|_| "已有 PIVlab 任务正在运行。")?;
        preprocessing.validate()?;
        settings.validate()?;
        let images = TrialImages::load(&root, &case, pair, &preprocessing)?;
        let geometry = native_geometry(&root, &case)?;
        let roi = if geometry.is_none() { batch_roi(&root, &case)? } else { None };
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let job = JobDirectory::create(&cache, &format!("piv-trial-{}", job_id()?))?;
        copy_geometry(&job.0, roi.as_deref(), geometry.as_deref())?;
        write_preprocessing(&job.0, &preprocessing)?;
        write_vector_scripts(&job.0)?;
        let mut request = json!({
            "files": images.files, "destination": job.0, "hasRoi": roi.is_some(),
            "nativeGeometry": geometry.is_some(), "trial": settings, "firstFrame": images.start + 1,
        });
        let prepared = if python_preprocessing == Some(true) {
            let prepared = JobDirectory::create(&job.0, "prepared")?;
            prepare_with_python(&prepared.0, &images.files, images.start, 2, &preprocessing, &root, &case,
                geometry.as_deref(), |_| {})?;
            Some(prepared)
        } else { None };
        if let Some(prepared) = &prepared {
            request["prepared"] = json!(prepared.0);
        }
        run_matlab(&job.0, &request)?;
        Trial::read(&job.0, images.names)
    }).await
}

pub(crate) fn write_vector_scripts(directory: &Path) -> Result<(), String> {
    for (name, script) in [
        ("jasmine_trial_vectors.m", include_str!("jasmine_trial_vectors.m")),
        ("jasmine_vector_field.m", include_str!("jasmine_vector_field.m")),
        ("jasmine_vector_stages.m", include_str!("jasmine_vector_stages.m")),
    ] {
        fs::write(directory.join(name), script).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn velocity_auto_scale_defaults_legacy_mat_to_one_and_validates_bounds() -> Result<(), String> {
        let dir = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-calc-{}", job_id()?))?;
        let legacy = write_mat_file(&dir.0, "legacy.mat", &[
            ("interrogation_windows", &[128.0, 64.0, 32.0]),
            ("first_step", &[64.0]),
            ("velocity_auto", &[1.0]),
            ("interpolate", &[1.0]),
            ("local_median", &[0.0]),
            ("median_threshold", &[3.0]),
            ("correlation", &[1.0]),
            ("correlation_threshold", &[0.5]),
        ])?;
        let decoded = Calculation::decode(&fs::read(legacy).map_err(|e| e.to_string())?)?;
        assert!((decoded.velocity_auto_scale - 1.0).abs() < 1e-12);

        let modern = write_mat_file(&dir.0, "modern.mat", &[
            ("interrogation_windows", &[128.0, 64.0, 32.0]),
            ("first_step", &[64.0]),
            ("velocity_auto", &[1.0]),
            ("velocity_auto_scale", &[1.35]),
            ("interpolate", &[1.0]),
            ("local_median", &[1.0]),
            ("median_threshold", &[3.0]),
            ("correlation", &[1.0]),
            ("correlation_threshold", &[0.5]),
        ])?;
        let decoded = Calculation::decode(&fs::read(modern).map_err(|e| e.to_string())?)?;
        assert!((decoded.velocity_auto_scale - 1.35).abs() < 1e-12);

        for invalid in [0.95, 2.05, f64::NAN, f64::INFINITY] {
            let mut bad = Calculation::default();
            bad.velocity_auto_scale = invalid;
            assert!(bad.validate().is_err(), "accepted invalid scale {invalid}");
        }
        Ok(())
    }
}
