use serde::Serialize;
use std::{collections::BTreeMap, fs, path::Path};

use crate::{
    conditions::{blocking, case_directories, experiment_root, extension, is_raw_image, scan_files},
    experiment::{directory_exists, is_link, stage_name, RESULTS_STAGE, STAGES},
    piv_batch::{dat_stage, SessionFiles},
    piv_dat::{frame_number, nested_id, published_marker, read_engines, Engine},
};

#[derive(Default, Serialize)]
struct Artifacts {
    files: usize,
    bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaseInventory {
    name: String,
    dat: Artifacts,
    dat_sources: Vec<DatSource>,
    images: Artifacts,
    error: Option<String>,
}

#[derive(Default, Serialize)]
struct DatSource {
    id: Option<String>,
    preprocessing: Option<Engine>,
    vectors: Option<Engine>,
}

#[derive(Serialize)]
pub(crate) struct ArchiveInventory {
    root: String,
    cases: Vec<CaseInventory>,
}

fn artifacts(
    root: &Path, accepts: impl Fn(&str) -> bool, mut visit: impl FnMut(&Path),
) -> Result<Artifacts, String> {
    let mut files = Artifacts::default();
    let mut error = None;
    scan_files(root, |path| path != root && path.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.')), |entry| {
        if !accepts(&extension(entry.path())) {
            return;
        }
        match entry.metadata() {
            Ok(metadata) => {
                files.files += 1;
                files.bytes = files.bytes.saturating_add(metadata.len());
                visit(entry.path());
            }
            Err(failure) => error = Some(format!("无法读取 {}：{failure}", entry.path().display())),
        }
    })?;
    match error {
        Some(error) => Err(error),
        None => Ok(files),
    }
}

fn regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file() && !is_link(&metadata) && metadata.len() > 0)
}

fn legacy_engines(analysis: Option<&Path>, id: &str) -> (Option<Engine>, Option<Engine>) {
    let Some(analysis) = analysis else { return (None, None); };
    let checkpoint = |engine| analysis.join(format!(".{engine}-piv-{id}"));
    let python = checkpoint("python");
    let matlab = checkpoint("matlab");
    let python_summary = directory_exists(&python).unwrap_or(false) && regular_file(&python.join("summary.json"));
    let matlab_summary = directory_exists(&matlab).unwrap_or(false) && regular_file(&matlab.join("summary.json"));
    if python_summary && matlab_summary { return (None, None); }
    if python_summary {
        // Completed Python checkpoints kept the summary and hash but discarded the preprocessing request.
        return (None, Some(Engine::Python));
    }
    if matlab_summary && regular_file(&matlab.join("inputs.signature")) {
        // Only the all-MATLAB route uses a persistent MATLAB checkpoint.
        return (Some(Engine::Matlab), Some(Engine::Matlab));
    }
    let sessions = analysis.join("session");
    let batch = sessions.join(id);
    let matlab_sessions = directory_exists(&sessions).unwrap_or(false) && directory_exists(&batch).unwrap_or(false)
        && SessionFiles::in_directory(&batch).is_some();
    (None, (matlab_summary || matlab_sessions).then_some(Engine::Matlab))
}

fn dat_artifacts(case: &Path) -> Result<(Artifacts, Vec<DatSource>), String> {
    let stage = dat_stage(case)?;
    let analysis = stage_name(case, STAGES[1].0, STAGES[1].1).ok().map(|name| case.join(name));
    let mut folders = BTreeMap::<_, (bool, bool)>::new();
    let dat = artifacts(&stage, |ext| ext == "dat", |path| {
        if let Some(parent) = path.parent() {
            let (has_frames, has_other_dat) = folders.entry(parent.to_path_buf()).or_default();
            if frame_number(path).is_some() { *has_frames = true; } else { *has_other_dat = true; }
        }
    })?;
    let mut sources = Vec::new();
    let mut unknown = false;
    for (folder, (has_frames, has_other_dat)) in folders {
        unknown |= has_other_dat;
        let is_batch = folder == stage || (folder.parent() == Some(stage.as_path()) && nested_id(&folder).is_some());
        if has_frames && is_batch {
            if let Ok(Some((id, _))) = published_marker(&folder) {
                let (preprocessing, vectors) = read_engines(&folder, &id)
                    .map_or_else(|| legacy_engines(analysis.as_deref(), &id),
                        |engines| (Some(engines.preprocessing), Some(engines.vectors)));
                sources.push(DatSource { id: Some(id), preprocessing, vectors });
                continue;
            }
        }
        unknown = true;
    }
    if unknown { sources.push(DatSource::default()); }
    Ok((dat, sources))
}

