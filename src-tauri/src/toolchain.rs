use serde::Serialize;
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Toolchain {
    pub matlab: Option<PathBuf>,
    pub pivlab: Option<PathBuf>,
    pub tecplot: Option<PathBuf>,
}

pub(crate) fn hidden_command(path: &Path) -> Command {
    let mut command = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

fn registry_paths(key: &str) -> Vec<PathBuf> {
    let Some(system) = env::var_os("SystemRoot") else {
        return Vec::new();
    };
    let output = hidden_command(&PathBuf::from(system).join("System32/reg.exe"))
        .args(["query", key, "/s"])
        .output();
    let Ok(output) = output else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let (name, value) = line.split_once("REG_SZ")?;
            let value = value.trim().trim_matches('"');
            let name = name.trim().to_ascii_lowercase();
            (!value.is_empty()
                && (matches!(
                    name.as_str(),
                    "matlabroot" | "installlocation" | "(default)" | "installdir"
                ) || value.to_ascii_lowercase().ends_with("tec360.exe")))
            .then(|| PathBuf::from(value))
        })
        .collect()
}

pub(crate) fn installed_exe(vendor: &str, exe: &str, registry: Vec<PathBuf>) -> Option<PathBuf> {
    let path = env::var_os("PATH").unwrap_or_default();
    let mut candidates: Vec<_> = env::split_paths(&path)
        .filter(|path| path.is_absolute())
        .map(|path| path.join(exe))
        .collect();
    for root in registry.into_iter().rev().filter(|path| path.is_absolute()) {
        candidates.extend([root.join("bin").join(exe), root.join(exe), root]);
    }
    let mut locations: Vec<_> = [
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "LOCALAPPDATA",
    ]
    .into_iter()
    .filter_map(env::var_os)
    .map(PathBuf::from)
    .collect();
    for drive in 'C'..='Z' {
        locations.extend([
            PathBuf::from(format!("{drive}:/Program")),
            PathBuf::from(format!("{drive}:/Program Files")),
        ]);
    }
    for location in locations {
        let root = location.join(vendor);
        candidates.push(root.join("bin").join(exe));
        if let Ok(entries) = fs::read_dir(root) {
            let mut versions: Vec<_> = entries.flatten().map(|entry| entry.path()).collect();
            versions.sort_unstable_by(|a, b| b.cmp(a));
            candidates.extend(
                versions
                    .into_iter()
                    .map(|version| version.join("bin").join(exe)),
            );
        }
    }
    candidates.into_iter().find(|candidate| {
        candidate
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(exe))
            && candidate.is_file()
    })
}

pub(crate) fn detect_pivlab() -> Option<PathBuf> {
    let mut piv_roots: Vec<_> = env::var_os("PIVLAB_ROOT")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    if let Some(appdata) = env::var_os("APPDATA") {
        piv_roots.push(PathBuf::from(appdata).join("MathWorks/MATLAB Add-Ons/Toolboxes/PIVlab"));
    }
    if let Some(profile) = env::var_os("USERPROFILE") {
        piv_roots.push(PathBuf::from(profile).join("Documents/MATLAB/PIVlab"));
    }
    piv_roots.into_iter().find(|root| {
        root.is_absolute()
            && [
                "PIVlab_GUI.m",
                "+preproc/PIVlab_preproc.m",
                "+import/imread_wrapper.m",
            ]
            .iter()
            .all(|file| root.join(file).is_file())
    })
}

pub(crate) fn detect_matlab() -> Option<PathBuf> {
    installed_exe(
        "MATLAB",
        "matlab.exe",
        registry_paths(r"HKLM\SOFTWARE\MathWorks\MATLAB"),
    )
}

pub(crate) fn detect_tecplot() -> Option<PathBuf> {
    installed_exe(
        "Tecplot",
        "tec360.exe",
        registry_paths(r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\tec360.exe"),
    )
}

fn detect() -> Toolchain {
    Toolchain {
        matlab: detect_matlab(),
        pivlab: detect_pivlab(),
        tecplot: detect_tecplot(),
    }
}

#[tauri::command]
pub async fn detect_toolchain() -> Result<Toolchain, String> {
    crate::conditions::blocking(|| Ok(detect())).await
}
