# RFC 0011 — The delivery operating model: doing agents at scale, repeatedly

| Field | Value |
| --- | --- |
| Status | **Proposed — for review.** Docs only; no feature code in this RFC. |
| Author | Agent-assisted analysis, 2026 |
| Phase | 0 (fit assessment + operating model). §8 proposes product increments. |
| Affects | `docs/` as proposed; §8 names the packages each increment would touch |
| Continues | [RFC 0001](./0001-agents-at-scale.md) (the six capability areas), [RFC 0010](./0010-capability-maturity.md) (what a shipped row may claim) |
| Verified against | spec `0.38`, `IR_VERSION` `0.5.0`, **30** gates, **20** CLI commands, **116** `ir/` codes, 77 conformance cases |

> **What this document is.** RFC 0001 answered *can the framework build the twentieth agent?* This
> document answers the question that comes after it: *how does a team run twenty agents for twenty
> customers without twenty projects?* It assesses the repository against the brief, states the
> mindset the repository already encodes, turns that mindset into a lifecycle with exit criteria,
> and names the gaps that stop the lifecycle from being repeatable.
>
> **What it is not.** It is not a feature list, a pricing model or a promise that every row below
> is generated. Where a claim is about what ships, it cites the file or the command that proves it.
> Where it is a proposal, it says so.

---

## 0. Summary

**The project fits the brief, and further than the brief assumes.** The brief asks for a mindset
and an approach covering infra/platform, engineering, workflow, harness, self-improvement,
observability and deployment. Six of those seven are already shipped as *gated* capability, not as
slides: `profile`, 30 build-time gates, two code targets and four deployment targets, durable runs,
trajectory evals, an OTLP exporter with four metric series, alerts as code, trace→dataset export,
a promotion gate, overlays, a fleet table and a review pack. [RFC 0001](./0001-agents-at-scale.md)
records eight phases shipped; this repository is the evidence.

**What is missing is not another capability. It is the operating model around the capabilities.**
The compiler is mature; the *practice* is implicit. Today the delivery method is spread across
[`docs/guide/delivery.md`](../guide/delivery.md) (the order of operations),
[`docs/guide/boundary.md`](../guide/boundary.md) (what stays yours) and
[`docs/guide/improvement-loop.md`](../guide/improvement-loop.md) (the loop). A platform lead has to
synthesise all three before they can answer a customer's first three questions: *what will this
cost, who owns it at 2am, and how do we add the next customer?*

**Three asymmetries define the remaining work.**

1. **Build is stronger than operate.** Every control is enforced at build time; very little is
   controllable at run time. There is no kill switch, no quota and no generated way to accept a
   production quality signal without a person turning on environment variables.
2. **Silo is assumed; pool is undecided.** The unit of delivery is one resolved spec and one
   deployment per customer. That is the right default for enterprise isolation and the wrong
   economics for fifty mid-market customers. `design.md` defers `tenant` to a "multi-tenant control
   plane" the project has deliberately refused to build — but pooled *runtime tenancy* and a hosted
   *control plane* are not the same thing, and the distinction is currently undrawn.
3. **Artifacts are excellent; organisation is unwritten.** There is no owner field, no team
   topology, no RACI, no cadence and no maturity ladder. At twenty customers, those are the things
   that decide whether the practice scales — not the gate count.

**The recommendation.** Adopt the doctrine in §2 as the delivery method, use the lifecycle in §3
and the maturity ladder in §5 as the customer-facing framework, and ship the four cheap increments
in §8 wave 1 this round. Treat tenancy (§8 P9) as its own design round, because it is the one
decision that changes the economics of the whole model.

---

## 1. Does the project fit the brief?

### 1.1 The fit, dimension by dimension

