import * as fs from "node:fs";

import * as vscode from "vscode";

import { isInsideExtension, resolveBinaryPath } from "./binaryPath";
import { buildInstallHookArguments, buildRelocateArguments } from "./cliArguments";
import { findCliFailure, interpretRelocationRun, type RelocationResult } from "./cliResult";
import {
  addRefreshedRoot,
  BAZEL_OUT_NAME,
  BAZEL_ROOT_FILE_NAMES,
  type CatchUpRefreshDecision,
  type CatchUpSkipReason,
  type CompileCommandsRefreshResult,
  decideCatchUpRefresh,
  decideCompileCommandsRefresh,
  interpretRefreshRun,
  type RefreshDecision,
  type RefreshSkipReason,
} from "./compileCommandsRefresh";
import { describeCheckout, selectDonorWorktrees, type WorktreeEntry } from "./gitWorktree";
import { type ProcessResult, runProcess } from "./processRunner";
import { type AutoRelocationDecision, classifyFolder, decideAutoRelocation, decideCommandTarget } from "./relocationPolicy";
import { type RelocationSequenceResult, runCatchUpRefreshSequence, runRelocationSequence } from "./relocationSequence";
import { describeRelocation, hasRelocationProblems, type RelocationSummary } from "./relocationSummary";
import { runShellCommand, type ShellCommandResult } from "./shellCommandRunner";
import {
  countIndexShards,
  countLargestDonorIndex,
  hasRootEntry,
  listWorktrees,
  readGitLocation,
  readRootFiles,
  resolveRealPath,
} from "./worktreeProbe";

const CONFIGURATION_SECTION = "jwClangdIndex";
const CLANGD_EXTENSION_ID = "llvm-vs-code-extensions.vscode-clangd";
const CLANGD_RESTART_COMMAND = "clangd.restart";
const MESSAGE_PREFIX = "jw-clangd-index";
const SHOW_LOG_ACTION = "Show Log";
const STATUS_MESSAGE_TIMEOUT_MS = 15_000;
const RELOCATE_TIMEOUT_MS = 10 * 60_000;
const INSTALL_HOOK_TIMEOUT_MS = 30_000;
const RELOCATE_TARGET_PLACEHOLDER = "Worktree to relocate the index into";
const HOOK_REPOSITORY_PLACEHOLDER = "Repository to install the post-checkout hook in";
/** `relocate --json` lists every predicted TU, which can be many thousand paths. */
const CLI_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
/** Global state key of the worktree roots whose refresh completed without creating `bazel-out`. */
const REFRESHED_ROOTS_KEY = "refreshedWorktreeRoots";

const SKIP_DESCRIPTIONS: Readonly<Record<Exclude<AutoRelocationDecision, "relocate">, string>> = {
  noIndexedDonor: "no other worktree has a clangd index",
  alreadyIndexed: "already indexed",
};

const REFRESH_SKIP_DESCRIPTIONS: Readonly<Record<RefreshSkipReason, string>> = {
  disabled: `${CONFIGURATION_SECTION}.refreshCompileCommands is empty`,
  untrusted: "the workspace is not trusted",
  notBazelWorkspace: "no MODULE.bazel, WORKSPACE or WORKSPACE.bazel in the root",
  noRefreshTarget: 'neither BUILD nor BUILD.bazel in the root defines a target with name = "refresh_compile_commands"',
};

const CATCH_UP_SKIP_DESCRIPTIONS: Readonly<Record<CatchUpSkipReason, string>> = {
  ...REFRESH_SKIP_DESCRIPTIONS,
  relocating: "a relocation into it is running, which refreshes them",
  bazelOutPresent: `${BAZEL_OUT_NAME} exists in the root, so Bazel has run there`,
  refreshedBefore: "the extension refreshed them once already when it opened",
};

/** Automatic runs report success in the status bar; commands the user started report in a notification. */
type RunOrigin = "automatic" | "command";

interface Settings {
  readonly binaryPath: string;
  readonly isAutoRelocate: boolean;
  readonly isRelocateCdb: boolean;
  /** `undefined` detects a Bazel refresh target. */
  readonly refreshCommand: string | undefined;
}

interface CliRun {
  readonly binaryPath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

/** Runs `jw-clangd-index` for workspace folders and tells clangd about the relocated shards. */
export class RelocationController {
  /** Worktree roots with a relocation or a catch-up refresh in progress. */
  private readonly runningRoots = new Set<string>();
  /** One per refresh command in progress, so that {@link dispose} can stop them. */
  private readonly refreshAborts = new Set<AbortController>();

