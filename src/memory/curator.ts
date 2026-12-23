import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  resolveMemoryCuratorConfig,
  toConfigGetter,
  type HatoConfig,
  type ResolvedMemoryCuratorConfig,
} from "../config/app.js";
import type { ModelRegistry } from "../config/models.js";
import type { ScopedProxyRouter } from "../config/proxy.js";
import type { HatoRepository, RawMessageRecord } from "../db/repo.js";
import { logInfo, logWarn } from "../utils/logger.js";
import {
  eraseMatchedRecords,
  emptyForgetSummary,
  type CuratorForgetDeps,
  type ForgetRunSummary,
} from "./curator-forget.js";
import {
  DEFAULT_CURATOR_PROMPT,
  emptySummary,
  retrySyncRecordsInternal,
  runRetainUpTo,
  type CuratorSyncDeps,
  type MemoryStoreSelection,
  type RetainRunSummary,
  type RetrySyncSummary,
} from "./curator-sync.js";
import { MemoryStoreFactory } from "./factory.js";
import {
  parseCuratorExtractionJson,
  repairCuratorJson,
  type CuratorExtractionOutput,
  type CuratorFactItem,
} from "./curator-json.js";
import { isBackgroundTicketOpenLoop } from "./open-loop-extractor.js";
import { normalizeMemoryEndpointKey, type MemoryStore } from "./store.js";

export { isBackgroundTicketOpenLoop, type CuratorOpenLoopItem } from "./open-loop-extractor.js";
export {
  parseCuratorExtractionJson,
  repairCuratorJson,
  type CuratorExtractionOutput,
  type CuratorFactItem,
};
export type { ForgetRunSummary, MemoryStoreSelection, RetainRunSummary };

/** Cooldown before immediate batch extraction after `/stop` or explicit user denial/correction. */
export const DEFAULT_CURATOR_VOLATILE_COOLDOWN_MS = 2 * 60_000;

const VOLATILE_CORRECTION_RE =
  /(?:不不不|不是不是|不对|搞错了|理解错了|弄错了|别发了|不要发了|先别发|别传了|停下|住手|不是这个意思|我说的是|重新来|\/stop\b|\/cancel\b)/i;

const SHORT_STOP_UTTERANCE_RE = /^(?:停|停一下|先停|stop|cancel|abort)[!！。.\s]*$/i;

export interface MemoryCuratorOptions {
  volatileCooldownMs?: number;
  nowFn?: () => number;
}

/**
 * Coordinates asynchronous neutral memory extraction (Curator slot), bank routing
 * (`persona` vs `tech`), pre-compaction retention, degraded retries, and `/forget`.
 */
export class MemoryCurator {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly userLocks = new Map<string, Promise<unknown>>();
  private readonly inflightTasks = new Set<Promise<unknown>>();
  private readonly lastInterruptionByUser = new Map<string, number>();
  private readonly storeFactory: MemoryStoreFactory;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly disposeController = new AbortController();
  private curatorPrompt = DEFAULT_CURATOR_PROMPT;
  private readonly getHatoConfig: () => HatoConfig;
  private readonly getMemoryStore: () => MemoryStore | null;
  private readonly volatileCooldownMs: number;
  private readonly nowFn: () => number;

  constructor(
    hatoConfigOrGetter: HatoConfig | (() => HatoConfig),
    private readonly modelRegistry: ModelRegistry,
    private readonly proxyRouter: ScopedProxyRouter,
    private readonly repo: HatoRepository,
    memoryStoreOrGetter: MemoryStore | null | (() => MemoryStore | null),
    providerStores?: readonly MemoryStore[],
    storeFactory?: MemoryStoreFactory,
    options?: MemoryCuratorOptions,
  ) {
    this.getHatoConfig = toConfigGetter(hatoConfigOrGetter);
    this.getMemoryStore = toConfigGetter(memoryStoreOrGetter);
    this.volatileCooldownMs = Math.max(
      0,
      options?.volatileCooldownMs ?? DEFAULT_CURATOR_VOLATILE_COOLDOWN_MS,
    );
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.storeFactory =
      storeFactory ??
      new MemoryStoreFactory({
        getConfig: this.getHatoConfig,
        proxyRouter: this.proxyRouter,
        repo: this.repo,
        initialStores: providerStores,
      });
    if (storeFactory && providerStores) {
      for (const store of providerStores) {
        this.registerProviderStore(store);
      }
    }
    const initialStore = this.memoryStore;
    if (initialStore) {
      this.registerProviderStore(initialStore);
    }
    this.reloadPrompt();
  }

