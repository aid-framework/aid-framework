---
description: "The delivery boundary, row by row: what the build refuses with a named diagnostic, what is generated for you, what stays yours to provide, and the risk that remains if you provide nothing."
---

# What AID enforces, and what stays yours

A customer's security review asks one question about every control: *who enforces this, and
what happens if it is missing?* This page answers it in the same shape for every concern, so
the answer can be read rather than inferred from the generated tree.

The rule the table keeps is the project's rule. **A row whose second column is empty is not a
control**: it is a concern you own, and saying so is more useful than a green checkmark. Nothing
in the fourth column is a caveat hidden in generated code — every one of them is either refused
at build time or written down here, in [the delivery playbook](./delivery.md), and in the
reference page for the construct.

## The boundary in one table

<!-- boundary-table:start -->

| Concern | What the build refuses | What is generated | What you provide | Residual risk if you provide nothing |
| --- | --- | --- | --- | --- |
| Profile selection | `ir/profile-unknown` (refusal) — a profile AID does not define | The profile's requirements, as refusals on every deployment | The choice: `standard` or `enterprise` | `standard` ships with weaker required controls, by design |
| Ownership and data class | `ir/owner-missing` (refusal) — an enterprise document, agent or pipeline with no declared owner<br>`ir/data-class-missing` (refusal) — an enterprise agent or pipeline with no declared data class | Nothing: the labels are declarations the build checks for presence. `aid fleet` reports the owners a fleet declares, and `aid review` lists every label as an item to confirm | The team that answers for the service, and the highest data classification it may handle | The build proves a label is present, not that the team exists or that the classification is correct |
| Region pin | `ir/profile-region` (refusal) — enterprise with no region pinned | The region in the OpenTofu modules | The region, and the residency obligation it satisfies | Nothing places data in a region you did not name; the obligation itself is yours |
| Audit sink | `ir/profile-audit` (refusal) — enterprise with no audit sink pinned<br>`ir/audit-target` (refusal) — an audit sink the cloud a deployment names cannot serve | The log group or sink, and the archive only when the document pins one | The sink you already own, its retention, and someone who reads it | AID emits the sink, never its contents or its policy |
| Private network | `ir/profile-network` (refusal) — enterprise with no private `network.ingress` (or the retired `private` flag)<br>`ir/network-ingress` (refusal) — a `network.ingress` outside `public`, `internal` and `private-link`<br>`ir/network-ingress-unsupported` (refusal) — a `private-link` placement, which AID names but does not create<br>`ir/network-target-incapable` (refusal) — an `internal` placement on a target with no ingress to place<br>`ir/network-allow-from` (refusal) — `internal` with no `allowFrom`, `allowFrom` on a `public` placement, or an entry that is not a CIDR<br>`ir/network-ingress-conflict` (refusal) — two `container` deployments in one document that want different placements<br>`ir/network-egress-unsupported` (refusal) — `egress: declared-only` on a target whose emitters place no workload egress rule<br>`cli/infra-cloud-egress-unsupported` (refusal) — `egress: declared-only` on a target whose emitter writes no rule for the pinned cloud | The container module builds a two-AZ VPC with one NAT gateway when you do not supply `vpc_id`, and an `ingress: internal` deployment gets an internal load balancer admitting only `allowFrom`; a `kubernetes` deployment gets a `NetworkPolicy` admitting the same ranges. `egress: declared-only` replaces the blanket rule with DNS, HTTPS and the private ranges on `container`; on `serverless` it attaches the function to the VPC you name behind its own restricted security group carrying the same rules; on `kubernetes` it writes a `NetworkPolicy` that subtracts the instance metadata range; the agent runtime is generated with `network_mode = "PUBLIC"` | Your VPC, its two private subnet ids, a route out of them and the peering, the DNS, and a CNI that enforces the policy | The placement selects the topology; that your ranges reach it, that the VPC is peered and that the name resolves are your network’s. A `NetworkPolicy` is enforced by the CNI, so on a cluster whose CNI ignores the policy API it applies and blocks nothing -- and a security group cannot subtract a range, which is why only the cluster form excludes the metadata endpoint by name. A `serverless` deployment can never be privately placed, so `declared-only` bounds what it calls, not who calls it, and the attachment still needs a route out that the generator does not build. On a cloud whose `serverless` path emits no egress rule at all the declaration is refused at `infra gen`, because the gate cannot see the cloud a deployment will be pinned to |
| Input and output guardrails | `ir/profile-guardrail` (refusal) — enterprise with no guardrail inspecting model output<br>`ir/security-input-guardrail` (refusal) — caller text reaching a prompt with no input guardrail | The guardrail call, before the model and after it | The class, threshold and fallback | A classifier is not a policy: its accuracy is the limit |
| Redaction of recorded text | `ir/security-redaction-incomplete` (refusal) — a trace config that is on but does not redact a sensitive field<br>`ir/feedback-pii` (refusal) — a feedback signal with no retention, or a persistent one whose `pii.redact` misses a sensitive field | The redaction at the recording boundary, and the same set applied by `aid trace export` | The field names, and the fields' owners in your data | A value that arrives only in prose has no field to match and is recorded as written |
| Change approval | `ir/profile-approvals` (refusal) — enterprise production with no approval policy, or one that cannot gate<br>`ir/hitl-side-effect` (refusal) — a side-effecting tool with no approval policy<br>`ir/resume-owner-unbound` (refusal or warning) — a pausable agent whose deployment names no `identity.verifiedBy`; `enterprise` from spec 0.34 refuses it; `standard` warns | The pause, the signed checkpoint and the resume route | Someone to approve, and authentication in front of `/agents/resume` | A checkpoint proves the app issued it, not that the holder should have it |
| Cluster placement | `ir/kubernetes-block-misplaced` (refusal) — a `kubernetes` block on a deployment whose target is not `kubernetes`<br>`ir/kubernetes-ingress-class` (refusal) — a kubernetes ingress that names no class, or one that is not a DNS label<br>`ir/kubernetes-ingress-tls` (refusal) — an `enterprise` kubernetes ingress with no `tlsSecret` | The chart -- a `Deployment`, a `Service` matching its pod labels, and an `Ingress` when one is declared -- with the namespace on every namespaced object | The cluster: an ingress controller that honours the `ingressClassName`, and a TLS secret that exists in that namespace | The gate proves the ingress is addressable on paper. Nothing checks the controller is installed or the certificate is issued, so a chart that applies cleanly can still serve a 404 or an expired cert |
| Identity and token verification | `ir/profile-identity` (refusal) — enterprise with no identity, or an identity kind AID does not define<br>`ir/identity-verified-by` (refusal) — enterprise with an identity and no named verifier<br>`ir/identity-kind` (refusal) — a generated verifier asked for a token protocol it cannot check<br>`ir/identity-audience` (refusal) — a generated verifier with no audience pinned, or one it cannot compare<br>`ir/identity-keys` (refusal) — a generated verifier with no named signing-key source<br>`ir/identity-conflict` (refusal) — deployments that ask for a generated verifier and disagree about the provider | The verifier itself when the deployment writes `verifiedBy: aid` -- `JwksVerifier`, fetching `identity.jwksUri`, checking the signature over the OIDC algorithms and comparing `iss`, `aud` and `exp` -- and otherwise one `current_principal` dependency whose default principal is anonymous | The verifier when you name a component, and always the trust decision: the `jwksUri` is checked for shape, not for being the tenant you meant | **With `verifiedBy: aid` a token is checked; with any other value nothing verifies it until you do.** The gate proves the URI is declared, not that it belongs to who you think |
| Authorization | `ir/security-missing-auth` (refusal) — a side-effecting tool with no auth in its policy<br>`ir/security-unauthenticated-path` (refusal) — a route that reaches a writing tool with no authentication<br>`ir/policy-syntax` (refusal) — a policy expression that does not parse | The policy check, evaluated per request, with a separate registered code for each of the 20 parse and predicate failures it can report | The principal it evaluates against, from your verifier | A policy requiring a signed-in caller refuses rather than trusts, but only if the principal is real |
| Durable state | `ir/agents-state-store` (refusal) — a writing agent with no durable state, or a `state` block AID cannot use<br>`ir/resume-replay-weak` (refusal or warning) — a pausable agent with no store to claim a nonce in; enterprise refuses it; `standard` warns<br>`ir/state-retention` (refusal) — a run retention shorter than the checkpoint window a paused run must outlive | The paused run written to the store the `state` block names, under the `run_id` the response reports and continued by the stored-run resume route -- the run is named in the path, the decision in the body -- plus the nonce claimed in the same store so a replay is refused across replicas and restarts | The database, its backups, and someone watching how much a table that never shrinks on its own is holding | Under `standard` the checkpoint is signed but replayable; `enterprise` refuses that document |
| Secrets | `ir/security-store-secret` (refusal) — a store whose `uri` is a literal connection string<br>`ir/resume-unsigned` (refusal or warning) — a pausable agent with no checkpoint signing key; `enterprise` at spec 0.32 or later refuses it; `standard`, and `enterprise` before 0.32, warn<br>`ir/resume-key-conflict` (refusal) — pausable agents naming different keys, stores or lifetimes behind one resume route<br>`ir/resume-key-alias` (refusal) — a signing key variable that already holds another credential | Environment-variable references in the infra, never the value | The value in your secret store, and a rotation plan | Rotating the signing key invalidates the checkpoints outstanding at that moment |
| Model pinning and cost | `ir/cost-profile-unknown` (refusal or warning) — an eval pricing a model or knowledge base that has no cost profile; a declared budget makes it a refusal; without one it warns<br>`ir/cost-budget-exceeded` (warning) — an eval estimated above its declared budget | The pinned model id and the spend recorded per run | The version bump when a pin changes, and the pricing when a provider moves | A pin holds the id, not the behaviour behind it |
| Eval coverage | `ir/eval-uncovered` (refusal or warning) — an HTTP pipeline that no gate.ci eval claims; `enterprise` at spec 0.31 or later refuses it; everything else warns<br>`ir/eval-metric-vacuous` (refusal) — a metric that can only pass: a ceiling the agent already enforces, or an approval on an agent that never pauses | The offline evaluator, its cases and its baseline comparison | The cases, and the curation that keeps them honest | An eval measures the cases it was given |
| Trajectory evals | `ir/eval-trajectory` (refusal) — an agent eval whose target cannot run one | An evaluator that scores the calls a run made: reachable tools, order, step count, cost, and whether an approval was respected | A recorded run when you want a model that is not scripted | A scripted trajectory verifies policy and plumbing, **not** model behaviour |
| Observability export | `ir/observability-export` (refusal) — activity exported with `trace` off, or enterprise with no export<br>`ir/alerts-unexported` (refusal) — alerts declared with no signal exported for a collector to read<br>`ir/alerts-unproduced` (refusal) — an alert whose metric nothing in the build records<br>`ir/export-signals` (refusal) — an OTLP signal selection that is empty, unused without `export: otlp`, drops metrics while alerts are declared, or drops traces under the enterprise profile<br>`ir/export-headers-without-otlp` (refusal) — an OTLP header or separate metrics endpoint field declared while `export` is not `otlp`<br>`ir/archive-trace-off` (refusal) — an `observability.archive` block declared while `trace` is false<br>`ir/archive-kind-uri` (refusal) — an archive `kind` outside the supported set, or a `uriEnv` that is not an environment variable name<br>`ir/archive-managed-unsupported` (refusal) — a managed archive for a kind or deployment backend that cannot provision and grant a bucket<br>`ir/archive-retention-unmanaged` (refusal) — archive `retentionDays` declared without `managed: true`<br>`ir/archive-content-unredacted` (refusal) — an enterprise archive capturing redacted content while the observability redaction set is empty<br>`ir/trace-content-off` (refusal) — observability `content: redacted` declared while `trace` is false | The OTel spans, the declared alarms as code, the generated helpers that install the exporters and flush them at shutdown (Python entrypoint calls; TypeScript generated routes), and for spec 0.41 an archive writer in both runtimes that commits gzip JSONL segments with checksum manifests to filesystem, S3, GCS or Azure Blob storage | A collector endpoint (and the `headersEnv` variable for an authenticated backend), `start_observability()`/`install_tracing()`/`shutdown_observability()` in your Python entrypoint (or the generated TypeScript route lifecycle), the Python runtime extras or TypeScript optional SDK peers, and for an archive the destination in the `uriEnv` variable on a durable mounted volume or object store, with a workload identity that has prefix write; managed archives also need the operator-supplied `archive_bucket_name` | Traces are opt-in; a trace-only backend needs `signals: [traces]`; an undeclared signal has no dashboard. A filesystem archive written to container-local disk or an `emptyDir` is lost when the workload moves; managed buckets are provisioned only by OpenTofu on AWS/GCP (not CDK, Helm, Azure Blob or Kubernetes), a missing cloud adapter reports `adapter-not-installed`, and `aid cost` over a sampled archive is an estimate |
| Promotion and self-improvement | `ir/promotion-regression` (refusal) — a quality allowance on an eval measuring no quality metric<br>`ir/promotion-cost` (refusal) — a cost allowance on an eval with no cost ceiling, or a build where no target records spend<br>`ir/promotion-approval` (refusal) — an enterprise promotion with no recorded approval | Nothing that deploys: the comparison, and the gate result | The approval, and the merge that carries it | Nothing auto-promotes; the record in the tree is what an auditor reads |
| Deployment | `ir/cloud-unsupported` (refusal) — a cloud AID does not provision<br>`ir/deploy-target-unknown` (refusal) — a deployment target that is not one of the clouds<br>`ir/cloud-conflict` (refusal) — deployments naming different clouds for one module set<br>`ir/region-target` (refusal) — a region the cloud a deployment names does not offer<br>`cli/infra-cloud-conflict` (refusal) — a `--cloud` flag that disagrees with the spec the modules were generated from | The modules, the generated CI, and the plan | The account, the apply, and the rollback | AID plans and generates; it never applies for you |

