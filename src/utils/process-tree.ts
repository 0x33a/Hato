import type { ChildProcess } from "node:child_process";

export interface ProcessTreeTerminateOptions {
  graceMs?: number;
  postKillWaitMs?: number;
  pollIntervalMs?: number;
  hasOwnProcessGroup?: boolean;
  unrefTimers?: boolean;
  onTimeoutWarn?: (info: { pid?: number; pgid?: number }) => void;
}

export interface ProcessTreeTerminateOutcome {
  confirmed: boolean;
  pid?: number;
  pgid?: number;
  forceKilled: boolean;
}

/**
 * Returns true if the given PID is still alive according to POSIX signal 0 probing.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/**
 * Returns true if the given POSIX process group (`-pgid`) still has at least one live member.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0 || pgid === process.pid) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/**
 * Sends a signal to a child process tree (`-pid` on POSIX when detached, falling back to direct `child.kill`).
 */
export function signalProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  opts?: { hasOwnProcessGroup?: boolean },
): void {
  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : undefined;
  const useGroup =
    process.platform !== "win32" &&
    pid !== undefined &&
    pid !== process.pid &&
    opts?.hasOwnProcessGroup !== false;
  if (useGroup) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall through to direct child.kill when group leader already exited or group is unavailable.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore if already exited
  }
}

/**
 * Gracefully terminates a child process tree: sends SIGTERM, polls until `graceMs`,
 * escalates to SIGKILL, and polls until `postKillWaitMs` to confirm exit.
 */
export function terminateProcessTree(
  child: ChildProcess,
  opts?: ProcessTreeTerminateOptions,
): { done: Promise<ProcessTreeTerminateOutcome> } {
  const graceMs = opts?.graceMs ?? 1500;
  const postKillWaitMs = opts?.postKillWaitMs ?? 500;
  const pollIntervalMs = opts?.pollIntervalMs ?? 50;
  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : undefined;
  const isPosixGroup =
    process.platform !== "win32" &&
    pid !== undefined &&
    pid !== process.pid &&
    opts?.hasOwnProcessGroup !== false;
  const pgid = isPosixGroup ? pid : undefined;

  let exited = child.exitCode !== null || child.signalCode !== null;
  let forceKilled = false;

  const isTreeGone = (): boolean => {
    if (!exited && (child.exitCode !== null || child.signalCode !== null)) {
      exited = true;
    }
    if (pgid !== undefined) {
      return exited && !isProcessGroupAlive(pgid);
    }
    return exited;
  };

  if (isTreeGone()) {
    return {
      done: Promise.resolve({
        confirmed: true,
        ...(pid !== undefined ? { pid } : {}),
        ...(pgid !== undefined ? { pgid } : {}),
        forceKilled: false,
      }),
    };
  }

  const maybeUnref = (t: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>) => {
    if (opts?.unrefTimers) {
      t.unref?.();
    }
  };

  const done = new Promise<ProcessTreeTerminateOutcome>((resolve) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let postKillTimer: ReturnType<typeof setTimeout> | null = null;
    let postKillPoll: ReturnType<typeof setInterval> | null = null;

    const clearAllTimers = () => {
      if (graceTimer) clearTimeout(graceTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (postKillTimer) clearTimeout(postKillTimer);
      if (postKillPoll) clearInterval(postKillPoll);
      graceTimer = null;
      pollTimer = null;
      postKillTimer = null;
      postKillPoll = null;
    };

    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      child.removeListener("exit", onExit);
      clearAllTimers();
      resolve({
        confirmed,
        ...(pid !== undefined ? { pid } : {}),
        ...(pgid !== undefined ? { pgid } : {}),
        forceKilled,
      });
    };

    const checkAndFinish = () => {
      if (isTreeGone()) {
        finish(true);
      }
    };

    const onExit = () => {
      exited = true;
      checkAndFinish();
    };

    child.once("exit", onExit);
    signalProcessTree(child, "SIGTERM", { hasOwnProcessGroup: isPosixGroup });
    checkAndFinish();
    if (settled) return;

    pollTimer = setInterval(checkAndFinish, pollIntervalMs);
    maybeUnref(pollTimer);

    graceTimer = setTimeout(() => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      checkAndFinish();
      if (settled) return;
      forceKilled = true;
      signalProcessTree(child, "SIGKILL", { hasOwnProcessGroup: isPosixGroup });
      checkAndFinish();
      if (settled) return;

      postKillPoll = setInterval(checkAndFinish, pollIntervalMs);
      maybeUnref(postKillPoll);

      postKillTimer = setTimeout(() => {
        if (isTreeGone()) {
          finish(true);
          return;
        }
        opts?.onTimeoutWarn?.({ pid, pgid });
        finish(false);
      }, postKillWaitMs);
      maybeUnref(postKillTimer);
    }, graceMs);
    maybeUnref(graceTimer);
  });

  return { done };
}
