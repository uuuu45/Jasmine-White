use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    path::{Component, Path, PathBuf},
};
use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

use crate::{
    builtin_python,
    conditions::{blocking, extension, is_raw_image, RawSourcePointer, RAW_SOURCE_FILE},
    experiment::{directory_exists, is_link, write_case_capture_rate, STAGES},
    toolchain::hidden_command,
};

const MASK_CONVERTER_PY: &str = r#"
import json, os, sys, tempfile
from pathlib import Path
from uuid import uuid4
import hdf5storage, numpy as np, scipy.io as sio

mask_src = Path(sys.argv[1])
out_dir = Path(sys.argv[2])
width = int(sys.argv[3])
height = int(sys.argv[4])
sample_img = sys.argv[5]

with mask_src.open('rb') as fh:
    head = fh.read(20)
if head.startswith(b'MATLAB 7.3 MAT-file') or head[:4] == b'\x89HDF':
    raw = hdf5storage.loadmat(str(mask_src))
else:
    raw = sio.loadmat(str(mask_src))

frames = raw.get('masks_in_frame')
if frames is None:
    raise ValueError('所选 MAT 文件不包含 masks_in_frame 字段。')

rows = []
if isinstance(frames, np.ndarray) and frames.size:
    first = frames.flat[0]
    if isinstance(first, np.ndarray) and first.ndim == 2 and first.shape[1] >= 2:
        for r in range(first.shape[0]):
            kind_raw = first[r, 0]
            kind = str(np.asarray(kind_raw).ravel()[0]) if np.asarray(kind_raw).size else ''
            pts = np.asarray(first[r, 1], dtype=float)
            if not pts.size or not np.isfinite(pts).all():
                continue
            if kind.endswith('_rectangle'):
                vals = pts.ravel()
                if vals.size != 4 or vals[2] <= 0 or vals[3] <= 0:
                    continue
                pts = vals.reshape(1, 4)
            color = np.asarray(first[r, 2], dtype=float) if first.shape[1] > 2 and np.asarray(first[r, 2]).size == 3 else np.array([[0.2422, 0.1504, 0.6603]])
            label = str(np.asarray(first[r, 3]).ravel()[0]) if first.shape[1] > 3 and np.asarray(first[r, 3]).size else ''
            uid = str(np.asarray(first[r, 4]).ravel()[0]) if first.shape[1] > 4 and np.asarray(first[r, 4]).size else f'tp{uuid4().hex}'
            rows.append((kind, pts, color.reshape(1, 3), label, uid))

records = np.empty((len(rows), 5), dtype=object)
for idx, row in enumerate(rows):
    records[idx] = row

out_frames = np.empty((1, 1), dtype=object)
out_frames.flat[0] = records

roi_raw = raw.get('roirect')
roi_arr = np.empty((0, 0))
proj_roi = None
if roi_raw is not None:
    rv = np.asarray(roi_raw, dtype=float).ravel()
    if rv.size == 4 and np.isfinite(rv).all() and rv[2] > 0 and rv[3] > 0:
        roi_arr = rv.reshape(1, 4)
        left = max(0, int(round(rv[0])) - 1)
        top = max(0, int(round(rv[1])) - 1)
        right = min(width - 1, left + int(round(rv[2])))
        bottom = min(height - 1, top + int(round(rv[3])))
        if right > left and bottom > top:
            proj_roi = [left, top, right, bottom]

out_dir.mkdir(parents=True, exist_ok=True)
mat_path = out_dir / 'roi_mask.mat'
fd, tmp_mat = tempfile.mkstemp(prefix='.roi-', suffix='.mat', dir=out_dir)
os.close(fd)
try:
    hdf5storage.savemat(tmp_mat, {
        'masks_in_frame': out_frames,
        'roirect': roi_arr,
        'expected_image_size': np.array([[float(height), float(width)]], dtype=float),
    }, appendmat=False, fmt='7.3', store_python_metadata=False, truncate_existing=True)
    os.replace(tmp_mat, mat_path)
finally:
    if os.path.exists(tmp_mat):
        os.unlink(tmp_mat)

