import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ClientWsFrame, PresenceStatus, ServerWsFrame } from "@hato/protocol";
import { HatoAppApi } from "../lib/app-api.js";
import { deleteActiveAppCache, setActiveCacheScope } from "../lib/db.js";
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
  pairingLoaded: boolean;
  sessionVersion: number;
  cacheVersion: number;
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
  sendSyncAck: (seq: number) => boolean;
  subscribeFrames: (listener: FrameListener) => () => void;
}

const ConnectionContext = createContext<ConnectionContextValue | null>(null);
(import.meta as { hot?: { decline: () => void } }).hot?.decline();

export function ConnectionProvider({ children }: { children: React.ReactNode }) {
  const {
    activeView,
    pushToast,
    setReplyTo,
    setSelectedLibraryId,
    setLightboxMedia,
    setSearchOpen,
  } = useHatoUi();
  const bridge = useMemo(() => getPlatformBridge(), []);
  const platformKind = bridge.kind;

  const [pairing, setPairing] = useState<PairingRecord | null>(null);
  const [pairingLoaded, setPairingLoaded] = useState(false);
  const [sessionVersion, setSessionVersion] = useState(0);
  const [cacheVersion, setCacheVersion] = useState(0);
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
          setActiveCacheScope(`${rec.serverId}:${rec.deviceId}`);
          setPairing(rec);
        }
      })
      .catch((err) => {
        console.warn("[hato-app] failed to load pairing record", err);
      })
      .finally(() => {
        if (active) setPairingLoaded(true);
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

  const sendSyncAck = useCallback((seq: number): boolean => {
    return wsRef.current?.sendSyncAck(seq) ?? false;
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
          if (bridge.kind === "tauri-desktop") {
            setSessionVersion((v) => v + 1);
            return;
          }
          void nextApi
            .refreshMediaCookie()
            .catch((err) => {
              console.warn("[hato-app] media cookie refresh failed", err);
            })
            .finally(() => {
              setSessionVersion((v) => v + 1);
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
    setActiveCacheScope(`${rec.serverId}:${rec.deviceId}`);
    setPairing(rec);
  }, []);

  const unpairLocal = useCallback(async () => {
    wsRef.current?.dispose();
    apiRef.current?.clearBlobCache();
    apiRef.current?.dispose();
    wsRef.current = null;
    apiRef.current = null;
    setApi(null);
    try {
      sessionStorage.removeItem("hato.app.draft");
    } catch {
      // Ignore storage failures.
    }
    setReplyTo(null);
    setSelectedLibraryId(null);
    setLightboxMedia(null);
    setSearchOpen(false);
    setCompanionName("小鸠");
    setCompanionAvatarMediaId(null);
    setPresence("online");
    await bridge.identity
      .clearIdentity()
      .catch((err) => console.warn("[hato-app] identity clear failed", err));
    await bridge.media.clearCache().catch((err) => {
      console.warn("[hato-app] native media cache clear failed", err);
    });
    await deleteActiveAppCache().catch((err) =>
      console.warn("[hato-app] cache clear failed", err),
    );
    setPairing(null);
    setConnState("disconnected");
  }, [bridge, setLightboxMedia, setReplyTo, setSearchOpen, setSelectedLibraryId]);

  const clearCache = useCallback(async () => {
    apiRef.current?.clearBlobCache();
    await deleteActiveAppCache();
    if (pairing) {
      setActiveCacheScope(`${pairing.serverId}:${pairing.deviceId}`);
    }
    await bridge.media.clearCache().catch((err) => {
      console.warn("[hato-app] native media cache clear failed", err);
    });
    setCacheVersion((v) => v + 1);
    pushToast("已清理本地缓存", "success");
  }, [bridge, pairing, pushToast]);

  const value = useMemo<ConnectionContextValue>(
    () => ({
      bridge,
      platformKind,
      pairing,
      pairingLoaded,
      sessionVersion,
      cacheVersion,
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
      sendSyncAck,
      subscribeFrames,
    }),
    [
      bridge,
      platformKind,
      pairing,
      pairingLoaded,
      sessionVersion,
      cacheVersion,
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
      sendSyncAck,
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
