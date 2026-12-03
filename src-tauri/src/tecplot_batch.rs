use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, TryLockError},
    time::{Duration, SystemTime},
};
use tauri::{ipc::Channel, AppHandle, Manager};

use crate::{
    conditions::{blocking, case_directories, experiment_root, extension},
    experiment::{directory_exists, is_link, stage_name, RESULTS_STAGE},
    piv_batch::{configuration, dat_stage, Progress},
    piv_dat::{frame_number, nested_id, published_marker},
    piv_tecplot_preview,
    pivlab::{job_id, JobDirectory, Settings, PIV_JOB},
    pivlab_calculation::effective_calculation,
    tecplot_config::{clean_path, draft_speed_settings, effective_speed_settings, experiment_profile, save_configuration_profile,
        validate_seed_points, EffectiveSettings, Profile, Ranges, RuntimeSettings, SeedUpdate, StreamDirection},
    toolchain::{detect_tecplot, hidden_command},
};

const WORKER: &str = "tecplot_worker.py";
const VORTICITY_STYLE: &str = "tecplot_vorticity_pixel.sty";
const PENDING_RENDER: &str = ".tecplot-pending";
const REQUIRED_VARIABLES: [&str; 5] = ["x", "y", "u", "v", "isNaN"];
pub(crate) static TECPLOT_JOB: Mutex<()> = Mutex::new(());
static TECPLOT_PREVIEW: Mutex<Option<PreviewSession>> = Mutex::new(None);
static TECPLOT_FIELD_PREVIEW: Mutex<Option<FieldPreviewSession>> = Mutex::new(None);

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum DatUnits {
    Pixel,
    Si,
    Millimetres,
}

#[derive(Debug, PartialEq, Eq)]
struct DatHeader {
    units: DatUnits,
    variables: Vec<String>,
    cols: usize,
    rows: usize,
}

struct DatBatch {
    path: PathBuf,
    files: Vec<PathBuf>,
    header: DatHeader,
}

fn parameter_factor(header: &str, label: &str) -> Option<f64> {
    let (_, field) = header.split_once(label)?;
    field.split(|ch: char| ch.is_whitespace() || ch == ',').find(|text| !text.is_empty())?
        .parse::<f64>().ok().filter(|factor| factor.is_finite() && *factor > 0.0)
}

fn dat_units(header: &str) -> Result<DatUnits, String> {
    if header.lines().any(|line| line.trim() == "# BATCH_UNITS: mm mm/s") {
        return Ok(DatUnits::Millimetres);
    }
    let text = header.lines().filter(|line| !line.trim_start().starts_with("# Original "))
        .collect::<Vec<_>>().join("\n").to_ascii_lowercase();
    let xy = parameter_factor(&text, "conversion factor xy (px -> m):");
    let uv = parameter_factor(&text, "conversion factor uv (px/frame -> m/s):");
    let compact: String = text.chars().filter(|ch| !ch.is_whitespace()).collect();
    match (xy, uv) {
        (Some(1.0), Some(1.0)) if ["x[px]", "y[px]", "u[px/frame]", "v[px/frame]"]
            .iter().all(|tag| compact.contains(tag)) => Ok(DatUnits::Pixel),
        (Some(xy), Some(uv)) if (xy != 1.0 || uv != 1.0) && ["x[m]", "y[m]", "u[m/s]", "v[m/s]"]
            .iter().all(|tag| compact.contains(tag)) => Ok(DatUnits::Si),
        _ => Err("缺少明确的 PIVlab DAT 单位或校准因子。".into()),
    }
}

fn dat_header(path: &Path) -> Result<DatHeader, String> {
    let file = File::open(path).map_err(|error| error.to_string())?;
    let mut lines = BufReader::new(file.take(64 * 1024)).lines();
    let mut preamble = String::new();
    let mut variables = None;
    for line in lines.by_ref().take(100) {
        let line = line.map_err(|error| error.to_string())?;
        let trimmed = line.trim_start_matches('\u{feff}').trim();
        let word = trimmed.split(|ch: char| ch.is_whitespace() || ch == '=').next().unwrap_or("");
        if word.eq_ignore_ascii_case("VARIABLES") {
            let names = trimmed.split('"').skip(1).step_by(2).map(str::to_owned).collect::<Vec<_>>();
            if !REQUIRED_VARIABLES.iter().all(|name| names.iter().any(|candidate| candidate == name))
                || names.iter().enumerate().any(|(index, name)| names[..index].contains(name)) || variables.is_some()
            {
                return Err("变量表缺少 PIVlab 矢量字段或含有重复变量。".into());
            }
            variables = Some(names);
        }
        if word.eq_ignore_ascii_case("ZONE") {
            let variables = variables.ok_or("DAT 中缺少 VARIABLES 变量声明。")?;
            let fields = trimmed.split('"').step_by(2).collect::<Vec<_>>().join(" ")
                .to_ascii_uppercase().replace(['=', ','], " ");
            let fields = fields.split_ascii_whitespace().collect::<Vec<_>>();
            let value = |name| fields.windows(2).find(|field| field[0] == name).map(|field| field[1]);
            let dimension = |name| value(name).and_then(|value| value.parse::<usize>().ok()).filter(|&n| n >= 2);
            let (cols, rows) = dimension("I").zip(dimension("J")).ok_or("缺少 DAT 二维网格尺寸 I 和 J。")?;
            if value("F").or_else(|| value("DATAPACKING")) != Some("POINT")
                || value("K").is_some_and(|value| value.parse::<usize>().ok() != Some(1))
            {
                return Err("DAT 需使用二维 POINT 网格。".into());
            }
            let first = lines.map_while(Result::ok).find(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
                .ok_or("DAT 网格没有数据行。")?;
            let fields = first.split('#').next().unwrap_or("").split_ascii_whitespace().collect::<Vec<_>>();
            if fields.len() != variables.len() || fields.iter().any(|value| value.parse::<f64>().map_or(true, f64::is_infinite)) {
                return Err("DAT 首行的数据列数或数值无效。".into());
            }
            return Ok(DatHeader { units: dat_units(&preamble)?, variables, cols, rows });
        }
        preamble.push_str(trimmed);
        preamble.push('\n');
    }
    Err("DAT 中缺少 ZONE 网格声明。".into())
}

fn validate_header(path: &Path) -> Result<DatHeader, String> {
    dat_header(path).map_err(|error| format!("DAT {}：{error}", path.display()))
}

fn marker(folder: &Path) -> Result<Option<SystemTime>, String> {
    Ok(published_marker(folder)?.map(|(_, time)| time))
}

fn dat_files(folder: &Path, managed: bool) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    for entry in fs::read_dir(folder).map_err(|error| format!("无法读取 DAT 目录 {}：{error}", folder.display()))? {
        let path = entry.map_err(|error| error.to_string())?.path();
        if extension(&path) != "dat" || path.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.'))
            || (managed && frame_number(&path).is_none())
        {
            continue;
        }
        let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        if !metadata.is_file() || is_link(&metadata) || metadata.len() == 0 {
            return Err(format!("DAT 文件为空、为链接或不可读取：{}", path.display()));
        }
        files.push(path);
    }
    files.sort_unstable_by(|left, right| frame_number(left).cmp(&frame_number(right)).then_with(|| left.cmp(right)));
    Ok(files)
}