# Also write a compatible piv_mask_project.json so the interactive ROI/Mask editor can open it.
polygons = []
for kind, pts, _, _, _ in rows:
    if kind.endswith('_rectangle'):
        x, y, w, h = pts.ravel()
        x0 = max(0.0, min(width - 1.0, x - 0.5))
        y0 = max(0.0, min(height - 1.0, y - 0.5))
        x1 = max(0.0, min(width - 1.0, x + w - 0.5))
        y1 = max(0.0, min(height - 1.0, y + h - 0.5))
        if x1 - x0 > 0.5 and y1 - y0 > 0.5:
            polygons.append({'kind': 'exclude', 'points': [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], 'fixed_vertices': []})
    elif kind in ('ROI_object_polygon', 'ROI_object_freehand', 'ROI_object_external'):
        p2 = pts.reshape(-1, 2)
        if len(p2) >= 3:
            clipped = [[float(max(0.0, min(width - 1.0, p[0] - 0.5))), float(max(0.0, min(height - 1.0, p[1] - 0.5)))] for p in p2]
            polygons.append({'kind': 'exclude', 'points': clipped, 'fixed_vertices': []})

proj = {
    'version': 5,
    'width': width,
    'height': height,
    'image_path': sample_img,
    'polygons': polygons,
    'safety_px': 0,
    'validation_path': '',
    'sequence_note': f'Imported from {mask_src.name}',
    'roi': proj_roi,
    'mask_semantics': {'0': 'valid', '255': 'excluded'},
}
proj_path = out_dir / 'piv_mask_project.json'
fd2, tmp_proj = tempfile.mkstemp(prefix='.proj-', suffix='.json', dir=out_dir)
try:
    with os.fdopen(fd2, 'w', encoding='utf-8') as fh:
        json.dump(proj, fh, ensure_ascii=False, indent=2)
    os.replace(tmp_proj, proj_path)
finally:
    if os.path.exists(tmp_proj):
        os.unlink(tmp_proj)

print(json.dumps({'path': str(mat_path), 'keptObjects': len(rows)}))
"#;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedExternalCase {
    pub name: String,
    pub raw_path: String,
    pub frames: usize,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub capture_fps: Option<f64>,
    pub formats: BTreeSet<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalDatasetPreview {
    pub source_root: String,
    pub suggested_name: String,
    pub cases: Vec<ScannedExternalCase>,
    pub detected_masks: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCaseSpec {
    pub name: String,
    pub raw_path: String,
    pub capture_fps: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportExternalRequest {
    pub target_parent: String,
    pub workspace_name: String,
    pub cases: Vec<ImportCaseSpec>,
    pub mask_source: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportExternalResult {
    pub root: String,
    pub date: String,
    pub imported_cases: usize,
    pub mask_converted_path: Option<String>,
    pub mask_objects: Option<usize>,
    pub capture_rates_saved: usize,
}

fn parse_pco_rec_fps(directory: &Path) -> Option<f64> {
    let entries = fs::read_dir(directory).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if extension(&path) != "rec" {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else { continue; };
        if !meta.is_file() || is_link(&meta) || meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else { continue; };
        for line in text.lines() {
            let lower = line.to_ascii_lowercase();
            if lower.contains("framerate") && lower.contains("fps") {
                if let Some((_, rhs)) = line.split_once(':') {
                    for token in rhs.split_whitespace() {
                        if let Ok(fps) = token.parse::<f64>() {
                            if fps.is_finite() && fps > 0.0 && fps <= 10_000_000.0 {
                                return Some(fps);
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn scan_image_dir(dir: &Path) -> Result<(usize, BTreeSet<String>, Option<PathBuf>), String> {
    let mut frames = 0usize;
    let mut formats = BTreeSet::new();
    let mut first: Option<PathBuf> = None;
    for entry in fs::read_dir(dir).map_err(|error| format!("无法读取 {}：{error}", dir.display()))? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue; };
        if !meta.is_file() || is_link(&meta) {
            continue;
        }
        let ext = extension(&path);
        if is_raw_image(&ext) {
            frames += 1;
            formats.insert(ext.to_ascii_uppercase());
            if first.as_ref().is_none_or(|current| path.file_name() < current.file_name()) {
                first = Some(path);
            }
        }
    }
    Ok((frames, formats, first))
}

fn find_case_raw_dir(case_dir: &Path) -> Result<(PathBuf, usize, BTreeSet<String>, Option<PathBuf>), String> {
    let (direct_frames, direct_formats, direct_first) = scan_image_dir(case_dir)?;
    if direct_frames > 0 {
        return Ok((case_dir.to_path_buf(), direct_frames, direct_formats, direct_first));
    }
    let priority = ["00_raw", "pic", "raw", "images", "img", "frames"];
    let mut subdirs = Vec::new();
    for entry in fs::read_dir(case_dir).map_err(|error| format!("无法读取 {}：{error}", case_dir.display()))? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue; };
        if !meta.is_dir() || is_link(&meta) {
            continue;
        }
        let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if lower.starts_with('.') || matches!(lower.as_str(), "tecplot" | "02_tecplot" | "03_result" | "01_pivlab" | "pivlab") {
            continue;
        }
        let rank = priority.iter().position(|&p| p == lower).unwrap_or(priority.len());
        subdirs.push((rank, lower, path));
    }
    subdirs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut fallback: Option<PathBuf> = None;
    for (rank, _, dir) in subdirs {
        let (frames, formats, first) = scan_image_dir(&dir)?;
        if frames > 0 {
            return Ok((dir, frames, formats, first));
        }
        if fallback.is_none() && rank < priority.len() {
            fallback = Some(dir);
        }
    }
    Ok((fallback.unwrap_or_else(|| case_dir.to_path_buf()), 0, BTreeSet::new(), None))
}

fn scan_mask_candidates(root: &Path) -> Vec<String> {
    let mut masks = Vec::new();
    let mut inspect = |dir: &Path| {
        let Ok(entries) = fs::read_dir(dir) else { return; };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue; };
            if !meta.is_file() || is_link(&meta) {
                continue;
            }
            if extension(&path) == "mat" {
                let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if lower.contains("mask") || lower.contains("roi") {
                    masks.push(path.display().to_string());
                }
            }
        }
    };
    inspect(root);
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir() && !is_link(&meta)) {
                inspect(&path);
            }
        }
    }
    masks.sort();
    masks.dedup();
    masks
}

fn validate_single_name(value: &str, label: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('.') {
        return Err(format!("{label}不能为空，且不能以点开头。"));
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(part)), None) if part == trimmed => Ok(trimmed.to_owned()),
        _ => Err(format!("{label}包含无效路径字符：{trimmed}")),
    }
}