| Dimension | What the customer asks | What ships today | Refused or driven by | What stays yours | Fit |
| --- | --- | --- | --- | --- | --- |
| **Infra / platform** | "Where does it run, who can reach it, what do we keep?" | `deployments` across `serverless`, `container`, `batch`, `edge`; clouds `aws`, `gcp`, `azure`; `kubernetes` + Helm; OpenTofu and CDK; region, audit sink, network ingress/egress; managed runtimes (`aws-agentcore`, `gcp-agent-platform`) | `deploy`, `kubernetes`, `network`, `profile`; `aid infra` | The account, the apply, the VPC peering, the CNI, the certificate | **Strong** |
| **Engineering** | "Can we change it without breaking it?" | Spec `0.38`, IR `0.5.0`, generator SDK, `py-fastapi` + `ts-vercel`; `app/generated/` vs `app/business/`; manifest hashes; `aid eject`; 77 conformance cases; golden files | `capability`, `normalize`, `referential`; `aid gen --check` | Prompts, tool bodies, business rules | **Strong** |
| **Workflow / agents** | "What can it do, and when does it stop?" | Loop with required `maxSteps`; token/cost budgets + one-rung degrade; handoffs and delegates with cycle detection; HITL pause/resume; signed checkpoints; durable state; four memory tiers; `native`/`deepagents` | `agents/*`, `hitl/side-effects`, `state`, `resume`, `approvals` | The approver's identity, and authentication in front of `/agents/resume` | **Strong** |
| **Harness** | "How do we know it got worse?" | 10+ metric kinds, 7+ measured; trajectory evals on an `agent:` target; red-team corpus (`aid guard`); eval coverage; baselines; promotion policy; recorded transcripts with a `provenance:` line | `eval-coverage`, `evals/trajectory`, `evals/metrics`, `evals/promotion` | The cases, the curation, judge calibration | **Strong offline, thin online** |
| **Self-improvement** | "How does it get better rather than older?" | `aid trace export` → dataset; `unreviewed` tag; `aid eval --baseline` / `--compare`; approval record; merge-is-promotion; `ir/prompt-version-stale` | `evals/promotion`, `feedback`; `aid trace`, `aid eval` | The curation and the merge | **Complete on paper, manual in practice** |
| **Observability** | "What happened, and what did it cost?" | OTel GenAI spans and four exported series (`agent.cost`, `agent.tokens`, `eval.cost`, `eval.latency.p95`); OTLP exporter; redaction at capture; alerts as code; `aid trace`, `aid cost`, `aid report` | `observability/export`, `observability/alerts`, `feedback` | A collector, dashboards, on-call | **Strong** |
| **Deployment** | "How does it get promoted safely?" | Dockerfile, generated CI, infra plan, `aid review`, fleet table, `aid report --budget` | `deploy`, `profile`, `approvals`; `aid infra`, `aid fleet`, `aid review` | The apply, environment promotion, rollback | **Strong, missing promotion** |

### 1.2 Where the brief and the repository disagree

| Brief assumption | Reality | Evidence |
| --- | --- | --- |
| "Agents are a single generated tool loop." | A loop with budgets, handoffs, delegation, HITL, durable state and two engines. | `runtimes/python/src/aid_runtime/agents/`, gates 7–10 |
| "We need evals." | Evals are already a gate, a runtime runner, a trajectory checker and a promotion policy. | `evals/*` gates, `aid eval --compare` |
| "We need observability." | Spans *and* metrics export, redaction, alerts as infrastructure, a fleet report. | `telemetry.py`, `modules/alerts/`, `aid report` |
| "We need repeatability." | Overlays, `aid resolve`, `aid fleet`, two golden-path templates. | `docs/guide/delivery.md` |
| "We need deployment." | Four targets, three clouds, Helm, generated CI — and no environment-promotion model. | §8 P4 |
| "We need a framework for doing this repeatedly." | **This is the gap.** The capabilities exist; the operating model does not. | §2–§7 |

### 1.3 The verdict in one sentence

> AID already answers *"can we build it?"* with a gate; it does not yet answer
> *"can we run this as a practice?"* with a lifecycle — and that second answer is what a customer
> buys when they ask for agents at scale.

---

## 2. The mindset: gate, generate, measure, merge

The repository already has a doctrine. It is stated in pieces — [RFC 0001 §2](./0001-agents-at-scale.md),
`design.md` §4, `docs/guide/boundary.md` — but never as one method a delivery team can be trained
on. This section states it once, as four verbs. Each verb is a discipline, and each has a test that
tells you whether it is being practised or merely recited.

