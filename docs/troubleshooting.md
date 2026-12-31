# Troubleshooting

Start with `fossel doctor` in the repository. It is read-only, checks the database and the project and user MCP configuration and hooks, and exits non-zero when it prints a warning. `fossel doctor --fix` applies the safe database cleanups. See the [CLI reference](cli.md#fossel-doctor) for everything it checks.

## The agent does not see the Fossel tools

- Restart the agent after `fossel init`. Clients read their MCP configuration at start-up.
- Run `fossel doctor` and check that your client is listed with a `fossel` server entry. `init` registers Claude Code, Codex CLI, Pi and Cursor when it finds their configuration, and Kiro only when the project has a `.kiro` directory or you pass `--kiro`.
- `init` never overwrites an existing `fossel` entry. If an old entry points somewhere else, edit or remove it by hand, then run `init` again.
- Clients that `init` does not configure (Claude Desktop, Windsurf, Zed, Continue, Cline) need the config from [MCP configuration by client](clients.md#mcp-configuration-by-client).
- The server needs Node.js 20 or newer. Check with `node --version`.

## Memories go to the wrong repository, or none are found

Fossel keys memories by repository: `host/path` for a checkout with a remote, `folder~<hash>` for one without. Some clients start MCP servers from your home directory instead of the project, which resolves the wrong key.

- Set `FOSSEL_WORKSPACE` to the project root in the client's MCP config. Cursor expands `${workspaceFolder}`; Claude Desktop needs an absolute path. Examples are in [clients.md](clients.md#mcp-configuration-by-client).
- `fossel explain "<query>"` shows which repository key a query resolves to and why each memory matched or did not.

## "repository root could not be verified"

Fossel refuses to read or write when it cannot tell which repository it is in, rather than guessing. The message names the cause, for example `workspace is not a readable directory` or `Git discovery failed`. Check that:

- `git` is installed and on `PATH` for the process that starts Fossel, not only in your terminal.
- the workspace path exists and you can read it.
- `GIT_DIR` or `GIT_WORK_TREE` is not set to another repository in the client's environment.

Lifecycle hooks stay silent in this case instead of failing the agent.

## Memories disappeared after upgrading to 4.0

They are still in the database. 4.0 changed how repositories are keyed, and memories saved by earlier releases stay hidden until you adopt them. `get_context` says so with a count-only notice:

```text
Fossel: 3 older memories saved by an earlier Fossel release under "acme/app" are not shown for this repository, because that key does not say which Git host or checkout they came from. Ask the user to review and adopt them with `fossel inspect legacy`.
```

Back up `~/.fossel/memory.db`, then run `fossel inspect legacy` from the repository the memories belong to. The full procedure, including rollback, is in [Upgrading to 4.0](upgrading-to-4.0.md).

## `search_memory` no longer finds memories from other repositories

Since 4.0 it searches only the current repository. Pass `allRepos: true` to search every repository on purpose. Unadopted older memories never appear in either mode.

## `remember` is refused

- `Write policy "reviewed" is active for this repository` or `Write policy "read-only" …`: the repository's `writePolicy` blocks direct agent writes. See [Repository write policy](cli.md#repository-write-policy).
- `note is too long: … (max 4000 characters)`: save one self-contained fact per note.
- `Rejected memory: …` for secrets or instruction-like text: Fossel refuses notes that look like credentials or prompt injection and never echoes them back. Rephrase the note as a plain fact.

## Hooks are slow

`fossel init --hooks` writes `npx -y fossel hook …` when `fossel` is not on `PATH`, and npx resolves the package on every event. Run `npm install -g fossel` first, then `fossel init --hooks`. Hook entries that already exist are kept, so replace the `npx -y fossel` prefix with `fossel` in the files `init` reported (for example `.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json`).

## `npm install` fails building `better-sqlite3`

Fossel uses `better-sqlite3`, which ships prebuilt binaries for common platforms and Node versions. When none matches, npm compiles it, which needs Python and a C++ toolchain (Xcode Command Line Tools on macOS, `build-essential` on Debian or Ubuntu, Visual Studio Build Tools on Windows). Using a current Node LTS release usually avoids the build.

## Still stuck

Open a [bug report](https://github.com/7vignesh/fossel/issues/new?template=bug_report.yml) with your Fossel, Node, OS and client versions and the `fossel doctor` output. Leave out memory content, prompts, paths and credentials. Report security issues privately as described in [SECURITY.md](../SECURITY.md).
