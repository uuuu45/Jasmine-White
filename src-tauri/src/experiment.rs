use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io::{self, Write},
    path::{Path, PathBuf},
};
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

const PREVIEW_LIMIT: usize = 12;
const MAX_CASES: u64 = 20_000;
// Keep canonical names and aliases aligned with Gradio's directory_layout.json.
pub(crate) const TECPLOT_STAGE: (&str, &[&str]) = ("02_tecplot", &["002_TECPLOT"]);
pub(crate) const RESULTS_STAGE: (&str, &[&str]) = ("03_result", &["003_result", "003_results"]);
pub(crate) const POD_STAGE: &str = "04_pod";
pub(crate) const LEGACY_POD_STAGE: &str = "04_POD";
const RECONSTRUCTION_STAGE: &str = "05_pod_reconstruction";
const SPOD_STAGE: &str = "06_spod";
pub(crate) const PIVLAB_STAGE: (&str, &[&str]) = ("01_pivlab", &["01__pivlab"]);
pub(crate) const LEGACY_PREPROCESSED_STAGE: &str = "01_preprocessed";
pub(crate) const PREPROCESSED_FOLDER: &str = "preprocessed";
pub(crate) const STAGES: &[(&str, &[&str])] = &[
    ("00_raw", &[]),
    PIVLAB_STAGE,
    TECPLOT_STAGE,
    RESULTS_STAGE,
];
pub(crate) const ANALYSIS_STAGES: &[&str] = &[POD_STAGE, RECONSTRUCTION_STAGE, SPOD_STAGE];

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExperimentDraft {
    parent: String,
    date: String,
    custom: Option<CustomLayout>,
    prefix_a: Option<String>,
    prefix_b: Option<String>,
    angle: String,
    start: String,
    maximum: String,
    step: String,
    repeats: String,
    gain: bool,
    nogain: bool,
    config: bool,
    case_sample_rates: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomLayout {
    name: String,
    case_names: CustomCaseNames,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum CustomCaseNames {
    Text(String),
    Rows(Vec<CustomCaseRule>),
}

#[derive(Deserialize)]
struct CustomCaseRule {
    name: String,
    repeats: String,
    gain: CustomGain,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum CustomGain {
    Original,
    Gain,
    Nogain,
    Both,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CasePreview {
    name: String,
    stages: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryPreview {
    root: String,
    date: String,
    shared: Vec<String>,
    cases: Vec<CasePreview>,
    case_names: Vec<String>,
    case_sample_rates: BTreeMap<String, f64>,
    case_count: u64,
    directory_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationResult {
    preview: DirectoryPreview,
    created: usize,
    existing: usize,
    pod_settings_status: Option<PodSettingsStatus>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum PodSettingsStatus {
    Created,
    Updated,
    Kept,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PodSettings {
    schema_version: u8,
    #[serde(default)]
    case_settings: BTreeMap<String, CasePodSettings>,
    #[serde(flatten)]
    extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CasePodSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    velocity_sample_rate_hz: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture_fps: Option<f64>,
    #[serde(flatten)]
    extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Clone, Copy)]
enum CaseRate {
    Velocity,
    Capture,
}

struct Plan {
    parent: PathBuf,
    preview: DirectoryPreview,
    paths: Vec<PathBuf>,
    case_rate_changes: BTreeMap<String, Option<f64>>,
}

fn number(value: &str, label: &str) -> Result<u64, String> {
    value
        .trim()
        .parse()
        .map_err(|_| format!("{label}必须填写非负整数。"))
}

const HUNDREDTHS: u64 = 100;

fn hundredths(value: &str, label: &str) -> Result<u64, String> {
    let value = value.trim();
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    let invalid = || format!("{label}必须填写非负数，最多保留两位小数。");
    if value.is_empty() || value == "." || fraction.len() > 2
        || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid());
    }
    let whole = if whole.is_empty() { 0 } else { whole.parse::<u64>().map_err(|_| invalid())? };
    let fraction = match fraction.as_bytes() {
        [a] => u64::from(a - b'0') * 10,
        [a, b] => u64::from(a - b'0') * 10 + u64::from(b - b'0'),
        _ => 0,
    };
    whole.checked_mul(HUNDREDTHS).and_then(|value| value.checked_add(fraction)).ok_or_else(invalid)
}

fn format_hundredths(value: u64) -> String {
    format!("{:03}.{:02}", value / HUNDREDTHS, value % HUNDREDTHS)
}

fn validate_date(date: &str) -> Result<(), String> {
    if date.len() != 6 || !date.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("日期请使用六位数字（YYMMDD）。".into());
    }
    let year = number(&date[..2], "年份")?;
    let month = number(&date[2..4], "月份")?;
    let day = number(&date[4..], "日期")?;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 => 29,
        2 => 28,
        _ => 0,
    };
    if day == 0 || day > days {
        return Err("日期无效，请检查年月日。".into());
    }
    Ok(())
}

pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

// Inspect the entry itself so a linked stage or date directory cannot redirect creation.
pub(crate) fn directory_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => Ok(true),
        Ok(_) => Err(format!("目标路径被文件或链接占用：{}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查目录 {}：{error}", path.display())),
    }
}

pub(crate) fn stage_name(
    case: &Path,
    name: &'static str,
    aliases: &[&'static str],
) -> Result<&'static str, String> {
    let mut existing = None;
    for candidate in std::iter::once(name).chain(aliases.iter().copied()) {
        if directory_exists(&case.join(candidate))? && existing.replace(candidate).is_some() {
            return Err(format!(
                "同一阶段同时存在多个新旧目录，请先确认数据归属：{}",
                case.display()
            ));
        }
    }
    Ok(existing.unwrap_or(name))
}

pub(crate) fn pod_stage_name(case: &Path) -> Result<String, String> {
    pod_output_stage_name(case, POD_STAGE)
}

pub(crate) fn pod_output_stage_name(case: &Path, stage: &str) -> Result<String, String> {
    if !directory_exists(case)? {
        return Ok(stage.to_owned());
    }
    // Windows resolves both spellings to the same entry. Read the actual name
    // so preview and output agree without treating it as a duplicate.
    let entries = fs::read_dir(case)
        .map_err(|error| format!("无法读取 {}：{error}", case.display()))?;
    let mut existing = None;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let filename = entry.file_name();
        let Some(candidate) = filename.to_str().filter(|name| name.eq_ignore_ascii_case(stage)) else {
            continue;
        };
        directory_exists(&entry.path())?;
        if existing.replace(candidate.to_owned()).is_some() {
            return Err(format!("工况有多个仅大小写不同的 {stage} 目录：{}", case.display()));
        }
    }
    Ok(existing.unwrap_or_else(|| stage.to_owned()))
}

