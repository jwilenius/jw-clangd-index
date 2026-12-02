import type { RelocationResult } from "./cliResult";
import type { CompileCommandsRefreshResult } from "./compileCommandsRefresh";
import { isClangdRestartNeeded } from "./relocationPolicy";
import type { RelocationSummary } from "./relocationSummary";

/** The effects that record a refresh, so that a catch-up refresh does not run it again on the next open. */
export interface RefreshRecordSteps {
  readonly hasBazelOut: () => Promise<boolean>;
  readonly recordRefresh: () => Promise<void>;
}

/** The effects of one relocation run, which {@link runRelocationSequence} puts in order. */
export interface RelocationSteps extends RefreshRecordSteps {
  readonly relocate: () => Promise<RelocationResult>;
  /** Tells the user what a successful relocation did, before a refresh that may take minutes. */
  readonly reportRelocation: (summary: RelocationSummary) => void;
  readonly refreshCompileCommands: () => Promise<CompileCommandsRefreshResult>;
  readonly isClangdActive: () => boolean;
  readonly restartClangd: () => Promise<void>;
}

export type RelocationSequenceResult =
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "relocated"; readonly summary: RelocationSummary; readonly refresh: CompileCommandsRefreshResult };

/** Relocates and reports it, then refreshes the compile commands, then restarts clangd at most once so it sees both; a failed relocation stops it. */
export async function runRelocationSequence(steps: RelocationSteps): Promise<RelocationSequenceResult> {
  const relocation = await steps.relocate();
  if (relocation.kind === "failed") {
    return relocation;
  }
  steps.reportRelocation(relocation.summary);
  const refresh = await steps.refreshCompileCommands();
  await recordRefreshWithoutBazelOut(refresh, steps);
  if (isClangdRestartNeeded(relocation.summary, refresh, steps.isClangdActive())) {
    await steps.restartClangd();
  }
  return { kind: "relocated", summary: relocation.summary, refresh };
}

/** The effects of a catch-up refresh, which {@link runCatchUpRefreshSequence} puts in order. */
export interface CatchUpRefreshSteps extends RefreshRecordSteps {
  readonly refreshCompileCommands: () => Promise<CompileCommandsRefreshResult>;
  readonly isClangdActive: () => boolean;
  readonly restartClangd: () => Promise<void>;
}

/** Refreshes the compile commands of a worktree that opened without a relocation, then restarts clangd once, whatever the outcome. */
export async function runCatchUpRefreshSequence(steps: CatchUpRefreshSteps): Promise<CompileCommandsRefreshResult> {
  const refresh = await steps.refreshCompileCommands();
  await recordRefreshWithoutBazelOut(refresh, steps);
  if (steps.isClangdActive()) {
    await steps.restartClangd();
  }
  return refresh;
}

/**
 * Records a refresh that completed, even with a failure, only while `bazel-out` is still missing, because a present `bazel-out` already stops a rerun.
 * Recording no more than that keeps a later worktree at a reused path from looking refreshed.
 */
async function recordRefreshWithoutBazelOut(refresh: CompileCommandsRefreshResult, steps: RefreshRecordSteps): Promise<void> {
  const isCompleted = refresh.kind === "succeeded" || refresh.kind === "failed";
  if (isCompleted && !(await steps.hasBazelOut())) {
    await steps.recordRefresh();
  }
}
