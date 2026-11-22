use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::{experiment::{directory_exists, is_link}, piv_checkpoint::validate_id};

const VARIABLES: &str = r#"VARIABLES = "x", "y", "u", "v", "isNaN", "vorticity", "magnitude", "divergence", "Q_criterion", "shear_rate", "simple_strain", "vector_direction", "correlation_map", "uncertainty_map""#;
pub(crate) const MARKER: &str = ".jasmine-piv-export";
const ENGINE_RECORD: &str = ".jasmine-piv-engine.json";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Engine {
    Python,
    Matlab,
}

impl Engine {
    pub(crate) fn from_python(python: bool) -> Self {
        if python { Self::Python } else { Self::Matlab }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) struct RunEngines {
    pub(crate) preprocessing: Engine,
    pub(crate) vectors: Engine,
}

#[derive(Deserialize, Serialize)]
struct EngineRecord {
    id: String,
    #[serde(flatten)]
    engines: RunEngines,
}

pub(crate) fn read_engines(folder: &Path, id: &str) -> Option<RunEngines> {
    let path = folder.join(ENGINE_RECORD);
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || is_link(&metadata) || metadata.len() > 1024 { return None; }
    let record: EngineRecord = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (record.id == id).then_some(record.engines)
}

pub(crate) fn nested_id(path: &Path) -> Option<&str> {
    let id = path.file_name()?.to_str()?.strip_prefix("PIVlab_")?;
    validate_id(id).ok()?;
    Some(id)
}

pub(crate) fn published_marker(folder: &Path) -> Result<Option<(String, SystemTime)>, String> {
    let path = folder.join(MARKER);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !metadata.is_file() || is_link(&metadata) || metadata.len() != 32 {
        return Err(format!("无法验证 DAT 批次发布标记：{}", path.display()));
    }
    let id = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    validate_id(&id)?;
    if nested_id(folder).is_some_and(|nested| nested != id) {
        return Err(format!("DAT 发布标记与批次目录不一致：{}", folder.display()));
    }
    Ok(Some((id, metadata.modified().unwrap_or(UNIX_EPOCH))))
}

pub(crate) fn frame_number(path: &Path) -> Option<usize> {
    let digits = path.file_stem()?.to_str()?.strip_prefix("PIVlab_")?;
    let number = digits.parse::<usize>().ok()?;
    (number > 0 && digits == format!("{number:04}")).then_some(number)
}

pub(crate) fn reset_files(stage: &Path) -> Result<Vec<(PathBuf, Vec<PathBuf>)>, String> {
    if !directory_exists(stage)? { return Ok(Vec::new()); }
    let mut folders = vec![stage.to_path_buf()];
    for entry in fs::read_dir(stage).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.file_name().to_str().and_then(|name| name.strip_prefix("PIVlab_"))
            .is_some_and(|id| crate::piv_checkpoint::validate_id(id).is_ok()) && directory_exists(&entry.path())?
        {
            folders.push(entry.path());
        }
    }
    let mut targets = Vec::new();
    for folder in folders {
        let marker = folder.join(MARKER);
        let metadata = match fs::symlink_metadata(&marker) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        if !metadata.is_file() || is_link(&metadata) || metadata.len() != 32 {
            return Err(format!("无法核实 DAT 批次归属：{}", folder.display()));
        }
        let id = fs::read_to_string(&marker).map_err(|error| error.to_string())?;
        crate::piv_checkpoint::validate_id(&id)?;
        if folder != stage && folder.file_name().is_none_or(|name| name != format!("PIVlab_{id}").as_str()) {
            return Err(format!("DAT 批次标记和目录不一致：{}", folder.display()));
        }
        let mut files = Vec::new();
        for entry in fs::read_dir(&folder).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue; };
            let index = name.strip_prefix("PIVlab_").and_then(|name| name.strip_suffix(".dat"))
                .and_then(|digits| digits.parse::<usize>().ok());
            if index.is_some_and(|index| index > 0 && name == frame_file(index)) {
                let metadata = fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
                if !metadata.is_file() || is_link(&metadata) {
                    return Err(format!("拒绝清理异常的 DAT 路径：{}", entry.path().display()));
                }
                files.push(entry.path());
            }
        }
        let engines = folder.join(ENGINE_RECORD);
        match fs::symlink_metadata(&engines) {
            Ok(metadata) if metadata.is_file() && !is_link(&metadata) => files.push(engines),
            Ok(_) => return Err(format!("拒绝清理异常的运行引擎记录：{}", engines.display())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.to_string()),
        }
        files.push(marker);
        targets.push((folder, files));
    }
    Ok(targets)
}