#[tauri::command]
pub(crate) async fn scan_archive_inventory(root: String) -> Result<ArchiveInventory, String> {
    blocking(move || {
        let root = experiment_root(&root)?;
        let mut cases = Vec::new();
        for (name, case) in case_directories(&root)? {
            let dat = dat_artifacts(&case);
            let images = stage_name(&case, RESULTS_STAGE.0, RESULTS_STAGE.1)
                .and_then(|name| artifacts(&case.join(name), is_raw_image, |_| {}));
            let error = dat.as_ref().err().or_else(|| images.as_ref().err()).cloned();
            let (dat, dat_sources) = dat.unwrap_or_default();
            cases.push(CaseInventory { name, dat, dat_sources, images: images.unwrap_or_default(), error });
        }
        Ok(ArchiveInventory { root: root.display().to_string(), cases })
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pivlab::{job_id, JobDirectory};
    use serde_json::{json, Value};
    use std::fs;

    #[test]
    fn finds_engines_by_published_dat_batch_and_preserves_unknown_sources() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-archive-{}", job_id()?))?;
        let case = fixture.0.join("d090_gain_v010_r01");
        let stage = case.join("02_tecplot");
        fs::create_dir_all(&stage)?;
        fs::write(stage.join("imported.dat"), "imported")?;
        let combinations = [("python", "python"), ("matlab", "matlab"), ("python", "matlab"), ("matlab", "python")];
        for (i, (preprocessing, vectors)) in combinations.into_iter().enumerate() {
            let id = format!("{i:032x}");
            let folder = if i == 0 { stage.clone() } else { stage.join(format!("PIVlab_{id}")) };
            fs::create_dir_all(&folder)?;
            fs::write(folder.join("PIVlab_0001.dat"), "DAT")?;
            fs::write(folder.join(".jasmine-piv-export"), &id)?;
            fs::write(folder.join(".jasmine-piv-engine.json"), json!({"id": id, "preprocessing": preprocessing, "vectors": vectors}).to_string())?;
        }
        let legacy_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let legacy = stage.join(format!("PIVlab_{legacy_id}"));
        fs::create_dir(&legacy)?;
        fs::write(legacy.join("PIVlab_0001.dat"), "DAT")?;
        fs::write(legacy.join(".jasmine-piv-export"), legacy_id)?;
        let checkpoint = case.join(format!("01_pivlab/.python-piv-{legacy_id}"));
        fs::create_dir_all(&checkpoint)?;
        fs::write(checkpoint.join("summary.json"), "{}")?;
        fs::write(legacy.join(".jasmine-piv-engine.json"), json!({"id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "preprocessing": "matlab", "vectors": "matlab"}).to_string())?;

        let report = tauri::async_runtime::block_on(scan_archive_inventory(fixture.0.display().to_string()))?;
        let value = serde_json::to_value(report)?;
        let row = &value["cases"][0];
        assert_eq!(row["dat"]["files"], 6);
        let sources = row["datSources"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert_eq!(sources.len(), 6);
        for (i, (preprocessing, vectors)) in combinations.into_iter().enumerate() {
            let id = format!("{i:032x}");
            assert!(sources.contains(&json!({"id": id, "preprocessing": preprocessing, "vectors": vectors})));
        }
        assert!(sources.contains(&json!({"id": legacy_id, "preprocessing": null, "vectors": "python"})));
        assert!(sources.contains(&json!({"id": Value::Null, "preprocessing": null, "vectors": null})));
        Ok(())
    }
}
