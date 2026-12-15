# RFC 0013 — Cedar policies for agent authorization: fit and offering

| Field | Value |
| --- | --- |
| Status | **Accepted; Tier 1 implemented (spec 0.40).** AgentCore gateway policy engines shipped in PR #281; Tier 2 portable runtime Cedar is deferred pending a pilot. |
| Author | Agent-assisted analysis, 2026 |
| Date | 2026-12-15 |
| Phase | Follow-on fit assessment |
| Affects | `packages/spec`, `packages/ir`, and the `packages/cli` gateway infra modules (OpenTofu and CDK), shipped in `0.1.218` |

> **Implementation status.** Tier 1 is complete: spec `0.40` adds `gateways[].policyEngine`
> with the version gate and named refusals; the IR and deploy plan carry the policy engine;
> the OpenTofu gateway module (AWS provider `~> 6.50`) and the CDK gateway construct render
> the engine, its policies and the gateway attachment with `{{gatewayArn}}` substituted for
> the generated gateway ARN; and the gateway guide documents the principal, action and
> resource mapping. Tier 2 (portable cross-cloud runtime Cedar) remains design-only and is
> not implemented until a pilot commissions it.

## Context

Cedar is AWS's open-source (Apache-2.0) authorization policy language, developed in the open at
`cedar-policy/cedar`. The language implementation is portable: a Rust core crate, a CLI and
official WebAssembly bindings (`@cedar-policy/cedar-wasm`) can run on any cloud or on
Kubernetes. AWS's AgentCore Policy is one managed service that evaluates Cedar for a gateway,
not the only way to run Cedar.

AWS exposes Cedar as managed policy engines on Amazon Bedrock AgentCore: an AgentCore gateway
can be associated with a policy engine that intercepts every tool invocation and evaluates
Cedar rules against the principal, action (the gateway tool), resource (the gateway), and
call context. Evaluation is default-deny with forbid-wins semantics, and policies are
validated against a schema the engine derives from the gateway's tool definitions.

AID already has two authorization surfaces:

1. **Runtime `PolicyExpr`** — a closed expression grammar with `hasRole`, `hasScope` and
   `isAuthenticated`, evaluated fail-closed in both runtimes for a tool's `auth`, an agent's
   `humanInTheLoop.when` and a pipeline branch's `when`. It answers "who is asking?" with
   the verified principal and nothing else.
2. **Managed MCP gateways** — `gateways` emits Amazon Bedrock AgentCore Gateway resources
   with an `awsIam` or `jwt` authorizer and federated `openApiSchema` / `mcpServer` targets
   in both the OpenTofu module and the CDK construct. Deployments on `aws-agentcore` reach
   the generated gateway over MCP.

The missing enterprise question is authorizing *what* a federated tool may do for a given
principal and call payload. Cedar answers that more expressively than `PolicyExpr`, and
AgentCore already offers a managed enforcement point beside a resource AID generates.

## Fit assessment

| Surface | Cedar fit | Assessment |
| --- | --- | --- |
| AgentCore gateway / federated MCP tools | **Strong** | AgentCore Policy is built for exactly this: Cedar rules evaluated on every gateway tool call. AID already generates the gateway and its targets; adding a policy engine and policies is an additive infra extension with no runtime dependency. |
| In-process `tools:` / HTTP route auth on any cloud | **Possible, higher cost** | Cedar is not tied to AWS: a portable evaluator could run in every generated service or as a shared sidecar/policy service on AWS, GCP, Azure or Kubernetes. TypeScript has the official cedar-wasm package; upstream has no first-party Python binding in `cedar-policy/cedar` today (Rust core, CLI and WASM), so Python needs a sidecar/FFI/CLI boundary or a maintained binding. That adds a dependency, latency and fail-closed operational surface, so it should be a deliberate engine option rather than a silent default. |
| `humanInTheLoop.when` / pipeline `when` | **Weak** | These decide whether to pause or branch for a caller inside the workflow; keeping the small, deterministic `PolicyExpr` AST avoids making every workflow branch depend on a policy runtime. |
| Change approval (who may promote a deployment) | **Out of scope** | That is a Git hosting environment review policy, not an agent runtime authorization request. |

