---
description: "What to do in the first fifteen minutes when an agent is wrong, leaking, expensive or down — and what to preserve so the fix is a gate rather than a guess."
---

# Responding to an agent incident

An agent incident is not a server incident with a different dashboard. The process is up,
the latency is fine, and the answers are still wrong -- or the model was talked into
disclosing a field it should have withheld, or one customer's spend is ten times its
ceiling. The first fifteen minutes decide whether you find the cause or merely the symptom.

This page is the order to work in. It assumes the delivery playbook was followed: the
project has a base spec, one overlay per customer, a trace sink, and an eval with a
baseline. Where it assumes something that does not exist, it says so rather than inventing
a command.

## The first five minutes

| Symptom | Read this first | Then |
| --- | --- | --- |
| Answers are worse | `aid report <artifacts>` for the customer's measured cost and eval drift | `aid eval --compare` against the accepted baseline |
| A field appears that should not | `observability.redact` and `observability.feedback.pii.redact` in the resolved spec | the trace sink for the run that carried it |
| Spend is climbing | `aid report <artifacts> --budget <usd>` | `aid cost --estimate` to compare the declared path with the measured one |
| Errors or timeouts | the generated app's logs and the trace sink's `errors` column | `aid doctor` for a declared control nothing produces |
| The build no longer passes | `aid validate --json` | the diagnostic's `path` and `hint`; do not edit `app/generated/` |

Two rules apply to all four:

- **Preserve before you change.** Copy the trace sink and the resolved spec for the affected
  customer somewhere the incident cannot overwrite them. An incident review without the
  run that caused it is a meeting.
- **Do not edit `app/generated/`.** It is rewritten on the next `aid gen`, so a fix there
  disappears and the incident returns. The fix belongs in the spec, in `app/business/`, or
  in a gate.

## Wrong answers

1. **Confirm it is a change, not a memory.** Run `aid eval --compare accepted.json
   --candidate candidate.json` with the baselines the promotion policy records. If the
   comparison refuses, the candidate is worse than what is in force and the answer is a
   revert of the merge that carried it -- not a new prompt written during the incident.
2. **Find the run.** `aid trace` lists the runs the sink holds; `aid trace export --dataset
   <name> --from <sink>` turns them into cases. Every case is tagged `unreviewed`, so do not
   wire the export straight into a CI gate: curate it first.
3. **Ask which input changed.** A prompt edit, a model pin bump and a tool contract change
   are the three candidates. `git log` on the resolved spec and `app/business/` answers
   which one moved, and the promotion record answers who approved it.
4. **Close the loop.** The curated cases go into the dataset, the dataset version is bumped,
   and the candidate is measured against the accepted baseline before merge. The incident
   becomes a case that fails the build if it recurs.

What this does not tell you: whether the model behaved badly on inputs the dataset does not
contain. A trajectory eval verifies policy and plumbing; it does not measure quality. Keep a
quality metric over real runs, and say plainly when the evidence is a sample rather than a
population.

## Unexpected disclosure

1. **Find the boundary that was supposed to hold.** The released text is bounded in one of
   two places: `observability.redact` at the recording boundary, and the guardrail stages
   that inspect input, output, retrieval and tool calls. `aid review` lists the redaction set
   and the guardrail actions; `aid validate --json` names any field the spec marks sensitive
   but does not withhold.
2. **Read the trace, not the prompt.** The generated app replaces a withheld field with
   `[redacted:<name>]` in the copy it records while the provider still receives the real
   value, so the sink tells you what was recorded. A field that appears in prose has no field
   name to bind, and the delivery playbook states that limit instead of hiding it.
3. **Stop the path.** There is no generated runtime kill switch yet. The fastest honest stop
   today is at the platform: revoke the tool credential the agent uses, scale the service to
   zero, or remove the model API key from the deployment's secret store. Each is a change to
   the customer's environment, not to the spec, so record it in the incident timeline.
4. **Fix the classification, not only the string.** If the run should never have carried the
   field, the fix is a narrower retriever filter, a stricter guardrail stage, or a smaller
   `dataClass` on the agent -- and a test case that carries the value. A redaction list that
   grew by one word has fixed one string.

Escalate to the customer's security owner the moment a disclosure crosses a tenant or a
regulatory boundary. The review pack is the artifact they will ask for, and it already
separates what the build proved from what it only accepted.

## Cost or latency spike

