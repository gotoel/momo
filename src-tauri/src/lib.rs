mod packs;

use std::path::PathBuf;
use tauri::{ipc::Response, AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

/// The pack URL this install uses and its local cache folder.
fn pack_source(app: &AppHandle) -> Result<(String, PathBuf), String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let url = packs::configured_url(&data);
    let dir = packs::cache_dir(&data, &url);
    Ok((url, dir))
}

/// Which sticker pack this install follows (set by the installer's MOMO_PACK).
#[tauri::command]
fn pack_url(app: AppHandle) -> Result<String, String> {
    Ok(pack_source(&app)?.0)
}

/// Download any new stickers from this install's pack.
#[tauri::command]
async fn sync_pack(app: AppHandle) -> Result<packs::SyncResult, String> {
    let (url, dir) = pack_source(&app)?;
    tauri::async_runtime::spawn_blocking(move || packs::sync(&dir, &url))
        .await
        .map_err(|e| e.to_string())?
}

fn pack_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(pack_source(app)?.1)
}

/// Read a file of the local pack (`pack.json` or `images/<hash>.webp`) as raw bytes.
#[tauri::command]
fn read_pack_file(app: AppHandle, path: String) -> Result<Response, String> {
    if !packs::safe_rel_path(&path) {
        return Err(format!("not a pack file: {path}"));
    }
    let data = std::fs::read(pack_dir(&app)?.join(&path)).map_err(|e| e.to_string())?;
    Ok(Response::new(data))
}

/// Cursor position relative to the window's top-left, in logical (CSS) pixels.
/// Returns None when the platform can't report it (e.g. native Wayland).
#[tauri::command]
fn cursor_local(window: WebviewWindow) -> Option<(f64, f64)> {
    let cursor = window.cursor_position().ok()?;
    let origin = window.inner_position().ok()?;
    let scale = window.scale_factor().ok()?;
    Some((
        (cursor.x - origin.x as f64) / scale,
        (cursor.y - origin.y as f64) / scale,
    ))
}

/// Resize the square window to `size` logical px in one call, keeping the point
/// at fraction (ax, ay) of the window fixed: (0.5, 0.5) = center, (0, 0) = top-left.
#[tauri::command]
fn resize_window(window: WebviewWindow, size: f64, ax: f64, ay: f64) -> Result<(), String> {
    let err = |e: tauri::Error| e.to_string();
    let scale = window.scale_factor().map_err(err)?;
    let pos = window.outer_position().map_err(err)?;
    let cur = window.outer_size().map_err(err)?;
    let new = (size * scale).round();
    let x = pos.x as f64 + (cur.width as f64 - new) * ax;
    let y = pos.y as f64 + (cur.height as f64 - new) * ay;
    window
        .set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))
        .map_err(err)?;
    window
        .set_size(PhysicalSize::new(new as u32, new as u32))
        .map_err(err)?;
    Ok(())
}

/// Whether the left mouse button is physically held right now. Window drags
/// run in the OS, which swallows the release, so this is how the sticker knows
/// it was dropped. None where the platform can't say (Linux), and the caller
/// falls back to "the window stopped moving".
#[tauri::command]
fn mouse_down() -> Option<bool> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
        // High bit set = button currently down.
        Some(unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } as u16 & 0x8000 != 0)
    }
    #[cfg(target_os = "macos")]
    {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
        }
        const COMBINED_SESSION_STATE: i32 = 0;
        const LEFT_BUTTON: u32 = 0;
        Some(unsafe { CGEventSourceButtonState(COMBINED_SESSION_STATE, LEFT_BUTTON) })
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        None
    }
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Wayland ignores always-on-top and client-side window positioning.
    // Run through XWayland instead so the sticker behaves like on X11.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WAYLAND_DISPLAY").is_some()
        && std::env::var_os("MOMO_NATIVE_WAYLAND").is_none()
    {
        std::env::set_var("GDK_BACKEND", "x11");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            cursor_local,
            resize_window,
            mouse_down,
            pack_url,
            sync_pack,
            read_pack_file,
            quit
        ])
        .setup(|_app| {
            // Menu-bar only app: no Dock icon on macOS.
            #[cfg(target_os = "macos")]
            _app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running momo");
}
