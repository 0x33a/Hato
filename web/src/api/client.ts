const TOKEN_STORAGE_KEY = "hato_console_token";
let tabToken: string | undefined;

export function getStoredToken(): string {
  if (tabToken !== undefined) return tabToken;
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setStoredToken(token: string): void {
  const value = token.trim();
  try {
    if (value) {
      localStorage.setItem(TOKEN_STORAGE_KEY, value);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
    tabToken = undefined;
  } catch {
    tabToken = value;
  }
}

export function authHeaders(extra?: Record<string, string>, token = getStoredToken()): Record<string, string> {
  return {
    ...(token ? { Authorization: `Bearer ${token}`, "X-Hato-Token": token } : {}),
    ...extra,
  };
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function requestJson<T>(url: string, init?: RequestInit, token?: string): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: authHeaders(init?.headers as Record<string, string> | undefined, token),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { error: text || `HTTP ${res.status}` };
  }
  if (!res.ok || parsed.ok === false) {
    throw new ApiError(res.status, String(parsed.error || `请求失败 (HTTP ${res.status})`));
  }
  return parsed as T;
}

export async function consumeSseStream<T>(
  url: string,
  init: RequestInit,
  onEvent: (event: T) => void,
): Promise<void> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = `HTTP ${res.status}`;
    try {
      const json = JSON.parse(text) as { error?: string };
      if (json.error) message = json.error;
    } catch {
      if (text) message = text;
    }
    throw new ApiError(res.status, message);
  }
  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let idx = buffer.indexOf("\n\n"); idx >= 0; idx = buffer.indexOf("\n\n")) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of chunk.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr) continue;
          let event: T;
          try {
            event = JSON.parse(jsonStr) as T;
          } catch {
            continue;
          }
          onEvent(event);
        }
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  } finally {
    reader.releaseLock();
  }
}
