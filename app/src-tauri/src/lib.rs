mod capture;
mod commands;
mod media_protocol;
mod pqc;
mod tray;
mod vault;

use tauri::{Manager, WindowEvent};
use tray::TrayState;
use vault::AppCryptoState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&["quick-ask"])
                .build(),
        )
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol("hato-media", |ctx, request, responder| {
            media_protocol::handle_media_protocol(ctx.app_handle(), request, responder);
        })
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .expect("failed to resolve app data dir");
            app.manage(AppCryptoState::load(data_dir));
            app.manage(TrayState::default());

            if let Err(err) = tray::setup_tray(app.handle()) {
                eprintln!("[tray] Failed to initialize system tray: {err}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == tray::QUICK_ASK_WINDOW_LABEL {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
                if window.label() == tray::MAIN_WINDOW_LABEL {
                    let tray_state = window.state::<TrayState>();
                    if tray_state.close_to_tray() {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        window.app_handle().exit(0);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::pqc_get_pairing_record,
            commands::pqc_prepare_pairing_identity,
            commands::pqc_commit_pairing_identity,
            commands::pqc_clear_identity,
            commands::pqc_create_ephemeral_kem,
            commands::pqc_complete_handshake_challenge,
            commands::pqc_activate_session,
            commands::pqc_refresh_session_epoch,
            commands::pqc_get_bearer_token,
            commands::media_save_to_disk,
            commands::media_clear_cache,
            commands::system_notify,
            commands::system_open_external_url,
            commands::system_set_close_to_tray,
            commands::system_set_global_shortcut,
            commands::system_set_badge_count,
            commands::system_capture_screen,
            commands::system_hide_quick_ask,
            commands::system_send_quick_ask,
            commands::system_set_quick_ask_shortcut,
            commands::system_check_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hato Tauri application");
}
