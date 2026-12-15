---
description: "Versioned accelerator packs: compose shared spec fragments into a project, pin them with a content-hash lockfile, and see which projects are stale."
---

# Reusable accelerator packs

A practice that delivers the same kind of agent to several customers should not copy the
same prompts, guardrails and eval starters into every base spec. An **accelerator pack** is
a versioned, reviewed bundle of spec fragments and fixtures that a project composes into its
base spec. Packs are shared IP; overlays remain the per-customer differences; the base spec
is still the thing a reviewer approves.

A pack never reaches the IR, a generator or a runtime directly. Composition happens at the
**spec layer**: the pack fragments are merged into the base document, the result is a normal
spec, and every existing gate, overlay, generator and runtime treats it like any other spec.

## The pack library

A pack live under a library directory (by default `packs/` at the repository root):

```text
packs/<name>/<version>/aid.pack.yaml    the manifest
packs/<name>/<version>/fragment.yaml    the spec fragment
packs/<name>/<version>/...              optional fixture files
```

```yaml
# packs/pii-guardrails/1.0.0/aid.pack.yaml
version: 1
name: pii-guardrails
packVersion: 1.0.0
description: Input, output and tool-call PII guardrails that block rather than flag.
minSpecVersion: "0.2"
requires:
  env: [OPENAI_API_KEY]
fragment: fragment.yaml
files:
  - evals/pii-guardrail-cases.jsonl
```

| Field | Required | Meaning |
| --- | --- | --- |
| `version` | yes | Pack manifest format, currently `1` |
| `name` | yes | Lowercase slug; must match the directory name |
| `packVersion` | yes | Semantic version `major.minor.patch`; must match the directory name |
| `description` | no | One-line summary shown by `aid pack list` |
| `minSpecVersion` | no | Oldest spec language version the fragment is valid for |
| `requires.env` | no | Environment variables the deployment must supply; recorded in the lockfile |
| `fragment` | no | Relative path to the fragment, `fragment.yaml` by default |
| `files` | no | Relative fixture paths copied beside the composed spec |

The fragment is a partial spec document. It may contribute `types`, `models`, `prompts`,
`tools`, `stores`, `retrievers`, `knowledgeBases`, `gateways`, `agents`, `state`,
`guardrails`, `decisions`, `memory`, `observability`, `evals` and `pipelines`. It may not
declare `overridable`, `profile`, `project`, `specVersion` or `deployments`: those belong
to the base, so a pack cannot open an override contract or move the delivery boundary.

The shipped library starts with seven packs:

| Pack | What it adds |
| --- | --- |
| `pii-guardrails` | Offline input, output and tool-call PII guardrails that block, plus a fixture corpus |
| `injection-guardrails` | Offline input and output prompt-injection and jailbreak guardrails |
| `managed-guardrails-bedrock` | An AWS Bedrock managed guardrail (`engine: bedrock`) that screens prompt text and blocks on PII, hate, violence or misconduct |
| `managed-guardrails-model-armor` | A Vertex AI Model Armor guardrail (`engine: model-armor`) for prompt injection, unsafe content, malicious URIs and sensitive data |
| `observability-otlp` | OTLP trace export, feedback signals, redaction and retention |
| `approval-state` | A confirmed write-style tool and a durable state store for human-in-the-loop runs |
| `rag-citations` | A local-document retriever with hybrid search, lexical reranking and citation traits |

Managed guardrail packs require the deployment to be on the matching cloud: AWS for
Bedrock and Google Cloud for Model Armor, where the infra modules create the managed
resource and wire the environment variable the runtime reads.

## Compose and pin

```console
$ aid pack list
$ aid pack resolve app/app.spec.yaml \
    --packs pii-guardrails@1.0.0,observability-otlp@1.0.0 \
    --out app/app.composed.yaml
app/app.composed.yaml: written (2 packs)
```