struct PlannedCaseName {
    current: String,
    legacy: Option<String>,
}

fn parameterized_case_names(draft: &ExperimentDraft) -> Result<Vec<PlannedCaseName>, String> {
    let prefix_a = draft.prefix_a.as_deref().unwrap_or("d").trim();
    let prefix_b = draft.prefix_b.as_deref().unwrap_or("v").trim();
    if prefix_a.is_empty() || prefix_b.is_empty() {
        return Err("请填写前缀 A 和前缀 B。".into());
    }
    let first = hundredths(&draft.angle, "第一段编号")?;
    let start = hundredths(&draft.start, "起始编号")?;
    let maximum = hundredths(&draft.maximum, "最大编号")?;
    let step = hundredths(&draft.step, "编号步长")?;
    let repeats = number(&draft.repeats, "每工况组数")?;

    let first_limit = if draft.prefix_a.is_none() { 360 } else { 999_999 };
    if first > first_limit * HUNDREDTHS {
        return Err(format!("第一段编号需要在 0～{first_limit} 之间。"));
    }
    if start > maximum || maximum > 999_999 * HUNDREDTHS {
        return Err("第二段编号需满足 0 ≤ 起始编号 ≤ 最大编号 ≤ 999999。".into());
    }
    if step == 0 || !(1..=999).contains(&repeats) {
        return Err("步长必须大于 0，每工况组数须在 1～999 之间。".into());
    }
    if (maximum - start) % step != 0 {
        return Err("按当前步长无法到达最大编号，请调整最大值或步长。".into());
    }
    let modes: Vec<_> = [("gain", draft.gain), ("nogain", draft.nogain)]
        .into_iter()
        .filter_map(|(mode, selected)| selected.then_some(mode))
        .collect();
    if modes.is_empty() {
        return Err("请至少选择一种增益状态。".into());
    }
    let steps = (maximum - start) / step;
    let case_count = (steps + 1) * repeats * modes.len() as u64;
    if case_count > MAX_CASES {
        return Err("一次最多生成 20000 组，请缩小范围。".into());
    }
    let mut names = Vec::with_capacity(case_count as usize);
    let legacy_request = draft.prefix_a.is_none() && draft.prefix_b.is_none()
        && [first, start, maximum, step].iter().all(|value| value % HUNDREDTHS == 0);
    let first_decimal = format_hundredths(first);
    let first_integer = first / HUNDREDTHS;
    for mode in modes {
        for step_index in 0..=steps {
            let second = start + step_index * step;
            let second_decimal = format_hundredths(second);
            let second_integer = second / HUNDREDTHS;
            for run in 1..=repeats {
                let integer_name = || format!("{prefix_a}{first_integer:03}_{mode}_{prefix_b}{second_integer:03}_r{run:02}");
                let name = if legacy_request { integer_name() }
                    else { format!("{prefix_a}{first_decimal}_{mode}_{prefix_b}{second_decimal}_r{run:02}") };
                if !valid_custom_name(&name) {
                    return Err("前缀无法组成有效的 Windows 目录名，请检查字符或长度。".into());
                }
                let legacy = (!legacy_request && first % HUNDREDTHS == 0 && second % HUNDREDTHS == 0)
                    .then(integer_name).filter(|name| valid_custom_name(name));
                names.push(PlannedCaseName { current: name, legacy });
            }
        }
    }
    Ok(names)
}

