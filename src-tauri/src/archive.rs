use serde::Serialize;
use std::path::Path;

use crate::{
    conditions::{blocking, case_directories, experiment_root, extension, is_raw_image, scan_files},
    experiment::{stage_name, RESULTS_STAGE, TECPLOT_STAGE},
};

#[derive(Default, Serialize)]
struct Artifacts {
    files: usize,
    bytes: u64,
}

#[derive(Serialize)]
struct CaseInventory {
    name: String,
    dat: Artifacts,
    images: Artifacts,
    error: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct ArchiveInventory {
    root: String,
    cases: Vec<CaseInventory>,
}

fn artifacts(
    case: &Path, stage: (&'static str, &[&'static str]), accepts: impl Fn(&str) -> bool,
) -> Result<Artifacts, String> {
    let root = case.join(stage_name(case, stage.0, stage.1)?);
    let mut files = Artifacts::default();
    let mut error = None;
    scan_files(&root, |path| path != root && path.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.')), |entry| {
        if !accepts(&extension(entry.path())) {
            return;
        }
        match entry.metadata() {
            Ok(metadata) => {
                files.files += 1;
                files.bytes = files.bytes.saturating_add(metadata.len());
            }
            Err(failure) => error = Some(format!("无法读取 {}：{failure}", entry.path().display())),
        }
    })?;
    match error {
        Some(error) => Err(error),
        None => Ok(files),
    }
}

#[tauri::command]
pub(crate) async fn scan_archive_inventory(root: String) -> Result<ArchiveInventory, String> {
    blocking(move || {
        let root = experiment_root(&root)?;
        let mut cases = Vec::new();
        for (name, case) in case_directories(&root)? {
            let dat = artifacts(&case, TECPLOT_STAGE, |ext| ext == "dat");
            let images = artifacts(&case, RESULTS_STAGE, is_raw_image);
            let error = dat.as_ref().err().or_else(|| images.as_ref().err()).cloned();
            cases.push(CaseInventory { name, dat: dat.unwrap_or_default(), images: images.unwrap_or_default(), error });
        }
        Ok(ArchiveInventory { root: root.display().to_string(), cases })
    }).await
}
