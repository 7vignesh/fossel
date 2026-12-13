import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, lstatSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { build } from "tsup";
import { checkCommandArgs } from "../src/cli.js";
import { installHookConfigs, resolveHookCommand, type HookClient } from "../src/lib/hook-config.js";
import { createTestDb, insertMemory } from "./helpers.js";

const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"];
const ROOT = join(import.meta.dirname, "..");
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
let dir: string;
let project: string;
let home: string;
let path: string;
const codex: HookClient = "codex";
let builtDir: string;
before(async () => {
  // Keep external dependency resolution in this checkout without relying on pre-existing dist output.
  builtDir = realpathSync(mkdtempSync(join(ROOT, "node_modules", ".fossel-codex-test-")));
  writeFileSync(join(builtDir, "package.json"), '{"type":"module"}');
  await build({ entry: [join(ROOT, "src", "cli.ts").replace(/\\/g, "/")], outDir: builtDir, format: ["esm"], target: "node20", splitting: false, config: false, silent: true });
}, { timeout: 120_000 });
after(() => { if (builtDir) rmSync(builtDir, { recursive: true, force: true }); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-install-"));
  project = join(dir, "project with spaces ü");
  home = join(dir, "home");
  mkdirSync(project); mkdirSync(home);
  path = join(project, ".codex", "hooks.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function install(command = "fossel", clients = [codex], global = false, env: NodeJS.ProcessEnv = {}) {
  return installHookConfigs({ cwd: project, homeDir: home, clients, command, global, env });
}
const handler = (event: string, command = "fossel") => ({ type: "command", command: `${command} hook codex:${event}` });
const fresh = () => ({ hooks: Object.fromEntries(EVENTS.map((event) => [event, [{ hooks: [handler(event)] }]])) });
function put(value: unknown, target = path) { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, JSON.stringify(value)); }
function cli(args: string[], env: NodeJS.ProcessEnv = {}, built = false, input?: string) {
  return spawnSync(process.execPath, [...(built ? [join(builtDir, "cli.js")] : [tsx, join(ROOT, "src", "cli.ts")]), ...args], {
    cwd: project, encoding: "utf8", input,
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
      FOSSEL_DB_PATH: join(dir, "db", "memory.db"), FOSSEL_HOOK_STATE_DIR: join(dir, "state"),
      FOSSEL_NO_UPDATE_NOTICE: "1", FOSSEL_WORKSPACE: project, ...env },
  });
}

test("Codex flag validation is opt-in and additive, and rejects unrelated commands before writes", { timeout: 120_000 }, () => {
  for (const flags of [
    ["--hooks", "--codex"], ["--hooks", "--codex", "--global", "--no-mcp"],
    ["--hooks", "--claude", "--cursor", "--kiro", "--codex", "--codex"],
  ]) assert.equal(checkCommandArgs("init", flags).ok, true, flags.join(" "));
  const missing = checkCommandArgs("init", ["--codex"]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.message, /require.*--hooks/);
  for (const command of ["doctor", "stats", "compact", "explain", "inspect", "hook", "update"]) {
    assert.equal(checkCommandArgs(command, ["--codex"]).ok, false);
  }
  const r = cli(["init", "--codex", "--no-mcp"]);
  assert.equal(r.status, 1); assert.equal(r.stdout, "");
  assert.deepEqual(readdirSync(project), []);
  assert.equal(existsSync(join(dir, "db")), false);
  assert.deepEqual(readdirSync(home), []);
});

test("Default hook clients remain unchanged and existing single-client filters still work", () => {
  const result = installHookConfigs({ cwd: project, homeDir: home, command: "fossel" });
  assert.equal(result.written.length, 3);
  assert.equal(existsSync(path), false);
  for (const [client, relative] of [["claude", ".claude/settings.json"], ["cursor", ".cursor/hooks.json"], ["kiro", ".kiro/hooks/fossel.json"]] as const) {
    const cwd = join(dir, client); mkdirSync(cwd);
    const one = installHookConfigs({ cwd, homeDir: home, command: "fossel", clients: [client] });
    assert.deepEqual(one.written, [join(cwd, relative)]);
    assert.equal(existsSync(join(cwd, ".codex")), false);
  }
});