fn same_path(a: &Path, b: &Path) -> bool {
    a == b || (cfg!(windows) && a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy()))
}

fn choose_dat(stage: &Path, requested: Option<&str>) -> Result<DatBatch, String> {
    if !directory_exists(stage)? {
        return Err(format!("此工况尚未导出 DAT：{}", stage.display()));
    }
    let stage = dunce::canonicalize(stage).map_err(|error| error.to_string())?;
    if let Some(requested) = requested {
        let path = clean_path(requested);
        if same_path(path, &stage) {
            return read_batch(&stage, marker(&stage)?.is_some());
        }
        if !path.parent().is_some_and(|parent| same_path(parent, &stage)) || nested_id(path).is_none()
            || !directory_exists(path)? || marker(path)?.is_none()
        {
            return Err("指定的 DAT 目录必须为本工况的 Tecplot 阶段或其已发布批次。".into());
        }
        return read_batch(path, true);
    }

    let mut published = Vec::new();
    for entry in fs::read_dir(&stage).map_err(|error| error.to_string())? {
        let path = entry.map_err(|error| error.to_string())?.path();
        if nested_id(&path).is_some() && directory_exists(&path)? {
            if let Some(time) = marker(&path)? {
                published.push((time, path));
            }
        }
    }
    if let Some(time) = marker(&stage)? {
        published.push((time, stage.clone()));
    }
    published.sort_unstable();
    for (_, path) in published.into_iter().rev() {
        let files = dat_files(&path, true)?;
        if !files.is_empty() { return validate_batch(&path, true, files); }
    }
    read_batch(&stage, false)
}

fn read_batch(folder: &Path, managed: bool) -> Result<DatBatch, String> {
    validate_batch(folder, managed, dat_files(folder, managed)?)
}

fn validate_batch(folder: &Path, managed: bool, mut files: Vec<PathBuf>) -> Result<DatBatch, String> {
    if files.is_empty() {
        return Err(format!("此工况没有已完成的 DAT：{}", folder.display()));
    }
    if managed && files.iter().enumerate().any(|(index, path)| frame_number(path) != Some(index + 1)) {
        return Err(format!("已发布的 DAT 批次帧号不连续：{}", folder.display()));
    }
    let mut first_error = None;
    let (first, header) = files.iter().enumerate().find_map(|(index, path)| match validate_header(path) {
        Ok(header) => Some((index, header)),
        Err(error) => {
            first_error.get_or_insert(error);
            None
        }
    }).ok_or_else(|| first_error.unwrap_or_else(|| "此工况没有有效的 DAT。".into()))?;
    files.drain(..first);
    for index in [files.len() / 2, files.len() - 1] {
        if index > 0 && validate_header(&files[index])? != header {
            return Err("DAT 批次的样本文件使用了不同的网格、变量或单位。".into());
        }
    }
    Ok(DatBatch { path: folder.to_path_buf(), files, header })
}

