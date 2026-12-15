---
description: "Production feedback and fleet improvement: which signals are captured today, the decision on a feedback endpoint, and how traces, curated datasets and scheduled evals feed portfolio quality trends."
---

# Production feedback at fleet scale

The single-agent loop in [Improving an agent over time](./improvement-loop.md) turns
production traces into a curated dataset, measures a candidate against an accepted baseline
and promotes only through a passing gate and an approval record. This page extends that loop
to many customers without adding an auto-promotion path.

## What is captured today

- **Traces and spans.** A generated app writes spans to the local trace sink when
  `AID_TRACE_DIR` is set; prompt and completion text is recorded only when
  `AID_TRACE_CONTENT=1` asks for it. The `observability.redact` set is applied where the
  prompt is rendered and where tool-call arguments are recorded, so a named field reaches the
  model and never the recorded copy. `aid trace export` applies the same set.
- **Cost and eval baselines.** `aid report <dir>` reads trace sinks and recorded
  `*.baseline.json` files across deployments, showing cost, p95 latency, errors and the
  latest eval metrics per customer directory, with a dash for a deployment that recorded
  nothing.
- **Declared feedback signals.** `observability.feedback.signals` declares the signals a
  service collects (thumbs, corrections, escalations), and the `feedback` gate enforces a
  retention window for a persistent store and redaction rules when correction text is
  collected. The declaration also tells `aid trace export` which feedback fields to withhold.
  It does **not** route or store an event: no feedback endpoint is generated and no signal is
  captured by the runtime today.

## Decision: no generated feedback endpoint in this release

The feedback declaration is a contract and a redaction rule, not a transport. AID will not
generate a capture endpoint yet because:

- **The route is the customer's surface.** Who may submit feedback, how it is authenticated
  and which tenant it belongs to are deployment decisions; a generated endpoint would either
  be unauthenticated or invent an auth model the framework does not own.
- **Storage is the customer's choice.** Feedback belongs in the customer's ticketing,
  analytics or data platform, not in an AID-specific store that has to be migrated and
  secured.
- **The improvement loop already has an export path.** Recorded spans and curated datasets
  are enough to measure a candidate; a new write endpoint would add a second capture path
  to audit before it adds evidence.

When a customer needs signals captured, route them into the trace or a customer-owned store
in `app/business/` (or the platform in front of the service), record the tenant and
redaction rules, and include the result in the evidence file. Revisit this decision if two
or more engagements ask for the same capture endpoint; the first version should carry
authentication, tenant scoping, redaction and retention parity with traces.

## From traces to portfolio trends

1. **Capture per deployment.** Each customer runs with its own `AID_TRACE_DIR` and downloads
   its artifacts under `<artifacts>/<project>/<customer>/` for the portfolio report.
2. **Export and curate per use case.** `aid trace export --dataset <name> --from <dir>`
   produces an unreviewed dataset; a person edits it and bumps the dataset version before a
   CI-gating eval can use it.
3. **Record baselines on a schedule.** Run `aid eval --baseline` for the accepted tree when a
   release is cut, and keep each `*.baseline.json` beside the customer artifacts. Baselines
   are files, so a nightly job can collect them without a tracker service.
4. **Compare across the fleet.** `aid report <artifacts-dir> --budget <usd>` shows cost,
   latency, errors and eval metrics per customer. `aid fleet --portfolio aid.portfolio.yaml`
   joins those measurements with gate status, resolved-spec drift and pack staleness.

## Canary and shadow patterns without auto-promotion

A canary is a second deployment that receives a slice of traffic; a shadow is a deployment
that mirrors inputs without serving responses. Both are ordinary deployments with their own
spec and their own trace directory, which keeps the comparison legible:

- **Propose a candidate.** Copy the accepted baseline and record a new one from the
  candidate tree with `aid eval --baseline`, as in the improvement loop.
- **Judge with the promotion policy.** `aid eval --compare <accepted> --candidate <candidate>`
  refuses a quality drop above `allowedQualityDrop` or a spend rise above
  `allowedCostIncrease`, and under `profile: enterprise` requires the committed approval
  record named by `gate.promotion.approval` to exist and have content.
- **Shadow before canary when risk is high.** Run the candidate deployment on a copy of the
  trace input and compare its eval baselines; shadow traffic should be marked so its traces
  do not mix with production metrics.
- **Canary with a bounded slice and a measured gate.** Give the canary its own overlay and
  deployment, route a small share of traffic, and use the same fleet report to watch cost,
  p95 and errors beside the control deployment. Promote by merging the bumped prompt version
  and updating the production overlay; roll back with `git revert` and redeploy.
- **Never auto-promote.** No command in this loop deploys a prompt or model change. Promotion
  is a passing gate plus a reviewed merge; the approval record is what an auditor reads later.

Read next: [Tenants and isolation](./tenancy.md), [Operating runbooks](./operations.md),
[Improving an agent over time](./improvement-loop.md), or [Running a portfolio across
projects](./portfolio.md).
