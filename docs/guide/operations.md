---
description: "Operations runbooks: rollback, model pin changes, prompt promotion, cost escalation, guardrail tuning, incident response, and framework upgrade cadence."
---

# Operating runbooks

These are the recurring operational changes for an AID deployment. Every one is a reviewable
change in git followed by a redeploy, so the record of who changed what is the commit history
and the generated manifest.

## Roll back a release

1. Find the last good commit of the customer's resolved spec and generated tree.
2. `git revert <commit>` on a branch; do not edit generated files by hand. If the revert
   touches the resolved spec, re-run `aid resolve <overlay> --check` to confirm the overlay
   and resolved file agree.
3. Run `aid validate` on the customer spec, then `aid gen --check` to confirm the committed
   generated tree matches the spec; run the eval gate with `aid eval`.
4. Deploy the reverted tree through the normal pipeline. The revert is the rollback record.

If the bad change was deployed infrastructure, revert its module change and apply the
previous plan; if the bad change was a model pin or prompt version, roll back the overlay or
base spec commit rather than changing a running process.

## Change a model pin

A model is pinned by alias in `models.<alias>.modelId`, with `costProfile` and token limits.
A customer move belongs in their overlay on an overridable path (for example
`models.fast.modelId`), bounded by the base's `from` list; a global move is a base spec change.

1. Check the target model is catalogued with a cost profile and supports the capabilities the
   spec and target need; an unpriced model cannot enforce a budget.
2. Update the base `from` list or the customer's overlay.
3. Re-resolve with `aid resolve <overlay> --out <resolved> --check` (or regenerate), run
   `aid validate`, then `aid eval` before and after with `aid eval --baseline` and
   `aid eval --compare` when quality or spend is sensitive to the change.
4. Deploy. Watch the fleet report cost, p95 and errors for the customer; a regression beyond
   the promotion allowance is a reason to revert the pin.

## Promote a prompt or config change

Follow [Improving an agent over time](./improvement-loop.md): bump the prompt version in the
spec, record a candidate baseline, compare against the accepted baseline under
`gate.promotion`, obtain the approval record under `profile: enterprise`, and merge. The
merge is the promotion; deploy the merged tree.

## Respond to a cost or latency escalation

1. Run `aid report <artifacts-dir> --budget <usd>` to see which deployment moved and whether
   any deployment recorded nothing (a dash is not zero).
2. Compare `aid cost --estimate` for the declared path against measured spend; look for a
   wider prompt, larger `topK`, fallback to a pricier model or a retry loop.
3. Lower the customer's `maxCostBudget` or `maxTokensBudget` through their overlay and resolve
   it; a budget change is a reviewed diff. Check `onBudgetExhausted` behaviour before relying
   on degrade.
4. Fix the cause in the spec or prompt and keep the tightened ceiling until the measurement
   is back inside the contract.

## Tune a guardrail

Guardrails are declared per stage with an action and `onFail`. Tightening (adding a stage, a
policy, or moving `flag` to `block`) is a base spec change and must pass `aid validate`.
Weakening (`block` to `flag`, shortening retention, lowering a floor, removing a guardrail)
is refused by the overlay gate unless the base explicitly marks the path `allowWeaken: true`
and still cannot remove a CI-gating eval. Make the change in the base as a reviewed diff,
then regenerate and run the eval and guard suites (`aid guard --red-team <corpus>`).

## Respond to an incident

Start with [Responding to an agent incident](./incident-response.md) for the first fifteen
minutes: contain, preserve the trace and review pack, stop the path at the platform, then fix
the control and add a case. Escalate to the customer security owner when a disclosure crosses
a tenant or regulatory boundary.

## Upgrade the framework

1. Pin the framework version per engagement before work starts and upgrade on a deliberate
   cadence, not opportunistically. Check the installed version and generated provenance
   against the tree with `aid doctor`; a mismatch or drift is reported rather than assumed
   safe.
2. Upgrade the CLI and regenerate in a branch; `aid gen --check` and `aid validate` must pass,
   and `aid eval` must hold the accepted baseline.
3. Re-run `aid pack check` for projects using accelerator packs and `aid resolve --check` for
   every customer; upgrade packs and resolved specs in the same reviewed change.
4. Re-run the enterprise review pack, and refresh `aid review --evidence` for controls that
   changed deployment-side. Deploy per customer with the normal rollback plan.

## Practice-level operating cadence

- **Every change:** spec gates and eval gate in CI, resolved spec current, pack lock current.
- **Nightly:** run the portfolio CI recipe (`aid fleet --portfolio aid.portfolio.yaml` plus
  `aid report <artifacts>` and `aid pack check .`), publishing the report as a build artifact.
- **Per release:** record eval baselines, compare against accepted, record approvals.
- **Per customer review:** run `aid review <resolved> --evidence <file>` and keep the pack
  with the contract evidence.
