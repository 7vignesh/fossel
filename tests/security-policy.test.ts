import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const read = (path: string): string =>
  readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");

test("publish workflow signs with provenance and scopes id-token to the publish job", () => {
  const yml = read(".github/workflows/publish.yml").replace(/#.*$/gm, "");
  assert.match(yml, /npm publish\b[^\n]*--provenance/);

  // Workflow-level permissions stay read-only.
  const [header] = yml.split(/^jobs:/m);
  assert.match(header, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(header, /id-token/);

  const jobs = yml.slice(yml.search(/^jobs:/m));
  assert.match(jobs, /permissions:\n {6}contents: read\n {6}id-token: write/);
  assert.equal(jobs.match(/id-token: write/g)?.length, 1);
});

test("publish workflow uses tokenless OIDC Trusted Publishing", () => {
  const yml = read(".github/workflows/publish.yml").replace(/#.*$/gm, "");

  // Triggers: pushed version tags only. No fork- or comment-controlled events.
  const on = yml.slice(yml.search(/^on:/m), yml.search(/^permissions:/m));
  assert.match(on, /push:\n\s+tags:\n\s+- "v\*"/);
  assert.doesNotMatch(yml, /pull_request_target|issue_comment|pull_request\b/);

  // Tokenless: no static npm credential and no whoami check.
  assert.doesNotMatch(yml, /NPM_TOKEN|NODE_AUTH_TOKEN|npm whoami/);

  // Node 24 (npm >= 11.5.1), registry URL, no dependency cache.
  assert.match(yml, /node-version: "24"/);
  assert.match(yml, /registry-url: "https:\/\/registry\.npmjs\.org"/);
  assert.match(yml, /package-manager-cache: false/);
  assert.match(yml, /11\.5\.1/);

  // The job runs on a GitHub-hosted runner (Trusted Publishing rejects self-hosted).
  assert.match(yml, /runs-on: ubuntu-latest/);
});

test("package.json repository matches the Trusted Publisher binding", () => {
  const pkg = JSON.parse(read("package.json")) as { repository?: unknown };
  assert.deepEqual(pkg.repository, {
    type: "git",
    url: "git+https://github.com/7vignesh/fossel.git",
  });
});

test("SECURITY.md documents the trust model, reporting and provenance verification", () => {
  // Collapse line wraps so a phrase can span two lines of the markdown.
  const policy = read("SECURITY.md").replace(/\s+/g, " ");
  for (const needle of [
    "## Supported versions",
    "## Reporting a vulnerability",
    "security/advisories/new",
    "0700",
    "0600",
    "untrusted_data",
    "FOSSEL_EMBEDDER_CMD",
    "No network at runtime",
    "npm audit signatures",
    "--provenance",
    "Trusted Publishing",
    "2.3.2 and later",
    "2.1.0 through 2.3.1",
  ]) {
    assert.ok(policy.includes(needle), `SECURITY.md is missing: ${needle}`);
  }
});

test("README links to SECURITY.md and names the provenance check", () => {
  const readme = read("README.md");
  assert.match(readme, /\]\(SECURITY\.md\)/);
  assert.match(readme, /npm audit signatures/);
});
