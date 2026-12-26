use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != tray::MAIN_WINDOW_LABEL {
        return Err("Forbidden from this window".to_string());
    }
    Ok(())
}
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use crate::capture::{self, CapturedImage};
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

#[derive(Debug, Deserialize)]
pub struct BadgeCountInput {
    pub count: u32,
}

#[derive(Debug, Deserialize)]
pub struct QuickAskSubmitInput {
    pub text: String,
    #[serde(default)]
    pub focus_main: bool,
}

#[derive(Debug, Clone, Serialize)]
struct QuickAskSubmitEvent {
    text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_url: String,
    pub notes: Option<String>,
}

fn parse_semver(raw: &str) -> ((u64, u64, u64), Option<Vec<&str>>) {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = cleaned.split('+').next().unwrap_or("");
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p.split('.').collect::<Vec<_>>())),
        _ => (without_build, None),
    };
    let mut parts = core.split('.').map(|s| s.parse::<u64>().unwrap_or(0));
    (
        (
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
        ),
        pre,
    )
}

fn compare_prerelease(a: &[&str], b: &[&str]) -> std::cmp::Ordering {
    for (id_a, id_b) in a.iter().zip(b.iter()) {
        if id_a == id_b {
            continue;
        }
        let num_a = id_a.parse::<u64>();
        let num_b = id_b.parse::<u64>();
        return match (num_a, num_b) {
            (Ok(na), Ok(nb)) => na.cmp(&nb),
            (Ok(_), Err(_)) => std::cmp::Ordering::Less,
            (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
            (Err(_), Err(_)) => id_a.cmp(id_b),
        };
    }
    a.len().cmp(&b.len())
}

fn is_newer_semver(current: &str, latest: &str) -> bool {
    let (cur_core, cur_pre) = parse_semver(current);
    let (lat_core, lat_pre) = parse_semver(latest);
    if lat_core != cur_core {
        return lat_core > cur_core;
    }
    match (cur_pre, lat_pre) {
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (None, None) => false,
        (Some(cp), Some(lp)) => compare_prerelease(&lp, &cp) == std::cmp::Ordering::Greater,
    }
}

// 1. pqc_get_pairing_record () -> TauriPairingRecord | null
#[tauri::command]
pub fn pqc_get_pairing_record(
    window: WebviewWindow,
    state: State<'_, AppCryptoState>,
) -> Result<Option<TauriPairingRecord>, String> {
    ensure_main_window(&window)?;
    state.get_pairing_record()
}

// 2. pqc_prepare_pairing_identity () -> PreparedPairingIdentity
#[tauri::command]
pub fn pqc_prepare_pairing_identity(
    window: WebviewWindow,
    state: State<'_, AppCryptoState>,
) -> Result<PreparedPairingIdentity, String> {
    ensure_main_window(&window)?;
    state.prepare_pairing_identity()
}

// 3. pqc_commit_pairing_identity (input) -> TauriPairingRecord
#[tauri::command]
pub fn pqc_commit_pairing_identity(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppCryptoState>,
    input: CommitPairingInput,
) -> Result<TauriPairingRecord, String> {
    ensure_main_window(&window)?;
    let prev_server_id = state.get_pairing_record()?.map(|r| r.server_id);
    let record = state.commit_pairing_identity(input)?;
    if prev_server_id.as_deref() != Some(record.server_id.as_str()) {
        let _ = media_protocol::clear_media_cache(&app);
    }
    Ok(record)
}

// 4. pqc_clear_identity () -> null
#[tauri::command]
pub fn pqc_clear_identity(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppCryptoState>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    state.clear_identity()?;
    let _ = media_protocol::clear_media_cache(&app);
    Ok(())
}

// 5. pqc_create_ephemeral_kem () -> EphemeralKemPublic
#[tauri::command]
pub fn pqc_create_ephemeral_kem(
    window: WebviewWindow,
    state: State<'_, AppCryptoState>,
) -> Result<EphemeralKemPublic, String> {
    ensure_main_window(&window)?;
    state.create_ephemeral_kem()
}

// 6. pqc_complete_handshake_challenge (input) -> HandshakeProveResult
#[tauri::command]
pub fn pqc_complete_handshake_challenge(
    window: WebviewWindow,
    state: State<'_, AppCryptoState>,
    input: CompleteHandshakeInput,
) -> Result<HandshakeProveResult, String> {
    ensure_main_window(&window)?;
    state.complete_handshake_challenge(input)
}

// 7. pqc_activate_session (input) -> { bearer_token }
#[tauri::command]
pub fn pqc_activate_session(
    window: WebviewWindow,
    state: State<'_, AppCryptoState>,
    input: ActivateSessionInput,
) -> Result<BearerTokenResult, String> {
    ensure_main_window(&window)?;
    state.activate_session(input)
}

// 8. pqc_refresh_session_epoch (input) -> { bearer_token }
#[tauri::command]
pub fn pqc_refresh_session_epoch(
    window: WebviewWindow,
    state: State<'_, AppCryptoState>,
    input: RefreshSessionEpochInput,
) -> Result<BearerTokenResult, String> {
    ensure_main_window(&window)?;
    state.refresh_session_epoch(input)
}

// 9. pqc_get_bearer_token () -> string | null
#[tauri::command]
pub fn pqc_get_bearer_token(
    window: WebviewWindow,
    state: State<'_, AppCryptoState>,
) -> Result<Option<String>, String> {
    ensure_main_window(&window)?;
    state.get_bearer_token()
}

// 10. media_save_to_disk (input) -> boolean
#[tauri::command]
pub async fn media_save_to_disk(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppCryptoState>,
    input: MediaSaveInput,
) -> Result<bool, String> {
    ensure_main_window(&window)?;
    media_protocol::save_media_to_disk(&app, state.inner(), &input.media_id, &input.suggested_filename)
        .await
}

// 11. media_clear_cache () -> { freed_bytes }
#[tauri::command]
pub fn media_clear_cache(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<ClearCacheResult, String> {
    ensure_main_window(&window)?;
    let freed_bytes = media_protocol::clear_media_cache(&app)?;
    Ok(ClearCacheResult { freed_bytes })
}

// 12. system_notify (input) -> null
#[tauri::command]
pub fn system_notify(
    window: WebviewWindow,
    app: AppHandle,
    input: NotifyInput,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    app.notification()
        .builder()
        .title(&input.title)
        .body(&input.body)
        .show()
        .map_err(|e| format!("Failed to display notification: {e}"))
}

// 13. system_open_external_url (input) -> null
#[tauri::command]
pub fn system_open_external_url(
    window: WebviewWindow,
    app: AppHandle,
    input: OpenExternalUrlInput,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let raw = input.url.trim();
    let parsed = tauri::Url::parse(raw).map_err(|e| format!("Invalid external URL: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http/https external URLs are permitted".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("External URL must include a host".to_string());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("Failed to open external URL: {e}"))
}

// 14. system_set_close_to_tray (input) -> null
#[tauri::command]
pub fn system_set_close_to_tray(
    window: WebviewWindow,
    state: State<'_, TrayState>,
    input: CloseToTrayInput,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    state.set_close_to_tray(input.enabled);
    Ok(())
}

// 15. system_set_global_shortcut (input) -> null
#[tauri::command]
pub fn system_set_global_shortcut(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, TrayState>,
    input: GlobalShortcutInput,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    tray::set_global_shortcut(&app, state.inner(), input.accelerator)
}

// 16. system_set_badge_count (input) -> null
#[tauri::command]
pub fn system_set_badge_count(
    window: WebviewWindow,
    app: AppHandle,
    input: BadgeCountInput,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    tray::set_unread_badge(&app, input.count)
}

// 17. system_capture_screen () -> CapturedImage | null
#[tauri::command]
pub async fn system_capture_screen(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Option<CapturedImage>, String> {
    ensure_main_window(&window)?;
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || capture::capture_screen_interactive(&handle))
        .await
        .map_err(|e| format!("截图任务异常: {e}"))?
}

// 18. system_hide_quick_ask () -> null
#[tauri::command]
pub fn system_hide_quick_ask(app: AppHandle) -> Result<(), String> {
    tray::hide_quick_ask_window(&app);
    Ok(())
}

// 20. system_send_quick_ask (input) -> null
#[tauri::command]
pub fn system_send_quick_ask(
    app: AppHandle,
    state: State<'_, AppCryptoState>,
    input: QuickAskSubmitInput,
) -> Result<(), String> {
    let text = input.text.trim().to_string();
    if text.is_empty() {
        return Ok(());
    }
    if state.get_bearer_token()?.is_none() {
        return Err("请先在主窗口完成配对并建立连接".to_string());
    }
    app.emit_to(
        tray::MAIN_WINDOW_LABEL,
        "hato://quick-ask-submit",
        QuickAskSubmitEvent { text },
    )
    .map_err(|e| format!("发送快速提问失败: {e}"))?;
    tray::hide_quick_ask_window(&app);
    if input.focus_main {
        tray::show_main_window(&app);
    }
    Ok(())
}

// 21. system_set_quick_ask_shortcut (input) -> null
#[tauri::command]
pub fn system_set_quick_ask_shortcut(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, TrayState>,
    input: GlobalShortcutInput,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    tray::set_quick_ask_shortcut(&app, state.inner(), input.accelerator)
}

// 22. system_check_update () -> UpdateCheckResult
#[tauri::command]
pub async fn system_check_update(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<UpdateCheckResult, String> {
    ensure_main_window(&window)?;
    let current = app.package_info().version.to_string();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent(format!("Hato-Desktop/{current}"))
        .build()
        .map_err(|e| format!("创建更新检查客户端失败: {e}"))?;

    let resp = client
        .get("https://api.github.com/repos/peach0x33a/hato/releases/latest")
        .send()
        .await
        .map_err(|e| format!("检查更新失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("检查更新返回 HTTP {}", resp.status().as_u16()));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("读取更新信息失败: {e}"))?;
    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("解析更新信息失败: {e}"))?;

    let tag = json
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or(&current);
    let latest = tag.trim_start_matches(['v', 'V']).to_string();
    let default_release_url = "https://github.com/peach0x33a/hato/releases/latest";
    let release_url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|u| u.starts_with("https://github.com/peach0x33a/hato/releases/"))
        .unwrap_or(default_release_url)
        .to_string();
    let notes = json
        .get("body")
        .and_then(|v| v.as_str())
        .map(|s| s.chars().take(600).collect::<String>());

    Ok(UpdateCheckResult {
        has_update: is_newer_semver(&current, &latest),
        current_version: current,
        latest_version: latest,
        release_url,
        notes,
    })
}

#[cfg(test)]
mod tests {
    use super::is_newer_semver;

    #[test]
    fn semver_comparison_handles_prefixes_and_prerelease() {
        assert!(is_newer_semver("0.2.0", "v0.2.1"));
        assert!(is_newer_semver("0.2.0", "0.3.0"));
        assert!(is_newer_semver("0.2.0", "1.0.0"));
        assert!(!is_newer_semver("0.2.0", "v0.2.0"));
        assert!(!is_newer_semver("0.2.1", "0.2.0"));
        assert!(!is_newer_semver("0.2.0", "v0.2.0-beta.1"));
    }
}
