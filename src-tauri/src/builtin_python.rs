use std::{
    env,
    fs::{self, File, OpenOptions},
    hash::{DefaultHasher, Hash, Hasher},
    io::Write,
    path::PathBuf,
    sync::OnceLock,
};

use crate::{
    pivlab::{job_id, JobDirectory},
    toolchain::hidden_command,
};

const ARCHIVE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/jasmine-python.tar.gz"));
static PYTHON: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn executable() -> Result<PathBuf, String> {
    if let Some(path) = PYTHON.get() {
        return Ok(path.clone());
    }

    let local = env::var_os("LOCALAPPDATA").ok_or("无法定位茉莉白的本地应用数据目录。")?;
    let cache = PathBuf::from(local)
        .join("JasmineWhite")
        .join("rt");
    fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(cache.join("install.lock"))
        .map_err(|error| error.to_string())?;
    lock.lock().map_err(|error| error.to_string())?;
    if let Some(path) = PYTHON.get() {
        return Ok(path.clone());
    }

    let mut hash = DefaultHasher::new();
    ARCHIVE.hash(&mut hash);
    let directory = cache.join(format!("python-{:016x}", hash.finish()));
    let python = directory.join("python.exe");
    if !python.is_file() {
        let staging = JobDirectory::create(&cache, &format!("i-{}", job_id()?))?;
        let files = staging.0.join("files");
        fs::create_dir(&files).map_err(|error| error.to_string())?;
        let archive = staging.0.join("runtime.tar.gz");
        File::create(&archive)
            .and_then(|mut file| file.write_all(ARCHIVE))
            .map_err(|error| error.to_string())?;
        let system = env::var_os("SystemRoot").ok_or("无法定位 Windows 系统目录。")?;
        let output = hidden_command(&PathBuf::from(system).join("System32/tar.exe"))
            .arg("-xf")
            .arg(&archive)
            .arg("-C")
            .arg(&files)
            .output()
            .map_err(|error| format!("无法解包内置运行环境：{error}"))?;
        if !output.status.success() {
            return Err(format!(
                "无法解包内置运行环境：{}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        let check = hidden_command(&files.join("python.exe"))
            .args([
                "-I",
                "-B",
                "-c",
                "import numpy, h5py, hdf5storage, shapely, scipy.ndimage; from PIL import Image",
            ])
            .output()
            .map_err(|error| format!("无法启动内置运行环境：{error}"))?;
        if !check.status.success() {
            return Err(format!(
                "内置运行环境初始化失败：{}",
                String::from_utf8_lossy(&check.stderr)
            ));
        }
        fs::rename(files, &directory).map_err(|error| format!("无法安装内置运行环境：{error}"))?;
    }
    Ok(PYTHON.get_or_init(|| python).clone())
}
