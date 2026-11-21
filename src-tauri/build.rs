use std::{env, path::PathBuf, process::Command};

fn bundle_python() {
    let runtime = PathBuf::from("../runtime/mask-python");
    assert!(
        runtime.join("python.exe").is_file(),
        "Prepare runtime/mask-python before building. See README."
    );
    println!("cargo:rerun-if-changed=../runtime/mask-python");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("jasmine-python.tar.gz");
    let tar = PathBuf::from(env::var_os("SystemRoot").unwrap()).join("System32/tar.exe");
    let status = Command::new(tar)
        .args(["-czf"])
        .arg(output)
        .args([
            "--exclude=__pycache__",
            "--exclude=*.whl",
            "--exclude=./Lib/site-packages/pip",
            "--exclude=./Lib/site-packages/setuptools",
        ])
        .arg("-C")
        .arg(runtime)
        .args(["."])
        .status()
        .expect("failed to launch Windows tar");
    assert!(status.success(), "failed to bundle Python");
}

fn main() {
    bundle_python();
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