1. **Measure the fleet, not one request.** `aid report <artifacts> --budget <usd>` prints
   spans, cost, p95 latency and errors per deployment, with a dash for a deployment that
   recorded nothing. A dash is not zero, and a total across a partial fleet says how many
   deployments it covers.
2. **Compare the declared path with the measured one.** `aid cost --estimate` prints the
   pre-build per-run estimate for each eval target from the same committed catalog the cost
   gate uses. A measured cost far above the estimate usually means a wider prompt, a larger
   `topK`, a fallback to a more expensive model, or a retry loop.
3. **Check the ceilings that exist.** `maxCostBudget` and `maxTokensBudget` bound an agent
   invocation; `onBudgetExhausted: degrade` steps one rung down a declared alias ladder and
   records `degraded_from`. A delegation loop is the case per-agent budgets do not bound,
   because each delegated run has its own ceiling -- that gap is stated in the delivery
   playbook rather than papered over.
4. **Bound it before the fix.** Lower the customer's ceiling in their overlay, ship the
   resolved spec, and let the next run degrade or fail. A budget change is a reviewed diff,
   not an emergency edit to a running process.

## Outage or errors

1. **Separate the app from the dependency.** `aid report` counts error spans; the
   provider's own status and the customer's network are outside this build. The generated
   app pins a model id and prices it, so a provider deprecation is a spec change with a
   review, not a silent vendor default.
2. **Read what the build declares.** `aid doctor` names the declarations nothing produces --
   an alarm with no exported series, a control that is declared and ungated. An alarm that
   cannot fire is worse than no alarm, because no-data reads as healthy.
3. **Use the fleet table for scope.** `aid fleet --json` reports each customer's profile,
   region, ceiling and whether the resolved document still passes every gate *today*. A
   refused row is a customer whose next deploy would not build, which is an incident even if
   it is not paging yet.
4. **Roll back by resolving, not by editing.** Revert the overlay or the base to the
   committed revision, run `aid resolve <overlay> --check` to prove the resolved artifact
   matches, and redeploy the artifact your CI already built. Nothing in AID applies or rolls
   back for you; the apply and its credential are the platform's.

## What to preserve

| Artifact | Where it lives | Why |
| --- | --- | --- |
| The trace sink | `artifacts/<customer>/` (a downloaded copy) | The only record of what the runs actually did |
| The resolved spec | `customers/<customer>.spec.yaml` | What deployed, as a diff against a reviewed base |
| The accepted and candidate baselines | `app/evals/*.baseline.json` | The comparison that defines "worse" |
| The approval record | `app/approvals/<name>.md` | Who approved what, for the review |
| The proposal and the guardrail set | the resolved spec | The boundary that was supposed to hold |

Keep the copies outside the repository's generated tree. An incident review that reads a
file the next `aid gen` overwrote is reading a guess.

## What not to do

- **Do not widen a guardrail to restore traffic.** Lowering `block` to `flag` is
  `overlay/weakens-control` unless the base author permitted it, and the permission is a
  reviewed diff for a reason. If service must continue with a weaker control, that is a
  decision with a name and a date, not an incident-time edit.
- **Do not delete a failing eval.** A CI-gating eval cannot be removed by an overlay at
  all (`overlay/removes-eval`). Deleting the `gate.ci` flag while keeping the eval is the
  same refusal, because the check is gone either way.
- **Do not hand-edit the sink or the generated tree.** Both are rebuilt; the edit is lost and
  the evidence is contaminated.
- **Do not promote during the incident.** The loop ends in a merge that passed the comparison
  and carries an approval. An emergency merge that skips both is the next incident's cause.

## After the incident

The incident is not closed when service returns. It is closed when the same failure cannot
return quietly:

1. **A case.** The run that failed becomes a curated dataset case, with the version bumped.
2. **A gate, if the case is a configuration.** If a spec could have expressed it, add or
   tighten the diagnostic -- a new check is the only fix that reaches every customer.
3. **A test.** If the failure was in generated code, the conformance corpus or a golden
   fixture is where it lands, so the next regeneration cannot reintroduce it.
4. **A note in the runbook.** If the first fifteen minutes were improvised, this page is
   incomplete. The gap is the finding.

Read next: [Delivering to many customers](./delivery.md) for the controls this page assumes,
[Improving an agent over time](./improvement-loop.md) for the loop that turns the run into a
case, and [What AID enforces, and what stays yours](./boundary.md) for the row each control
belongs to.