### 2.1 Gate — a control is a refusal, or it is a paragraph

**The discipline.** If a configuration is unsafe or impossible, the build refuses it with a named
diagnostic naming the field and the fix. A control that exists only in a document is not a control.

**At customer twenty.** The twentieth team's mistake is caught by the same gate as the first
team's, in their own CI, before any code exists.

**The test.** Can you name the diagnostic? If the answer is "we review for that", it is a
paragraph. Run `aid validate --json` and read the diagnostics, not the exit code alone.

### 2.2 Generate — generate the plumbing, own the judgement

**The discipline.** Anything non-differentiating is generated, byte-stable and regenerable. The
customer owns the spec, the prompts, the tool bodies and `app/business/`; the generator owns
`app/generated/`; `aid eject` transfers ownership without breaking the app.

**At customer twenty.** A control added in March reaches all twenty on their next `aid gen`, as a
reviewable diff — not a manual port.

**The test.** Is the change in a file the generator rewrites, or in `business/`? If a delivery
engineer is editing `app/generated/`, the boundary has moved and the next regeneration will fight
them.

### 2.3 Measure — goldens for code, evals for behaviour

**The discipline.** Two regimes, never one. Deterministic output is proved by golden files; model
behaviour is proved by eval suites with regression budgets. A feature is not done until it has an
eval.

**At customer twenty.** A prompt edit that makes one customer's answers worse fails that customer's
build, not a dashboard nobody reads.

**The test.** Does the eval have a baseline, a dataset version and a gate that fails the build?
An eval with `gate.ci: false` is a number to look at, not a control. A scripted trajectory eval
proves plumbing, not quality — the `provenance:` line says which one ran.

### 2.4 Merge — promotion is a human act, not a switch

**The discipline.** Nothing auto-promotes. A candidate is a branch, the comparison is a gate, the
record is a committed approval, and the promotion is the merge that carries the bumped prompt
version. There is no hosted experiment tracker and no deploy button.

**At customer twenty.** "Who approved what, for which customer, and when" is answered by `git blame`
on the record and by `aid fleet` for the overlay it belongs to.

**The test.** Can you produce the approval record and the comparison that preceded it? If the
answer is a Slack thread, the loop is not closed.

### 2.5 The two words that keep the doctrine honest

**Declared ≠ generated ≠ enforced.** Every control has a maturity: `emitted`, `enforced`, `runtime`
or `tooling`. A row that says "nothing is generated" is not a shipped feature — that is the rule
[RFC 0010](./0010-capability-maturity.md) made mechanical. The same vocabulary should govern the
delivery conversation: never tell a customer a control is "in place" when the build only *accepted
the declaration*. `aid review` exists precisely to keep proved and declared apart.

**One base, one delta.** Variation is a reviewed diff, never a fork. A customer file may only move
the paths the base opened, within the bounds the base declared; a control cannot be weakened unless
the base author wrote `allowWeaken: true` on that exact path.

---

## 3. The approach: a six-stage lifecycle with exit criteria

The four verbs become the delivery sequence below. The rule that makes it a lifecycle rather than a
checklist is the last column: **you may not leave a stage until its evidence exists.** Each stage is
cheap to run and hard to fake.

```mermaid
flowchart LR
  A["0 Frame<br/>profile · tenancy · owner"] --> B["1 Baseline<br/>template · validate · gen"]
  B --> C["2 Harden<br/>guardrails · evals · red-team"]
  C --> D["3 Package<br/>infra · CI · alarms"]
  D --> E["4 Launch<br/>resolve · fleet · approval"]
  E --> F["5 Operate<br/>report · export · compare"]
  F -->|quarterly promotion| E
```