#[tauri::command]
pub async fn choose_mask_file(window: WebviewWindow, initial: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut picker = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择已有 PIVlab Mask 文件 (.mat)")
            .add_filter("MATLAB Mask 文件", &["mat"]);
        let current = Path::new(initial.trim().trim_matches('"'));
        let dir = if current.is_file() { current.parent() } else if current.is_dir() { Some(current) } else { None };
        if let Some(dir) = dir {
            picker = picker.set_directory(dir);
        }
        Ok(picker.blocking_pick_file().and_then(|file| file.into_path().ok()).map(|path| path.display().to_string()))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn scan_external_dataset_sync(source_root: &str) -> Result<ExternalDatasetPreview, String> {
    let raw = Path::new(source_root.trim().trim_matches('"').trim());
    if !raw.is_absolute() {
        return Err("请填写源数据目录的绝对路径。".into());
    }
    let root = dunce::canonicalize(raw)
        .map_err(|error| format!("无法访问源目录 {}：{error}", raw.display()))?;
    if !directory_exists(&root)? {
        return Err(format!("源目录不存在或不是普通目录：{}", root.display()));
    }
    let root_name = root.file_name().and_then(|n| n.to_str()).unwrap_or("dataset").to_owned();
    let suggested_name = format!("{root_name}_work");
    let detected_masks = scan_mask_candidates(&root);

    let (direct_frames, direct_formats, direct_first) = scan_image_dir(&root)?;
    let mut cases = Vec::new();
    if direct_frames > 0 {
        let dims = direct_first.as_deref().and_then(|p| image::image_dimensions(p).ok());
        cases.push(ScannedExternalCase {
            name: root_name,
            raw_path: root.display().to_string(),
            frames: direct_frames,
            width: dims.map(|d| d.0),
            height: dims.map(|d| d.1),
            capture_fps: parse_pco_rec_fps(&root),
            formats: direct_formats,
        });
    } else {
        let mut children = Vec::new();
        for entry in fs::read_dir(&root).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else { continue; };
            if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir() && !is_link(&meta)) {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if lower.starts_with('.') || matches!(lower.as_str(), "pivlab" | "00_config" | "01_raw_videos" | "02_tecplot_videos" | "03_preprocessed_videos" | "05_archive") {
                continue;
            }
            children.push((name, path));
        }
        children.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, path) in children {
            let (raw_dir, frames, formats, first) = find_case_raw_dir(&path)?;
            let dims = first.as_deref().and_then(|p| image::image_dimensions(p).ok());
            let fps = parse_pco_rec_fps(&raw_dir).or_else(|| parse_pco_rec_fps(&path));
            cases.push(ScannedExternalCase {
                name,
                raw_path: raw_dir.display().to_string(),
                frames,
                width: dims.map(|d| d.0),
                height: dims.map(|d| d.1),
                capture_fps: fps,
                formats,
            });
        }
    }
    Ok(ExternalDatasetPreview {
        source_root: root.display().to_string(),
        suggested_name,
        cases,
        detected_masks,
    })
}

