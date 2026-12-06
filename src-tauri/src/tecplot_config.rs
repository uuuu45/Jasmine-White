use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

use crate::{
    conditions::{blocking, condition_image_path},
    experiment::{directory_exists, is_link},
    pivlab::{job_id, JobDirectory},
    pivlab_config::{config_dir, roi_dir},
};

const PROFILE: &str = "tecplot.json";
const CASE_CALIBRATION: &str = "piv_calibration.json";
const MAX_JSON_SIZE: u64 = 64 * 1024;
const TEMPLATE_EXTENSIONS: &[&str] = &["lpk", "lay", "tpl", "sty"];
static PROFILE_WRITE: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StreamDirection {
    #[default]
    Both,
    Forward,
    Reverse,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamlineSeeds {
    pub units: String,
    pub grid: String,
    pub points: Vec<[f64; 2]>,
    pub direction: StreamDirection,
}

pub(crate) fn validate_seed_points(points: &[[f64; 2]]) -> Result<(), String> {
    if points.len() > 256 || points.iter().flatten().any(|point| !point.is_finite()) {
        return Err("最多可配置 256 个有限的流线起点坐标。".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PathKind {
    Input,
    Output,
    Template,
    Calibration,
}

#[tauri::command]
pub async fn choose_tecplot_path(window: WebviewWindow, kind: PathKind, current: String) -> Result<Option<String>, String> {
    blocking(move || {
        let title = match kind {
            PathKind::Input => "选择 DAT 输入目录",
            PathKind::Output => "选择 Tecplot 输出目录",
            PathKind::Template => "选择 Tecplot 模板",
            PathKind::Calibration => "选择 PIVlab 校准 JSON",
        };
        let mut picker = window.dialog().file().set_parent(&window).set_title(title);
        let path = clean_path(&current);
        let initial = if path.is_dir() { Some(path) } else { path.parent() };
        if let Some(directory) = initial.filter(|path| path.is_absolute() && path.is_dir()) {
            picker = picker.set_directory(directory);
        }
        let picked = match kind {
            PathKind::Input | PathKind::Output => picker.blocking_pick_folder(),
            PathKind::Template => picker.add_filter("Tecplot 模板", TEMPLATE_EXTENSIONS).blocking_pick_file(),
            PathKind::Calibration => picker.add_filter("校准 JSON", &["json"]).blocking_pick_file(),
        };
        picked.map(|entry| entry.into_path().map(|path| path.display().to_string())
            .map_err(|error| error.to_string())).transpose()
    }).await
}

pub(crate) fn clean_path(value: &str) -> &Path {
    Path::new(value.trim().trim_matches('"').trim())
}

fn file_with_extension(path: &Path, allowed: &[&str]) -> bool {
    path.is_absolute() && fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
        && path.extension().and_then(|ext| ext.to_str())
        .is_some_and(|ext| allowed.iter().any(|option| ext.eq_ignore_ascii_case(option)))
}

fn valid_template(path: &Path) -> bool {
    if !file_with_extension(path, TEMPLATE_EXTENSIONS) {
        return false;
    }
    if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("lpk")) {
        let mut magic = [0; 4];
        return fs::File::open(path).and_then(|mut file| file.read_exact(&mut magic)).is_ok() && &magic == b"#!PK";
    }
    true
}

fn read_json(path: &Path) -> Result<Option<Value>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !meta.is_file() || is_link(&meta) || meta.len() > MAX_JSON_SIZE {
        return Err(format!("无法读取 JSON 文件：{}", path.display()));
    }
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
        .map(Some).map_err(|error| error.to_string())
}

#[derive(Deserialize, Serialize)]
pub struct Calibration {
    mm_per_px: f64,
    calibration_length_mm: Option<f64>,
    reference_length_px: Option<f64>,
    interval_ms: Option<f64>,
    #[serde(default)]
    warnings: Vec<String>,
}

fn read_calibration(path: &Path) -> Result<Calibration, String> {
    if !file_with_extension(path, &["json"]) {
        return Err("请选择有效的 PIVlab 校准 JSON。".into());
    }
    let value = read_json(path)?.ok_or("校准文件已不存在。")?;
    let calibration: Calibration = serde_json::from_value(value)
        .map_err(|_| "校准 JSON 缺少有效的空间分辨率 mm_per_px。")?;
    if !calibration.mm_per_px.is_finite() || calibration.mm_per_px <= 0.0 {
        return Err("校准空间分辨率必须为正数。".into());
    }
    if !calibration.interval_ms.is_some_and(|interval| interval.is_finite() && interval > 0.0) {
        return Err("物理速度出图需要大于零的校准时间间隔 interval_ms。".into());
    }
    Ok(calibration)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationMeasurement {
    sample: String,
    points: Vec<[f64; 2]>,
    length_mm: f64,
    interval_ms: f64,
}

#[derive(Serialize)]
struct CalibrationCircle {
    center_px: [f64; 2],
    radius_px: f64,
}

fn circle_through(a: [f64; 2], b: [f64; 2], c: [f64; 2]) -> Result<CalibrationCircle, String> {
    let [abx, aby] = [b[0] - a[0], b[1] - a[1]];
    let [acx, acy] = [c[0] - a[0], c[1] - a[1]];
    let span = abx.hypot(aby).max(acx.hypot(acy)).max((acx - abx).hypot(acy - aby));
    if span == 0.0 {
        return Err("请在同一圆边上选择三个分开的点。".into());
    }
    // Normalize by the longest chord so the collinearity check is independent of image size.
    let [bx, by, cx, cy] = [abx / span, aby / span, acx / span, acy / span];
    let cross = bx * cy - by * cx;
    if cross.abs() < 0.01 {
        return Err("三个点重合或近共线，请将第三点选在离前两点连线更远的圆边上。".into());
    }
    let b2 = bx * bx + by * by;
    let c2 = cx * cx + cy * cy;
    let x = (cy * b2 - by * c2) * span / (2.0 * cross);
    let y = (bx * c2 - cx * b2) * span / (2.0 * cross);
    Ok(CalibrationCircle { center_px: [a[0] + x, a[1] + y], radius_px: x.hypot(y) })
}

fn measured_calibration(measurement: &CalibrationMeasurement, width: u32, height: u32)
    -> Result<(Calibration, Option<CalibrationCircle>), String>
{
    if measurement.points.iter().any(|[x, y]| {
        !(0.0..f64::from(width)).contains(x) || !(0.0..f64::from(height)).contains(y)
    }) {
        return Err("校准点必须位于原图内。".into());
    }
    let (pixels, circle) = match measurement.points.as_slice() {
        [a, b] => ((a[0] - b[0]).hypot(a[1] - b[1]), None),
        [a, b, c] => {
            let circle = circle_through(*a, *b, *c)?;
            (2.0 * circle.radius_px, Some(circle))
        }
        _ => return Err("校准需要两个参考端点或三个圆边点。".into()),
    };
    let scale = measurement.length_mm / pixels;
    if !scale.is_finite() || scale <= 0.0 || !measurement.interval_ms.is_finite() || measurement.interval_ms <= 0.0 {
        return Err("请核对测点，并填写有效的实际尺寸和时间间隔。".into());
    }
    Ok((Calibration {
        mm_per_px: scale,
        calibration_length_mm: Some(measurement.length_mm),
        reference_length_px: Some(pixels),
        interval_ms: Some(measurement.interval_ms),
        warnings: Vec::new(),
    }, circle))
}

#[cfg(test)]
#[test]
fn calibration_uses_original_pixel_distance() -> Result<(), String> {
    let mut measurement = CalibrationMeasurement {
        sample: "sample.tiff".into(), points: vec![[10.0, 20.0], [13.0, 24.0]], length_mm: 2.5, interval_ms: 2.0,
    };
    let (result, circle) = measured_calibration(&measurement, 100, 100)?;
    assert!(circle.is_none());
    assert_eq!(result.reference_length_px, Some(5.0));
    assert_eq!(result.mm_per_px, 0.5);
    assert_eq!(result.interval_ms, Some(2.0));
    measurement.points[1] = measurement.points[0];
    assert!(measured_calibration(&measurement, 100, 100).is_err());
    measurement.points[1] = [100.0, 100.0];
    assert!(measured_calibration(&measurement, 100, 100).is_err());
    Ok(())
}

#[cfg(test)]
#[test]
fn calibration_uses_the_fitted_diameter_and_rejects_unstable_circles() -> Result<(), String> {
    let mut measurement = CalibrationMeasurement {
        sample: "sample.tiff".into(), points: vec![[850.0, 550.0], [600.0, 800.0], [350.0, 550.0]],
        length_mm: 25.0, interval_ms: 2.0,
    };
    let (result, circle) = measured_calibration(&measurement, 1200, 1000)?;
    let circle = circle.expect("three points yield a circle");
    assert!((circle.center_px[0] - 600.0).abs() < 1e-9);
    assert!((circle.center_px[1] - 550.0).abs() < 1e-9);
    assert!((circle.radius_px - 250.0).abs() < 1e-9);
    assert!((result.reference_length_px.unwrap_or_default() - 500.0).abs() < 1e-9);
    assert!((result.mm_per_px - 0.05).abs() < 1e-9);
    measurement.points = vec![[20.0, 350.0], [500.0, 350.0], [980.0, 351.0]];
    assert!(measured_calibration(&measurement, 1200, 1000).is_err());
    measurement.points = vec![[20.0, 350.0], [500.0, 343.0], [980.0, 350.0]];
    assert!(measured_calibration(&measurement, 1200, 1000).is_err());
    measurement.points[2] = measurement.points[1];
    assert!(measured_calibration(&measurement, 1200, 1000).is_err());
    Ok(())
}

#[tauri::command]
pub async fn save_case_calibration(root: String, name: String, measurement: CalibrationMeasurement) -> Result<PathBuf, String> {
    blocking(move || {
        let case = roi_dir(&root, &name)?;
        let sample = condition_image_path(&root, &name, &measurement.sample)?;
        let (width, height) = image::image_dimensions(&sample)
            .map_err(|error| format!("无法读取标定原图尺寸：{error}"))?;
        let (calibration, circle) = measured_calibration(&measurement, width, height)?;
        let mut data = serde_json::to_value(calibration).map_err(|error| error.to_string())?;
        data["case_name"] = Value::String(name);
        data["source_image"] = Value::String(measurement.sample);
        data["points_px"] = serde_json::json!(measurement.points);
        if let Some(circle) = circle {
            data["spatial_method"] = Value::String("three_point_circle".into());
            data["circle"] = serde_json::to_value(circle).map_err(|error| error.to_string())?;
        }
        let path = case.join(CASE_CALIBRATION);
        let temp = JobDirectory::create(&case, &format!(".calibration-{}", job_id()?))?;
        let pending = temp.0.join(CASE_CALIBRATION);
        fs::write(&pending, serde_json::to_vec_pretty(&data).map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
        fs::rename(&pending, &path).map_err(|error| format!("无法保存 {}：{error}", path.display()))?;
        Ok(path)
    }).await
}

#[tauri::command]
pub async fn load_case_calibration(root: String, name: String) -> Result<Option<PathBuf>, String> {
    blocking(move || {
        let path = roi_dir(&root, &name)?.join(CASE_CALIBRATION);
        if !path.exists() { return Ok(None); }
        read_calibration(&path)?;
        Ok(Some(path))
    }).await
}

#[derive(Serialize)]
pub struct Inspection {
    issues: Vec<String>,
    calibration: Option<Calibration>,
}

#[tauri::command]
pub async fn inspect_tecplot_paths(
    input: String,
    output: String,
    templates: Vec<(String, String)>,
    calibration: Option<String>,
) -> Result<Inspection, String> {
    blocking(move || {
        let mut issues = Vec::new();
        for (value, label) in [(input, "DAT 输入目录"), (output, "输出目录")] {
            let path = clean_path(&value);
            if !path.as_os_str().is_empty() && (!path.is_absolute() || !path.is_dir()) {
                issues.push(format!("请选择有效的{label}。"));
            }
        }
        for (label, path) in templates {
            let path = clean_path(&path);
            if !path.as_os_str().is_empty() && !valid_template(path) {
                issues.push(format!("请选择有效的{label}。"));
            }
        }
        let calibration = calibration.filter(|path| !clean_path(path).as_os_str().is_empty())
            .and_then(|path| match read_calibration(clean_path(&path)) {
            Ok(info) => Some(info),
            Err(error) => { issues.push(error); None }
        });
        Ok(Inspection { issues, calibration })
    }).await
}

fn profile_directory(root: &str, case: Option<&str>) -> Result<PathBuf, String> {
    match case {
        Some(name) => roi_dir(root, name),
        None => config_dir(root),
    }
}

fn read_profile(directory: &Path) -> Result<Option<Value>, String> {
    if !directory_exists(directory)? {
        return Ok(None);
    }
    read_json(&directory.join(PROFILE))
}

pub(crate) fn experiment_profile(root: &Path) -> Result<Option<Value>, String> {
    read_profile(&root.join("00_config"))
}

const PRODUCTS: [&str; 4] = ["speed", "u", "v", "vorticity"];
pub(crate) type Ranges = BTreeMap<String, [f64; 2]>;

fn default_ranges(units: &str) -> Ranges {
    let (speed, vorticity) = if units == "pixel" { (12.0, 0.09) } else { (600.0, 300.0) };
    PRODUCTS.into_iter().zip([[0.0, speed], [-speed, speed], [-speed, speed], [-vorticity, vorticity]])
        .map(|(name, range)| (name.to_owned(), range)).collect()
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct RuntimeSettings {
    version: u32,
    template: String,
    instant_templates: BTreeMap<String, String>,
    pub(crate) calibration: String,
    mode: String,
    products: Vec<String>,
    units: String,
    normal_png: bool,
    high_png: bool,
    width: u32,
    high_width: u32,
    scale_mode: String,
    figure_layout: String,
    range_mode: String,
    instant_range_mode: String,
    #[serde(skip_deserializing)]
    ranges: Ranges,
    #[serde(skip_deserializing)]
    overlay: String,
    pub(crate) limit: usize,
    chunk_size: usize,
    timeout_seconds: u64,
    parallel_workers: usize,
    save_lpk: bool,
    vorticity_smoothing: bool,
    vorticity_smoothing_strength: f64,
    vorticity_wide_difference: bool,
    vorticity_difference_step: usize,
    pub(crate) streamline_seeds: Option<StreamlineSeeds>,
    pub(crate) automatic_seeds: bool,
    #[serde(skip_deserializing)]
    pub(crate) uses_experiment_streamline_seeds: bool,
    native_zones: bool,
    seed_mesh_png: bool,
    #[serde(skip)]
    pub(crate) shared_ranges: Option<Ranges>,
}

impl Default for RuntimeSettings {
    fn default() -> Self {
        Self {
            version: 1,
            template: String::new(),
            instant_templates: BTreeMap::new(),
            calibration: String::new(),
            mode: "instant_four".into(),
            products: vec!["speed".into(), "vorticity".into()],
            units: "pixel".into(),
            normal_png: true,
            high_png: true,
            width: 1920,
            high_width: 3840,
            scale_mode: "per_case".into(),
            figure_layout: "independent".into(),
            range_mode: "auto_robust".into(),
            instant_range_mode: "auto_robust".into(),
            ranges: Ranges::new(),
            overlay: "none".into(),
            limit: 0,
            chunk_size: 25,
            timeout_seconds: 600,
            parallel_workers: 0,
            save_lpk: false,
            vorticity_smoothing: false,
            vorticity_smoothing_strength: 0.2,
            vorticity_wide_difference: false,
            vorticity_difference_step: 2,
            streamline_seeds: None,
            automatic_seeds: false,
            uses_experiment_streamline_seeds: false,
            native_zones: false,
            seed_mesh_png: false,
            shared_ranges: None,
        }
    }
}

fn settings_value(value: Option<&Value>) -> Result<serde_json::Map<String, Value>, String> {
    match value {
        None => Ok(serde_json::Map::new()),
        Some(value) => value.as_object().cloned().ok_or("Tecplot 配置格式无效。".into()),
    }
}

fn configured_ranges(value: Option<&Value>, units: &str) -> Result<Ranges, String> {
    let mut ranges = default_ranges(units);
    if let Some(value) = value {
        let configured = value.as_object().ok_or("Tecplot 色标设置格式无效。")?;
        for product in PRODUCTS {
            if let Some(range) = configured.get(product) {
                // A blank control can be persisted for an inactive product or automatic range.
                // Keep it invalid for active manual controls until the operator provides a value.
                let range = serde_json::from_value(range.clone()).unwrap_or([0.0, 0.0]);
                ranges.insert(product.to_owned(), range);
            }
        }
    }
    Ok(ranges)
}

fn runtime_profile(value: Option<&Value>) -> Result<RuntimeSettings, String> {
    let mut settings = settings_value(value)?;
    // Disabled controls in saved profiles may be blank. Active widths are validated below.
    for (enabled, width) in [("normalPng", "width"), ("highPng", "highWidth")] {
        if settings.get(enabled) == Some(&Value::Bool(false)) {
            settings.remove(width);
        }
    }
    for (enabled, parameter) in [
        ("vorticitySmoothing", "vorticitySmoothingStrength"),
        ("vorticityWideDifference", "vorticityDifferenceStep"),
    ] {
        if settings.get(enabled) != Some(&Value::Bool(true))
            && settings.get(parameter).and_then(Value::as_str) == Some("")
        {
            settings.remove(parameter);
        }
    }
    let settings: RuntimeSettings = serde_json::from_value(Value::Object(settings))
        .map_err(|error| format!("Tecplot 配置无效：{error}"))?;
    if settings.version != 1 {
        return Err("Tecplot 配置版本不受支持。".into());
    }
    Ok(settings)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum SettingsSource {
    BuiltIn,
    Experiment,
    Case,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct EffectiveSettings {
    source: SettingsSource,
    path: Option<PathBuf>,
    pub(crate) settings: RuntimeSettings,
}

pub(crate) fn effective_speed_settings(case: &Path, experiment: Option<&Value>) -> Result<EffectiveSettings, String> {
    effective_settings(case, experiment, true)
}

pub(crate) fn draft_speed_settings(case: &Path, experiment: Option<&Value>, global: bool, settings: &Value) -> Result<EffectiveSettings, String> {
    if global {
        resolve_settings(case, Some(settings), None, true)
    } else {
        resolve_settings(case, experiment, Some(settings), true)
    }
}

fn instant_speed_ranges(profile: &Value, units: &str, inherited_units: &str) -> Option<Value> {
    let active = profile.get("rangeProfiles").and_then(|ranges| ranges.get(format!("instant:{units}")));
    let legacy = (profile.get("mode").and_then(Value::as_str).unwrap_or("instant_four") == "instant_four"
        && profile.get("units").and_then(Value::as_str).unwrap_or(inherited_units) == units)
        .then(|| profile.get("ranges")).flatten();
    active.and_then(|ranges| ranges.get("speed")).or_else(|| legacy.and_then(|ranges| ranges.get("speed")))
        .map(|speed| serde_json::json!({"speed": speed}))
}

fn effective_settings(case: &Path, experiment: Option<&Value>, speed_only: bool) -> Result<EffectiveSettings, String> {
    let case_profile = read_profile(case)?;
    resolve_settings(case, experiment, case_profile.as_ref(), speed_only)
}

fn resolve_settings(case: &Path, experiment: Option<&Value>, case_profile: Option<&Value>, speed_only: bool) -> Result<EffectiveSettings, String> {
    let overrides = settings_value(case_profile)?;
    let has_overrides = overrides.keys().any(|key| !matches!(key.as_str(),
        "version" | "inputDir" | "outputDir" | "overlay" | "rangeProfiles"));
    let mut merged = settings_value(experiment)?;
    merged.extend(overrides);
    let mut uses_experiment_streamline_seeds = false;
    if speed_only {
        merged.insert("mode".into(), Value::String("instant_four".into()));
        merged.insert("products".into(), serde_json::json!(["speed"]));
        for key in ["figureLayout", "rangeMode", "vorticitySmoothing", "vorticitySmoothingStrength",
            "vorticityWideDifference", "vorticityDifferenceStep", "streamlineSeeds"] {
            merged.remove(key);
        }
        let case_seeds = case_profile.and_then(|profile| profile.get("streamlineSeeds"))
            .filter(|seeds| !seeds.is_null());
        let experiment_seeds = experiment.and_then(|profile| profile.get("streamlineSeeds"))
            .filter(|seeds| !seeds.is_null());
        uses_experiment_streamline_seeds = case_seeds.is_none() && experiment_seeds.is_some();
        if let Some(selection) = case_seeds.or(experiment_seeds) {
            merged.insert("streamlineSeeds".into(), selection.clone());
        }
        let speed_template = case_profile.and_then(|profile| profile.pointer("/instantTemplates/speed"))
            .or_else(|| experiment.and_then(|profile| profile.pointer("/instantTemplates/speed")));
        merged.insert("instantTemplates".into(), speed_template.map_or_else(|| serde_json::json!({}),
            |value| serde_json::json!({"speed": value})));
    }
    let merged = Value::Object(merged);
    let mut settings = runtime_profile(Some(&merged))?;
    let local_calibration = case.join(CASE_CALIBRATION);
    let explicit_case_calibration = case_profile.and_then(|profile| profile.get("calibration"))
        .and_then(Value::as_str).is_some_and(|path| !path.trim().is_empty());
    if settings.physical() && !explicit_case_calibration && local_calibration.is_file() {
        settings.calibration = local_calibration.display().to_string();
    }
    settings.uses_experiment_streamline_seeds = uses_experiment_streamline_seeds;
    let same_experiment_units = experiment.is_some_and(|profile| {
        profile.get("mode").and_then(Value::as_str).unwrap_or("instant_four") == settings.mode
            && profile.get("units").and_then(Value::as_str).unwrap_or("pixel") == settings.units
    });
    let kind = if settings.mode == "mean_four" { "mean" } else { "instant" };
    let range_key = format!("{kind}:{}", settings.units);
    let inherited_units = experiment.and_then(|profile| profile.get("units")).and_then(Value::as_str).unwrap_or("pixel");
    let experiment_speed = speed_only.then(|| experiment.and_then(|profile| instant_speed_ranges(profile, &settings.units, "pixel"))).flatten();
    let case_speed = speed_only.then(|| case_profile.and_then(|profile| instant_speed_ranges(profile, &settings.units, inherited_units))).flatten();
    let experiment_ranges = if speed_only { experiment_speed.as_ref() } else { experiment.and_then(|profile| {
        if same_experiment_units {
            profile.get("ranges")
        } else {
            profile.get("rangeProfiles").and_then(|profiles| profiles.get(&range_key))
        }
    }) };
    let case_ranges = if speed_only { case_speed.as_ref() } else { case_profile.and_then(|profile| profile.get("ranges")) };
    settings.ranges = configured_ranges(case_ranges.or(experiment_ranges), &settings.units)?;
    if settings.mode == "instant_four" {
        if settings.scale_mode == "shared" {
            settings.shared_ranges = Some(configured_ranges(experiment_ranges, &settings.units)?);
        } else {
            let legacy_case = case_ranges.is_some()
                && case_profile.is_some_and(|profile| profile.get("instantRangeMode").is_none());
            let builtin = default_ranges(&settings.units);
            if (legacy_case || merged.get("instantRangeMode").is_none())
                && settings.products.iter().any(|key| settings.ranges.get(key) != builtin.get(key))
            {
                settings.instant_range_mode = "manual".into();
            }
        }
    }
    settings.validate()?;
    let (source, path) = if has_overrides || (case_speed.is_some() && settings.scale_mode != "shared") {
        (SettingsSource::Case, Some(case.join(PROFILE)))
    } else if experiment.is_some() {
        (SettingsSource::Experiment, case.parent().map(|root| root.join("00_config").join(PROFILE)))
    } else {
        (SettingsSource::BuiltIn, None)
    };
    Ok(EffectiveSettings { source, path, settings })
}

impl RuntimeSettings {
    pub(crate) fn physical(&self) -> bool {
        self.units == "physical"
    }

    pub(crate) fn require_calibration(&self) -> Result<(), String> {
        if self.calibration.is_empty() {
            return Err("像素 DAT 需选择 PIVlab 校准 JSON，才能按物理单位出图。".into());
        }
        Ok(())
    }

    fn validate(&mut self) -> Result<(), String> {
        if self.vorticity_smoothing && !(0.01..=1.0).contains(&self.vorticity_smoothing_strength) {
            return Err("二维速度平滑强度必须在 0.01–1 之间。".into());
        }
        if self.vorticity_wide_difference && !(1..=8).contains(&self.vorticity_difference_step) {
            return Err("涡量差分半径必须是 1–8 个网格的整数。".into());
        }
        let instant = self.mode == "instant_four";
        if !matches!(self.mode.as_str(), "instant_four" | "mean_four")
            || !matches!(self.units.as_str(), "pixel" | "physical")
            || !matches!(self.figure_layout.as_str(), "independent" | "combined" | "both")
            || !matches!(self.scale_mode.as_str(), "shared" | "per_case")
            || !matches!(self.range_mode.as_str(), "manual" | "auto_robust" | "auto_full")
            || !matches!(self.instant_range_mode.as_str(), "manual" | "auto_robust" | "auto_full")
        {
            return Err("Tecplot 出图模式、单位、排版或色标设置无效。".into());
        }
        if !instant && !self.physical() {
            return Err("时均出图需要选择物理单位。".into());
        }
        if instant && (self.products.is_empty() || self.products.iter().enumerate().any(|(index, product)|
            !PRODUCTS.contains(&product.as_str()) || self.products[..index].contains(product)))
        {
            return Err("请选择有效且不重复的瞬态出图变量。".into());
        }
        if !(self.normal_png || self.high_png || self.save_lpk || self.native_zones)
            || (self.normal_png && !(1..=8000).contains(&self.width))
            || (self.high_png && !(1..=8000).contains(&self.high_width))
            || self.chunk_size == 0 || self.timeout_seconds == 0 || self.parallel_workers > 32
        {
            return Err("请检查 Tecplot 输出格式、图像宽度、分块、超时和并发参数。".into());
        }
        if !instant && self.figure_layout != "independent" {
            if (self.normal_png && self.width < 640) || (self.high_png && self.high_width < 640) {
                return Err("时均组合图宽度至少为 640 px。".into());
            }
            if self.figure_layout == "combined" && !self.normal_png && !self.high_png {
                return Err("时均组合图需要启用至少一种 PNG 输出。".into());
            }
        }
        let selected = if instant { self.products.iter().map(String::as_str).collect() } else { PRODUCTS.to_vec() };
        let manual = if instant { self.scale_mode == "shared" || self.instant_range_mode == "manual" }
            else { self.range_mode == "manual" };
        if manual {
            let ranges = self.shared_ranges.as_ref().unwrap_or(&self.ranges);
            if selected.iter().any(|key| ranges.get(*key).is_none_or(|[low, high]|
                !(low.is_finite() && high.is_finite() && low < high && (*key != "speed" || *low >= 0.0))))
            {
                return Err("所选变量的 Tecplot 色标下限必须小于上限。".into());
            }
        }
        self.template = clean_path(&self.template).display().to_string();
        self.calibration = clean_path(&self.calibration).display().to_string();
        for product in &selected {
            let override_path = instant.then(|| self.instant_templates.get_mut(*product)).flatten();
            if let Some(path) = override_path {
                *path = clean_path(path).display().to_string();
            }
            let path = self.instant_templates.get(*product).filter(|path| instant && !path.is_empty())
                .unwrap_or(&self.template);
            if !path.is_empty() && !valid_template(Path::new(path)) {
                return Err(format!("Tecplot 模板不可读取：{path}"));
            }
        }
        if self.physical() && !self.calibration.is_empty() {
            read_calibration(Path::new(&self.calibration))?;
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct Profile {
    path: PathBuf,
    settings: Value,
}

#[tauri::command]
pub async fn load_tecplot_configuration(root: String, case: Option<String>) -> Result<Option<Profile>, String> {
    blocking(move || {
        let directory = profile_directory(&root, case.as_deref())?;
        Ok(read_profile(&directory)?.map(|settings| Profile { path: directory.join(PROFILE), settings }))
    }).await
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum SeedUpdate {
    Set { selection: StreamlineSeeds },
    Clear,
}

pub(crate) fn save_configuration_profile(directory: &Path, settings: Value, seeds: Option<SeedUpdate>) -> Result<Profile, String> {
    let _lock = PROFILE_WRITE.lock().map_err(|_| "无法锁定 Tecplot 配置。")?;
    let mut settings = settings_value(Some(&settings))?;
    let selection = match seeds {
        Some(SeedUpdate::Set { selection }) => Some(serde_json::to_value(selection).map_err(|error| error.to_string())?),
        Some(SeedUpdate::Clear) => None,
        None => read_profile(directory)?.and_then(|profile| profile.get("streamlineSeeds").cloned()),
    };
    settings.remove("streamlineSeeds");
    if let Some(selection) = selection {
        settings.insert("streamlineSeeds".into(), selection);
    }
    write_profile(directory, Value::Object(settings))
}

fn write_profile(directory: &Path, settings: Value) -> Result<Profile, String> {
    let data = serde_json::to_vec_pretty(&settings).map_err(|error| error.to_string())?;
    if data.len() as u64 > MAX_JSON_SIZE {
        return Err("Tecplot 配置大小无效。".into());
    }
    if !directory_exists(directory)? {
        match fs::create_dir(directory) {
            Ok(()) => (),
            Err(error) if error.kind() == ErrorKind::AlreadyExists && directory_exists(directory)? => (),
            Err(error) => return Err(error.to_string()),
        }
    }
    let temp = JobDirectory::create(directory, &format!(".tecplot-{}", job_id()?))?;
    let pending = temp.0.join(PROFILE);
    let path = directory.join(PROFILE);
    fs::write(&pending, data).map_err(|error| error.to_string())?;
    fs::rename(&pending, &path).map_err(|error| format!("无法保存 {}：{error}", path.display()))?;
    Ok(Profile { path, settings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn global_draft_uses_case_data_without_using_case_overrides() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!(".tecplot-draft-{}", job_id()?))?;
        fs::write(fixture.0.join(PROFILE), br#"{"version":1,"units":"physical","limit":12}"#)?;
        let global = json!({"units":"pixel","limit":8,"instantRangeMode":"manual","rangeProfiles":{"instant:pixel":{"speed":[0,2.5]}}});
        let preview = draft_speed_settings(&fixture.0, None, true, &global)?.settings;
        assert!(!preview.physical());
        assert_eq!(preview.limit, 8);
        assert_eq!(preview.ranges["speed"], [0.0, 2.5]);
        assert!(effective_speed_settings(&fixture.0, Some(&global))?.settings.physical());

        let local = draft_speed_settings(&fixture.0, Some(&global), false, &json!({"limit":4}))?.settings;
        assert!(!local.physical());
        assert_eq!(local.limit, 4);
        assert_eq!(local.ranges["speed"], [0.0, 2.5]);
        Ok(())
    }

    #[test]
    fn inherits_experiment_streamlines_until_a_case_saves_own_points() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!(".tecplot-seeds-{}", job_id()?))?;
        let first = fixture.0.join("first");
        let second = fixture.0.join("second");
        fs::create_dir(&first)?;
        fs::create_dir(&second)?;
        let global = StreamlineSeeds { units: "pixel".into(), grid: "first-grid".into(),
            points: vec![[10.0, 20.0]], direction: StreamDirection::Both };
        save_configuration_profile(&fixture.0.join("00_config"), json!({"version":1}), Some(SeedUpdate::Set { selection: global.clone() }))?;
        let experiment = experiment_profile(&fixture.0)?;

        assert_eq!(effective_speed_settings(&first, experiment.as_ref())?.settings.streamline_seeds, Some(global.clone()));
        fs::write(second.join(PROFILE), br#"{"version":1,"limit":12,"streamlineSeeds":null}"#)?;
        let inherited = effective_speed_settings(&second, experiment.as_ref())?.settings;
        assert_eq!(inherited.streamline_seeds, Some(global.clone()));
        assert!(inherited.uses_experiment_streamline_seeds);
        assert_eq!(inherited.limit, 12);

        let local = StreamlineSeeds { grid: "second-grid".into(), points: vec![[30.0, 40.0]],
            direction: StreamDirection::Reverse, ..global.clone() };
        save_configuration_profile(&second, json!({"version":1,"limit":12}), Some(SeedUpdate::Set { selection: local.clone() }))?;
        let overridden = effective_speed_settings(&second, experiment.as_ref())?.settings;
        assert_eq!(overridden.streamline_seeds, Some(local));
        assert!(!overridden.uses_experiment_streamline_seeds);
        save_configuration_profile(&second, json!({"version":1,"limit":20}), None)?;
        assert_eq!(read_profile(&second)?.unwrap()["streamlineSeeds"]["points"], json!([[30.0, 40.0]]));
        save_configuration_profile(&second, json!({"version":1,"limit":20}), Some(SeedUpdate::Clear))?;
        assert_eq!(effective_speed_settings(&second, experiment.as_ref())?.settings.streamline_seeds, Some(global));
        save_configuration_profile(&fixture.0.join("00_config"), json!({"version":1}), Some(SeedUpdate::Clear))?;
        assert!(effective_speed_settings(&second, experiment_profile(&fixture.0)?.as_ref())?.settings.streamline_seeds.is_none());
        Ok(())
    }

    #[test]
    fn speed_workflow_uses_instant_range_without_rewriting_the_profile() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!(".tecplot-speed-{}", job_id()?))?;
        let case = fixture.0.join("case");
        fs::create_dir(&case)?;
        let old = json!({"mode":"mean_four", "products":["u"], "units":"physical",
            "ranges":{"speed":[0,900]}, "rangeProfiles":{"instant:physical":{"speed":[0,300]}},
            "instantRangeMode":"manual", "vorticitySmoothing":true, "vorticitySmoothingStrength": ""});
        fs::write(case.join(PROFILE), serde_json::to_vec(&old)?)?;
        let active = effective_speed_settings(&case, None)?.settings;
        assert_eq!(active.mode, "instant_four");
        assert_eq!(active.products, ["speed"]);
        assert_eq!(active.ranges["speed"], [0.0, 300.0]);
        assert_eq!(read_profile(&case)?, Some(old));
        Ok(())
    }

    #[test]
    fn resolves_sparse_case_settings_and_reports_their_source() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!(".tecplot-scope-{}", job_id()?))?;
        let case = fixture.0.join("d090_gain_v010_r01");
        fs::create_dir(&case)?;
        let experiment = json!({
            "version": 1, "width": 1600, "limit": 50, "highPng": false,
            "vorticitySmoothing": true, "vorticitySmoothingStrength": 0.35,
            "vorticityWideDifference": true, "vorticityDifferenceStep": 3
        });

        fs::write(case.join(PROFILE), br#"{"version":1,"limit":12,"vorticitySmoothing":false,"vorticityDifferenceStep":2}"#)?;
        let current = serde_json::to_value(effective_settings(&case, Some(&experiment), false)?)?;
        assert_eq!(current["source"], "case");
        assert_eq!(current["settings"]["width"], 1600);
        assert_eq!(current["settings"]["limit"], 12);
        assert_eq!(current["settings"]["vorticitySmoothing"], false);
        assert_eq!(current["settings"]["vorticitySmoothingStrength"], 0.35);
        assert_eq!(current["settings"]["vorticityWideDifference"], true);
        assert_eq!(current["settings"]["vorticityDifferenceStep"], 2);
        fs::write(case.join(PROFILE), br#"{"vorticityDifferenceStep":0}"#)?;
        assert!(effective_settings(&case, Some(&experiment), false).is_err());

        fs::write(case.join(PROFILE), br#"{"version":1}"#)?;
        let inherited = serde_json::to_value(effective_settings(&case, Some(&experiment), false)?)?;
        assert_eq!(inherited["source"], "experiment");
        assert_eq!(inherited["settings"]["limit"], 50);
        assert_eq!(inherited["settings"]["vorticitySmoothing"], true);
        assert_eq!(inherited["settings"]["vorticityDifferenceStep"], 3);
        assert_eq!(serde_json::to_value(effective_settings(&case, None, false)?)?["source"], "builtIn");
        Ok(())
    }

    #[test]
    fn uses_sampling_for_default_instant_ranges_and_preserves_legacy_custom_ranges() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!(".tecplot-ranges-{}", job_id()?))?;
        let case = fixture.0.join("case");
        fs::create_dir(&case)?;
        let global = json!({ "products": ["vorticity"], "ranges": { "vorticity": [-0.09, 0.09] } });
        assert_eq!(effective_settings(&case, Some(&global), false)?.settings.instant_range_mode, "auto_robust");

        fs::write(case.join(PROFILE), br#"{"version":1,"ranges":{"vorticity":[-0.2,0.2]}}"#)?;
        let legacy = effective_settings(&case, Some(&global), false)?;
        assert_eq!(legacy.settings.instant_range_mode, "manual");
        assert_eq!(legacy.settings.ranges["vorticity"], [-0.2, 0.2]);

        fs::write(case.join(PROFILE), br#"{"version":1,"instantRangeMode":"auto_full","ranges":{"vorticity":[0,0]}}"#)?;
        assert_eq!(effective_settings(&case, Some(&global), false)?.settings.instant_range_mode, "auto_full");
        Ok(())
    }
}
