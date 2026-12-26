use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, UriSchemeResponder};
use tauri_plugin_dialog::DialogExt;

use crate::pqc::{random_handle, sha256_bytes};
use crate::vault::AppCryptoState;

const CACHE_DIR_NAME: &str = "media-cache";
const MAX_CACHE_BYTES: u64 = 500 * 1024 * 1024; // 500 MB LRU cap
const MAX_DOWNLOAD_BYTES: usize = 128 * 1024 * 1024; // 128 MiB single object cap

static CACHE_GEN: AtomicU64 = AtomicU64::new(0);
static HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    match HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("Failed to build media HTTP client: {e}"))
    }) {
        Ok(client) => Ok(client),
        Err(err) => Err(err.clone()),
    }
}

pub fn media_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache dir: {e}"))?;
    let dir = base.join(CACHE_DIR_NAME);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create media cache dir: {e}"))?;
    Ok(dir)
}

fn is_valid_media_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn parse_media_request(uri: &str) -> Option<(String, Option<String>)> {
    // Supports:
    //   hato-media://localhost/<media_id>?variant=thumb|orig
    //   http://hato-media.localhost/<media_id>?variant=thumb|orig
    let without_scheme = uri
        .strip_prefix("hato-media://")
        .or_else(|| uri.strip_prefix("http://"))
        .or_else(|| uri.strip_prefix("https://"))?;
    let path_and_query = without_scheme.split_once('/')?.1;
    let (raw_id, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    let media_id = raw_id.trim_matches('/');
    if !is_valid_media_id(media_id) {
        return None;
    }
    let variant = query.and_then(|q| {
        q.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            if k == "variant" && (v == "thumb" || v == "orig") {
                Some(v.to_string())
            } else {
                None
            }
        })
    });
    Some((media_id.to_string(), variant))
}

fn cache_key(server_id: &str, media_id: &str, variant: Option<&str>) -> String {
    let norm_variant = if variant == Some("thumb") { "thumb" } else { "orig" };
    let input = format!("{server_id}\0{media_id}\0{norm_variant}");
    hex::encode(sha256_bytes(input.as_bytes()))
}

fn sanitize_content_type(raw: &str) -> (&'static str, String, bool) {
    let base = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_active = base.is_empty()
        || base.contains("html")
        || base.contains("svg")
        || base.contains("javascript")
        || base.contains("ecmascript")
        || base.contains("xml");
    if is_active {
        ("attachment", "application/octet-stream".to_string(), true)
    } else {
        ("inline", raw.trim().to_string(), false)
    }
}

fn error_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, "sandbox")
        .header(header::CACHE_CONTROL, "no-store")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn build_media_response(
    bytes: Vec<u8>,
    content_type: &str,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let total = bytes.len();
    let (disposition, safe_ctype, force_attachment) = sanitize_content_type(content_type);

    if let Some(raw_range) = range_header {
        let Some((start, end)) = parse_range_header(raw_range, total) else {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .header(header::CONTENT_SECURITY_POLICY, "sandbox")
                .body(Vec::new())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        };
        let slice = bytes[start..=end].to_vec();
        let len = slice.len();
        let mut builder = Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, safe_ctype)
            .header(header::CONTENT_LENGTH, len.to_string())
            .header(
                header::CONTENT_RANGE,
                format!("bytes {start}-{end}/{total}"),
            )
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::CONTENT_SECURITY_POLICY, "sandbox");
        if force_attachment {
            builder = builder.header(header::CONTENT_DISPOSITION, disposition);
        }
        return builder
            .body(slice)
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, safe_ctype)
        .header(header::CONTENT_LENGTH, total.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, "sandbox");
    if force_attachment {
        builder = builder.header(header::CONTENT_DISPOSITION, disposition);
    }
    builder
        .body(bytes)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn parse_range_header(header_val: &str, total: usize) -> Option<(usize, usize)> {
    if total == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.is_empty() {
        if end_s.is_empty() {
            return None;
        }
        let suffix: usize = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: usize = start_s.parse().ok()?;
    let end: usize = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse().ok()?
    };
    if start >= total || start > end {
        return None;
    }
    Some((start, end.min(total - 1)))
}

