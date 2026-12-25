use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const MAIN_WINDOW_LABEL: &str = "main";
const MENU_SHOW_ID: &str = "show_hato";
const MENU_QUIT_ID: &str = "quit_hato";

pub struct TrayState {
    close_to_tray: AtomicBool,
    current_shortcut: Mutex<Option<String>>,
}

impl Default for TrayState {
    fn default() -> Self {
        Self {
            close_to_tray: AtomicBool::new(true),
            current_shortcut: Mutex::new(None),
        }
    }
}

impl TrayState {
    pub fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Relaxed)
    }

    pub fn set_close_to_tray(&self, enabled: bool) {
        self.close_to_tray.store(enabled, Ordering::Relaxed);
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = window.hide();
        } else {
            show_main_window(app);
        }
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, "显示 Hato", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "退出 Hato", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("hato-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW_ID => show_main_window(app),
            MENU_QUIT_ID => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    #[cfg(target_os = "macos")]
    {
        match tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png")) {
            Ok(icon) => {
                builder = builder.icon_templated(icon);
            }
            Err(_) => {
                if let Some(icon) = app.default_window_icon().cloned() {
                    builder = builder.icon(icon);
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon(icon);
        }
    }

    let _tray = builder.build(app)?;
    Ok(())
}

pub fn set_global_shortcut(
    app: &AppHandle,
    state: &TrayState,
    accelerator: Option<String>,
) -> Result<(), String> {
    let mut current = state
        .current_shortcut
        .lock()
        .map_err(|_| "Shortcut state lock poisoned".to_string())?;

    if let Some(prev) = current.take() {
        let _ = app.global_shortcut().unregister(prev.as_str());
    }

    if let Some(accel) = accelerator.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        app.global_shortcut()
            .on_shortcut(accel.as_str(), |app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    toggle_main_window(app);
                }
            })
            .map_err(|e| format!("Failed to register global shortcut '{accel}': {e}"))?;
        *current = Some(accel);
    }

    Ok(())
}
