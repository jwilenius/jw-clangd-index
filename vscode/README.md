# jw-clangd-index for VS Code

Relocates a clangd background index into a git worktree that opens without one, so clangd reindexes only the files that differ instead of the whole project.
It runs the `jw-clangd-index` CLI of the parent directory; see the README of the repository root for how relocation works.
Like the CLI, which uses `std::os::unix`, it works on Linux and macOS only; each `.vsix` bundles the binary of one target: `linux-x64`, `linux-arm64`, `alpine-x64`, `alpine-arm64`, `darwin-x64` or `darwin-arm64`.
The macOS packages are built but have not been tested on a real Mac.
The Alpine packages bundle the static Linux binary, which has been tested only by running `--help` in an `alpine:3` container, and the extension has not been tested on Alpine.

## Getting started

Requirements:

- The clangd extension (`llvm-vs-code-extensions.vscode-clangd`) with background indexing, which is on by default.
- A worktree that clangd has already indexed (`.cache/clangd/index`), usually the main checkout.
- Linux or macOS; the `.vsix` bundles the CLI, so nothing else needs installing.

Typical flow:

1. clangd indexes the main checkout once, as usual.
2. Run `git worktree add ../feature`, then open `../feature` in VS Code.
3. The extension sees a linked worktree with less than half as many shards as the largest index among its other worktrees.
   It runs `jw-clangd-index relocate --keep-existing`, which picks as donor the indexed worktree that leaves clangd the fewest TUs to reindex, and copies its shards and `compile_commands.json` with paths rewritten.
   In a Bazel workspace with Hedron's `refresh_compile_commands` target, it runs `bazel run //:refresh_compile_commands` in the folder next, as [Refreshing compile commands](#refreshing-compile-commands) describes.
   It then restarts clangd and shows a status-bar message such as `relocated 4765 shards from main (0 kept, 0 failed); 3 TUs to reindex`.
4. clangd reindexes only the files that differ.

It relocates nothing into:

- the main worktree, a folder that is not a worktree root, or a folder outside git;
- a repository with no indexed worktree yet, for which it logs why;
- a folder that is already indexed.

