import type { RelocationResult } from "./cliResult";
import type { CompileCommandsRefreshResult } from "./compileCommandsRefresh";
import { isClangdRestartNeeded } from "./relocationPolicy";
import type { RelocationSummary } from "./relocationSummary";

/** The effects of one relocation run, which {@link runRelocationSequence} puts in order. */
export interface RelocationSteps {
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
  if (isClangdRestartNeeded(relocation.summary, refresh, steps.isClangdActive())) {
    await steps.restartClangd();
  }
  return { kind: "relocated", summary: relocation.summary, refresh };
}