  constructor(
    private readonly log: vscode.LogOutputChannel,
    private readonly extensionRoot: string,
    private readonly globalState: vscode.Memento,
  ) {}

  /** Relocates into `folder` when it is a linked worktree with little of an index and the setting allows it, else refreshes it when Bazel never ran there. */
  async autoRelocate(folder: vscode.WorkspaceFolder): Promise<void> {
    const settings = this.readSettings(folder);
    const isLocalFolder = folder.uri.scheme === "file";
    if (!settings.isAutoRelocate || !isLocalFolder) {
      return;
    }
    const root = await resolveRealPath(folder.uri.fsPath);
    const gitLocation = await readGitLocation(root);
    if (gitLocation.kind === "failed") {
      this.log.warn(`${root}: cannot tell whether it is a linked worktree, not relocating: ${gitLocation.reason}`);
      return;
    }
    const folderKind = classifyFolder(root, gitLocation);
    if (folderKind !== "linkedWorktree") {
      this.log.debug(`${root}: ${folderKind}, nothing to relocate`);
      return;
    }
    if (await this.isRelocationWanted(root)) {
      await this.relocate(folder, root, undefined, "automatic");
      return;
    }
    await this.catchUpRefresh(folder, root);
  }

  private async isRelocationWanted(root: string): Promise<boolean> {
    const targetShardCount = await countIndexShards(root);
    const donorShardCount = await countLargestDonorIndex(root);
    const decision = decideAutoRelocation(targetShardCount, donorShardCount);
    if (decision !== "relocate") {
      const description = SKIP_DESCRIPTIONS[decision];
      this.log.info(`${root}: ${description} (${targetShardCount} shards, largest other index ${donorShardCount}); not relocating`);
    }
    return decision === "relocate";
  }

  async relocateCommand(): Promise<void> {
    const folder = await pickLocalFolder(RELOCATE_TARGET_PLACEHOLDER);
    if (folder === undefined) {
      return;
    }
    const root = await this.resolveCommandTarget(folder);
    if (root !== undefined) {
      await this.relocate(folder, root, undefined, "command");
    }
  }

  async relocateFromCommand(): Promise<void> {
    const folder = await pickLocalFolder(RELOCATE_TARGET_PLACEHOLDER);
    if (folder === undefined) {
      return;
    }
    const root = await this.resolveCommandTarget(folder);
    if (root === undefined) {
      return;
    }
    const donor = await pickDonor(root);
    if (donor === undefined) {
      return;
    }
    await this.relocate(folder, root, donor.path, "command");
  }

  /** The worktree root to relocate `folder` into, after telling the user when it is not `folder`; `undefined` when there is none. */
  private async resolveCommandTarget(folder: vscode.WorkspaceFolder): Promise<string | undefined> {
    const folderRoot = await resolveRealPath(folder.uri.fsPath);
    const target = decideCommandTarget(folderRoot, await readGitLocation(folderRoot));
    if (target.kind === "refused") {
      const message = `${MESSAGE_PREFIX}: ${target.message}`;
      this.log.warn(message);
      void vscode.window.showWarningMessage(message);
      return undefined;
    }
    if (target.note !== undefined) {
      const message = `${MESSAGE_PREFIX}: ${target.note}`;
      this.log.info(message);
      void vscode.window.showInformationMessage(message);
    }
    return target.root;
  }

  async installHookCommand(): Promise<void> {
    const folder = await pickLocalFolder(HOOK_REPOSITORY_PLACEHOLDER);
    if (folder === undefined) {
      return;
    }
    const settings = this.readSettings(folder);
    const args = buildInstallHookArguments({ repoRoot: folder.uri.fsPath, isRelocateCdb: settings.isRelocateCdb });
    const binaryPath = this.resolveBinary(settings);
    const result = await this.runCli({ binaryPath, args, cwd: folder.uri.fsPath, timeoutMs: INSTALL_HOOK_TIMEOUT_MS });
    const failure = findCliFailure(result);
    if (failure !== undefined) {
      this.showFailure(`install-hook failed: ${failure}`, "command");
      return;
    }
    const message = `${MESSAGE_PREFIX}: ${result.stdout.trim()}`;
    if (!isInsideExtension(binaryPath, this.extensionRoot)) {
      void vscode.window.showInformationMessage(message);
      return;
    }
    const warning = `${message}. The hook runs the bundled ${binaryPath}, which VS Code deletes when it updates the extension; set ${CONFIGURATION_SECTION}.path to a lasting binary and install the hook again.`;
    this.log.warn(warning);
    void vscode.window.showWarningMessage(warning);
  }

