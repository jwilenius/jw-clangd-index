import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { runShellCommand, type ShellCommandRequest } from "../src/shellCommandRunner";

const EXIT_POLL_INTERVAL_MS = 20;
const EXIT_POLL_ATTEMPTS = 100;
const NO_SUCH_PROCESS_CODE = "ESRCH";

function shellRequest(
  commandLine: string,
  onOutputLine: (line: string) => void,
  signal = new AbortController().signal,
): ShellCommandRequest {
  return { commandLine, cwd: fs.realpathSync(os.tmpdir()), onOutputLine, signal };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === NO_SUCH_PROCESS_CODE) {
      return false;
    }
    throw error;
  }
}

/** Waits until `pid` exits and its parent reaps it; false when it is still there after about 2 seconds. */
async function waitForExit(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < EXIT_POLL_ATTEMPTS; attempt++) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await delay(EXIT_POLL_INTERVAL_MS);
  }
  return false;
}

describe("runShellCommand", () => {
  it("runs a command line in the shell, in the directory asked for, and reports its exit code", async () => {
    const lines: string[] = [];
    const request = shellRequest("pwd && echo out && echo err >&2 && exit 3", (line) => lines.push(line));

    const result = await runShellCommand(request);

    assert.deepEqual(result, { kind: "exited", exitCode: 3 });
    assert.deepEqual([...lines].sort(), [request.cwd, "err", "out"].sort());
  });

  it("forwards a last line that has no line break", async () => {
    const lines: string[] = [];

    await runShellCommand(shellRequest("printf 'one\\ntwo'", (line) => lines.push(line)));

    assert.deepEqual(lines, ["one", "two"]);
  });

  it("does not start a command whose signal is already aborted", async () => {
    const abortController = new AbortController();
    abortController.abort();
    const lines: string[] = [];

    const result = await runShellCommand(shellRequest("echo started", (line) => lines.push(line), abortController.signal));

    assert.deepEqual(result, { kind: "cancelled" });
    assert.deepEqual(lines, []);
  });

  it("reports a command line that cannot be passed to the shell", async () => {
    const request = shellRequest("echo \u0000", () => {});

    const result = await runShellCommand(request);

    assert.equal(result.kind, "failed");
    assert.match(result.kind === "failed" ? result.reason : "", /^could not start \/bin\/sh in /);
  });

  it("kills what ignored SIGINT and outlived the shell when cancelled", async () => {
    const abortController = new AbortController();
    const leftoverPids: number[] = [];
    const leftoverScript = 'process.on("SIGINT", () => {}); setInterval(() => {}, 1000)';
    const commandLine = `'${process.execPath}' -e '${leftoverScript}' >/dev/null 2>&1 & echo $!; sleep 30`;
    const request = shellRequest(
      commandLine,
      (line) => {
        leftoverPids.push(Number(line));
        abortController.abort();
      },
      abortController.signal,
    );

    const result = await runShellCommand(request);

    assert.deepEqual(result, { kind: "cancelled" });
    assert.equal(leftoverPids.length, 1);
    assert.equal(await waitForExit(leftoverPids[0]!), true);
  });

  it("stops the shell's child process too when cancelled", async () => {
    const abortController = new AbortController();
    const childPids: number[] = [];
    const childScript = "console.log(process.pid); setInterval(() => {}, 1000)";
    const commandLine = `'${process.execPath}' -e '${childScript}'; echo after`;
    const request = shellRequest(
      commandLine,
      (line) => {
        childPids.push(Number(line));
        abortController.abort();
      },
      abortController.signal,
    );

    const result = await runShellCommand(request);

    assert.deepEqual(result, { kind: "cancelled" });
    assert.equal(childPids.length, 1);
    assert.equal(await waitForExit(childPids[0]!), true);
  });
});
