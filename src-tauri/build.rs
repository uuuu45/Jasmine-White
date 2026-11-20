fn main() {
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
