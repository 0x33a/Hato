export const PROTOCOL_VERSION = 1 as const;
export const PQC_SUITE = "hybrid-pqc-v1" as const;

export type PqcSuite = typeof PQC_SUITE;

/**
 * First-class omnichannel enum for Hato v2+.
 * Legacy "web" channel is retired; browsers accessing `/` share "app".
 */
export type AppChannel = "app" | "qq" | "tg";

export type ClientPlatform = "web" | "windows" | "macos" | "linux" | "android" | "ios";

export type AppErrorCode =
  | "UNAUTHORIZED"
  | "DEVICE_REVOKED"
  | "PAIRING_INVALID"
  | "PAIRING_EXPIRED"
  | "HANDSHAKE_FAILED"
  | "SUITE_UNSUPPORTED"
  | "PROTOCOL_UNSUPPORTED"
  | "RATE_LIMITED"
  | "INVALID_REQUEST"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "CONFIRM_EXPIRED"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface ApiErrorPayload {
  code: AppErrorCode;
  message: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export type ApiSuccess<T extends Record<string, unknown> = Record<string, unknown>> = {
  ok: true;
} & T;

export interface ApiFailure {
  ok: false;
  error: ApiErrorPayload;
}

export type ApiResponse<T extends Record<string, unknown> = Record<string, unknown>> =
  | ApiSuccess<T>
  | ApiFailure;

export type PresenceStatus = "online" | "thinking" | "replying" | "working" | "away";
export type ActiveView = "chat" | "library" | "feed" | "settings";
export type TurnPhase = "thinking" | "searching" | "drawing" | "working" | "replying";