struct Grid {
    columns: usize,
    rows: usize,
    x: Vec<f32>,
    y: Vec<f32>,
}

impl Grid {
    fn read(directory: &Path) -> Result<Self, String> {
        let data = fs::read(directory.join("dat-grid.bin")).map_err(|error| format!("读取 DAT 网格失败：{error}"))?;
        let invalid = || "DAT 网格尺寸或坐标无效。".to_owned();
        if data.len() < 8 { return Err(invalid()); }
        let columns = u32::from_le_bytes(data[..4].try_into().unwrap()) as usize;
        let rows = u32::from_le_bytes(data[4..8].try_into().unwrap()) as usize;
        let points = columns.checked_mul(rows).filter(|&points| points > 0 && points <= 2_000_000)
            .ok_or_else(invalid)?;
        if data.len() != 8 + points * 8 { return Err(invalid()); }
        let x = floats(&data[8..8 + points * 4]);
        let y = floats(&data[8 + points * 4..]);
        if x.iter().zip(&y).enumerate().any(|(index, (&px, &py))|
            !px.is_finite() || !py.is_finite() || px != x[index % columns] || py != y[index / columns * columns])
            || x[..columns].windows(2).any(|p| p[0] >= p[1])
            || (1..rows).any(|row| y[(row - 1) * columns] >= y[row * columns])
        {
            return Err(invalid());
        }
        Ok(Self { columns, rows, x, y })
    }

    fn gradient(&self, values: &[f32], index: usize) -> (f64, f64) {
        let column = index % self.columns;
        let row = index / self.columns;
        let difference = |coords: &[f32], before: usize, after: usize| {
            if before == after { 0.0 }
            else { (f64::from(values[after]) - f64::from(values[before])) / f64::from(coords[after] - coords[before]) }
        };
        let left = index - usize::from(column > 0);
        let right = index + usize::from(column + 1 < self.columns);
        let top = index - self.columns * usize::from(row > 0);
        let bottom = index + self.columns * usize::from(row + 1 < self.rows);
        (difference(&self.x, left, right), difference(&self.y, top, bottom))
    }
}

fn floats(bytes: &[u8]) -> Vec<f32> {
    bytes.chunks_exact(4).map(|value| f32::from_le_bytes(value.try_into().unwrap())).collect()
}

fn finite(value: f64) -> f32 {
    let single = value as f32;
    if single.is_finite() { single } else { 0.0 }
}

