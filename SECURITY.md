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