  private get hatoConfig(): HatoConfig {
    return this.getHatoConfig();
  }

  private get memoryStore(): MemoryStore | null {
    return this.getMemoryStore();
  }

  registerProviderStore(store: MemoryStore): void {
    this.storeFactory.registerStore(store);
  }

  onConfigReloaded(): void {
    const activeStore = this.memoryStore;
    if (activeStore) {
      this.registerProviderStore(activeStore);
    }
    this.reloadPrompt();
  }

  /**
   * Select the target MemoryStore for a ledger record (shared by `/forget` and sync retries).
   * Records that already hold a remote `externalMemoryId` without endpoint provenance are
   * refused (`missing_provenance`) whenever the candidate store is endpoint-based, preventing
   * cross-instance overwrites or false-positive erases.
   */
  selectStoreForRecord(params: {
    provider: string;
    endpointKey: string | null | undefined;
    externalMemoryId: string | null | undefined;
  }): MemoryStoreSelection {
    const normalizedProvider = params.provider.trim();
    if (!normalizedProvider || normalizedProvider === "none") {
      return { status: "unavailable" };
    }

    const expectedKey = normalizeMemoryEndpointKey(params.endpointKey);
    const hasExternalId = Boolean(params.externalMemoryId?.trim());

    if (expectedKey) {
      const store = this.storeFactory.resolveStoreForTarget(
        normalizedProvider,
        expectedKey,
        this.memoryStore,
      );
      if (!store || !store.isConfigured()) {
        return { status: "unavailable" };
      }
      const resolvedKey = normalizeMemoryEndpointKey(store.endpointKey);
      if (resolvedKey !== expectedKey) {
        return { status: "unavailable" };
      }
      return { status: "matched", store, verifiedOriginalEndpoint: true };
    }

    const candidate = this.storeFactory.resolveStoreForTarget(
      normalizedProvider,
      null,
      this.memoryStore,
    );
    if (!candidate || !candidate.isConfigured()) {
      return { status: "unavailable" };
    }

    if (hasExternalId && normalizeMemoryEndpointKey(candidate.endpointKey)) {
      return { status: "missing_provenance" };
    }

    return { status: "matched", store: candidate, verifiedOriginalEndpoint: false };
  }

  reloadPrompt(): void {
    const promptPath = resolve(this.hatoConfig.paths.prompts_dir, "curator.md");
    if (existsSync(promptPath)) {
      this.curatorPrompt = readFileSync(promptPath, "utf8").trim() || DEFAULT_CURATOR_PROMPT;
    } else {
      this.curatorPrompt = DEFAULT_CURATOR_PROMPT;
    }
  }

  getCuratorConfig(): ResolvedMemoryCuratorConfig {
    return resolveMemoryCuratorConfig(this.hatoConfig);
  }

  isActive(): boolean {
    if (this.disposed) return false;
    return (
      this.getCuratorConfig().enabled &&
      Boolean(this.memoryStore && this.memoryStore.isConfigured())
    );
  }

  /**
   * Records a recent `/stop` or explicit interruption for the user so immediate batch
   * extraction enters a brief cooldown window while the user clarifies intent.
   */
  recordInterruption(canonicalUserId: string, atMs = this.nowFn()): void {
    this.lastInterruptionByUser.set(canonicalUserId, atMs);
  }

  private getVolatileCooldownRemainingMs(
    canonicalUserId: string,
    pending: readonly RawMessageRecord[],
  ): number {
    if (this.volatileCooldownMs <= 0) return 0;
    const now = this.nowFn();
    let remainingMs = 0;

    const lastInt = this.lastInterruptionByUser.get(canonicalUserId);
    if (lastInt !== undefined) {
      const elapsed = now - lastInt;
      if (elapsed >= 0 && elapsed < this.volatileCooldownMs) {
        remainingMs = Math.max(remainingMs, this.volatileCooldownMs - elapsed);
      } else if (elapsed >= this.volatileCooldownMs) {
        this.lastInterruptionByUser.delete(canonicalUserId);
      }
    }

    const recentTail = pending.slice(-4);
    for (const msg of recentTail) {
      if (msg.role !== "user") continue;
      const trimmed = msg.content.trim();
      if (!trimmed) continue;
      if (!VOLATILE_CORRECTION_RE.test(trimmed) && !SHORT_STOP_UTTERANCE_RE.test(trimmed)) {
        continue;
      }
      const elapsed = now - msg.createdAt;
      if (elapsed >= 0 && elapsed < this.volatileCooldownMs) {
        remainingMs = Math.max(remainingMs, this.volatileCooldownMs - elapsed);
      }
    }

    return remainingMs;
  }

