import { spawn, type ChildProcess } from "node:child_process";
import { logWarn } from "../../utils/logger.js";
import {
  isProcessGroupAlive as isProcessGroupAliveUtil,
  signalProcessTree,
} from "../../utils/process-tree.js";
import { workerActivityHub } from "../activity-stream.js";
import type { WorkerAbortOutcome } from "../backend.js";

export interface ProcessCleanupOutcome {
  confirmed: boolean;
  pgid?: number;
  pid?: number;
  forceKilled: boolean;
}

export interface BuiltinAbortAllResult {
  confirmedCount: number;
  unconfirmedPgs: number[];
  unconfirmedPids: number[];
}

export interface ActiveGroupCleanupEntry {
  done: Promise<ProcessCleanupOutcome>;
  cleanup: () => void;
  child: ChildProcess;
  ticketId?: string;
}

export interface ActiveChildCleanupEntry {
  done: Promise<ProcessCleanupOutcome>;
  cleanup: () => void;
  ticketId?: string;
}

export interface TerminateChildProcessOptions {
  graceMs?: number;
  postKillWaitMs?: number;
  onForceKill?: () => void;
  ticketId?: string;
}

export interface ProcessCleanupState {
  activeChildren: Map<string, Set<ChildProcess>>;
  activeGroupCleanups: Map<number, ActiveGroupCleanupEntry>;
  activeChildCleanups: Map<ChildProcess, ActiveChildCleanupEntry>;
  signalChildProcessTree: (child: ChildProcess, signal: NodeJS.Signals) => void;
  isProcessGroupAlive: (pgid: number) => boolean;
}

export function signalChildProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  signalProcessTree(child, signal);
}

export function isProcessGroupAlive(pgid: number): boolean {
  return isProcessGroupAliveUtil(pgid);
}

/**
 * Terminates a child process and its POSIX process group (`-pgid`) with SIGTERM
 * followed by SIGKILL after `graceMs`. Idempotent per `pgid`/`child` so repeated
 * calls (e.g. `/stop` followed by `abortAll()`) share and await the same `done` promise.
 * Keeps at least one ref'd timer alive until the process tree exits or the bounded
 * post-SIGKILL wait expires so Bun's event loop does not exit prematurely during shutdown.
 */
