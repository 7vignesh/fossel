import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALL_TOOL_NAMES,
  CORE_TOOL_NAMES,
  resolveToolSelection,
  resolveToolSurface,
} from "../src/lib/tool-surface.js";

test("FOSSEL_TOOLS defaults to core, supports selective core,propose_memory and fails safe", () => {
  const core = [...CORE_TOOL_NAMES];
  const all = [...ALL_TOOL_NAMES];
  for (const raw of [undefined, "", "   ", "core", " CORE "]) {
    const selection = resolveToolSelection(raw);
    assert.equal(selection.surface, "core", String(raw));
    assert.deepEqual(selection.toolNames, core, String(raw));
    assert.equal(selection.warning, undefined);
  }
  for (const raw of ["all", " ALL "]) {
    const selection = resolveToolSelection(raw);
    assert.equal(selection.surface, "all");
    assert.deepEqual(selection.toolNames, all);
    assert.equal(selection.warning, undefined);
  }
  for (const raw of ["core,propose_memory", " CORE , PROPOSE_MEMORY "]) {
    const selection = resolveToolSelection(raw);
    assert.equal(selection.surface, "selective");
    assert.deepEqual(selection.toolNames, [...core, "propose_memory"]);
    assert.equal(selection.warning, undefined);
  }
  for (const [raw, extra] of [
    ["core,get_handoff", ["get_handoff"]],
    ["core,get_handoff,propose_memory", ["propose_memory", "get_handoff"]],
    ["core,save_handoff", ["save_handoff"]],
    ["core,save_handoff,get_handoff", ["get_handoff", "save_handoff"]],
  ] as const) {
    const selection = resolveToolSelection(raw);
    assert.equal(selection.surface, "selective", raw);
    assert.deepEqual(selection.toolNames, [...core, ...extra], raw);
    assert.equal(selection.warning, undefined, raw);
  }
  assert.equal(resolveToolSelection("core,get_handof").toolNames.includes("get_handoff"), false);
  assert.match(resolveToolSelection("core,get_handof").warning ?? "", /core,get_handoff/);
  assert.equal(resolveToolSelection("core,save_handof").toolNames.includes("save_handoff"), false);
  assert.equal(resolveToolSelection("save_handoff").toolNames.includes("save_handoff"), false, "a list without core stays on core");
  assert.equal(resolveToolSurface("all"), "all");
  assert.equal(resolveToolSurface("core,propose_memory"), "selective");
  assert.equal(resolveToolSurface("core"), "core");

  for (const raw of [
    "alll",
    "al",
    "propose_memory",
    "core,propose_memroy",
    "core,",
    "core,,propose_memory",
    "core,all",
    "core,propose_memory,unknown",
  ]) {
    const selection = resolveToolSelection(raw);
    assert.equal(selection.surface, "core", raw);
    assert.deepEqual(selection.toolNames, core, raw);
    assert.match(selection.warning ?? "", /unrecognized FOSSEL_TOOLS/, raw);
    assert.equal(selection.toolNames.includes("propose_memory"), false, raw);
  }
});
