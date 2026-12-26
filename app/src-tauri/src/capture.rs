use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::pqc::random_handle;

#[derive(Debug, Clone, Serialize)]
pub struct CapturedImage {
    pub bytes_base64: String,
    pub mime_type: String,
    pub filename: String,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn temp_capture_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("无法获取缓存目录: {e}"))?;
    let dir = base.join("captures");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建截图缓存目录: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("无法设置截图缓存目录权限: {e}"))?;
    }
    let name = random_handle("capture")?;
    Ok(dir.join(format!("{name}.png")))
}

#[cfg(target_os = "macos")]
pub fn capture_screen_interactive(app: &AppHandle) -> Result<Option<CapturedImage>, String> {
    let tmp_path = temp_capture_path(app)?;
    let status = std::process::Command::new("/usr/sbin/screencapture")
        .args(["-i", "-x"])
        .arg(&tmp_path)
        .status()
        .map_err(|e| format!("无法启动系统截图工具: {e}"))?;

    if !status.success() || !tmp_path.exists() {
        let _ = std::fs::remove_file(&tmp_path);
        return Ok(None);
    }

    let bytes = std::fs::read(&tmp_path).map_err(|e| format!("读取截图失败: {e}"))?;
    let _ = std::fs::remove_file(&tmp_path);
    if bytes.is_empty() {
        return Ok(None);
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok(Some(CapturedImage {
        bytes_base64: STANDARD.encode(&bytes),
        mime_type: "image/png".to_string(),
        filename: format!("screenshot_{ts}.png"),
    }))
}

#[cfg(target_os = "linux")]
pub fn capture_screen_interactive(app: &AppHandle) -> Result<Option<CapturedImage>, String> {
    let tmp_path = temp_capture_path(app)?;
    let tools: [(&str, Vec<String>); 2] = [
        (
            "gnome-screenshot",
            vec!["-a".into(), "-f".into(), tmp_path.to_string_lossy().into_owned()],
        ),
        ("import", vec![tmp_path.to_string_lossy().into_owned()]),
    ];

    let mut invoked = false;
    for (bin, args) in &tools {
        if let Ok(status) = std::process::Command::new(bin).args(args).status() {
            invoked = true;
            if status.success() && tmp_path.exists() {
                let bytes = std::fs::read(&tmp_path).map_err(|e| format!("读取截图失败: {e}"))?;
                let _ = std::fs::remove_file(&tmp_path);
                if bytes.is_empty() {
                    return Ok(None);
                }
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                return Ok(Some(CapturedImage {
                    bytes_base64: STANDARD.encode(&bytes),
                    mime_type: "image/png".to_string(),
                    filename: format!("screenshot_{ts}.png"),
                }));
            }
            let _ = std::fs::remove_file(&tmp_path);
        }
    }

    let _ = std::fs::remove_file(&tmp_path);
    if !invoked {
        return Err("未找到截图工具（请安装 gnome-screenshot 或 ImageMagick import）".to_string());
    }
    Ok(None)
}

#[cfg(target_os = "windows")]
pub fn capture_screen_interactive(_app: &AppHandle) -> Result<Option<CapturedImage>, String> {
    Err("请使用 Win+Shift+S 截图后直接粘贴到输入框".to_string())
}