export function terminateChildProcess(
  state: ProcessCleanupState,
  child: ChildProcess,
  options?: TerminateChildProcessOptions,
): { cleanup: () => void; done: Promise<ProcessCleanupOutcome> } {
  const isPosixGroup =
    process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0;
  const pgid = isPosixGroup ? child.pid! : 0;

  if (isPosixGroup) {
    const existing = state.activeGroupCleanups.get(pgid);
    if (existing) {
      if (options?.ticketId && !existing.ticketId) {
        existing.ticketId = options.ticketId;
      }
      return { cleanup: existing.cleanup, done: existing.done };
    }
  } else {
    const existing = state.activeChildCleanups.get(child);
    if (existing) {
      if (options?.ticketId && !existing.ticketId) {
        existing.ticketId = options.ticketId;
      }
      return existing;
    }
  }

  let exited = child.exitCode !== null || child.signalCode !== null;
  let forceKilled = false;
  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : undefined;
  const buildOutcome = (confirmed: boolean): ProcessCleanupOutcome => ({
    confirmed,
    ...(isPosixGroup ? { pgid } : {}),
    ...(pid !== undefined ? { pid } : {}),
    forceKilled,
  });

  const isTreeGone = (): boolean => {
    if (!exited && (child.exitCode !== null || child.signalCode !== null)) {
      exited = true;
    }
    if (isPosixGroup) {
      return exited && !state.isProcessGroupAlive(pgid);
    }
    return exited;
  };

  if (isTreeGone()) {
    return { cleanup: () => undefined, done: Promise.resolve(buildOutcome(true)) };
  }

  let settled = false;
  let checkAndFinish: () => void = () => undefined;

  const done = new Promise<ProcessCleanupOutcome>((resolve) => {
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let postKillTimer: ReturnType<typeof setTimeout> | null = null;
    let postKillPoll: ReturnType<typeof setInterval> | null = null;

    const clearAllTimers = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer);
        postKillTimer = null;
      }
      if (postKillPoll) {
        clearInterval(postKillPoll);
        postKillPoll = null;
      }
    };

    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      child.removeListener("exit", onExit);
      clearAllTimers();
      if (isPosixGroup) {
        state.activeGroupCleanups.delete(pgid);
      } else {
        state.activeChildCleanups.delete(child);
      }
      resolve(buildOutcome(confirmed));
    };

    checkAndFinish = () => {
      if (isTreeGone()) {
        finish(true);
      }
    };

    const onExit = () => {
      exited = true;
      checkAndFinish();
    };

    if (!exited) {
      child.once("exit", onExit);
      if (isTreeGone()) {
        finish(true);
        return;
      }
    }

    state.signalChildProcessTree(child, "SIGTERM");
    checkAndFinish();
    if (settled) return;

    pollTimer = setInterval(checkAndFinish, 25);
    pollTimer.unref();

    const graceMs = options?.graceMs ?? 1500;
    const postKillWaitMs = options?.postKillWaitMs ?? 500;

    // Keep graceTimer and postKillTimer ref'd until finish() clears them so Bun does not
    // exit with code 0 when stdio pipes close before child/process-group termination settles.
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      checkAndFinish();
      if (settled) return;

      if (isPosixGroup) {
        if (state.isProcessGroupAlive(pgid)) {
          try {
            process.kill(-pgid, "SIGKILL");
          } catch {
            // ignore if process group already exited
          }
        }
        if (!exited && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      } else if (!exited && child.exitCode === null && child.signalCode === null) {
        state.signalChildProcessTree(child, "SIGKILL");
      }
      forceKilled = true;
      options?.onForceKill?.();

      checkAndFinish();
      if (settled) return;

      postKillPoll = setInterval(checkAndFinish, 25);
      postKillPoll.unref();
      postKillTimer = setTimeout(() => {
        postKillTimer = null;
        if (isTreeGone()) {
          finish(true);
          return;
        }
        logWarn(
          "WORKER",
          `进程清理超时：SIGKILL 后仍未确认进程树退出 (pgid=${isPosixGroup ? pgid : "-"}, pid=${pid ?? "-"})`,
        );
        finish(false);
      }, postKillWaitMs);
    }, graceMs);
  });

  const cleanup = () => {
    checkAndFinish();
  };

  if (!settled) {
    if (isPosixGroup) {
      state.activeGroupCleanups.set(pgid, {
        done,
        cleanup,
        child,
        ...(options?.ticketId ? { ticketId: options.ticketId } : {}),
      });
    } else {
      state.activeChildCleanups.set(child, {
        done,
        cleanup,
        ...(options?.ticketId ? { ticketId: options.ticketId } : {}),
      });
    }
  }

  return { cleanup, done };
}

export async function abortTicketProcesses(
  state: ProcessCleanupState,
  ticketId: string,
): Promise<ProcessCleanupOutcome[]> {
  const terminationPromises = new Set<Promise<ProcessCleanupOutcome>>();
  for (const entry of state.activeGroupCleanups.values()) {
    if (entry.ticketId === ticketId) {
      terminationPromises.add(entry.done);
    }
  }
  for (const entry of state.activeChildCleanups.values()) {
    if (entry.ticketId === ticketId) {
      terminationPromises.add(entry.done);
    }
  }
  const children = state.activeChildren.get(ticketId);
  if (children) {
    for (const child of children) {
      terminationPromises.add(terminateChildProcess(state, child, { graceMs: 1500, ticketId }).done);
    }
  }
  if (terminationPromises.size === 0) {
    return [];
  }
  const settled = await Promise.allSettled([...terminationPromises]);
  return settled
    .filter((r): r is PromiseFulfilledResult<ProcessCleanupOutcome> => r.status === "fulfilled")
    .map((r) => r.value);
}

