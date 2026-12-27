#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod archive;
mod builtin_python;
mod conditions;
mod experiment;
mod import_dataset;
mod input_clipboard;
mod mask_editor;
mod matlab_desktop;
mod piv_batch;
mod piv_checkpoint;
mod piv_dat;
mod piv_preprocessed;
mod piv_tecplot_preview;
mod pivlab;
mod pivlab_config;
mod pivlab_calculation;
mod plugins;
mod tecplot_batch;
mod tecplot_config;
mod toolchain;
mod video;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager};

static EXIT_REQUESTED: AtomicBool = AtomicBool::new(false);

fn main() {
    let mut context = tauri::generate_context!();
    let build_profile = local_build_webview_dir();
    if let Some(window) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        // Show the window only after Tauri has attached the close handler.
        window.visible = false;
        if build_profile.is_some() {
            window.create = false;
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(plugins::resource_monitor::init())
        .plugin(plugins::python_preprocessing::init())
        .plugin(plugins::python_piv_preview::init())
        .setup(move |app| {
            let window = if let Some(directory) = build_profile {
                let window = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|window| window.label == "main")
                    .ok_or("main window configuration is missing")?;
                tauri::WebviewWindowBuilder::from_config(app, window)?
                    .data_directory(directory)
                    .build()?
            } else {
                app.get_webview_window("main").ok_or("main window is missing")?
            };
            window.show()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            toolchain::detect_toolchain,
            input_clipboard::read_input_clipboard,
            video::scan_video_sequences,
            video::detect_video_encoder,
            video::choose_video_path,
            video::export_video,
            tecplot_config::choose_tecplot_path,
            tecplot_config::inspect_tecplot_paths,
            tecplot_config::save_case_calibration,
            tecplot_config::load_case_calibration,
            tecplot_config::load_tecplot_configuration,
            tecplot_batch::save_tecplot_configuration,
            tecplot_batch::inspect_workbench_cases,
            tecplot_batch::preview_tecplot_case,
            tecplot_batch::preview_tecplot_field,
            tecplot_batch::prepare_tecplot_piv_preview,
            tecplot_batch::open_tecplot_preview,
            tecplot_batch::run_tecplot_case,
            pivlab_config::load_piv_configuration,
            pivlab_config::save_piv_configuration,
            mask_editor::edit_mask_geometry,
            pivlab::batch_pivlab,
            plugins::resource_monitor::inspect_system_resources,
            piv_batch::analyze_pivlab_batch,
            restart_workstation,
            take_exit_request,
            confirm_workstation_exit,
            piv_batch::pause_piv_batch,
            piv_batch::inspect_piv_batch,
            piv_batch::recover_matlab_batches,
            piv_batch::reset_piv_case,
            activate_workstation,
            plugins::python_preprocessing::preview_matlab_preprocessing,
            pivlab_calculation::load_piv_calculation,
            pivlab_calculation::save_piv_calculation,
            pivlab_calculation::trial_pivlab,
            experiment::choose_experiment_directory,
            experiment::preview_experiment,
            experiment::generate_experiment,
            import_dataset::choose_mask_file,
            import_dataset::scan_external_dataset,
            import_dataset::import_external_dataset,
            conditions::scan_conditions,
            conditions::save_condition_capture_fps,
            archive::scan_archive_inventory,
            archive::plan_archive_cleanup,
            archive::execute_archive_cleanup,
            conditions::list_condition_images,
            conditions::preview_condition_image,
            conditions::plan_empty_case_cleanup,
            conditions::remove_empty_cases,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    EXIT_REQUESTED.store(true, Ordering::Release);
                    let _ = window.emit_to(
                        tauri::EventTarget::webview_window(window.label()),
                        "workstation-exit-requested",
                        (),
                    );
                }
            }
        })
        .run(context)
        .expect("failed to launch Jasmine White");
}

#[tauri::command]
fn take_exit_request() -> bool {
    // A close request can arrive before the frontend subscribes to the event.
    EXIT_REQUESTED.swap(false, Ordering::AcqRel)
}

#[tauri::command]
async fn confirm_workstation_exit(window: tauri::Window) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || close_workstation(&window))
        .await
        .map_err(|error| error.to_string())?
}

fn close_workstation(window: &tauri::Window) -> Result<(), String> {
    let _tecplot = tecplot_batch::TECPLOT_JOB.try_lock()
        .map_err(|_| "Tecplot 正在处理任务，请等待完成后再退出。")?;
    let _preview = piv_tecplot_preview::PREVIEW_JOB.try_lock()
        .map_err(|_| "正在生成 MATLAB 预览 DAT，请等待完成后再退出。")?;
    if piv_checkpoint::pause_for_close().map_err(|error| format!("无法保存 PIV 断点：{error}"))? {
        piv_checkpoint::wait_for_pause();
    }
    window.destroy().map_err(|error| error.to_string())
}

fn local_build_webview_dir() -> Option<std::path::PathBuf> {
    if !cfg!(windows) || std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_some() {
        return None;
    }

    // Cargo places OUT_DIR below <profile>/build, with crate-specific subdirectories.
    // An executable outside that profile keeps Tauri's per-user data directory.
    let build_output = std::path::Path::new(env!("OUT_DIR"))
        .ancestors()
        .find(|directory| directory.ends_with("build"))?
        .parent()?;
    let build_output = dunce::canonicalize(build_output).ok()?;
    let executable = dunce::canonicalize(std::env::current_exe().ok()?).ok()?;
    (executable.parent()? == build_output.as_path()).then(|| build_output.join("webview-data"))
}

#[tauri::command]
fn restart_workstation(app: tauri::AppHandle) -> Result<(), String> {
    let busy = "有任务正在运行，请等待完成后重启。";
    let _tecplot = tecplot_batch::TECPLOT_JOB.try_lock().map_err(|_| busy)?;
    let _piv = pivlab::PIV_JOB.try_lock().map_err(|_| busy)?;
    let _video = video::EXPORT.try_lock().map_err(|_| busy)?;
    app.request_restart();
    Ok(())
}

#[tauri::command]
fn activate_workstation(window: tauri::WebviewWindow) -> Result<(), String> {
    window.show().map_err(|error| error.to_string())?;
    window.unminimize().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())
}
