<p align="center"><img src="vscode/media/icon.png" alt="jw-clangd-index icon" width="128"></p>

# jw-clangd-index

Copies a clangd background index from one git worktree (the donor) to another, so a new worktree starts with a full index instead of a cold reindex.
Run `jw-clangd-index relocate` in the new worktree; see [Quick start](#quick-start).

Time to a ready index in a new worktree, measured on one 4-core machine (clangd 23, 8 jobs, one commit pair per project):

| Project | Translation units (TUs) | Relocate, then clangd reindexes what differs | Fresh index |
| --- | --- | --- | --- |
| DuckDB | 2552 | about 30 s (30 TUs reindexed) | about 54 min |
| abseil | 424 | 6.9 s (10 TUs reindexed) | 193 s |

The saving depends on how many files differ between the donor and the new worktree.

clangd stores its background index in `.cache/clangd/index` as one file, a shard, per indexed source or header file.
Each shard holds absolute paths, and its name is a hash of its file's path.
A fresh worktree therefore gets no use from another checkout's index.
`jw-clangd-index` rewrites the paths and renames the shards, so clangd reindexes only the files that differ.

## Install

Each [GitHub Release](https://github.com/jwilenius/jw-clangd-index/releases) has a CLI archive `jw-clangd-index-X.Y.Z-<triple>.tar.gz` for `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`, `x86_64-apple-darwin` and `aarch64-apple-darwin`.
The archive holds the binary, `LICENSE` and `THIRD-PARTY-NOTICES.txt`.
Unpack it and put `jw-clangd-index` on your `PATH`.
The Linux binaries are static, so they run on any distribution.

To build from source instead, run this command:

```sh
cargo install --path .
```

Requires git 2.36 or later (`git worktree list -z`).

Supported platforms: Linux (x64, arm64) and macOS (x64, arm64).
Windows is not supported, because the tool uses `std::os::unix`.
Linux is tested end to end against real clangd.
CI builds both macOS targets but runs the tests only for darwin-arm64, and neither target has been tested on a real Mac.
The VS Code extension also has `alpine-x64` and `alpine-arm64` packages, which bundle the static musl Linux binaries; they have not been tested on Alpine beyond running `--help` in an `alpine:3` container.

## Quick start

1. Let clangd index one worktree as usual, such as the main checkout.
2. Create a worktree and relocate the index into it:

   ```sh
   git worktree add ../feature
   cd ../feature && jw-clangd-index relocate
   ```

3. Open `../feature` in your editor; clangd loads the relocated shards and reindexes only the files that differ.

To relocate automatically instead:

- The [VS Code extension](#vs-code-extension) does it when a linked worktree opens; [vscode/README.md](vscode/README.md) says how to build and install it.
- `install-hook` installs an optional `post-checkout` hook that does it on `git worktree add` (see [Hook workflow](#hook-workflow)).
  The hook helps for worktrees used outside VS Code or created by agents.

## Usage

### relocate

```sh
jw-clangd-index relocate [--from DONOR_ROOT] [--to TARGET_ROOT] [--map OLD=NEW]... \
    [--compression fast|default|none] [--dry-run] [--keep-existing] [--no-relocate-cdb] [--json]
```

- `--to` defaults to the worktree of the current directory.
- `--to` and `--from` must be worktree roots: a directory inside a worktree is an error, but one outside any worktree is accepted.
- `--from` defaults to the indexed worktree of the same repository that leaves clangd the fewest TUs to reindex in the target.
  A donor with a complete index and a few changed files therefore wins over a donor at the target's commit with a partial index.
  On a tie the main worktree wins, then the smaller path.
  When no candidate can be scored, the tool warns and chooses the candidate whose `HEAD` differs from the target's in the fewest files.
  [How it works](#how-it-works) describes the score and this fallback.
- Paths under the donor root become paths under the target root; `--map` adds further roots, such as an out-of-tree build directory.
- When the donor root as given (or as `git worktree list` prints it) goes through a symlink, paths under both forms are mapped.
- The tool warns when no shard path, or no compilation database string, was under a mapped root.
- Shards of files deleted in the target are not copied.
  These are the files of the donor's `HEAD` that are gone from both the target's git index and its working tree, and the files of the target's git index that are gone from its working tree.
  A file removed only from the git index (`git rm --cached`) still exists, even when ignored, so it keeps its shard.
- Shards that already exist in the target are replaced; `--keep-existing` keeps them.
- Unless `--no-relocate-cdb` is given, it also copies the donor's `compile_commands.json` (or `build/compile_commands.json`) with paths rewritten.
  An existing readable target database is replaced, or kept with `--keep-existing`.
  When the donor has no database, the tool warns only if the target has no readable one either, because clangd then ignores the index.
- When the target's database path is a symlink, such as a tracked one into the build directory, the database is written where it points (creating the directory), so the symlink stays.
- The database is not written through a symlink that leads to the donor's database, into a donor nested in the target (such as under `.claude/worktrees`), or outside the target.
  The summary reports it as skipped, with the reason.
- A database file that git tracks in the target is never replaced, so relocation leaves the worktree clean.
  The summary reports it as kept, with the reason.
  When git fails in a target inside a repository, the tool cannot tell whether git tracks the file, so it does not write the database and the summary reports the action as failed with git's error.
  If git cannot run at all, the database step also reports failed and writes nothing, even when the target is outside every git repository.
- With `--no-relocate-cdb`, it warns when the target has no compilation database, because clangd then ignores the index.
- `--dry-run` does everything in memory and writes nothing.
- The summary on stdout lists the donor, the target, the shard counts, the failures, the compilation database action and the TUs clangd is predicted to reindex.
- `--json` prints the summary as one JSON object instead, with these fields:
  - `is_dry_run`.
  - `donor_root`, and `donor_changed_files`: the number of files that differ between the donor's `HEAD` and the target's (`null` with `--from`).
  - `target_root`.
  - `shards`: `relocated`, `kept_existing`, `skipped_deleted`, `skipped_unsupported_version` and `failed`.
  - `cdb`, the compilation database action:
    - `action`: `target_has_one`, `target_has_none`, `donor_has_none`, `kept_existing`, `written`, `kept_tracked`, `skipped_link` or `failed`.
    - `path`, or `null`.
    - `reason`: `tracked_by_git` for `kept_tracked`; `points_at_donor_cdb`, `points_into_donor` or `leaves_target` for `skipped_link`; the error message for `failed`; else `null`.
    - `target_has_cdb`: whether the target has a readable `compile_commands.json` or `build/compile_commands.json` after the run, counting the one a dry run would write.
      Without one, clangd ignores the index.
  - `reindex`: `has_cdb_main_files`, the full lists `reindexed_tus` and `main_files_without_shard`, and the count `stale_files`; `null` when the prediction failed.
  - `reindex_failure`: the prediction's error message, else `null`.
  - `elapsed_seconds`.
- A failure on one shard is a warning reported in the summary.
  So is a failure to relocate the compilation database or to predict the reindex after the shards are written.
- A fatal error exits with 2.

### dump

```sh
jw-clangd-index dump SHARD.idx
```

Prints the decoded shard (symbols, refs, relations, include graph, compile command) as JSON.

### diff

```sh
jw-clangd-index diff DIR_A DIR_B [--map OLD=NEW]... [--ignore-command]
```

Relocates the shards of `DIR_A` in memory through the `--map` roots, then compares them with `DIR_B` shard by shard.
It lists the shards found only in A, those found only in B, and those that differ, with the parts that differ (version, symbols, refs, relations, sources, command).
Shards of an unsupported format version on either side are listed as skipped and left out of the comparison.
Exits with 0 when equal, 1 when different, 2 on error.
Use it to check a relocated index against one clangd built in the target itself.

### install-hook

```sh
jw-clangd-index install-hook [--repo PATH] [--no-relocate-cdb] [--keep-existing] [--force]
```

Writes a `post-checkout` hook into `core.hooksPath`, or else the `hooks` directory of the repository's common git directory, which all worktrees share.
Works in a bare repository too, unless `core.hooksPath` is relative.
A hook that this tool did not write is replaced only with `--force`.
Without it, the error shows the line to add to that hook instead.
Installing again replaces this tool's own hook.
`--no-relocate-cdb` and `--keep-existing` make the hook pass the same flags to `relocate`.

## Hook workflow

1. Index the main worktree once with clangd.
2. Run `jw-clangd-index install-hook` in the repository.
3. Every `git worktree add` now runs `jw-clangd-index relocate --to <new worktree>` before it returns.

The hook acts only when git reports a null previous `HEAD` in a linked worktree, which happens only for `git worktree add`.
Branch switches, clones and the first checkout in a main worktree do nothing.
It runs the absolute path of the installing binary in the foreground and never fails the checkout.

## VS Code extension

`vscode/` holds a thin extension that runs `relocate` when a linked git worktree opens with less than half as many index shards as the largest donor index, then restarts clangd so it loads the shards.
In a Bazel workspace whose root `BUILD` file defines Hedron's `refresh_compile_commands` target, it runs `bazel run //:refresh_compile_commands` in the worktree before that restart, because the compile commands refer to Bazel symlinks that a new worktree lacks.
It also offers commands to relocate on demand, from a chosen worktree, and to install the git hook.
See [vscode/README.md](vscode/README.md) for its settings and how to build the `.vsix` of each target, e.g. `npm run package -- --target darwin-arm64` in `vscode/`.

## Supported clangd versions

Each shard is written back in the format version it was read in; the tool never upgrades a shard.

| clangd | Index format version | `StringMap` probing the prediction assumes |
| --- | --- | --- |
| 16, 17 | 18 | not supported; shards are skipped |
| 18, 19 | 19 | quadratic, as clangd 18 and 19 |
| 20 to 22 | 20 | quadratic, as clangd 20 to 22 |
| 23 | 20 | linear, as clangd 23 |
| llvm main (2026-11) | 21 | linear |

Formats 19 and 20 share one layout; 20 only adds a `RefKind` bit (`Call`) and a symbol flag (`HasDocComment`).
Format 21 adds `Symbol::Tags`.
Which TU clangd reindexes for a changed header depends on the iteration order of the LLVM `StringMap` hash table that holds the compilation database's entries, so the reindex prediction must know its probing.
LLVM 23 switched `StringMap` from quadratic to linear probing (llvm-project `a296bdef76`).
Format 20 alone does not tell clangd 20 to 22 from 23.
For format 20 the prediction therefore takes the clangd major version from the `-resource-dir=<install>/lib/clang/<major>` flag that clangd adds to each compile command it stores in a TU's shard:

| Newest TU shard format | Newest clangd major in the `-resource-dir=` of those shards | Probing |
| --- | --- | --- |
| 19 | any | quadratic |
| 20 | 20 to 22 | quadratic |
| 20 | 23 | linear |
| 20 | none, or one that does not write format 20 | linear, with a warning that clangd 20 to 22 would probe quadratically |
| 21 | any | linear |

The major is the number before the first `.` in the directory's last component, so `/usr/lib/llvm-21/lib/clang/21` and `.../lib/clang/21.1.0` both give 21.
clangd adds the flag only when the command sets no resource directory itself.
A command with its own `-resource-dir=` therefore names that directory's clang instead, and a command with only the separate `-resource-dir <dir>` form names none.
Verified end to end with clangd 19.1.2, 22.1.6 and 23.1.0.

## How it works

Each shard is a RIFF file whose chunks refer to a single string table.
Rewriting the table's path strings (raw paths and `file:` URIs, matched only at path boundaries) therefore relocates every symbol, reference and include-graph entry at once.
The shard is then renamed after the xxh3 hash of its new path.
A self-check verifies that some file in each shard hashes to the shard's original name, which proves that this tool hashes paths the same way as the clangd that wrote the shard.
git supplies the candidate donors and the files deleted in the target, whose shards are skipped.
The reindex prediction follows clangd's loader and its `shardIsStale` check and uses no git.
The main files are the target compilation database's entries (`file` resolved against `directory`), or the shards flagged as translation units when the target has no database.
A file belongs to the first main file whose include walk reaches it, in the order clangd loads the main files.
With a database, that order is the iteration order of the `llvm::StringMap` that holds the database's entries, with the probing of the clangd that wrote the TU shards with the newest format version (see above).
Without a database, it is path order.
A reached file is stale when it is readable and either has no shard or the xxh3 digest of its contents differs from the digest in its shard.
An unreadable file, such as one deleted in the target, is never stale.
Only the main file a stale file belongs to is reindexed.
A file outside the target root, such as a system header, has its shard in clangd's user index, and the prediction reads it there.
On Linux the user index is `$XDG_CACHE_HOME/clangd/index`, or else `~/.cache/clangd/index`.
On macOS it is `clangd/index` in the per-user cache directory under `/var/folders` that `getconf DARWIN_USER_CACHE_DIR` prints, because LLVM ignores `XDG_CACHE_HOME` there.
clangd assigns each file to the nearest directory with a compilation database, so an in-tree `build/compile_commands.json` makes `build/` a project of its own.
The prediction then reads the shards of files under `build/` from `build/.cache/clangd/index`.
It also leaves the main files of `build/` out of the root database's main files, because clangd loads only the main files that a database's own directory governs.
A readable database entry without a shard is reported separately, as clangd indexes it from scratch.

Without `--from`, that prediction chooses the donor.
Every other worktree of the repository with shards is a candidate, and a single candidate is the donor without a score.
For each candidate the tool predicts, without writing anything, what clangd reindexes in the index the target would hold after a relocation from it.
That index holds the candidate's shards and the shards the target has already, which the candidate's replace unless `--keep-existing` is given.
The score is the number of reindexed TUs plus the number of main files without a shard, and the lowest score wins.
It therefore counts both what differs and what the candidate never indexed:

- Files that differ between the two commits, uncommitted changes in the target, and files that changed in the candidate after clangd indexed them all show up as digest mismatches.
- A TU that the candidate's index lacks counts as a main file without a shard.
- All candidates are scored against the main files that any candidate's prediction lists.
  A candidate without a compilation database, whose main files are only the TUs of its own index, is thereby charged for the TUs it lacks.
  The score can therefore exceed what the summary predicts for the chosen donor, because the summary counts only the main files of the target's own database.
- When the target has no database, or the relocation would replace it, each candidate's main files are its own database's entries with paths rewritten.

The score shares the prediction's blind spots: the [Limitations](#limitations) apply, and a shard of an unsupported format version counts as missing.

A candidate whose prediction fails, such as when its index directory is unreadable, is skipped with a warning.
When the prediction fails for every candidate, such as when the target's index directory is unreadable, the tool warns with each candidate's error and falls back to the number of files that `git diff --name-only` lists between the candidate's `HEAD` and the target's.
The fewest files wins, with the same tie-break as the score.
The summary then describes the donor as `fewest changed files` instead of `least reindexing`.

## Limitations

- Generated headers are compared like any other file.
  A missing generated header therefore counts as not stale until the build creates it, and clangd notices the change only when it reindexes later.
- Only clangd index format versions 19, 20 and 21 (clangd 18 to 23 and llvm main as of 2026-11) are relocated; shards of other versions are skipped.
- Only the target root's index is relocated, not the donor's `build/.cache/clangd/index`.
  Files under an in-tree `build/`, such as generated headers, therefore have no shard in the target, and their main files are reindexed.
- Without a usable compilation database, clangd reindexes nothing.
  The prediction then walks the index's TUs, and the summary says that it applies once a database exists.
- The predicted owner of a file shared by several TUs assumes the `StringMap` probing of the tables above.
  clangd can pick another owner when format 20 shards have compile commands that name no clangd resource directory, when a compile command sets its own resource directory, or when clangd was built against a different `StringMap` implementation.
- A file outside the target root is looked up in the user index even when clangd would store it with another project, such as an out-of-tree build directory with its own compilation database.
- Relocated compilation databases are pretty-printed with object keys sorted.

## Development / E2E

[DEVELOPMENT.md](DEVELOPMENT.md) describes CI, releases and Marketplace publishing.

Scripts in the shared script library (`~/projects/ai-config/tmp/script-library/`) check the tool against real clangd:

- `make-sample-cpp-project.py` builds a synthetic C++ git repo with a compilation database.
- `clangd-background-index-run.py` drives clangd over LSP until its background index is idle and lists the indexed files.
- `clangd-index-relocate-e2e.py` runs the end-to-end checks (unchanged worktree, edited header plus new TU, semantic `diff` against a fresh index, `install-hook` with `git worktree add`) and prints a JSON summary.
- `clangd-index-relocate-timing.py` times `relocate` into fresh worktrees of an indexed repo.
- `llvm-stringmap-order/run.py` builds a driver against LLVM's own `StringMap.cpp` and `xxhash.cpp` from an llvm-project clone (`--llvm-repo`) or raw files of a commit (`--raw-base`) and prints the iteration order of a fixed compilation database; its output is the expected order in the `string_map_order` golden test.

Run clangd with `XDG_CACHE_HOME` set to a scratch directory, so the user index in `~/.cache` stays untouched.
On macOS clangd ignores `XDG_CACHE_HOME`, so the E2E run there writes to the real user index.

## License

MIT, see `LICENSE`.
