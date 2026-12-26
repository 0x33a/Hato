use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const QUICK_ASK_WINDOW_LABEL: &str = "quick-ask";
const MENU_SHOW_ID: &str = "show_hato";
const MENU_QUICK_ASK_ID: &str = "quick_ask_hato";
const MENU_QUIT_ID: &str = "quit_hato";
const TRAY_ID: &str = "hato-tray";

pub struct TrayState {
    close_to_tray: AtomicBool,
    current_shortcut: Mutex<Option<String>>,
    quick_ask_shortcut: Mutex<Option<String>>,
}

impl Default for TrayState {
    fn default() -> Self {
        Self {
            close_to_tray: AtomicBool::new(true),
            current_shortcut: Mutex::new(None),
            quick_ask_shortcut: Mutex::new(None),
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

pub fn hide_quick_ask_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(QUICK_ASK_WINDOW_LABEL) {
        let _ = win.hide();
    }
}

static QUICK_ASK_CREATING: AtomicBool = AtomicBool::new(false);

pub fn toggle_quick_ask_window(app: &AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(QUICK_ASK_WINDOW_LABEL) {
        let visible = win.is_visible().unwrap_or(false);
        let focused = win.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = win.hide();
        } else {
            let _ = win.show();
            let _ = win.set_focus();
        }
        return Ok(());
    }

    if QUICK_ASK_CREATING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Ok(());
    }

    // Create WebviewWindow on a dedicated thread to avoid Windows deadlocks inside
    // synchronous tray menu / global shortcut event handlers (documented by Tauri v2).
    let app_handle = app.clone();
    std::thread::spawn(move || {
        let result = WebviewWindowBuilder::new(
            &app_handle,
            QUICK_ASK_WINDOW_LABEL,
            WebviewUrl::App("index.html?mode=quick-ask".into()),
        )
        .title("快速提问")
        .inner_size(560.0, 82.0)
        .center()
        .decorations(false)
        .always_on_top(true)
        .resizable(false)
        .skip_taskbar(true)
        .focused(true)
        .build();
        match result {
            Ok(win) => {
                let _ = win.show();
                let _ = win.set_focus();
            }
            Err(err) => {
                eprintln!("[tray] Failed to create Quick Ask window: {err}");
            }
        }
        QUICK_ASK_CREATING.store(false, Ordering::Release);
    });
    Ok(())
}

pub fn set_unread_badge(app: &AppHandle, count: u32) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let badge = if count == 0 { None } else { Some(count as i64) };
        let _ = win.set_badge_count(badge);
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if count == 0 {
            "Hato".to_string()
        } else {
            format!("Hato（{count} 条未读）")
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    Ok(())
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, MENU_SHOW_ID, "显示 Hato", true, None::<&str>)?;
    let quick_ask_item = MenuItem::with_id(app, MENU_QUICK_ASK_ID, "快速提问", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "退出 Hato", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quick_ask_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Hato")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW_ID => show_main_window(app),
            MENU_QUICK_ASK_ID => {
                let _ = toggle_quick_ask_window(app);
            }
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

fn register_main_shortcut(app: &AppHandle, accel: &str) -> Result<(), String> {
    app.global_shortcut()
        .on_shortcut(accel, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_main_window(app);
            }
        })
        .map_err(|e| format!("Failed to register global shortcut '{accel}': {e}"))
}

fn register_quick_ask_shortcut(app: &AppHandle, accel: &str) -> Result<(), String> {
    app.global_shortcut()
        .on_shortcut(accel, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let _ = toggle_quick_ask_window(app);
            }
        })
        .map_err(|e| format!("Failed to register Quick Ask shortcut '{accel}': {e}"))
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

    let prev = current.take();
    if let Some(ref p) = prev {
        let _ = app.global_shortcut().unregister(p.as_str());
    }

    if let Some(accel) = accelerator.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        if let Err(err) = register_main_shortcut(app, accel.as_str()) {
            if let Some(ref p) = prev {
                let _ = register_main_shortcut(app, p.as_str());
            }
            *current = prev;
            return Err(err);
        }
        *current = Some(accel);
    }

    Ok(())
}

pub fn set_quick_ask_shortcut(
    app: &AppHandle,
    state: &TrayState,
    accelerator: Option<String>,
) -> Result<(), String> {
    let mut current = state
        .quick_ask_shortcut
        .lock()
        .map_err(|_| "Quick Ask shortcut state lock poisoned".to_string())?;

    let prev = current.take();
    if let Some(ref p) = prev {
        let _ = app.global_shortcut().unregister(p.as_str());
    }

    if let Some(accel) = accelerator.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        if let Err(err) = register_quick_ask_shortcut(app, accel.as_str()) {
            if let Some(ref p) = prev {
                let _ = register_quick_ask_shortcut(app, p.as_str());
            }
            *current = prev;
            return Err(err);
        }
        *current = Some(accel);
    }

    Ok(())
}