pub(crate) fn is_shared_experiment_folder(name: &str) -> bool {
    ["00_config", "01_raw_videos", "02_tecplot_videos", "03_preprocessed_videos", "05_archive"]
        .iter().chain(ANALYSIS_STAGES.iter()).any(|folder| name.eq_ignore_ascii_case(folder))
}

fn valid_custom_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('.') || name.ends_with('.')
        || name.encode_utf16().count() > 255
        || name.chars().any(|c| c.is_control() || r#"\/:*?"<>|"#.contains(c))
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return false;
    }
    !stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
}

fn custom_case_names(layout: &CustomLayout) -> Result<Vec<String>, String> {
    let rows: Vec<_> = match &layout.case_names {
        CustomCaseNames::Text(text) => text.lines().map(|name| (name, "1", CustomGain::Original)).collect(),
        CustomCaseNames::Rows(rows) => rows.iter().map(|row| (row.name.as_str(), row.repeats.as_str(), row.gain)).collect(),
    };
    let mut names = Vec::new();
    let mut seen = BTreeSet::new();
    for (index, (line, repeats, gain)) in rows.into_iter().enumerate() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        let row = index + 1;
        let repeats = number(repeats, "组数").ok().filter(|n| (1..=999).contains(n))
            .ok_or_else(|| format!("第 {row} 行组数须在 1～999 之间。"))?;
        let prefixes: &[&str] = match gain {
            CustomGain::Original => &[""],
            CustomGain::Gain => &["gain_"],
            CustomGain::Nogain => &["nogain_"],
            CustomGain::Both => &["gain_", "nogain_"],
        };
        if names.len() + repeats as usize * prefixes.len() > MAX_CASES as usize {
            return Err("一次最多生成 20000 组，请缩小范围。".into());
        }
        for prefix in prefixes {
            for run in 1..=repeats {
                let directory = if prefix.is_empty() && repeats == 1 { name.to_owned() }
                    else { format!("{prefix}{name}_r{run:02}") };
                if !valid_custom_name(&directory) || is_shared_experiment_folder(&directory) {
                    return Err(format!("第 {row} 行工况目录名无效或为系统保留名称：{directory}"));
                }
                if !seen.insert(directory.to_uppercase()) {
                    return Err(format!("第 {row} 行生成的工况目录名重复：{directory}"));
                }
                names.push(directory);
            }
        }
    }
    if names.is_empty() {
        return Err("请至少填写一个工况名称。".into());
    }
    Ok(names)
}

