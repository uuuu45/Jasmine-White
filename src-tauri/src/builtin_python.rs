use std::{env, path::PathBuf, sync::OnceLock};

static PYTHON: OnceLock<PathBuf> = OnceLock::new();

/// 定位随安装包分发的 CPython 运行环境。
///
/// 发布版把 `runtime/mask-python` 作为 Tauri 资源装到 EXE 同级目录；
/// 开发构建回退到仓库根目录下的 `runtime/mask-python`。
pub(crate) fn executable() -> Result<PathBuf, String> {
    if let Some(path) = PYTHON.get() {
        return Ok(path.clone());
    }

    let directory = runtime_directory()?;
    let python = directory.join("python.exe");
    if !python.is_file() {
        return Err(format!(
            "找不到内置运行环境：{}。请重新安装茉莉白。",
            python.display()
        ));
    }
    Ok(PYTHON.get_or_init(|| python).clone())
}

fn runtime_directory() -> Result<PathBuf, String> {
    let install_root = env::current_exe()
        .map_err(|error| format!("无法定位程序目录：{error}"))?
        .parent()
        .map(PathBuf::from)
        .ok_or("无法定位程序目录。")?;

    let bundled = install_root.join("runtime").join("mask-python");
    if bundled.join("python.exe").is_file() {
        return Ok(bundled);
    }

    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("runtime")
        .join("mask-python");
    if development.join("python.exe").is_file() {
        return Ok(development);
    }

    Err(format!(
        "找不到内置运行环境：{}。请重新安装茉莉白。",
        bundled.display()
    ))
}
