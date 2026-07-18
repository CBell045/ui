# Component Versioning

This fork adds **versioning and upstream merging** to the shadcn CLI. shadcn's
copy-paste model gives you ownership of the code, but the moment you edit a
component you lose the link to upstream — `add --overwrite` destroys your
edits, and skipping the update means drifting forever. This solves that with
the same mechanism git uses: **three-way merge against a recorded base**.

## How it works

Every `add` records the _pristine_ content of each installed file — after all
CLI transforms (imports, RSC, icon libraries, prefixes, etc.) — so it is
byte-for-byte what the installer wrote:

```
components.lock.json     # per-item hashes, addresses, refs, history (commit this)
.shadcn/
  bases/<item>/...       # pristine content at install time = the merge base (commit this)
  history/<item>/<id>/   # snapshots taken before each update (commit or gitignore)
```

On `update`, the CLI fetches the current upstream, re-runs the transform
pipeline, and merges:

```
        base (pristine at install)
       /                          \
  local (your edits)        upstream (new pristine)
       \                          /
            three-way merge
```

Only lines that _both_ you and upstream changed produce a conflict, written
with git-style markers (including the `|||||||` base section, so you can see
what the line used to say).

## Commands

```bash
# Add records the merge base automatically. Nothing else to do.
shadcn add button

# See what has upstream changes (and whether you have local edits).
shadcn update --check

# Preview the incoming upstream diff without touching files.
shadcn update button --check --diff

# Merge upstream changes into all tracked components.
shadcn update

# Merge a single component; keep-yours / take-theirs escape hatches.
shadcn update button
shadcn update button --strategy ours    # keep local files, reconcile the base
shadcn update button --strategy theirs  # overwrite local edits

# Time travel: get a component as it was at a git ref or date.
shadcn update button --ref v4.0.0
shadcn update button --at 2025-09-01

# Retrofit an existing project (records bases for installed components).
shadcn track --all
shadcn track button card dialog

# History and undo. A snapshot is taken automatically before every update.
shadcn log button
shadcn rollback button
shadcn rollback button --list
shadcn rollback button --to 2026-07-18T01-56-40-815Z
```

## Typical workflows

**Staying current with upstream while keeping your customizations:**

```bash
shadcn update --check     # weekly / in CI
shadcn update             # merge; resolve any conflict markers; commit
```

**Adopting versioning in an existing project:**

```bash
shadcn track --all
# If you installed long ago and have edited heavily, record the base from
# roughly when you installed so the merge is accurate:
shadcn track button --ref <sha-from-install-time>
```

**Pinning and reproducing a point in time:**

Time travel works because the shadcn registry JSON is committed to the
`shadcn-ui/ui` repo — every commit is an immutable registry snapshot. `--ref`
and `--at` fetch component JSON from `raw.githubusercontent.com` at that
commit, so you can install or roll a component to any point in its history.

## Design notes

- **The base is pristine, not on-disk.** If you decline an overwrite or edit
  immediately after adding, the base still reflects upstream at install time,
  which is exactly the ancestor a three-way merge needs.
- **Merges match git's conflict rules** (adjacent-line changes conflict;
  identical changes on both sides merge cleanly).
- **Upstream deletions never delete your files** — they're reported as
  `removed-upstream` and left in place.
- **`.env` files are excluded** from versioning; they're merged key-wise by
  the installer and not owned by any one item.
- **Failures in version recording never fail an `add`.**
- Registry-namespaced items (`@acme/thing`) and URL items are fully supported
  for tracking and merging; `--ref`/`--at` time travel currently applies to
  the default shadcn registry (GitHub-backed registries can already pin with
  the `owner/repo/item#ref` syntax).

## Ideas this unlocks (future work)

- **`update --interactive`**: per-hunk accept/reject, like `git add -p`.
- **CI bot**: a GitHub Action that runs `update --check` on a schedule and
  opens a PR with merged changes — Dependabot for your components.
- **Patch persistence**: store your local edits as a patch series
  (`.shadcn/patches/`) so a component can be fully regenerated as
  `upstream@ref + your patches` — making your customizations portable across
  projects and shareable as their own registry.
- **Semantic merge**: today's merge is line-based; a ts-morph-aware merge
  could resolve conflicts inside `cva()` variant maps and Tailwind class
  lists (where most shadcn edits actually live) automatically.
- **`shadcn blame <component>`**: show which lines are yours vs upstream's.
- **Registry version feeds**: registries could publish a `versions.json` so
  `--ref` works for any registry, not just GitHub-backed ones.