| Stage | The question it answers | Commands | Exit evidence | Refuse to proceed if |
| --- | --- | --- | --- | --- |
| **0 Frame** | Should this be an agent at all, and who owns it? | none — a one-page decision record | Profile, tenancy mode, data classes, success metric, budget ceiling, named owner, on-call | No owner, no success metric, no data classification, no tenancy decision |
| **1 Baseline** | Can we stand up the golden path? | `aid init --template`, `validate`, `gen`, `dev` | A traced run, one passing eval, `aid gen --check` clean | No eval, no trace, a hand-edited generated file |
| **2 Harden** | Are the controls real? | `aid guard --red-team`, `aid eval`, `aid validate` | `aid review` with every declared-only row fixed or in a signed risk register; a red-team baseline | A write tool without approval, a route without an input guardrail, a vacuous eval |
| **3 Package** | Can it land in their account? | `aid infra`, `aid package`, `aid doctor` | A plan in a sandbox, alarms with producers, audit sink named, `doctor` clean | An alarm with no producer, enterprise without region/audit, no rollback named |
| **4 Launch** | Is it safe to turn on? | `aid resolve --check`, `aid fleet`, `aid eval --compare` | Resolved spec committed, CI green, approval filed, fleet row `ok` | A `refused` fleet row, a promotion without a baseline, enterprise without approval |
| **5 Operate** | Is it getting better? | `aid report --budget`, `aid trace export`, `aid eval --compare` | SLOs met, dataset version bumped, cost per successful task in budget, a quarterly promotion | No baseline, no owner, no runbook entry |

### 3.1 The two stages people skip

**Stage 0 is the one that decides the project.** The brief's seven dimensions are technical, but the
failure mode at scale is commercial: an agent built for a question nobody asked, owned by nobody,
with no way to tell whether it worked. The decision record is one page, and every later stage reads
it. Four questions are non-negotiable:

1. **Agent or pipeline?** A workflow that must stop before a refund belongs in a pipeline with
   `requiresApproval`, not in an agent loop. An open-ended research task belongs in an agent.
2. **Silo or pool?** See §7.3. This is the tenancy decision, and it changes the cost curve.
3. **What is the success metric?** A business metric and an eval metric, both named. "Better
   answers" is not a metric.
4. **Who is on call at 2am?** If the answer is nobody, the agent is not ready for stage 4.

**Stage 5 is the one that never ends.** It is a cadence, not a project. The mistake is treating
launch as the finish line; the improvement loop is the product, and a delivered agent with no
baseline and no owner is a liability that answers questions.

### 3.2 What each stage produces, in the tree

```text
frame/decision.md            profile, tenancy, data classes, owner, success metric
app/app.spec.yaml            the base: agent, gates, overridable paths
app/business/                prompts, tool bodies, the judgement
app/generated/               regenerated plumbing (never edited)
customers/<c>.yaml           one overlay per customer
customers/<c>.spec.yaml      the resolved document that deploys
app/approvals/<c>.md         the recorded approval for a promotion
artifacts/<c>/               trace sink + recorded baseline, downloaded
```

That tree is the whole method. If a delivery cannot point at each file, it is not using the model.

---

## 4. Two tracks, and why the profile is the contract

The tracks are not invented sales tiers. They are exactly what `profile: enterprise` already refuses
to build without — the gate is the product, so the packaging should follow the gate rather than a
price sheet.

| Concern | **Standard** (mid-market) | **Enterprise** |
| --- | --- | --- |
| Profile | `profile: standard` | `profile: enterprise` |
| Tenancy | Silo by default; pool is the §8 P9 decision | Usually silo (residency/isolation), but logically independent of profile |
| Region | Optional (and allowed) | Required on every deployment (`ir/profile-region`) |
| Audit sink | Optional (and allowed) | Required (`ir/profile-audit`) |
| Network | Public ingress acceptable | Private ingress + `allowFrom` (`ir/profile-network`) |
| Identity | Your own, in front of the app | `identity.verifiedBy: aid` with JWKS (`ir/profile-identity`) |
| Approvals | Optional | Required on production (`ir/profile-approvals`) |
| Durable state | Warned if a pausable agent has none | Required, with a signing key (`ir/resume-replay-weak`) |
| Evals | `gate.ci` on each HTTP pipeline warns if absent | Refused if absent (`ir/eval-uncovered`) |
| Trajectory eval | Recommended | Required for a served agent (`ir/eval-trajectory`) |
| Redaction set | Fields you name | Must name what it records (`ir/security-redaction-incomplete`) |
| Promotion | A comparison | Comparison + approval record (`ir/promotion-approval`) |
| Review | `aid review` optional | `aid review` is the agenda for the security review |
| Time to first value | ~2 weeks | ~6–10 weeks |
| Cadence | Monthly review | Weekly report, quarterly control review |