fn write_frame(mut output: impl Write, grid: &Grid, vectors: &[f32], derivative: Option<&[f32]>, frame: usize, names: [&str; 2]) -> io::Result<()> {
    let points = grid.x.len();
    let (u, rest) = vectors.split_at(points);
    let (v, rest) = rest.split_at(points);
    let (correlation, uncertainty) = rest.split_at(points);
    let (derivative_u, derivative_v) = derivative.map_or((u, v), |values| values.split_at(points));
    let [a, b] = names.map(|name| name.replace(['\r', '\n'], " "));
    writeln!(output, "# Jasmine White, PIVlab-compatible Tecplot output")?;
    writeln!(output, "# FRAME: {frame}, filenames: A: {a} & B: {b}, conversion factor xy (px -> m): 1, conversion factor uv (px/frame -> m/s): 1")?;
    writeln!(output, "# x [px] y [px] u [px/frame] v [px/frame] isNaN [-] vorticity [1/frame] magnitude [px/frame] divergence [1/frame] Q_criterion [1/frame^2] shear_rate [1/frame] simple_strain [1/frame] vector_direction [degrees] correlation_map [-] uncertainty_map [px/frame]")?;
    writeln!(output, "TITLE = \"PIVlab frame: {frame}\"")?;
    writeln!(output, "{VARIABLES}")?;
    writeln!(output, "ZONE I={}, J={}, K=1, F=POINT, T=\"{frame}\"", grid.columns, grid.rows)?;
    for index in 0..points {
        let ux0 = f64::from(u[index]);
        let vy0 = f64::from(v[index]);
        let invalid = !ux0.is_finite() || !vy0.is_finite();
        let (ux, uy) = grid.gradient(derivative_u, index);
        let (vx, vy) = grid.gradient(derivative_v, index);
        // PIVlab negates curl in image coordinates and uses zero for unavailable values.
        let vorticity = uy - vx;
        let divergence = ux + vy;
        let symmetric = uy + vx;
        let stretch = ux * ux + vy * vy;
        let q = 0.5 * (0.5 * vorticity * vorticity - stretch - 0.5 * symmetric * symmetric);
        let shear = (2.0 * stretch + symmetric * symmetric).sqrt();
        let [px, py] = [grid.x[index], grid.y[index]];
        let [speed_u, speed_v, magnitude, direction] = if invalid {
            [0.0; 4]
        } else {
            [u[index], v[index], finite(ux0.hypot(vy0)), finite(vy0.atan2(ux0).to_degrees())]
        };
        writeln!(output, "{px} {py} {speed_u} {speed_v} {} {} {magnitude} {} {} {} {} {direction} {} {}",
            u8::from(invalid), finite(vorticity), finite(divergence), finite(q), finite(shear),
            finite(ux - vy), finite(f64::from(correlation[index])), finite(f64::from(uncertainty[index])))?;
    }
    output.flush()
}

fn frame_file(frame: usize) -> String { format!("PIVlab_{frame:04}.dat") }

fn write_pair(job: &Path, path: &Path, grid: &Grid, frame: usize, names: [&str; 2]) -> Result<(), String> {
    let bytes = fs::read(job.join(format!("dat-{frame:08}.bin")))
        .map_err(|error| format!("无法读取第 {frame} 对矢量：{error}"))?;
    if bytes.len() != grid.x.len() * 16 {
        return Err(format!("第 {frame} 对矢量的 DAT 数据不完整。"));
    }
    let values = floats(&bytes);
    let derivatives = match fs::read(job.join(format!("derivative-{frame:08}.bin"))) {
        Ok(bytes) if bytes.len() == grid.x.len() * 8 => Some(floats(&bytes)),
        Ok(_) => return Err(format!("第 {frame} 对矢量的导数数据不完整。")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("无法读取第 {frame} 对矢量的导数数据：{error}")),
    };
    let pending = path.with_extension("writing");
    File::create(&pending)
        .and_then(|file| write_frame(BufWriter::new(file), grid, &values, derivatives.as_deref(), frame, names))
        .and_then(|()| fs::rename(pending, path))
        .map_err(|error| format!("第 {frame} 个 DAT 导出失败：{error}"))
}

