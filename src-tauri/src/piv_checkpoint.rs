use serde_json::Value;
use std::{
    collections::hash_map::DefaultHasher,
    fs::{self, File, OpenOptions},
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use crate::experiment::{directory_exists, is_link};

pub(crate) const FORMAT: &str = "staged-dat-v3:";

pub(crate) fn lock_job(directory: &Path, create: bool) -> Result<Option<File>, String> {
    let path = directory.join("run.lock");
    match fs::symlink_metadata(&path) {
        Ok(metadata) if !metadata.is_file() || is_link(&metadata) => return Err("任务锁路径异常。".into()),
        Ok(_) => (),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !create => return Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(error.to_string()),
    }
    let lock = OpenOptions::new().read(true).write(true).create(create).truncate(false)
        .open(path).map_err(|error| error.to_string())?;
    lock.try_lock().map_err(|_| "该断点已由另一个工作站打开。")?;
    Ok(Some(lock))
}

struct Control {
    id: String,
    directory: Option<PathBuf>,
    pause: bool,
}
static CONTROL: Mutex<Option<Control>> = Mutex::new(None);
static CLOSING: AtomicBool = AtomicBool::new(false);

pub(crate) fn validate_id(id: &str) -> Result<(), String> {
    if id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("PIV 批处理编号无效。".into())
    }
}

pub(crate) fn batch_id(requested: Option<String>) -> Result<String, String> {
    if let Some(id) = requested {
        validate_id(&id)?;
        Ok(id)
    } else {
        let time = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|error| error.to_string())?;
        Ok(format!("{:08x}{:024x}", std::process::id(), time.as_nanos()))
    }
}

pub(crate) fn request_pause(id: String) -> Result<(), String> {
    validate_id(&id)?;
    let mut control = CONTROL.lock().map_err(|error| error.to_string())?;
    let current = control.get_or_insert(Control { id: id.clone(), directory: None, pause: false });
    if current.id != id {
        if current.directory.is_some() {
            return Err("当前工况已切换。".into());
        }
        *current = Control { id, directory: None, pause: false };
    }
    if let Some(directory) = &current.directory {
        fs::write(directory.join("pause.request"), []).map_err(|error| error.to_string())?;
    }
    current.pause = true;
    Ok(())
}

pub(crate) struct Checkpoint {
    pub(crate) directory: PathBuf,
    id: String,
    _lock: File,
}

impl Checkpoint {
    pub(crate) fn open(stage: &Path, id: &str, engine: &str) -> Result<Self, String> {
        if CLOSING.load(Ordering::Acquire) { return Err("工作站正在关闭。".into()) }
        let stage = dunce::canonicalize(stage).map_err(|error| error.to_string())?;
        let directory = stage.join(format!(".{engine}-piv-{id}"));
        if !directory_exists(&directory)? {
            fs::create_dir(&directory).map_err(|error| error.to_string())?;
        }
        #[cfg(windows)]
        {
            use std::os::windows::{ffi::OsStrExt, fs::MetadataExt};
            use windows_sys::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN};
            let path: Vec<_> = fs::canonicalize(&directory).map_err(|error| error.to_string())?
                .as_os_str().encode_wide().chain([0]).collect();
            let attributes = fs::metadata(&directory).map_err(|error| error.to_string())?.file_attributes();
            if attributes & FILE_ATTRIBUTE_HIDDEN == 0
                && unsafe { SetFileAttributesW(path.as_ptr(), attributes | FILE_ATTRIBUTE_HIDDEN) } == 0
            {
                return Err(format!("无法隐藏 PIV 断点目录：{}", std::io::Error::last_os_error()));
            }
        }
        let lock = lock_job(&directory, true)?.ok_or("无法获取任务锁。")?;
        let checkpoint = Self { directory, id: id.into(), _lock: lock };
        clear_pause(&checkpoint.directory)?;
        let mut control = CONTROL.lock().map_err(|error| error.to_string())?;
        let pause = control.as_ref().is_some_and(|state| state.id == id && state.pause);
        *control = Some(Control { id: id.into(), directory: Some(checkpoint.directory.clone()), pause });
        if pause {
            fs::write(checkpoint.pause_file(), []).map_err(|error| error.to_string())?;
        }
        Ok(checkpoint)
    }

    pub(crate) fn pause_file(&self) -> PathBuf {
        self.directory.join("pause.request")
    }

    pub(crate) fn set_signature(&self, request: &Value, files: &[PathBuf], geometry: Option<&Path>) -> Result<(), String> {
        let mut signature = DefaultHasher::new();
        request.to_string().hash(&mut signature);
        for file in files {
            let metadata = fs::metadata(file).map_err(|error| format!("无法检查 {}：{error}", file.display()))?;
            (file, metadata.len(), metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH)).hash(&mut signature);
        }
        if let Some(geometry) = geometry {
            fs::read(geometry).map_err(|error| error.to_string())?.hash(&mut signature);
        }
        let expected = format!("{FORMAT}{:016x}", signature.finish());
        let path = self.directory.join("inputs.signature");
        match fs::read_to_string(&path) {
            Ok(actual) if actual == expected => Ok(()),
            Ok(actual) if !actual.starts_with(FORMAT) => Err("此断点使用旧版计算或导出规则。请取消旧任务并重新运行。".into()),
            Ok(_) => Err("原图、ROI / Mask 或分析参数已变化，无法继续此断点。".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let temporary = self.directory.join("inputs.signature.pending");
                fs::write(&temporary, expected).and_then(|()| fs::rename(temporary, path))
                    .map_err(|error| error.to_string())
            }
            Err(error) => Err(error.to_string()),
        }
    }

    pub(crate) fn cleanup(&self) {
        let Ok(directory) = dunce::canonicalize(&self.directory) else { return };
        if directory != self.directory { return }
        let Ok(entries) = fs::read_dir(&directory) else { return };
        for entry in entries.flatten() {
            if matches!(entry.file_name().to_str(), Some("inputs.signature" | "summary.json" | "run.lock")) {
                continue;
            }
            let path = entry.path();
            if let Ok(kind) = entry.file_type() {
                if kind.is_file() {
                    let _ = fs::remove_file(&path);
                } else if kind.is_dir() && directory_exists(&path).unwrap_or(false)
                    && dunce::canonicalize(&path).is_ok_and(|resolved| resolved == path && resolved.parent() == Some(directory.as_path()))
                {
                    let _ = fs::remove_dir_all(&path);
                }
            }
        }
    }
}

impl Drop for Checkpoint {
    fn drop(&mut self) {
        if let Ok(mut control) = CONTROL.lock() {
            if control.as_ref().is_some_and(|state| state.id == self.id) {
                *control = None;
            }
        }
    }
}

pub(crate) fn clear_pause(directory: &Path) -> Result<(), String> {
    for name in ["pause.request", "paused.json"] {
        match fs::remove_file(directory.join(name)) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

// Wait outside the UI thread so a title-bar close can settle the active PIV pair.
pub(crate) fn pause_for_close() -> Result<bool, String> {
    let mut control = CONTROL.lock().map_err(|error| error.to_string())?;
    let Some(state) = control.as_mut() else { return Ok(false) };
    let Some(directory) = &state.directory else { return Ok(false) };
    fs::write(directory.join("pause.request"), []).map_err(|error| error.to_string())?;
    state.pause = true;
    CLOSING.store(true, Ordering::Release);
    Ok(true)
}

pub(crate) fn wait_for_pause() {
    while CONTROL.lock().is_ok_and(|state| state.as_ref().is_some_and(|state| state.directory.is_some())) {
        thread::sleep(Duration::from_millis(125));
    }
}
