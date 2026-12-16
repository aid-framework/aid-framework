---
description: "What AID supports for enterprise and standard deliveries, the unsupported pairs and their named alternatives, and how the enterprise review pack tracks post-deploy evidence."
---

# Support tiers and enterprise coverage

A consultancy selling to medium and enterprise customers needs an honest answer to "what
will you support here?" before a contract, not after a build failure. This page states the
two delivery tiers, the paths that are supported, and the alternatives offered where a target
does not exist. The generated [support matrix](../reference/support.md) and [target capability
matrix](../reference/targets.md) stay authoritative for the tables; this page is the decision
guide.

## Enterprise reference stack

Use this stack when a customer contract carries residency, identity, audit, approval or
evals obligations.

| Layer | Supported choice |
| --- | --- |
| Generator | `py-fastapi` |
| Runtime | Python `aid_runtime` |
| Cloud compute | `aws` or `gcp` via `aid infra gen` (OpenTofu or CDK) |
| Kubernetes | `target: kubernetes` with `aid infra gen --iac helm` on AKS, EKS or GKE |
| Identity | OIDC with `verifiedBy: aid` (generated `JwksVerifier`) or a named verifier component |
| Durable state | a declared `state` store for pausing agents and writing tools |
| Audit and network | cloud audit sink with retention; internal ingress placement |
| Observability | OTel export, generated metrics and alerts |
| Quality gates | CI-gating evals, including agent evals |

Python is the enterprise reference because it is the only target that emits the full
capability set: agent evals, metrics, generated alerts, durable resume semantics and the
generated OIDC verifier are all implemented there. Anything below "declared" in `aid review`
stays the platform owner's confirmation; `aid review --evidence` records it.

### Azure

Azure workloads are supported through the Kubernetes path: set `target: kubernetes` with
`cloud: azure` and `region: uksouth` for the registry and the `azure-monitor` audit sink,
generate the Helm chart with `aid infra gen --iac helm`, and install it on AKS. AID emits no
Azure compute module for `container`, `serverless`, `batch` or `edge`; those pairs are refused
with a named diagnostic (`cli/infra-cloud-target-unsupported`). The trigger to add an Azure
compute module set is a customer whose policy forbids running on a cluster they hold the
control plane for.

The chart is cloud-neutral and deliberately does not create the cluster, controller, secrets
or namespace; those belong to the platform. `readOnlyRootFilesystem` defaults off until the
application is known to run without writing to its root filesystem; operators turn it on in
`values.yaml` and should validate the rendered output with their own `helm template` step
before applying.

## Standard stack

Use the standard tier for medium customers on managed defaults who do not have enterprise
controls in the contract.

| Layer | Supported choice |
| --- | --- |
| Generator | `py-fastapi` (full capability) |
| Generator | `ts-vercel` (declared subset) |
| Cloud | `aws` or `gcp`; Kubernetes via Helm |
| Evals | CI-gating evals in both targets; `ts-vercel` refuses agent evals (`ir/eval-trajectory`); both targets declare `metrics` and emit the alert series |
| Identity and state | generated OIDC verifier and durable state are Python-only; TypeScript services rely on a named component and deployment platform |

`ts-vercel` is the standard stack on Vercel and the supported TypeScript target. Its manifest
declares `agents`, `metrics` and the observability capabilities, but not `agent-evals`, so a spec
that asks for an agent eval on that target is refused (`ir/eval-trajectory`) rather than generated
as a silent no-op. Alerts are supported on both targets: `ts-vercel` records the four series and
its generated routes install and flush the exporter. Do not promise `agent-evals` on a TypeScript
delivery until parity work lands.

## The language target decision

The enterprise reference language is Python today. No Java or .NET generator ships, because
a generator is a long-lived conformance surface and AID adds targets only when a pilot's
pipeline demand pays for it (RFC 0012, kept in the repository under `docs/rfcs/` and
outside this published site, records the chosen next target, Java with Spring AI, and its
acceptance bar). Until then, an estate
that requires a JVM or .NET runtime integrates through the generated HTTP service: the
service is an ordinary container image, so a Java or .NET front end can call it without a new
generator.

## Post-deploy evidence

Every enterprise claim is one of three kinds, and the review pack keeps them apart:

- **Build-proved:** the spec parses, lowers to the IR and passes every build-time gate
  (`aid validate`).
- **Machine-verified:** a post-deploy check observed the value or resource (issuer discovery,
  audit sink existence and retention, collector reachability, policy record presence).
- **Operator-attested:** a named person confirmed something no machine can observe.

Write the observations and attestations in an evidence file and pass it to the review pack:

```yaml
version: 1
deployment: prod
entries:
  - path: deployments.prod.identity.issuer
    method: machine-verified
    observed: https://login.example.com
    source: https://login.example.com/.well-known/openid-configuration
    checkedAt: 2026-11-20T10:00:00Z
  - path: deployments.prod.audit.sink
    method: operator-attested
    observed: cloudwatch
    by: platform-lead
```

```console
$ aid review app/app.spec.yaml --evidence app/evidence.yaml
review pack for app/app.spec.yaml (profile enterprise)
...
post-deploy evidence from app/evidence.yaml
  12 control(s): 12 matched, 0 mismatch, 0 missing
  matched by method: 4 machine-verified, 8 operator-attested
```

The command refuses with exit `1` when a declared control has no evidence entry
(`cli/review-evidence-missing`), when the observed value differs from the declaration
(`cli/review-evidence-mismatch`), when an entry names a path the spec does not declare
(`cli/review-evidence-unknown-control`), when a path appears twice
(`cli/review-evidence-duplicate`) or when an `operator-attested` entry has no `by`
(`cli/review-evidence-invalid`). `--json` carries the same checks and counts for a CI
artifact or an account review.

Read next: [What AID enforces, and what stays yours](./boundary.md) for every control's
refusal and generated artefact, [Delivering to many customers](./delivery.md) for the
engagement sequence, or the generated [support matrix](../reference/support.md).
