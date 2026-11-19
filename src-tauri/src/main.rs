#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod conditions;
mod experiment;
mod plugins;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(plugins::resource_monitor::init())
        .invoke_handler(tauri::generate_handler![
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