fn preview_dat(root: &Path, folder: &Path, case: &str, preprocessing: Option<&Settings>) -> Result<(DatBatch, bool), String> {
    let formal = choose_dat(&dat_stage(folder)?, None);
    let Some(settings) = preprocessing.filter(|_| formal.is_err()) else {
        return formal.map(|dat| (dat, false));
    };
    let root = root.to_str().ok_or("无法读取实验路径。")?;
    if let Some(path) = piv_tecplot_preview::cached(root, case, settings)? {
        return read_batch(&path, true).map(|dat| (dat, true));
    }
    if piv_tecplot_preview::has_cache(folder)? {
        return Err("MATLAB 预览 DAT 已过期或不完整，请重新生成。".into());
    }
    Err("此工况暂无正式 DAT，可使用上方的预跑生成流线预览。".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PivPreviewReady {
    frames: usize,
    matlab_preview: bool,
}

#[tauri::command]
pub(crate) async fn prepare_tecplot_piv_preview(
    root: String, case: String, preprocessing: Settings, on_progress: Channel<Progress>,
) -> Result<PivPreviewReady, String> {
    blocking(move || {
        let _preview = piv_tecplot_preview::PREVIEW_JOB.try_lock().map_err(|_| "已有 MATLAB 预览正在生成。")?;
        let directory = experiment_root(&root)?;
        let folder = selected_case(&directory, &case)?;
        if let Ok(formal) = choose_dat(&dat_stage(&folder)?, None) {
            return Ok(PivPreviewReady { frames: formal.files.len(), matlab_preview: false });
        }
        let _piv = PIV_JOB.try_lock().map_err(|_| "请等待当前 PIVlab 任务完成后再生成预览。")?;
        let path = piv_tecplot_preview::generate(&root, &case, &preprocessing, |path| read_batch(path, true).is_ok(), |progress| {
            let _ = on_progress.send(progress);
        })?;
        let preview = read_batch(&path, true)?;
        Ok(PivPreviewReady { frames: preview.files.len(), matlab_preview: true })
    }).await
}

struct RenderTools {
    exe: PathBuf,
    python: PathBuf,
}

impl RenderTools {
    fn detect() -> Result<Self, String> {
        Ok(Self {
            exe: detect_tecplot().ok_or("未检测到 Tecplot 360，请安装 Tecplot 360 或将 tec360.exe 加入 PATH。")?,
            python: crate::builtin_python::executable()?,
        })
    }
}

fn check_units(settings: &RuntimeSettings, batch: Option<&DatBatch>) -> Result<(), String> {
    let units = batch.map_or(DatUnits::Pixel, |batch| batch.header.units);
    match (settings.physical(), units) {
        (true, DatUnits::Pixel) => settings.require_calibration(),
        (false, DatUnits::Si | DatUnits::Millimetres) => Err("该 DAT 已校准为物理单位，请选择物理单位出图。".into()),
        _ => Ok(()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaseReadiness {
    name: String,
    dat_path: Option<PathBuf>,
    dat_count: usize,
    dat_issue: Option<String>,
    tecplot_issue: Option<String>,
    tecplot_seed_issue: Option<String>,
    tecplot_details: Option<TecplotDetails>,
    piv_issue: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TecplotDetails {
    configuration: EffectiveSettings,
    output_directory: PathBuf,
    dat_units: Option<DatUnits>,
    frames: Option<usize>,
}

impl TecplotDetails {
    fn new(configuration: EffectiveSettings, output_directory: PathBuf, dat: Option<&DatBatch>) -> Self {
        let limit = configuration.settings.limit;
        let frames = dat.map(|batch| if limit == 0 { batch.files.len() } else { limit.min(batch.files.len()) });
        Self { configuration, output_directory, dat_units: dat.map(|batch| batch.header.units), frames }
    }
}

#[tauri::command]
pub(crate) async fn inspect_workbench_cases(root: String, cases: Vec<String>) -> Result<Vec<CaseReadiness>, String> {
    blocking(move || {
        let directory = experiment_root(&root)?;
        if cases.is_empty() {
            return Ok(Vec::new());
        }
        let visible: std::collections::HashMap<_, _> = case_directories(&directory)?.into_iter().collect();
        let tools = RenderTools::detect();
        let experiment = experiment_profile(&directory);
        Ok(cases.into_iter().map(|name| {
            let Some(case) = visible.get(&name) else {
                let issue = "工况目录已不存在或不属于当前实验。".to_owned();
                return CaseReadiness { name, dat_path: None, dat_count: 0, dat_issue: Some(issue.clone()),
                    tecplot_issue: Some(issue.clone()), tecplot_seed_issue: None, tecplot_details: None, piv_issue: Some(issue) };
            };
            let dat = dat_stage(case).and_then(|stage| choose_dat(&stage, None));
            let details = result_stage(case).and_then(|output|
                experiment.as_ref().map_err(String::clone)
                    .and_then(|experiment| effective_speed_settings(case, experiment.as_ref()))
                    .map(|config| TecplotDetails::new(config, output, dat.as_ref().ok())));
            let tecplot_issue = tools.as_ref().map_err(String::clone)
                .and_then(|_| details.as_ref().map_err(String::clone))
                .and_then(|details| check_units(&details.configuration.settings, dat.as_ref().ok())).err();
            let tecplot_seed_issue = details.as_ref().ok()
                .and_then(|details| check_streamline_settings(&details.configuration.settings).err());
            let piv_issue = if dat.is_err() {
                let calculation = effective_calculation(&root, &name);
                let issues = configuration(&root, &name, calculation.as_ref().map_err(String::as_str));
                issues["issues"].as_array().and_then(|issues| issues.first()).and_then(|issue| issue.as_str()).map(str::to_owned)
            } else {
                None
            };
            CaseReadiness {
                name,
                dat_path: dat.as_ref().ok().map(|batch| batch.path.clone()),
                dat_count: dat.as_ref().map_or(0, |batch| batch.files.len()),
                dat_issue: dat.err(),
                tecplot_issue,
                tecplot_seed_issue,
                tecplot_details: details.ok(),
                piv_issue,
            }
        }).collect())
    }).await
}

fn result_stage(case: &Path) -> Result<PathBuf, String> {
    Ok(case.join(stage_name(case, RESULTS_STAGE.0, RESULTS_STAGE.1)?))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RenderRequest<'a> {
    sources: &'a [PathBuf],
    output: &'a Path,
    exe: Option<&'a Path>,
    settings: &'a RuntimeSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    shared_ranges: Option<&'a Ranges>,
    speed_workflow: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<&'a PreviewRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seed_sample_positions: Option<Vec<usize>>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct RenderProgress {
    phase: String,
    completed: usize,
    total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<TecplotDetails>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ranges: Option<Ranges>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct RenderResult {
    path: PathBuf,
    files: usize,
    template: PathBuf,
}

#[derive(Serialize)]
struct PreviewRequest {
    frame: usize,
    points: Vec<[f64; 2]>,
    direction: StreamDirection,
    embedded: bool,
    #[serde(rename = "autoSeeds")]
    auto_seeds: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    range: Option<[f64; 2]>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewInfo {
    frame: usize,
    total: usize,
    source: String,
    bounds: [f64; 4],
    grid: String,
    invalid_seeds: Vec<usize>,
    range: [f64; 2],
    levels: Vec<f64>,
    units: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    palette: Vec<[u8; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_points: Option<Vec<[f64; 2]>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_mesh: Option<Vec<[f64; 4]>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seed_sample_count: Option<usize>,
}

#[derive(Deserialize)]
struct WorkerPreview {
    template: PathBuf,
    preview: PreviewInfo,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewResult {
    #[serde(flatten)]
    preview: PreviewInfo,
    picker_png: String,
    preview_png: String,
    template: PathBuf,
}

#[derive(Clone, Deserialize, Serialize)]
struct StreamlineField {
    x: Vec<f64>,
    y: Vec<f64>,
    u: Vec<f64>,
    v: Vec<f64>,
    valid: Vec<bool>,
}

impl StreamlineField {
    fn validate(&self) -> Result<(), String> {
        let sized = self.x.len().checked_mul(self.y.len()).is_some_and(|size|
            self.u.len() == size && self.v.len() == size && self.valid.len() == size);
        let ordered = [&self.x, &self.y].into_iter().all(|axis|
            axis.len() > 1 && axis.iter().all(|value| value.is_finite()) && axis.windows(2).all(|pair| pair[0] < pair[1]));
        if !sized || !ordered || self.u.iter().chain(&self.v).any(|value| !value.is_finite()) {
            return Err("速度场预览数据无效。".into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct WorkerFieldPreview {
    preview: PreviewInfo,
    field: StreamlineField,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FieldPreviewResult {
    #[serde(flatten)]
    preview: PreviewInfo,
    picker_png: String,
    field: StreamlineField,
    matlab_preview: bool,
}

struct FieldPreviewSession {
    case: PathBuf,
    input: PreviewInput,
    result: FieldPreviewResult,
    automatic: bool,
}

struct PreviewSession {
    workspace: JobDirectory,
    case: PathBuf,
    template: PathBuf,
    input: PreviewInput,
}

#[derive(Deserialize)]
pub(crate) struct PreviewDraft {
    global: bool,
    settings: Value,
}

fn preview_configuration(root: &Path, folder: &Path, draft: Option<&PreviewDraft>) -> Result<EffectiveSettings, String> {
    let experiment = experiment_profile(root)?;
    match draft {
        Some(draft) => draft_speed_settings(folder, experiment.as_ref(), draft.global, &draft.settings),
        None => effective_speed_settings(folder, experiment.as_ref()),
    }
}

#[derive(PartialEq)]
struct PreviewInput {
    settings: RuntimeSettings,
    sources: Vec<(PathBuf, u64, SystemTime)>,
    calibration: Option<(u64, SystemTime)>,
}

impl PreviewInput {
    fn read(settings: &RuntimeSettings, dat: &DatBatch, matlab_preview: bool) -> Result<Self, String> {
        fn stamp(path: &Path) -> Result<(u64, SystemTime), String> {
            let meta = fs::metadata(path).map_err(|error| format!("无法读取 {}：{error}", path.display()))?;
            Ok((meta.len(), meta.modified().map_err(|error| error.to_string())?))
        }
        let total = if matlab_preview || settings.limit == 0 { dat.files.len() } else { settings.limit.min(dat.files.len()) };
        let sources = dat.files[..total].iter().map(|path| {
            let (size, modified) = stamp(path)?;
            Ok((path.clone(), size, modified))
        }).collect::<Result<Vec<_>, String>>()?;
        let calibration = (settings.physical() && !settings.calibration.is_empty())
            .then(|| stamp(Path::new(&settings.calibration))).transpose()?;
        let mut settings = settings.clone();
        if matlab_preview { settings.limit = 0; }
        settings.streamline_seeds = None;
        settings.uses_experiment_streamline_seeds = false;
        Ok(Self { settings, sources, calibration })
    }
}

fn last_error(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let start = file.metadata().ok()?.len().saturating_sub(8192);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    let stderr = String::from_utf8_lossy(&bytes);
    let error = stderr.lines().rev().find(|line| !line.trim().is_empty())?.trim();
    Some(error.to_owned())
}

fn check_streamline_settings(settings: &RuntimeSettings) -> Result<(), String> {
    let Some(selection) = settings.streamline_seeds.as_ref()
        .filter(|selection| !settings.automatic_seeds && !selection.points.is_empty()) else {
        return Ok(());
    };
    validate_seed_points(&selection.points)?;
    let units = if settings.physical() { "physical" } else { "pixel" };
    if selection.units != units {
        if settings.uses_experiment_streamline_seeds {
            return Err("全局流线起点的坐标单位与此工况不同，请为此工况设置起点。".into());
        }
        return Err("Tecplot 坐标单位已改变，请重新预览并确认流线起点。".into());
    }
    Ok(())
}

fn selected_case(root: &Path, name: &str) -> Result<PathBuf, String> {
    case_directories(root)?.into_iter().find_map(|(case, folder)| (case == name).then_some(folder))
        .ok_or_else(|| "工况目录已不存在或不属于当前实验。".into())
}

fn preview_file(path: &Path, directory: &Path, max_bytes: Option<u64>) -> Result<(), String> {
    let valid = fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && !is_link(&meta)
        && meta.len() > 0 && max_bytes.is_none_or(|max| meta.len() <= max));
    if !valid || !path.starts_with(directory) || !dunce::canonicalize(path).is_ok_and(|actual| actual == path) {
        return Err("Tecplot 预览文件缺失或无效。".into());
    }
    Ok(())
}

fn preview_image(path: &Path, directory: &Path) -> Result<String, String> {
    preview_file(path, directory, Some(8 * 1024 * 1024))?;
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("Tecplot 预览图片格式无效。".into());
    }
    Ok(STANDARD.encode(bytes))
}

#[tauri::command]
pub(crate) async fn preview_tecplot_case(app: AppHandle, root: String, case: String, frame: usize,
    points: Vec<[f64; 2]>, direction: StreamDirection, draft: Option<PreviewDraft>,
    preprocessing: Option<Settings>) -> Result<PreviewResult, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || {
        validate_seed_points(&points)?;
        let _job = TECPLOT_JOB.try_lock().map_err(|_| "已有 Tecplot 任务正在运行。")?;
        let root = experiment_root(&root)?;
        let folder = selected_case(&root, &case)?;
        let configuration = preview_configuration(&root, &folder, draft.as_ref())?;
        let settings = &configuration.settings;
        let (dat, matlab_preview) = preview_dat(&root, &folder, &case, preprocessing.as_ref())?;
        check_units(settings, Some(&dat))?;
        let input = PreviewInput::read(settings, &dat, matlab_preview)?;
        let total = input.sources.len();
        if !(1..=total).contains(&frame) {
            return Err(format!("Tecplot 预览帧必须在 1–{total} 之间。"));
        }
        let tools = RenderTools::detect()?;
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let cache = dunce::canonicalize(&cache).map_err(|error| error.to_string())?;
        let workspace = JobDirectory::create(&cache, &format!("tecplot-preview-{}", job_id()?))?;
        let output = workspace.0.join("output");
        let range = {
            let cache = TECPLOT_FIELD_PREVIEW.lock().map_err(|_| "无法读取速度场预览。")?;
            if let Some(session) = cache.as_ref().filter(|session| session.case == folder) {
                if session.input != input || session.result.preview.frame != frame {
                    return Err("预览帧、DAT 或配置发生变化，请重新加载内置预览再对照。".into());
                }
                Some(session.result.preview.range)
            } else {
                None
            }
        };
        let preview_request = PreviewRequest { frame, points, direction, embedded: false, auto_seeds: false, range };
        let request = RenderRequest { sources: &dat.files[..total], output: &output, exe: Some(&tools.exe),
            settings: &input.settings, shared_ranges: settings.shared_ranges.as_ref(), speed_workflow: true,
            preview: Some(&preview_request), seed_sample_positions: None };
        let rendered: WorkerPreview = invoke_worker(&tools.python, &workspace.0, &request, None)?;
        let preview = rendered.preview;
        let picker_png = preview_image(&output.join("picker.png"), &output)?;
        let preview_png = preview_image(&output.join("preview.png"), &output)?;
        let template = rendered.template;
        preview_file(&template, &output, None)?;
        let mut session = TECPLOT_PREVIEW.lock().map_err(|_| "无法保存 Tecplot 预览状态。")?;
        *session = Some(PreviewSession { workspace, case: folder, template: template.clone(), input });
        Ok(PreviewResult { preview, picker_png, preview_png, template })
    }).await
}

#[tauri::command]
pub(crate) async fn preview_tecplot_field(app: AppHandle, root: String, case: String, frame: usize,
    draft: Option<PreviewDraft>, preprocessing: Option<Settings>, automatic: Option<bool>) -> Result<FieldPreviewResult, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || {
        let root = experiment_root(&root)?;
        let folder = selected_case(&root, &case)?;
        let config = preview_configuration(&root, &folder, draft.as_ref())?;
        let settings = &config.settings;
        let automatic = automatic.unwrap_or_else(|| settings.automatic_seeds
            || settings.streamline_seeds.as_ref().is_none_or(|selection| selection.points.is_empty()));
        let (dat, matlab_preview) = preview_dat(&root, &folder, &case, preprocessing.as_ref())?;
        check_units(settings, Some(&dat))?;
        let input = PreviewInput::read(settings, &dat, matlab_preview)?;
        let total = input.sources.len();
        if !(1..=total).contains(&frame) {
            return Err(format!("预览帧必须在 1–{total} 之间。"));
        }
        let range = {
            let session = TECPLOT_FIELD_PREVIEW.lock().map_err(|_| "无法读取速度场预览。")?;
            let cached = session.as_ref().filter(|session| session.case == folder && session.input == input);
            if let Some(previous) = cached.filter(|session| session.result.preview.frame == frame && session.automatic == automatic) {
                return Ok(previous.result.clone());
            }
            cached.map(|session| session.result.preview.range)
        };
        let preview_request = PreviewRequest { frame, points: Vec::new(), direction: StreamDirection::Both,
            embedded: true, auto_seeds: automatic, range };
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let workspace = JobDirectory::create(&cache, &format!("tecplot-field-{}", job_id()?))?;
        let output = workspace.0.join("output");
        let request = RenderRequest { sources: &dat.files[..total], output: &output, exe: None,
            settings: &input.settings, shared_ranges: settings.shared_ranges.as_ref(), speed_workflow: true,
            preview: Some(&preview_request),
            seed_sample_positions: automatic.then(|| piv_tecplot_preview::preview_positions(total)) };
        let rendered: WorkerFieldPreview = invoke_worker(&crate::builtin_python::executable()?, &workspace.0, &request, None)?;
        rendered.field.validate()?;
        let result = FieldPreviewResult { preview: rendered.preview, picker_png: preview_image(&output.join("picker.png"), &output)?,
            field: rendered.field, matlab_preview };
        let mut session = TECPLOT_FIELD_PREVIEW.lock().map_err(|_| "无法保存速度场预览。")?;
        *session = Some(FieldPreviewSession { case: folder, input, result: result.clone(), automatic });
        Ok(result)
    }).await
}

#[tauri::command]
pub(crate) async fn save_tecplot_configuration(root: String, case: Option<String>, settings: Value,
    preview_case: Option<String>, seeds: Option<SeedUpdate>, preprocessing: Option<Settings>) -> Result<Profile, String> {
    blocking(move || {
        let root = experiment_root(&root)?;
        let local = case.as_deref().map(|name| selected_case(&root, name)).transpose()?;
        let destination = local.clone().unwrap_or_else(|| root.join("00_config"));
        let experiment = experiment_profile(&root)?;
        let config = draft_speed_settings(local.as_deref().unwrap_or(&root), experiment.as_ref(), local.is_none(), &settings)?;
        if let Some(SeedUpdate::Set { selection }) = &seeds {
            validate_seed_points(&selection.points)?;
            if selection.points.is_empty() {
                return Err("请至少填写一个流线起点。".into());
            }
            let folder = local.as_ref().map_or_else(|| {
                selected_case(&root, preview_case.as_deref().ok_or("请选择预览工况。")?)
            }, |folder| Ok(folder.clone()))?;
            let name = case.as_deref().or(preview_case.as_deref()).ok_or("请选择预览工况。")?;
            let (dat, matlab_preview) = preview_dat(&root, &folder, name, preprocessing.as_ref())?;
            let input = PreviewInput::read(&config.settings, &dat, matlab_preview)?;
            let session = TECPLOT_FIELD_PREVIEW.lock().map_err(|_| "无法读取速度场预览。")?;
            let session = session.as_ref().filter(|session| session.case == folder)
                .ok_or("请先加载当前预览工况的速度场。")?;
            if session.input != input || session.result.preview.grid != selection.grid || session.result.preview.units != selection.units {
                return Err("DAT 批次或 Tecplot 设置在预览后发生变化，请重新加载速度场。".into());
            }
        }
        save_configuration_profile(&destination, settings, seeds)
    }).await
}

#[tauri::command]
pub(crate) async fn open_tecplot_preview(root: String, case: String, template: PathBuf, draft: Option<PreviewDraft>,
    preprocessing: Option<Settings>) -> Result<(), String> {
    blocking(move || {
        let root = experiment_root(&root)?;
        let folder = selected_case(&root, &case)?;
        let session = TECPLOT_PREVIEW.lock().map_err(|_| "无法读取 Tecplot 预览状态。")?;
        let preview = session.as_ref().filter(|preview| preview.case == folder && preview.template == template)
            .ok_or("此 Tecplot 预览已失效，请重新生成。")?;
        let config = preview_configuration(&root, &folder, draft.as_ref())?;
        let (dat, matlab_preview) = preview_dat(&root, &folder, &case, preprocessing.as_ref())?;
        if preview.input != PreviewInput::read(&config.settings, &dat, matlab_preview)? {
            return Err("DAT 或配置发生变化，请重新加载内置预览再打开 Tecplot。".into());
        }
        preview_file(&preview.template, &preview.workspace.0, None)?;
        let exe = detect_tecplot().ok_or("未检测到 Tecplot 360。")?;
        Command::new(exe).arg(&preview.template).spawn().map_err(|error| format!("无法打开 Tecplot：{error}"))?;
        Ok(())
    }).await
}

fn invoke_worker<T: DeserializeOwned>(python: &Path, root: &Path, request: &RenderRequest<'_>, progress: Option<&Channel<RenderProgress>>) -> Result<T, String> {
    let io_error = |error| format!("Tecplot 出图任务文件读写失败：{error}");
    fs::write(root.join(WORKER), include_bytes!("tecplot_worker.py")).map_err(io_error)?;
    fs::write(root.join(VORTICITY_STYLE), include_bytes!("tecplot_vorticity_pixel.sty")).map_err(io_error)?;
    let request_file = root.join("request.json");
    fs::write(&request_file, serde_json::to_vec(request).map_err(|error| error.to_string())?).map_err(io_error)?;
    let stderr_path = root.join("stderr.log");
    let stderr = File::create(&stderr_path).map_err(io_error)?;
    let mut child = hidden_command(python)
        .args(["-I", "-B", "-u", "-X", "utf8"])
        .arg(root.join(WORKER)).arg(request_file)
        .current_dir(root).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(stderr)
        .spawn().map_err(|error| format!("无法启动 Tecplot 出图程序：{error}"))?;
    let mut worker_error = None;
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(line) => {
                    if let Ok(event) = serde_json::from_str::<RenderProgress>(&line) {
                        if event.phase == "error" {
                            worker_error.clone_from(&event.message);
                        }
                        if let Some(progress) = progress { let _ = progress.send(event); }
                    }
                }
                Err(error) => {
                    let _ = child.kill();
                    worker_error = Some(error.to_string());
                    break;
                }
            }
        }
    }
    let status = child.wait().map_err(|error| format!("无法等待 Tecplot 出图程序：{error}"))?;
    if !status.success() {
        let error = worker_error.or_else(|| last_error(&stderr_path)).unwrap_or_else(|| status.to_string());
        return Err(format!("Tecplot 出图失败：{error}"));
    }
    let data = fs::read(root.join("result.json")).map_err(io_error)?;
    serde_json::from_slice(&data).map_err(|error| format!("Tecplot 出图结果无效：{error}"))
}

#[tauri::command]
pub(crate) async fn run_tecplot_case(
    root: String, case: String, dat_path: Option<String>, on_progress: Channel<RenderProgress>,
) -> Result<RenderResult, String> {
    blocking(move || {
        let waiting = |message: &str| {
            let _ = on_progress.send(RenderProgress { phase: "read".into(), completed: 0, total: 1,
                message: Some(message.into()), details: None, ranges: None });
        };
        let _job = match TECPLOT_JOB.try_lock() {
            Ok(job) => job,
            Err(TryLockError::WouldBlock) => {
                waiting("等待当前 Tecplot 任务结束后开始出图。");
                TECPLOT_JOB.lock().map_err(|_| "无法取得 Tecplot 任务锁。")?
            }
            Err(TryLockError::Poisoned(_)) => return Err("无法取得 Tecplot 任务锁。".into()),
        };
        // Keep the PIV reset and publish paths away from the files being rendered.
        let _piv = match PIV_JOB.try_lock() {
            Ok(job) => job,
            Err(TryLockError::WouldBlock) if matches!(piv_tecplot_preview::PREVIEW_JOB.try_lock(), Err(TryLockError::WouldBlock)) => {
                waiting("等待 MATLAB 预览 DAT 生成后开始出图。");
                PIV_JOB.lock().map_err(|_| "无法取得 PIV 任务锁。")?
            }
            Err(_) => return Err("请等待正在运行的 PIV 批处理完成，再开始 Tecplot 出图。".into()),
        };
        let directory = experiment_root(&root)?;
        let (_, folder) = case_directories(&directory)?.into_iter().find(|(name, _)| *name == case)
            .ok_or("工况目录已不存在或不属于当前实验。")?;
        let configuration = effective_speed_settings(&folder, experiment_profile(&directory)?.as_ref())?;
        let dat = choose_dat(&dat_stage(&folder)?, dat_path.as_deref())?;
        check_units(&configuration.settings, Some(&dat))?;
        let results = result_stage(&folder)?;
        let details = TecplotDetails::new(configuration, results.clone(), Some(&dat));
        let settings = &details.configuration.settings;
        check_streamline_settings(settings)?;
        let limit = details.frames.unwrap_or(dat.files.len());
        let sources = &dat.files[..limit];
        let _ = on_progress.send(RenderProgress { phase: "read".into(), completed: 1, total: limit,
            message: Some(format!("检查 {limit} 个 DAT 文件。")), details: Some(details.clone()), ranges: None });
        for (index, path) in sources.iter().enumerate().skip(1) {
            if validate_header(path)? != dat.header {
                return Err(format!("DAT 文件的网格、变量或单位与批次不一致：{}", path.display()));
            }
            let completed = index + 1;
            if completed % 32 == 0 || completed == limit {
                let _ = on_progress.send(RenderProgress { phase: "read".into(), completed,
                    total: limit, message: None, details: None, ranges: None });
            }
        }

        let tools = RenderTools::detect()?;
        if !directory_exists(&results)? {
            fs::create_dir(&results).map_err(|error| format!("无法创建 Tecplot 结果目录 {}：{error}", results.display()))?;
        }
        let id = job_id()?;
        let scratch = JobDirectory::create(&results, &format!(".tecplot-{id}"))?;
        let output = reserve_render(&results)?;
        let request = RenderRequest { sources, output: &output, exe: Some(&tools.exe), settings,
            shared_ranges: settings.shared_ranges.as_ref(), speed_workflow: true, preview: None,
            seed_sample_positions: Some(piv_tecplot_preview::sample_positions(sources.len())) };
        let retained = |error| format!("{error} 已生成的文件保留在 {}", output.display());
        let rendered: RenderResult = invoke_worker(&tools.python, &scratch.0, &request, Some(&on_progress))
            .map_err(retained)?;
        if rendered.files == 0 || rendered.path != output || !rendered.template.starts_with(&output)
            || !directory_exists(&output).map_err(retained)?
            || !fs::symlink_metadata(&rendered.template).is_ok_and(|meta| meta.is_file() && !is_link(&meta) && meta.len() > 0)
            || !dunce::canonicalize(&rendered.template).is_ok_and(|canonical| canonical == rendered.template)
        {
            return Err(retained("Tecplot 出图结果不完整，无法发布。".into()));
        }
        finish_render(&output).map_err(retained)?;
        let _ = on_progress.send(RenderProgress { phase: "publish".into(), completed: rendered.files,
            total: rendered.files, message: None, details: None, ranges: None });
        Ok(rendered)
    }).await
}

fn reserve_render(results: &Path) -> Result<PathBuf, String> {
    for number in 1..=u32::MAX {
        let target = results.join(format!("Tecplot_{number:02}"));
        match fs::create_dir(&target) {
            Ok(()) => {
                File::create_new(target.join(PENDING_RENDER)).map_err(|error| {
                    format!("无法准备 Tecplot 输出目录 {}：{error}", target.display())
                })?;
                return Ok(target);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("无法创建 Tecplot 输出目录 {}：{error}", target.display())),
        }
    }
    Err("Tecplot 输出编号已用完。".into())
}

pub(crate) fn render_pending(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with("Tecplot_"))
        && !fs::symlink_metadata(path.join(PENDING_RENDER)).is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
}

fn finish_render(output: &Path) -> Result<(), String> {
    let marker = output.join(PENDING_RENDER);
    for attempt in 0..=5 {
        match fs::remove_file(&marker) {
            Ok(()) => return Ok(()),
            Err(error) if attempt < 5 && matches!(error.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(error) => return Err(format!("Tecplot 无法标记出图完成：{error}。")),
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    const FRAME: &str = concat!(
        "# conversion factor xy (px -> m): 1, conversion factor uv (px/frame -> m/s): 1\n",
        "# x [px] y [px] u [px/frame] v [px/frame]\n",
        "VARIABLES = \"x\", \"y\", \"u\", \"v\", \"isNaN\", \"vorticity\", \"magnitude\"\n",
        "ZONE I=2, J=2, K=1, F=POINT\n",
        "0 0 0 0 0 0 0\n1 0 0 0 0 0 0\n0 1 0 0 0 0 0\n1 1 0 0 0 0 0\n",
    );

    #[test]
    fn reservation_keeps_existing_batch() -> Result<(), String> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &job_id()?)?;
        let existing = JobDirectory::create(&fixture.0, "Tecplot_01")?;
        let output = reserve_render(&fixture.0)?;
        assert_eq!(output, fixture.0.join("Tecplot_02"));
        assert!(existing.0.is_dir());
        assert!(!render_pending(&existing.0));
        assert!(render_pending(&output));
        finish_render(&output)?;
        assert!(!render_pending(&output));
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn publish_render_when_windows_is_using_an_output() -> Result<(), String> {
        use std::os::windows::fs::OpenOptionsExt;

        let fixture = JobDirectory::create(&std::env::temp_dir(), &job_id()?)?;
        let output = reserve_render(&fixture.0)?;
        let image = output.join("frame.png");
        fs::write(&image, b"rendered frame").map_err(|error| error.to_string())?;
        let _in_use = fs::OpenOptions::new().read(true).share_mode(1)
            .open(&image).map_err(|error| error.to_string())?;
        finish_render(&output)?;
        assert!(image.is_file());
        assert!(!render_pending(&output));
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn failed_completion_preserves_rendered_files() -> Result<(), String> {
        use std::os::windows::fs::OpenOptionsExt;

        let fixture = JobDirectory::create(&std::env::temp_dir(), &job_id()?)?;
        let output = reserve_render(&fixture.0)?;
        let image = output.join("frame.png");
        fs::write(&image, b"rendered frame").map_err(|error| error.to_string())?;
        let marker = fs::OpenOptions::new().read(true).share_mode(1)
            .open(output.join(PENDING_RENDER)).map_err(|error| error.to_string())?;
        assert!(finish_render(&output).is_err());
        assert!(render_pending(&output));
        assert_eq!(fs::read(image).map_err(|error| error.to_string())?, b"rendered frame");
        drop(marker);
        finish_render(&output)?;
        assert!(!render_pending(&output));
        Ok(())
    }

    #[test]
    fn explicitly_selected_publish_uses_only_its_own_dat_files() -> Result<(), String> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &job_id()?)?;
        let stage = fixture.0.join("02_tecplot");
        let id = "0123456789abcdef0123456789abcdef";
        let published = stage.join(format!("PIVlab_{id}"));
        fs::create_dir_all(&published).map_err(|error| error.to_string())?;
        for path in [stage.join("old.dat"), published.join("PIVlab_0001.dat")] {
            fs::write(path, FRAME).map_err(|error| error.to_string())?;
        }
        let selected = published.to_str().ok_or("invalid test path")?;
        assert!(choose_dat(&stage, Some(selected)).is_err());
        fs::write(published.join(crate::piv_dat::MARKER), id).map_err(|error| error.to_string())?;
        let batch = choose_dat(&stage, Some(selected))?;
        assert_eq!(batch.files, [published.join("PIVlab_0001.dat")]);
        assert_eq!(batch.header.units, DatUnits::Pixel);
        assert_eq!(choose_dat(&stage, None)?.path, published);
        let archived_id = "ffffffffffffffffffffffffffffffff";
        let archived = stage.join(format!("PIVlab_{archived_id}"));
        fs::create_dir(&archived).map_err(|error| error.to_string())?;
        fs::write(archived.join(crate::piv_dat::MARKER), archived_id).map_err(|error| error.to_string())?;
        assert_eq!(choose_dat(&stage, None)?.path, published);
        assert!(choose_dat(&stage, fixture.0.to_str()).is_err());
        fs::write(published.join("PIVlab_0003.dat"), FRAME).map_err(|error| error.to_string())?;
        assert!(choose_dat(&stage, Some(selected)).is_err());
        Ok(())
    }
}
