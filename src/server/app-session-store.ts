import { createHmac, randomBytes } from "node:crypto";
import {
  b64urlDecode,
  b64urlEncode,
  constantTimeEqual,
  deriveEpochBearerToken,
  utf8,
} from "@hato/protocol";

export interface AppSession {
  sessionId: string;
  deviceId: string;
  canonicalUserId: string;
  sessionKey: Uint8Array;
  epoch: number;
  bearerToken: string;
  prevBearerToken: string | null;
  prevGraceUntil: number;
  expiresAt: number;
}

export interface VerifiedSession {
  sessionId: string;
  deviceId: string;
  canonicalUserId: string;
  epoch: number;
}

const DEFAULT_SESSION_TTL_MS = 20 * 60_000;
const DEFAULT_EPOCH_GRACE_MS = 60_000;

export class AppSessionStore {
  private readonly sessions = new Map<string, AppSession>();
  private readonly cookieSecret = randomBytes(32);

  createSession(params: {
    deviceId: string;
    canonicalUserId: string;
    sessionKey: Uint8Array;
    ttlMs?: number;
    now?: number;
  }): AppSession {
    const now = params.now ?? Date.now();
    const ttlMs = params.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    const sessionId = `sess_${randomBytes(12).toString("hex")}`;
    const bearerToken = deriveEpochBearerToken(params.sessionKey, sessionId, 0);

    const session: AppSession = {
      sessionId,
      deviceId: params.deviceId,
      canonicalUserId: params.canonicalUserId,
      sessionKey: params.sessionKey.slice(),
      epoch: 0,
      bearerToken,
      prevBearerToken: null,
      prevGraceUntil: 0,
      expiresAt: now + ttlMs,
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  refreshSession(
    sessionId: string,
    opts?: { ttlMs?: number; graceMs?: number; now?: number },
  ): { epoch: number; expiresAt: number; bearerToken: string } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const now = opts?.now ?? Date.now();
    if (session.expiresAt <= now) {
      this.sessions.delete(sessionId);
      return null;
    }
    const ttlMs = opts?.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    const graceMs = opts?.graceMs ?? DEFAULT_EPOCH_GRACE_MS;

    session.prevBearerToken = session.bearerToken;
    session.prevGraceUntil = now + graceMs;
    session.epoch += 1;
    session.bearerToken = deriveEpochBearerToken(session.sessionKey, session.sessionId, session.epoch);
    session.expiresAt = now + ttlMs;
    return {
      epoch: session.epoch,
      expiresAt: session.expiresAt,
      bearerToken: session.bearerToken,
    };
  }

  verifyBearerToken(rawToken: string, now = Date.now()): VerifiedSession | null {
    const token = rawToken.trim();
    if (!token) return null;
    const tokenBytes = utf8(token);

    let matched: VerifiedSession | null = null;
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(id);
        continue;
      }
      if (matched) continue;
      if (constantTimeEqual(utf8(session.bearerToken), tokenBytes)) {
        matched = {
          sessionId: session.sessionId,
          deviceId: session.deviceId,
          canonicalUserId: session.canonicalUserId,
          epoch: session.epoch,
        };
      } else if (
        session.prevBearerToken &&
        session.prevGraceUntil > now &&
        constantTimeEqual(utf8(session.prevBearerToken), tokenBytes)
      ) {
        matched = {
          sessionId: session.sessionId,
          deviceId: session.deviceId,
          canonicalUserId: session.canonicalUserId,
          epoch: Math.max(0, session.epoch - 1),
        };
      }
    }
    return matched;
  }

  signMediaCookie(sessionId: string, deviceId: string, expiresAt: number): string {
    const payload = b64urlEncode(utf8(`${sessionId}.${deviceId}.${expiresAt}`));
    const sig = createHmac("sha256", this.cookieSecret).update(payload).digest();
    return `${payload}.${b64urlEncode(sig)}`;
  }

  verifyMediaCookie(cookieValue: string, now = Date.now()): VerifiedSession | null {
    const parts = cookieValue.trim().split(".");
    if (parts.length !== 2) return null;
    const [payload, sigB64] = parts;
    if (!payload || !sigB64) return null;

    let actualSig: Uint8Array;
    try {
      actualSig = b64urlDecode(sigB64);
    } catch {
      return null;
    }
    const expectedSig = new Uint8Array(createHmac("sha256", this.cookieSecret).update(payload).digest());
    if (!constantTimeEqual(actualSig, expectedSig)) return null;

    let decoded: string;
    try {
      decoded = new TextDecoder().decode(b64urlDecode(payload));
    } catch {
      return null;
    }
    const [sessionId, deviceId, expStr] = decoded.split(".");
    const exp = Number(expStr);
    if (!sessionId || !deviceId || !Number.isFinite(exp) || exp <= now) return null;

    const session = this.sessions.get(sessionId);
    if (!session || session.deviceId !== deviceId || session.expiresAt <= now) return null;
    return {
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      canonicalUserId: session.canonicalUserId,
      epoch: session.epoch,
    };
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  revokeDevice(deviceId: string): number {
    let removed = 0;
    for (const [id, session] of this.sessions) {
      if (session.deviceId === deviceId) {
        this.sessions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  hasOnlineSession(deviceId: string, now = Date.now()): boolean {
    for (const session of this.sessions.values()) {
      if (session.deviceId === deviceId && session.expiresAt > now) return true;
    }
    return false;
  }
}
