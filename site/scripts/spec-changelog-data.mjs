/**
 * What each spec language version adds.
 *
 * The versions and their order mirror `properties.specVersion.enum` in
 * `packages/spec/src/schema/spec.schema.json`; `spec-changelog.test.mjs` fails if the two lists
 * drift. The wording is the history that used to live in that property's description, moved
 * here so `/reference/spec` can name the type instead of rendering 24 versions in a table cell.
 */
export const SPEC_VERSIONS = [
  { version: '0.1', adds: 'The original surface.' },
  {
    version: '0.2',
    adds: 'Adds the closed `agents`, `guardrails`, `memory` and `deployments` sections.',
  },
  {
    version: '0.3',
    adds: 'Adds the `models[].cache` construct (prompt and semantic caching).',
  },
  {
    version: '0.4',
    adds: 'Adds `deployments[].image`, the registry and repository a container image is published to.',
  },
  {
    version: '0.5',
    adds: 'Adds `pipelines[].trigger.manual` and `deployments[].pipeline`, the pair that lets a `target: batch` deployment run one pipeline once to completion.',
  },
  {
    version: '0.6',
    adds: 'Adds the `google` provider (Vertex AI) and the `decisions` section (TypeSafe AI Jev).',
  },
  {
    version: '0.7',
    adds: 'Lets a `guardrails` entry name a decision (`decision` + `onDecision`).',
  },
  {
    version: '0.8',
    adds: 'Adds the `decision` metric kind, which scores an eval prediction with a `score` decision.',
  },
  {
    version: '0.9',
    adds: "Adds the `route` pipeline step, which runs the arm a `choice` decision's answer names.",
  },
  {
    version: '0.10',
    adds: 'Adds the `gemini` provider, which calls the Gemini API with an API key instead of Google Cloud credentials.',
  },
  {
    version: '0.11',
    adds: "Adds `guardrails[].engine` and the `bedrock` policy block, which move a guardrail's policy into a managed AWS Bedrock guardrail.",
  },
  {
    version: '0.12',
    adds: 'Adds `knowledgeBases` and `retrievers[].knowledgeBase`, which bind a retriever to a managed knowledge base (Bedrock Knowledge Bases or Vertex AI RAG) instead of a local source, chunker, embedder and store.',
  },
  {
    version: '0.13',
    adds: 'Adds `deployments[].runtime`, which moves a `container` service onto a managed agent runtime (Amazon Bedrock AgentCore or the Gemini Enterprise Agent Platform) instead of a compute module AID keeps warm.',
  },
  {
    version: '0.14',
    adds: "Adds `engine: model-armor`, which hands a guardrail's policy to Vertex AI Model Armor, the Google Cloud counterpart to a managed Bedrock guardrail.",
  },
  {
    version: '0.15',
    adds: 'Adds the `modelArmor` policy block, which lets the spec own the Model Armor template instead of naming one the operator already created.',
  },
  {
    version: '0.16',
    adds: 'Lets `deployments[].image` name a registry other than `ghcr.io` by naming the repository secrets its login reads, rather than holding a credential value in the spec.',
  },
  {
    version: '0.17',
    adds: "Adds `aws.ecr`, which derives its host from the account and region and assumes an IAM role through GitHub's OIDC provider.",
  },
  {
    version: '0.18',
    adds: 'Adds `gcp.artifact-registry`, which federates through Workload Identity and prefixes the repository path with the project.',
  },
  {
    version: '0.19',
    adds: 'Lets a retriever declare `refresh.mode: incremental`, which embeds only chunks the index does not already hold and deletes the vectors of documents the corpus no longer contains.',
  },
  {
    version: '0.20',
    adds: 'Lets a retriever declare `filters`, the field/operator/value expressions that narrow a query to the passages a tenant or classification allows; a filter is never copied into the generated code as data, so a filter narrows candidates rather than replacing a policy check.',
  },
  {
    version: '0.21',
    adds: 'Adds the `s3` and `http` retriever sources, which load a corpus from an object store or a single URL; `db` and `mcp` remain reserved.',
  },
  {
    version: '0.22',
    adds: 'Implements `chunking.strategy: semantic`, which cuts a document where adjacent-unit embedding similarity dips rather than at a fixed size.',
  },
  {
    version: '0.23',
    adds: "Implements `retrievers[].refresh.schedule`, the UTC five-field cron the compiler turns into a scheduler (`aws_scheduler_schedule` or `google_cloud_scheduler_job`) that submits the batch job running that retriever's ingest.",
  },
  {
    version: '0.24',
    adds: 'Adds `gateways` and `deployments[].runtime.gateway`, which federate tools behind a managed Amazon Bedrock AgentCore Gateway endpoint a runtime reaches over MCP instead of bundling them.',
  },
  {
    version: '0.25',
    adds: "Adds the top-level `profile` -- a named bundle of required controls, `standard` by default -- and `deployments[].cloud`, `.region` and `.audit`, which put the placement and the audit record in the spec instead of in whoever's shell ran the apply.",
  },
  {
    version: '0.26',
    adds: 'Adds the durable `state` store, `deployments[].identity`, `.network` and `.approvals`, and `requiresApproval` on a pipeline tool step -- the control surface an enterprise delivery needs before a run can pause, be audited and be resumed.',
  },
  {
    version: '0.27',
    adds: 'Adds the top-level `observability` block, whose `export: otlp` states where spans go and names the variable holding the collector address instead of leaving the destination to a shell; and widens `evals[].target` to accept `agent:<id>`, which names an agent run so a trajectory metric has a subject.',
  },
  {
    version: '0.28',
    adds: 'Adds `observability.feedback` (declared feedback signals, the fields they may carry and how long they are kept) and `evals[].gate.promotion` (a baseline prompt version, the quality drop and cost increase a candidate may not exceed, and who must record an approval) -- the parts of a self-improvement loop that can be gated from git alone.',
  },
  {
    version: '0.29',
    adds: 'Adds the top-level `overridable` block, which is the only set of paths a per-customer overlay may touch and the bounds each may move within -- so one base spec serves many customers without forking, and an overlay that widens a guardrail, drops a CI-gating eval or exceeds a declared bound is refused by name.',
  },
  {
    version: '0.30',
    adds: 'Adds `observability.alerts`, the metric alarms an operator wants to be paged on: each names one of the four series the deploy plan already derives, a window, an aggregate and a threshold, so the compiler emits the alarm resource instead of a dashboard nobody reads. It requires `observability.export: otlp`, because an alarm over a stream that never leaves the process can never fire.',
  },
  {
    version: '0.31',
    adds: 'Adds the `step-count`, `forbidden-tool` and `approval-respected` eval metrics, which score a run rather than an answer: how many model calls a case took, whether it reached for a tool it was told never to call, and whether it stopped at the pauses it was given and honoured the decision it was handed. Each is only meaningful on an `agent:` target, so a spec that declares one elsewhere is refused by name. From `0.31`, an `enterprise` document with a pipeline or retriever no eval covers is refused rather than warned about, which is the same coverage rule with the consequence an enterprise delivery needs.',
  },
  {
    version: '0.32',
    adds: 'Makes the checkpoint an agent hands back on a pause a signed, expiring capability, and adds `state.signingKeyEnv` (the variable the signing key is read from, a name and never a value) and `state.checkpointTtlMinutes` (how long an issued checkpoint may be presented, 15 minutes when omitted). The generated resume route refuses a checkpoint it did not sign, one past its deadline, and one the declared store has already spent, each as a `403`. From `0.32`, an `enterprise` document whose agent can pause is refused by `ir/resume-unsigned` with no signing key and by `ir/resume-replay-weak` with no durable store, because a checkpoint nobody signs is a bearer capability over the call it holds and a nonce nobody remembers refuses nothing across a restart. `ir/resume-key-conflict` and `ir/resume-key-alias` keep the pair unambiguous: one key, one store, one deadline, and never a name another credential already holds.',
  },
  {
    version: '0.33',
    adds: 'Adds `deployments[].identity.verifiedBy`, the name of the component that turns a token into a principal. AID generates no token verification -- the signing keys belong to the customer identity provider -- so an `identity` block alone named an issuer and left the check to nobody in particular, while the docs read as though the generated app enforced it. `verifiedBy` is a declaration, not a generator: it is a module path, a gateway or a service, it never holds a secret, and `enterprise` refuses a deployment that declares `identity` without it (`ir/identity-verified-by`). The generated agent routes keep seeding the anonymous principal and exposing one `current_principal` dependency for the application to override, so a document that omits `verifiedBy` is unchanged and an `enterprise` one cannot ship the seam unexplained.',
  },
  {
    version: '0.34',
    adds: 'Adds no grammar: it dates a rule over two declarations that already exist, and it is where the generated resume route stops being a bearer capability. The rule is `ir/resume-owner-unbound` -- `enterprise` refuses, and `standard` warns about, an agent that can pause whose deployment names no `identity.verifiedBy`, because the route binds a checkpoint to the caller only when the caller arrives with a subject and only a verifier can produce one. It is dated to 0.34 rather than 0.33 because a 0.33 document was written before the rule and this build cannot tell it apart from a new one. The runtime that makes the binding possible is unconditional: the checkpoint payload is signed under a `v2` domain prefix that names the checkpoint purpose, the key must be at least 32 bytes, verification accepts a previous key so a rotation does not strand a live approval, expiry tolerates 30 seconds of clock skew, and a checkpoint issued to one subject is refused to another. The refusals a caller sees also stop being informative: a checkpoint the app will not honour is one opaque `403`, and which check failed -- edited, expired, unbound, replayed, unsigned -- goes to the log against the agent id and the nonce instead, so that holding a checkpoint is not a probe into the verifier.',
  },
  {
    version: '0.35',
    adds: 'Reserves the literal `aid` as a value of `deployments[].identity.verifiedBy`, and adds `identity.jwksUri` and `identity.subjectClaim` beside it. Every `verifiedBy` before this version named a component -- a module path, a gateway, a service -- and the build proved only that someone was named. `verifiedBy: aid` asserts something a build can act on: that AID itself should emit the check. `py-fastapi` then generates `JwksVerifier`, which fetches `jwksUri`, verifies the signature over the algorithms OIDC allows (RS, PS and ES at 256, 384 and 512; never `none`, never an HMAC algorithm, so the key-confusion class is not reachable), compares `iss`, `aud` and `exp` with 30 seconds of leeway, caches the key set for five minutes and refetches once on an unknown `kid`, and exposes `principal_from_authorization`. The generated `current_principal` dependency keeps its signature and stops returning the anonymous principal: with no `Authorization` header, or with a token it will not honour, it raises a `401` carrying `WWW-Authenticate: Bearer` instead of admitting the caller. The literal is reserved only from `0.35`, so a document below it that named a component called `aid` is unaffected, and a document that omits `verifiedBy` is unchanged. Four refusals gate the new form: `ir/identity-kind` refuses `kind: saml` with the generated verifier because no SAML verification is generated, `ir/identity-audience` requires an audience (a token checked for issuer alone is a token from any app on that issuer), `ir/identity-keys` requires a `jwksUri` reachable over `https`, and `ir/identity-conflict` refuses two deployments that ask for different things -- including the quieter case of one deployment asking for the generated verifier while another declares an identity and asks for nothing, because honouring one silently would check tokens from an issuer the other deployment never named. `subjectClaim` defaults to `sub` and renames only the value the principal is bound to, never the claim `iss` or `aud` are read from.',
  },
  {
    version: '0.36',
    adds: 'Adds `deployments[].target: kubernetes` and the `deployments[].kubernetes` block that goes with it -- `namespace`, and an optional `ingress` naming a `host`, the `className` of the controller that serves it and, under `profile: enterprise`, the `tlsSecret` that terminates it. A cluster is not a vendor resource, so this target emits a Helm chart rather than a cloud module: `aid infra gen --iac helm` writes a `Deployment`, a `Service` whose selector matches the pod labels, an `Ingress` when one is declared, and a `values.yaml` carrying the image, the replicas, the requests and the pod security context. The chart is cloud-neutral, so the same bytes install on AKS, EKS or GKE, and `cloud` and `region` keep naming where the image registry and the audit sink live -- which is why `cloud: azure` and the `azure-monitor` audit sink arrive beside it, served through the chart and refused for every other target. Three refusals gate the placement: `ir/kubernetes-block-misplaced` refuses a `kubernetes` block on a deployment that is not placed on a cluster, rather than ignoring it and letting the document read as a placement that never happened; `ir/kubernetes-ingress-class` refuses an ingress with no `ingressClassName`, because an unclassed ingress is served by whichever controller the cluster happens to mark default; and `ir/kubernetes-ingress-tls` refuses, under `enterprise`, an ingress with no `tlsSecret`, since a regulated placement terminating plaintext HTTP is a mistake with a fix. A backend that cannot emit a chart refuses the plan with `cli/infra-kubernetes-backend-required` and names the one that can.',
  },
  {
    version: '0.37',
    adds: 'Adds `deployments[].network.ingress` and `deployments[].network.allowFrom`, and retires `deployments[].network.private`. `ingress` names a placement rather than asserting one: `public` (the default, and what every earlier document actually got), `internal`, or `private-link`. `internal` reaches the emitter -- the container module builds an internal load balancer whose security group admits only the `allowFrom` ranges -- and a `kubernetes` deployment is internal already because its `Service` is `ClusterIP`. `private-link` is declared and refused, because naming a private endpoint AID does not create would be a declaration pretending to be a placement. Six refusals gate it: `ir/network-ingress` refuses a value outside the enum; `ir/network-ingress-unsupported` refuses `private-link`; `ir/network-target-incapable` refuses `internal` on a target with no ingress to place, which today is `batch` and `edge`; `ir/network-allow-from` refuses `internal` with no `allowFrom`, `allowFrom` on a `public` placement, and an entry that is not a CIDR; `ir/network-ingress-conflict` refuses two container deployments in one document that want different placements, because the emitted environment has one load balancer and the second declaration would never be read; and a `network` block that names neither key is refused rather than read as "no decision". `private` was retired rather than promoted: promoting it would take every existing `enterprise` deployment off the public internet on a version bump, and refusing it below 0.37 would break documents that build today, so below 0.37 it keeps its inert meaning and at 0.37 it is refused with `spec/not-supported` instead of being silently reinterpreted. `egress` is unchanged and still read by no module.',
  },
  {
    version: '0.38',
    adds: 'Adds no grammar: it dates the release in which `deployments[].network.egress` stops being a declaration. `declared-only` was accepted from 0.33 and read by nothing, so every document that asked for it got the platform default and no diagnostic said so. From 0.38 the two targets that own a workload\u2019s traffic emit the restriction: a `container` deployment\u2019s task security group stops admitting `0.0.0.0/0` on every protocol and instead admits DNS on 53, HTTPS on 443 and the private ranges the workload lives in, and a `kubernetes` deployment gets a `NetworkPolicy` whose egress rule is 443 to the internet minus `169.254.0.0/16`, the cluster resolver, and the cluster itself. `open` -- the default -- keeps the unrestricted rule, so a document that never asked for a restriction is not taken off the network by a generator upgrade. `ir/network-egress-unsupported` refuses `declared-only` on `serverless`, `edge` and `batch`, which emit no workload egress to restrict, rather than accepting a declaration no artifact applies. Two honest limits belong in this row rather than in a footnote: a security group cannot subtract a range, so the container form admits the private ranges it lives in rather than excluding the metadata endpoint by name, while the `NetworkPolicy` subtracts it exactly; and a policy object is enforced by the cluster\u2019s CNI, so on a cluster whose CNI ignores the policy API (flannel alone) it applies and blocks nothing, which the generated chart and its README say in place. No document has to change: `0.38` dates what the earlier declaration now does.',
  },
  {
    version: '0.39',
    adds: 'Adds the ownership labels: `project.owner`, and `owner` and `dataClass` on every agent and pipeline. They are declarations, not controls -- no build can prove that `team-claims` exists or that `confidential` is the right classification for a workload -- so the build checks presence and `aid review` lists each label as something a reviewer must confirm, the same split it makes for an identity issuer or an audit sink. From `0.39` an `enterprise` document that leaves any label unanswered is refused by `ir/owner-missing` or `ir/data-class-missing`; a `standard` document may declare them, and a document written before `0.39` is unchanged because its version has no key to satisfy the rule with. `aid fleet` adds an owner column when a fleet declares one and reports owners and data classes in `--json`, and `aid cost --estimate` prints the per-run cost from the same committed catalog the cost gate uses.',
  },
  {
    version: '0.40',
    adds: 'Adds `gateways[].policyEngine`, a managed Cedar policy engine attached to a gateway: `mode` (`log-only`, the default, or `enforce`), optional `validationMode` (`fail-on-any-findings`, the default, or `ignore-all-findings`), and one or more named Cedar `policies`. The OpenTofu module and CDK construct both render the engine, its policies and the gateway attachment, substituting the gateway ARN for `{{gatewayArn}}` in each statement so no ARN is written twice and resource ordering creates the gateway first. Six named refusals gate it: `spec/gateway-policy-engine-empty` refuses an engine with no policies, `spec/gateway-policy-mode` and `spec/gateway-policy-validation-mode` refuse values outside their enums, `spec/gateway-policy-name` refuses a policy name outside the AgentCore rule, `spec/gateway-policy-duplicate` refuses a repeated name, and `spec/gateway-policy-placeholder` refuses any placeholder other than `{{gatewayArn}}`. The gateway authorizer still authenticates the caller and `PolicyExpr` remains the runtime default for local tools; Cedar is an opt-in managed control for tool calls that cross the gateway, and statements are authored explicitly rather than translated from `PolicyExpr`.',
  },
  {
    version: '0.42',
    adds: "Widens `decisions[].provider` from TypeSafe AI Jev (`typesafe`) to the OpenAI Decisions API (`openai`) and Gemini Decisions API (`gemini`), with `openai` and `gemini` refused below 0.42 as `spec/not-supported`. The provider-neutral decision model stays one pinned id per vendor: Jev `jev-1.14.0`, OpenAI `gpt-6-luna`, or Gemini `gemini-decision-2` / `gemini-decision-1`; the Jev moving aliases keep their eval refusal, while OpenAI and Gemini model ids are pinned. `choice` criteria descriptions now travel into the generated runtime `DecisionDefinition.descriptions`, so OpenAI receives `choices`/`levels` and Gemini receives its `criteria` map or ordered rubric; Jev's wire payload is unchanged. The Python and TypeScript runtimes select a client by `provider` for guardrails, routes and decision evals: Jev keeps `POST /v1/systemone` with `TYPESAFE_API_KEY`, OpenAI calls `POST /v1/decisions` with `OPENAI_API_KEY`, and Gemini calls `POST /v1beta/decisions` with `GEMINI_API_KEY`; base URLs are overridable for tests and deployments. OpenAI maps `noul` to `predicate` and accepts an answers array with `refusal`, while Gemini returns an answers map and may include confidence on `noul`; both normalize usage and pricing onto decision spans and traces. Deployment plans resolve the key env name for every provider a deployed guardrail, route or decision metric can ask. The offline model catalog is refreshed independently in catalog version `0.3.0` with the current OpenAI GPT-6, Anthropic Claude 5.5/Fable 5.2, Gemini 4 and embedding models.",
  },
  {
    version: '0.41',
    adds: 'Adds OTLP transport configuration to `observability`: `headersEnv`, the environment variable holding `key=value,...` request headers (a name, never a credential value, for backends such as LangSmith or Langfuse); `signals`, which selects `traces` and/or `metrics` and defaults to both, so a trace-only backend can receive spans without background posts to `/v1/metrics`; and `metricsEndpointEnv`/`metricsHeadersEnv`, which give metrics their own destination and headers while falling back to `endpointEnv`/`headersEnv` when omitted. The fields are refused below 0.41 with `spec/not-supported`. Two IR gates keep the selection honest: `ir/export-signals` refuses an empty selection, a signal selection beside `export: none`, an enterprise profile that omits `traces`, and an alert when `metrics` is not selected; `ir/export-headers-without-otlp` refuses header or metrics-transport fields beside anything other than `export: otlp`. Spec 0.41 also adds the evaluation trace archive lane: `observability.content` (`none` or `redacted`), `contentMaxChars` (1..64000, default 4000), and `observability.archive` (`kind` filesystem/s3/gcs/azure-blob, `uriEnv`, `sampleRate` in (0, 1], optional `managed` and `retentionDays`), refused below 0.41 at the field path. IR gates keep the lane honest -- `ir/archive-trace-off`, `ir/archive-kind-uri`, `ir/archive-managed-unsupported`, `ir/archive-retention-unmanaged`, `ir/archive-content-unredacted` and `ir/trace-content-off` -- and the archive derives the `trace-archive` capability so a target that cannot write it is refused before generation. `py-fastapi` and `ts-vercel` declare `trace-archive`, emit the archive start/status/flush helpers beside the observability lifecycle, and refuse a deployment target whose lifecycle cannot flush the writer (`serverless`/`edge` for `py-fastapi`; `edge` for `ts-vercel`) with `observability-archive-unsupported`. Both runtimes buffer complete traces off the request path into checksummed gzip JSONL segments with `aid.trace-archive.v1` manifests across `filesystem`, `s3`, `gcs` and `azure-blob` via optional SDKs, with retry, spool eviction and safe status counters; OpenTofu emits managed private buckets and write-only prefix grants for S3 on AWS and GCS on GCP, refusing managed archives on CDK, Helm, Azure Blob, filesystem and Kubernetes, and `aid trace pull` reads local/mounted and S3/GCS/Azure prefixes through optional providers. `aid trace export` window/sample/limit/truncation flags and `aid doctor` archive checks consume and verify the pulled segments. `py-fastapi` generates `start_observability()`, `install_tracing()` and `shutdown_observability()` beside the per-signal status helpers, writes the runtime extras the declared gates need (`otlp`, and `identity` for a generated verifier) into both dependency manifests, and `aid doctor` warns about a missing startup helper, shutdown flush, runtime extra or unset environment variable name without ever printing a value. Both generators also scaffold `.github/workflows/trace-collection.yml` when the archive captures redacted content: a weekly or manual workflow pulls a bounded window and exports a deterministic sample as an unreviewed review artifact under the operator `trace-collection` environment and OIDC configuration, never commits, pushes, promotes or merges, and leaves human curation as the only path to a versioned `gate.ci` dataset.',
  },
];
/**
 * Corrections to labels published outside this page.
 *
 * A release's notes and a merge commit are history: they cannot be rewritten here
 * and they are the first thing a reader who followed a link from them sees. So the
 * correction is rendered above the table, naming what was wrong and what holds.
 */
