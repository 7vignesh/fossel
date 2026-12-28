# LangChain and LangGraph memory integration examples

Optional examples showing external agent frameworks consuming Fossel's MCP
tools. Fossel remains a local-first memory layer, not an orchestration runtime:
the examples live outside Fossel's dependency tree and use the frameworks'
supported MCP clients against the same stdio server every other client uses.

## Files

- [`langchain-fossel-memory.mjs`](langchain-fossel-memory.mjs) — connects with
  `MCPAdapter` from `@langchain/mcp-adapters`, runs repo-scoped recall and a
  reviewed proposal through the discovered tools, and optionally hands the same
  tools to `createAgent` when you supply a model.
- [`langgraph-fossel-memory.mjs`](langgraph-fossel-memory.mjs) — builds a small
  LangGraph.js `StateGraph` whose nodes call the same Fossel MCP tools for
  recall and proposal, with no model required.
- [`langchain-fossel-common.mjs`](langchain-fossel-common.mjs) — shared stdio
  connection config and workspace-scoped tool helpers used by both examples.

Keep these files together when copying the examples elsewhere.

## Supported versions and install

Verified against the current upstream APIs at the time of writing:

- Node.js 20.10 or newer (required by `@langchain/mcp-adapters` 2.x; Fossel
  requires Node.js 20 or newer).
- `@langchain/mcp-adapters@^2.0.0` (`MCPAdapter`, `{ servers: { ... } }`,
  `listTools()`, `close()`).
- `@langchain/core@^1.2.6` and `@langchain/langgraph@^1.4.13` (peer dependencies
  documented by the adapter).
- `zod` for the current LangGraph `StateSchema` API.
- Optional agent mode only: the `langchain` package, plus your chosen model
  provider integration and credentials.

The examples are isolated from Fossel's core dependencies. Install them without
saving into Fossel's package metadata (or in an isolated copy of the examples):

```bash
npm install --no-save @langchain/mcp-adapters@^2.0.0 @langchain/core@^1.2.6 @langchain/langgraph@^1.4.13 zod
```

For agent mode, also install `langchain` and a provider package you already
use, for example:

```bash
npm install --no-save langchain @langchain/openai
```

No API keys or other credentials are required or stored by the examples. Model
mode reads only the `FOSSEL_EXAMPLE_MODEL` identifier you set and relies on the
provider's normal environment configuration; omit model mode for a fully local
flow.

## Explicit reviewed proposal flow

The examples set `FOSSEL_WORKSPACE` to the current repository and opt into the
optional proposal tool with `FOSSEL_TOOLS=core,propose_memory`. The connection
is local stdio:

```js
import { MCPAdapter } from "@langchain/mcp-adapters";

const adapter = new MCPAdapter({
  servers: {
    fossel: {
      command: "npx",
      args: ["-y", "fossel"],
      cwd: repoRoot,
      env: {
        FOSSEL_WORKSPACE: repoRoot,
        FOSSEL_TOOLS: "core,propose_memory",
      },
    },
  },
});

try {
  const tools = await adapter.listTools();
  // MCPAdapter prefixes discovered tools with the server key by default:
  // fossel_get_context, fossel_search_memory, fossel_propose_memory, ...
} finally {
  await adapter.close();
}
```

To demonstrate explicit human review, opt the target repository into the
`reviewed` write policy in its root `.fossel/config.json`:

```json
{
  "writePolicy": "reviewed"
}
```

Under `reviewed`, direct MCP writes such as `remember` are refused and
`propose_memory` queues a pending proposal. Pending proposals stay out of
recall, search and exports until a person approves them locally in
`fossel inspect`. The examples never pass a `repo` or `sourceClient` override:
the server resolves the workspace repository and client provenance itself.
Recall uses `get_context`, which defaults to the server's workspace repository;
`search_memory` without a `repo` argument searches all repositories, so the
examples intentionally do not use it for repo-scoped recall.

## Run

From the repository whose memory you want to use:

```bash
node examples/langchain-fossel-memory.mjs
node examples/langgraph-fossel-memory.mjs
```

