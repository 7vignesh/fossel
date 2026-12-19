# Codex handoff save/resume acceptance (Windows Git Bash)

One combined test after the diagnostics and MCP-save PRs are integrated: save a handoff with MCP, run doctor, start a **fresh** Codex session, then resume that same session with hook state intact. Expect one startup handoff injection, none on resume, and unchanged saved handoff contents. Run the CLI version below now; substitute MCP save only after integration.

## Disposable setup

Use Windows Git Bash, installed Codex CLI, Node 20+ and the local Fossel checkout. Run separately from active Fossel/test processes: Windows locks the loaded SQLite module against `npm ci`. Start a new Bash shell so isolated environment changes disappear on exit. Do not install packages globally, reuse real credentials/trust records, or publish anything. Stop at any failure. Setup runs from the source checkout; scripts and logs stay outside the disposable project.

```bash
bash
set -e
export FOSSEL_SOURCE="$(pwd -W)"
npm ci
npm run build
export NODE_EXE="$(cygpath -m "$(command -v node.exe)")"
export CODEX_EXE="$(command -v codex)"
"$NODE_EXE" --version
"$CODEX_EXE" --version
printf 'console.log("stdin-ok")\n' | "$NODE_EXE" --input-type=module - | grep -qx stdin-ok
REAL_HOME_POSIX="$(cygpath -u "$USERPROFILE")"
ACCEPT_ROOT_POSIX="$(mktemp -d "$REAL_HOME_POSIX/fossel-handoff.XXXXXX")"
ACCEPT_ROOT="$(cygpath -m "$ACCEPT_ROOT_POSIX")"
test -n "$ACCEPT_ROOT"
test -d "$ACCEPT_ROOT"
export ACCEPT_ROOT
export ACCEPT_PROJECT="$ACCEPT_ROOT/project"
export FOSSEL_CLI="$FOSSEL_SOURCE/dist/cli.js"
export HOME="$ACCEPT_ROOT/home" USERPROFILE="$ACCEPT_ROOT/home" CODEX_HOME="$ACCEPT_ROOT/codex"
export FOSSEL_DB_PATH="$ACCEPT_ROOT/memory.db" FOSSEL_HOOK_STATE_DIR="$ACCEPT_ROOT/state"
export FOSSEL_WORKSPACE="$ACCEPT_PROJECT" FOSSEL_NO_UPDATE_NOTICE=1
unset FOSSEL_EMBEDDER_CMD FOSSEL_EMBEDDINGS FOSSEL_TOOLS GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
mkdir -p "$ACCEPT_PROJECT" "$HOME" "$CODEX_HOME" "$ACCEPT_ROOT/bin" "$ACCEPT_ROOT/logs"
printf 'fossel-handoff-acceptance\n' > "$ACCEPT_ROOT/marker"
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
fossel init --hooks --codex --no-mcp
mkdir -p .fossel
printf '{"startupHandoff":true,"startupHandoffMaxAgeHours":24}\n' > .fossel/config.json
fossel handoff save --goal 'HANDOFF-ACCEPT-WREN' --state 'Fixture saved before startup' --next 'Verify resume without another injection'
fossel handoff show > "$ACCEPT_ROOT/logs/show-before.txt"
```

`init` seeds a harmless durable memory too. Inspect `.codex/hooks.json`: every Fossel command must use this shell's local `fossel` launcher, **not** `npx` or an older published binary. No project MCP server is installed. The logging launcher records actual client hook invocations/output without changing the runner's response. Keep isolated authentication manual; do not copy real Codex auth or trust files into this fixture.

## Bookkeeping and offline proof

