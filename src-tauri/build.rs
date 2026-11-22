use std::{path::PathBuf};

/// The Python runtime ships as a Tauri resource (`runtime/mask-python`) instead of
/// being packed into the executable, so the installer lays it out as visible files.
fn check_python_runtime() {
    let runtime = PathBuf::from("../runtime/mask-python");
    assert!(
        runtime.join("python.exe").is_file(),
        "Prepare runtime/mask-python before building. See README."
    );
}

fn main() {
    check_python_runtime();
    let plugins = tauri_build::Attributes::new()
        .plugin(
            "resource-monitor",
            tauri_build::InlinedPlugin::new().commands(&["sample_usage"]),
        )
        .plugin(
            "python-preprocessing",
            tauri_build::InlinedPlugin::new().commands(&["preview"]),
        )
        .plugin(
            "python-piv-preview",
            tauri_build::InlinedPlugin::new().commands(&["trial", "analyze"]),
        );
    tauri_build::try_build(plugins).expect("failed to build Jasmine White");
}