<!-- boundary-table:end -->

Every `ir/*` diagnostic above is emitted by `aid validate`, which accepts `--json` if you would
rather script the review than read it. `cli/*` codes report conditions no single declaration can
see: `aid infra` sees that the spec and `--cloud` disagree, and `aid doctor` reports a declared
observability feature whose startup helper, shutdown flush, runtime extra or environment-variable
name is missing from the project. It lists environment-variable names, never their values.

## The four rows that decide your plan

The rest of the table is configuration. These four are work, and they are the ones a security
review will ask about first.

### Identity: generated for OIDC, or named as a component

`identity.verifiedBy` has two forms, and the enterprise profile requires one of them.
`verifiedBy: aid` (spec `0.35`) asks `py-fastapi` to generate the check: the runtime's
`JwksVerifier` fetches `identity.jwksUri`, verifies the signature over the allowed OIDC
algorithms, and compares `iss`, `aud` and `exp`, so `current_principal` returns a `Principal`
instead of the anonymous default. Any other value names a component you provide at the
gateway, in `app/business/`, or in a service; AID generates no verification for that form.

- **You provide:** the verifier when `verifiedBy` names a component; with `verifiedBy: aid`, the
  trust decision — the build checks that `jwksUri` is declared and `https`, not that it is the
  tenant you meant.
