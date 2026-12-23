import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { BrowserRuntime } from "../browser/runtime.js";
import type { ActorLock } from "../bus/actor-bus.js";
import { tryExecuteSlashCommand, type SlashCommandDeps } from "../commands/slash.js";
import type { HatoConfig } from "../config/app.js";
import { resolveEffectiveSlotViews } from "../config/effective-slots.js";
import type { ModelRegistry } from "../config/models.js";
import type { HatoRepository } from "../db/repo.js";
import type { TicketCoordinator } from "../dispatch/coordinator.js";
import { formatGatewayMessageLog } from "../gateway/msg-log.js";
import { WebChatGateway } from "../gateway/web.js";
import type { CompactionManager } from "../memory/compaction.js";
import type { MemoryCurator } from "../memory/curator.js";
import { isNoReplyOutput } from "../persona/agent.js";
import { splitIntoBubbles } from "../persona/bubbles.js";
import type { IPersonaRuntime } from "../persona/runtime-interface.js";
import { logWarn } from "../utils/logger.js";
import { HttpStatusError, readJsonBody, sendJson } from "./http-utils.js";
import type { SseHub } from "./sse-hub.js";

export interface WebTurnEntry {
  canonicalUserId: string;
  turnId: string;
  abortController: AbortController;
  cancelled: boolean;
  status: "queued" | "running" | "completed" | "cancelled";
}

export interface WebChatCoordinatorDeps {
  getConfig: () => HatoConfig;
  getModelRegistry: () => ModelRegistry;
  getRepo: () => HatoRepository;
  getActorLock: () => ActorLock;
  getPersonaRuntime: () => IPersonaRuntime;
  getCompactionManager: () => CompactionManager;
  getMemoryCurator?: () => MemoryCurator;
  getBrowserRuntime: () => BrowserRuntime;
  getTicketCoordinator?: () => TicketCoordinator | undefined;
  tryHandleConfirmText?: (
    canonicalUserId: string,
    text: string,
  ) => Promise<{ handled: boolean; reply?: string }>;
  getSlashDeps: (canonicalUserId: string) => SlashCommandDeps;
  sseHub: SseHub;
}

export interface WebChatCoordinator {
  handleHistory: (parsedUrl: URL, res: ServerResponse) => Promise<void>;
  handleChatSend: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleChatStop: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  resetForStart: () => void;
  beginStopping: () => void;
  drainActiveTurns: (drainTimeoutMs: number) => Promise<boolean>;
  markStopped: () => void;
}

/**
 * Encapsulates Web Console chat HTTP routes (`/api/chat/history`, `/api/chat/send`,
 * `/api/chat/stop`), active turn cancellation tracking, and graceful stop draining.
 */