test("Codex fresh project install adds exactly three synchronous unrestricted handlers", () => {
  const result = install();
  assert.deepEqual(result.written, [path]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), fresh());
  assert.equal(existsSync(join(home, ".codex")), false);
  assert.equal(existsSync(join(project, ".claude")), false);
  assert.deepEqual(install().written, []);
  assert.equal(readdirSync(dirname(path)).length, 1);
});

test("Codex global paths honor CODEX_HOME and never modify project hooks", () => {
  put({ description: "project untouched" }); const before = readFileSync(path, "utf8");
  const custom = join(dir, "custom home ü with spaces");
  assert.deepEqual(install("fossel", [codex], true, { CODEX_HOME: custom }).written, [join(custom, "hooks.json")]);
  assert.deepEqual(JSON.parse(readFileSync(join(custom, "hooks.json"), "utf8")), fresh());
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(install("fossel", [codex], true).written, [join(home, ".codex", "hooks.json")]);
  const globalBefore = readFileSync(join(custom, "hooks.json"), "utf8");
  install("fossel", [codex], false, { CODEX_HOME: custom });
  assert.equal(readFileSync(join(custom, "hooks.json"), "utf8"), globalBefore);
});

test("Codex merge preserves unrelated keys, matchers, metadata, order and inline TOML", () => {
  const unrelated = { matcher: "startup", description: "custom", hooks: [{ type: "command", command: "custom-check", timeout: 17, description: "keep", commandWindows: "custom-check.cmd" }] };
  const initial = { description: "keep top-level", custom: { enabled: true }, hooks: { SessionStart: [unrelated], PostToolUse: [{ hooks: [{ type: "command", command: "custom-other" }, { type: "mcp_tool", server: "synthetic", tool: "check", input: { marker: "keep" } }] }] } };
  put(initial);
  const toml = join(project, ".codex", "config.toml");
  writeFileSync(toml, '[mcp_servers.fossel]\ncommand="custom"\n[[hooks.Stop]]\nmatcher="*"\n');
  const rawToml = readFileSync(toml, "utf8");
  install();
  const next = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(next.description, initial.description); assert.deepEqual(next.custom, initial.custom);
  assert.deepEqual(next.hooks.SessionStart[0], unrelated);
  assert.deepEqual(next.hooks.PostToolUse, initial.hooks.PostToolUse);
  assert.equal(next.hooks.SessionStart.length, 2);
  assert.equal(readFileSync(toml, "utf8"), rawToml);
});

test("Codex complete and partial installs recognize PATH/npx forms without rewriting custom bytes", () => {
  const value = fresh();
  value.hooks.SessionStart[0] = { matcher: "*", hooks: [handler("SessionStart", "npx -y fossel")] } as any;
  value.hooks.Stop[0].hooks[0] = { ...handler("Stop", "fossel.cmd"), timeout: 42, commandWindows: "npx.cmd -y fossel hook codex:Stop" } as any;
  const raw = `\r\n${JSON.stringify(value, null, "\t")}\r\n`;
  mkdirSync(dirname(path)); writeFileSync(path, raw);
  assert.deepEqual(install("npx -y fossel").written, []);
  assert.equal(readFileSync(path, "utf8"), raw);
  delete (value.hooks as any).UserPromptSubmit; put(value);
  install("npx -y fossel");
  const next = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(next.hooks.SessionStart, value.hooks.SessionStart);
  assert.deepEqual(next.hooks.Stop, value.hooks.Stop);
  assert.deepEqual(next.hooks.UserPromptSubmit, [{ hooks: [handler("UserPromptSubmit", "npx -y fossel")] }]);
  const complete = readFileSync(path, "utf8");
  assert.deepEqual(install("fossel").written, []); assert.equal(readFileSync(path, "utf8"), complete);
});

test("Codex does not mistake other clients, other events or similar custom words for its handler", () => {
  const before = [
    { hooks: [{ type: "command", command: "fossel hook claude:SessionStart" }] },
    { hooks: [{ type: "command", command: "custom-fossel-check" }] },
    { hooks: [{ type: "command", command: "printf 'fossel is useful'" }] },
  ];
  put({ hooks: { SessionStart: before } });
  install();
  const groups = JSON.parse(readFileSync(path, "utf8")).hooks.SessionStart;
  assert.deepEqual(groups.slice(0, 3), before); assert.equal(groups.length, 4);
});

