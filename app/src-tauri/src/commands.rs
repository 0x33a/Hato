use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use crate::media_protocol;
use crate::tray::{self, TrayState};
use crate::vault::{
    ActivateSessionInput, AppCryptoState, BearerTokenResult, CommitPairingInput,
    CompleteHandshakeInput, EphemeralKemPublic, HandshakeProveResult, PreparedPairingIdentity,
    RefreshSessionEpochInput, TauriPairingRecord,
};

#[derive(Debug, Deserialize)]
pub struct MediaSaveInput {
    pub media_id: String,
    pub suggested_filename: String,
}

#[derive(Debug, Serialize)]
pub struct ClearCacheResult {
    pub freed_bytes: u64,
}

#[derive(Debug, Deserialize)]
pub struct NotifyInput {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Deserialize)]
pub struct OpenExternalUrlInput {
    pub url: String,
}

#[derive(Debug, Deserialize)]
pub struct CloseToTrayInput {
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
pub struct GlobalShortcutInput {
    pub accelerator: Option<String>,
}

// 1. pqc_get_pairing_record () -> TauriPairingRecord | null
#[tauri::command]
pub fn pqc_get_pairing_record(
    state: State<'_, AppCryptoState>,
) -> Result<Option<TauriPairingRecord>, String> {
    state.get_pairing_record()
}

// 2. pqc_prepare_pairing_identity () -> PreparedPairingIdentity
#[tauri::command]
pub fn pqc_prepare_pairing_identity(
    state: State<'_, AppCryptoState>,
) -> Result<PreparedPairingIdentity, String> {
    state.prepare_pairing_identity()
}

// 3. pqc_commit_pairing_identity (input) -> TauriPairingRecord
#[tauri::command]
pub fn pqc_commit_pairing_identity(
    state: State<'_, AppCryptoState>,
    input: CommitPairingInput,
) -> Result<TauriPairingRecord, String> {
    state.commit_pairing_identity(input)
}

// 4. pqc_clear_identity () -> null
#[tauri::command]
pub fn pqc_clear_identity(state: State<'_, AppCryptoState>) -> Result<(), String> {
    state.clear_identity()
}

// 5. pqc_create_ephemeral_kem () -> EphemeralKemPublic
#[tauri::command]
pub fn pqc_create_ephemeral_kem(
    state: State<'_, AppCryptoState>,
) -> Result<EphemeralKemPublic, String> {
    state.create_ephemeral_kem()
}

// 6. pqc_complete_handshake_challenge (input) -> HandshakeProveResult
#[tauri::command]
pub fn pqc_complete_handshake_challenge(
    state: State<'_, AppCryptoState>,
    input: CompleteHandshakeInput,
) -> Result<HandshakeProveResult, String> {
    state.complete_handshake_challenge(input)
}

// 7. pqc_activate_session (input) -> { bearer_token }
#[tauri::command]
pub fn pqc_activate_session(
    state: State<'_, AppCryptoState>,
    input: ActivateSessionInput,
) -> Result<BearerTokenResult, String> {
    state.activate_session(input)
}

// 8. pqc_refresh_session_epoch (input) -> { bearer_token }
#[tauri::command]
pub fn pqc_refresh_session_epoch(
    state: State<'_, AppCryptoState>,
    input: RefreshSessionEpochInput,
) -> Result<BearerTokenResult, String> {
    state.refresh_session_epoch(input)
}

// 9. pqc_get_bearer_token () -> string | null
#[tauri::command]
pub fn pqc_get_bearer_token(state: State<'_, AppCryptoState>) -> Result<Option<String>, String> {
    state.get_bearer_token()
}

// 10. media_save_to_disk (input) -> boolean
#[tauri::command]
pub async fn media_save_to_disk(
    app: AppHandle,
    state: State<'_, AppCryptoState>,
    input: MediaSaveInput,
) -> Result<bool, String> {
    media_protocol::save_media_to_disk(&app, state.inner(), &input.media_id, &input.suggested_filename)
        .await
}

// 11. media_clear_cache () -> { freed_bytes }
#[tauri::command]
pub fn media_clear_cache(app: AppHandle) -> Result<ClearCacheResult, String> {
    let freed_bytes = media_protocol::clear_media_cache(&app)?;
    Ok(ClearCacheResult { freed_bytes })
}

// 12. system_notify (input) -> null
#[tauri::command]
pub fn system_notify(app: AppHandle, input: NotifyInput) -> Result<(), String> {
    app.notification()
        .builder()
        .title(&input.title)
        .body(&input.body)
        .show()
        .map_err(|e| format!("Failed to display notification: {e}"))
}

// 13. system_open_external_url (input) -> null
#[tauri::command]
pub fn system_open_external_url(app: AppHandle, input: OpenExternalUrlInput) -> Result<(), String> {
    let url = input.url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Only http/https external URLs are permitted".to_string());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("Failed to open external URL: {e}"))
}

// 14. system_set_close_to_tray (input) -> null
#[tauri::command]
pub fn system_set_close_to_tray(
    state: State<'_, TrayState>,
    input: CloseToTrayInput,
) -> Result<(), String> {
    state.set_close_to_tray(input.enabled);
    Ok(())
}

// 15. system_set_global_shortcut (input) -> null
#[tauri::command]
pub fn system_set_global_shortcut(
    app: AppHandle,
    state: State<'_, TrayState>,
    input: GlobalShortcutInput,
) -> Result<(), String> {
    tray::set_global_shortcut(&app, state.inner(), input.accelerator)
}
