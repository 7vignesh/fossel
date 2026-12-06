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

test("SECURITY.md documents the trust model, reporting and provenance verification", () => {
  const policy = read("SECURITY.md");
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
  ]) {
    assert.ok(policy.includes(needle), `SECURITY.md is missing: ${needle}`);
  }
});

test("README links to SECURITY.md and names the provenance check", () => {
  const readme = read("README.md");
  assert.match(readme, /\]\(SECURITY\.md\)/);
  assert.match(readme, /npm audit signatures/);
});
