import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ClientWsFrame, PresenceStatus, ServerWsFrame } from "@hato/protocol";
import { HatoAppApi } from "../lib/app-api.js";
import { clearAllAppCache } from "../lib/db.js";
import { PqcWsTransport, type ConnectionState } from "../lib/pqc-ws.js";
import {
  getPlatformBridge,
  type PairingRecord,
  type PlatformBridge,
  type PlatformKind,
} from "../platform/index.js";
import { useHatoUi } from "./UiContext.js";

export type FrameListener = (frame: ServerWsFrame) => void;

export interface ConnectionContextValue {
  bridge: PlatformBridge;
  platformKind: PlatformKind;
  pairing: PairingRecord | null;
  completePairing: (rec: PairingRecord) => void;
  unpairLocal: () => Promise<void>;
  clearCache: () => Promise<void>;
  api: HatoAppApi | null;
  connState: ConnectionState;
  connError: string | null;
  companionName: string;
  companionAvatarMediaId: string | null;
  presence: PresenceStatus;
  sendFrame: (frame: ClientWsFrame) => boolean;
  subscribeFrames: (listener: FrameListener) => () => void;
}

const ConnectionContext = createContext<ConnectionContextValue | null>(null);
(import.meta as { hot?: { decline: () => void } }).hot?.decline();

export function ConnectionProvider({ children }: { children: React.ReactNode }) {
  const { activeView, pushToast } = useHatoUi();
  const bridge = useMemo(() => getPlatformBridge(), []);
  const platformKind = bridge.kind;

  const [pairing, setPairing] = useState<PairingRecord | null>(null);
  const [api, setApi] = useState<HatoAppApi | null>(null);
  const [connState, setConnState] = useState<ConnectionState>("disconnected");
  const [connError, setConnError] = useState<string | null>(null);
  const [companionName, setCompanionName] = useState<string>("小鸠");
  const [companionAvatarMediaId, setCompanionAvatarMediaId] = useState<string | null>(null);
  const [presence, setPresence] = useState<PresenceStatus>("online");

  const wsRef = useRef<PqcWsTransport | null>(null);
  const apiRef = useRef<HatoAppApi | null>(null);
  const listenersRef = useRef<Set<FrameListener>>(new Set());

  useEffect(() => {
    let active = true;
    void bridge.identity
      .getPairingRecord()
      .then((rec) => {
        if (active && rec) {
          setPairing(rec);
        }
      })
      .catch((err) => {
        console.warn("[hato-app] failed to load pairing record", err);
      });
    return () => {
      active = false;
    };
  }, [bridge]);

  const subscribeFrames = useCallback((listener: FrameListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const sendFrame = useCallback((frame: ClientWsFrame): boolean => {
    return wsRef.current?.sendFrame(frame) ?? false;
  }, []);

  useEffect(() => {
    if (!pairing) {
      wsRef.current?.dispose();
      apiRef.current?.dispose();
      wsRef.current = null;
      apiRef.current = null;
      setApi(null);
      setConnState("disconnected");
      setConnError(null);
      return;
    }

    const nextApi = new HatoAppApi(
      pairing.serverUrl,
      () => ws.getBearerToken(),
      () => ws.connect(),
      bridge,
    );
    const ws = new PqcWsTransport(
      pairing,
      {
        onConnectionChange: (state, reason) => {
          setConnState(state);
          setConnError(reason ?? null);
          if (state === "revoked") {
            pushToast(reason || "该设备已被服务端移除", "danger");
          }
        },
        onSessionTokenReady: () => {
          if (bridge.kind === "tauri-desktop") return;
          void nextApi.refreshMediaCookie().catch((err) => {
            console.warn("[hato-app] media cookie refresh failed", err);
          });
        },
        onFrame: (frame) => {
          if (frame.type === "auth.welcome") {
            setCompanionName(frame.companion.name);
            setCompanionAvatarMediaId(frame.companion.avatar_media_id);
            setPresence(frame.companion.status);
          } else if (frame.type === "presence.state") {
            setPresence(frame.status);
          } else if (frame.type === "device.revoked") {
            if (frame.device_id === pairing.deviceId) {
              pushToast("当前设备已被撤销，请重新配对", "danger");
            }
          }
          for (const listener of listenersRef.current) {
            listener(frame);
          }
        },
      },
      bridge,
    );

    wsRef.current = ws;
    apiRef.current = nextApi;
    setApi(nextApi);
    ws.connect();

    return () => {
      ws.dispose();
      nextApi.dispose();
      if (wsRef.current === ws) wsRef.current = null;
      if (apiRef.current === nextApi) apiRef.current = null;
    };
  }, [bridge, pairing, pushToast]);

  useEffect(() => {
    if (connState === "connected") {
      wsRef.current?.sendFocus(document.visibilityState === "visible", activeView);
    }
  }, [connState, activeView]);

  const completePairing = useCallback((rec: PairingRecord) => {
    setPairing(rec);
  }, []);

  const unpairLocal = useCallback(async () => {
    wsRef.current?.dispose();
    apiRef.current?.dispose();
    wsRef.current = null;
    apiRef.current = null;
    setApi(null);
    await bridge.identity
      .clearIdentity()
      .catch((err) => console.warn("[hato-app] identity clear failed", err));
    await clearAllAppCache().catch((err) => console.warn("[hato-app] cache clear failed", err));
    setPairing(null);
    setConnState("disconnected");
  }, [bridge]);

  const clearCache = useCallback(async () => {
    await clearAllAppCache();
    await bridge.media.clearCache().catch((err) => {
      console.warn("[hato-app] native media cache clear failed", err);
    });
    pushToast("已清理本地缓存", "success");
  }, [bridge, pushToast]);

  const value = useMemo<ConnectionContextValue>(
    () => ({
      bridge,
      platformKind,
      pairing,
      completePairing,
      unpairLocal,
      clearCache,
      api,
      connState,
      connError,
      companionName,
      companionAvatarMediaId,
      presence,
      sendFrame,
      subscribeFrames,
    }),
    [
      bridge,
      platformKind,
      pairing,
      completePairing,
      unpairLocal,
      clearCache,
      api,
      connState,
      connError,
      companionName,
      companionAvatarMediaId,
      presence,
      sendFrame,
      subscribeFrames,
    ],
  );

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

export function useConnection(): ConnectionContextValue {
  const ctx = useContext(ConnectionContext);
  if (!ctx) throw new Error("useConnection must be used inside ConnectionProvider");
  return ctx;
}