Both default flows call the discovered MCP tools directly with no model, API
key or network call to a model provider. The server itself is local; the first
`npx -y fossel` invocation may resolve or download the package from npm unless
Fossel is already installed or cached.

Review proposals in a terminal:

```bash
npx -y fossel inspect
# proposals
# proposal <id>
# approve <id>
# reject <id>
```

After approval, run the example again (or call `get_context` through the
adapter) to see the approved memory in repo-scoped recall.

Optional model-driven LangChain agent mode uses the same tools with
`createAgent`:

```bash
FOSSEL_EXAMPLE_MODEL="<provider:model>" node examples/langchain-fossel-memory.mjs --agent
```

Choose a `provider:model` identifier supported by the model integration you
installed. Prompting, model calls and credentials are controlled by your
LangChain setup, not by Fossel. You can override the example note or query with
`FOSSEL_EXAMPLE_NOTE` and `FOSSEL_EXAMPLE_QUERY`.

## Offline/mock smoke

The repository test suite includes an offline/mock MCP smoke test:

```bash
npx tsx --test tests/langchain-integration-examples.test.ts
```

It uses a mock framework adapter over the real local Fossel stdio server,
disposable git repositories and the human `fossel inspect` CLI. It covers
repo-scoped recall, proposal queueing, pending-proposal exclusion from recall,
human approval, refusal of direct writes under `reviewed`, and isolation from a
second repository sharing the same database. It needs no model, credentials or
network. Missing optional framework packages produce install instructions and a
non-zero exit before any connection is attempted.

**Evidence limits.** The offline smoke and missing-dependency paths are fixture
evidence only. No live LangChain/LangGraph model run was performed in this
environment because the optional framework packages and an authenticated model
client were not available. The examples target the documented JavaScript APIs
above; Python LangChain's `langchain[mcp]>=1.4.0` beta and LangGraph Python can
use the same local stdio Fossel server, but no Python example or live Python run
is included here.

## Limitations

- **Optional and isolated.** LangChain/LangGraph packages are not Fossel
  dependencies and are not required for Fossel to run. The examples add no
  orchestration runtime, hosted service or automatic publishing to core.
- **Fossel stays the memory source.** Framework checkpoints, conversation state
  and framework-specific stores are separate; the examples only consume
  Fossel's MCP tools and do not replace LangGraph persistence or LangChain
  memory features.
- **Workspace-scoped recall, not database-wide policy.** The recall helper uses
  `get_context`, which defaults to the workspace repository. `search_memory`
  without a `repo` argument searches every repository, so the examples do not
  use it for scoped recall. As documented for Fossel write policies,
  `writePolicy: "reviewed"` applies to the workspace whose server process runs.
  The examples keep recall and proposals scoped to that workspace by never
  passing a `repo` or `sourceClient` override, but Fossel's read tools still
  support an explicit `repo` argument for intentional cross-repository reads; a
  `direct` workspace can still write or read other repository keys, so use
  `reviewed` or `read-only` on the checkout whose agents you want restricted.
- **Tool names.** `MCPAdapter` prefixes tool names with the server key by
  default (`fossel_search_memory`, `fossel_propose_memory`). The helpers accept
  the prefixed names and raw names; if you change the prefix settings, verify
  the discovered names before adapting the examples.
- **Human review remains local.** `propose_memory` cannot approve its own
  proposal. Approval or rejection happens through the local `fossel inspect`
  CLI, and pending proposals remain invisible to recall and exports.
- **Model mode needs your setup.** A live agent run requires user-installed
  provider packages, credentials and network access configured by that provider;
  none of that is exercised or required by the default examples or CI.

## References

- [LangChain JavaScript MCP guide](https://docs.langchain.com/oss/javascript/langchain/mcp)
- [LangChain JavaScript MCP tools](https://docs.langchain.com/oss/javascript/langchain/mcp/tools)
- [LangGraph JavaScript overview and Graph API](https://docs.langchain.com/oss/javascript/langgraph/overview)
- [Fossel repository write policy](../../README.md#repository-write-policy)
- [Fossel `inspect` CLI](../../README.md#fossel-inspect)
