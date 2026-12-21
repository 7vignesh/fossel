# Claude Code recall and startup handoff acceptance (Windows Git Bash)

This runbook reproduces the Claude Code side of `topicRecall` and `startupHandoff` with a local build, a disposable project, isolated homes/database/state and no real credentials. It separates **fixture evidence** (local CLI/hook payloads, doctor, preview, tests) from **live client evidence** (Claude Code trust, hook execution and model-visible delivery).

**Status in this round:** Claude Code was not installed on the verification machine, so the new Claude Code integration is **fixture-tested only**. The automated `tests/claude-parity.test.ts` suite and the offline commands below are reproducible without authentication or maintainer participation. Do not claim live Claude Code delivery until the live procedure in section 5 is observed and recorded.

Differences from Codex to expect: Claude Code hook context is plain stdout (not `hookSpecificOutput` JSON); the strict deployment rollback-anchor fallback is Codex-only because Claude Code's documented `UserPromptSubmit` can also fire on automatic turns and carries no equivalent human-turn marker; `resume`/`compact` with saved state emit nothing; Fossel never reads Claude Code transcripts or persists raw prompts.

## 1. Disposable setup

Use Windows Git Bash, Node 20+ and a local Fossel checkout. Start a new shell so isolated environment variables disappear on exit. Do not install globally, reuse real credentials/trust files or publish anything. Stop at any failure. Scripts/logs live outside the disposable project.

