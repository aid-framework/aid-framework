# Contributing to AID Framework

Thanks for your interest in AID Framework! The project is early and pre-1.0, so the highest-value
contributions right now are design feedback, bug reports, docs, and small, focused changes.

By participating you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- **Design feedback** — read [`docs/design.md`](docs/design.md) and open an issue with questions, gaps, or
  pushback. The design document is the source of truth and is expected to change.
- **Bugs and features** — open an issue describing the problem, the expected behavior, and (if relevant) the
  spec that reproduces it.
- **Code and docs** — send a focused pull request (see below). Prompts, tools, rubrics, generators, runtimes,
  docs, and tests are all in scope.

## Developer Certificate of Origin (DCO)

AID Framework uses the **Developer Certificate of Origin (DCO)**, **not a Contributor License Agreement
(CLA)**. You keep the copyright to your contribution; you simply certify that you have the right to submit it
under the project's license (Apache-2.0).

Certify every commit by signing off with `git commit -s`, which appends:

```text
Signed-off-by: Your Name <your.email@example.com>
```

The sign-off must use your real name and a valid email address. To sign off a commit you already made:

```bash
git commit --amend -s --no-edit
```

To sign off a range of commits:

```bash
git rebase --signoff main
```

The full DCO text is at <https://developercertificate.org/>:

> By making a contribution to this project, I certify that:
>
> (a) The contribution was created in whole or in part by me and I have the right to submit it under the open
> source license indicated in the file; or
>
> (b) The contribution is based upon previous work that, to the best of my knowledge, is covered under an
> appropriate open source license and I have the right under that license to submit that work with
> modifications, whether created in whole or in part by me, under the same open source license (unless I am
> permitted to submit under a different license), as indicated in the file; or
>
> (c) The contribution was provided directly to me by some other person who certified (a), (b) or (c) and I
> have not modified it.
>
> (d) I understand and agree that this project and the contribution are public and that a record of the
> contribution (including all personal information I submit with it, including my sign-off) is maintained
> indefinitely and may be redistributed consistent with this project or the open source license(s) involved.

Pull requests whose commits are not signed off will be asked to amend before merge.

## Development setup

