use serde_json::json;
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::Mutex,
};

use crate::{
    conditions::{case_directory, image_names, raw_directory},
    experiment::{directory_exists, is_link, stage_name, STAGES},
    mask_editor::native_geometry,
    piv_batch::{run_matlab_reporting, stage_matlab_batch, validate_matlab_summary, Progress},
    piv_checkpoint::{batch_id, lock_job},
    piv_dat::{self, Engine, RunEngines},
    pivlab::{job_id, JobDirectory, Settings},
    pivlab_calculation::{effective_calculation, Calculation},
    pivlab_config::batch_roi,
};

const CACHE_DIR: &str = "tecplot_preview";
const MAX_PAIRS: usize = 10;
pub(crate) static PREVIEW_JOB: Mutex<()> = Mutex::new(());

pub(crate) fn sample_positions(total: usize) -> Vec<usize> {
    stratified_positions(total, total.div_ceil(10).max(10))
}

pub(crate) fn preview_positions(total: usize) -> Vec<usize> {
    stratified_positions(total, MAX_PAIRS)
}

fn stratified_positions(total: usize, count: usize) -> Vec<usize> {
    let count = total.min(count);
    // Reuse the same sample for an unchanged time sequence.
    let mut rng = fastrand::Rng::with_seed(0);
    (0..count).map(|index| {
        let start = index * total / count;
        let end = (index + 1) * total / count;
        rng.usize(start..end)
    }).collect()
}

fn analysis_stage(case: &Path) -> Result<PathBuf, String> {
    Ok(case.join(stage_name(case, STAGES[1].0, STAGES[1].1)?))
}

pub(crate) fn has_cache(case: &Path) -> Result<bool, String> {
    let cache = analysis_stage(case)?.join(CACHE_DIR);
    if !directory_exists(&cache)? { return Ok(false); }
    Ok(fs::read_dir(cache).map_err(|error| error.to_string())?.any(|entry| {
        entry.is_ok_and(|entry| entry.file_name().to_string_lossy().starts_with("preview-"))
    }))
}

struct Preview {
    root: PathBuf,
    cache: PathBuf,
    destination: PathBuf,
    names: Vec<String>,
    files: Vec<PathBuf>,
    background_files: Vec<PathBuf>,
    calculation: Calculation,
    legacy: Option<Vec<u8>>,
    geometry: Option<PathBuf>,
}

impl Preview {
    fn read(root: &str, case: &str, settings: &Settings) -> Result<Self, String> {
        settings.validate()?;
        let raw = raw_directory(root, case)?;
        let folder = case_directory(root, case)?;
        let cache = analysis_stage(&folder)?.join(CACHE_DIR);
        let available = image_names(root, case)?;
        let stride = if settings.pairing == "pairwise" { 2 } else { 1 };
        if available.len() < 2 { return Err("至少需要一对原图才能生成预览 DAT。".into()); }
        let pair_count = (available.len() - 2) / stride + 1;
        let names: Vec<_> = stratified_positions(pair_count, MAX_PAIRS).into_iter()
            .flat_map(|pair| available[pair * stride..pair * stride + 2].iter().cloned())
            .collect();
        let files: Vec<_> = names.iter().map(|name| raw.join(name)).collect();
        let background_files: Vec<_> = if settings.background == "off" {
            Vec::new()
        } else {
            available.iter().map(|name| raw.join(name)).collect()
        };
        let calculation = effective_calculation(root, case)?.settings;
        let geometry = native_geometry(root, case)?;
        let legacy = if geometry.is_none() { batch_roi(root, case)? } else { None };
        let mut signature = DefaultHasher::new();
        "matlab-tecplot-preview-v2".hash(&mut signature);
        names.hash(&mut signature);
        json!([settings, &calculation]).to_string().hash(&mut signature);
        legacy.hash(&mut signature);
        if let Some(path) = &geometry {
            fs::read(path).map_err(|error| error.to_string())?.hash(&mut signature);
        }
        let sources = if background_files.is_empty() { &files } else { &background_files };
        for file in sources {
            let meta = fs::symlink_metadata(file).map_err(|error| error.to_string())?;
            if !meta.is_file() || is_link(&meta) { return Err("预览原图已移除或不是普通文件。".into()); }
            (file.file_name(), meta.len(), meta.modified().map_err(|error| error.to_string())?).hash(&mut signature);
        }
        let destination = cache.join(format!("preview-{:016x}", signature.finish()));
        Ok(Self { root: raw, cache, destination, names, files, background_files,
            calculation, legacy, geometry })
    }

    fn complete(&self) -> Result<bool, String> {
        if !directory_exists(&self.cache)? || !directory_exists(&self.destination)?
            || piv_dat::published_marker(&self.destination)?.is_none()
        {
            return Ok(false);
        }
        let pairs = self.names.len() / 2;
        Ok((1..=pairs).all(|frame| {
            fs::symlink_metadata(self.destination.join(format!("PIVlab_{frame:04}.dat")))
                .is_ok_and(|meta| meta.is_file() && !is_link(&meta) && meta.len() > 0)
        }))
    }
}

pub(crate) fn cached(root: &str, case: &str, settings: &Settings) -> Result<Option<PathBuf>, String> {
    let preview = Preview::read(root, case, settings)?;
    Ok(preview.complete()?.then_some(preview.destination))
}