async fn fetch_or_read_cached(
    cache_dir: &Path,
    state: &AppCryptoState,
    media_id: &str,
    variant: Option<&str>,
) -> Result<(Vec<u8>, String), (StatusCode, String)> {
    // Verify active session & pinned server identity BEFORE reading cached bytes.
    let gen = CACHE_GEN.load(Ordering::Acquire);
    let (server_url, server_id, token) = state
        .get_media_auth()
        .map_err(|e| (StatusCode::UNAUTHORIZED, e))?;

    let key = cache_key(&server_id, media_id, variant);
    let data_path = cache_dir.join(&key);
    let meta_path = cache_dir.join(format!("{key}.ctype"));

    if data_path.exists() {
        if let Ok(bytes) = tokio::fs::read(&data_path).await {
            let ctype = tokio::fs::read_to_string(&meta_path)
                .await
                .unwrap_or_else(|_| "application/octet-stream".to_string());
            let touch_target = data_path.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = touch_file(&touch_target);
            })
            .await;
            return Ok((bytes, ctype));
        }
    }

    let mut url = format!("{server_url}/api/app/v1/media/{media_id}");
    if let Some(v) = variant {
        url.push_str(&format!("?variant={v}"));
    }

    let client = shared_http_client().map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let mut resp = client
        .get(&url)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Media fetch failed: {e}")))?;

    let status = resp.status();
    if !status.is_success() {
        let mapped = StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        return Err((mapped, format!("Upstream media returned HTTP {status}")));
    }

    if let Some(cl) = resp.content_length() {
        if cl as usize > MAX_DOWNLOAD_BYTES {
            return Err((StatusCode::PAYLOAD_TOO_LARGE, "Media object exceeds 64 MiB limit".to_string()));
        }
    }

    let ctype = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();

    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("Failed reading media body: {e}")))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_DOWNLOAD_BYTES {
            return Err((StatusCode::PAYLOAD_TOO_LARGE, "Media object exceeds 64 MiB limit".to_string()));
        }
        bytes.extend_from_slice(&chunk);
    }

    if CACHE_GEN.load(Ordering::Acquire) == gen {
        if let Ok(suffix) = random_handle("mc") {
            let meta_tmp = cache_dir.join(format!("{key}.ctype.{suffix}"));
            let data_tmp = cache_dir.join(format!("{key}.{suffix}"));
            if tokio::fs::write(&meta_tmp, ctype.as_bytes()).await.is_ok()
                && tokio::fs::rename(&meta_tmp, &meta_path).await.is_ok()
            {
                if tokio::fs::write(&data_tmp, &bytes).await.is_ok() {
                    if tokio::fs::rename(&data_tmp, &data_path).await.is_err() {
                        let _ = tokio::fs::remove_file(&data_tmp).await;
                    }
                } else {
                    let _ = tokio::fs::remove_file(&data_tmp).await;
                }
            } else {
                let _ = tokio::fs::remove_file(&meta_tmp).await;
            }
        }
    }

    let dir_owned = cache_dir.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || {
        let _ = evict_lru_if_needed(&dir_owned, MAX_CACHE_BYTES);
    })
    .await;

    Ok((bytes, ctype))
}

fn touch_file(path: &Path) -> std::io::Result<()> {
    let f = fs::OpenOptions::new().write(true).open(path)?;
    f.set_modified(SystemTime::now())
}

fn evict_lru_if_needed(dir: &Path, limit: u64) -> std::io::Result<()> {
    let mut entries: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total: u64 = 0;

    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("ctype") {
            continue;
        }
        let meta = entry.metadata()?;
        if !meta.is_file() {
            continue;
        }
        let len = meta.len();
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        total += len;
        entries.push((path, len, mtime));
    }

    if total <= limit {
        return Ok(());
    }

    entries.sort_by_key(|(_, _, mtime)| *mtime);
    for (path, len, _) in entries {
        if total <= limit {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
        let mut meta_path = path.clone();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        meta_path.set_file_name(format!("{name}.ctype"));
        let _ = fs::remove_file(meta_path);
    }
    Ok(())
}

pub fn handle_media_protocol(
    app: &AppHandle,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let uri = request.uri().to_string();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let Some((media_id, variant)) = parse_media_request(&uri) else {
        responder.respond(error_response(StatusCode::BAD_REQUEST, "Invalid media URI"));
        return;
    };

    let cache_dir = match media_cache_dir(app) {
        Ok(d) => d,
        Err(e) => {
            responder.respond(error_response(StatusCode::INTERNAL_SERVER_ERROR, &e));
            return;
        }
    };

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app_handle.state::<AppCryptoState>();
        match fetch_or_read_cached(&cache_dir, state.inner(), &media_id, variant.as_deref()).await {
            Ok((bytes, ctype)) => {
                responder.respond(build_media_response(bytes, &ctype, range_header.as_deref()));
            }
            Err((status, msg)) => {
                responder.respond(error_response(status, &msg));
            }
        }
    });
}

pub async fn save_media_to_disk(
    app: &AppHandle,
    state: &AppCryptoState,
    media_id: &str,
    suggested_filename: &str,
) -> Result<bool, String> {
    if !is_valid_media_id(media_id) {
        return Err("Invalid media_id".to_string());
    }
    let cache_dir = media_cache_dir(app)?;
    let (bytes, _) = fetch_or_read_cached(&cache_dir, state, media_id, Some("orig"))
        .await
        .map_err(|(_, msg)| msg)?;

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(suggested_filename)
        .save_file(move |file_path| {
            let _ = tx.send(file_path);
        });

    let Some(file_path) = rx.await.map_err(|_| "Save dialog cancelled".to_string())? else {
        return Ok(false);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Invalid destination path: {e}"))?;
    tokio::fs::write(&path, &bytes)
        .await
        .map_err(|e| format!("Failed writing media file: {e}"))?;
    Ok(true)
}

pub fn clear_media_cache(app: &AppHandle) -> Result<u64, String> {
    CACHE_GEN.fetch_add(1, Ordering::AcqRel);
    let dir = media_cache_dir(app)?;
    let mut freed: u64 = 0;
    let entries = fs::read_dir(&dir).map_err(|e| format!("Failed reading cache dir: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                if fs::remove_file(&path).is_ok() {
                    freed += meta.len();
                }
            }
        }
    }
    Ok(freed)
}