fn committed_file(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !is_link(&metadata) && metadata.len() > 0 => Ok(true),
        Ok(_) => Err(format!("DAT 文件无效：{}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

fn published(stage: &Path, alternate: &Path, id: &str, pairs: usize) -> Result<Option<PathBuf>, String> {
    for path in [stage, alternate] {
        if !directory_exists(path)? { continue; }
        let marker = path.join(MARKER);
        if !committed_file(&marker)? || fs::read_to_string(marker).map_err(|error| error.to_string())? != id {
            continue;
        }
        for frame in 1..=pairs {
            if !committed_file(&path.join(frame_file(frame)))? {
                return Err(format!("已导出的第 {frame} 个 DAT 缺失：{}", path.display()));
            }
        }
        return Ok(Some(path.to_path_buf()));
    }
    Ok(None)
}

/// A private directory holds committed files while exporting. Tecplot only sees the
/// batch after the directory is renamed into the selected output location.
pub(crate) fn export(
    job: &Path, stage: &Path, id: &str, names: &[String], stride: usize, pause: Option<&Path>,
    engines: RunEngines, mut report: impl FnMut(usize, usize),
) -> Result<Option<PathBuf>, String> {
    let pairs = (names.len() - 2) / stride + 1;
    let alternate = stage.join(format!("PIVlab_{id}"));
    if let Some(path) = published(stage, &alternate, id, pairs)? {
        report(pairs, pairs);
        return Ok(Some(path));
    }
    let grid = Grid::read(job)?;
    let staging = job.join("export-dat");
    if !directory_exists(&staging)? { fs::create_dir(&staging).map_err(|error| error.to_string())?; }
    let mut last_report = Instant::now();
    let mut completed = 0;
    let mut generated = false;
    for frame in 1..=pairs {
        let file = staging.join(frame_file(frame));
        if !committed_file(&file)? {
            if !generated {
                report(completed, pairs);
                generated = true;
            }
            if pause.is_some_and(Path::is_file) {
                report(completed, pairs);
                return Ok(None);
            }
            let left = (frame - 1) * stride;
            write_pair(job, &file, &grid, frame, [&names[left], &names[left + 1]])?;
        }
        completed = frame;
        if last_report.elapsed() >= Duration::from_millis(200) {
            report(completed, pairs);
            last_report = Instant::now();
        }
    }
    if pause.is_some_and(Path::is_file) {
        report(completed, pairs);
        return Ok(None);
    }
    let record = EngineRecord { id: id.to_owned(), engines };
    let record_path = staging.join(ENGINE_RECORD);
    match fs::symlink_metadata(&record_path) {
        Ok(metadata) if metadata.is_file() && !is_link(&metadata) => (),
        Ok(_) => return Err(format!("运行引擎记录路径异常：{}", record_path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error.to_string()),
    }
    let record = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
    fs::write(record_path, record).map_err(|error| error.to_string())?;
    fs::write(staging.join(MARKER), id).map_err(|error| error.to_string())?;
    let analysis = job.parent().ok_or("无法定位 DAT 导出锁。")?;
    let lock = OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(analysis.join("dat-export.lock")).map_err(|error| error.to_string())?;
    lock.lock().map_err(|error| format!("无法取得 DAT 发布锁：{error}"))?;
    let exists = directory_exists(stage)?;
    let occupied = exists && fs::read_dir(stage).map_err(|error| error.to_string())?.next().is_some();
    let target = if occupied { &alternate } else { stage };
    if occupied && directory_exists(target)? {
        return Err(format!("DAT 批次目录已存在：{}", target.display()));
    }
    if exists && !occupied {
        // remove_dir accepts only an empty directory, so a concurrent write cannot be overwritten.
        fs::remove_dir(stage).map_err(|error| error.to_string())?;
    }
    if let Err(error) = fs::rename(&staging, target) {
        if exists && !occupied { let _ = fs::create_dir(stage); }
        return Err(format!("无法提交 DAT 到 {}：{error}", target.display()));
    }
    report(pairs, pairs);
    Ok(Some(target.to_path_buf()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pivlab::{job_id, JobDirectory};

    #[test]
    fn publishes_engine_record_with_dat_and_includes_it_in_reset() -> Result<(), Box<dyn std::error::Error>> {
        let id = crate::piv_checkpoint::batch_id(None)?;
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-dat-engines-{}", job_id()?))?;
        let job = fixture.0.join("job");
        let output = fixture.0.join("02_tecplot");
        fs::create_dir(&job)?;
        let grid = [1u32, 1, 0, 0].into_iter().flat_map(u32::to_le_bytes).collect::<Vec<_>>();
        fs::write(job.join("dat-grid.bin"), grid)?;
        fs::write(job.join("dat-00000001.bin"), [0; 16])?;

        let engines = RunEngines { preprocessing: Engine::Matlab, vectors: Engine::Python };
        let published = export(&job, &output, &id, &["a.tif".into(), "b.tif".into()], 1, None, engines, |_, _| {})?;
        assert_eq!(published.as_ref(), Some(&output));
        assert_eq!(published_marker(&output)?.map(|(key, _)| key), Some(id.clone()));
        let record = output.join(ENGINE_RECORD);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&fs::read(&record)?)?,
            serde_json::json!({ "id": id, "preprocessing": "matlab", "vectors": "python" }));
        let targets = reset_files(&output)?;
        assert!(targets.iter().any(|(folder, files)| folder == &output && files.contains(&record)));
        Ok(())
    }
}