export function createWebChatCoordinator(deps: WebChatCoordinatorDeps): WebChatCoordinator {
  const activeWebTurns = new Map<string, WebTurnEntry>();
  const earlyCancelledTurns = new Map<string, number>();
  const recentlyFinishedWebTurns = new Map<
    string,
    { status: "completed" | "cancelled"; expiresAt: number }
  >();
  const activeTurnPromises = new Set<Promise<void>>();
  let shutdownAbortController: AbortController | null = null;
  let stopping = false;
  let stopped = false;
  const webTurnContext = new AsyncLocalStorage<WebTurnEntry>();
  const parsedBodyCache = new WeakMap<IncomingMessage, unknown>();

  const webTurnKey = (canonicalUserId: string, turnId: string): string =>
    `${canonicalUserId}\0${turnId}`;

  const pruneTurnTtlMaps = (now = Date.now()): void => {
    for (const [key, expiresAt] of earlyCancelledTurns) {
      if (expiresAt <= now) earlyCancelledTurns.delete(key);
    }
    for (const [key, entry] of recentlyFinishedWebTurns) {
      if (entry.expiresAt <= now) recentlyFinishedWebTurns.delete(key);
    }
  };

  const extractEarlyTurnId = (req: IncomingMessage): string | null => {
    const rawHeader = req.headers["x-hato-turn-id"];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof headerVal === "string" && headerVal.trim().length > 0) {
      return headerVal.trim();
    }
    try {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const queryVal = parsedUrl.searchParams.get("turnId");
      if (typeof queryVal === "string" && queryVal.trim().length > 0) {
        return queryVal.trim();
      }
    } catch {
      // ignore malformed URL
    }
    return null;
  };

  const createWebTurnEntry = (uid: string, turnId: string): WebTurnEntry => {
    const key = webTurnKey(uid, turnId);
    pruneTurnTtlMaps();
    const preCancelled = earlyCancelledTurns.delete(key) || stopping;
    const entry: WebTurnEntry = {
      canonicalUserId: uid,
      turnId,
      abortController: new AbortController(),
      cancelled: preCancelled,
      status: preCancelled ? "cancelled" : "queued",
    };
    if (preCancelled) {
      entry.abortController.abort();
    }
    activeWebTurns.set(key, entry);
    return entry;
  };

  const writeEarlyAbortedSse = (res: ServerResponse, turnId: string): void => {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "aborted", turnId, queued: true })}\n\n`);
    res.write(
      `data: ${JSON.stringify({ type: "done", pendingTakeover: deps.getBrowserRuntime().isPendingTakeover() })}\n\n`,
    );
    res.end();
  };

  const readCachedJsonBody = async (
    req: IncomingMessage,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> => {
    if (parsedBodyCache.has(req)) {
      return parsedBodyCache.get(req);
    }
    const parsed = await readJsonBody(req, options);
    parsedBodyCache.set(req, parsed);
    return parsed;
  };

  const webChatGateway = new WebChatGateway({
    getOwnerUserId: () => deps.getConfig().owner.canonical_user_id,
    getTimezone: () => deps.getConfig().owner.timezone,
    getBubbleConfig: () => {
      const b = deps.getConfig().gateway.bubbles;
      return { enabled: b.enabled, maxPerTurn: b.max_per_turn, delimiter: b.delimiter };
    },
    splitBubbles: (text, opts) => splitIntoBubbles(text, opts),
    getRepo: deps.getRepo,
    getMediaDataDir: () => dirname(deps.getConfig().paths.sqlite),
    isPendingTakeover: () => deps.getBrowserRuntime().isPendingTakeover(),
    getSlotViews: () => resolveEffectiveSlotViews(deps.getConfig(), deps.getModelRegistry()),
    getAvailableModels: () => deps.getModelRegistry().listTargets(),
    trySlashCommand: ({ canonicalUserId, text }) =>
      tryExecuteSlashCommand({
        canonicalUserId,
        text,
        channel: "web",
        platformUserId: canonicalUserId,
        deps: deps.getSlashDeps(canonicalUserId),
      }),
    handleChatTurn: async ({ batch, images, emit }) => {
      const uid = batch.canonicalUserId;
      const turnEntry = webTurnContext.getStore();
      if (turnEntry?.cancelled || turnEntry?.abortController.signal.aborted) {
        if (turnEntry) turnEntry.status = "cancelled";
        emit({ type: "aborted", turnId: turnEntry?.turnId, queued: true });
        return;
      }

      const compactionManager = deps.getCompactionManager();
      const personaRuntime = deps.getPersonaRuntime();
      const actorLock = deps.getActorLock();
      const ticketCoordinator = deps.getTicketCoordinator?.();
      const signal = turnEntry?.abortController.signal;
      const safeEmit = (payload: Record<string, unknown>) => {
        if (stopped) return;
        emit(payload);
      };

      const endTurn =
        typeof compactionManager.beginTurn === "function"
          ? compactionManager.beginTurn(uid)
          : (() => {
              compactionManager.markTurnStarted(uid);
              let ended = false;
              return (opts?: { completed?: boolean; skipReschedule?: boolean }) => {
                if (ended) return;
                ended = true;
                if (!stopped && !opts?.skipReschedule) {
                  compactionManager.recordInteraction(uid);
                }
              };
            })();
      let lockAcquired = false;
      let lockWaitAborted = false;
      let onAbortWhileWaiting: (() => void) | undefined;

      const lockPromise = actorLock.run(uid, async () => {
        lockAcquired = true;
        if (lockWaitAborted || stopped || turnEntry?.cancelled || signal?.aborted) {
          if (turnEntry) turnEntry.status = "cancelled";
          if (!lockWaitAborted) {
            safeEmit({ type: "aborted", turnId: turnEntry?.turnId, queued: true });
          }
          endTurn({ completed: false, skipReschedule: stopped });
          return;
        }
        let turnCompleted = false;
        try {
          if (turnEntry) {
            turnEntry.status = "running";
          }

          if (deps.tryHandleConfirmText) {
            const confirmRes = await deps
              .tryHandleConfirmText(uid, batch.combinedText)
              .catch(() => ({ handled: false as const }));
            if (stopped || turnEntry?.cancelled || signal?.aborted) {
              if (turnEntry) turnEntry.status = "cancelled";
              safeEmit({ type: "aborted", turnId: turnEntry?.turnId });
              return;
            }
            if (confirmRes.handled) {
              turnCompleted = true;
              safeEmit({
                type: "assistant_bubbles",
                bubbles: [confirmRes.reply || "已处理确认操作。"],
              });
              return;
            }
          }

          if (ticketCoordinator) {
            const routed = await ticketCoordinator
              .tryRouteInboundToTicket(batch, {
                signal,
              })
              .catch(() => ({ handledByTicket: false as const }));
            if (stopped || turnEntry?.cancelled || signal?.aborted) {
              if (turnEntry) turnEntry.status = "cancelled";
              safeEmit({ type: "aborted", turnId: turnEntry?.turnId });
              return;
            }
            if (routed.handledByTicket) {
              turnCompleted = true;
              if (!stopped) {
                personaRuntime.refreshTranscriptFromDb();
              }
              const ackBubbles = [`已收到补充说明，正在继续执行工单 ${routed.ticketId ?? ""}…`];
              safeEmit({ type: "assistant_bubbles", bubbles: ackBubbles });
              return;
            }
          }

          const output = await personaRuntime.handleUserBatch(batch, images, {
            signal,
            sendPhotoToUser: async (photo, caption) => {
              const dataUrl = `data:image/png;base64,${photo.toString("base64")}`;
              safeEmit({ type: "photo", dataUrl, caption });
            },
            sendBubblesToUser: async (earlyBubbles) => {
              const safeEarly = earlyBubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
              if (safeEarly.length === 0 || stopped) return;
              for (const bubble of safeEarly) {
                console.log(
                  formatGatewayMessageLog({
                    direction: "outbound",
                    channel: "web",
                    timeZone: deps.getConfig().owner.timezone,
                    userSlug: uid,
                    text: bubble,
                  }),
                );
              }
              safeEmit({ type: "early_bubbles", bubbles: safeEarly });
            },
            onRetryNotice: async (noticeText) => {
              safeEmit({ type: "early_bubbles", bubbles: [noticeText] });
            },
          });

          if (stopped || output.abortedByStop || turnEntry?.cancelled) {
            if (turnEntry) turnEntry.status = "cancelled";
            if (!stopped) {
              deps.getMemoryCurator?.()?.recordInterruption(uid);
            }
            safeEmit({ type: "aborted", turnId: turnEntry?.turnId });
            return;
          }
          turnCompleted = true;
          if (turnEntry) {
            turnEntry.status = "completed";
          }

          const safeBubbles = output.bubbles.filter((b) => b.trim() && !isNoReplyOutput(b));
          for (const bubble of safeBubbles) {
            console.log(
              formatGatewayMessageLog({
                direction: "outbound",
                channel: "web",
                timeZone: deps.getConfig().owner.timezone,
                userSlug: uid,
                text: bubble,
              }),
            );
          }

          safeEmit({
            type: "assistant_bubbles",
            bubbles: safeBubbles,
            telemetry: {
              latencyMs: output.latencyMs,
              ttftMs: output.ttftMs,
              cacheHitRate: output.cacheHitRate,
              tps: output.tps,
              toolCalls: output.toolCalls,
            },
          });

          if (!stopped) {
            deps.getMemoryCurator?.().recordInteraction(uid);
            void actorLock.runDetached(() => {
              if (stopped) return Promise.resolve();
              return compactionManager.checkHighWatermark(uid).catch(() => undefined);
            });
          }
        } finally {
          endTurn({ completed: turnCompleted, skipReschedule: stopped });
        }
      });

      if (signal) {
        lockPromise.catch(() => undefined);
        await Promise.race([
          lockPromise,
          new Promise<void>((resolveWait) => {
            if (signal.aborted && !lockAcquired) {
              lockWaitAborted = true;
              resolveWait();
              return;
            }
            onAbortWhileWaiting = () => {
              if (!lockAcquired) {
                lockWaitAborted = true;
                resolveWait();
              }
            };
            signal.addEventListener("abort", onAbortWhileWaiting, { once: true });
          }),
        ]).finally(() => {
          if (onAbortWhileWaiting) {
            signal.removeEventListener("abort", onAbortWhileWaiting);
          }
        });
        if (lockWaitAborted) {
          if (turnEntry) turnEntry.status = "cancelled";
          endTurn({ completed: false, skipReschedule: stopped });
          safeEmit({ type: "aborted", turnId: turnEntry?.turnId, queued: true });
        }
      } else {
        await lockPromise;
      }
    },
    readJsonBody: (req) => readCachedJsonBody(req),
    sendJson,
  });

  const handleChatSend = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (stopping) {
      sendJson(res, 503, { ok: false, error: "Server is shutting down" });
      return;
    }

    const uid = deps.getConfig().owner.canonical_user_id;
    const earlyTurnId = extractEarlyTurnId(req);
    let entry: WebTurnEntry | null = earlyTurnId ? createWebTurnEntry(uid, earlyTurnId) : null;

    const revoked = new AbortController();
    deps.sseHub.trackProtectedStream(req, res, () => {
      revoked.abort();
      if (entry) {
        entry.cancelled = true;
        entry.status = "cancelled";
        entry.abortController.abort();
      }
    });

    const turnPromise = (async () => {
      try {
        let body: { turnId?: unknown };
        const shutdownSignal = shutdownAbortController?.signal;
        const signals = [revoked.signal];
        if (entry) signals.push(entry.abortController.signal);
        if (shutdownSignal) signals.push(shutdownSignal);
        const readSignal = AbortSignal.any(signals);
        try {
          body = (await readCachedJsonBody(req, {
            signal: readSignal,
          })) as { turnId?: unknown };
        } catch (err) {
          if (entry && (entry.cancelled || entry.abortController.signal.aborted)) {
            entry.cancelled = true;
            entry.status = "cancelled";
            writeEarlyAbortedSse(res, entry.turnId);
            return;
          }
          if (
            !(err instanceof HttpStatusError) &&
            (stopping ||
              shutdownSignal?.aborted ||
              req.destroyed ||
              (err instanceof Error && err.name === "AbortError"))
          ) {
            if (entry) {
              entry.cancelled = true;
              entry.status = "cancelled";
            }
            if (!res.writableEnded) {
              res.end();
            }
            return;
          }
          throw err;
        }
        if (revoked.signal.aborted) return;
        if (!entry) {
          const bodyTurnId =
            typeof body?.turnId === "string" && body.turnId.trim().length > 0
              ? body.turnId.trim()
              : randomUUID();
          entry = createWebTurnEntry(uid, bodyTurnId);
        }

        if (entry.cancelled || entry.abortController.signal.aborted) {
          entry.cancelled = true;
          entry.status = "cancelled";
          writeEarlyAbortedSse(res, entry.turnId);
          return;
        }

        await webTurnContext.run(entry, () => webChatGateway.handleSend(req, res));
      } finally {
        if (entry) {
          const key = webTurnKey(uid, entry.turnId);
          if (activeWebTurns.get(key) === entry) {
            activeWebTurns.delete(key);
          }
          pruneTurnTtlMaps();
          recentlyFinishedWebTurns.set(key, {
            status: entry.cancelled || entry.status === "cancelled" ? "cancelled" : "completed",
            expiresAt: Date.now() + 60_000,
          });
        }
      }
    })();

    activeTurnPromises.add(turnPromise);
    try {
      await turnPromise;
    } finally {
      activeTurnPromises.delete(turnPromise);
    }
  };

  const handleChatStop = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJsonBody(req)) as { turnId?: unknown };
    const turnId = typeof body?.turnId === "string" ? body.turnId.trim() : "";
    if (!turnId) {
      sendJson(res, 400, { ok: false, error: "turnId is required" });
      return;
    }
    const uid = deps.getConfig().owner.canonical_user_id;
    const key = webTurnKey(uid, turnId);
    const entry = activeWebTurns.get(key);
    if (!entry) {
      pruneTurnTtlMaps();
      const finished = recentlyFinishedWebTurns.get(key);
      if (finished) {
        sendJson(res, 200, {
          ok: true,
          turnId,
          stopped: false,
          status: finished.status === "completed" ? "already_completed" : "cancelled",
        });
        return;
      }
      earlyCancelledTurns.set(key, Date.now() + 60_000);
      sendJson(res, 200, {
        ok: true,
        turnId,
        stopped: true,
        status: "cancelled",
      });
      return;
    }
    if (entry.status === "completed" || entry.cancelled) {
      sendJson(res, 200, {
        ok: true,
        turnId,
        stopped: false,
        status: entry.status,
      });
      return;
    }
    entry.cancelled = true;
    entry.status = "cancelled";
    entry.abortController.abort();
    sendJson(res, 200, {
      ok: true,
      turnId,
      stopped: true,
      status: "cancelled",
    });
  };

  return {
    handleHistory: (parsedUrl, res) => webChatGateway.handleHistory(parsedUrl, res),
    handleChatSend,
    handleChatStop,
    resetForStart: () => {
      stopping = false;
      stopped = false;
      shutdownAbortController = new AbortController();
    },
    beginStopping: () => {
      stopping = true;
      shutdownAbortController?.abort();
    },
    drainActiveTurns: async (drainTimeoutMs: number): Promise<boolean> => {
      stopping = true;
      shutdownAbortController?.abort();
      for (const entry of activeWebTurns.values()) {
        if (!entry.cancelled && entry.status !== "completed") {
          entry.cancelled = true;
          entry.status = "cancelled";
          entry.abortController.abort();
        }
      }

      let drained = true;
      if (activeTurnPromises.size > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...activeTurnPromises]),
          new Promise<void>((resolveTimeout) => {
            timer = setTimeout(() => {
              drained = false;
              resolveTimeout();
            }, drainTimeoutMs);
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        if (!drained) {
          logWarn(
            "WEB",
            `WebConsoleServer.stop() drain timed out after ${drainTimeoutMs}ms with ${activeTurnPromises.size} active turn(s); forcing close`,
          );
        }
      }
      return drained;
    },
    markStopped: () => {
      stopped = true;
    },
  };
}
