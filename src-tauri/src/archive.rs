use serde::{Deserialize, Serialize};
use std::{
    collections::{hash_map::DefaultHasher, BTreeMap, BTreeSet},
    fs,
    hash::{Hash, Hasher},
    io,
    path::{Path, PathBuf},
    time::SystemTime,
};

use crate::{
    conditions::{blocking, case_directories, experiment_root, extension, is_raw_image, scan_files},
    experiment::{directory_exists, is_link, stage_name, RESULTS_STAGE, STAGES},
    piv_batch::{dat_stage, SessionFiles},
    piv_dat::{frame_number, nested_id, published_marker, read_engines, Engine},
    piv_tecplot_preview::PREVIEW_JOB,
    pivlab::PIV_JOB,
    tecplot_batch::TECPLOT_JOB,
    video::EXPORT,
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
    root: &Path, accepts: impl Fn(&str) -> bool, mut visit: impl FnMut(&Path) -> Result<(), String>,
) -> Result<Artifacts, String> {
    let mut files = Artifacts::default();
    let mut error = None;
    let hidden = |path: &Path| path != root && path.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.'));
    scan_files(root, |path| hidden(path) || crate::tecplot_batch::render_pending(path), |entry| {
        if hidden(entry.path()) || !accepts(&extension(entry.path())) {
            return;
        }
        match entry.metadata() {
            Ok(metadata) => {
                files.files += 1;
                files.bytes = files.bytes.saturating_add(metadata.len());
                if let Err(failure) = visit(entry.path()) { error = Some(failure); }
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
        Ok(())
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
                .and_then(|name| artifacts(&case.join(name), is_raw_image, |_| Ok(())));
            let error = dat.as_ref().err().or_else(|| images.as_ref().err()).cloned();
            let (dat, dat_sources) = dat.unwrap_or_default();
            cases.push(CaseInventory { name, dat, dat_sources, images: images.unwrap_or_default(), error });
        }
        Ok(ArchiveInventory { root: root.display().to_string(), cases })
    }).await
}

#[derive(Clone, Deserialize, Hash, Serialize)]
pub(crate) struct CleanupScope {
    cases: Vec<String>,
    dat: bool,
    images: bool,
}

#[derive(Serialize)]
struct PlanRow {
    name: String,
    dat: usize,
    images: usize,
    bytes: u64,
}

#[derive(Serialize)]
pub(crate) struct CleanupPlan {
    root: PathBuf,
    scope: CleanupScope,
    rows: Vec<PlanRow>,
    signature: String,
}

#[derive(Eq, Hash, PartialEq)]
struct FileVersion {
    bytes: u64,
    modified: Option<SystemTime>,
    created: Option<SystemTime>,
    #[cfg(windows)]
    identity: (u32, u32, u32, i64),
}

impl FileVersion {
    fn read(file: &fs::File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_file() || is_link(&metadata) {
            return Err(io::Error::other("清理目标不是普通文件。"));
        }
        #[cfg(windows)]
        let identity = {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FileBasicInfo,
                GetFileInformationByHandle, GetFileInformationByHandleEx};
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut basic = FILE_BASIC_INFO::default();
            if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileBasicInfo,
                std::ptr::from_mut(&mut basic).cast(), std::mem::size_of_val(&basic) as u32) } == 0
            {
                return Err(io::Error::last_os_error());
            }
            (info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow, basic.ChangeTime)
        };
        Ok(Self {
            bytes: metadata.len(), modified: metadata.modified().ok(), created: metadata.created().ok(),
            #[cfg(windows)]
            identity,
        })
    }
}

#[cfg(windows)]
fn open_cleanup_file(path: &Path, deleting: bool) -> io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE};
    let access = FILE_READ_ATTRIBUTES | if deleting { DELETE } else { 0 };
    let sharing = if deleting { FILE_SHARE_READ } else { FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE };
    fs::OpenOptions::new().access_mode(access).share_mode(sharing).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path)
}

#[cfg(not(windows))]
fn open_cleanup_file(path: &Path, _deleting: bool) -> io::Result<fs::File> {
    fs::File::open(path)
}