### 4.1 The routing questions

Ask these eight before choosing a track. The first five are usually decisive.

1. Is there a residency or data-sovereignty clause? → **Enterprise**
2. Does the agent write to a system of record? → `state` + `requiresApproval`, either track
3. Is a human decision part of the loop? → HITL + approval policy
4. Must the customer's IdP verify the caller? → `identity.verifiedBy: aid`
5. Will an auditor read the evidence? → audit sink + review pack + promotion approval
6. More than ~15 customers on one base? → **the tenancy decision (§8 P9)**
7. Is traffic spiky or tenant-contended? → quotas (§8 P10)
8. Who answers at 2am? → ownership metadata (§8 P1) + runbook (§8 P6)

### 4.2 The profile is a contract, not a label

Two rules keep the tracks honest:

- **A profile is a set of refusals, not a badge.** `profile: enterprise` is not a promise about the
  vendor; it is the build refusing the document until region, audit, network, identity, approvals
  and export are declared. If the customer wants the badge without the controls, the answer is
  `standard`.
- **A control is only "in place" when its maturity says so.** The boundary table names, per row,
  what is generated and what is yours. A private network is declared and selects a module; token
  verification is generated only under `verifiedBy: aid`; the resumed run is written to the store.
  Say which, every time.

---

## 5. The maturity ladder: what "at scale" means, measurably

A customer is at a level when the evidence exists, not when the contract is signed. The ladder is
also the honest answer to "are we done?".

| Level | Name | Evidence in the tree | What it buys | What it does not buy |
| --- | --- | --- | --- | --- |
| **L0** | Ad hoc | No spec, no eval, a demo | A pilot | Any answer to "did it get worse?" |
| **L1** | Compiled | `validate`, `gen`, `gen --check` clean | Reproducible builds; impossible specs refused | Behaviour measurement |
| **L2** | Measured | Eval-gated CI, a baseline, a trace sink | Regressions fail the build; cost is visible | An enterprise review |
| **L3** | Controlled | `profile: enterprise` passing; `aid review`; `aid fleet`; `aid report` | A security review has an agenda; the fleet is one table | Improvement on its own |
| **L4** | Self-improving | Trace→dataset→compare→promotion, on a cadence, with an approval | The agent gets better rather than older | Auto-promotion; model quality from a scripted eval |

**L2 is a legitimate stopping point for mid-market.** A customer who never intends to run a
quarterly promotion still gets the two things that matter most: refused impossible specs and a
regression gate. Selling L4 to a team with no owner for the cadence produces an approval file nobody
reads.