The honest boundary: an AgentCore policy engine today authorizes calls that cross the gateway;
it does not authorize a local tool the runtime executes itself, and it does not replace the
generated OIDC verifier or `PolicyExpr`. A portable self-hosted Cedar evaluator would close
the local-tool gap on every cloud, at the cost of introducing a policy runtime dependency.
The gateway authorizer still authenticates the caller; Cedar decides whether the
authenticated principal may invoke the tool.

## Decision

Cedar fits AID as an **opt-in authorization engine across clouds**, with a cloud-managed and a
portable path. Offer it in two tiers rather than tying it to one AWS product:

1. **Keep `PolicyExpr` as the runtime default.** No new dependency in the generated Python
   or TypeScript runtime, and no change to existing `auth` / `when` semantics.
2. **Tier 1 — AgentCore gateway policy engines (first implementation).** A gateway entry can
   declare a policy engine and one or more Cedar policies. The infra generator renders
   `aws_bedrockagentcore_policy_engine` + `aws_bedrockagentcore_policy` resources (and
   their CloudFormation equivalents) and attaches the engine to the gateway with
   `LOG_ONLY` or `ENFORCE`. This builds on the AgentCore gateway AID already emits and is
   the lowest-risk way to put Cedar in front of federated MCP tools.
3. **Tier 2 — portable Cedar for all cloud runtimes (design now, implement on pilot demand).**
   A cloud-neutral Cedar evaluation option for local tools and routes, backed by the
   open-source Cedar implementation: official cedar-wasm in `ts-vercel`, and for
   `py-fastapi` an internal/shared Cedar evaluator (sidecar, Rust/CLI process or maintained
   binding) rather than an unofficial PyPI package. Both `py-fastapi` and `ts-vercel` must
   agree on policy semantics and fail closed, on AWS, GCP, Azure and Kubernetes alike. The
   spec surface should be engine-neutral and separate from the AWS gateway resource so a
   portable policy can be reused when a customer is not on AWS.
4. **Ship each slice behind a new spec version.** Declaring a policy engine requires the
   spec version that introduces the field, matching the rule that a document may only
   declare keys its version offers. Existing documents are unchanged.
5. **Do not auto-translate `PolicyExpr` into Cedar.** The two languages express different
   decisions; a silent translation would be a second authorization implementation to
   review. Policies are authored explicitly in Cedar.

The portable and managed tiers answer different needs: Tier 1 is the quickest enterprise
capability on AWS; Tier 2 is the general cross-cloud offering for medium and enterprise
deployments on any runtime. Tier 2 is not a reason to delay Tier 1, and Tier 1 must not
define a schema that makes Tier 2 an AWS-only fork later.

## Proposed spec shape

```yaml
gateways:
  support_tools:
    authorizer:
      kind: jwt
      discoveryUrl: https://login.example.com/.well-known/openid-configuration
      audience: [support-agent]
    policyEngine:
      mode: enforce            # log-only | enforce
      policies:
        - name: RefundLimit
          description: Refunds above 1000 need a human
          statement: |
            permit(principal,
              action == AgentCore::Action::"RefundTarget___process_refund",
              resource == AgentCore::Gateway::"{{gatewayArn}}")
            when {
              context.input.amount < 1000
            };
    targets:
      - name: RefundTarget
        kind: openApiSchema
        openApiSchema:
          uri: s3://schemas/refund-openapi.json
```

Design constraints the implementation must honour:

- **Gateway ARN is generated, not written twice.** AgentCore requires the policy resource
  to name the gateway ARN. The spec supplies a documented `{{gatewayArn}}` placeholder (or a
  generated resource field), and the emitter substitutes the gateway's own ARN reference so
  Terraform/CDK ordering creates the gateway first without hand-copied ARNs.