fn build_plan(draft: ExperimentDraft) -> Result<Plan, String> {
    let (experiment_name, planned_names) = if let Some(custom) = &draft.custom {
        let name = custom.name.trim();
        if !valid_custom_name(name) {
            return Err("请填写有效的 Windows 实验目录名，不能包含路径分隔符或系统保留名称。".into());
        }
        let names = custom_case_names(custom)?.into_iter()
            .map(|current| PlannedCaseName { current, legacy: None }).collect();
        (name, names)
    } else {
        let date = draft.date.trim();
        validate_date(date)?;
        (date, parameterized_case_names(&draft)?)
    };
    let input = draft.parent.trim().trim_matches('"').trim();
    if input.is_empty() {
        return Err("请选择或填写实验父目录。".into());
    }
    let parent = Path::new(input);
    if !parent.is_absolute() {
        return Err("请填写实验父目录的绝对路径。".into());
    }
    let parent = dunce::canonicalize(parent)
        .map_err(|error| format!("无法打开实验父目录 {input}：{error}"))?;
    if !parent.is_dir() {
        return Err("请选择一个已存在的实验父目录。".into());
    }

    let root = parent.join(experiment_name);
    directory_exists(&root)?;
    let mut paths = vec![root.clone()];
    let mut shared = Vec::new();
    if draft.config {
        shared.push("00_config".to_owned());
    }
    shared.push("01_raw_videos".to_owned());
    for stage in ANALYSIS_STAGES {
        shared.push(pod_output_stage_name(&root, stage)?);
    }
    for folder in &shared {
        let path = root.join(folder);
        directory_exists(&path)?;
        paths.push(path);
    }

    let mut cases = Vec::new();
    let mut case_names = Vec::with_capacity(planned_names.len());
    let mut case_rate_changes = BTreeMap::new();
    let mut resolved_custom_names = BTreeSet::new();
    for PlannedCaseName { current: mut name, legacy } in planned_names {
        let mut case = root.join(&name);
        let mut exists = directory_exists(&case)?;
        if let Some(previous) = legacy.filter(|_| !exists) {
            let previous_path = root.join(&previous);
            if directory_exists(&previous_path)? {
                name = previous;
                case = previous_path;
                exists = true;
            }
        }
        if exists && (draft.custom.is_some() || draft.prefix_a.is_some() || draft.prefix_b.is_some()) {
            let existing = dunce::canonicalize(&case)
                .map_err(|error| format!("无法读取工况目录 {}：{error}", case.display()))?;
            if let Some(existing_name) = existing.file_name().and_then(|value| value.to_str()) {
                name = existing_name.to_owned();
                case = root.join(&name);
            }
        }
        if draft.custom.is_some() {
            if !valid_custom_name(&name) || is_shared_experiment_folder(&name) {
                return Err(format!("工况目录为系统保留或无效名称：{name}"));
            }
            if !resolved_custom_names.insert(name.to_uppercase()) {
                return Err(format!("多个工况名称指向同一目录：{name}"));
            }
        }
        if draft.config {
            if let Some(input) = draft.case_sample_rates.get(&name) {
                case_rate_changes.insert(name.clone(), parse_case_rate(&name, input)?);
            }
        }
        paths.push(case.clone());
        let mut stages = Vec::new();
        for &(canonical, aliases) in STAGES {
            let stage = stage_name(&case, canonical, aliases)?.to_owned();
            paths.push(case.join(&stage));
            if cases.len() < PREVIEW_LIMIT {
                stages.push(stage);
            }
        }
        if cases.len() < PREVIEW_LIMIT {
            cases.push(CasePreview { name: name.clone(), stages });
        }
        case_names.push(name);
    }

    let case_sample_rates = if draft.config {
        read_pod_settings(&root.join("00_config/pivpod.json"))?
            .map(|settings| planned_rates(&settings,&case_names))
            .unwrap_or_default()
    } else {
        BTreeMap::new()
    };
    let preview = DirectoryPreview {
        root: root.display().to_string(),
        date: experiment_name.to_owned(),
        shared,
        cases,
        case_count: case_names.len() as u64,
        case_names,
        case_sample_rates,
        directory_count: paths.len(),
    };
    Ok(Plan {
        parent,
        preview,
        paths,
        case_rate_changes,
    })
}

fn require_directory(path: &Path) -> Result<(), String> {
    if directory_exists(path)? {
        Ok(())
    } else {
        Err(format!("父目录已不可用：{}", path.display()))
    }
}

fn create_directory(path: &Path, selected_parent: &Path) -> Result<bool, String> {
    let relative_parent = path
        .parent()
        .and_then(|parent| parent.strip_prefix(selected_parent).ok())
        .ok_or_else(|| "目标目录不属于实验父目录。".to_string())?;
    let mut checked = selected_parent.to_path_buf();
    require_directory(&checked)?;
    for segment in relative_parent {
        checked.push(segment);
        require_directory(&checked)?;
    }
    if directory_exists(path)? {
        return Ok(false);
    }
    match fs::create_dir(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if directory_exists(path)? {
                Ok(false)
            } else {
                Err(format!("目标目录在生成期间发生变化：{}", path.display()))
            }
        }
        Err(error) => Err(format!("无法创建目录 {}：{error}", path.display())),
    }
}

fn generate(draft: ExperimentDraft) -> Result<GenerationResult, String> {
    let config = draft.config;
    let Plan {
        parent,
        mut preview,
        paths,
        case_rate_changes,
    } = build_plan(draft)?;
    let mut created = 0;
    let mut existing = 0;
    for path in paths {
        match create_directory(&path, &parent) {
            Ok(true) => created += 1,
            Ok(false) => existing += 1,
            Err(error) if created > 0 => {
                return Err(format!(
                    "{error}。本次已新建 {created} 个目录；排除问题后可重试。"
                ))
            }
            Err(error) => return Err(error),
        }
    }
    let pod_settings_status = if config {
        let folder = parent.join(&preview.date).join("00_config");
        let (status, settings) = save_pod_settings(&folder, CaseRate::Velocity, case_rate_changes)?;
        preview.case_sample_rates = planned_rates(&settings, &preview.case_names);
        Some(status)
    } else {
        None
    };
    Ok(GenerationResult {
        preview,
        created,
        existing,
        pod_settings_status,
    })
}