export const SPEC_VERSION_CORRECTIONS = [
  {
    lead: 'Two published labels were wrong',
    body: 'The merge commit `dfdae40` (PR #171) and the `v0.1.142` release notes both call their work "spec 0.19". It is `0.25`. The constructs they ship are the top-level `profile` and `deployments[].cloud`, `.region` and `.audit`, which this page lists under `0.25`, and `aid validate` refuses them below it: `SECTION_MIN_VERSION.profile` and `DEPLOYMENT_PLACEMENT_MIN_VERSION` are both `0.25`. `0.19` is the floor of an unrelated gate, `RETRIEVAL_INCREMENTAL_MIN_VERSION`, so a document that declared `0.19` on the strength of those labels is refused until it declares `0.25`.',
  },
  {
    lead: 'One row described a refusal that has been lifted',
    body: 'The `0.27` row used to end by saying the IR refuses `agent:<id>` because no generator emits an agent eval. That was true when it was written, and it is not true now. The `py-fastapi` target declares `agent-evals` and emits an offline agent evaluator that runs the agent against a case and records the calls it made, so `ir/eval-trajectory` no longer refuses an `agent:` target there; it refuses a target that does not declare the capability, which today is `ts-vercel`, and [Targets](./targets.md) records that in its matrix. Nothing in the spec language moved: `0.27` is still the version that first parses `agent:<id>`, so no document has to change. A trajectory eval scored this way runs the agent against a scripted or recorded model, so it verifies the policy and plumbing of a run, not the quality of a model.',
  },
  {
    lead: 'One construct was described as unapplied, and now is applied',
    body: 'The `0.27` row and the `observability.redact` reference used to say that no target applied the set, and `aid validate` refused the key with `unsupported-redact` on any document that declared it. That was true when it was written. A pipeline now honours the set: the generated app replaces the value of each named field in the text it records with `[redacted:<name>]`, while the provider still receives the original, so the guarantee is kept on the copy that outlives the request. The refusal survives in one narrowed place -- a document that runs an **agent** -- because the runner re-sends a transcript it assembled and no emitted code can strip a value back out of it; the diagnostic names the fields and points at serving the same work through a pipeline. Note: that correction described the surviving refusal too broadly, and a later release narrowed it further -- see the correction below. Nothing in the spec language moved, so no document has to change: `0.27` is still the version that first parses `redact`, and this is the release that made it real. See [Migrations](../migration.md#redaction-release).',
  },
  {
    lead: 'One correction was itself too broad, and is narrowed here',
    body: 'The correction above said the `unsupported-redact` refusal survives for "a document that runs an **agent**". That was true when it was written and it is not true now. An agent run binds the set where its values arrive named -- the arguments of the tool calls the model composes -- and withholds them from the copy a trace records while the model still receives the original. The refusal survives in a narrower place still: a document that runs an agent and declares no tool at all, which has no argument to bind. Declaring the tool whose arguments carry the fields is the fix, and serving the same work through a pipeline is the alternative; `aid validate` names both. The limit that has no fix in this release is stated rather than hidden: a value that enters a run only through prose has no field name to match, and is recorded as written. Nothing in the spec language moved, so no document has to change.',
  },
  {
    lead: 'An enum became a gate, and no document has to change',
    body: '`deployments[].cloud` used to be a schema `enum` of `aws` and `gcp`, so a document that named `azure` or `kubernetes` was refused with `spec/schema-violation` and the message `must be one of "aws", "gcp"` -- accurate, and useless: it read as a typo and said nothing about whether that cloud is unsupported or misspelled. The schema now accepts any cloud-shaped name (`^[a-z][a-z0-9-]{1,30}$`) and the IR refuses the ones AID does not provision with `ir/cloud-unsupported`, which names the supported set and points at the capability matrix, while a value that is not a cloud name at all (`awz`) is still `ir/deploy-target-unknown`. Nothing in the spec language moved and no document has to change: the set of documents that build is the same, because the refusal simply happens one layer later, and `specVersion` stays where it was. [Support](./support.md) records the decision to defer Azure and Kubernetes, and the trigger for reopening it.',
  },
  {
    lead: 'A capitalised cloud now reaches the gate that can explain it',
    body: 'The correction above quotes the pattern as `^[a-z][a-z0-9-]{1,30}$`. That was the pattern, and a document that wrote `Azure` or `AWS` was met with `does not match ^[a-z][a-z0-9-]{1,30}$` -- the same useless sentence the correction above is about, one case along: a reader who capitalised was told about a character class rather than about a cloud. The pattern is now `^[A-Za-z][A-Za-z0-9-]{1,30}$` and both comparisons are case-insensitive, so `Azure` and `AZURE` are refused by `ir/cloud-unsupported`, which names the deferral and the capability matrix, while `AWS` and `Gcp` are `ir/deploy-target-unknown` with the hint ``cloud names are lower-case; did you mean `aws`?``. Nothing in the spec language moved and no document has to change: every capitalised name was refused before and is refused now, so the set of documents that build is identical and `specVersion` stays where it was. See [Migrations](../migration.md#cloud-unsupported-release).',
  },
  {
    lead: 'One version said AID generates no token verification, and `0.35` changed that',
    body: 'The `0.33` row above opens by saying "AID generates no token verification". That was true of `0.33` and it is not true now, so the sentence stays where it is and this note says what holds. `0.35` reserves the literal `aid` as a value of `deployments[].identity.verifiedBy`, and a `py-fastapi` document that writes it is generated a `JwksVerifier` that fetches `identity.jwksUri`, checks the signature over the OIDC algorithms, compares `iss`, `aud` and `exp`, and makes `current_principal` return a principal rather than the anonymous one. The earlier sentence is now correct in a narrower form: a `verifiedBy` that names a *component* is still a declaration, and the build still proves only that someone was named. So `verifiedBy: <component>` (any value other than the literal `aid`) is unchanged, a document with no `verifiedBy` is unchanged, and the anonymous principal remains what a document gets when it asks for no check -- which is why the capability registry keeps the component form in its declared set and the generated verifier apart from it. What the generated verifier still does not prove is that the issuer is the one the reviewers meant: it trusts the URI the document declares. `0.33` remains the version that first parses `verifiedBy`, `0.35` is the version that first reads the literal. See [Migrations](../migration.md#generated-verifier-release).',
  },
];