Phase 0 has landed: the spec DSL, the IR, the generator SDK, the `py-fastapi` generator, the `aid` CLI, the
Python runtime, and one example app are implemented and tested. You need Node.js 24 (see `.nvmrc`), pnpm,
and [uv](https://docs.astral.sh/uv/) for anything that touches Python — the runtime, the example, and the
eval and end-to-end gates.

Enable pnpm through Corepack instead of installing it globally:

```bash
git clone https://github.com/aid-framework/aid-framework.git
cd aid-framework
corepack enable
pnpm install --frozen-lockfile
```

Then, from the repository root:

| Command | What it does |
| --- | --- |
| `pnpm build` | Compile the TypeScript packages to `dist/` |
| `pnpm typecheck` | Type-check sources, tests, and the `scripts/` helpers |
| `pnpm test` | Run the unit, spec-validation, and release-gate tests |
| `pnpm test:coverage` | The same tests with the coverage thresholds enforced |
| `pnpm e2e` | Regenerate `examples/support-copilot`, assert the result is byte-identical to the committed snapshot, then boot it and answer a real request |
| `pnpm lint` | Biome, markdownlint, and config validation |
| `pnpm lint:actions` | actionlint over `.github/workflows` |
| `pnpm lint:licenses` | Dependency licence audit |
| `pnpm check` | Every CI check this machine can run, and a plain statement of the ones it could not |
| `pnpm check:all` | The same, but a missing tool is a failure: the tier that cannot be skipped |
| `pnpm format` | Apply Biome formatting |

`pnpm check` replaced `pnpm lint && pnpm typecheck && pnpm test` because that command could not fail for
the checks it did not run: the docs build, the accessibility scan, the licence audit, actionlint, the Python
suites, `tofu validate` and `cdk synth` were all missing, so a green `pnpm check` was compatible with a red
pull request. It now walks CI's jobs and, for each, either runs a step or prints `skip` with the tool that is
missing and how to install it. The last line never says all checks passed while anything was skipped — it
says how many were not verified and names them.

`pnpm check:all` turns every skip into a failure. Install the tools it asks for and run it before asking for
a review; on a machine set up as described above only `actionlint` and `tofu` are outside pnpm's reach.

Three of CI's jobs stay local-invisible by design, and are listed with their reasons in
`scripts/check-all.mjs` (`release-plan`, `tofu`, `cdk`) along with `conformance`. The gap cannot widen
silently: `scripts/check-all.test.mjs` fails when `ci.yml` grows a job that no step stands in for, or when a
step names a script `package.json` does not declare.

To run `pnpm check` automatically before each push, add a pre-push hook of your own — `lefthook.yml` only
covers staged files at commit time:

```bash
printf '#!/bin/sh\nexec pnpm check\n' > .git/hooks/pre-push && chmod +x .git/hooks/pre-push
```

`pnpm docs:live` fetches the published site and asserts it reports the release this tree declares. It reads
the live page, so it only means anything after a deploy: the `verify-live` job runs it after `deploy` on
`main`, it retries for about ten minutes because GitHub Pages is CDN-cached, and it is not part of `check`
and not a required check.

The Python side has its own gates, and `pnpm e2e` needs the runtime and the example importable, so install
both once:

```bash
uv venv --python 3.11
uv pip install --python .venv -e "runtimes/python[dev]" -e "examples/support-copilot[dev]"
```

Then, from the directory each gate is scoped to (CI runs them as separate jobs):

```bash
# runtimes/python
cd runtimes/python
../../.venv/bin/pytest
../../.venv/bin/ruff check . && ../../.venv/bin/ruff format --check . && ../../.venv/bin/mypy

# examples/support-copilot
cd examples/support-copilot
../../.venv/bin/pytest

# the end-to-end check, from the repository root
AID_PYTHON=.venv/bin/python pnpm e2e
```

`pnpm e2e` needs `pnpm build` first: it drives the compiled CLI, exactly as a user would.

Golden-file tests assert that generation is **deterministic** — generating twice from the same spec must
produce byte-identical output — and the end-to-end check extends that from "twice" to "the committed
snapshot": it regenerates the example, compares the trees byte for byte, and then boots the regenerated app
and answers a real request, so generated code that merely looks plausible still fails the build
(`docs/design.md` §8.2, §12).

### Invoking a check directly

Prefer the `pnpm` script over hand-built `node_modules/...` paths. Several packages ship both a CLI and a
library entry point with similar names, and the library one accepts whatever you give it and exits 0 — so a
check invoked that way passes without reading a file. `markdownlint-cli2.mjs` is the case in this repository;
the executable is `markdownlint-cli2-bin.mjs`, which is what `pnpm lint:md` uses. If you add a check, assert
that it can fail: point it at a deliberate defect and confirm the non-zero exit before trusting a green run.

Do not delete a `node_modules` directory anywhere under a pnpm workspace, including inside `packages/*`.
Those directories hold the `@aid-framework/*` links the packages resolve each other through, and removing one
breaks imports in a way that looks like a source error.

## Repository layout

See the table in [`README.md`](README.md). In short:

- `packages/spec` — spec DSL and JSON Schema (`docs/design.md` §6)
- `packages/ir` — the intermediate representation (`docs/design.md` §7)
- `packages/generator-sdk` — generator plugin interface (`docs/design.md` §8)
- `packages/generators/*` — one plugin per target stack
- `packages/cli` — the CLI (`docs/design.md` §11)
- `runtimes/*` — per-stack runtime libraries (`docs/design.md` §9)
- `examples/` — example specs and generated apps

## Documentation

The website is built from `docs/`, so everything in that directory is either published or
explicitly excluded in `site/.vitepress/config.mts`.

- **The homepage sells, the features page enumerates.** `docs/index.md` argues *why* the
  framework exists: outcome first, mechanism second, no release history. Every claim on it
  must trace to a shipped entry on `docs/features.md` (generated from the registry in
  `site/scripts/features-data.mjs`) or to the reference. Do not add roadmap promises,
  benchmark numbers or "since 0.x" notes to it.
- **Agent state is not documentation.** Working notes, session handoffs, verification logs and
  RFC drafts go in `docs/rfcs/` or a notes directory excluded from the site — never in a
  published page. `rfcs/**`, `design.md`, `contributing.md` and the layer deep-dives are
  already excluded, and `check-links` fails a published page that links into them.
- **Generated pages are generated.** `docs/features.md` and `docs/reference/*.md`, plus the
  capability band on the homepage, come from `cd site && node scripts/gen-reference.mjs`.
  Edit the registry, not the output; `pnpm gen:check` fails a stale page.

## Pull request expectations

1. **Keep it focused.** One logical change per PR. Split refactors out from behavior changes.
2. **Sign off every commit** (`git commit -s`). See the DCO section above.
3. **Explain the change.** Describe what changed, why, and how you verified it. Link the issue it closes.
4. **Test at the right level.**
   - Codegen changes (spec, IR, generators) must keep **golden-file tests** passing and must remain
     **deterministic** — generating twice from the same input must produce byte-identical output
     (`docs/design.md` §8.2, §12).
   - Runtime or prompt changes that affect model behavior must include or update an **eval** with a
     threshold. "It looks better" is not a gate; a measured threshold is (`docs/design.md` §12).
5. **Never hand-edit generated code.** Files under `generated/` are generator-owned. Change the spec,
   generator, or runtime instead; use the eject path if you truly need to own an artifact
   (`docs/design.md` §10).
6. **Keep main green.** CI runs both regimes — golden files *and* evals — plus the end-to-end check that
   regenerates the example and boots it. Cost and latency gates are not wired up yet.
7. **Carry the command behind every status claim.** If a PR, a commit or a doc says a check passes,
   is skipped, or is unavailable on this machine, paste the command and its output. "CI is green"
   without the run, or "the gate refuses this" without the diagnostic, is a claim a reviewer has to
   re-derive — and the one time it is wrong it is wrong silently. `docs/rfcs/0006-citation-gate.md`
   is the round that closed that class of error for docs, and the same standard applies to PR
   descriptions.
8. **Be patient and kind.** This is a young project; reviewers may ask design questions before merging code.

## Releasing

Releases are cut **automatically from `main`**, and the git tag — not any manifest — is the source of
truth (`docs/design.md` §13). A merged pull request is all it takes; there is no release commit and no
release branch.

After a successful `CI` run on `main`, `release.yml` resolves that exact commit (never a newer tip),
decides whether to release, and — if it decides yes — tags it and opens a GitHub Release with generated
notes. It then dispatches `publish.yml` on `main`, which publishes to npm and PyPI. Both registries trust
the dispatching workflow's OIDC identity, and their environments admit deployments from `main` only, which
is why publishing is a dispatch rather than a tag-triggered run.

### The release decision is path-based

`release.config.json` holds a denylist of paths that ship nothing to a consumer — `docs/`, `site/`,
`.github/`, repository plumbing, and root-level `*.md`. A change set that touches only those paths does not
release. A change set that touches any of them **and** a package path does release: the gate asks "did
anything releasable change?", not "was this PR docs-only?".

Consequences worth knowing before you merge:

- A typo fix in `packages/ir/src/shapes.ts` releases, even if it is only a comment. Bumping a package
  manifest is itself a releasable change.
- `package.json` at the repository root is excluded, because it is private and ships nothing. Package
  manifests under `packages/` and `runtimes/` are **not** excluded.
- To cut a release with nothing releasable merged (a re-run, or a recovery), dispatch `release.yml` by hand
  with `force_release`.

A lockfile is *derived*, so it is judged against the paths beside it: it counts as releasable only when a
releasable path changed with it. `site/package.json` plus `pnpm-lock.yaml` ships nothing to a consumer and
does not release, because the lockfile only describes manifests that did not change. `pnpm-lock.yaml` on its
own still releases, because the resolution moved while the manifests stood still, which can change what
installs. `release.config.json`'s `derived` table lists these files.

### Bumping the manifests first

The tag's version and the manifests' versions must agree. `release.yml` refuses to create the tag when they
do not: without that check the tag is still minted, `detect` in `publish.yml` rejects it, both publish jobs
skip, and the run reports success while the registries never move.

So a maintainer bumping a version runs, **before** merging the releasable change:

```bash
node scripts/version.mjs stamp --version 0.1.69
node scripts/version.mjs verify --version 0.1.69
git add -A && git commit -s -m "Release 0.1.69"
```

`stamp` writes the version into every manifest `release.config.json` lists, plus any module-level
`__version__` a PyPI package exposes — the runtime's own tests pin that literal to `[project].version` —
and refreshes the release provenance recorded by every committed example under `examples/`. `verify`
reports every configured manifest that disagrees and exits non-zero if any does.

`stamp` changes nothing else, because **generated output is release-invariant**. The banner on a generated
file names the generator, not the release, and the capability report records that name, so the release
version survives in generated output only inside `aid.manifest.json`, where it is provenance: `generatedBy`
is what `aid doctor` compares against the installed CLI, and it is not content that `aid gen --check`
compares (it hashes file contents, and the manifest is excluded from that set). A release therefore moves
source, the configured manifests, and the `generatorVersion` lines of the committed examples' manifests —
three files, one line per recorded file — and nothing under `docs/`.

The examples move because they are committed with their manifests and two jobs assert that regenerating one
at the checked-out release reproduces it **byte for byte** (`e2e`'s no-op claim, and `guarded-reply`'s
`git diff --exit-code`). A manifest still naming the previous release would break both. Rewriting the
recorded version is sound rather than a shortcut precisely because of the invariance above: the
`generatorVersion` fields are the only bytes a regeneration at the new release would change, so the two
jobs verify the rewrite on every pull request. Only versions equal to the one in `generatedBy` move; the
business seeds record a fixed placeholder instead of a release, and rewriting those would make the next
regeneration disagree with them in the other direction.

Do not regenerate the examples in a release commit. A regeneration rewrites every hash in the tree, so it
turns a provenance bump into a large unexplained diff; `stamp` edits the three manifests in place instead.

One consequence is intentional: after a stamp, a committed example's manifest names the release that
generated it while the installed CLI is newer, so `aid doctor` reports `cliVersionMismatch`. That is the
warning working as designed. It says the tree came from an older release, not that the tree is wrong.

All five commands the script supports are usable locally; none of them needs network access:

| Command | What it does |
| --- | --- |
| `latest` | The highest release tag in the tags file, or empty when there is none |
| `declared` | The tag the manifests in this checkout declare, in tag form, refusing a tree whose manifests disagree |
| `decide` | The release decision for a change set: `release`, `tag`, `version`, and `reason` |
| `stamp` | Write a version into every configured manifest, plus the recorded provenance in `examples/` |
| `verify` | Check that every configured manifest already declares a version |

Bumping `.github/`-only, `docs/`-only, or root-markdown-only changes is pointless — they do not release.

`release-plan` in `ci.yml` reads `declared` out of the base branch rather than reading the tag list.
`release.yml` mints the tag only after CI on `main` passes, so for a minute or two after a releasable merge
the newest tag is a patch behind the manifests, and `decide` — which derives a version from tags alone —
would plan the patch that had already been released and fail a correctly stamped pull request. A manifest
cannot lag, because the stamp is committed with the change that needed it.

### Dependabot bumps stamp themselves

A Dependabot bump edits a manifest, so it is a releasable change and must declare a version — but Dependabot
cannot run `stamp`, which is why those PRs used to arrive with `release-plan` red. `dependabot-stamp.yml`
does it instead, so never push a stamp onto a Dependabot branch by hand.

The job runs as `pull_request_target` because a `pull_request` run from Dependabot gets a read-only token and
could not push. That means it holds a write token while a stranger-authored branch is checked out, so it
never executes that branch: only the **base** commit's `scripts/version.mjs` runs, the PR checkout is read and
written as data, `release.config.json` must be byte-identical to the base one, and the stamp is rejected if it
touches a path other than a version-declaring manifest or a committed example's `aid.manifest.json`. It exits without pushing when the base policy says the
change set releases nothing.

Because generated output carries no release version, the stamped manifests are the whole of that commit — the
configured ones plus the examples' recorded provenance. A Dependabot PR stays the size of its dependency
bump, which is the point: a patch release of the generator must not show up as a rewrite of every example.

## Reporting bugs

Open a GitHub issue with a minimal reproduction (ideally a spec fragment), the expected vs. actual behavior,
and your environment. For sensitive issues, follow [`SECURITY.md`](SECURITY.md) instead of filing publicly.