#[tauri::command]
pub async fn scan_external_dataset(source_root: String) -> Result<ExternalDatasetPreview, String> {
    blocking(move || scan_external_dataset_sync(&source_root)).await
}

fn convert_mask_file(mask_source: &Path, shared_dir: &Path, width: u32, height: u32, sample_image: &Path) -> Result<(String, usize), String> {
    let python = builtin_python::executable()?;
    let output = hidden_command(&python)
        .args(["-I", "-B", "-X", "utf8", "-c", MASK_CONVERTER_PY])
        .arg(mask_source)
        .arg(shared_dir)
        .arg(width.to_string())
        .arg(height.to_string())
        .arg(sample_image)
        .output()
        .map_err(|error| format!("无法启动内置 Python 转化 Mask：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(format!("Mask 文件转化失败：{}", if stderr.is_empty() { "未知错误" } else { &stderr }));
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Converted {
        path: String,
        kept_objects: usize,
    }
    let parsed: Converted = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("无法解析 Mask 转化结果：{error}"))?;
    Ok((parsed.path, parsed.kept_objects))
}

fn import_external_dataset_sync(request: ImportExternalRequest) -> Result<ImportExternalResult, String> {
    let parent_raw = Path::new(request.target_parent.trim().trim_matches('"').trim());
    if !parent_raw.is_absolute() {
        return Err("请填写工作区输出父目录的绝对路径（例如 D:\\）。".into());
    }
    let parent = dunce::canonicalize(parent_raw)
        .map_err(|error| format!("无法访问工作区输出父目录 {}：{error}", parent_raw.display()))?;
    if !directory_exists(&parent)? {
        return Err(format!("工作区输出父目录不存在：{}", parent.display()));
    }
    let workspace_name = validate_single_name(&request.workspace_name, "工作区目录名")?;
    if request.cases.is_empty() {
        return Err("请至少勾选一个包含原图的工况。".into());
    }

    let mut seen = HashSet::new();
    let mut validated_cases = Vec::new();
    let mut first_sample: Option<(u32, u32, PathBuf)> = None;
    for item in &request.cases {
        let name = validate_single_name(&item.name, "工况名")?;
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(format!("存在重复工况名：{name}"));
        }
        let raw_path = Path::new(item.raw_path.trim().trim_matches('"').trim());
        if !raw_path.is_absolute() {
            return Err(format!("工况 {name} 的原图目录不是绝对路径。"));
        }
        let resolved_raw = dunce::canonicalize(raw_path)
            .map_err(|error| format!("找不到工况 {name} 的原图目录 {}：{error}", raw_path.display()))?;
        if !directory_exists(&resolved_raw)? {
            return Err(format!("工况 {name} 的原图目录无效：{}", resolved_raw.display()));
        }
        if first_sample.is_none() {
            let (_, _, sample) = scan_image_dir(&resolved_raw)?;
            if let Some(sample_path) = sample {
                if let Ok((w, h)) = image::image_dimensions(&sample_path) {
                    first_sample = Some((w, h, sample_path));
                }
            }
        }
        validated_cases.push((name, resolved_raw, item.capture_fps));
    }

    let workspace = parent.join(&workspace_name);
    if !directory_exists(&workspace)? {
        fs::create_dir(&workspace).map_err(|error| format!("无法创建工作区目录 {}：{error}", workspace.display()))?;
    }
    let config_dir = workspace.join("00_config");
    if !directory_exists(&config_dir)? {
        fs::create_dir(&config_dir).map_err(|error| format!("无法创建配置目录：{error}"))?;
    }

    let mut capture_rates_saved = 0usize;
    for (name, resolved_raw, capture_fps) in &validated_cases {
        let case_dir = workspace.join(name);
        if !directory_exists(&case_dir)? {
            fs::create_dir(&case_dir).map_err(|error| format!("无法创建工况目录 {}：{error}", case_dir.display()))?;
        }
        for &(stage, _) in &STAGES[1..] {
            let stage_dir = case_dir.join(stage);
            if !directory_exists(&stage_dir)? {
                fs::create_dir(&stage_dir).map_err(|error| format!("无法创建阶段目录 {}：{error}", stage_dir.display()))?;
            }
        }
        let pointer = RawSourcePointer {
            version: 1,
            path: resolved_raw.display().to_string(),
            read_only: true,
        };
        let pointer_path = case_dir.join(RAW_SOURCE_FILE);
        let pending = pointer_path.with_extension("pending");
        let bytes = serde_json::to_vec_pretty(&pointer).map_err(|error| error.to_string())?;
        fs::write(&pending, bytes)
            .and_then(|()| fs::rename(&pending, &pointer_path))
            .map_err(|error| format!("无法写入工况 {name} 的只读原图挂载文件：{error}"))?;

        if let Some(fps) = capture_fps.filter(|v| v.is_finite() && *v > 0.0) {
            write_case_capture_rate(&workspace, name, &fps.to_string())?;
            capture_rates_saved += 1;
        }
    }

    let mut mask_converted_path = None;
    let mut mask_objects = None;
    if let Some(mask_text) = request.mask_source.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let mask_src = dunce::canonicalize(Path::new(mask_text.trim_matches('"')))
            .map_err(|error| format!("找不到 Mask 文件 {mask_text}：{error}"))?;
        let meta = fs::symlink_metadata(&mask_src).map_err(|error| error.to_string())?;
        if !meta.is_file() || is_link(&meta) {
            return Err("所选 Mask 路径不是普通文件。".into());
        }
        let (width, height, sample_path) = first_sample
            .ok_or("所选工况中未找到可用原图，无法获取图像尺寸以转化 Mask。")?;
        let shared_dir = config_dir.join("roi_mask_shared");
        let (path, count) = convert_mask_file(&mask_src, &shared_dir, width, height, &sample_path)?;
        mask_converted_path = Some(path);
        mask_objects = Some(count);
    }

    Ok(ImportExternalResult {
        root: workspace.display().to_string(),
        date: workspace_name,
        imported_cases: validated_cases.len(),
        mask_converted_path,
        mask_objects,
        capture_rates_saved,
    })
}

