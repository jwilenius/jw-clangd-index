import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

interface ScriptResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** An advisory as the registry's bulk advisory endpoint returns it. */
interface RegistryAdvisory {
  readonly id: number;
  readonly url: string;
  readonly title: string;
  readonly severity: string;
  readonly vulnerable_versions: string;
}

/** What the fake registry answers to advisory requests; `undefined` sends an HTTP 500. */
type AdvisoryAnswer = Record<string, RegistryAdvisory[]> | undefined;

const SCRIPT = path.resolve(__dirname, "../../scripts/warn-dev-advisories.mjs");
const AUDIT_TIMEOUT_MS = 30_000;
const PACKAGE = "left-pad";
const ADVISORY_URL = "https://github.com/advisories/GHSA-test-test-test";
/** npm reads the vulnerable package's published versions to decide which of them an advisory affects. */
const PACKUMENT = {
  name: PACKAGE,
  "dist-tags": { latest: "2.0.0" },
  versions: { "1.0.0": { name: PACKAGE, version: "1.0.0" }, "2.0.0": { name: PACKAGE, version: "2.0.0" } },
};

let directory: string;
let server: Server;
let answer: AdvisoryAnswer;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "jw-clangd-index-dev-audit-"));
  writeProject();
  answer = {};
  server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const reply = request.url === `/${PACKAGE}` ? PACKUMENT : answer;
      response.statusCode = reply === undefined ? 500 : 200;
      response.setHeader("content-type", "application/json");
      response.end(reply === undefined ? "unavailable" : JSON.stringify(reply));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});

afterEach(async () => {
  await new Promise((done) => server.close(done));
  fs.rmSync(directory, { recursive: true, force: true });
});

/** A project whose only locked package is a dev dependency on `left-pad@1.0.0`. */
function writeProject(): void {
  const devDependencies = { [PACKAGE]: "1.0.0" };
  const lockfile = {
    name: "fixture",
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture", devDependencies },
      [`node_modules/${PACKAGE}`]: { version: "1.0.0", dev: true },
    },
  };
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "fixture", devDependencies }));
  fs.writeFileSync(path.join(directory, "package-lock.json"), JSON.stringify(lockfile));
}

function advisory(severity: string, title = "left-pad pads too much"): RegistryAdvisory {
  return { id: 1, url: ADVISORY_URL, title, severity, vulnerable_versions: "<2.0.0" };
}

function runWarning(): Promise<ScriptResult> {
  const { port } = server.address() as AddressInfo;
  // Empty npmrc files keep the machine's npm settings, such as omit=dev or a proxy, out of the audit; npm refuses to
  // load one file as both.
  const userConfig = path.join(directory, "user.npmrc");
  const globalConfig = path.join(directory, "global.npmrc");
  fs.writeFileSync(userConfig, "");
  fs.writeFileSync(globalConfig, "");
  const env = {
    ...process.env,
    npm_config_registry: `http://127.0.0.1:${port}/`,
    npm_config_cache: path.join(directory, ".npm-cache"),
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
  };
  const child = spawn(process.execPath, [SCRIPT, directory], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((done) => child.on("close", (status) => done({ status, stdout, stderr })));
}

function assertIncludes(text: string, part: string): void {
  assert.ok(text.includes(part), `expected ${JSON.stringify(part)} in:\n${text}`);
}

describe("dev tool advisory warning", () => {
  it("passes without warnings when the audit finds no advisories", { timeout: AUDIT_TIMEOUT_MS }, async () => {
    const result = await runWarning();

    assert.equal(result.status, 0, result.stderr);
    assertIncludes(result.stdout, "npm audit: 0 high or critical advisories");
    assert.ok(!result.stdout.includes("::warning"), result.stdout);
  });

  it("passes and warns of each high advisory by package, title, range and link", { timeout: AUDIT_TIMEOUT_MS }, async () => {
    answer = { [PACKAGE]: [advisory("high")] };

    const result = await runWarning();

    assert.equal(result.status, 0, result.stderr);
    assertIncludes(
      result.stdout,
      `::warning title=Dev tool advisory (not shipped)::${PACKAGE}: left-pad pads too much (high, <2.0.0) ${ADVISORY_URL}`,
    );
  });

  it("does not warn of advisories below high severity", { timeout: AUDIT_TIMEOUT_MS }, async () => {
    answer = { [PACKAGE]: [advisory("moderate")] };

    const result = await runWarning();

    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes("::warning"), result.stdout);
  });

  it("escapes line breaks in advisory text so they cannot start another workflow command", { timeout: AUDIT_TIMEOUT_MS }, async () => {
    answer = { [PACKAGE]: [advisory("critical", "bad\n::error::injected")] };

    const result = await runWarning();

    assert.equal(result.status, 0, result.stderr);
    assertIncludes(result.stdout, "bad%0A::error::injected");
    assert.doesNotMatch(result.stdout, /^::error::/m);
  });

  it("fails when the audit itself fails, such as on a registry error", { timeout: AUDIT_TIMEOUT_MS }, async () => {
    answer = undefined;

    const result = await runWarning();

    assert.equal(result.status, 1);
    assertIncludes(result.stderr, "npm audit returned no vulnerability report.");
    assert.ok(!result.stdout.includes("::warning"), result.stdout);
  });
});
