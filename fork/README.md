# Fork tools

This repository is a fork of [cursor/plugins](https://github.com/cursor/plugins). This folder holds the fork's decisions and the tools that keep them through every upstream merge. Upstream has no `fork/` folder, so these files never conflict.

- `rules.json` lists the decisions.
- `check.mjs` fails when a file breaks one. The **Fork checks** workflow runs it on every pull request.
- `sync.mjs` merges upstream into the local branch `sync/upstream`. It never pushes.

## Add a rule

Add an object to `rules.json` with `id`, `why`, `files`, and one check. Use `except` to skip files. A glob that matches no file fails. `**` skips folders whose name starts with a dot, so add `pstack/**/.*/**` to cover them.

| Check | Passes when |
| --- | --- |
| `"json": { "path": "name", "equals": "x" }` | The value at the dotted path equals `equals`. |
| `"everyFileMatches": "regex"` | The regex matches every file. |
| `"noFileMatches": "regex"` | The regex matches no file. |
| `"minVersion": "1.0.0"` | `version` in the JSON file is at least this. |

Run `node fork/check.mjs --base origin/main`. With `--base`, a change in `pstack/` also needs a newer version in both pstack manifests.

## Run a sync

1. Commit or stash your changes.
2. Run `npm install --no-save ajv ajv-formats fast-check@4.5.3` once per clone.
3. Run `node fork/sync.mjs`. The last line it prints is JSON with a `state`.
4. Act on the state, then run the same command again until it prints `ready` or `up-to-date`:
   - `conflict`: resolve each path in `files` and run `git add` on it. Do not commit.
   - `rule-broken`: restore the fork's decision and commit.
   - `check-failed`: fix what `output` says. If a merge is open, run `git add`. Otherwise commit.
5. Push `sync/upstream` and open a pull request.

The script keeps the fork's pstack version, bumps its patch when `pstack/` changed, and regenerates `harness/`. Never resolve those by hand.

**Merge a sync pull request with a merge commit. Never squash or rebase it.** Git finds what is already merged through the upstream parent. A squash drops that parent, so the next sync conflicts on the same changes again.