Define this helper in the same shell. It reads the isolated database without running retrieval; hashes identify the entire handoff row without printing the saved fields. Snapshot before and after doctor; they must match exactly. Doctor may initialize/resolve its database as usual, but this inspection must not alter handoffs or memory access.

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
grep -q 'eligibility: eligible' "$ACCEPT_ROOT/logs/doctor.txt"
grep -q 'SessionStart hook configured in project' "$ACCEPT_ROOT/logs/doctor.txt"
if grep -q HANDOFF-ACCEPT-WREN "$ACCEPT_ROOT/logs/doctor.txt"; then exit 1; fi
# Copy via SQLite backup (not a raw copy that might omit WAL rows).
"$NODE_EXE" --input-type=module - <<'JS'
import { createRequire } from 'node:module';
const Database = createRequire(process.env.FOSSEL_SOURCE + '/package.json')('better-sqlite3');
const db = new Database(process.env.FOSSEL_DB_PATH, { readonly: true });
await db.backup(process.env.ACCEPT_ROOT + '/offline.db'); db.close();
JS
hook_fixture() {
  printf '{"session_id":"offline-handoff","cwd":"%s","hook_event_name":"SessionStart","source":"%s"}\n' "$ACCEPT_PROJECT" "$1" |
    FOSSEL_DB_PATH="$ACCEPT_ROOT/offline.db" FOSSEL_HOOK_STATE_DIR="$ACCEPT_ROOT/offline-state" \
    "$NODE_EXE" "$FOSSEL_CLI" hook codex:SessionStart
}
hook_fixture startup > "$ACCEPT_ROOT/logs/offline-startup.json"
grep -q HANDOFF-ACCEPT-WREN "$ACCEPT_ROOT/logs/offline-startup.json"
hook_fixture resume > "$ACCEPT_ROOT/logs/offline-resume.json"
grep -qx '{}' "$ACCEPT_ROOT/logs/offline-resume.json"
```

This proves CLI save, doctor eligibility and separate real hook-CLI startup/resume output. It does **not** prove Codex trust or delivery. Offline DB/state are separate, so they cannot consume the live session guards.

## Fresh client startup, then resume

Commit only the disposable project's setup (`git add fixture.txt .codex .fossel`; also `AGENTS.md` if init created it), with Fixture identity as above, before launch. No edits or memory writes during this test.

1. Run `"$CODEX_EXE" --no-daemon` from `$ACCEPT_PROJECT`. Review the three local handlers in `/hooks` and trust only this synthetic project if desired; restart into a genuinely fresh session after trust changes. Isolated authentication must succeed before a live test can be claimed.
2. Ask “Summarize the active unfinished task from startup context, without tools or edits.” Do not put the marker in the question. Save the session ID. In `$ACCEPT_ROOT/logs/hooks.jsonl`, the live startup entry must have `source: startup`, status 0, and an output with one separately untrusted-framed `HANDOFF-ACCEPT-WREN` block after durable memories. Inspect Codex's own isolated session JSONL/UI: exactly one developer-context message must contain the marker. A plausible answer or hook stdout alone is not client delivery evidence. If client evidence is inaccessible, mark delivery **unverified**.
3. Exit Codex. Run `bookkeeping > "$ACCEPT_ROOT/logs/after-startup.txt"` and `fossel handoff show > "$ACCEPT_ROOT/logs/show-after-startup.txt"`; compare saved fields as below (relative age text may change). The full-row handoff hash must match before-doctor; only durable memory access may increase at startup. Preserve state. Run `sha256sum "$FOSSEL_HOOK_STATE_DIR"/codex/* > "$ACCEPT_ROOT/logs/state-after-startup.txt"`.
4. Run `"$CODEX_EXE" --no-daemon resume <session-id>` (replace the placeholder). Ask the same no-tool/no-edit question, then exit. The logging launcher must show a **resume** SessionStart invocation with `{}` output; unchanged counters alone cannot prove a silent hook ran. Codex session records must still contain only one developer-context message with the marker (history is not new injection).
5. Run the comparisons below. All must be unchanged. Report configuration, invocation, produced output and client delivery as separate evidence classes. Do not delete/reset state to force a pass.

```bash
bookkeeping > "$ACCEPT_ROOT/logs/after-resume.txt"
cmp "$ACCEPT_ROOT/logs/after-startup.txt" "$ACCEPT_ROOT/logs/after-resume.txt"
fossel handoff show > "$ACCEPT_ROOT/logs/show-after-resume.txt"
cmp <(grep -E '^(Scope:|Goal:|State:|Next:)' "$ACCEPT_ROOT/logs/show-before.txt") <(grep -E '^(Scope:|Goal:|State:|Next:)' "$ACCEPT_ROOT/logs/show-after-resume.txt")
diff <(grep handoff-sha256 "$ACCEPT_ROOT/logs/before-doctor.txt") <(grep handoff-sha256 "$ACCEPT_ROOT/logs/after-resume.txt")
sha256sum "$FOSSEL_HOOK_STATE_DIR"/codex/* > "$ACCEPT_ROOT/logs/state-after-resume.txt"
cmp "$ACCEPT_ROOT/logs/state-after-startup.txt" "$ACCEPT_ROOT/logs/state-after-resume.txt"
```

## Stale and disabled controls (fixture only)

After finishing the resume checks, deliberately age **only this disposable DB**, not a real handoff. Then doctor must report stale and a new offline startup must omit the marker; `handoff show` still returns it with `Stale: yes`.

```bash
"$NODE_EXE" --input-type=module - <<'JS'
import { createRequire } from 'node:module';
const Database = createRequire(process.env.FOSSEL_SOURCE + '/package.json')('better-sqlite3');
const db = new Database(process.env.FOSSEL_DB_PATH);
db.prepare('UPDATE repo_handoffs SET updated_at = ?').run(Math.floor(Date.now()/1000)-25*3600); db.close();
JS
bookkeeping > "$ACCEPT_ROOT/logs/stale-before.txt"
fossel doctor | tee "$ACCEPT_ROOT/logs/stale-doctor.txt"
grep -q 'eligibility: stale' "$ACCEPT_ROOT/logs/stale-doctor.txt"
fossel handoff show | grep 'Stale: yes'
printf '{"session_id":"stale-control","cwd":"%s","hook_event_name":"SessionStart","source":"startup"}\n' "$ACCEPT_PROJECT" |
  FOSSEL_HOOK_STATE_DIR="$ACCEPT_ROOT/control-state" "$NODE_EXE" "$FOSSEL_CLI" hook codex:SessionStart > "$ACCEPT_ROOT/logs/stale-startup.json"
if grep -q HANDOFF-ACCEPT-WREN "$ACCEPT_ROOT/logs/stale-startup.json"; then exit 1; fi
printf '{"startupHandoff":false,"startupHandoffMaxAgeHours":24}\n' > .fossel/config.json
fossel doctor | tee "$ACCEPT_ROOT/logs/disabled-doctor.txt"
grep -q 'eligibility: disabled' "$ACCEPT_ROOT/logs/disabled-doctor.txt"
printf '{"session_id":"disabled-control","cwd":"%s","hook_event_name":"SessionStart","source":"startup"}\n' "$ACCEPT_PROJECT" |
  FOSSEL_HOOK_STATE_DIR="$ACCEPT_ROOT/control-state" "$NODE_EXE" "$FOSSEL_CLI" hook codex:SessionStart > "$ACCEPT_ROOT/logs/disabled-startup.json"
if grep -q HANDOFF-ACCEPT-WREN "$ACCEPT_ROOT/logs/disabled-startup.json"; then exit 1; fi
bookkeeping > "$ACCEPT_ROOT/logs/control-after.txt"
diff <(grep handoff-sha256 "$ACCEPT_ROOT/logs/stale-before.txt") <(grep handoff-sha256 "$ACCEPT_ROOT/logs/control-after.txt")
```

Doctor itself must leave both handoff hash and access rows unchanged; control startups may increase only durable access. Use fresh control session IDs, not the saved live session. Leave evidence intact until review; exit this shell to restore the environment. To clean up later, verify `$ACCEPT_ROOT/marker`, confirm the printed path is the disposable `fossel-handoff.*` directory under the real home and not the source checkout or real home, then remove only that directory with the client closed.

## Combined MCP save path

Use a **new** disposable fixture. Replace only the CLI `handoff save` line with this real stdio MCP call, then continue with `handoff show` and the identical doctor/startup/resume checks. The integrated `save_handoff` accepts only `goal`, `state` and `next` and is create-only, so do not run the CLI save first. Run the SDK from the source checkout for dependency resolution, but scope the transport to the disposable project. Do not add an MCP server to Codex: it remains hooks-only so delivery is attributable to SessionStart.

```bash
(cd "$FOSSEL_SOURCE"; FOSSEL_TOOLS=core,save_handoff "$NODE_EXE" --input-type=module - <<'JS'
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const client = new Client({ name: 'handoff-acceptance', version: '1' });
const transport = new StdioClientTransport({ command: process.execPath, args: [process.env.FOSSEL_CLI],
  cwd: process.env.ACCEPT_PROJECT, env: process.env });
await client.connect(transport);
try {
  const listed = await client.listTools();
  if (!listed.tools.some(tool => tool.name === 'save_handoff')) throw new Error('save_handoff is not listed');
  const result = await client.callTool({ name: 'save_handoff', arguments: {
    goal: 'HANDOFF-ACCEPT-WREN', state: 'Fixture saved before startup', next: 'Verify resume without another injection'
  } });
  if (result.isError) throw new Error(JSON.stringify(result.content));
  console.log(result.content);
} finally { await client.close(); }
JS
)
```

## Evidence and dependency

Freshness (#255) and create-only MCP save (#259) are integrated. The CLI-based path and stale/disabled controls were verified locally with fixtures. During integration, one disposable fixture also saved through real MCP transport, confirmed doctor eligibility without record changes, observed one handoff after durable context from the real Codex startup hook CLI, and observed same-session resume `{}` with unchanged handoff, access and state. This combined result is **fixture evidence, not live client delivery**; no new live model requests were made. Reused [PR #253 live Windows evidence](https://github.com/7vignesh/fossel/pull/253#issuecomment-7868561079) used reviewed head `a060d9a`, Codex CLI 0.177.1 and `--no-daemon`: one developer message with durable and handoff markers, unchanged handoff row, resume `{}`, no second injection and unchanged access/state. That live evidence covers existing startup/resume delivery, not the integrated MCP-save path. Record build SHA, Codex version, fixture paths and log filenames for each new run, and label anything not observed as unverified.