test("Codex skips ambiguous, duplicate, restricted or asynchronous matching registrations atomically", () => {
  for (const value of [
    { hooks: { SessionStart: [{ matcher: "startup", hooks: [handler("SessionStart")] }] } },
    { hooks: { SessionStart: [{ hooks: [{ ...handler("SessionStart"), async: true }] }] } },
    { hooks: { SessionStart: [{ hooks: [handler("SessionStart"), handler("SessionStart")] }] } },
    { hooks: { UserPromptSubmit: [{ hooks: [handler("Stop")] }] } },
    { hooks: { SessionStart: [{ hooks: [{ ...handler("SessionStart"), command: "fossel hook codex:SessionStart && custom" }] }] } },
    { hooks: { Stop: [{ hooks: [{ ...handler("Stop"), commandWindows: "custom-stop" }] }] } },
    { hooks: { SessionStart: [{ hooks: [{ type: "command", command: '"fossel" hook codex:SessionStart && custom' }] }] } },
    { hooks: { SessionStart: [{ hooks: [{ type: "command", command: 'node "/custom/fossel/dist/cli.js" hook codex:SessionStart' }] }] } },
  ]) {
    put(value); const before = readFileSync(path, "utf8");
    const r = install(); assert.deepEqual(r.written, []);
    assert.ok(r.warnings.some(w=>w.includes(path) && /review|resolve/i.test(w)), JSON.stringify(value));
    assert.equal(readFileSync(path, "utf8"), before);
  }
});