- **Modes are explicit.** `log-only` maps to `LOG_ONLY` and `enforce` to `ENFORCE`; the
  default should be `log-only` so a newly attached engine cannot deny production traffic
  until the reviewer promotes it. Validation mode maps directly to
  `FAIL_ON_ANY_FINDINGS` / `IGNORE_ALL_FINDINGS` with the AWS default (fail) unless declared.
- **Principal mapping is the gateway authorizer's.** A `jwt` gateway produces
  `AgentCore::OAuthUser` principals from JWT claims; an `awsIam` gateway produces
  `AgentCore::IamEntity`. The docs and examples must state that a policy written for one
  principal type does not apply to the other.
- **Tool action names come from the target and tool.** The policy references
  `AgentCore::Action::"<target>___<tool>"`; AID can document the naming and surface the
  target names in `aid visualize` / `aid review`, but the policy statement remains the
  author's responsibility.
- **No secrets in policies.** Cedar statements may reference call input (`context.input`),
  which could be sensitive; generated audit/error paths must not log full statements or
  inputs beyond what AWS already records.

## What we can offer

- **Product capability (Tier 1 shipped): "Cedar-governed gateways".** One spec and one
  `aid infra gen` produce the enforcement point, policy engine and policies, with a log-only
  rollout path; an enterprise reviewer gets the same generated-infra review they already
  have. The same policy model is the offering on AWS (managed AgentCore initially) and,
  when Tier 2 is commissioned, on every other cloud (portable evaluator).
- **Review pack integration:** `aid review` lists the declared policy engine(s), mode and
  backend as declarations the build cannot verify (like issuers and approvers), and a
  post-deploy evidence entry can confirm the engine is attached and enforcing.
- **Reusable accelerator packs:** with the spec surface in place, a default pack can carry
  common baseline policies (default-deny, read-only tool permits, refund/limit templates)
  that a project composes and specializes, the same way the managed-guardrail packs work.
- **Not offered in the first slice:** an in-runtime Cedar evaluator, a PolicyExpr-to-Cedar
  compiler, or Dogwood/temporal policies. Portable runtime Cedar is Tier 2 and is
  commissioned by a pilot; each extension is a separate decision with its own demand
  evidence.

## Acceptance bar for the implementation

The Tier 1 items below were met in PR #281 (spec `0.40`, release `0.1.218`):

- Spec schema, version gate, validation and IR shape for `gateways.<id>.policyEngine`
  (`mode`, optional `validationMode`, `policies[]` with `name`, `statement`, optional
  `description`).
- OpenTofu module and CDK construct both render the policy engine, policies and gateway
  attachment, with the gateway ARN reference substituted for `{{gatewayArn}}` and no
  cycle; provider minimum bumped to the first release that carries the policy resources.
- Refusals for: policy engine without policies, invalid mode/validation mode, invalid
  policy name, and a `{{gatewayArn}}` placeholder left unresolved. Refusals carry named
  diagnostic codes, as every other gate does.
- Tests for both emitters and a byte-asserted fixture update in `infra-modules.test.ts` /
  `cdk` fixtures; `tofu validate` and CDK synth exercises in CI.
- Docs: gateway section in `docs/guide/writing-a-spec.md` / generated spec reference,
  policy authoring example, and the principal/action/resource mapping table.

Portable runtime Cedar (Tier 2) has a separate, later acceptance bar: an engine-neutral
policy schema, pinned official Cedar implementation (no unverified PyPI redistribution),
shared conformance cases proving Python and TypeScript produce the same allow/deny verdict,
fail-closed on evaluator unavailability, and deployment/Helm support for all four cloud
paths.

## Consequences

- Enterprise platform teams can use Cedar where AWS already enforces it, without forking
  AID or smuggling policy logic into application code.
- AID's authorization story stays honest: `PolicyExpr` remains the documented runtime
  check; Cedar is an opt-in managed gateway control with an explicit boundary.
- If demand never appears, no runtime dependency or generator surface was taken on
  speculatively; this RFC is the record of what was considered.
