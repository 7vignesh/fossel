# Upgrading to Fossel 4.0

4.0 changes how Fossel identifies a repository and what `search_memory` searches by default. Memories saved by 3.5.0 or earlier are kept, but stay hidden until you adopt them. Read this before upgrading. The release notes are in [CHANGELOG.md](../CHANGELOG.md).

## Before you upgrade

1. Back up the database: with no agent or Fossel server running, copy `~/.fossel/memory.db` (or your `FOSSEL_DB_PATH` file) together with any `memory.db-wal` and `memory.db-shm` beside it. Or run `export_memories` (it does not include embeddings; they are rebuilt on import).
2. Upgrade: `fossel update`, or use `npx -y fossel@latest`. Restart your agents.
3. In each repository, run `fossel inspect legacy` and adopt the older keys that belong to it (below).

## `search_memory` scope

`search_memory` without `repo` now searches the current workspace repository only, the same scope as `get_context`. Pass `allRepos: true` to search every current repository on purpose; memories under older keys are never included until adopted, and `repo` together with `allRepos` is refused. Agents or scripts that relied on the old all-repository default must pass `allRepos: true`.

## Repository identity

Fossel resolves one key per repository, in this order:

1. `git remote get-url origin` → `host[:port]/path`, for example `github.com/acme/app`, `gitlab.com/group/sub/project` or `git.internal.example:2222/acme/app`. Separate clones of the same remote share memories. The same `owner/repo` on two hosts gets two keys.
2. No usable remote (none, a local path or `file://` remote, or a URL Fossel cannot read as a host and path) → `folder~<12 hex>`, a hash of the **physical repository**: the Git common directory inside Git (so every subdirectory and linked `git worktree` of one clone shares it), or the directory itself outside Git. This is the identity handoffs already use.

Spellings of one remote normalize to one key: HTTPS and HTTP, `git@host:path` and `ssh://`, `git+ssh://` and `git://`; credentials and user names are dropped, the host is lowercased, a scheme's default port (22, 80, 443, 9418) and a trailing `.git` are removed. A non-default port, the host itself and the case of the repository path are kept, because they can name different repositories. Paths with `..`, empty segments, query strings or control characters are not used as identities.

Two unrelated repositories that happen to share a folder name or an `owner/repo` path therefore get different keys. If Git cannot verify a checkout (Git missing, unsafe ownership), Fossel does not guess: MCP reads and writes report that the identity could not be verified, and hooks stay silent.

**Explicit `repo` arguments.** Host-qualified keys (`github.com/acme/app`) and `name~hash` keys are used as given. A name without a host (`acme/app`, `app`, `work-api`) means this workspace only when it equals the workspace's repository path, repository name or folder name, so `repo: "acme/app"` keeps working inside that checkout. Any other such name that holds older rows is refused (see below). Nothing is aliased by name similarity, and aliases that point at an older key are ignored.

**Moving or renaming a no-remote checkout** changes its key, exactly as it changes its handoff scope. Its memories stay under the old key and are recovered with `fossel inspect legacy adopt <old-key>`. Adding or changing a remote also changes the key (for example from `folder~hash` to `github.com/acme/app`, or from one host to another); adopt the old key the same way. A remote-based key is not affected by moves.

## What changed in 4.0

Up to 3.5.0, a repository with a remote was keyed by its path alone (`acme/app`), so `github.com/acme/app`, `gitlab.com/acme/app` and a self-hosted `acme/app` shared one memory store, and repositories without a remote were keyed by folder name (`proj`). From 4.0 every remote key includes its host, **GitHub included**. A key written before 4.0 cannot say which host or checkout its rows came from, so Fossel never assigns it to one:

- Older rows are **kept, not moved, and not shown** to any repository or agent: no automatic alias, no fallback read. The first database open after upgrading records every existing key as legacy (migration 021); nothing is re-keyed or edited.
- `get_context` in a repository with no memories of its own adds a one-line, count-only notice when an older key matches it (its host-less path or its folder name). The notice never shows note text and does not claim which host the rows came from. `fossel init` and `fossel doctor` list the same keys.
- An agent that names an older key from another repository is refused; inside the matching checkout the name means the new key, never the old rows.

Upgrade procedure:

```text
cp ~/.fossel/memory.db ~/.fossel/memory.db.bak   # or run export_memories first
cd ~/code/app                                   # the checkout that owns the old rows
fossel inspect legacy                           # list keys with counts and kinds
fossel inspect legacy show acme/app             # read the notes (terminal only)
fossel inspect legacy adopt acme/app --dry-run  # preview into github.com/acme/app
fossel inspect legacy adopt acme/app            # confirm with y
```

If the same `owner/repo` existed on more than one host, the old key holds both repositories' memories: run `legacy show`, then adopt only the right rows from each checkout with `--ids`. The same commands recover older folder-name keys:

```text
fossel inspect legacy adopt proj --ids 1,4,9   # only some rows (a key that mixed two projects)
fossel inspect legacy adopt "My Project"       # quote a key that contains spaces
```

Run adoption from the repository that owns the rows. It is one transaction, re-keys rows in place (ids, history, pins, supersession, file references, embeddings, entities and relationships stay attached), does not edit note text, and records an `adopted` entry in each row's history. With `--ids`, a relationship between a moved and an unmoved memory is tombstoned, and the preview says so. Pending proposals move only with a whole-key adoption; a pending correction whose target was unchanged moves with its binding intact and can still be approved. Nothing is deduplicated; run `fossel compact` afterwards if needed. `fossel init` and `fossel doctor --fix` never merge keys: they only report other keys that share this repository's name.

**Rollback.** Before adopting, copy the database file or run `export_memories`. To undo an adoption, restore the copy, or run `fossel inspect legacy adopt <new-key>` from a checkout whose key is the old one. Downgrading to 3.5.0 reads untouched legacy rows as before, but not rows written or adopted under host-qualified or `folder~hash` keys; restore the pre-upgrade copy instead.

**Export/import.** Export version 4 lists the exported keys that are legacy (`legacy_keys`). Import never re-keys. Every key in an older (v1-v3) export was written before host-qualified keys, so its rows import as legacy and stay hidden until adopted. When that key already holds current memories in this database, its older rows are refused instead (the import reports how many): storing them there would show them as current. To recover them, import the file into an empty database and review them with `fossel inspect legacy`. Rows under a key no local repository resolves to (legacy keys, or `folder~hash` keys from another machine) stay unreachable until adopted; `fossel inspect legacy` lists them.

## Known limitations

- **SSH host aliases without a dot.** A remote such as `github-work:acme/app` (an alias from `~/.ssh/config`) gives the key `github-work/acme/app`. Its shape matches an older host-less key, so another workspace that names it explicitly is refused. The checkout's own resolution is unaffected.
- **Cross-repository imports.** `import_memories` still adds rows for any repository key in the file. Agent writes are limited to the workspace repository; imports are an administrative path and are not (#331).
- **Hidden memories until adoption.** Every repository, GitHub included, starts 4.0 with its older memories hidden. Nothing is assigned automatically; adoption is the only way to bring them back.