fn parse_case_rate(case: &str, value: &str) -> Result<Option<f64>, String> {
    parse_optional_rate(value)
        .ok_or_else(|| format!("{case} 的速度场采样率须为有限正数，或留空。"))
}

fn parse_optional_rate(value: &str) -> Option<Option<f64>> {
    let value = value.trim();
    if value.is_empty() {
        return Some(None);
    }
    value.parse::<f64>().ok()
        .filter(|rate| rate.is_finite() && *rate > 0.0)
        .map(Some)
}

fn planned_rates(settings: &PodSettings, names: &[String]) -> BTreeMap<String, f64> {
    names.iter().filter_map(|name| {
        let rate = settings.case_settings.get(name)?.velocity_sample_rate_hz?;
        (rate.is_finite() && rate > 0.0).then(|| (name.clone(), rate))
    }).collect()
}

fn pod_file_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !is_link(&metadata) => Ok(true),
        Ok(_) => Err(format!("PIVPOD 设置路径被目录或链接占用：{}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查 {}：{error}", path.display())),
    }
}

fn read_pod_settings(path: &Path) -> Result<Option<PodSettings>, String> {
    if !pod_file_exists(path)? {
        return Ok(None);
    }
    let content = fs::read(path).map_err(|error| format!("无法读取 {}：{error}", path.display()))?;
    let json = content.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&content);
    let settings: PodSettings = serde_json::from_slice(json)
        .map_err(|error| format!("无法解析 {}：{error}", path.display()))?;
    if settings.schema_version != 1 {
        return Err(format!("无法识别 {} 的设置版本。", path.display()));
    }
    Ok(Some(settings))
}

pub(crate) fn read_case_capture_rates(root: &Path) -> Result<BTreeMap<String, f64>, String> {
    let folder = root.join("00_config");
    if !directory_exists(&folder)? {
        return Ok(BTreeMap::new());
    }
    Ok(read_pod_settings(&folder.join("pivpod.json"))?
        .into_iter()
        .flat_map(|settings| settings.case_settings)
        .filter_map(|(name, case)| {
            let rate = case.capture_fps?;
            (rate.is_finite() && rate > 0.0).then_some((name, rate))
        })
        .collect())
}

pub(crate) fn write_case_capture_rate(root: &Path, name: &str, value: &str) -> Result<Option<f64>, String> {
    let rate = parse_optional_rate(value)
        .ok_or_else(|| format!("{name} 的拍摄频率须为有限正数，或留空。"))?;
    let folder = root.join("00_config");
    if rate.is_some() {
        create_directory(&folder, root)?;
    } else if !directory_exists(&folder)? || !pod_file_exists(&folder.join("pivpod.json"))? {
        return Ok(None);
    }
    save_pod_settings(&folder, CaseRate::Capture, BTreeMap::from([(name.to_owned(), rate)]))?;
    Ok(rate)
}

fn save_pod_settings(
    folder: &Path,
    kind: CaseRate,
    changes: BTreeMap<String, Option<f64>>,
) -> Result<(PodSettingsStatus, PodSettings), String> {
    require_directory(folder)?;
    let lock_path = folder.join(".pivpod.lock");
    pod_file_exists(&lock_path)?;
    let lock = fs::OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(&lock_path).map_err(|error| format!("无法打开 PIVPOD 设置锁：{error}"))?;
    lock.lock().map_err(|error| format!("无法锁定 PIVPOD 设置：{error}"))?;
    let target = folder.join("pivpod.json");
    let previous = read_pod_settings(&target)?;
    let created = previous.is_none();
    let mut settings = previous.unwrap_or_else(|| PodSettings {
        schema_version: 1,
        case_settings: BTreeMap::new(),
        extra: BTreeMap::new(),
    });
    let mut changed = false;
    for (name, rate) in changes {
        let case = if rate.is_some() {
            settings.case_settings.entry(name.clone()).or_default()
        } else if let Some(case) = settings.case_settings.get_mut(&name) {
            case
        } else {
            continue;
        };
        let field = match kind {
            CaseRate::Velocity => &mut case.velocity_sample_rate_hz,
            CaseRate::Capture => &mut case.capture_fps,
        };
        changed |= *field != rate;
        *field = rate;
        if case.velocity_sample_rate_hz.is_none() && case.capture_fps.is_none() && case.extra.is_empty() {
            settings.case_settings.remove(&name);
        }
    }
    if !created && !changed {
        return Ok((PodSettingsStatus::Kept, settings));
    }
    let temporary = folder.join(format!(".pivpod-{:016x}.tmp", fastrand::u64(..)));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)
        .map_err(|error| format!("无法创建 {}：{error}", temporary.display()))?;
    let write_result = serde_json::to_vec_pretty(&settings)
        .map_err(io::Error::other)
        .and_then(|content| file.write_all(&content).and_then(|()| file.write_all(b"\n")));
    drop(file);
    let published = write_result.and_then(|()| {
        if created {
            publish_export(&temporary, &target)
        } else {
            fs::rename(&temporary, &target)
        }
    });
    let _ = fs::remove_file(&temporary);
    published.map_err(|error| format!("无法保存 {}：{error}", target.display()))?;
    let status = if created { PodSettingsStatus::Created } else { PodSettingsStatus::Updated };
    Ok((status, settings))
}