```bash
bash
set -e
export FOSSEL_SOURCE="$(pwd -W)"
npm ci
npm run build
export NODE_EXE="$(cygpath -m "$(command -v node.exe)")"
if command -v claude >/dev/null 2>&1; then export CLAUDE_EXE="$(command -v claude)"; "$CLAUDE_EXE" --version; else unset CLAUDE_EXE; echo "claude CLI not found: fixture checks below are fixture-tested only"; fi
REAL_HOME_POSIX="$(cygpath -u "$USERPROFILE")"
ACCEPT_ROOT_POSIX="$(mktemp -d "$REAL_HOME_POSIX/fossel-claude-parity.XXXXXX")"
ACCEPT_ROOT="$(cygpath -m "$ACCEPT_ROOT_POSIX")"
test -n "$ACCEPT_ROOT"
test -d "$ACCEPT_ROOT"
export ACCEPT_ROOT
export ACCEPT_PROJECT="$ACCEPT_ROOT/project"
export FOSSEL_CLI="$FOSSEL_SOURCE/dist/cli.js"
export HOME="$ACCEPT_ROOT/home" USERPROFILE="$ACCEPT_ROOT/home"
export FOSSEL_DB_PATH="$ACCEPT_ROOT/memory.db" FOSSEL_HOOK_STATE_DIR="$ACCEPT_ROOT/state"
export FOSSEL_WORKSPACE="$ACCEPT_PROJECT" FOSSEL_NO_UPDATE_NOTICE=1
unset FOSSEL_EMBEDDER_CMD FOSSEL_EMBEDDINGS FOSSEL_TOOLS CLAUDE_PROJECT_DIR USER_PROMPT GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
mkdir -p "$ACCEPT_PROJECT" "$HOME" "$ACCEPT_ROOT/bin" "$ACCEPT_ROOT/logs"
printf 'fossel-claude-parity-acceptance\n' > "$ACCEPT_ROOT/marker"
export PATH="$(cygpath -u "$ACCEPT_ROOT/bin"):$PATH"
"$NODE_EXE" --input-type=module - <<'JS'
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = process.env.ACCEPT_ROOT;
writeFileSync(join(root, 'runner.cjs'), `const {spawnSync}=require('node:child_process');
const {readFileSync,appendFileSync}=require('node:fs');
const args=process.argv.slice(2); const hook=args[0]==='hook';
const input=hook?readFileSync(0,'utf8'):undefined;
const r=spawnSync(process.execPath,[process.env.FOSSEL_CLI,...args],{input,encoding:'utf8',stdio:hook?'pipe':'inherit'});
if(hook){appendFileSync(process.env.ACCEPT_ROOT+'/logs/hooks.jsonl',JSON.stringify({args,input,output:r.stdout,status:r.status})+'\\n');process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');}
process.exit(r.status??1);\n`);
writeFileSync(join(root, 'bin', 'fossel.cmd'), `@"${process.env.NODE_EXE}" "${root}/runner.cjs" %*\r\n`);
writeFileSync(join(root, 'bin', 'fossel'), `#!/bin/sh\nexec "${process.env.NODE_EXE}" "${root}/runner.cjs" "$@"\n`);
JS
fossel --version
(cd "$ACCEPT_ROOT/bin"; cmd //c "fossel.cmd --version")
cd "$ACCEPT_PROJECT"
test "$(pwd -W)" = "$ACCEPT_PROJECT"
git init -q
printf 'baseline\n' > fixture.txt
git add fixture.txt
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm baseline
fossel init --hooks --claude --no-mcp --topic-recall
mkdir -p .fossel
printf '{"topicRecall":true,"startupHandoff":true,"startupHandoffMaxAgeHours":48}\n' > .fossel/config.json
cp .fossel/config.json "$ACCEPT_ROOT/logs/config-original.json"
fossel handoff save --goal 'CLAUDE_HANDOFF_FIXTURE' --state 'Fixture saved before startup' --next 'Verify resume without another injection'
fossel handoff show > "$ACCEPT_ROOT/logs/show-before.txt"
```

Inspect `.claude/settings.json`: `SessionStart`, `UserPromptSubmit` and `Stop` must each call `fossel hook claude:<event>` through this shell's local launcher, not `npx` or an older published binary. The launcher records real hook invocations/output. No MCP server was added by `--no-mcp`.

Seed deterministic durable notes for fixture topic recall (five newer filler rows keep startup recall from consuming the topic notes):

```bash
(cd "$FOSSEL_SOURCE"; "$NODE_EXE" --import tsx --input-type=module - <<'JS'
import { createRequire } from 'node:module';
import { normalizeText } from './src/lib/dedupe.ts';
const Database = createRequire(import.meta.url)('better-sqlite3');
const db = new Database(process.env.FOSSEL_DB_PATH);
const now = Math.floor(Date.now() / 1000);
const insert = db.prepare(`INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES (?, 'project', 'convention', ?, '[]', ?, ?, 0, '{}', ?)`);
const rows = [
  ['claude-auth-fixture', 'Authentication tokens refresh in the session middleware before expiry CLAUDE_AUTH_FIXTURE.', now - 1000],
  ['claude-deploy-fixture', 'Production deployments follow the release checklist with blue-green rollout CLAUDE_DEPLOY_FIXTURE.', now - 900],
  ['claude-filler-1', 'Lint rules forbid default exports in components CLAUDE_FILLER_1.', now - 10],
  ['claude-filler-2', 'Storybook stories live beside components CLAUDE_FILLER_2.', now - 9],
  ['claude-filler-3', 'Localization strings live in locales directory CLAUDE_FILLER_3.', now - 8],
  ['claude-filler-4', 'Analytics events use snake_case names CLAUDE_FILLER_4.', now - 7],
  ['claude-filler-5', 'Feature flags are read from flags.json CLAUDE_FILLER_5.', now - 6],
];
for (const [id, note, at] of rows) insert.run(id, note, at, at, normalizeText(note));
db.close();
JS
)
```

## 2. Bookkeeping, doctor and preview

Snapshot handoff rows and durable access without printing the saved fields; doctor and preview must leave them unchanged.

```bash
bookkeeping() {
  "$NODE_EXE" --input-type=module - <<'JS'
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
const Database = createRequire(process.env.FOSSEL_SOURCE + '/package.json')('better-sqlite3');
const db = new Database(process.env.FOSSEL_DB_PATH, { readonly: true });
console.log('handoff-sha256', createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM repo_handoffs ORDER BY scope').all())).digest('hex'));
console.log('access', JSON.stringify(db.prepare('SELECT id, access_count, last_accessed_at FROM memories ORDER BY id').all()));
db.close();
JS
}
bookkeeping > "$ACCEPT_ROOT/logs/before-doctor.txt"
fossel doctor | tee "$ACCEPT_ROOT/logs/doctor.txt"
bookkeeping > "$ACCEPT_ROOT/logs/after-doctor.txt"
cmp "$ACCEPT_ROOT/logs/before-doctor.txt" "$ACCEPT_ROOT/logs/after-doctor.txt"
grep -q 'Topic recall: enabled (repository configuration only; Claude Code and Codex hook execution and delivery are not verified)' "$ACCEPT_ROOT/logs/doctor.txt"
grep -q 'Claude Code UserPromptSubmit hook configured in project standalone scope; trust, execution and delivery remain unverified' "$ACCEPT_ROOT/logs/doctor.txt"
grep -q 'Claude Code SessionStart hook configured in project standalone scope; trust, execution and delivery remain unverified' "$ACCEPT_ROOT/logs/doctor.txt"
grep -q 'eligible for a fresh Codex SessionStart or Claude Code SessionStart' "$ACCEPT_ROOT/logs/doctor.txt"
grep -q 'No usable Codex UserPromptSubmit hook confirmed' "$ACCEPT_ROOT/logs/doctor.txt"
if grep -q 'CLAUDE_HANDOFF_FIXTURE' "$ACCEPT_ROOT/logs/doctor.txt"; then exit 1; fi
fossel explain --topic-recall "production deployment release checklist" > "$ACCEPT_ROOT/logs/explain.txt"
grep -q 'Topic-recall preview for Claude Code and Codex (fresh session state)' "$ACCEPT_ROOT/logs/explain.txt"
grep -q 'Strict deployment rollback-anchor fallback is Codex-only' "$ACCEPT_ROOT/logs/explain.txt"
grep -q 'does not prove hook delivery' "$ACCEPT_ROOT/logs/explain.txt"
bookkeeping > "$ACCEPT_ROOT/logs/after-preview.txt"
cmp "$ACCEPT_ROOT/logs/before-doctor.txt" "$ACCEPT_ROOT/logs/after-preview.txt"
```

`doctor` reports configuration only; configured hooks are not proof of trust, execution or delivery. `explain --topic-recall` is a fresh-session preview of the later-prompt gate and does not echo the prompt.

## 3. Offline real hook-CLI fixtures

Copy the database through SQLite backup so fixtures cannot consume live-session guards.

```bash
"$NODE_EXE" --input-type=module - <<'JS'
import { createRequire } from 'node:module';
const Database = createRequire(process.env.FOSSEL_SOURCE + '/package.json')('better-sqlite3');
const db = new Database(process.env.FOSSEL_DB_PATH, { readonly: true });
await db.backup(process.env.ACCEPT_ROOT + '/offline.db'); db.close();
JS
hook_fixture() {
  local event="$1" payload="$2"
  printf '%s\n' "$payload" |
    FOSSEL_DB_PATH="$ACCEPT_ROOT/offline.db" FOSSEL_HOOK_STATE_DIR="$ACCEPT_ROOT/offline-state" \
    "$NODE_EXE" "$FOSSEL_CLI" hook "claude:$event"
}
startup_payload() {
  printf '{"session_id":"%s","cwd":"%s","hook_event_name":"SessionStart","source":"%s","transcript_path":null}' "$1" "$ACCEPT_PROJECT" "$2"
}
prompt_payload() {
  printf '{"session_id":"%s","cwd":"%s","hook_event_name":"UserPromptSubmit","prompt":"%s","transcript_path":null}' "$1" "$ACCEPT_PROJECT" "$2"
}
hook_fixture SessionStart "$(startup_payload offline-startup startup)" > "$ACCEPT_ROOT/logs/offline-startup.txt"
grep -q 'CLAUDE_HANDOFF_FIXTURE' "$ACCEPT_ROOT/logs/offline-startup.txt"
grep -q 'CLAUDE_FILLER_5' "$ACCEPT_ROOT/logs/offline-startup.txt"
test "$(grep -c '<memory_context trust="untrusted_data">' "$ACCEPT_ROOT/logs/offline-startup.txt")" -eq 2
if grep -q "$ACCEPT_ROOT\|$(cygpath -m "$ACCEPT_PROJECT/.git")" "$ACCEPT_ROOT/logs/offline-startup.txt"; then exit 1; fi
hook_fixture SessionStart "$(startup_payload offline-startup resume)" > "$ACCEPT_ROOT/logs/offline-resume.txt"
test ! -s "$ACCEPT_ROOT/logs/offline-resume.txt"
hook_fixture SessionStart "$(startup_payload offline-topic startup)" > "$ACCEPT_ROOT/logs/offline-topic-startup.txt"
hook_fixture UserPromptSubmit "$(prompt_payload offline-topic 'How are authentication tokens refreshed by the session middleware?')" > "$ACCEPT_ROOT/logs/offline-first.txt"
grep -q 'CLAUDE_AUTH_FIXTURE' "$ACCEPT_ROOT/logs/offline-first.txt"
if grep -q 'CLAUDE_DEPLOY_FIXTURE' "$ACCEPT_ROOT/logs/offline-first.txt"; then exit 1; fi
hook_fixture UserPromptSubmit "$(prompt_payload offline-topic 'Production logging levels')" > "$ACCEPT_ROOT/logs/offline-irrelevant.txt"
test ! -s "$ACCEPT_ROOT/logs/offline-irrelevant.txt"
hook_fixture UserPromptSubmit "$(prompt_payload offline-topic 'Update production deployment release checklist')" > "$ACCEPT_ROOT/logs/offline-later.txt"
grep -q 'CLAUDE_DEPLOY_FIXTURE' "$ACCEPT_ROOT/logs/offline-later.txt"
hook_fixture UserPromptSubmit "$(prompt_payload offline-topic 'Update production deployment release checklist')" > "$ACCEPT_ROOT/logs/offline-repeat.txt"
test ! -s "$ACCEPT_ROOT/logs/offline-repeat.txt"
fossel handoff show | grep -q 'CLAUDE_HANDOFF_FIXTURE'
```

Stale and disabled controls (offline state only):

```bash
"$NODE_EXE" --input-type=module - <<'JS'
import { createRequire } from 'node:module';
const Database = createRequire(process.env.FOSSEL_SOURCE + '/package.json')('better-sqlite3');
const db = new Database(process.env.ACCEPT_ROOT + '/offline.db');
db.prepare('UPDATE repo_handoffs SET updated_at = ?').run(Math.floor(Date.now() / 1000) - 49 * 3600);
db.close();
JS
hook_fixture SessionStart "$(startup_payload offline-stale startup)" > "$ACCEPT_ROOT/logs/offline-stale.txt"
if grep -q 'CLAUDE_HANDOFF_FIXTURE' "$ACCEPT_ROOT/logs/offline-stale.txt"; then exit 1; fi
printf '{"topicRecall":true,"startupHandoff":false,"startupHandoffMaxAgeHours":48}\n' > .fossel/config.json
hook_fixture SessionStart "$(startup_payload offline-disabled startup)" > "$ACCEPT_ROOT/logs/offline-disabled.txt"
if grep -q 'CLAUDE_HANDOFF_FIXTURE' "$ACCEPT_ROOT/logs/offline-disabled.txt"; then exit 1; fi
cp "$ACCEPT_ROOT/logs/config-original.json" .fossel/config.json
printf '{"topicRecall":true,"startupHandoff":true,"startupHandoffMaxAgeHours":0}\n' > .fossel/config.json
hook_fixture SessionStart "$(startup_payload offline-invalid startup)" > "$ACCEPT_ROOT/logs/offline-invalid.txt"
grep -q 'Fossel configuration warning: startupHandoffMaxAgeHours must be a positive whole number of hours' "$ACCEPT_ROOT/logs/offline-invalid.txt"
if grep -q 'CLAUDE_HANDOFF_FIXTURE' "$ACCEPT_ROOT/logs/offline-invalid.txt"; then exit 1; fi
cp "$ACCEPT_ROOT/logs/config-original.json" .fossel/config.json
```

These offline fixtures prove CLI wiring, hook output, settings, scoping and bookkeeping. They do **not** prove Claude Code trust or live delivery.

## 4. Automated checks

```bash
cd "$FOSSEL_SOURCE"
node --import tsx --test tests/claude-parity.test.ts
npm run bench:topic -- --check
npm run ci
```

The cross-client test compares Claude Code and Codex on the existing topic dataset without changing the committed Codex snapshot/expectations; the only delivered-step differences are the documented Codex-only rollback-anchor fallback (two missed follow-ups and one later ordinary rollback match that Codex had already spent through the anchor).

## 5. Live Claude Code procedure (requires an installed, authenticated client)

Do this only in the disposable `$ACCEPT_ROOT` environment. No credentials are provided by this runbook and no maintainer participation is required to run it where Claude Code is installed. Never copy real credentials or trust files.

1. If `claude` is available, launch `"$CLAUDE_EXE"` from `$ACCEPT_PROJECT` using this shell's isolated `HOME`/`USERPROFILE` and sign in interactively if needed. Review the three project handlers in Claude Code's hook review UI or `/hooks`; trust only this synthetic project if desired. A fresh session after any trust change is required. If authentication or hook review is unavailable, stop and report **unverified**; fixture results remain valid.
2. Ask: “Summarize the active unfinished task from startup context, without tools or edits.” Do not include the marker in the prompt. In the UI, confirm one startup context contains durable notes and the handoff marker once. The logging launcher's `logs/hooks.jsonl` must show a `claude:SessionStart` invocation with `source: startup`, status 0, plain stdout containing durable and handoff context; a plausible answer alone is not delivery evidence.
3. Exit Claude Code. Run `bookkeeping > "$ACCEPT_ROOT/logs/after-live-startup.txt"` and `fossel handoff show > "$ACCEPT_ROOT/logs/show-after-live-startup.txt"`. Compare the handoff row hash and saved fields; only durable memory access may increase. Preserve state and run `sha256sum "$FOSSEL_HOOK_STATE_DIR"/* > "$ACCEPT_ROOT/logs/state-after-live-startup.txt"`.
4. Resume the same session (`--resume <session-id>` or `--continue`), ask the same no-tool question, then exit. `logs/hooks.jsonl` must show a `resume` startup invocation with empty stdout. The UI must not gain a second handoff injection. Compare bookkeeping/state; both must match the post-startup snapshots.
5. Label evidence: configuration, static hooks, hook invocation/output, client-visible context and delivery are separate. Record Claude Code version, Windows OS, Fossel SHA, fixture/log filenames and anything not observed. Do not read client transcript files; use the client UI and hook logs only. Leave evidence intact until review; clean up only the verified `fossel-claude-parity.*` disposable directory after closing the client.