In the last two cases, a linked worktree of a Bazel workspace where Bazel never ran still gets a [refresh](#worktrees-that-open-without-a-relocation).

To relocate by hand, see [Commands](#commands):

- `Relocate index` relocates into a folder now, from the automatically chosen donor.
- `Relocate index from…` lets you pick the donor.
- `Install git hook` makes `git worktree add` relocate outside VS Code too.

Troubleshooting:

- A failed run shows a warning with a Show Log button; the `jw-clangd-index` output channel logs every command and its output.
- If clangd writes more than half the shards before the extension checks, the folder counts as indexed and nothing is relocated; run `Relocate index` by hand.

[Behaviour](#behaviour) describes each step in detail.

## Behaviour

- The extension activates in workspaces that contain `.git` (a directory in the main worktree, a file in a linked one).
- On activation, and for every workspace folder added later, it checks each local folder, one at a time, in a single queue.
- It acts only on the root of a linked git worktree: `git rev-parse --absolute-git-dir` differs from `--path-format=absolute --git-common-dir`.
  The main worktree, folders inside a worktree and folders outside git are left alone after that single `git rev-parse` call.
- It counts the `*.idx` shards in `<folder>/.cache/clangd/index` and in each other worktree's index.
  When no other worktree has shards, it relocates nothing and only logs that.
  When the folder already holds at least half as many shards as the largest other index, it logs that the folder is indexed and does not relocate.
  In both cases it may run a refresh instead, as [Worktrees that open without a relocation](#worktrees-that-open-without-a-relocation) describes.
  Otherwise it runs `jw-clangd-index relocate --json --keep-existing --to <folder>`, plus `--no-relocate-cdb` when `jwClangdIndex.relocateCdb` is off.
- The threshold is half, not "any shard", because clangd may start indexing the new worktree before the check runs: its first shards must not cancel the relocation that saves reindexing everything.
  The race remains for a clangd that writes more than half the shards first; then run `Relocate index` by hand.
  The CLI picks the donor: the indexed worktree that leaves clangd the fewest TUs to reindex in the folder.
- It passes `--keep-existing`, so shards and a compilation database that are already in the folder, such as shards clangd has written, are kept.
- After a successful relocation, it runs the refresh command that `jwClangdIndex.refreshCompileCommands` selects in the folder and waits for it to exit.
  A failed relocation runs no refresh.
- When more than 0 shards were relocated or a refresh ran, and the clangd extension (`llvm-vs-code-extensions.vscode-clangd`) is active, it runs `clangd.restart` once, after the refresh, because a running clangd loads shards only at startup.
  It restarts clangd after a failed or cancelled refresh too, because the refresh may have changed some files before it stopped.
  In a multi-root workspace this restarts clangd once per folder that received shards or a refresh.
  A clangd that is not running yet loads them when it starts.
- A status-bar message shows the counts as soon as the relocation ends, before any refresh, such as `relocated 9876 shards from main (0 kept, 0 failed); 3 TUs to reindex`.
- A failure of an automatic run shows a warning with a button that opens the log.
- The `jw-clangd-index` output channel logs every command line, exit code, stdout and stderr.
- `relocate` times out after 10 minutes, `install-hook` after 30 seconds, and each git call after 15 seconds.
  The refresh command has no timeout, and its progress notification has a Cancel button.
- The extension is disabled in untrusted workspaces and in virtual workspaces.

## Refreshing compile commands

In a Bazel workspace, clangd cannot use the relocated `compile_commands.json` until a refresh runs in the new worktree.
The compile commands that Hedron's [bazel-compile-commands-extractor](https://github.com/hedronvision/bazel-compile-commands-extractor) writes refer to `bazel-out/...` and `external/...` paths, which resolve through symlinks in the workspace root.
A new worktree does not have those symlinks, so navigation fails until `bazel run //:refresh_compile_commands` runs there.
Bazel does not provide `refresh_compile_commands`.
It is a rule of Hedron's extractor, and `//:refresh_compile_commands` is the target name that the extractor's README suggests you define in the root `BUILD` file.

The setting `jwClangdIndex.refreshCompileCommands` selects the refresh command:

- Unset, the default, detects the Bazel target.
  If the worktree root has `MODULE.bazel`, `WORKSPACE` or `WORKSPACE.bazel`, and the root `BUILD` or `BUILD.bazel` contains `name = "refresh_compile_commands"`, the extension runs `bazel run //:refresh_compile_commands`.
  Otherwise it runs nothing and logs why in the output channel.
  The check is a text search that allows single quotes and any spacing around `=`, so a commented-out target also counts.
  A `load` of the rule alone does not count, because the target may have another name.
- A non-empty string is a command line that `/bin/sh` runs in the worktree root, such as `bazel run //tools:refresh_compile_commands`.
- An empty string disables the refresh.

The refresh can take minutes, for example while Bazel starts its server or fetches external repositories.
While it runs, a notification shows the command line and a Cancel button.
The `jw-clangd-index` output channel receives each line of the command's stdout and stderr.
Cancel sends SIGINT to the command's process group, as Ctrl+C in a terminal does.
SIGKILL then stops whatever is left in the group, once the shell exits or 5 seconds after the SIGINT, whichever comes first.
A refresh that fails or is cancelled shows a warning, or an error for a relocate command, with the exit code and a button that opens the output channel.
Other workspace folders wait in the queue until the refresh ends.

Generated headers that the compile commands include may still be missing after the refresh.
Hedron's README says that generated files work, "though you may have to run a build for the generated file to exist".
Run `bazel build` on the targets you work on if clangd reports missing generated headers.

Only your user settings, or the remote settings of a remote host, can set `jwClangdIndex.refreshCompileCommands`, because its scope is `machine`.
VS Code ignores the setting in workspace and folder settings, so a repository's `.vscode/settings.json` cannot make the extension run a command.
The extension runs the refresh only in a trusted workspace, and it is disabled in untrusted workspaces anyway.
The automatic command line is fixed, but the repository defines the target it runs, so a refresh in a trusted workspace runs that repository's code.
To disable the refresh, add `"jwClangdIndex.refreshCompileCommands": ""` to your user settings.

### Worktrees that open without a relocation

The extension also refreshes a linked worktree that opens without an automatic relocation, such as one that the [git hook](#commands) already relocated into.
Such a worktree counts as indexed, so no relocation runs for it.
Without this refresh, Bazel navigation fails there until you run the refresh by hand.
When the folder opens, the extension runs the refresh once and then restarts clangd, if all of these hold:

- `jwClangdIndex.autoRelocate` is on, and the folder is the root of a linked worktree, as for an automatic relocation.
- The automatic relocation does not run, because the folder is already indexed or no other worktree has an index.
  If the automatic relocation runs, it refreshes the worktree itself.
- No relocate command into the folder is running, because that command refreshes the worktree too.
- The root has `MODULE.bazel`, `WORKSPACE` or `WORKSPACE.bazel`, even when `jwClangdIndex.refreshCompileCommands` sets a command line.
- The root has no `bazel-out` entry.
  Bazel creates `bazel-out` as a symlink into its output base on the first build or run in a workspace, so a missing `bazel-out` means Bazel never ran in the worktree.
  A dangling `bazel-out` symlink counts as present, because it means Bazel ran there and its output base was removed since.
- `jwClangdIndex.refreshCompileCommands` selects a command, as described above, and the workspace is trusted.
- The extension has not recorded an earlier refresh of the worktree.

This refresh uses the same progress notification, Cancel button, output channel, failure and cancel warnings, and single clangd restart as the refresh after a relocation.
The extension logs why it skips the refresh in the `jw-clangd-index` output channel.

The record of earlier refreshes exists because Bazel never creates `bazel-out` when a `.bazelrc` sets `--symlink_prefix` or `--experimental_convenience_symlinks=ignore`, and the extension would then refresh on every open.
When a refresh, after a relocation or when the folder opens, ends without a cancel, successfully or not, and `bazel-out` is still missing, the extension records the worktree's absolute path in its global state.
The extension skips a recorded worktree on later opens, in any workspace.
It records no cancelled refresh, so the next open runs the refresh again.
It records no refresh that created `bazel-out`, because `bazel-out` already stops a rerun, and a new worktree created later at the same path then gets its own refresh.
The record keeps the 100 most recently recorded paths.
To refresh a worktree again, run `Relocate index` in it, which refreshes after relocating, or run the refresh command in a terminal.
With `--symlink_prefix`, a new worktree created at a recorded path gets no automatic refresh, so refresh it in one of these two ways.

## Remote development

Remote use has not been tested yet; this section follows the VS Code documentation and source.

- The manifest declares `"extensionKind": ["workspace"]`, so over Remote-SSH, WSL and Dev Containers the extension installs and runs on the remote host, beside the files, git and clangd.
  The local OS does not matter.
- Each `.vsix` bundles the binary of one target, so it must match the remote host's platform and architecture.
  Installing from the Marketplace, once the extension is [published](#publishing-not-yet-done), picks the build that matches the remote host.
- To install by hand, install the `.vsix` built for the remote, for example with `Extensions: Install from VSIX...` in the remote window.
  The extension runs `jwClangdIndex.path` if it is set, else the bundled `bin/<platform>-<arch>/jw-clangd-index`, else `jw-clangd-index` on the remote's `PATH`.
  With a `.vsix` of another platform or architecture, the bundled binary is missing, so the extension works only if `jwClangdIndex.path` or the remote's `PATH` provides the binary.
- Supported remotes are Linux (x64, arm64), including WSL and Alpine, and macOS (x64, arm64).
  Windows remotes are not supported, since there is no Windows build.
  VS Code treats Alpine Linux as a platform of its own, so the Marketplace installs the `alpine-x64` or `alpine-arm64` package on an Alpine remote.
  Installed by hand, the `linux-x64` or `linux-arm64` `.vsix` of the same architecture also works on Alpine, because both packages bundle the same static musl binary in `bin/linux-<arch>/`, the directory the extension looks up on Alpine.
- Install the clangd extension on the remote as well.
  The extension restarts clangd only when clangd runs in the same extension host, because `vscode.extensions.getExtension` does not see extensions of the other host.

## Commands

| Command                                 | Action                                                                                                                 |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `jw-clangd-index: Relocate index`       | Relocates into the chosen workspace folder now, from the automatically chosen donor.                                   |
| `jw-clangd-index: Relocate index from…` | Picks the donor from the folder's other worktrees (`git worktree list --porcelain -z`, without bare or prunable ones). |
| `jw-clangd-index: Install git hook`     | Runs `install-hook --repo <folder>`, plus `--no-relocate-cdb` when `jwClangdIndex.relocateCdb` is off.                 |

The hook stores the absolute path of the binary that installed it.
VS Code deletes the bundled binary's versioned extension directory on update, so after installing with the bundled binary the command warns; set `jwClangdIndex.path` to a lasting binary and install again.

With several workspace folders, each command first asks for the folder.
The relocate commands relocate into the root of the worktree that holds the folder, and say so when that is not the folder itself; they refuse a folder outside git with a warning.
The commands report success in a notification.
The relocate commands run the same [refresh](#refreshing-compile-commands) as automatic runs.
The relocate commands do not pass `--keep-existing`, so they replace the folder's shards and compilation database, unless git tracks the database.

## Settings

| Setting                                | Default | Meaning                                                                                                                                                                                                                                               |
| -------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jwClangdIndex.path`                   | `""`    | Path of the binary; empty uses the bundled `bin/<platform>-<arch>/jw-clangd-index`, else `jw-clangd-index` on `PATH`.                                                                                                                                 |
| `jwClangdIndex.autoRelocate`           | `true`  | Relocate automatically when a linked worktree opens without an index. It also enables the [refresh of a worktree that opens without a relocation](#worktrees-that-open-without-a-relocation).                                                         |
| `jwClangdIndex.relocateCdb`            | `true`  | Relocate the compilation database; off passes `--no-relocate-cdb`. clangd ignores the index without one.                                                                                                                                              |
| `jwClangdIndex.refreshCompileCommands` | `null`  | Shell command line run in the worktree root after a relocation, or when a linked worktree opens without one. Unset detects a Bazel refresh target, and an empty string runs nothing. See [Refreshing compile commands](#refreshing-compile-commands). |

## Development

The build tools need Node.js 22 or later (`@vscode/vsce` 4 requires it); the unit tests also run on Node.js 18.

```sh
npm install
npm run build          # esbuild bundle: dist/extension.js
npm run typecheck      # tsc --noEmit, strict
npm test               # tsc into out/, then node --test out/test/*.test.js
npm run format:check   # prettier on src, test, scripts and this README
```

The modules under `src/` other than `extension.ts` and `relocationController.ts` do not import `vscode`, so the tests run without VS Code.

## Packaging

```sh
npm run package                           # the host's target
npm run package -- --target darwin-arm64  # any supported target
npm run package -- --out custom-name.vsix # another file name
```

`package` (`scripts/package.mjs`) maps the target to a Rust triple and a bin directory:

| Target         | Rust triple                  | Bin directory       |
| -------------- | ---------------------------- | ------------------- |
| `linux-x64`    | `x86_64-unknown-linux-musl`  | `bin/linux-x64/`    |
| `linux-arm64`  | `aarch64-unknown-linux-musl` | `bin/linux-arm64/`  |
| `alpine-x64`   | `x86_64-unknown-linux-musl`  | `bin/linux-x64/`    |
| `alpine-arm64` | `aarch64-unknown-linux-musl` | `bin/linux-arm64/`  |
| `darwin-x64`   | `x86_64-apple-darwin`        | `bin/darwin-x64/`   |
| `darwin-arm64` | `aarch64-apple-darwin`       | `bin/darwin-arm64/` |

Linux builds are static musl binaries, so one runs on every distribution, and the Alpine targets bundle the same binary.
The extension looks the binary up in `bin/<process.platform>-<process.arch>/`, and Node reports `linux` on Alpine, so the Alpine targets use the Linux directories.
Add the triple first with `rustup target add <triple>`; macOS triples build only on a Mac, which has the SDK.
It runs `cargo build --release --target <triple>` in the parent directory, deletes `bin/` so no other target's binary ships, copies `../target/<triple>/release/jw-clangd-index` into the target's bin directory and runs `vsce package --target <target> --no-dependencies` (esbuild bundles all code, so no `node_modules` are shipped), which type-checks and builds first and writes `jw-clangd-index-<target>-0.1.0.vsix`, or the file `--out` names.
`LICENSE` is a symlink to the repository root's `LICENSE`, so the `.vsix` carries it.
`THIRD-PARTY-NOTICES.txt` holds the licenses of the Rust crates in the bundled binary; `npm run notices` regenerates it with `cargo-about`, and CI fails when it is out of date.
Install it with `code --install-extension jw-clangd-index-<target>-0.1.0.vsix`.
CI (`.github/workflows/ci.yml`) packages all six targets, testing the three it can run natively (`linux-x64`, `linux-arm64`, `darwin-arm64`), and uploads each `.vsix` as artifact `jw-clangd-index-<target>-vsix`.
A development build is named `jw-clangd-index-<target>-dev-<commit>.vsix`, after its 7-character commit hash.
Each Linux job packages its binary for the matching Alpine target too, so nothing is built twice.

## Releases and publishing

The extension id is `jwilenius.jw-clangd-index`, for publisher `jwilenius` on the VS Code Marketplace.
A CI run started by hand on `main` releases when its Conventional Commits ask for it, and the GitHub Release carries the `.vsix` of all six targets.
Pushing tag `vscode-vX.Y.Z` publishes those six files to the Marketplace through Trusted Publishing, so the Marketplace offers each platform its own, and Windows gets none.
[DEVELOPMENT.md](https://github.com/jwilenius/jw-clangd-index/blob/main/DEVELOPMENT.md) describes the release gate, the scripts and the one-time setup.

## License

MIT, see `LICENSE`.