#[tauri::command]
pub async fn import_external_dataset(request: ImportExternalRequest) -> Result<ImportExternalResult, String> {
    blocking(move || import_external_dataset_sync(request)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        conditions::{case_directory, image_names, raw_directory},
        pivlab::{job_id, JobDirectory},
    };

    #[test]
    fn scans_and_mounts_external_raw_without_copying_or_touching_source() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-import-{}", job_id()?))?;
        let src = fixture.0.join("M2_src");
        let run1_pic = src.join("run1/pic");
        let run2_pic = src.join("run2/PIC");
        let pivlab = src.join("PIVLAB");
        fs::create_dir_all(&run1_pic)?;
        fs::create_dir_all(&run2_pic)?;
        fs::create_dir_all(&pivlab)?;
        fs::write(run1_pic.join("A.rec"), "Framerate / Exposure    : 1000.000 fps / 0.4 ms\n")?;
        let img = image::GrayImage::new(32, 24);
        img.save(run1_pic.join("A_0001.tif"))?;
        img.save(run1_pic.join("A_0002.tif"))?;
        img.save(run2_pic.join("A_0001.tif"))?;
        fs::write(pivlab.join("PIVlab_mask.mat"), b"dummy")?;

        let scanned = scan_external_dataset_sync(&src.display().to_string())?;
        assert_eq!(scanned.cases.len(), 2);
        assert_eq!(scanned.cases[0].name, "run1");
        assert_eq!(scanned.cases[0].frames, 2);
        assert_eq!(scanned.cases[0].width, Some(32));
        assert_eq!(scanned.cases[0].height, Some(24));
        assert_eq!(scanned.cases[0].capture_fps, Some(1000.0));
        assert_eq!(scanned.detected_masks.len(), 1);

        let target_parent = fixture.0.join("D_work");
        fs::create_dir_all(&target_parent)?;
        let imported = import_external_dataset_sync(ImportExternalRequest {
            target_parent: target_parent.display().to_string(),
            workspace_name: "M2_work".into(),
            cases: scanned.cases.into_iter().map(|c| ImportCaseSpec {
                name: c.name,
                raw_path: c.raw_path,
                capture_fps: c.capture_fps,
            }).collect(),
            mask_source: None,
        })?;
        assert_eq!(imported.imported_cases, 2);
        assert_eq!(imported.capture_rates_saved, 1);

        let ws = PathBuf::from(&imported.root);
        // Zero raw files copied into workspace; case_directory stays on D_work while raw_directory reads source.
        assert!(!ws.join("run1/00_raw").exists());
        assert!(ws.join("run1").join(RAW_SOURCE_FILE).is_file());
        assert_eq!(case_directory(&imported.root, "run1")?, dunce::canonicalize(ws.join("run1"))?);
        assert_eq!(raw_directory(&imported.root, "run1")?, dunce::canonicalize(&run1_pic)?);
        assert_eq!(image_names(&imported.root, "run1")?, vec!["A_0001.tif", "A_0002.tif"]);
        Ok(())
    }
}
