/**
 * One-click install and "Ask an assistant" links, generated in one place.
 *
 *   node scripts/install-links.mjs     print every link
 *
 * README.md and index.html embed these URLs verbatim, and
 * tests/install-links.test.ts fails if either drifts from what this module
 * produces, so a changed server entry cannot leave a stale link behind.
 *
 * GitHub strips non-http links from rendered Markdown, so each deep link has
 * an https redirect form (cursor.com/install-mcp, vscode.dev/redirect) that
 * opens the cursor:// or vscode: URL in the app.
 */

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const SERVER_NAME = "fossel";
export const SERVER_ENTRY = { command: "npx", args: ["-y", "fossel"] };
/** Cursor sometimes starts servers from the home directory; pin the
 * workspace, matching the snippet `fossel init` prints. */
export const CURSOR_ENTRY = { ...SERVER_ENTRY, env: { FOSSEL_WORKSPACE: "${workspaceFolder}" } };
export const LLMS_TXT_URL = "https://fossel.app/llms.txt";

/** cursor://anysphere.cursor-deeplink/mcp/install?name=..&config=<base64 JSON> */
export function cursorDeepLink() {
  const config = Buffer.from(JSON.stringify(CURSOR_ENTRY)).toString("base64");
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${SERVER_NAME}&config=${encodeURIComponent(config)}`;
}

export function cursorWebLink() {
  return cursorDeepLink().replace("cursor://anysphere.cursor-deeplink/mcp/install", "https://cursor.com/install-mcp");
}

/** vscode:mcp/install?<URI-encoded JSON with name> */
export function vscodeDeepLink() {
  return `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: SERVER_NAME, ...SERVER_ENTRY }))}`;
}

export function vscodeWebLink() {
  return `https://vscode.dev/redirect?url=${encodeURIComponent(vscodeDeepLink())}`;
}

/** The one prompt that sets Fossel up from inside any coding agent. */
export const SETUP_PROMPT =
  `Set up Fossel (local-first MCP memory) for this repo. Read ${LLMS_TXT_URL}, ` +
  "then run `npx -y fossel init` in the repo root, restart this session so the fossel MCP server loads, " +
  "and call get_context to confirm it works.";

export const ASK_PROMPT =
  `Read ${LLMS_TXT_URL} and explain what Fossel is, how it stores memory locally, ` +
  "and how to set it up for my coding agent.";

export function askClaudeLink() {
  return `https://claude.ai/new?q=${encodeURIComponent(ASK_PROMPT)}`;
}

export function askChatGptLink() {
  return `https://chatgpt.com/?q=${encodeURIComponent(ASK_PROMPT)}`;
}

export function allLinks() {
  return {
    cursorDeepLink: cursorDeepLink(),
    cursorWebLink: cursorWebLink(),
    vscodeDeepLink: vscodeDeepLink(),
    vscodeWebLink: vscodeWebLink(),
    askClaudeLink: askClaudeLink(),
    askChatGptLink: askChatGptLink(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [name, url] of Object.entries(allLinks())) console.log(`${name}\n  ${url}`);
}
