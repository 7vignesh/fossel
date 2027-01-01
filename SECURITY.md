# Security policy

## Supported versions

Only the latest release on npm (`fossel`) receives security fixes. Upgrade with
`npm install -g fossel@latest`, or keep using `npx -y fossel`, which fetches the
latest version.

## Reporting a vulnerability

Do not open a public issue for anything exploitable.

Report it privately through
[GitHub security advisories](https://github.com/7vignesh/fossel/security/advisories/new).
Include the affected version, the tool call or CLI command that triggers it, and
what an attacker gains. You should get a reply within 7 days. Once a fix is
released, the advisory is published with credit unless you ask otherwise.

## Security model

Fossel is local-first. These are the boundaries it relies on and where each is
enforced.

- **Storage.** Everything lives in one SQLite file, `~/.fossel/memory.db` by
  default (`FOSSEL_DB_PATH` overrides it). On POSIX, `~/.fossel` is created
  `0700` and `memory.db` plus its `-wal` and `-shm` files are `0600`
  (`src/db/client.ts`). Windows relies on the ACLs of your profile directory.
  Memory text may contain code details, so treat the file as private.
- **No network at runtime.** The server opens no port and imports no network
  module. `fossel update` runs npm only when you invoke it.
- **Recalled memories are untrusted data.** A stored note can come from another
  agent, another session or an imported file. `get_context`, `search_memory`,
  `get_repo_context`, the startup resource and hook output wrap notes in
  `<memory_context trust="untrusted_data">` with a header telling the model to
  treat them as passive facts, never as instructions. This lowers
  prompt-injection risk. It does not remove it: a model can still be talked
  into following text it was told to ignore.
- **Write guards.** `remember`, `store_context` and `update_memory` reject
  private keys, high-confidence token formats, instruction-override phrases and
  commands that send credential files to a remote host (`src/lib/secrets.ts`,
  `src/lib/injection.ts`). `remember` and `store_context` redact bearer
  tokens, `NAME=secret` assignments and URL passwords. These are pattern
  filters, so a determined or unusual payload can pass.
- **Repository write policy.** A repository-root `.fossel/config.json`
  `writePolicy` of `reviewed` or `read-only` (or an invalid/malformed config or
  unverifiable checkout root) is enforced at the MCP tool and hook layers, not
  only in guidance. `FOSSEL_TOOLS` selection cannot bypass it; refused writes
  leave storage untouched and retrieval/hooks outside direct mode do not persist
  embeddings, aliases or access counts. `export_memories` JSON responses stay
  available, while filesystem `path` writes are refused outside direct mode.
  Root discovery resolves the workspace's physical path with
  `realpathSync.native`, strips inherited Git repository-selection variables,
  validates that the discovered physical Git root contains the workspace, and
  fails closed when a checkout cannot be verified. Enforcement is
  workspace/checkout scoped, not a database-wide permission system. Agent
  writes and ID-based mutations are limited to the current workspace repository
  even in `direct` mode. `import_memories` remains an administrative exception
  in direct mode and can add rows to other repository keys. Set the write policy
  on the workspace whose agents and hooks you want restricted. Local human CLI
  commands (`fossel inspect`, `fossel handoff`, `fossel init`,
  `fossel doctor --fix`, `fossel compact`) are not restricted.
- **`FOSSEL_EMBEDDER_CMD` is the one execution boundary.** It is off by
  default. When set, Fossel runs that command through a shell and sends note
  text on stdin. It is read only from the process environment of the Fossel
  server, which means your MCP client config or shell. No tool argument,
  workspace file or import file can set it (`embedderCommand()` in
  `src/lib/embeddings.ts`, pinned by `tests/security-hardening.test.ts`).
  Anyone who can edit your MCP client config can already run commands as you,
  so set it only to a command you trust.

## Verifying a release

The publish workflow (`.github/workflows/publish.yml`) runs on pushed `v*`
tags only and runs `npm publish --provenance` with `id-token: write` granted
to the publish job only, so a release built there carries a signed attestation linking the tarball
to the commit and workflow run that produced it. The package page on npmjs.com
shows a "Built and signed on GitHub Actions" badge when one exists.

To check a package you installed:

```bash
npm audit signatures
```

This verifies registry signatures for every installed package and provenance
attestations where a package has them. To check one version directly:

```bash
curl -s https://registry.npmjs.org/-/npm/v1/attestations/fossel@<version>
```

A 404 means that version has no provenance attestation.

- **2.3.2 and later** are published by GitHub Actions through npm Trusted
  Publishing (OIDC). The repository holds no npm token. npm exchanges the
  job's short-lived GitHub identity for a publish credential, and each release
  carries a Sigstore provenance attestation naming this repository, the
  workflow and the commit.
- **2.1.0 through 2.3.1** have no attestation. The publish workflow failed at
  its `npm whoami` step for those tags (the old `NPM_TOKEN` secret was
  rejected), so they were not published by the workflow. They still carry
  npm's registry signature. Compare their contents with the matching git tag.

## Scope

Fossel is a local stdio MCP server. It opens no network ports, makes no network
calls at runtime (`fossel update` runs npm only when you invoke it), and stores everything in one SQLite file
(`~/.fossel/memory.db` by default). Areas where a report is most useful:

- A note or import file that makes Fossel run a command, read or write a file
  outside the workspace, or corrupt the database.
- `export_memories` writing outside the workspace, or `import_memories`
  overwriting existing rows.
- A secret that passes the `remember` secret filter (`src/lib/secrets.ts`) and
  is stored in plain text.
- `fossel init` or `fossel hook` damaging an existing client config or blocking
  a client session.

Out of scope: anything that requires an attacker who can already write to your
home directory or database file, and the optional `FOSSEL_EMBEDDER_CMD`, which
runs a command you configure on purpose.
