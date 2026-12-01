import type { CompileCommandsRefreshResult } from "./compileCommandsRefresh";
import { type GitLocationResult, isLinkedWorktree } from "./gitWorktree";
import type { RelocationSummary } from "./relocationSummary";

/**
 * Share of the donor's shards at which the target counts as indexed already.
 * clangd may write its first shards before the probe runs, so a mere `*.idx` file does not mean indexed; relocate keeps existing shards anyway.
 */
const INDEXED_SHARE_OF_DONOR = 0.5;

export type AutoRelocationDecision = "relocate" | "noIndexedDonor" | "alreadyIndexed";

/** How a workspace folder relates to git; only a `linkedWorktree` is relocated into automatically. */
export type FolderKind = "notInGit" | "insideWorktree" | "mainWorktree" | "linkedWorktree";

/** A git location git could tell; each caller reports a `failed` one in its own way first. */
export type KnownGitLocation = Exclude<GitLocationResult, { readonly kind: "failed" }>;

/** @param folderRoot the folder with symlinks resolved, as git prints its top level. */
export function classifyFolder(folderRoot: string, result: KnownGitLocation): FolderKind {
  if (result.kind === "notInGit") {
    return "notInGit";
  }
  const { location } = result;
  if (location.toplevel !== folderRoot) {
    return "insideWorktree";
  }
  return isLinkedWorktree(location) ? "linkedWorktree" : "mainWorktree";
}

/** Where a relocate command started on a workspace folder relocates into; `note` tells the user when that is not the folder itself. */
export type CommandTarget =
  | { readonly kind: "relocate"; readonly root: string; readonly note: string | undefined }
  | { readonly kind: "refused"; readonly message: string };

/** @param folderRoot the folder with symlinks resolved, as git prints its top level. */
export function decideCommandTarget(folderRoot: string, result: GitLocationResult): CommandTarget {
  if (result.kind === "notInGit") {
    return { kind: "refused", message: `${folderRoot} is not in a git worktree, so it has no index to relocate into` };
  }
  if (result.kind === "failed") {
    return { kind: "refused", message: `cannot tell whether ${folderRoot} is in a git worktree: ${result.reason}` };
  }
  const { location } = result;
  if (classifyFolder(folderRoot, result) === "insideWorktree") {
    const note = `${folderRoot} is inside the worktree ${location.toplevel}, so the index is relocated into ${location.toplevel}`;
    return { kind: "relocate", root: location.toplevel, note };
  }
  return { kind: "relocate", root: folderRoot, note: undefined };
}

/** Whether an automatic run should relocate into a linked worktree, given its shard count and that of the largest donor index. */
export function decideAutoRelocation(targetShardCount: number, donorShardCount: number): AutoRelocationDecision {
  if (donorShardCount === 0) {
    return "noIndexedDonor";
  }
  return targetShardCount >= donorShardCount * INDEXED_SHARE_OF_DONOR ? "alreadyIndexed" : "relocate";
}

/**
 * A clangd that is already running loads relocated shards only after a restart.
 * A refresh that ran, even one that failed or was cancelled, may have changed the compile commands and the files they refer to.
 */
export function isClangdRestartNeeded(summary: RelocationSummary, refresh: CompileCommandsRefreshResult, isClangdActive: boolean): boolean {
  const hasRelocatedShards = !summary.isDryRun && summary.shards.relocated > 0;
  const hasRefreshRun = refresh.kind !== "skipped";
  return isClangdActive && (hasRelocatedShards || hasRefreshRun);
}
