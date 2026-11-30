// No console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod launch;
mod project_d;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;

struct LaunchFiles(Mutex<Vec<PathBuf>>);

/// The web takes the queued launch paths. Each one is added to the fs scope so the web can read exactly
/// those files (the Open dialog does the same for the file picked); nothing else is readable.
#[tauri::command]
fn take_launch_files(app: tauri::AppHandle, files: tauri::State<LaunchFiles>) -> Vec<PathBuf> {
    let paths = std::mem::take(&mut *files.0.lock().unwrap());
    grant_launch_paths(&paths, |path| {
        let _ = app.fs_scope().allow_file(path);
    });
    paths
}

fn grant_launch_paths(paths: &[PathBuf], mut allow: impl FnMut(&Path)) {
    for path in paths.iter().filter(|path| grantable(path)) {
        allow(path);
    }
}

/// Only an existing absolute .pdf, .ai, .tif or .tiff file may get an fs scope grant.
fn grantable(path: &Path) -> bool {
    path.is_absolute()
        && path.is_file()
        && path.extension().is_some_and(|e| {
            ["pdf", "ai", "tif", "tiff"]
                .iter()
                .any(|ok| e.eq_ignore_ascii_case(ok))
        })
}

#[tauri::command]
fn reopen_path(app: tauri::AppHandle, path: PathBuf) -> bool {
    grantable(&path) && app.fs_scope().allow_file(&path).is_ok()
}

const TEST_DIR_ENV: &str = "PROJECTV_TEST_DIR";

#[tauri::command]
fn test_dir() -> Option<PathBuf> {
    // An empty value counts as unset.
    std::env::var_os(TEST_DIR_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

const TEST_DEBUG_PORT: u16 = 9243;

/// Browser args for the main window: none in a normal run; in test mode the debug port the window test
/// attaches to. wry replaces its own default args when any are given, so the default list is repeated.
fn browser_args(test_dir: Option<&Path>) -> Option<String> {
    test_dir.map(|_| {
        format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={TEST_DEBUG_PORT}")
    })
}

fn test_root() -> Result<Option<PathBuf>, String> {
    match test_dir() {
        Some(dir) if dir.is_relative() => std::env::current_dir()
            .map(|cwd| Some(cwd.join(dir)))
            .map_err(|e| e.to_string()),
        dir => Ok(dir),
    }
}

#[tauri::command]
fn test_merge_inputs(app: tauri::AppHandle) -> Result<Option<Vec<PathBuf>>, String> {
    let Some(dir) = test_root()? else { return Ok(None) };
    let scope = app.fs_scope();
    let mut paths = Vec::new();
    for entry in fs::read_dir(dir.join("in")).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if grantable(&path) {
            scope.allow_file(&path).map_err(|e| e.to_string())?;
            paths.push(path);
        }
    }
    paths.sort();
    Ok(Some(paths))
}

#[tauri::command]
fn test_merge_target(app: tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let Some(dir) = test_root()? else { return Ok(None) };
    let out = dir.join("out");
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let target = out.join("merged.pdf");
    app.fs_scope().allow_file(&target).map_err(|e| e.to_string())?;
    Ok(Some(target))
}

/// T23: the window test's Save as target, in place of the Windows dialog.
#[tauri::command]
fn test_save_target(app: tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let Some(dir) = test_root()? else { return Ok(None) };
    let out = dir.join("out");
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let target = out.join("saved.pdf");
    app.fs_scope().allow_file(&target).map_err(|e| e.to_string())?;
    Ok(Some(target))
}

const WHEEL_LOG_CAP: u64 = 1 << 20;

/// T10 ⚙ "Log wheel events": appends `line` to wheel-log.txt in the app data folder and returns its path ("" only makes the file).
/// Rust writes it, so the web gets no fs scope for app data.
#[tauri::command]
fn wheel_log(app: tauri::AppHandle, line: String) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join("wheel-log.txt");
    append_capped(&file, &line, WHEEL_LOG_CAP).map_err(|e| e.to_string())?;
    Ok(file)
}

