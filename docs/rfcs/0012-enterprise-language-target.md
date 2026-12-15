# RFC 0012 — Enterprise language target and support tiers

| Field | Value |
| --- | --- |
| Status | **Accepted.** Decision record; no new generator is added by this RFC. |
| Author | Agent-assisted analysis, 2026 |
| Date | 2026-12-15 |
| Phase | 4 of the consultancy-fit plan |
| Affects | `docs/guide/support-tiers.md`; future `packages/generators/` Java target when a pilot funds it |

## Context

Enterprise customers often ask for a Java or .NET target before a pilot begins. AID ships two
generators (`py-fastapi` and `ts-vercel`) and a generator SDK; adding a third full runtime is
the most expensive commitment on the roadmap because each generator carries a conformance
surface, refusal diagnostics, golden files and CI jobs.

The delivery tier review showed two different needs:

1. Enterprises need a stated reference stack they can buy, with named alternatives for every
   unsupported cloud or language pair.
2. The practice needs a clear rule for when a new language generator is worth building.

## Decision

1. **Enterprise reference stack is `py-fastapi`** on AWS/GCP (OpenTofu or CDK) or Kubernetes
   via Helm. It is the only target that ships agent evals, metrics/alerts, generated OIDC
   verification and durable state today.
2. **Standard stack is `ts-vercel`** for medium customers, with its capability gaps stated
   and refused rather than silently dropped. `py-fastapi` is also standard.
3. **Azure is supported through Kubernetes + Helm** (`target: kubernetes`, `cloud: azure`,
   `azure-monitor` audit sink) on AKS. No Azure compute module set is built speculatively.
4. **The next enterprise language target is Java with Spring AI.** It is selected because
   enterprise platform estates and existing consultancy skill pools are predominantly JVM,
   while Java's Spring AI ecosystem covers tool calling, structured output, guardrails and
   evals. The decision does not author a generator ahead of demand.

## Acceptance bar for the Java generator

A Java generator is commissioned only when a signed pilot requires a JVM application and the
pilot sponsor accepts the conformance subset below. It must ship as a generator package using
`@aid-framework/generator-sdk` (no CLI or IR fork) and pass:

- the declared capability subset: `http-trigger`, `json-schema`, `tool-calling`, `streaming`,
  `guardrails`, `agents`, `embeddings`, `rerank`, `otel`;
- named refusals for every capability outside that subset, including `agent-evals`, `metrics`
  and alerts until parity lands;
- determinism and plan-safety checks (`scanForNonDeterminism`, ownership and path-escape
  refusals);
- a committed example generated and byte-asserted in CI, plus a conformance subset run;
- documented runtime support boundaries for identity, durable state and deployment.

Before commissioning it, a small reference third-party generator proves the SDK path for an
external team: package manifest, `checkPlan`/`plan`/`emit`, golden-file tests and a CLI
registration exercise. The SDK's existing test suite covers the contracts; the reference
generator proves they are sufficient for a generator the framework does not own.

## Consequences

- Sales can state a supported enterprise stack and an alternative for every common mismatch.
- A JVM customer integrates today by calling the generated HTTP service, which is an ordinary
  container image; no generator is promised before a pilot funds it.
- If a .NET/Semantic Kernel pipeline appears before Java, this RFC is superseded by an
  amendment; the selection criteria above stay the same.
