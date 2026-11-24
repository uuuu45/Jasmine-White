#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod archive;
mod builtin_python;
mod conditions;
mod experiment;
mod mask_editor;
mod matlab_desktop;
mod piv_batch;
mod piv_checkpoint;
mod piv_dat;
mod pivlab;
mod pivlab_config;
mod pivlab_calculation;
mod plugins;
mod tecplot_batch;
mod tecplot_config;
mod toolchain;
mod video;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

static EXIT_PENDING: AtomicBool = AtomicBool::new(false);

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
            video::scan_video_sequences,
            video::detect_video_encoder,
            video::choose_video_path,
            video::export_video,
            tecplot_config::choose_tecplot_path,
            tecplot_config::inspect_tecplot_paths,
            tecplot_config::load_tecplot_configuration,
            tecplot_batch::save_tecplot_configuration,
            tecplot_batch::inspect_workbench_cases,
            tecplot_batch::preview_tecplot_case,
            tecplot_batch::preview_tecplot_field,
            tecplot_batch::open_tecplot_preview,
            tecplot_batch::run_tecplot_case,
            pivlab_config::load_piv_configuration,
            pivlab_config::save_piv_configuration,
            mask_editor::edit_mask_geometry,
            pivlab::batch_pivlab,
            piv_batch::analyze_pivlab_batch,
            restart_workstation,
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
            conditions::scan_conditions,
            archive::scan_archive_inventory,
            conditions::list_condition_images,
            conditions::preview_condition_image,
            conditions::plan_empty_case_cleanup,
            conditions::remove_empty_cases,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    confirm_exit(window);
                }
            }
        })
        .run(context)
        .expect("failed to launch Jasmine White");
}

fn confirm_exit(window: &tauri::Window) {
    if EXIT_PENDING.swap(true, Ordering::AcqRel) {
        return;
    }
    let window = window.clone();
    window.dialog().message("确定要退出 Jasmine White 吗？")
        .title("确认退出")
        .parent(&window)
        .buttons(MessageDialogButtons::OkCancelCustom("确认退出".into(), "取消".into()))
        .show(move |confirmed| {
            if !confirmed {
                EXIT_PENDING.store(false, Ordering::Release);
            } else if let Err(error) = close_workstation(&window) {
                window.dialog().message(error)
                    .title("暂时无法退出")
                    .parent(&window)
                    .kind(MessageDialogKind::Warning)
                    .show(|_| EXIT_PENDING.store(false, Ordering::Release));
            }
        });
}

fn close_workstation(window: &tauri::Window) -> Result<(), String> {
    let _tecplot = tecplot_batch::TECPLOT_JOB.try_lock()
        .map_err(|_| "Tecplot 正在处理任务，请等待完成后再退出。")?;
    if piv_checkpoint::pause_for_close().map_err(|error| format!("无法保存 PIV 断点：{error}"))? {
        // The native dialog callback runs off the UI thread.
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