  /**
   * Schedule idle extraction or trigger immediate batch extraction once pending messages
   * exceed `batch_message_threshold` (deferring briefly after `/stop` or user denials/corrections).
   */
  recordInteraction(canonicalUserId: string): void {
    this.clearUserTimer(canonicalUserId);
    if (this.disposed || !this.isActive()) return;

    const cfg = this.getCuratorConfig();
    const pending = this.repo.listMessagesPendingRetain(canonicalUserId, cfg.batchMessageThreshold + 1);
    const idleMs = Math.max(1, cfg.idleRetainAfterMinutes) * 60_000;

    if (pending.length >= cfg.batchMessageThreshold) {
      const cooldownRemainingMs = this.getVolatileCooldownRemainingMs(canonicalUserId, pending);
      if (cooldownRemainingMs > 0) {
        const deferMs = Math.min(idleMs, Math.max(1_000, cooldownRemainingMs));
        logInfo(
          "CURATOR",
          `deferring batch retain for ${canonicalUserId} by ${Math.ceil(deferMs / 1000)}s due to recent interruption/correction`,
        );
        const timer = setTimeout(() => {
          this.timers.delete(canonicalUserId);
          if (this.disposed) return;
          void this.retainPending(canonicalUserId).catch((err) => {
            logWarn(
              "CURATOR",
              `deferred batch retain failed for ${canonicalUserId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }, deferMs);
        timer.unref();
        this.timers.set(canonicalUserId, timer);
        return;
      }

      void this.retainPending(canonicalUserId).catch((err) => {
        logWarn(
          "CURATOR",
          `batch retain failed for ${canonicalUserId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      return;
    }

    const timer = setTimeout(() => {
      this.timers.delete(canonicalUserId);
      if (this.disposed) return;
      void this.retainPending(canonicalUserId).catch((err) => {
        logWarn(
          "CURATOR",
          `idle retain failed for ${canonicalUserId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, idleMs);
    timer.unref();
    this.timers.set(canonicalUserId, timer);
  }

  /**
   * Pre-compaction hook: guarantee messages leaving the hot zone have been distilled
   * and queued/synced before CompactionManager truncates them.
   */
  async retainBeforeCompaction(
    canonicalUserId: string,
    messagesToCompact: readonly RawMessageRecord[],
  ): Promise<RetainRunSummary> {
    if (this.disposed || messagesToCompact.length === 0 || !this.isActive()) {
      return emptySummary();
    }
    const cutoffMsg = messagesToCompact[messagesToCompact.length - 1]!;
    return this.runWithUserLock(canonicalUserId, () =>
      runRetainUpTo(this.getSyncDeps(), canonicalUserId, {
        maxCreatedAt: cutoffMsg.createdAt,
        maxMsgId: cutoffMsg.id,
        includeDeniedRetries: false,
      }),
    );
  }

  /**
   * Flush all pending messages (and optionally retry previously failed/denied syncs).
   */
  async retainPending(
    canonicalUserId: string,
    opts?: { includeDeniedRetries?: boolean },
  ): Promise<RetainRunSummary> {
    if (this.disposed || !this.isActive()) {
      return emptySummary();
    }
    return this.runWithUserLock(canonicalUserId, () =>
      runRetainUpTo(this.getSyncDeps(), canonicalUserId, {
        includeDeniedRetries: opts?.includeDeniedRetries ?? false,
      }),
    );
  }

  /**
   * Retry degraded/error (and optionally denied) memory sync records without re-running LLM extraction.
   */
  async retryPendingSyncs(
    canonicalUserId: string,
    opts?: { includeDenied?: boolean },
  ): Promise<RetrySyncSummary> {
    if (this.disposed || !this.memoryStore || !this.memoryStore.isConfigured()) {
      return {
        retriedCount: 0,
        syncedCount: 0,
        degradedCount: 0,
        deniedCount: 0,
        errorCount: 0,
      };
    }
    return this.runWithUserLock(canonicalUserId, () =>
      retrySyncRecordsInternal(this.getSyncDeps(), canonicalUserId, opts?.includeDenied ?? false),
    );
  }

  /**
   * Cascade forget matching memory records remotely (MemoryEcho `/messages/erase`) and locally in SQLite.
   */
  async forgetByQuery(canonicalUserId: string, query: string): Promise<ForgetRunSummary> {
    const trimmed = query.trim();
    if (!trimmed || this.disposed) {
      return emptyForgetSummary();
    }

    return this.runWithUserLock(canonicalUserId, async () => {
      if (this.disposed) return emptyForgetSummary();
      const matches = this.repo.searchMemorySyncRecords(canonicalUserId, trimmed, 50);
      return eraseMatchedRecords(this.getForgetDeps(), canonicalUserId, matches);
    });
  }

  async forgetByRecordIds(canonicalUserId: string, recordIds: string[]): Promise<ForgetRunSummary> {
    const cleanIds = [...new Set(recordIds.map((id) => id.trim()).filter(Boolean))];
    if (cleanIds.length === 0 || this.disposed) {
      return emptyForgetSummary();
    }

    return this.runWithUserLock(canonicalUserId, async () => {
      if (this.disposed) return emptyForgetSummary();
      const matches = this.repo.getMemorySyncRecordsByIds(canonicalUserId, cleanIds);
      return eraseMatchedRecords(this.getForgetDeps(), canonicalUserId, matches);
    });
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    this.disposed = true;
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort();
    }
    for (const key of [...this.timers.keys()]) {
      this.clearUserTimer(key);
    }

    this.storeFactory.beginShutdown(this.memoryStore);

    const closeAllStores = () => {
      this.storeFactory.closeAll(this.memoryStore);
    };

    const snapshot = [...this.inflightTasks, ...this.userLocks.values()];
    if (snapshot.length === 0) {
      closeAllStores();
      this.disposePromise = Promise.resolve();
      return this.disposePromise;
    }

    this.disposePromise = (async () => {
      while (this.inflightTasks.size > 0 || this.userLocks.size > 0) {
        await Promise.allSettled([...this.inflightTasks, ...this.userLocks.values()]);
      }
      closeAllStores();
    })();

    return this.disposePromise;
  }

  private getSyncDeps(): CuratorSyncDeps {
    return {
      repo: this.repo,
      modelRegistry: this.modelRegistry,
      proxyRouter: this.proxyRouter,
      disposeSignal: this.disposeController.signal,
      isDisposed: () => this.disposed,
      getActiveStore: () => this.memoryStore,
      getCuratorConfig: () => this.getCuratorConfig(),
      getCuratorPrompt: () => this.curatorPrompt,
      getOwnerTimezone: () => this.hatoConfig.owner.timezone,
      getEffectiveTimezone: (canonicalUserId) => this.getEffectiveTimezone(canonicalUserId),
      selectStoreForRecord: (params) => this.selectStoreForRecord(params),
      scheduleRetryAfterFailure: (canonicalUserId, delayMs) =>
        this.scheduleRetryAfterFailure(canonicalUserId, delayMs),
    };
  }

  private getForgetDeps(): CuratorForgetDeps {
    return {
      repo: this.repo,
      isDisposed: () => this.disposed,
      selectStoreForRecord: (params) => this.selectStoreForRecord(params),
    };
  }

  private clearUserTimer(canonicalUserId: string): void {
    const timer = this.timers.get(canonicalUserId);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(canonicalUserId);
  }

  private scheduleRetryAfterFailure(canonicalUserId: string, delayMs = 2 * 60_000): void {
    if (this.disposed || this.timers.has(canonicalUserId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(canonicalUserId);
      if (this.disposed) return;
      void this.retainPending(canonicalUserId).catch((err) => {
        logWarn(
          "CURATOR",
          `retry retain failed for ${canonicalUserId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, delayMs);
    timer.unref?.();
    this.timers.set(canonicalUserId, timer);
  }

  private runWithUserLock<T>(canonicalUserId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.userLocks.get(canonicalUserId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.inflightTasks.add(tail);
    this.userLocks.set(canonicalUserId, tail);
    void tail.finally(() => {
      this.inflightTasks.delete(tail);
      if (this.userLocks.get(canonicalUserId) === tail) {
        this.userLocks.delete(canonicalUserId);
      }
    });
    return next;
  }

  private getEffectiveTimezone(canonicalUserId: string): string {
    const override = this.repo.getActiveScheduleOverride(canonicalUserId, Date.now());
    return override?.tempTimezone || this.hatoConfig.owner.timezone;
  }
}