  private async relocate(folder: vscode.WorkspaceFolder, root: string, donorRoot: string | undefined, origin: RunOrigin): Promise<void> {
    if (this.runningRoots.has(root)) {
      const message = `${MESSAGE_PREFIX}: a relocation or compile-commands refresh in ${root} is already running`;
      this.log.info(message);
      if (origin === "command") {
        void vscode.window.showInformationMessage(message);
      } else {
        vscode.window.setStatusBarMessage(message, STATUS_MESSAGE_TIMEOUT_MS);
      }
      return;
    }
    this.runningRoots.add(root);
    try {
      const result = await runRelocationSequence({
        relocate: () => this.runRelocation(folder, root, donorRoot, origin === "automatic"),
        reportRelocation: (summary) => this.reportRelocationSummary(summary, origin),
        refreshCompileCommands: () => this.refreshCompileCommands(folder, root),
        hasBazelOut: () => hasRootEntry(root, BAZEL_OUT_NAME),
        recordRefresh: () => this.recordRefreshedRoot(root),
        isClangdActive: isClangdActive,
        restartClangd: () => this.restartClangd(),
      });
      this.reportRelocation(result, origin);
    } finally {
      this.runningRoots.delete(root);
    }
  }

  /** @param isKeepExisting true for automatic runs, so the shards clangd already wrote survive; a command the user started replaces them. */
  private async runRelocation(
    folder: vscode.WorkspaceFolder,
    root: string,
    donorRoot: string | undefined,
    isKeepExisting: boolean,
  ): Promise<RelocationResult> {
    const settings = this.readSettings(folder);
    const args = buildRelocateArguments({ targetRoot: root, donorRoot, isRelocateCdb: settings.isRelocateCdb, isKeepExisting });
    const progressOptions = { location: vscode.ProgressLocation.Window, title: `${MESSAGE_PREFIX}: relocating index` };
    const processResult = await vscode.window.withProgress(progressOptions, () =>
      this.runCli({ binaryPath: this.resolveBinary(settings), args, cwd: root, timeoutMs: RELOCATE_TIMEOUT_MS }),
    );
    return interpretRelocationRun(processResult);
  }

  /** Regenerates the compilation database of a relocated worktree. */
  private async refreshCompileCommands(folder: vscode.WorkspaceFolder, root: string): Promise<CompileCommandsRefreshResult> {
    const decision = this.decideRefresh(folder, await readRootFiles(root, BAZEL_ROOT_FILE_NAMES));
    if (decision.kind === "skip") {
      this.log.info(`${root}: not refreshing compile commands: ${REFRESH_SKIP_DESCRIPTIONS[decision.reason]}`);
      return { kind: "skipped" };
    }
    return this.runRefresh(decision.commandLine, root);
  }

  private decideRefresh(folder: vscode.WorkspaceFolder, rootFileTexts: ReadonlyMap<string, string>): RefreshDecision {
    return decideCompileCommandsRefresh({
      commandSetting: this.readSettings(folder).refreshCommand,
      isWorkspaceTrusted: vscode.workspace.isTrusted,
      rootFileTexts,
    });
  }

  /** Runs `commandLine` in `root`, while a notification offers to cancel it. */
  private async runRefresh(commandLine: string, root: string): Promise<CompileCommandsRefreshResult> {
    this.log.info(`running \`${commandLine}\` in ${root}`);
    const progressOptions = {
      location: vscode.ProgressLocation.Notification,
      title: `${MESSAGE_PREFIX}: refreshing compile commands`,
      cancellable: true,
    };
    const shellResult = await vscode.window.withProgress(progressOptions, (progress, token) => {
      progress.report({ message: commandLine });
      return this.runRefreshCommand(commandLine, root, token);
    });
    const refresh = interpretRefreshRun(commandLine, shellResult);
    this.log.info(`\`${commandLine}\` finished: ${refresh.kind}`);
    return refresh;
  }