test("Codex malformed or incompatible configuration is never partially replaced", () => {
  mkdirSync(dirname(path));
  for (const raw of ["", "not json", "null", "[]", '{"hooks":[]}', '{"hooks":{"Stop":{}}}', '{"hooks":{"Stop":[null]}}', '{"hooks":{"SessionStart":[{"matcher":42,"hooks":[]}]}}', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":42}]}]}}']) {
    writeFileSync(path, raw); const r=install();
    assert.deepEqual(r.written, []); assert.ok(r.warnings.length>0, raw); assert.equal(readFileSync(path,"utf8"),raw);
    assert.deepEqual(readdirSync(dirname(path)),["hooks.json"]);
  }
  rmSync(path); mkdirSync(path);
  assert.deepEqual(install().written, []); assert.ok(statSync(path).isDirectory());
});

test("Codex atomic write failures retain original bytes and clean temporary files", (t) => {
  put({ description: "original" }); const original=readFileSync(path,"utf8");
  t.mock.method(fs,"renameSync",()=>{throw new Error("synthetic rename denied");}); syncBuiltinESMExports();
  try { const r=install();assert.deepEqual(r.written,[]);assert.ok(r.warnings.length);assert.equal(readFileSync(path,"utf8"),original);assert.deepEqual(readdirSync(dirname(path)),["hooks.json"]); }
  finally { t.mock.restoreAll();syncBuiltinESMExports(); }
  const write=fs.writeFileSync;
  t.mock.method(fs,"writeFileSync",(...args:Parameters<typeof fs.writeFileSync>)=>{
    if(String(args[0]).includes(".tmp")){Reflect.apply(write,fs,args);throw new Error("synthetic partial write");}
    return Reflect.apply(write,fs,args);
  }); syncBuiltinESMExports();
  try {const r=install();assert.deepEqual(r.written,[]);assert.equal(readFileSync(path,"utf8"),original);assert.deepEqual(readdirSync(dirname(path)),["hooks.json"]);}
  finally{t.mock.restoreAll();syncBuiltinESMExports();}
  install(); assert.ok(JSON.parse(readFileSync(path,"utf8")).hooks.Stop);
});

test("Codex permission/read failures are isolated from other client installation", (t) => {
  put({ description: "original" }); const before=readFileSync(path,"utf8");
  const read=fs.readFileSync;
  t.mock.method(fs,"readFileSync",(...args:Parameters<typeof fs.readFileSync>)=>{if(String(args[0])===path)throw new Error("synthetic unreadable file");return Reflect.apply(read,fs,args);});syncBuiltinESMExports();
  try {const r=install("fossel",[codex,"claude"]);assert.deepEqual(r.written,[join(project,".claude","settings.json")]);assert.ok(r.warnings.length);}
  finally{t.mock.restoreAll();syncBuiltinESMExports();}
  assert.equal(readFileSync(path,"utf8"),before);
  const access=fs.accessSync;
  t.mock.method(fs,"accessSync",(...args:Parameters<typeof fs.accessSync>)=>{
    if(String(args[0])===path)throw new Error("synthetic unwritable file");
    return Reflect.apply(access,fs,args);
  });syncBuiltinESMExports();
  try {const r=install();assert.deepEqual(r.written,[]);assert.ok(r.warnings.length);assert.equal(readFileSync(path,"utf8"),before);}
  finally{t.mock.restoreAll();syncBuiltinESMExports();}
  if(process.platform!=="win32" && process.getuid?.()!==0){chmodSync(path,0o640);install();assert.equal(statSync(path).mode&0o777,0o640);}
});

test("Codex command resolution preserves PATH preference and fallback without executing hooks", (t) => {
  let found=true;let checks=0;
  t.mock.method(childProcess,"spawnSync",(...args:Parameters<typeof spawnSync>)=>{
    assert.ok(args[0]==="where"||args[0]==="which");assert.deepEqual(args[1],["fossel"]);checks++;
    return {status:found?0:1,stdout:"",stderr:""};
  });syncBuiltinESMExports();
  try {
    assert.deepEqual(resolveHookCommand({}),{command:"fossel",usedNpx:false});
    found=false; assert.deepEqual(resolveHookCommand({}),{command:"npx -y fossel",usedNpx:true});
    const r=installHookConfigs({cwd:project,homeDir:home,clients:[codex],env:{}});
    assert.equal(r.usedNpx,true);assert.ok(r.warnings.some(w=>/runtime|version/i.test(w)));
    assert.equal(JSON.parse(readFileSync(path,"utf8")).hooks.Stop[0].hooks[0].command,"npx -y fossel hook codex:Stop");
    assert.equal(checks,3);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test("Actual init installs opt-in Codex hooks, supports mixed/global/no-MCP flags and preserves defaults", {timeout:180_000}, () => {
  const r=cli(["init","--hooks","--codex","--codex","--no-mcp"]);assert.equal(r.status,0,r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path,"utf8")).hooks && Object.keys(JSON.parse(readFileSync(path,"utf8")).hooks),EVENTS);
  assert.match(r.stdout,/\/hooks/);assert.match(r.stdout,/trust|review/);assert.match(r.stdout,/duplicate|scope/);
  assert.equal(existsSync(join(project,".codex","config.toml")),false);
  const bytes=readFileSync(path,"utf8");const rerun=cli(["init","--hooks","--codex","--no-mcp"]);assert.equal(rerun.status,0,rerun.stderr);assert.equal(readFileSync(path,"utf8"),bytes);
  const mixed=cli(["init","--hooks","--claude","--cursor","--kiro","--codex","--no-mcp"]);assert.equal(mixed.status,0,mixed.stderr);
  for(const p of [".claude/settings.json",".cursor/hooks.json",".kiro/hooks/fossel.json"])assert.ok(existsSync(join(project,p)));
  const custom=join(dir,"custom CODEX HOME ü");const global=cli(["init","--hooks","--codex","--global","--no-mcp"],{CODEX_HOME:custom});assert.equal(global.status,0,global.stderr);
  assert.ok(existsSync(join(custom,"hooks.json")));assert.equal(readFileSync(path,"utf8"),bytes);
  const untouched=cli(["init","--no-mcp"],{CODEX_HOME:join(dir,"new codex home")});
  assert.equal(untouched.status,0,untouched.stderr);
  assert.equal(existsSync(join(dir,"new codex home")),false);
  const plain=join(dir,"plain");mkdirSync(plain);
  const defaults=spawnSync(process.execPath,[tsx,join(ROOT,"src","cli.ts"),"init","--hooks","--no-mcp"],{cwd:plain,encoding:"utf8",env:{...process.env,HOME:home,USERPROFILE:home,CODEX_HOME:custom,FOSSEL_DB_PATH:join(dir,"default.db"),FOSSEL_NO_UPDATE_NOTICE:"1"}});
  assert.equal(defaults.status,0,defaults.stderr);assert.equal(existsSync(join(plain,".codex")),false);
});

test("Codex hook filter does not restrict independent MCP detection or rewrite inline hooks", {timeout:120_000}, () => {
  mkdirSync(join(project,".cursor"));mkdirSync(join(project,".codex"));
  const toml='[mcp_servers.fossel]\ncommand="custom-existing"\n[[hooks.Stop]]\nmatcher="*"\n';
  writeFileSync(join(project,".codex","config.toml"),toml);
  const r=cli(["init","--hooks","--codex"]);assert.equal(r.status,0,r.stderr);
  assert.ok(existsSync(join(project,".cursor","mcp.json")));assert.ok(existsSync(path));
  assert.equal(existsSync(join(project,".cursor","hooks.json")),false);
  assert.equal(readFileSync(join(project,".codex","config.toml"),"utf8"),toml);
});

test("Locally built CLI executes exactly the registered Codex events without npx downloads or trust writes", {timeout:120_000}, () => {
  install(); const config=JSON.parse(readFileSync(path,"utf8"));
  const t=createTestDb();
  try {
    insertMemory(t.db,project.split(/[\\/]/).at(-1)!,"Harmless synthetic installer verification",{updatedAt:1});
    for(const event of EVENTS){
      assert.equal(config.hooks[event][0].hooks[0].command,`fossel hook codex:${event}`);
      const p={session_id:"local-built",cwd:project,hook_event_name:event,source:"startup",turn_id:"turn",prompt:"thanks",stop_hook_active:false};
      const r=cli(["hook",`codex:${event}`],{FOSSEL_DB_PATH:t.path},true,JSON.stringify(p));assert.equal(r.status,0,r.stderr);
      const value=JSON.parse(r.stdout);if(event==="SessionStart")assert.match(value.hookSpecificOutput.additionalContext,/Harmless synthetic/);else assert.deepEqual(value,{});
    }
    assert.deepEqual(readdirSync(home),[]);assert.equal(existsSync(join(project,".codex","config.toml")),false);
  }finally{t.cleanup();}
});

test("Registered PATH commands launch through the native hook shell without MCP wrappers", {timeout:120_000}, () => {
  install();
  const bin=join(dir,"local bin ü");mkdirSync(bin);
  if(process.platform==="win32") {
    writeFileSync(join(bin,"fossel.cmd"),`@"${process.execPath}" "${join(builtDir,"cli.js")}" %*\r\n`);
  } else {
    const shim=join(bin,"fossel");
    writeFileSync(shim,`#!/bin/sh\nexec "${process.execPath}" "${join(builtDir,"cli.js")}" "$@"\n`);
    chmodSync(shim,0o755);
  }
  const config=JSON.parse(readFileSync(path,"utf8"));
  const env={...process.env,PATH:`${bin}${process.platform==="win32"?";":":"}${process.env.PATH}`,HOME:home,USERPROFILE:home,CODEX_HOME:join(home,".codex"),FOSSEL_DB_PATH:join(dir,"shell.db"),FOSSEL_HOOK_STATE_DIR:join(dir,"shell-state"),FOSSEL_NO_UPDATE_NOTICE:"1"};
  for(const event of EVENTS){
    const h=config.hooks[event][0].hooks[0];
    assert.equal(h.commandWindows,undefined,"default Codex shell can execute the PATH shim");
    assert.equal(h.async,undefined,"command runs synchronously by default");
    const input={session_id:"native-shell",cwd:project,hook_event_name:event,source:"startup",turn_id:"turn",prompt:"thanks",stop_hook_active:false};
    const r=spawnSync(h.command,{cwd:project,shell:true,encoding:"utf8",input:JSON.stringify(input),env});
    assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,"");assert.doesNotThrow(()=>JSON.parse(r.stdout));
  }
  assert.deepEqual(readdirSync(home),[]);
});

test("Codex equivalent literal commands are recognized without duplicate registration or byte rewrites", () => {
  const variants = [
    (event: string) => `fossel hook "codex:${event}"`,
    (event: string) => `fossel hook Codex:${event}`,
    (event: string) => `"fossel" "hook" "cOdEx:${event}"`,
    (event: string) => `  fossel\t hook   "Codex:${event}"  `,
    (event: string) => `npx -y fossel "hook" "CODEX:${event}"`,
    (event: string) => `"npx.cmd" --yes fossel@latest hook "codex:${event}"`,
    (event: string) => `fossel.cmd hook "codex:${event}"`,
    ...(process.platform === "win32" ? [] : [(event: string) => `'fossel' 'hook' 'Codex:${event}'`]),
  ];
  for (const make of variants) {
    const complete = { hooks: Object.fromEntries(EVENTS.map(event => [event, [{ hooks: [{ type: "command", command: make(event) }] }]])) };
    mkdirSync(dirname(path), { recursive: true });
    const raw = `${JSON.stringify(complete, null, "\t")}\r\n`; writeFileSync(path, raw);
    assert.deepEqual(install().written, [], make("Stop"));
    assert.equal(readFileSync(path, "utf8"), raw, "complete representations are byte-identical");
    put({ hooks: { SessionStart: complete.hooks.SessionStart } });
    install();
    const next = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(next.hooks.SessionStart, complete.hooks.SessionStart);
    assert.equal(next.hooks.SessionStart.length, 1);
    assert.equal(next.hooks.UserPromptSubmit.length, 1);
    assert.equal(next.hooks.Stop.length, 1);
  }
  put({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: 'fossel hook "Codex:UserPromptSubmit"', commandWindows: 'fossel.cmd hook "codex:UserPromptSubmit"' }] }] } });
  install(); assert.equal(JSON.parse(readFileSync(path, "utf8")).hooks.UserPromptSubmit.length, 1);
});