export function summarizeAbortOutcomes(outcomes: readonly ProcessCleanupOutcome[]): WorkerAbortOutcome {
  let processExitUnconfirmed = false;
  const unconfirmedPidSet = new Set<number>();
  const unconfirmedPgSet = new Set<number>();
  for (const outcome of outcomes) {
    if (!outcome.confirmed) {
      processExitUnconfirmed = true;
      if (outcome.pid !== undefined) unconfirmedPidSet.add(outcome.pid);
      if (outcome.pgid !== undefined) unconfirmedPgSet.add(outcome.pgid);
    }
  }
  if (!processExitUnconfirmed) {
    return { processExitUnconfirmed: false };
  }
  return {
    processExitUnconfirmed: true,
    unconfirmedPids: [...unconfirmedPidSet],
    ...(unconfirmedPgSet.size > 0 ? { unconfirmedPgids: [...unconfirmedPgSet] } : {}),
  };
}

export async function abortAllProcessesDetailed(
  state: ProcessCleanupState,
  sessionTicketIds: Iterable<string>,
  abortTicketDetailed: (ticketId: string) => Promise<ProcessCleanupOutcome[]>,
): Promise<BuiltinAbortAllResult & { unconfirmedCount: number }> {
  const ticketIds = new Set<string>([...sessionTicketIds, ...state.activeChildren.keys()]);
  const trackedPromises = new Set<Promise<ProcessCleanupOutcome>>();
  for (const entry of state.activeGroupCleanups.values()) {
    trackedPromises.add(entry.done);
  }
  for (const entry of state.activeChildCleanups.values()) {
    trackedPromises.add(entry.done);
  }

  const ticketOutcomes = (
    await Promise.all([...ticketIds].map((id) => abortTicketDetailed(id)))
  ).flat();

  for (const entry of state.activeGroupCleanups.values()) {
    trackedPromises.add(entry.done);
  }
  for (const entry of state.activeChildCleanups.values()) {
    trackedPromises.add(entry.done);
  }

  const remainingSettled =
    trackedPromises.size > 0 ? await Promise.allSettled([...trackedPromises]) : [];
  const remainingOutcomes = remainingSettled
    .filter((r): r is PromiseFulfilledResult<ProcessCleanupOutcome> => r.status === "fulfilled")
    .map((r) => r.value);

  const allOutcomes = [...ticketOutcomes, ...remainingOutcomes];
  const seenKeys = new Set<string>();
  let confirmedCount = 0;
  let unconfirmedCount = 0;
  const unconfirmedPgSet = new Set<number>();
  const unconfirmedPidSet = new Set<number>();

  for (const outcome of allOutcomes) {
    const key =
      outcome.pgid !== undefined
        ? `pg:${outcome.pgid}`
        : outcome.pid !== undefined
          ? `pid:${outcome.pid}`
          : `obj:${seenKeys.size}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    if (outcome.confirmed) {
      confirmedCount += 1;
    } else {
      unconfirmedCount += 1;
      if (outcome.pgid !== undefined) unconfirmedPgSet.add(outcome.pgid);
      if (outcome.pid !== undefined) unconfirmedPidSet.add(outcome.pid);
    }
  }

  return {
    confirmedCount,
    unconfirmedCount,
    unconfirmedPgs: [...unconfirmedPgSet],
    unconfirmedPids: [...unconfirmedPidSet],
  };
}

export function summarizeAbortAllOutcome(
  res: BuiltinAbortAllResult & { unconfirmedCount: number },
): WorkerAbortOutcome {
  if (
    res.unconfirmedCount === 0 &&
    res.unconfirmedPids.length === 0 &&
    res.unconfirmedPgs.length === 0
  ) {
    return { processExitUnconfirmed: false };
  }
  return {
    processExitUnconfirmed: true,
    unconfirmedPids: res.unconfirmedPids,
    ...(res.unconfirmedPgs.length > 0 ? { unconfirmedPgids: res.unconfirmedPgs } : {}),
  };
}

export interface WorkerShellCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  killedByTimeout: boolean;
  spawnError?: string;
}

export function executeWorkerShellCommand(params: {
  ticketId: string;
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  maxBytes: number;
  stepKey: string;
  activityPersistDir: string;
  activeChildren: Map<string, Set<ChildProcess>>;
  terminateChildProcess: (
    child: ChildProcess,
    options?: TerminateChildProcessOptions,
  ) => { cleanup: () => void; done: Promise<ProcessCleanupOutcome> };
}): Promise<WorkerShellCommandResult> {
  return new Promise<WorkerShellCommandResult>((resolveCmd) => {
    const child = spawn("sh", ["-lc", params.command], {
      cwd: params.cwd,
      env: params.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let ticketChildren = params.activeChildren.get(params.ticketId);
    if (!ticketChildren) {
      ticketChildren = new Set();
      params.activeChildren.set(params.ticketId, ticketChildren);
    }
    ticketChildren.add(child);

    let stdoutBuf = "";
    let stderrBuf = "";
    let totalBytes = 0;
    let killedByTimeout = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelTermination: (() => void) | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const buildDisplayOutput = () =>
      [stdoutBuf.trimEnd(), stderrBuf.trimEnd() ? `[stderr]\n${stderrBuf.trimEnd()}` : ""]
        .filter(Boolean)
        .join("\n");

    const scheduleStreamPush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        workerActivityHub.upsert(
          params.ticketId,
          {
            stepKey: params.stepKey,
            kind: "command",
            state: "running",
            output: buildDisplayOutput(),
          },
          { persistDir: params.activityPersistDir },
        );
      }, 120);
      flushTimer.unref();
    };

    const finishCmd = (res: {
      code: number | null;
      killedByTimeout: boolean;
      spawnError?: string;
    }) => {
      if (settled) return;
      settled = true;
      const tracked = params.activeChildren.get(params.ticketId);
      if (tracked) {
        tracked.delete(child);
        if (tracked.size === 0) params.activeChildren.delete(params.ticketId);
      }
      if (flushTimer) clearTimeout(flushTimer);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (cancelTermination) cancelTermination();
      if (drainTimer) clearTimeout(drainTimer);
      resolveCmd({
        code: res.code,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        killedByTimeout: res.killedByTimeout,
        spawnError: res.spawnError,
      });
    };

    const timeoutHandle = setTimeout(() => {
      killedByTimeout = true;
      cancelTermination = params.terminateChildProcess(child, {
        graceMs: 2000,
        ticketId: params.ticketId,
        onForceKill: () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        },
      }).cleanup;
    }, params.timeoutMs);
    timeoutHandle.unref();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const s = String(chunk);
      if (totalBytes < params.maxBytes) {
        const slice = s.slice(0, params.maxBytes - totalBytes);
        stdoutBuf += slice;
        totalBytes += slice.length;
        scheduleStreamPush();
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const s = String(chunk);
      if (totalBytes < params.maxBytes) {
        const slice = s.slice(0, params.maxBytes - totalBytes);
        stderrBuf += slice;
        totalBytes += slice.length;
        scheduleStreamPush();
      }
    });

    child.once("error", (err) => {
      finishCmd({
        code: 1,
        killedByTimeout: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
    });

    child.once("exit", (code) => {
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finishCmd({ code, killedByTimeout });
      }, 800);
      drainTimer.unref();
    });

    child.once("close", (code) => {
      finishCmd({ code, killedByTimeout });
    });
  });
}