  /** Refreshes the compile commands of a linked worktree that a relocation outside the extension, such as by the git hook, left without them. */
  private async catchUpRefresh(folder: vscode.WorkspaceFolder, root: string): Promise<void> {
    const decision = await this.decideCatchUpRefresh(folder, root);
    if (decision.kind === "skip") {
      this.log.info(`${root}: not refreshing compile commands: ${CATCH_UP_SKIP_DESCRIPTIONS[decision.reason]}`);
      return;
    }
    const { commandLine } = decision;
    this.runningRoots.add(root);
    try {
      const refresh = await runCatchUpRefreshSequence({
        refreshCompileCommands: () => this.runRefresh(commandLine, root),
        hasBazelOut: () => hasRootEntry(root, BAZEL_OUT_NAME),
        recordRefresh: () => this.recordRefreshedRoot(root),
        isClangdActive: isClangdActive,
        restartClangd: () => this.restartClangd(),
      });
      this.reportRefresh(refresh, "automatic");
    } finally {
      this.runningRoots.delete(root);
    }
  }

  private async decideCatchUpRefresh(folder: vscode.WorkspaceFolder, root: string): Promise<CatchUpRefreshDecision> {
    const rootFileTexts = await readRootFiles(root, BAZEL_ROOT_FILE_NAMES);
    const hasBazelOut = await hasRootEntry(root, BAZEL_OUT_NAME);
    // Read after the awaits, so that a relocation command started meanwhile counts.
    return decideCatchUpRefresh({
      isRelocating: this.runningRoots.has(root),
      rootFileTexts,
      hasBazelOut,
      wasRefreshedBefore: this.readRefreshedRoots().includes(root),
      refresh: this.decideRefresh(folder, rootFileTexts),
    });
  }

  /** Global rather than workspace state, because a worktree is the same whichever workspace opens it, alone or in a multi-root workspace. */
  private readRefreshedRoots(): readonly string[] {
    return this.globalState.get<readonly string[]>(REFRESHED_ROOTS_KEY, []);
  }

  private async recordRefreshedRoot(root: string): Promise<void> {
    await this.globalState.update(REFRESHED_ROOTS_KEY, addRefreshedRoot(this.readRefreshedRoots(), root));
  }

  private async runRefreshCommand(commandLine: string, root: string, token: vscode.CancellationToken): Promise<ShellCommandResult> {
    const abortController = new AbortController();
    this.refreshAborts.add(abortController);
    const cancellation = token.onCancellationRequested(() => abortController.abort());
    try {
      return await runShellCommand({ commandLine, cwd: root, onOutputLine: (line) => this.log.info(line), signal: abortController.signal });
    } finally {
      cancellation.dispose();
      this.refreshAborts.delete(abortController);
    }
  }

  /** Stops refresh commands still running, which would otherwise outlive the extension host in their own process group. */
  dispose(): void {
    for (const abortController of this.refreshAborts) {
      abortController.abort();
    }
  }

  /** A successful relocation was reported before its refresh started. */
  private reportRelocation(result: RelocationSequenceResult, origin: RunOrigin): void {
    if (result.kind === "failed") {
      this.showFailure(`relocation failed: ${result.reason}`, origin);
      return;
    }
    this.reportRefresh(result.refresh, origin);
  }

  private reportRelocationSummary(summary: RelocationSummary, origin: RunOrigin): void {
    const message = `${MESSAGE_PREFIX}: ${describeRelocation(summary)}`;
    if (hasRelocationProblems(summary)) {
      this.log.warn(message);
      this.showWithLogAction(vscode.window.showWarningMessage, message);
      return;
    }
    this.log.info(message);
    if (origin === "automatic") {
      vscode.window.setStatusBarMessage(`$(database) ${message}`, STATUS_MESSAGE_TIMEOUT_MS);
      return;
    }
    void vscode.window.showInformationMessage(message);
  }

  private reportRefresh(refresh: CompileCommandsRefreshResult, origin: RunOrigin): void {
    if (refresh.kind === "failed") {
      this.showFailure(
        `\`${refresh.commandLine}\` failed: ${refresh.reason}; its output is in the ${MESSAGE_PREFIX} output channel`,
        origin,
      );
      return;
    }
    if (refresh.kind === "cancelled") {
      const message = `${MESSAGE_PREFIX}: \`${refresh.commandLine}\` was cancelled, so the compile commands may be incomplete; its output is in the ${MESSAGE_PREFIX} output channel`;
      this.log.warn(message);
      this.showWithLogAction(vscode.window.showWarningMessage, message);
    }
  }

