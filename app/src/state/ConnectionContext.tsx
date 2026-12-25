import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ClientWsFrame, PresenceStatus, ServerWsFrame } from "@hato/protocol";
import { HatoAppApi } from "../lib/app-api.js";
import { clearAllAppCache } from "../lib/db.js";
import {
  clearStoredPairing,
  loadStoredPairing,
  saveStoredPairing,
  type StoredPairingRecord,
} from "../lib/identity.js";
import { PqcWsTransport, type ConnectionState } from "../lib/pqc-ws.js";
import { useHatoUi } from "./UiContext.js";

export type FrameListener = (frame: ServerWsFrame) => void;

export interface ConnectionContextValue {
  pairing: StoredPairingRecord | null;
  completePairing: (rec: StoredPairingRecord) => void;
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

export function ConnectionProvider({ children }: { children: React.ReactNode }) {
  const { activeView, pushToast } = useHatoUi();
  const [pairing, setPairing] = useState<StoredPairingRecord | null>(() => loadStoredPairing());
  const [api, setApi] = useState<HatoAppApi | null>(null);
  const [connState, setConnState] = useState<ConnectionState>("disconnected");
  const [connError, setConnError] = useState<string | null>(null);
  const [companionName, setCompanionName] = useState<string>("小鸠");
  const [companionAvatarMediaId, setCompanionAvatarMediaId] = useState<string | null>(null);
  const [presence, setPresence] = useState<PresenceStatus>("online");

  const wsRef = useRef<PqcWsTransport | null>(null);
  const apiRef = useRef<HatoAppApi | null>(null);
  const listenersRef = useRef<Set<FrameListener>>(new Set());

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
    );
    const ws = new PqcWsTransport(pairing, {
      onConnectionChange: (state, reason) => {
        setConnState(state);
        setConnError(reason ?? null);
        if (state === "revoked") {
          pushToast(reason || "该设备已被服务端移除", "danger");
        }
      },
      onSessionTokenReady: () => {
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
    });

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
  }, [pairing, pushToast]);

  useEffect(() => {
    if (connState === "connected") {
      wsRef.current?.sendFocus(document.visibilityState === "visible", activeView);
    }
  }, [connState, activeView]);

  const completePairing = useCallback((rec: StoredPairingRecord) => {
    saveStoredPairing(rec);
    setPairing(rec);
  }, []);

  const unpairLocal = useCallback(async () => {
    wsRef.current?.dispose();
    apiRef.current?.dispose();
    wsRef.current = null;
    apiRef.current = null;
    setApi(null);
    clearStoredPairing();
    await clearAllAppCache().catch((err) => console.warn("[hato-app] cache clear failed", err));
    setPairing(null);
    setConnState("disconnected");
  }, []);

  const clearCache = useCallback(async () => {
    await clearAllAppCache();
    pushToast("已清理本地缓存", "success");
  }, [pushToast]);

  const value = useMemo<ConnectionContextValue>(
    () => ({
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