`aid pack resolve` reads the base, loads the named packs, merges their fragments and runs
the composed document through the same lowering and build gates as `aid validate`. It
writes nothing when any gate refuses the result. With `--out` it also writes
`aid.pack.lock.yaml` beside the output (or the path given by `--lock`):

```yaml
version: 1
spec: app.spec.yaml
resolved: app.composed.yaml
packs:
  - name: pii-guardrails
    packVersion: 1.0.0
    sha256: 4a...
  - name: observability-otlp
    packVersion: 1.0.0
    sha256: 9c...
    requiresEnv: [OTEL_EXPORTER_OTLP_ENDPOINT]
```

The hash covers the fragment and fixture bytes, not the prose description. Paths in the
lockfile are relative to the lockfile's own directory.

Merge rules are deliberately additive:

- A mapping is merged recursively; a new key is added.
- An existing path with the same value is a no-op.
- An existing path with a different value is refused as `cli/pack-conflict`. Resolve the
  conflict explicitly in the base spec, or drop the conflicting pack.
- A fragment section outside the allowed set is `cli/pack-forbidden-section`.
- A pack whose `minSpecVersion` is newer than the base's `specVersion` is
  `cli/pack-version-unsupported`.

Because replacement and removal do not exist, a pack cannot remove a CI-gating eval or
weaken a guardrail the base already declares. It can add stricter ones, and the composed
spec still faces every gate.

Fixtures declared in `files` are copied relative to the composed spec's directory. If a
target already exists with different content, the command refuses with `cli/pack-file-conflict`
before writing anything.

Make composition drift a build failure in CI:

```console
$ aid pack resolve app/app.spec.yaml --out app/app.composed.yaml --check
app/app.composed.yaml: ok (2 packs)
```

The check reads the pins from the lockfile when `--packs` is omitted and compares the
committed composed spec, lockfile and fixtures byte for byte with a fresh composition.
`cli/pack-outdated` names every artifact that needs regenerating.

## Upgrade visibility

```console
$ aid pack check .
1 pack lockfile under .
1 current, 0 need attention

  lockfile                  packs                         packs state  spec     inherits a stricter gate  customers
  aid.pack.lock.yaml        pii-guardrails@1.0.0          current      current  -                         acme-eu
```

`aid pack check` scans lockfiles (`*.pack.lock.yaml`) under a directory, verifies each
pinned pack against the library, recomposes the spec to confirm the committed file is
current, and reports:

| State | Meaning |
| --- | --- |
| `current` | The pinned version exists, its hash matches and no newer version is in the library |
| `outdated` | The pinned version is intact and a newer version exists in the library |
| `modified` | The pinned version's fragment or fixtures changed after the lock was written |
| `missing` | The pinned version is no longer in the library |

For an `outdated` pack the report lists what the upgrade would introduce that tightens a
gate: a new CI-gating eval, a new guardrail and its action, or a durable state store. The
command also lists the customer overlays whose `base` resolves against the locked spec, so
an upgrade pull request shows who is affected before it merges. Exit `1` means at least one
lock or composed spec needs attention.

## Portfolio integration

Add a project's lockfile to `aid.portfolio.yaml`:

```yaml
version: 1
packLibrary: packs
projects:
  - id: support
    base: projects/support/app/app.spec.yaml
    packs: projects/support/app/aid.pack.lock.yaml
    overlays:
      - projects/support/customers/acme-eu.yaml
```

`aid fleet --portfolio` adds a `packs` column and a `packs` object on each customer row.
A lockfile that is outdated, modified, missing or unreadable makes the row a policy issue
(`cli/portfolio-packs-stale`) and the portfolio command exits `1`.

## What this is not

No registry, no remote fetch and no automatic upgrade. Packs are files in the repository,
selected by explicit version, and an upgrade is a reviewed diff plus a fresh
`aid pack resolve --check`. There is no hidden resolution across projects.

Read next: [Running a portfolio across projects](./portfolio.md), [Delivering to many
customers](./delivery.md), or [Improving an agent over time](./improvement-loop.md).