/// Appends `text` unless the file would grow past `cap` bytes (then nothing more is written). Returns whether it wrote.
fn append_capped(file: &Path, text: &str, cap: u64) -> std::io::Result<bool> {
    use std::io::Write;
    let size = fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    if size + text.len() as u64 > cap {
        return Ok(false);
    }
    fs::OpenOptions::new().create(true).append(true).open(file)?.write_all(text.as_bytes())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{append_capped, browser_args, grant_launch_paths, grantable, launch, test_dir, TEST_DIR_ENV};

    #[test]
    fn wheel_log_appends_until_the_cap() {
        let file = std::env::temp_dir().join(format!("pv-t10-wheel-log-{}.txt", std::process::id()));
        let _ = std::fs::remove_file(&file);
        assert!(append_capped(&file, "", 10).unwrap(), "an empty line only makes the file");
        assert!(append_capped(&file, "abcd\n", 10).unwrap());
        assert!(append_capped(&file, "efgh\n", 10).unwrap());
        assert!(!append_capped(&file, "x", 10).unwrap(), "past the cap nothing is written");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "abcd\nefgh\n");
        std::fs::remove_file(&file).unwrap();
    }
    use std::{env, path::{Path, PathBuf}};

    #[test]
    fn browser_args_only_in_test_mode() {
        assert_eq!(browser_args(None), None);
        let args = browser_args(Some(Path::new("pv-t6"))).unwrap();
        assert!(args.contains("--remote-debugging-port=9243"));
        assert!(args.contains("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"));
    }

    #[test]
    fn test_dir_is_opt_in() {
        let before = env::var_os(TEST_DIR_ENV);
        let dir = env::temp_dir().join("pv-t6");
        env::remove_var(TEST_DIR_ENV);
        let unset = test_dir();
        env::set_var(TEST_DIR_ENV, &dir);
        let set = test_dir();
        env::set_var(TEST_DIR_ENV, "");
        let empty = test_dir();
        match before {
            Some(value) => env::set_var(TEST_DIR_ENV, value),
            None => env::remove_var(TEST_DIR_ENV),
        }
        assert_eq!(unset, None);
        assert_eq!(empty, None);
        assert_eq!(set, Some(dir));
    }

    fn temp_file(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("pv-t3a-{}", name));
        std::fs::write(&p, b"x").unwrap();
        p
    }

    #[test]
    fn existing_pdf_any_case_is_grantable() {
        assert!(grantable(&temp_file("a.pdf")));
        assert!(grantable(&temp_file("b.PDF")));
        assert!(grantable(&temp_file("c.ai")));
        assert!(grantable(&temp_file("d.AI")));
        assert!(grantable(&temp_file("e.tif")));
        assert!(grantable(&temp_file("f.TIFF")));
    }

    #[test]
    fn other_extensions_are_refused() {
        assert!(!grantable(&temp_file("a.pdf.exe")));
        assert!(!grantable(&temp_file("a.ai.exe")));
        assert!(!grantable(&temp_file("a.tif.exe")));
        assert!(!grantable(&temp_file("a.tiffx")));
        assert!(!grantable(&temp_file("a.eps")));
        assert!(!grantable(&temp_file("a.txt")));
        assert!(!grantable(&temp_file("noext")));
    }

    #[test]
    fn launch_only_grants_existing_pdfs() {
        let pdf = temp_file("launch.pdf");
        let txt = temp_file("launch.txt");
        let ai = temp_file("launch.ai");
        let cwd = pdf.parent().unwrap();
        let args = [
            "ProjectV.exe",
            txt.file_name().unwrap().to_str().unwrap(),
            "pv-t3b-missing-launch.pdf",
            pdf.file_name().unwrap().to_str().unwrap(),
            ai.file_name().unwrap().to_str().unwrap(),
        ];
        let paths = launch::file_paths(args.map(str::to_owned), cwd);
        let mut granted = Vec::new();
        grant_launch_paths(&paths, |path| granted.push(path.to_path_buf()));
        std::fs::remove_file(&txt).unwrap();
        std::fs::remove_file(&pdf).unwrap();
        std::fs::remove_file(&ai).unwrap();
        assert_eq!(
            granted,
            vec![pdf, ai],
            "only the existing PDF and AI files may get a launch grant"
        );
    }

    #[test]
    fn relative_directory_and_missing_are_refused() {
        std::fs::write("pv-t3a-rel.pdf", b"x").unwrap();
        assert!(!grantable(std::path::Path::new("pv-t3a-rel.pdf")));
        std::fs::remove_file("pv-t3a-rel.pdf").unwrap();
        let dir = std::env::temp_dir().join("pv-t3a-dir.pdf");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!grantable(&dir));
        assert!(!grantable(&std::env::temp_dir().join("pv-t3a-missing.pdf")));
        assert!(!grantable(std::path::Path::new(r"C:\pv-t3a-missing.PDF")));
    }
}

fn main() {
    let cwd = std::env::current_dir().expect("could not read launch directory");
    tauri::Builder::default()
        .manage(LaunchFiles(Mutex::new(launch::file_paths(std::env::args(), &cwd))))
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let paths = launch::file_paths(args, std::path::Path::new(&cwd));
            app.state::<LaunchFiles>().0.lock().unwrap().extend(paths);
            // Keep paths queued if the web listener has not loaded yet.
            let _ = app.emit("open-launch-files", ());
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            // The config window has "create": false so test mode can add its browser args.
            for cfg in &app.config().app.windows {
                let mut window = tauri::WebviewWindowBuilder::from_config(app.handle(), cfg)?;
                if let Some(args) = browser_args(test_dir().as_deref()) {
                    window = window.additional_browser_args(&args);
                }
                window.build()?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            take_launch_files,
            reopen_path,
            test_dir,
            test_merge_inputs,
            test_merge_target,
            test_save_target,
            wheel_log,
            project_d::open_in_d,
            project_d::set_d_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running Project V");
}