  /** A failed restart is only logged: the shards are in place and clangd loads them when it next starts. */
  private async restartClangd(): Promise<void> {
    this.log.info("restarting clangd");
    try {
      await vscode.commands.executeCommand(CLANGD_RESTART_COMMAND);
    } catch (error) {
      this.log.error(`${CLANGD_RESTART_COMMAND} failed: ${String(error)}`);
    }
  }

  private resolveBinary(settings: Settings): string {
    return resolveBinaryPath({
      configuredPath: settings.binaryPath,
      extensionRoot: this.extensionRoot,
      platform: process.platform,
      arch: process.arch,
      isFile: isFile,
    });
  }

  private async runCli(run: CliRun): Promise<ProcessResult> {
    this.log.info(`running ${run.binaryPath} ${run.args.join(" ")}`);
    const result = await runProcess({
      file: run.binaryPath,
      args: run.args,
      cwd: run.cwd,
      timeoutMs: run.timeoutMs,
      maxBufferBytes: CLI_MAX_BUFFER_BYTES,
    });
    this.logProcessResult(result);
    return result;
  }

  private logProcessResult(result: ProcessResult): void {
    const outcome = result.kind === "exited" ? `exit code ${result.exitCode}` : result.reason;
    this.log.info(`finished: ${outcome}`);
    if (result.stdout !== "") {
      this.log.info(`stdout:\n${result.stdout.trimEnd()}`);
    }
    if (result.stderr !== "") {
      this.log.info(`stderr:\n${result.stderr.trimEnd()}`);
    }
  }

  /**
   * Failures of automatic runs are warnings, since the user did not ask for the relocation.
   * Does not wait for the notification, so a pending one blocks neither other folders nor another run.
   */
  private showFailure(message: string, origin: RunOrigin): void {
    const text = `${MESSAGE_PREFIX}: ${message}`;
    this.log.error(text);
    const show = origin === "automatic" ? vscode.window.showWarningMessage : vscode.window.showErrorMessage;
    this.showWithLogAction(show, text);
  }

  /** Does not wait for the notification. */
  private showWithLogAction(show: typeof vscode.window.showWarningMessage, text: string): void {
    void show(text, SHOW_LOG_ACTION).then((action) => {
      if (action === SHOW_LOG_ACTION) {
        this.log.show();
      }
    });
  }

  private readSettings(folder: vscode.WorkspaceFolder): Settings {
    const configuration = vscode.workspace.getConfiguration(CONFIGURATION_SECTION, folder.uri);
    return {
      binaryPath: configuration.get<string>("path", ""),
      isAutoRelocate: configuration.get<boolean>("autoRelocate", true),
      isRelocateCdb: configuration.get<boolean>("relocateCdb", true),
      refreshCommand: configuration.get<string | null>("refreshCompileCommands", null) ?? undefined,
    };
  }
}

function isClangdActive(): boolean {
  return vscode.extensions.getExtension(CLANGD_EXTENSION_ID)?.isActive ?? false;
}

function isFile(filePath: string): boolean {
  return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** The only local workspace folder, or the one the user picks; `undefined` when there is none or the pick is cancelled. */
async function pickLocalFolder(placeHolder: string): Promise<vscode.WorkspaceFolder | undefined> {
  const localFolders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file");
  if (localFolders.length === 0) {
    void vscode.window.showWarningMessage(`${MESSAGE_PREFIX}: open a folder of a git worktree first`);
    return undefined;
  }
  if (localFolders.length === 1) {
    return localFolders[0];
  }
  const items = localFolders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder });
  return picked?.folder;
}

interface DonorPickItem extends vscode.QuickPickItem {
  readonly worktree: WorktreeEntry;
}

async function pickDonor(targetRoot: string): Promise<WorktreeEntry | undefined> {
  const donors = selectDonorWorktrees(await listWorktrees(targetRoot), targetRoot);
  if (donors.length === 0) {
    void vscode.window.showWarningMessage(`${MESSAGE_PREFIX}: ${targetRoot} has no other worktrees`);
    return undefined;
  }
  const items: DonorPickItem[] = donors.map((worktree) => ({ label: describeCheckout(worktree), description: worktree.path, worktree }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder: "Worktree to copy the clangd index from" });
  return picked?.worktree;
}
