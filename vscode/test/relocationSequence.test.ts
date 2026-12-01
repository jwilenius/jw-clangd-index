import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { RelocationResult } from "../src/cliResult";
import type { CompileCommandsRefreshResult } from "../src/compileCommandsRefresh";
import { type RelocationSteps, runRelocationSequence } from "../src/relocationSequence";
import type { RelocationSummary } from "../src/relocationSummary";

const COMMAND_LINE = "bazel run //:refresh_compile_commands";
const SUMMARY: RelocationSummary = {
  isDryRun: false,
  donorRoot: "/work/main",
  donorChangedFiles: 0,
  targetRoot: "/work/feature",
  shards: { relocated: 5, keptExisting: 0, skippedDeleted: 0, skippedUnsupportedVersion: 0, failed: 0 },
  cdb: { action: "written", path: "/work/feature/compile_commands.json", reason: undefined, targetHasCdb: true },
  reindex: { hasCdbMainFiles: true, reindexedTus: [], staleFiles: 0, mainFilesWithoutShard: [] },
  reindexFailure: undefined,
  elapsedSeconds: 1,
};
const RELOCATED: RelocationResult = { kind: "relocated", summary: SUMMARY };

/** Steps that record the order in which the sequence calls them. */
function recordingSteps(relocation: RelocationResult, refresh: CompileCommandsRefreshResult): { steps: RelocationSteps; calls: string[] } {
  const calls: string[] = [];
  const steps: RelocationSteps = {
    relocate: async () => {
      calls.push("relocate");
      return relocation;
    },
    reportRelocation: () => {
      calls.push("report");
    },
    refreshCompileCommands: async () => {
      calls.push("refresh");
      return refresh;
    },
    isClangdActive: () => true,
    restartClangd: async () => {
      calls.push("restart");
    },
  };
  return { steps, calls };
}

describe("runRelocationSequence", () => {
  it("neither reports, refreshes nor restarts after a failed relocation", async () => {
    const { steps, calls } = recordingSteps({ kind: "failed", reason: "no donor" }, { kind: "succeeded", commandLine: COMMAND_LINE });

    const result = await runRelocationSequence(steps);

    assert.deepEqual(result, { kind: "failed", reason: "no donor" });
    assert.deepEqual(calls, ["relocate"]);
  });

  it("reports the relocation before the refresh, and restarts clangd once, after the refresh", async () => {
    const refresh: CompileCommandsRefreshResult = { kind: "succeeded", commandLine: COMMAND_LINE };
    const { steps, calls } = recordingSteps(RELOCATED, refresh);

    const result = await runRelocationSequence(steps);

    assert.deepEqual(result, { kind: "relocated", summary: SUMMARY, refresh });
    assert.deepEqual(calls, ["relocate", "report", "refresh", "restart"]);
  });

  it("still restarts clangd once after a failed or cancelled refresh", async () => {
    const outcomes: CompileCommandsRefreshResult[] = [
      { kind: "failed", commandLine: COMMAND_LINE, reason: "exit code 1" },
      { kind: "cancelled", commandLine: COMMAND_LINE },
    ];
    for (const refresh of outcomes) {
      const { steps, calls } = recordingSteps(RELOCATED, refresh);

      const result = await runRelocationSequence(steps);

      assert.deepEqual(result, { kind: "relocated", summary: SUMMARY, refresh });
      assert.deepEqual(calls, ["relocate", "report", "refresh", "restart"]);
    }
  });

  it("restarts clangd once for the relocated shards when the refresh is skipped", async () => {
    const { steps, calls } = recordingSteps(RELOCATED, { kind: "skipped" });

    await runRelocationSequence(steps);

    assert.deepEqual(calls, ["relocate", "report", "refresh", "restart"]);
  });
});
