---
description: "Practice KPIs for running agents at scale: what to measure, how to compute each from repository files and reports, and what the numbers do not prove."
---

# Practice KPIs

A consultancy running many customer agents needs evidence that the practice is getting
faster and safer, not only that one agent passed a gate. These are the measures to track,
how each is read from files the delivery already produces, and the limits of each.

## 1. Time to first validated deployment

**Definition:** elapsed time from engagement start to the first customer overlay whose
resolved spec passes `aid validate` and is deployed into the customer's environment.

**How to read it:** record the engagement start in `DELIVERY.md` (the first stage is
`discovery`); the deployment evidence file (`aid review --evidence`) and the first release
commit give the end timestamp. Keep the timestamps in the engagement file rather than
deriving from git.

**What it does not prove:** a fast validation is not a safe production agent; pair it with
the eval and evidence rows below.

## 2. Percentage of customers with CI-gating evals and traced runs

**Definition:** customers whose resolved spec has at least one `gate.ci: true` eval and whose
deployment artifacts contain at least one trace or baseline, over all active customers.

**How to read it:**

- Per-customer gate status, spec and resolved state: `aid fleet --portfolio aid.portfolio.yaml --json`.
  The `customers[].policy` codes and `status` show gate and resolved-spec issues.
- Traced runs and baselines: `aid report <artifacts-dir> --json`; the per-deployment summary
  shows spans, traces and recorded baselines, and the fleet line states how many deployments
  were measured out of the total. A deployment with no artifacts is not counted as measured.

**What it does not prove:** a recorded baseline proves an eval was run once, not that it is
current or that its cases were curated; check dataset versions and promotion records.

## 3. Template and pack reuse rate

**Definition:** active projects whose base spec comes from a shipped template or whose lockfile
composes at least one library pack, over all active projects.

**How to read it:**

- Template-derived projects are visible in the portfolio manifest and `DELIVERY.md`.
- Packs per project: `aid pack check . --json` reports every lockfile, its pinned packs and
  their state; the portfolio report's `packs` field shows the same per customer.

**What it does not prove:** reuse of a pack is not reuse of good judgement; track upgrade lag
and regression rate beside it so a stale pack cannot look like leverage.

## 4. Framework version lag

**Definition:** how far a project's generated provenance is behind the current framework
version, or the age of its last verified upgrade.

**How to read it:** run `aid doctor <spec>` for the generated tree's provenance and version
check; the generated `aid.manifest.json` records the generator and version that produced the
tree. Compare across projects in the portfolio manifest and record the pinned version per
engagement in `DELIVERY.md`. Upgrade through the runbook in
[Operating runbooks](./operations.md#upgrade-the-framework).

**What it does not prove:** being current is not a security property by itself; a deployed
project can be current and still fail an evidence check.

## 5. Cost per run and eval regression rate across the portfolio

**Definition:**

- **Cost per run:** measured cost divided by measured runs (or spans where runs are not
  separable) over a reporting window, per deployment and per project.
- **Eval regression rate:** candidates refused by `aid eval --compare` (or requiring a
  quality/cost allowance) divided by candidates compared over a release window.

**How to read it:**

- `aid report <artifacts-dir> --budget <usd>` prints cost, p95 latency, errors and the
  latest baseline metrics for every measured deployment and the fleet total with the number
  of measured deployments.
- `aid cost --estimate` gives the pre-build estimate from the committed catalog for
  comparison; the per-agent `maxCostBudget` in the resolved spec gives the ceiling.
- Regression verdicts are the exit codes and JSON of `aid eval --compare`; keep candidate and
  accepted baseline files in the tree or CI artifacts so the denominator is auditable.

**What it does not prove:** portfolio sums over a partial fleet are aggregates over what was
measured, not the whole fleet; always quote how many deployments contributed.

## Reporting cadence

Publish a portfolio report artifact nightly from CI: resolve every project, run
`aid fleet --portfolio`, `aid report <artifacts_dir>` and `aid pack check .`, and archive
their `--json` output with the run. Keep the engagement `DELIVERY.md` timestamps and evidence
files beside the customer specs so an account review can read the five measures without a
dashboard service.

Read next: [Running a portfolio across projects](./portfolio.md), [Delivering to many
customers](./delivery.md), or [Operating runbooks](./operations.md).