- **If you provide nothing:** with a named component every request reaches the agent as an
  anonymous principal and a policy that requires a caller refuses; with `verifiedBy: aid`, any
  unexpired token the declared issuer signs for the declared audience, under an allowed OIDC
  algorithm, is accepted.
- **Read next:** [the delivery playbook](./delivery.md#the-enterprise-checklist), and the
  identity row of the [spec reference](../reference/spec.md#top-level-keys).

### Authorization: the policy is generated, the principal is yours

Policies, predicates and the `ir/policy-*`<!-- docs-claims: family; the policy, predicate and data-access refusals share this prefix --> family are generated and evaluated per request, and
`ir/security-unauthenticated-path` refuses a path that authenticates nothing. The evaluation is
only as good as the principal it sees, so this row is the identity row's consequence.

- **You provide:** the principal populated before the policy runs.
- **If you provide nothing:** policies that require a signed-in caller refuse. Policies that do
  not require one run against an anonymous principal, which is what they asked for.

### Resume checkpoints: signed, expiring, and still a capability

A pausable agent must name a signing key (`state.signingKeyEnv`, never an inline value). The
generated resume route refuses a checkpoint it did not sign, one past its deadline, and — where
the document declares a durable `state` — one the store has already spent, each as one
opaque `403` whose body names no reason. Which check failed is logged against the agent id
and the checkpoint nonce, not returned: the caller holds the checkpoint, so a reason is a
hint for tuning the next attempt.

- **You provide:** authentication in front of `/agents/resume`, and the checkpoint delivered to
  the person whose approval it asks for.
- **If you provide nothing:** the signature stops an edited checkpoint from approving a
  different call, and the deadline bounds a stolen one. Neither identifies the caller. A
  checkpoint is a bearer capability; treat it as a secret.
- **Read next:** [the delivery playbook](./delivery.md), which states the `standard` and
  `enterprise` positions side by side.

### Durable state: the store holds the run, not only the nonce

The `state` block names a database. When it is declared, the generated app writes each paused
run there under an app-owned `run_id`, and `POST /agents/runs/{run_id}/resume` claims the row
in the same atomic write that reads it and continues the run across replicas and restarts. The
store is not a queue and prunes expired rows opportunistically on the next save;
`ir/state-retention` refuses retention shorter than the checkpoint window. The signed checkpoint
still returns to the caller as well, so a client written against the hand-back shape keeps
working.

- **You provide:** the database, its backups, and someone watching how much a table that does
  not sweep itself is holding.
- **If you provide nothing:** under `enterprise` a writing or pausing agent with no `state` is
  refused (`ir/agents-state-store`); under `standard` the checkpoint is signed but replay
  protection exists only in the process that issued it, and `ir/resume-replay-weak` says so at
  build time rather than leaving it to be discovered.
- **Read next:** [Durable run state](../features.md#durable-run-state) on the features page.

## The reviewer checklist

Run this in the customer's repository, before the review, in this order. Every step is a command
in the customer's own CI; no step needs a service to be running.

1. **The document builds, and the profile does what it claims.**
   `aid validate app/app.spec.yaml --json`. Read the diagnostics, not the exit code alone. An
   `enterprise` document that passes has, by construction, a region, an audit sink, a private
   network, an output guardrail, an identity with a verifier, approvals on production, and an
   export.
2. **Everything declared is produced.** `aid gen` and confirm the tree is unchanged. A declared
   alert with no exported metric is reported by `aid doctor`; a dashboard nobody feeds is worse
   than no dashboard.
3. **The generated tree is not the customer's.** Confirm the boundary has not moved:
   `app/generated/` is the generator's, `app/business/` is theirs, and `aid eject` transfers the
   first without breaking the second.
4. **Each customer resolves from one base.** `aid resolve customers/<c>.yaml --check` proves the
   overlay only writes paths the base opened. `aid fleet` prints the table across customers.
5. **Costs and evals are measured, not asserted.** `aid report` reads the artifacts directory and
   gives cost per customer and eval drift without a hosted backend.
6. **The four rows above have names against them.** Identity: who verifies the token. Resume:
   who is in front of `/agents/resume` and who receives a checkpoint. Durable state: which
   database, and whether paused runs survive a restart. Authorization: where the principal comes
   from.
7. **Promotion is a merge, not a switch.** Nothing in the loop deploys. The candidate's eval
   comparison passes, the approval is recorded, and the merge carries the pinned version.

If a step cannot be answered, the honest outcome is not a caveat in the review — it is a change
to the spec or a line in the customer's plan, and the gate that should have caught it is the one
to fix.

## What the end-to-end job proves, and what it does not

The `e2e` job boots the example app in this repository and drives it over a real socket:
`pnpm e2e` runs `node scripts/e2e-example.mjs`, which regenerates `examples/support-copilot`,
starts it under uvicorn, and posts to the pipeline, the agent and the resume route. A separate
`evals` job runs that example's own test suite and `ruff` over it, and a `guarded-reply` job does
the same for the second example. All three are required checks, so a change that breaks a
generated app's request path, or its types, cannot merge.

What that proves is narrower than "the generator works". It proves that *this* document, with the
platforms it declares, produces an app that starts and answers. A construct no example declares is
not exercised by it, and the [support matrix](../reference/support.md) is where that distinction
is written down.

It also does not boot a **template** tree. `aid init --template enterprise-approvals --gen` emits
routers and a dependency manifest, but no `app/main.py`. That is deliberate — the Python target stops
at routers and leaves the entrypoint to the application that mounts them, which is why `aid dev`
refuses when `app/main.py` is absent (`packages/cli/src/commands/dev.ts`). A job that booted a
template would have to supply that entrypoint itself, and would then be testing its own bootstrap
rather than anything AID generated. There is no such job, and this page does not claim one.

## What this page is not

It is not a compliance claim, and it does not replace the [support matrix](../reference/support.md):
a cloud or target AID does not generate is refused by name rather than approximated, and the
matrix is the list of what exists. It is also not a promise that every control above is
generated — the fourth column is the part that is yours, stated once, where a reviewer will look
for it.
