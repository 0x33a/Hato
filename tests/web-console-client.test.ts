import { expect, spyOn, test } from "bun:test";
import { api, getStoredToken, setStoredToken } from "../web/src/api.js";

test("console login verifies the submitted token before replacing the current one", async () => {
  const request = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ ok: false, error: "invalid" }, { status: 401 }))
    .mockResolvedValueOnce(new Response("<html>Sign in</html>"));
  const previous = getStoredToken();
  try {
    await expect(api.getConfig("candidate")).rejects.toMatchObject({ status: 401 });
    const headers = new Headers(request.mock.calls[0]?.[1]?.headers);
    expect(headers.get("Authorization")).toBe("Bearer candidate");
    expect(headers.get("X-Hato-Token")).toBe("candidate");
    await expect(api.getConfig("candidate")).rejects.toThrow("控制台配置响应无效");
    expect(getStoredToken()).toBe(previous);
  } finally {
    request.mockRestore();
  }
});

test("console requests keep using the verified token when storage writes are blocked", async () => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const request = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true, sessions: [] }));
  let stored: string | null = "stale";
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => stored,
      setItem() { throw new DOMException("blocked", "QuotaExceededError"); },
      removeItem() { stored = null; },
    },
  });
  try {
    setStoredToken(" verified ");
    await api.getSessions();
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer verified");
    expect(stored).toBe("stale");
  } finally {
    setStoredToken("");
    request.mockRestore();
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("sessionsApi calls read-only session message and app-pairing endpoints", async () => {
  const request = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        canonicalUserId: "owner",
        readonly: true,
        summaryText: "",
        compactedUntilTs: 0,
        messages: [],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        canonicalUserId: "owner",
        readonly: true,
        summaryText: "sum",
        compactedUntilTs: 10,
        messages: [],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        code: "ABCD-EFGH",
        qr_uri: "hato://pair?v=2&s=https://hato.example&c=ABCD-EFGH&fp=fp1",
        server_pubkey_fp: "fp1",
        expires_at: 99999,
        label: "Mac",
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true, devices: [] }))
    .mockResolvedValueOnce(Response.json({ ok: true, revoked: true }));
  try {
    await api.getSessionMessages(null);
    expect(request.mock.calls[0]?.[0]).toBe("/api/sessions/current/messages");

    await api.getSessionMessages("sess/1");
    expect(request.mock.calls[1]?.[0]).toBe("/api/sessions/sess%2F1/messages");

    await api.createAppPairingCode({ label: "Mac", ttl_sec: 300 });
    expect(request.mock.calls[2]?.[0]).toBe("/api/app-pairing/codes");
    expect(request.mock.calls[2]?.[1]?.method).toBe("POST");

    await api.getAppPairingDevices();
    expect(request.mock.calls[3]?.[0]).toBe("/api/app-pairing/devices");

    await api.revokeAppPairingDevice("dev 1");
    expect(request.mock.calls[4]?.[0]).toBe("/api/app-pairing/devices/dev%201");
    expect(request.mock.calls[4]?.[1]?.method).toBe("DELETE");
  } finally {
    request.mockRestore();
  }
});
