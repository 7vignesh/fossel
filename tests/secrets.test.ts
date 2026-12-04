import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestDb } from "./helpers.js";
import {
  findSecretPattern,
  REDACTED,
  scrubSecrets,
  shannonEntropy,
} from "../src/lib/secrets.js";
import { rememberNote } from "../src/lib/remember.js";

const REPO = "acme/app";

// Built at runtime so no scanner flags this source file.
const OPENAI = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2";
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"].join(".");

test("findSecretPattern rejects common API key shapes", () => {
  assert.equal(findSecretPattern(`key ${OPENAI}`)?.kind, "api-key");
  assert.equal(findSecretPattern(`jwt ${JWT}`)?.kind, "jwt");
  assert.equal(findSecretPattern("AIza" + "A".repeat(35))?.kind, "google-api-key");
  assert.equal(findSecretPattern("sk_live_" + "a1b2c3d4e5f6g7h8")?.kind, "stripe-key");
  assert.equal(findSecretPattern("npm_" + "a1B2".repeat(9))?.kind, "npm-token");
});

test("findSecretPattern ignores ordinary text", () => {
  for (const text of [
    "Use sk-learn-compatible-estimators for the pipeline",
    "commit 0f3a9c1d2b4e5f60718293a4b5c6d7e8f9012345 fixed it",
    "id 123e4567-e89b-12d3-a456-426614174000",
    "see src/lib/secrets.ts and tests/secrets.test.ts",
    "The token bucket limiter lives in src/limiter.ts",
  ]) {
    assert.equal(findSecretPattern(text), null, text);
  }
});

test("scrubSecrets redacts bearer tokens and keeps the header name", () => {
  const out = scrubSecrets("Send Authorization: Bearer abcdEFGH1234567890xyzQ then retry");
  assert.equal(out.redactions, 1);
  assert.equal(out.text, `Send Authorization: Bearer ${REDACTED} then retry`);
});

test("scrubSecrets redacts .env style assignments", () => {
  const out = scrubSecrets(
    "Set DATABASE_PASSWORD=Zx9!kQ2mLp7vR and STRIPE_API_KEY: \"k3Jd9sLq0Pz8WmX2\" in .env",
  );
  assert.equal(out.redactions, 2);
  assert.ok(!out.text.includes("Zx9!kQ2mLp7vR"));
  assert.ok(!out.text.includes("k3Jd9sLq0Pz8WmX2"));
  assert.match(out.text, /DATABASE_PASSWORD=\[REDACTED\]/);
  assert.match(out.text, /STRIPE_API_KEY: "\[REDACTED\]"/);
});

test("scrubSecrets redacts URL passwords", () => {
  const out = scrubSecrets("DB is postgres://admin:hunter2hunter2@db.internal:5432/app");
  assert.equal(out.text, `DB is postgres://admin:${REDACTED}@db.internal:5432/app`);
});

test("scrubSecrets leaves low-entropy values, placeholders and prose alone", () => {
  for (const text of [
    "token: refreshing",
    "API_KEY=<your-key-here>",
    "SECRET_TOKEN=process.env.SECRET_TOKEN",
    "password: aaaaaaaaaaaa",
    "cache key: build-output",
    "The password reset flow lives in auth.ts",
    "TOKEN=${TOKEN}",
  ]) {
    assert.deepEqual(scrubSecrets(text), { text, redactions: 0 }, text);
  }
});

// Seeded PRNG so property failures reproduce.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
function randomToken(next: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) out += ALPHABET[Math.floor(next() * ALPHABET.length)];
  return out;
}

test("property: random credentials never survive scrubbing, and scrubbing is idempotent", () => {
  const next = rng(1337);
  const names = ["API_KEY", "DB_PASSWORD", "AUTH_TOKEN", "client_secret", "aws_access_key"];
  let redacted = 0;
  for (let i = 0; i < 300; i += 1) {
    const value = randomToken(next, 24 + Math.floor(next() * 24));
    // A random 24+ char string mixing cases and digits has high entropy; skip the
    // vanishingly rare draw that lacks a digit or letter mix.
    if (!/\d/.test(value) || !/[a-z]/.test(value)) continue;
    const name = names[i % names.length];
    const note = `Lesson ${i}: export ${name}=${value} before running; Bearer ${value} also works`;
    const once = scrubSecrets(note);
    assert.ok(!once.text.includes(value), note);
    assert.ok(once.text.startsWith(`Lesson ${i}: export`), "surrounding text preserved");
    assert.deepEqual(scrubSecrets(once.text), { text: once.text, redactions: 0 });
    redacted += 1;
  }
  assert.ok(redacted > 250);
});

test("property: prose without credential words is never modified", () => {
  const next = rng(42);
  const words = ["use", "the", "cache", "key", "for", "build", "hash", "sha", "tokenizer", "path", "src/lib/a.ts"];
  for (let i = 0; i < 300; i += 1) {
    const text = Array.from({ length: 12 }, () => words[Math.floor(next() * words.length)]).join(" ");
    assert.deepEqual(scrubSecrets(text), { text, redactions: 0 }, text);
  }
});

test("shannonEntropy orders repetitive below random", () => {
  assert.equal(shannonEntropy(""), 0);
  assert.ok(shannonEntropy("aaaaaaaa") < shannonEntropy("aB3$kQ9z"));
});

test("rememberNote stores the redacted note, never the secret", () => {
  const t = createTestDb();
  try {
    const value = "Zx9kQ2mLp7vRt5Nb8Hc3";
    const result = rememberNote(t.db, process.cwd(), {
      repo: REPO,
      note: `Deploy fails unless DEPLOY_TOKEN=${value} is exported first; check CI env.`,
    });
    assert.ok(result.status === "stored");
    assert.equal(result.redactions, 1);
    const rows = t.db.prepare("SELECT note, metadata_json, note_normalized FROM memories").all();
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(value));
    assert.match((rows[0] as { note: string }).note, /DEPLOY_TOKEN=\[REDACTED\]/);
  } finally {
    t.cleanup();
  }
});

test("rememberNote rejects a bare API key without echoing it", () => {
  const t = createTestDb();
  try {
    const result = rememberNote(t.db, process.cwd(), { repo: REPO, note: `use ${OPENAI} for calls` });
    assert.equal(result.status, "rejected");
    assert.ok(!JSON.stringify(result).includes(OPENAI));
    assert.equal((t.db.prepare("SELECT COUNT(*) c FROM memories").get() as { c: number }).c, 0);
  } finally {
    t.cleanup();
  }
});
