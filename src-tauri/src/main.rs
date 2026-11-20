#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod conditions;
mod experiment;
mod mask_editor;
mod matlab_desktop;
mod pivlab;
mod pivlab_config;
mod pivlab_calculation;
mod plugins;
mod tecplot_config;
mod toolchain;
mod video;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(plugins::resource_monitor::init())
        .plugin(plugins::python_preprocessing::init())
        .plugin(plugins::python_piv_preview::init())
        .invoke_handler(tauri::generate_handler![
            toolchain::detect_toolchain,
            video::scan_video_sequences,
            video::detect_video_encoder,
            video::choose_video_path,
            video::export_video,
            tecplot_config::choose_tecplot_path,
            tecplot_config::inspect_tecplot_paths,
            tecplot_config::load_tecplot_configuration,
            tecplot_config::save_tecplot_configuration,
            pivlab_config::load_piv_configuration,
            pivlab_config::save_piv_configuration,
            mask_editor::edit_mask_geometry,
            pivlab::batch_pivlab,
            pivlab_calculation::load_piv_calculation,
            pivlab_calculation::save_piv_calculation,
            pivlab_calculation::trial_pivlab,
            experiment::choose_experiment_directory,
            experiment::preview_experiment,
            experiment::generate_experiment,
            conditions::scan_conditions,
            conditions::list_condition_images,
            conditions::preview_condition_image,
            conditions::plan_empty_case_cleanup,
            conditions::remove_empty_cases,
        ])
        .run(tauri::generate_context!())
        .expect("failed to launch Jasmine White");
}