test("Codex quoted platform conflicts and ambiguous wrappers remain untouched", () => {
  const commands = [
    { command: "custom-wrapper", commandWindows: 'fossel.cmd hook "codex:UserPromptSubmit"' },
    { command: 'fossel hook "codex:UserPromptSubmit"', commandWindows: 'fossel.cmd hook "Codex:Stop"' },
    { command: 'node custom.js && fossel "hook" "Codex:UserPromptSubmit"' },
    { command: 'fossel hook "codex:userpromptsubmit"' },
    ...(process.platform === "win32" ? [{ command: "fossel 'hook' 'codex:UserPromptSubmit'" }] : []),
  ];
  for (const command of commands) {
    put({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", ...command }] }] } });
    const raw = readFileSync(path, "utf8"); const result = install();
    assert.deepEqual(result.written, []);
    assert.ok(result.warnings.some(w => /Review and resolve/.test(w)));
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  const unrelated = [{ hooks: [{ type: "command", command: 'fossel hook "claude:SessionStart"' }] }, { hooks: [{ type: "command", command: "echo custom-fossel-message" }] }];
  put({ hooks: { SessionStart: unrelated } }); install();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).hooks.SessionStart.slice(0, 2), unrelated);
});

test("Codex rejects incompatible known metadata across the whole file without partial changes", () => {
  const invalid = [
    { statusMessage: 42 }, { statusMessage: {} },
    { additionalContextLimit: "many" }, { additionalContextLimit: -1 }, { additionalContextLimit: 1.5 },
    { timeout: 1.5 }, { timeout: "30" }, { timeout: -1 }, { async: "yes" },
    { commandWindows: 42 }, { onFailure: "ignore" }, { onFailure: {} },
    { type: "mcp_tool", server: "server", tool: "tool", input: [], command: undefined },
    { type: "mcp_tool", server: 42, tool: "tool", command: undefined },
    { type: "mcp_tool", server: "server", tool: "tool", additionalContextLimit: 10001, command: undefined },
    { type: "mcp_tool", server: "server", tool: "tool", additionalContextLimit: 0, command: undefined },
  ];
  for (const fields of invalid) {
    put({ hooks: { SessionStart: [{ hooks: [handler("SessionStart")] }], Stop: [{ hooks: [{ type: "command", command: "custom", ...fields }] }] } });
    const raw = readFileSync(path, "utf8"); const r = install();
    assert.deepEqual(r.written, [], JSON.stringify(fields));
    assert.ok(r.warnings.length > 0, JSON.stringify(fields));
    assert.equal(readFileSync(path, "utf8"), raw);
  }
});

test("Codex preserves valid integer boundaries, failure policies and unknown metadata", () => {
  const handlers = [
    { type: "command", command: "custom-command", statusMessage: "working", additionalContextLimit: 0, timeout: 0, async: false, onFailure: "continue", customMetadata: { keep: 42 } },
    { type: "command", command: "custom-other", statusMessage: "", additionalContextLimit: 20000, timeout: 1, onFailure: "block", commandWindows: "custom-other.cmd" },
    { type: "mcp_tool", server: "synthetic", tool: "check", input: { marker: "keep" }, timeout: 0, additionalContextLimit: 1, statusMessage: "checking", onFailure: "continue", extra: ["keep"] },
    { type: "mcp_tool", server: "synthetic", tool: "other", additionalContextLimit: 10000, timeout: 10, onFailure: "block" },
  ];
  put({ description: "metadata", hooks: { PostToolUse: [{ matcher: "", hooks: handlers }] } });
  const r = install(); assert.deepEqual(r.written, [path]); assert.deepEqual(r.warnings, []);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).hooks.PostToolUse[0].hooks, handlers);
});

