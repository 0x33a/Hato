import type {
  HomeBindingsResponse,
  HomeChannelPlatform,
  PlatformHomeBinding,
  ProactiveChannelOption,
  TelegramUserProfile,
  WorkerCliProbeResponse,
} from "./types-config.js";
import type {
  AgyUsageSnapshot,
  HealthResponse,
  LogStreamEvent,
  OverviewResponse,
  ProbeResponse,
  RuntimeLogEntry,
  StaticsResponse,
  TraceStreamEvent,
} from "./types-runtime.js";
import { ApiError, authHeaders, consumeSseStream, requestJson } from "./client.js";

export const systemApi = {
  withAuthToken: (url: string) => url,
  getHealth: () => fetch("/api/health").then((r) => r.json() as Promise<HealthResponse>),
  getOverview: () => requestJson<OverviewResponse>("/api/overview"),
  getPairingCode: (opts?: { refresh?: boolean; channel?: HomeChannelPlatform }) => {
    const params = new URLSearchParams();
    if (opts?.refresh) params.set("refresh", "1");
    if (opts?.channel) params.set("channel", opts.channel);
    const qs = params.toString();
    return requestJson<HomeBindingsResponse>(qs ? `/api/pairing-code?${qs}` : "/api/pairing-code");
  },
  unbindHome: (channel: HomeChannelPlatform) =>
    requestJson<
      HomeBindingsResponse & {
        channel: HomeChannelPlatform;
        previousHome: PlatformHomeBinding;
        clearedWhitelist: boolean;
      }
    >("/api/home/unbind", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel }),
    }),
  setProactiveChannel: (proactiveChannel: ProactiveChannelOption) =>
    requestJson<HomeBindingsResponse>("/api/home/proactive-channel", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proactiveChannel }),
    }),
  toggleGateway: (channel: "tg" | "qq", enabled: boolean) =>
    requestJson<{ ok: boolean; channel: "tg" | "qq"; enabled: boolean }>("/api/gateway/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel, enabled }),
    }),
  probe: (target: "all" | "telegram" | "qq" | "tavily" | "memory" | "models_dev") =>
    requestJson<ProbeResponse>("/api/config/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    }),
  probeWorkerClis: (refresh = false) =>
    requestJson<WorkerCliProbeResponse>("/api/worker/cli-probe", {
      method: refresh ? "POST" : "GET",
    }),
  getStatics: (params: { limit?: number; slot?: string; since?: string; sessionId?: string | null }) => {
    const q = new URLSearchParams();
    if (params.limit) q.set("limit", String(params.limit));
    if (params.slot) q.set("slot", params.slot);
    if (params.since) q.set("since", params.since);
    if (params.sessionId) q.set("sessionId", params.sessionId);
    return requestJson<StaticsResponse>(`/api/statics?${q.toString()}`);
  },
  getAgyUsage: (opts?: { refresh?: boolean; force?: boolean }) => {
    const q = new URLSearchParams();
    if (opts?.refresh) q.set("refresh", "1");
    if (opts?.force) q.set("force", "1");
    const suffix = q.toString();
    return requestJson<AgyUsageSnapshot>(`/api/agy/usage${suffix ? `?${suffix}` : ""}`);
  },
  fetchTelegramUsers: (userIds: Array<string | number>, refresh = false) =>
    requestJson<{ ok: boolean; profiles: TelegramUserProfile[] }>("/api/gateway/telegram/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userIds, refresh }),
    }),
  subscribeTraceStream(
    onEvent: (event: TraceStreamEvent) => void,
    onError?: (err: Error) => void,
  ): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;

    const connect = async (attempt = 0) => {
      if (closed) return;
      controller = new AbortController();
      try {
        await consumeSseStream<TraceStreamEvent>(
          "/api/traces/stream",
          {
            method: "GET",
            headers: authHeaders(),
            signal: controller.signal,
          },
          (ev) => {
            attempt = 0;
            onEvent(ev);
          },
        );
        if (!closed) {
          const delay = Math.min(10_000, 1500 * Math.pow(1.5, attempt));
          reconnectTimer = window.setTimeout(() => void connect(attempt + 1), delay);
        }
      } catch (err) {
        if (closed || controller.signal.aborted) return;
        onError?.(err instanceof Error ? err : new Error(String(err)));
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          return;
        }
        const delay = Math.min(15_000, 2000 * Math.pow(1.5, attempt));
        reconnectTimer = window.setTimeout(() => void connect(attempt + 1), delay);
      }
    };

    void connect(0);

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      controller?.abort();
    };
  },
  async getLogs(params?: {
    limit?: number;
    category?: string;
    scope?: string;
    q?: string;
  }): Promise<{ ok: boolean; logs: RuntimeLogEntry[] }> {
    const search = new URLSearchParams();
    if (params?.limit) search.set("limit", String(params.limit));
    if (params?.category && params.category !== "ALL") search.set("category", params.category);
    if (params?.scope) search.set("scope", params.scope);
    if (params?.q) search.set("q", params.q);
    const qs = search.toString();
    return requestJson<{ ok: boolean; logs: RuntimeLogEntry[] }>(`/api/logs${qs ? `?${qs}` : ""}`);
  },
  subscribeLogStream(
    onEvent: (event: LogStreamEvent) => void,
    onError?: (err: Error) => void,
  ): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;

    const connect = async (attempt = 0) => {
      if (closed) return;
      controller = new AbortController();
      try {
        await consumeSseStream<LogStreamEvent>(
          "/api/logs/stream",
          {
            method: "GET",
            headers: authHeaders(),
            signal: controller.signal,
          },
          (ev) => {
            attempt = 0;
            onEvent(ev);
          },
        );
        if (!closed) {
          const delay = Math.min(10_000, 1500 * Math.pow(1.5, attempt));
          reconnectTimer = window.setTimeout(() => void connect(attempt + 1), delay);
        }
      } catch (err) {
        if (closed || controller.signal.aborted) return;
        onError?.(err instanceof Error ? err : new Error(String(err)));
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          return;
        }
        const delay = Math.min(15_000, 2000 * Math.pow(1.5, attempt));
        reconnectTimer = window.setTimeout(() => void connect(attempt + 1), delay);
      }
    };

    void connect(0);

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      controller?.abort();
    };
  },
};