#[tauri::command]
pub async fn preview_experiment(draft: ExperimentDraft) -> Result<DirectoryPreview, String> {
    tauri::async_runtime::spawn_blocking(move || build_plan(draft).map(|plan| plan.preview))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn generate_experiment(draft: ExperimentDraft) -> Result<GenerationResult, String> {
    tauri::async_runtime::spawn_blocking(move || generate(draft))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn choose_experiment_directory(
    window: WebviewWindow,
    parent: String,
    picking_parent: bool,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut picker = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(if picking_parent {
                "选择实验父目录"
            } else {
                "选择当前实验目录"
            });
        let current = Path::new(parent.trim().trim_matches('"'));
        if current.is_absolute() && current.is_dir() {
            picker = picker.set_directory(current);
        }
        picker
            .blocking_pick_folder()
            .map(|entry| {
                entry
                    .into_path()
                    .map(|path| path.display().to_string())
                    .map_err(|error| error.to_string())
            })
            .transpose()
    })
    .await
    .map_err(|error| error.to_string())?
}

// Publish atomically without replacing another completed export on Windows.
pub(crate) fn publish_export(source: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileW;
        let source: Vec<_> = fs::canonicalize(source)?.as_os_str().encode_wide().chain([0]).collect();
        let parent = target.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
        let name = target.file_name().ok_or(std::io::ErrorKind::InvalidInput)?;
        let target: Vec<_> = fs::canonicalize(parent)?.join(name).as_os_str().encode_wide().chain([0]).collect();
        if unsafe { MoveFileW(source.as_ptr(), target.as_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        if source.is_file() {
            fs::hard_link(source, target)
        } else if target.symlink_metadata().is_ok() {
            Err(std::io::ErrorKind::AlreadyExists.into())
        } else {
            fs::rename(source, target)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pivlab::{job_id, JobDirectory};

    #[test]
    fn custom_layout_previews_and_generates_without_rule_parameters() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-custom-{}", job_id()?))?;
        let root = fixture.0.join("射流实验 A");
        let draft = |case_names: &str| serde_json::from_value::<ExperimentDraft>(serde_json::json!({
            "parent": fixture.0, "config": true,
            "custom": {"name": "射流实验 A", "caseNames": case_names},
            "caseSampleRates": {"对照组": "125.5"}
        }));
        for invalid in ["", "A\na", "../对照组", "A/B", "A\\B", "A:stream", "CON.txt", "COM¹", "形状.", "00_CONFIG", ".hidden"] {
            assert!(build_plan(draft(invalid)?).is_err(), "{invalid:?}");
        }
        let cases = " 对照组\r\n\r\n喷流 02\r\n";
        let plan = build_plan(draft(cases)?)?;
        assert_eq!(plan.preview.date, "射流实验 A");
        assert_eq!(plan.preview.case_names, ["对照组", "喷流 02"]);
        assert!(!root.exists());

        let result = generate(draft(cases)?)?;
        assert_eq!(result.preview.case_sample_rates.get("对照组"), Some(&125.5));
        for name in ["对照组", "喷流 02"] {
            for &(stage, _) in STAGES {
                assert!(root.join(name).join(stage).is_dir());
            }
        }
        assert_eq!(crate::conditions::case_directories(&root)?.len(), 2);
        fs::write(root.join("对照组/00_raw/sample.tif"), b"keep")?;
        assert_eq!(generate(draft(cases)?)?.created, 0);
        assert_eq!(fs::read(root.join("对照组/00_raw/sample.tif"))?, b"keep");
        Ok(())
    }

    #[test]
    fn custom_case_groups_generate_gain_prefixes_and_validate_the_final_names() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-custom-groups-{}", job_id()?))?;
        let draft = |rows| serde_json::from_value::<ExperimentDraft>(serde_json::json!({
            "parent": fixture.0, "config": true,
            "custom": {"name": "CustomTest", "caseNames": rows},
            "caseSampleRates": {"nogain_试验_r02": "125"}
        }));
        let rows = serde_json::json!([
            {"name":"试验", "repeats":"1", "gain":"gain"},
            {"name":"试验", "repeats":"2", "gain":"nogain"},
            {"name":"对照", "repeats":"1", "gain":"original"},
            {"name":"复测", "repeats":"2", "gain":"original"},
            {"name":"COM1", "repeats":"1", "gain":"gain"}
        ]);
        let expected = ["gain_试验_r01", "nogain_试验_r01", "nogain_试验_r02", "对照", "复测_r01", "复测_r02", "gain_COM1_r01"];
        assert_eq!(build_plan(draft(rows.clone())?)?.preview.case_names, expected);
        let generated = generate(draft(rows)?)?;
        assert_eq!(generated.preview.case_names, expected);
        assert_eq!(generated.preview.case_sample_rates["nogain_试验_r02"], 125.0);
        for name in expected {
            assert!(fixture.0.join("CustomTest").join(name).join("00_raw").is_dir());
        }
        let duplicate = serde_json::json!([
            {"name":"A", "repeats":"2", "gain":"both"},
            {"name":"NOGAIN_a_r02", "repeats":"1", "gain":"original"}
        ]);
        assert!(build_plan(draft(duplicate)?).is_err());
        let invalid = serde_json::json!([{"name":"A", "repeats":"0", "gain":"gain"}]);
        assert!(build_plan(draft(invalid)?).is_err());
        Ok(())
    }

    #[test]
    fn uses_typed_prefixes_for_directory_names_and_case_settings() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-prefix-{}", job_id()?))?;
        let name = "H801.00_gain_流量020.00_r01";
        let draft = |prefix: &str| serde_json::from_value::<ExperimentDraft>(serde_json::json!({
            "parent": fixture.0, "date": "261206", "prefixA": prefix, "prefixB": "流量",
            "angle": "801", "start": "20", "maximum": "20", "step": "1", "repeats": "1",
            "gain": true, "config": true, "caseSampleRates": { (name): "125" }
        }));
        for invalid in ["", "../outside", "a:b", ".hidden"] {
            assert!(build_plan(draft(invalid)?).is_err(), "{invalid:?}");
        }
        let preview = build_plan(draft(" H ")?)?.preview;
        assert_eq!(preview.case_names, [name]);
        let generated = generate(draft("H")?)?;
        assert_eq!(generated.preview.case_sample_rates.get(name), Some(&125.0));
        let root = fixture.0.join("261206");
        assert!(root.join(name).join("00_raw").is_dir());
        assert_eq!(crate::conditions::case_directories(&root)?[0].0, name);
        Ok(())
    }

    #[test]
    fn uses_exact_hundredths_and_reuses_existing_integer_case_names() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-decimal-{}", job_id()?))?;
        let draft = |first: &str, start: &str, maximum: &str, step: &str| serde_json::from_value::<ExperimentDraft>(serde_json::json!({
            "parent": fixture.0, "date": "261206", "prefixA": "H", "prefixB": "Q", "angle": first,
            "start": start, "maximum": maximum, "step": step, "repeats": "1", "gain": true,
            "config": true, "caseSampleRates": { "H008_gain_Q001_r01": "125" }
        }));
        let preview = build_plan(draft("8.25", ".1", ".30", ".1")?)?.preview;
        assert_eq!(preview.case_names, ["H008.25_gain_Q000.10_r01", "H008.25_gain_Q000.20_r01", "H008.25_gain_Q000.30_r01"]);
        for invalid in ["0.001", "-0.01", "0", "1e-1", "0.11"] {
            assert!(build_plan(draft("8.25", ".1", ".30", invalid)?).is_err(), "{invalid}");
        }

        let root = fixture.0.join("261206");
        let legacy = root.join("H008_gain_Q001_r01");
        fs::create_dir_all(legacy.join("00_raw"))?;
        fs::write(legacy.join("00_raw/sample.tiff"), b"existing frame")?;
        let generated = generate(draft("8.00", "1.00", "1.25", ".25")?)?;
        assert_eq!(generated.preview.case_names, ["H008_gain_Q001_r01", "H008.00_gain_Q001.25_r01"]);
        assert_eq!(generated.preview.case_sample_rates["H008_gain_Q001_r01"], 125.0);
        assert_eq!(fs::read(legacy.join("00_raw/sample.tiff"))?, b"existing frame");
        assert!(!root.join("H008.00_gain_Q001.00_r01").exists());
        assert_eq!(generate(draft("8.00", "1.00", "1.25", ".25")?)?.created, 0);
        Ok(())
    }

    #[test]
    fn prepares_lowercase_stages_and_edits_only_named_case_rates() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-pod-{}", job_id()?))?;
        let first = "d090_gain_v010_r01";
        let second = "d090_gain_v010_r02";
        let last = "d090_gain_v010_r16";
        let draft = |rates: &[(&str, &str)]| ExperimentDraft {
            parent: fixture.0.display().to_string(),
            custom: None,
            prefix_a: None, prefix_b: None,
            date: "261130".into(), angle: "90".into(),
            start: "10".into(), maximum: "10".into(), step: "10".into(), repeats: "16".into(),
            gain: true, nogain: false, config: true,
            case_sample_rates: rates.iter().map(|&(name, rate)| (name.into(),rate.into())).collect(),
        };
        let root = fixture.0.join("261130");
        assert!(build_plan(draft(&[(first,"0")])).is_err());
        assert!(build_plan(draft(&[(first,"inf")])).is_err());
        let preview = build_plan(draft(&[(first,"125.5")]))?.preview;
        let stages = ["00_raw", "01_pivlab", "02_tecplot", "03_result"];
        assert_eq!(preview.cases[0].stages, stages);
        for stage in ["04_pod", "05_pod_reconstruction", "06_spod"] {
            assert!(preview.shared.iter().any(|folder| folder == stage));
        }
        assert_eq!(preview.case_names.len(),16);
        assert_eq!(preview.case_names.last().map(String::as_str),Some(last));
        assert_eq!(preview.cases.len(),PREVIEW_LIMIT);
        assert!(!root.exists());
        let created = generate(draft(&[(first,"125.5"),(last,"240"),("outside","300")]))?;
        assert_eq!(created.pod_settings_status, Some(PodSettingsStatus::Created));
        let mut created_stages = fs::read_dir(root.join(first))?
            .map(|entry| entry.map(|entry| entry.file_name().to_string_lossy().into_owned()))
            .collect::<Result<Vec<_>,_>>()?;
        created_stages.sort();
        assert_eq!(created_stages, stages);
        for stage in ["04_pod", "05_pod_reconstruction", "06_spod"] {
            assert!(root.join(stage).is_dir());
        }
        let settings_path = root.join("00_config/pivpod.json");
        let original = fs::read(&settings_path)?;
        let mut settings: serde_json::Value = serde_json::from_slice(&original)?;
        assert_eq!(settings, serde_json::json!({
            "schemaVersion": 1, "caseSettings": {
                (first): {"velocitySampleRateHz":125.5},
                (last): {"velocitySampleRateHz":240.0}
            }
        }));
        assert_eq!(created.preview.case_sample_rates.get(last), Some(&240.0));
        assert!(!created.preview.case_sample_rates.contains_key(second));
        let repeated = generate(draft(&[]))?;
        assert_eq!(repeated.pod_settings_status, Some(PodSettingsStatus::Kept));
        assert_eq!(repeated.created, 0);
        assert_eq!(fs::read(&settings_path)?, original);
        settings["velocitySampleRateHz"] = serde_json::json!(80.0);
        settings["caseSettings"][first]["note"] = serde_json::json!("keep");
        settings["caseSettings"][first]["captureFps"] = serde_json::json!(250.0);
        let mut legacy_settings = b"\xef\xbb\xbf".to_vec();
        legacy_settings.extend(serde_json::to_vec(&settings)?);
        fs::write(&settings_path,legacy_settings)?;
        let edited = generate(draft(&[(first,""),(second,"100")]))?;
        assert_eq!(edited.pod_settings_status, Some(PodSettingsStatus::Updated));
        assert_eq!(edited.preview.case_sample_rates, BTreeMap::from([(second.into(),100.0),(last.into(),240.0)]));
        let settings: serde_json::Value = serde_json::from_slice(&fs::read(&settings_path)?)?;
        assert_eq!(settings["velocitySampleRateHz"],80.0);
        assert_eq!(settings["caseSettings"][first],serde_json::json!({"note":"keep","captureFps":250.0}));
        assert_eq!(settings["caseSettings"][second]["velocitySampleRateHz"],100.0);

        let mut without = draft(&[]);
        without.date = "261201".into();
        without.config = false;
        assert_eq!(generate(without)?.pod_settings_status,None);
        assert!(!fixture.0.join("261201/00_config").exists());
        let legacy = fixture.0.join("legacy");
        fs::create_dir(&legacy)?;
        let reconstruction = "05_POD_reconstruction";
        let spod = "06_SPOD";
        for stage in [LEGACY_POD_STAGE, reconstruction, spod] {
            fs::create_dir(legacy.join(stage))?;
            fs::write(legacy.join(stage).join("run_info.json"), b"prior result")?;
        }
        assert_eq!(pod_stage_name(&legacy)?,LEGACY_POD_STAGE);
        assert_eq!(pod_output_stage_name(&legacy, RECONSTRUCTION_STAGE)?, reconstruction);
        assert_eq!(pod_output_stage_name(&legacy, SPOD_STAGE)?, spod);
        Ok(())
    }
}
