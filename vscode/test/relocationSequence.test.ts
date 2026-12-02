import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { RelocationResult } from "../src/cliResult";
import type { CompileCommandsRefreshResult } from "../src/compileCommandsRefresh";
import {
  type CatchUpRefreshSteps,
  type RelocationSteps,
  runCatchUpRefreshSequence,
  runRelocationSequence,
} from "../src/relocationSequence";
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

/** Steps that record the order in which the sequence calls them; `bazel-out` exists after the refresh unless `hasBazelOutAfter` is false. */
function recordingSteps(
  relocation: RelocationResult,
  refresh: CompileCommandsRefreshResult,
  hasBazelOutAfter = true,
): { steps: RelocationSteps; calls: string[] } {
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
    hasBazelOut: async () => {
      calls.push("checkBazelOut");
      return hasBazelOutAfter;
    },
    recordRefresh: async () => {
      calls.push("record");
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
    assert.deepEqual(calls, ["relocate", "report", "refresh", "checkBazelOut", "restart"]);
  });

  it("still restarts clangd once after a failed or cancelled refresh", async () => {
    const cases: { refresh: CompileCommandsRefreshResult; expectedCalls: string[] }[] = [
      {
        refresh: { kind: "failed", commandLine: COMMAND_LINE, reason: "exit code 1" },
        expectedCalls: ["relocate", "report", "refresh", "checkBazelOut", "restart"],
      },
      { refresh: { kind: "cancelled", commandLine: COMMAND_LINE }, expectedCalls: ["relocate", "report", "refresh", "restart"] },
    ];
    for (const { refresh, expectedCalls } of cases) {
      const { steps, calls } = recordingSteps(RELOCATED, refresh);

      const result = await runRelocationSequence(steps);

      assert.deepEqual(result, { kind: "relocated", summary: SUMMARY, refresh });
      assert.deepEqual(calls, expectedCalls);
    }
  });

  it("records a completed refresh that left no bazel-out, before restarting clangd", async () => {
    const { steps, calls } = recordingSteps(RELOCATED, { kind: "succeeded", commandLine: COMMAND_LINE }, false);

    await runRelocationSequence(steps);

    assert.deepEqual(calls, ["relocate", "report", "refresh", "checkBazelOut", "record", "restart"]);
  });

  it("restarts clangd once for the relocated shards when the refresh is skipped", async () => {
    const { steps, calls } = recordingSteps(RELOCATED, { kind: "skipped" });

    await runRelocationSequence(steps);

    assert.deepEqual(calls, ["relocate", "report", "refresh", "restart"]);
  });
});

interface CatchUpScenario {
  readonly refresh: CompileCommandsRefreshResult;
  readonly hasBazelOutAfter: boolean;
  readonly isClangdActive: boolean;
}

/** Catch-up steps that record the order in which the sequence calls them. */
function recordingCatchUpSteps(scenario: CatchUpScenario): { steps: CatchUpRefreshSteps; calls: string[] } {
  const calls: string[] = [];
  const steps: CatchUpRefreshSteps = {
    refreshCompileCommands: async () => {
      calls.push("refresh");
      return scenario.refresh;
    },
    hasBazelOut: async () => {
      calls.push("checkBazelOut");
      return scenario.hasBazelOutAfter;
    },
    recordRefresh: async () => {
      calls.push("record");
    },
    isClangdActive: () => scenario.isClangdActive,
    restartClangd: async () => {
      calls.push("restart");
    },
  };
  return { steps, calls };
}

describe("runCatchUpRefreshSequence", () => {
  const SUCCEEDED: CompileCommandsRefreshResult = { kind: "succeeded", commandLine: COMMAND_LINE };

  it("records a completed refresh that left no bazel-out, then restarts clangd once", async () => {
    const failed: CompileCommandsRefreshResult = { kind: "failed", commandLine: COMMAND_LINE, reason: "exit code 1" };
    for (const refresh of [SUCCEEDED, failed]) {
      const { steps, calls } = recordingCatchUpSteps({ refresh, hasBazelOutAfter: false, isClangdActive: true });

      const result = await runCatchUpRefreshSequence(steps);

      assert.deepEqual(result, refresh);
      assert.deepEqual(calls, ["refresh", "checkBazelOut", "record", "restart"]);
    }
  });

  it("does not record a refresh that created bazel-out", async () => {
    const { steps, calls } = recordingCatchUpSteps({ refresh: SUCCEEDED, hasBazelOutAfter: true, isClangdActive: true });

    await runCatchUpRefreshSequence(steps);

    assert.deepEqual(calls, ["refresh", "checkBazelOut", "restart"]);
  });

  it("does not record a cancelled refresh, but still restarts clangd", async () => {
    const cancelled: CompileCommandsRefreshResult = { kind: "cancelled", commandLine: COMMAND_LINE };
    const { steps, calls } = recordingCatchUpSteps({ refresh: cancelled, hasBazelOutAfter: false, isClangdActive: true });

    const result = await runCatchUpRefreshSequence(steps);

    assert.deepEqual(result, cancelled);
    assert.deepEqual(calls, ["refresh", "restart"]);
  });

  it("does not restart an inactive clangd", async () => {
    const { steps, calls } = recordingCatchUpSteps({ refresh: SUCCEEDED, hasBazelOutAfter: false, isClangdActive: false });

    await runCatchUpRefreshSequence(steps);

    assert.deepEqual(calls, ["refresh", "checkBazelOut", "record"]);
  });
});
