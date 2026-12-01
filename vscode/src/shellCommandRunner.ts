import { type ChildProcessByStdio, spawn } from "node:child_process";
import * as readline from "node:readline";
import type { Readable } from "node:stream";

/** How long a cancelled command may take to stop after SIGINT before its process group gets SIGKILL. */
const CANCEL_GRACE_MS = 5_000;
const NO_SUCH_PROCESS_CODE = "ESRCH";

export interface ShellCommandRequest {
  readonly commandLine: string;
  readonly cwd: string;
  /** Called with each line of stdout and stderr, without its line break, and with a note when cancelling cannot signal the command. */
  readonly onOutputLine: (line: string) => void;
  /** Aborting stops the command and everything it started. */
  readonly signal: AbortSignal;
}

/** `exited` for any exit code; `failed` when the shell could not start or a signal from elsewhere stopped it. */
export type ShellCommandResult =
  | { readonly kind: "exited"; readonly exitCode: number }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "cancelled" };

/**
 * Runs `request.commandLine` with `/bin/sh` in a process group of its own; never rejects.
 * Cancelling sends SIGINT to the whole group, as Ctrl+C in a terminal does, so the shell's children stop too.
 * SIGKILL follows for whatever is left in the group once the shell has exited, or after a grace period if it has not.
 */
export function runShellCommand(request: ShellCommandRequest): Promise<ShellCommandResult> {
  if (request.signal.aborted) {
    return Promise.resolve({ kind: "cancelled" });
  }
  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    child = spawn(request.commandLine, { cwd: request.cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    // spawn throws for arguments it rejects outright, such as a command line with a NUL character.
    return Promise.resolve({ kind: "failed", reason: describeStartFailure(request.cwd, error) });
  }
  forwardLines(child.stdout, request.onOutputLine);
  forwardLines(child.stderr, request.onOutputLine);
  return waitForGroup(child, request);
}

/** @param child a shell spawned with piped stdout and stderr, as the leader of its own process group. */
function waitForGroup(child: ChildProcessByStdio<null, Readable, Readable>, request: ShellCommandRequest): Promise<ShellCommandResult> {
  const report = request.onOutputLine;
  return new Promise((resolve) => {
    let killTimer: NodeJS.Timeout | undefined;
    let wasCancelledBeforeExit = false;
    const cancel = (): void => {
      wasCancelledBeforeExit = child.exitCode === null && child.signalCode === null;
      signalProcessGroup(child.pid, "SIGINT", report);
      killTimer = setTimeout(() => signalProcessGroup(child.pid, "SIGKILL", report), CANCEL_GRACE_MS);
    };
    request.signal.addEventListener("abort", cancel, { once: true });
    const finish = (result: ShellCommandResult): void => {
      clearTimeout(killTimer);
      request.signal.removeEventListener("abort", cancel);
      if (request.signal.aborted) {
        // Processes that ignored SIGINT and outlived the shell would otherwise keep running.
        signalProcessGroup(child.pid, "SIGKILL", report);
      }
      resolve(result);
    };

    child.on("error", (error) => finish({ kind: "failed", reason: describeStartFailure(request.cwd, error) }));
    child.on("close", (exitCode, signal) => finish(toShellCommandResult(wasCancelledBeforeExit, exitCode, signal)));
  });
}

function describeStartFailure(cwd: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `could not start /bin/sh in ${cwd} (${detail})`;
}

function forwardLines(stream: Readable, onLine: (line: string) => void): void {
  readline.createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => onLine(line));
}

/**
 * A group whose processes have all exited no longer exists, which is fine.
 * Other errors go to `report` instead of being thrown, because the callers run in event handlers and timers.
 */
function signalProcessGroup(leaderPid: number | undefined, signal: NodeJS.Signals, report: (note: string) => void): void {
  if (leaderPid === undefined) {
    return;
  }
  try {
    process.kill(-leaderPid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== NO_SUCH_PROCESS_CODE) {
      report(`could not send ${signal} to process group ${leaderPid}: ${String(code)}`);
    }
  }
}

function toShellCommandResult(wasCancelled: boolean, exitCode: number | null, signal: NodeJS.Signals | null): ShellCommandResult {
  if (wasCancelled) {
    return { kind: "cancelled" };
  }
  if (exitCode !== null) {
    return { kind: "exited", exitCode };
  }
  return { kind: "failed", reason: `the shell was stopped by ${String(signal)}` };
}