test("Codex preserves existing and dangling symlink entries instead of replacing them", (t) => {
  mkdirSync(dirname(path));
  const file = join(dir, "target.json"); writeFileSync(file, '{"description":"target"}');
  const folder = join(dir, "target-directory"); mkdirSync(folder);
  const missing = join(dir, "never-created.json");
  for (const [target, type] of [[missing, "file"], [file, "file"], [folder, "dir"]] as const) {
    try { symlinkSync(target, path, type); } catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        t.skip("Windows file symlink creation is not permitted in this environment"); return;
      }
      throw error;
    }
    const link = readlinkSync(path); const r = install();
    assert.deepEqual(r.written, [], `target ${type}`); assert.ok(r.warnings.length);
    assert.ok(lstatSync(path).isSymbolicLink()); assert.equal(readlinkSync(path), link);
    assert.equal(readFileSync(file, "utf8"), '{"description":"target"}');
    assert.equal(existsSync(missing), false);
    assert.deepEqual(readdirSync(dirname(path)), ["hooks.json"]);
    fs.unlinkSync(path);
  }
});

test("Codex inspection failure is not interpreted as an absent configuration", (t) => {
  const stat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    if (String(args[0]) === path) throw Object.assign(new Error("synthetic inspection denied"), { code: "EACCES" });
    return Reflect.apply(stat, fs, args);
  }); syncBuiltinESMExports();
  try {
    const r = install(); assert.deepEqual(r.written, []); assert.ok(r.warnings.length);
    assert.equal(existsSync(path), false);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("Codex permission-restoration failure preserves original bytes and cleans its temp file", (t) => {
  put({ description: "original" }); const raw = readFileSync(path, "utf8");
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (...args: Parameters<typeof fs.chmodSync>) => {
    if (String(args[0]).endsWith(".tmp")) throw new Error("synthetic mode restoration denied");
    return Reflect.apply(chmod, fs, args);
  }); syncBuiltinESMExports();
  try {
    const r = install(); assert.deepEqual(r.written, []); assert.ok(r.warnings.length);
    assert.equal(readFileSync(path, "utf8"), raw);
    assert.deepEqual(readdirSync(dirname(path)), ["hooks.json"]);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("Codex atomic replacement preserves POSIX modes despite subprocess umask", { skip: process.platform === "win32" }, () => {
  const isolatedEnv = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex") };
  const installScript = `import { installHookConfigs } from ${JSON.stringify(join(ROOT, "src/lib/hook-config.ts"))}; const r=installHookConfigs({cwd:process.cwd(),clients:["codex"],command:"fossel"}); if(r.warnings.length) throw new Error(r.warnings.join(";"));`;
  for (const mode of [0o600, 0o644, 0o664, 0o640]) {
    put({ description: "keep" }); chmodSync(path, mode);
    const mask = mode === 0o640 ? 0o077 : 0o022;
    const script = `import { writeFileSync, statSync, unlinkSync } from "node:fs"; process.umask(${mask}); writeFileSync("old-mode-probe", "", {mode:${mode}}); console.log(statSync("old-mode-probe").mode & 0o777); unlinkSync("old-mode-probe"); ${installScript}`;
    const r = spawnSync(process.execPath, [tsx, "--eval", script], { cwd: project, env: isolatedEnv, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(Number(r.stdout.trim()), mode & ~mask, "the prior temp-file creation method is modified by umask");
    assert.equal(statSync(path).mode & 0o777, mode, "the corrected installer explicitly restores the original mode");
  }
  rmSync(path);
  const freshResult = spawnSync(process.execPath, [tsx, "--eval", `process.umask(0o077); ${installScript}`], { cwd: project, env: isolatedEnv, encoding: "utf8" });
  assert.equal(freshResult.status, 0, freshResult.stderr);
  assert.equal(statSync(path).mode & 0o777, 0o600, "fresh configuration remains private");
});