**L3 is a contract, not a certification.** It says the controls are declared, gated and — where the
boundary says so — generated. The four rows in
[`docs/guide/boundary.md`](../guide/boundary.md#the-four-rows-that-decide-your-plan) are the ones
that remain yours, and a customer at L3 has a name against each.

**L4 is a practice.** The loop is manual by design: a person curates the dataset, a person approves
the promotion, a person merges. Automating any of those three would replace a control with a guess.

---

## 6. The team: who owns what at twenty customers

The model only scales if the base and the customer files have different owners. The anti-pattern is
one delivery team per customer, each forking the base — that is the failure the overlay mechanism
exists to prevent.

| Artifact | Platform owner | Delivery engineer | Customer |
| --- | --- | --- | --- |
| Base spec (`app/app.spec.yaml`) | **A/R** | C | I |
| Overlay + resolved spec | C | **A/R** | I |
| `app/business/` | I | **A/R** | C |
| `app/generated/` | **A/R** | I | I |
| Evals and datasets | C | **A/R** | I |
| Promotion approval | C | R | **A** |
| Identity, VPC, approvals, data | C | C | **A/R** |
| Runbook and on-call | C | R | **A** |

`A` = accountable, `R` = responsible, `C` = consulted, `I` = informed.

**Indicative ratio.** One platform owner per 10–20 deployments; one delivery engineer per 3–5
customers; shared on-call until L3, then a named rotation per customer. These are starting points,
not laws — the point is that the ratio is a decision, and it changes when tenancy changes.

**Three anti-patterns to refuse by name.**

1. **A fork per delivery team.** The base moves in March; nineteen customers get the control and one
   does not. The overlay is the answer, and `overlay/path-not-overridable` is the enforcement.
2. **The overlay as a dumping ground.** If a path is opened for one customer "just this once", the
   base has stopped being the product. Open it in the base, with a bound, or refuse.
3. **The platform team owning prompts.** Prompts are the customer's judgement. A platform team that
   edits them has taken on the one part it cannot evaluate.

---

## 7. The cadence and the economics

### 7.1 The cadence

| When | What | Owner | Refusal that catches the miss |
| --- | --- | --- | --- |
| Every change | `validate`, `gen --check`, `eval`, `eval --compare` | Delivery engineer | The PR is red |
| Weekly | `aid fleet`, `aid report --budget`, triage refused rows | Delivery lead | A `refused` row in the fleet table |
| Monthly | Dataset curation + version bump, model-pin review, redaction review | Platform owner | `ir/prompt-version-stale`; an unpriced pin |
| Quarterly | Promotion, control review, upgrade, tenancy review | Platform + customer | `ir/promotion-approval`; a drifted base |

### 7.2 The cost model

```text
cost per customer per month =
    deployment   (infra + ops: database, network, on-call)
  + run          (tokens + eval spend)
  + change       (prompt/model bumps, re-recordings)
  + audit        (review hours)
```

AID collapses **build** (a new customer is an overlay, not a project) and **change** (regeneration is
reviewable and gated). It does **not** collapse **run** (tokens are tokens), **deployment** (each
silo needs its own infrastructure) or **audit** (a person reads the pack). Anyone selling "agents at
scale" on the assumption that the framework makes operations free is selling the wrong thing.

### 7.3 Silo or pool: the decision that changes the curve

| | **Silo** (one deployment per customer) | **Pool** (one deployment, tenant-scoped) |
| --- | --- | --- |
| Isolation | Physical | Logical — enforced by filters and policy |
| Blast radius | 1 customer | Every customer |
| Per-customer cost | Linear | Sub-linear |
| What it needs | The current model | Tenant key, per-tenant filters, quotas, per-tenant budgets, and a control plane you now own |
| What it refuses | Nothing | A shared failure, a noisy neighbour, a filter bug that shows one customer another's data |
| Enterprise fit | Natural | Only with a residency/isolation exception |
| Mid-market fit | Correct at 5, expensive at 50 | The economic answer, if isolation is acceptable |

**The rule.** Stay silo while `deployment count × per-deployment ops cost` is below the cost of
building and operating pooled tenancy plus the expected cost of a cross-tenant failure. Revisit when
deployment count passes ~20, when contract value is low and churn high, or when a customer asks for
a shared assistant across tenants.

**The crucial distinction.** `profile` and tenancy are orthogonal. An enterprise customer can be
pooled if they accept logical isolation with a contract behind it; a standard customer can be siloed
if their data is sensitive and their volume is low. Confusing the two is how a mid-market product
gets sold an enterprise architecture it cannot afford.

**Why this is not a control plane.** Pooled runtime tenancy is a compiler feature: the generated app
reads a tenant key from the principal and binds it into every store read, every budget and every
trace attribute. It needs no AID-hosted service. The thing RFC 0001 refuses — a server that knows
your customers — remains refused.

---

## 8. Gaps that block the model, and the smallest increments

Ordered by value-to-effort first, then by strategic weight. Each row names the evidence that the gap
is real, not assumed.

### Wave 1 — cheap, and every one of them is a delivery blocker

| # | Gap | Why it blocks the model | Smallest increment | Effort |
| --- | --- | --- | --- | --- |
| **P1** | **No ownership or data-class metadata.** `agents[]` has no `owner`, `dataClass` or `criticality`; the schema has none of the three. | At twenty customers the fleet table cannot answer "who owns this, what data does it touch, what happens if it fails?" — the three questions every incident asks. | Additive keys `project.owner`, `agents[].owner`, `pipelines[].owner`, `agents[].dataClass`, `pipelines[].dataClass`; `profile: enterprise` refuses any agent or pipeline without them; `aid fleet --json` and `aid review` print them. | S |
| **P7** | **`design.md` is stale in a repository whose brand is honesty.** It says Phase 0/1, six gates and a shorter CLI; the tree is at spec `0.38`, 30 gates and 20 commands, and the README calls it "authoritative". | A new delivery engineer reads it and forms the wrong mental model; a customer's architect who reads it finds a status claim the build contradicts. | Freeze it as the *original design record* with a banner and remove its status tables, or regenerate the status from `GATES` and `COMMANDS` in `scripts/docs-claims.mjs`. | S |
| **P6** | **No incident runbook.** No `on-call`, `runbook`, `kill switch` or `circuit breaker` anywhere in `docs/`. | Stage 5 has an exit criterion nobody can meet; the first incident is improvised. | `docs/guide/incident-response.md`: four scenarios (wrong answer, data leak, cost spike, outage) × the first 15 minutes × the command or gate that helps. | S |
| **P5** | **No pre-build cost estimate.** The static estimate exists inside `ir/cost-budget-exceeded`, but no command prints it. | The first commercial conversation happens before a spec exists, and the answer today is "run it and see". | `aid cost --estimate` (or `aid report --estimate`) printing per-run and per-1,000-run cost from the same catalog the gate uses, with the same honesty about what is unmeasured. | S |

### Wave 2 — medium, and each closes an asymmetry

| # | Gap | Why it blocks the model | Smallest increment | Effort |
| --- | --- | --- | --- | --- |
| **P2** | **The loop's first arrow is manual.** `observability.feedback` is declared-only; no feedback endpoint is generated; trace capture needs two env vars set per deployment. | At twenty customers, "turn on the loop" is twenty manual acts, so it does not happen. The improvement loop is the product, and its intake is a person. | First: a template CI job that runs `aid trace export` on a schedule from the artifact directory, plus a documented sampling policy and `--since`/`--sample` flags. Later: a generated `POST /feedback` route under an explicit spec key. | M |
| **P3** | **No runtime kill switch.** Budgets degrade; tools cannot be disabled without a redeploy. No `feature flag`, `circuit break` or `kill switch` exists. | Enterprise incident response needs "stop this tool / this agent / this customer now". A redeploy is not an incident response. | Generated `runtime.controls` (`env` or `file`) reading a JSON control document; disable a tool, an agent or a tenant; a `ToolDisabled` refusal; the runbook in P6 documents the break-glass. | M |
| **P4** | **No environment-promotion model.** `deployments` is a map, but nothing binds dev→staging→prod, and `approvals` is per deployment. | Change control asks "was this exact artifact promoted?"; today the answer is "we ran `aid gen` again". | A guide that defines one `deployments` key per environment and `aid resolve --check` per environment; a gate that refuses an enterprise `prod` with no `approvals` (exists) and a documented promotion checklist. `aid promote` only if the guide proves insufficient. | M |
| **P8** | **No tool contract tests.** Tool bodies are the customer's; a tool change is silent until an eval catches it. | At twenty customers, a shared tool change is a fleet-wide risk with no contract test. | Generate a contract suite from each tool's declared input/output types (schema validity, idempotency where declared, timeout), run it under `aid eval` and in generated CI. | M |

### Wave 3 — strategic, and it is a design round of its own

| # | Gap | Why it blocks the model | Smallest increment | Effort |
| --- | --- | --- | --- | --- |
| **P9** | **Tenancy is undecided.** `design.md` defers `tenant` to a multi-tenant control plane the project refuses to build; the current model is one deployment per customer. | Mid-market economics at 50 customers are hostile to 50 silos; enterprise isolation is hostile to one pool. The model is silent on the choice. | A `tenancy` block (`mode` as `silo` or `pooled`, `key: <claim>`); a gate that refuses `pooled` unless every retriever and store read binds the tenant key, and every agent declares a per-tenant budget; a generated tenant-scope helper. Non-goal: a hosted control plane. | L |
| **P10** | **No quotas or capacity model.** `concurrency` exists in the schema, but no per-tenant request/token quota. | Pooled tenancy without quotas is a noisy-neighbour incident waiting to happen; silo fleets still need per-customer ceilings. | Per-tenant request and token ceilings that pair with the P9 key, enforced in the gateway and reported in `aid report`. | M |

**Why this order.** Wave 1 is documentation and additive metadata; it makes the lifecycle usable
this quarter. Wave 2 closes the operate-side asymmetries. Wave 3 is the one that changes the
economics, and it should not be smuggled into a patch release — it deserves its own RFC, its own
gates and its own fixtures.

---

## 9. What not to build

The temptation at this point is to add a platform. The repository's strongest asset is that it has
refused to. Keep refusing these:

- **A hosted control plane, a customer registry or an experiment tracker.** `aid fleet` reads a
  directory; `aid report` reads a directory; promotion is a merge. A server is a thing to keep
  running and a thing to lose.
- **Auto-promotion.** The loop ends in a human act. An automatic promotion replaces a control with a
  guess.
- **Generated dashboards.** Alerts are a closed list with a numeric threshold; a dashboard is an
  open-ended layout. A generated dashboard that guesses at the panel that matters is worse than the
  console click it replaced.
- **A general orchestration language.** The spec is a declaration of an app, not a replacement for
  LangGraph.
- **Multi-tenant *control plane*.** Different from pooled *runtime* tenancy (§7.3). The first is a
  server that knows your customers; the second is generated code that reads a tenant key. Only the
  second is on the table.
- **Fine-tuning.** Out of scope until the eval harness can prove it helped.

---

## 10. Open questions for review

1. **Is silo the right default for mid-market, or should the framework offer pool from day one?**
   The economics say pool; the isolation story says silo. §7.3 is the argument, not the answer.
2. **Is `profile` enough, or does the ladder need a third track?** A regulated customer with a
   low-volume workload may want enterprise controls on a standard budget. Today the answer is
   "declare the controls you need; the profile only adds requirements", which may be enough.
3. **Who contractually owns the four boundary rows?** Identity, authorization, resume and durable
   state are the rows a security review asks about first, and each has a name in the delivery plan.
   Should the review pack carry a signature line?
4. **What is the unit of repeatability — the spec, the overlay, or a delivery pack?** The model says
   the overlay. A "delivery pack" (decision record + overlay + eval dataset + runbook) might be the
   artifact a customer actually buys.
5. **Should the operating model ship as prose or as a template?** A `--template delivery` that
   scaffolds the decision record, the overlay skeleton and the runbook would make the method
   executable, at the cost of one more golden path to keep green.
6. **Should `aid fleet` grow an inventory mode?** One row per customer is right for delivery; one
   row per agent, with owner and data class, is right for governance. They may be two commands.

---

## 11. Decision requested

1. **Adopt §2 as the delivery doctrine** — gate, generate, measure, merge — and §3/§5 as the
   customer-facing lifecycle and maturity ladder.
2. **Approve wave 1 (P1, P5, P6, P7)** for the next round. All four are additive or documentation
   only; none changes the spec language except P1's optional keys, which should bump `specVersion`
   additively and carry fixture pairs.
3. **Schedule tenancy (P9) as its own design round**, with §7.3 as the brief and pooled runtime
   tenancy explicitly separated from the control plane the project refuses.
4. **Confirm the framing**: the framework's next job is not more capability. It is making the
   capability operable by a platform team of three, for twenty customers, with a named owner for
   every row that stays theirs.