#[cfg(windows)]
fn delete_confirmed_file(entry: &CleanupFile) -> io::Result<()> {
    use std::{ffi::OsString, os::windows::{ffi::OsStringExt, io::AsRawHandle}};
    use windows_sys::Win32::Storage::FileSystem::{FILE_DISPOSITION_INFO, FILE_NAME_NORMALIZED,
        FileDispositionInfo, GetFinalPathNameByHandleW, SetFileInformationByHandle};

    let file = open_cleanup_file(&entry.path, true)?;
    let mut buffer = vec![0u16; 260];
    let actual = loop {
        let length = unsafe { GetFinalPathNameByHandleW(file.as_raw_handle(), buffer.as_mut_ptr(), buffer.len() as u32, FILE_NAME_NORMALIZED) } as usize;
        if length == 0 { return Err(io::Error::last_os_error()); }
        if length < buffer.len() { break PathBuf::from(OsString::from_wide(&buffer[..length])); }
        buffer.resize(length + 1, 0);
    };
    if !dunce::simplified(&actual).as_os_str().eq_ignore_ascii_case(entry.path.as_os_str())
        || FileVersion::read(&file)? != entry.version
    {
        return Err(io::Error::other("文件或目标路径在清理期间发生变化。"));
    }
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // Delete the verified handle so swapping a path cannot redirect the operation.
    if unsafe { SetFileInformationByHandle(file.as_raw_handle(), FileDispositionInfo,
        std::ptr::from_ref(&info).cast(), std::mem::size_of_val(&info) as u32) } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn delete_confirmed_file(entry: &CleanupFile) -> io::Result<()> {
    let file = open_cleanup_file(&entry.path, true)?;
    if dunce::canonicalize(&entry.path)? != entry.path || FileVersion::read(&file)? != entry.version {
        return Err(io::Error::other("文件或目标路径在清理期间发生变化。"));
    }
    fs::remove_file(&entry.path)
}

#[derive(Hash)]
struct CleanupFile {
    path: PathBuf,
    version: FileVersion,
}

fn build_cleanup(root: &Path, scope: &CleanupScope) -> Result<(CleanupPlan, Vec<CleanupFile>), String> {
    if scope.cases.is_empty() || !scope.dat && !scope.images {
        return Err("请勾选工况和要清理的文件类型。".into());
    }
    let cases: BTreeMap<_, _> = case_directories(root)?.into_iter().collect();
    let selected: BTreeSet<_> = scope.cases.iter().collect();
    let mut files = Vec::new();
    let mut rows = Vec::new();
    let mut collect = |path: &Path| {
        let version = open_cleanup_file(path, false).and_then(|file| FileVersion::read(&file))
            .map_err(|error| format!("无法复核 {}：{error}", path.display()))?;
        files.push(CleanupFile { path: path.to_path_buf(), version });
        Ok(())
    };
    for name in selected {
        let case = cases.get(name).ok_or_else(|| format!("工况已不存在或不属于当前实验：{name}"))?;
        let dat = if scope.dat { artifacts(&dat_stage(case)?, |ext| ext == "dat", &mut collect)? } else { Artifacts::default() };
        let images = if scope.images {
            let stage = stage_name(case, RESULTS_STAGE.0, RESULTS_STAGE.1)?;
            artifacts(&case.join(stage), is_raw_image, &mut collect)?
        } else { Artifacts::default() };
        if dat.files + images.files > 0 {
            rows.push(PlanRow { name: name.clone(), dat: dat.files, images: images.files, bytes: dat.bytes.saturating_add(images.bytes) });
        }
    }
    if files.is_empty() { return Err("所选工况中没有待清理的文件。".into()); }
    let mut digest = DefaultHasher::new();
    root.hash(&mut digest);
    scope.hash(&mut digest);
    files.hash(&mut digest);
    let plan = CleanupPlan { root: root.to_path_buf(), scope: scope.clone(), rows, signature: format!("{:016x}", digest.finish()) };
    Ok((plan, files))
}

#[derive(Default, Serialize)]
pub(crate) struct CleanupResult {
    removed: usize,
    bytes: u64,
    failed: usize,
    failures: Vec<String>,
}

fn execute_cleanup(root: &Path, scope: &CleanupScope, signature: &str) -> Result<CleanupResult, String> {
    let stale = || "清理范围已变化，请重新生成计划并确认。".to_owned();
    let (plan, files) = build_cleanup(root, scope).map_err(|error| format!("{} {error}", stale()))?;
    if plan.signature != signature { return Err(stale()); }
    let mut result = CleanupResult::default();
    for file in files {
        match delete_confirmed_file(&file) {
            Ok(()) => {
                result.removed += 1;
                result.bytes = result.bytes.saturating_add(file.version.bytes);
            }
            Err(error) => {
                result.failed += 1;
                if result.failures.len() < 10 {
                    result.failures.push(format!("{}：{error}", file.path.display()));
                }
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn plan_archive_cleanup(root: String, scope: CleanupScope) -> Result<CleanupPlan, String> {
    blocking(move || {
        let root = experiment_root(&root)?;
        build_cleanup(&root, &scope).map(|(plan, _)| plan)
    }).await
}

#[tauri::command]
pub(crate) async fn execute_archive_cleanup(root: String, scope: CleanupScope, signature: String) -> Result<CleanupResult, String> {
    blocking(move || {
        let busy = |_| "有 PIV、Tecplot、视频或清理任务正在运行，请等待完成后再清理。";
        let _tecplot = TECPLOT_JOB.try_lock().map_err(busy)?;
        let _preview = PREVIEW_JOB.try_lock().map_err(busy)?;
        let _piv = PIV_JOB.try_lock().map_err(busy)?;
        let _video = EXPORT.try_lock().map_err(busy)?;
        let resolved = experiment_root(&root)?;
        if resolved != Path::new(&root) { return Err("实验目录路径已变化，请重新生成清理计划。".into()); }
        execute_cleanup(&resolved, &scope, &signature)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pivlab::{job_id, JobDirectory};
    use serde_json::{json, Value};
    use std::fs;

    #[test]
    fn cleanup_rejects_changed_plans_and_only_removes_confirmed_artifacts() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-cleanup-{}", job_id()?))?;
        let root = &fixture.0;
        let name = "d090_gain_v010_r01";
        let case = root.join(name);
        let dat_dir = case.join(if cfg!(windows) { "002_tecplot" } else { "002_TECPLOT" });
        let dat = dat_dir.join("cached/run.DAT");
        let image = case.join("003_result/Tecplot_01/png/frame.png");
        let keep = [case.join("00_raw/frame.png"), case.join("01_preprocessed/matlab/frames/frame.png"),
            dat_dir.join(".pending/other.dat"), case.join("003_result/settings.json"),
            root.join("d090_gain_v020_r01/002_TECPLOT/cached/other.dat")];
        for path in [&dat, &image].into_iter().chain(&keep) {
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, b"test")?;
        }
        let scope = CleanupScope { cases: vec![name.into()], dat: true, images: true };
        let (before, _) = build_cleanup(root, &scope)?;
        #[cfg(windows)]
        {
            let original = fs::metadata(&dat)?.modified()?;
            fs::write(&dat, b"same")?;
            fs::OpenOptions::new().write(true).open(&dat)?.set_times(fs::FileTimes::new().set_modified(original))?;
            assert!(execute_cleanup(root, &scope, &before.signature).is_err());
            assert_eq!(fs::read(&dat)?, b"same");
        }
        let newer = dat.with_file_name("new.dat");
        fs::write(&newer, b"new")?;
        assert!(execute_cleanup(root, &scope, &before.signature).is_err());
        assert!(dat.is_file() && image.is_file() && newer.is_file());
        let (plan, _) = build_cleanup(root, &scope)?;
        let result = execute_cleanup(root, &scope, &plan.signature)?;
        assert_eq!((result.removed, result.bytes, result.failed), (3, 11, 0));
        assert!(!dat.exists() && !image.exists() && !newer.exists());
        assert!(keep.iter().all(|file| file.is_file()));
        assert!(dat.parent().unwrap().is_dir() && image.parent().unwrap().is_dir());
        let invalid = CleanupScope { cases: vec!["../outside".into()], dat: true, images: false };
        assert!(build_cleanup(root, &invalid).is_err());
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn cleanup_reports_locked_files_without_hiding_successful_removals() -> Result<(), Box<dyn std::error::Error>> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let fixture = JobDirectory::create(&std::env::temp_dir(), &format!("jasmine-cleanup-lock-{}", job_id()?))?;
        let name = "d090_gain_v010_r01";
        let stage = fixture.0.join(name).join("02_tecplot");
        fs::create_dir_all(&stage)?;
        let locked = stage.join("locked.dat");
        let available = stage.join("available.dat");
        fs::write(&locked, b"locked")?;
        fs::write(&available, b"free")?;
        let _held = fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE).open(&locked)?;
        let scope = CleanupScope { cases: vec![name.into()], dat: true, images: false };
        let (plan, _) = build_cleanup(&fixture.0, &scope)?;
        let result = execute_cleanup(&fixture.0, &scope, &plan.signature)?;
        assert_eq!((result.removed, result.bytes, result.failed), (1, 4, 1));
        assert!(result.failures[0].contains("locked.dat"));
        assert!(locked.is_file() && !available.exists());
        Ok(())
    }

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
