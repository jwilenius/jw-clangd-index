# jw-clangd-index development

This file describes how jw-clangd-index is checked, released and published to the VS Code Marketplace.
Building the CLI is in [README.md](README.md), and building the VS Code extension is in [vscode/README.md](vscode/README.md).

## Continuous integration

The workflow [Build, test, package and release](https://github.com/jwilenius/jw-clangd-index/actions/workflows/ci.yml) (`.github/workflows/ci.yml`) runs on every push to `main` and when you start it by hand with **Run workflow**.
It has four jobs:

| Job | What it does |
| --- | --- |
| `check` | Decides the release version, checks the npm dependencies, runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test`, checks that `vscode/THIRD-PARTY-NOTICES.txt` is current, and type-checks, format-checks and tests the extension. |
| `build` | Builds each of the four Rust target triples once, runs its tests where the runner can, and packages its installers and its CLI archive. |
| `tag` | Commits the version bump and tags it, on a release run only. |
| `publish` | Publishes the GitHub Release with every installer and archive, on a release run only. |

Only `tag` and `publish` can write to the repository, and they run no dependency code.
`check` decides the version before any dependency code runs, so that code cannot change the decision.

The npm dependency checks run before any install script:

- `npm run check:deps` fails on a high or critical advisory in a shipped dependency or on an OSV malware advisory for any locked package, and only warns of dev-tool advisories.
- `npm ci --ignore-scripts` installs the locked packages without running their install scripts.
- `vscode/scripts/check-signatures.sh` checks the registry signatures.
  It retries a missing-key failure once against `registry.npmjs.com`, with a fresh npm cache, because a CDN edge of `registry.npmjs.org` can serve a stale attestation document.
  A failed signature check also logs the registry keys and npm's cached Sigstore keys and uploads npm's logs as artifact `npm-signature-check-logs`.
- `npm rebuild` then runs the install scripts.

The [Dependency check](https://github.com/jwilenius/jw-clangd-index/actions/workflows/dependency-check.yml) workflow (`.github/workflows/dependency-check.yml`) runs `npm run check:deps:all` and the signature check every Monday at 06:23 UTC and on demand.
`check:deps:all` also fails on a high advisory in a dev tool, because packages are often reported malicious days after their release.
The Rust crates have no such check yet.
`cargo-audit` or `cargo-deny` could add one.

## Release

A release run happens only when you start the workflow by hand on `main`.
A push to `main` runs every check and builds every package, but never bumps the version, tags or releases.
A run started by hand on another branch only builds development packages.

### Release gate

One condition in `.github/workflows/ci.yml` decides which runs release.
It is on the **Decide release version** step of the `check` job:

```yaml
if: github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch'
```

To release on every push to `main` as well, delete `&& github.event_name == 'workflow_dispatch'` from that condition.
Nothing else needs to change, and `vscode/scripts/deploy-to-marketplace.sh` works with either setting.
To restore manual releases, add the clause back.

### Version bump

On a release run, `vscode/scripts/next-release-version.mjs` reads the [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) messages since the last release and picks the bump.
The highest bump wins:

| Commits since the last release | Release |
| --- | --- |
| `<type>!:` or `<type>(scope)!:` on any type, or a `BREAKING CHANGE:` or `BREAKING-CHANGE:` footer | Major, also from 0.x: `0.4.0` becomes `1.0.0`. |
| `feat:` or `feat(scope):` | Minor. |
| `fix:` or `fix(scope):` | Patch. |
| Only `docs`, `test`, `chore`, `style`, `refactor`, `perf`, `ci`, `build` or non-conforming messages | None, and the run builds development packages. |

- Types are case-insensitive, such as `Feat:`.
- The footer must be upper case at the start of a line after the header.
- Only the header sets the type, so a squashed body that lists `feat:` lines does not count.
- A non-conforming header, such as `Add search`, `Merge branch 'x'` or `Revert "..."`, never releases, even with a breaking footer.
- The commits of merged branches count.

The last release is the highest `vX.Y.Z` tag reachable from `HEAD`.
Four version files hold the version: `Cargo.toml`, `Cargo.lock`, `vscode/package.json` and `vscode/package-lock.json`.
They must all hold the same version, or the script fails and names each file's version.
Without a release tag, their version counts as the last release and the whole history is scanned, so the first release is one bump over that version.
With a tag, the version files must hold the tag's version, or the script fails.
Never edit the version by hand, because only a release run changes it.

The history holds a breaking commit (`feat(cli)!: relocate the cdb and overwrite by default`), so without a release tag the first release would be `v1.0.0`.
An annotated seed tag `v0.1.0` on a commit that holds version 0.1.0, pushed before the first release run, starts releases at 0.x instead.
For jw-clangd-index, `origin` has seed tag `v0.1.0` on commit `65270a1`, so the next release is `v0.2.0`.
The seed tag has no GitHub Release, so `deploy-to-marketplace.sh` fails on it until a release run has made the first real release.

For a dry run, run `node vscode/scripts/next-release-version.mjs`.
It prints the next version, or nothing, on stdout and the reason on stderr.

### Release run

A release run does these steps in order:

1. Every `build` job sets the version in the four version files with `vscode/scripts/set-release-version.mjs X.Y.Z`, so the binary and the installers carry it.
   `cargo metadata --locked` then checks that `Cargo.lock` still matches.
2. `tag` makes the same change, commits it as `chore: release vX.Y.Z` as `github-actions[bot]`, and creates annotated tag `vX.Y.Z`.
3. `tag` pushes the commit and the tag together with `git push --atomic`.
4. `publish` creates GitHub Release `vX.Y.Z` with generated notes and these assets:

| Asset | Contents |
| --- | --- |
| `jw-clangd-index-<target>-X.Y.Z.vsix`, for `linux-x64`, `linux-arm64`, `alpine-x64`, `alpine-arm64`, `darwin-x64` and `darwin-arm64` | The VS Code extension with the CLI of that target. |
| `jw-clangd-index-X.Y.Z-<triple>.tar.gz`, for `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`, `x86_64-apple-darwin` and `aarch64-apple-darwin` | The CLI binary, `LICENSE` and `THIRD-PARTY-NOTICES.txt`, in a top-level directory `jw-clangd-index-X.Y.Z-<triple>`. |

`vscode/scripts/package-cli-archive.sh <triple> <label>` writes each archive to `target/archives/`.
The release has no checksum file.

After a release, run `git pull`, with `--rebase` if you have local commits, because CI committed to `main`.
The release commit and tag start no run, because pushes made with `GITHUB_TOKEN` trigger no workflow.

Runs on `main` of the same event queue and never overlap, and a run in progress is never cancelled.
GitHub keeps only one waiting run per queue and cancels it when a newer one arrives.
Push runs and runs started by hand therefore queue separately, so a push never cancels a waiting release run.
If `main` moves during a release run, the atomic push fails without changing either remote ref and the run fails.
Then start the workflow on `main` by hand again, and it releases the newer commits too.
If only the `publish` job failed, **Re-run failed jobs** publishes the existing tag.
A release cannot be forced without a `feat`, `fix` or breaking commit.
`[skip ci]` in a pushed head commit's message skips its push run, and its commits still count toward the next release.

## Marketplace publishing

Marketplace publishing promotes an existing GitHub Release and rebuilds nothing.

### Deploy in one command

`vscode/scripts/deploy-to-marketplace.sh [--yes]` releases `main` and publishes the release.
It needs `node` and an authenticated `gh`.

1. It checks that you are on `main` with a clean working tree, fetches, fails if `main` and `origin/main` have diverged, and pulls with `--ff-only` when `main` is only behind.
2. With unpushed commits, it runs `next-release-version.mjs` and stops if `HEAD` would not make a release.
   Use `git push` for such commits.
3. Otherwise it lists the unpushed commits, asks `y/N`, and pushes `main`.
   `--yes` skips the question.
4. It waits up to 2 minutes for the newest `ci.yml` run of `HEAD`, watches it, and pulls.
5. If that run did not release, which the release gate makes the normal case, it starts `ci.yml` on `main` with `gh workflow run`, waits for that run, watches it, and pulls.
6. It checks that `HEAD` is `chore: release vX.Y.Z` with tag `vX.Y.Z`.
7. It runs `publish-marketplace.sh X.Y.Z`, watches the `publish-marketplace.yml` run of `vscode-vX.Y.Z`, and prints the Marketplace URL.
   GitHub may report "Bypassed rule violations" for the tag push, which is harmless.

With the default release gate, the push run never releases, but the script waits for it to finish before it starts the release run.
A deploy therefore takes about two full CI runs.

The script resumes after an interruption:

- If `main` is already pushed and a release is pending, it waits for the newest `ci.yml` run of `HEAD`, and starts a release run by hand when that run did not release.
- If nothing is pending, it takes the highest `vX.Y.Z` tag reachable from `HEAD`.
  It promotes that release if it is not promoted yet, watches the run of an already pushed `vscode-vX.Y.Z` tag, or says that there is nothing to do once that run succeeded.
- Without a release tag, it has nothing to do and exits with 0.
- A failed run, or one `gh` cannot watch, prints its URL and exits with 1.
  Rerun the failed run, then run the script again.
- A failed push run stops the script before it starts the release run.
  Instead of rerunning the push run, you can start the release run with `gh workflow run ci.yml --ref main`.
  Wait until `gh run list --workflow ci.yml` lists that run, and run the script again, which then follows it as the newest run of `HEAD`.
- A run that does not appear within 2 minutes exits with 1, such as the push run of a head commit with `[skip ci]`, which never starts.
  Start the release run with `gh workflow run ci.yml --ref main`, and run the script again.

### Promote a release

`vscode/scripts/publish-marketplace.sh X.Y.Z` promotes release `vX.Y.Z`, and also accepts `vX.Y.Z`.
It needs an authenticated `gh`.
It fetches tags and checks these points:

- Release tag `vX.Y.Z` is on `origin`.
- No tag `vscode-vX.Y.Z` exists locally or on `origin`.
- `X.Y.Z` is above every `vscode-v*` tag on `origin`, because the Marketplace accepts only increasing versions.
- GitHub Release `vX.Y.Z` has the installers of all six targets.

It then creates annotated tag `vscode-vX.Y.Z` on the release commit, not on `HEAD`, and pushes only that tag.
Pushing the tag by hand works too.

### Publish workflow

The tag push runs [Publish to VS Code Marketplace](https://github.com/jwilenius/jw-clangd-index/actions/workflows/publish-marketplace.yml) (`.github/workflows/publish-marketplace.yml`).
It checks these points:

- The tag is `vscode-vX.Y.Z` with a plain `X.Y.Z`.
- Tag `vX.Y.Z` exists on the same commit.
- The six release installers download.
- Each installer's packaged `extension/package.json` is `jwilenius.jw-clangd-index` at `X.Y.Z`, and its VSIX manifest targets the platform in its name.

It then runs the dependency checks of the build (`check:deps`, `npm ci --ignore-scripts` and the signature check) and publishes all six installers with `vsce publish --oidc --skip-duplicate --packagePath <six files>`, using the locked `@vscode/vsce`.
`vsce` reads each installer's target platform from its VSIX manifest.
`--skip-duplicate` skips a target already published at that version, so rerunning the job after a partial publish uploads only the rest.

The dependency checks read the release's lockfile at promotion time.
A newly published high advisory in a shipped dependency, or malware in any dependency, therefore blocks promotion until a newer release.
To drop a promotion that cannot succeed, delete its `vscode-vX.Y.Z` tag locally and on `origin`, because the tag otherwise counts as promoted.

Authentication uses Marketplace Trusted Publishing, so no personal access token (PAT) is stored.
The Marketplace exchanges the job's GitHub OpenID Connect (OIDC) token for a credential that is valid for 15 minutes.

## One-time setup

Releases and publishing need these settings outside the repository files:

1. On the Marketplace, give publisher `jwilenius` a Trusted Publishing policy with owner `jwilenius`, repository `jw-clangd-index`, workflow `publish-marketplace.yml` and environment `marketplace`.
   Renaming any of them breaks publishing until the policy matches.
2. In the repository settings, create environment `marketplace` and limit its deployment branches and tags to tag pattern `vscode-v*`.
3. Let `github-actions[bot]` push to `main` and create `v*` tags.
   Branch protection or rulesets that require pull requests, status checks or signed commits on `main`, or that restrict `v*` tags, reject the release push unless GitHub Actions may bypass them.
4. Optionally, add a tag ruleset on `vscode-v*` that lets only maintainers create such tags, because creating one publishes.
5. Push seed tag `v0.1.0` before the first release run if releases should start at 0.x, as [Version bump](#version-bump) describes.
   For jw-clangd-index this is done, because `origin` has `v0.1.0` on commit `65270a1`.

## Install a development build

Every run that does not release builds development packages after the checks pass.

1. Open [Build, test, package and release](https://github.com/jwilenius/jw-clangd-index/actions/workflows/ci.yml) and select a successful run.
2. Download artifact `jw-clangd-index-<target>-vsix` for an installer, or `jw-clangd-index-<triple>-cli` for a CLI archive.
   GitHub keeps them for 30 days.
3. Extract the ZIP file.
   It holds `jw-clangd-index-<target>-dev-<commit>.vsix` or `jw-clangd-index-dev-<commit>-<triple>.tar.gz`, named by the 7-character commit hash so it never clashes with a release.
   The packaged version is still the last release's.
4. In VS Code, run **Extensions: Install from VSIX...** and select the `.vsix` file.

## Node.js

The extension's tools need Node.js 22, and `vscode/.node-version` pins the exact version.
`vscode/scripts/install-node.sh` installs that version into `vscode/.node/` after it verifies the release's signed checksums.
Run it from `vscode/`, then run `export PATH="$PWD/.node/bin:$PATH"`.