pub(crate) fn generate(
    root: &str, case: &str, settings: &Settings, validate: impl Fn(&Path) -> bool, mut report: impl FnMut(Progress),
) -> Result<PathBuf, String> {
    let preview = Preview::read(root, case, settings)?;
    let stage = preview.cache.parent().ok_or("无法读取 PIVlab 阶段目录。")?;
    for path in [stage, &preview.cache] {
        if !directory_exists(path)? { fs::create_dir(path).map_err(|error| error.to_string())?; }
    }
    let _lock = lock_job(&preview.cache, true)?;
    if preview.complete().unwrap_or(false) && validate(&preview.destination) { return Ok(preview.destination); }

    let job = JobDirectory::create(&preview.cache, &format!(".work-{}", job_id()?))?;
    stage_matlab_batch(&job.0, settings, preview.legacy.as_deref(), preview.geometry.as_deref())?;
    let request = json!({
        "files": preview.files, "backgroundFiles": preview.background_files,
        "sourceDirectory": preview.root, "destination": job.0,
        "hasRoi": preview.legacy.is_some(), "nativeGeometry": preview.geometry.is_some(),
        "analysis": preview.calculation, "analysisImages": preview.names.len(), "preprocessing": settings,
        "tecplotPreview": true, "datFormat": "extended14", "streamPreprocess": true, "validationWorkers": 1,
    });
    run_matlab_reporting(&job.0, &request, &mut report)?;
    validate_matlab_summary(&job.0, preview.names.len(), 2)?;
    if Preview::read(root, case, settings)?.destination != preview.destination {
        return Err("原图或 PIV 配置在计算期间发生变化，请重新生成预览 DAT。".into());
    }
    let engines = RunEngines { preprocessing: Engine::Matlab, vectors: Engine::Matlab };
    let staged = piv_dat::export(&job.0, &job.0.join("dat"), &batch_id(None)?, &preview.names, 2,
        None, engines, piv_dat::ExportOptions { format: piv_dat::DatFormat::Extended14, ..Default::default() },
        |done, total| report(Progress::new("export", done, total)))?.ok_or("未生成预览 DAT。")?;
    if directory_exists(&preview.destination)? {
        fs::rename(&preview.destination, preview.cache.join(format!("invalid-{}", job_id()?)))
            .map_err(|error| error.to_string())?;
    }
    fs::rename(staged, &preview.destination).map_err(|error| error.to_string())?;
    Ok(preview.destination)
}

#[cfg(test)]
mod tests {
    use super::sample_positions;

    #[test]
    fn formal_preview_is_bounded_without_changing_the_export_sample() {
        let preview = super::preview_positions(3999);
        assert_eq!(preview.len(), 10);
        assert_eq!(sample_positions(3999).len(), 400);
        for (stratum, position) in preview.into_iter().enumerate() {
            assert!((stratum * 3999 / 10..(stratum + 1) * 3999 / 10).contains(&position));
        }
    }

    #[test]
    fn preview_reads_pairs_from_the_whole_sequence_without_crossing_pair_boundaries() {
        let parent = std::env::temp_dir();
        let experiment = crate::pivlab::JobDirectory::create(
            &parent, &format!("jasmine-preview-test-{}", crate::pivlab::job_id().unwrap()),
        ).unwrap();
        let case = "d090_gain_v010_r01";
        let raw = experiment.0.join(case).join("00_raw");
        std::fs::create_dir_all(&raw).unwrap();
        for frame in 0..101 {
            std::fs::write(raw.join(format!("{frame:03}.tif")), []).unwrap();
        }
        for pairing in ["adjacent", "pairwise"] {
            let settings = serde_json::from_value(serde_json::json!({
                "pairing": pairing, "background": "off", "autoContrast": false,
                "clahe": false, "claheSize": 64, "highpass": false, "highpassSize": 15,
                "wiener": false, "wienerSize": 3
            })).unwrap();
            let root = experiment.0.to_str().unwrap();
            let preview = super::Preview::read(root, case, &settings).unwrap();
            assert_eq!(preview.names.len(), 20);
            for (stratum, pair) in preview.names.chunks_exact(2).enumerate() {
                let index = |name: &str| name.strip_suffix(".tif").unwrap().parse::<usize>().unwrap();
                let first = index(&pair[0]);
                assert_eq!(index(&pair[1]), first + 1);
                if pairing == "pairwise" { assert_eq!(first % 2, 0); }
                assert_eq!(first / 10, stratum);
            }
            assert_eq!(preview.destination, super::Preview::read(root, case, &settings).unwrap().destination);
        }
    }

    #[test]
    fn formal_sampling_covers_ten_percent_of_a_full_sequence() {
        let positions = sample_positions(411);
        assert_eq!(positions.len(), 42);
        for (stratum, position) in positions.into_iter().enumerate() {
            assert!((stratum * 411 / 42..(stratum + 1) * 411 / 42).contains(&position));
        }
        assert_eq!(sample_positions(100).len(), 10);
        assert_eq!(sample_positions(101).len(), 11);
    }

    #[test]
    fn sampling_uses_every_frame_of_a_short_sequence() {
        assert!(sample_positions(0).is_empty());
        assert_eq!(sample_positions(1), [0]);
        assert_eq!(sample_positions(5), [0, 1, 2, 3, 4]);
    }
}
