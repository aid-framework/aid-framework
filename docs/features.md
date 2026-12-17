---
description: "What ships out of the box, which cloud runs each deployment target, and what the compiler refuses, with the release that first shipped each feature."
---

# Features

The provider and cloud lists are read from the declarations the compiler enforces, not maintained by hand. Everything else is a registry that a test holds to those declarations and to the release that first shipped each entry. The spec language is at `0.42`.

## Deployment targets

A deployment names one target, and the generated infrastructure runs it on one cloud. Each bullet names the managed service the emitted OpenTofu configures. A cloud that cannot run the target is a refusal with a named diagnostic, not a target that is still to come.

### `serverless`

- **`aws`:** API Gateway + Lambda
- **`gcp`:** Cloud Run
- **`azure`:** refused with `cli/infra-cloud-target-unsupported` — AID emits no Azure Functions module, so there is no plan to apply. The workload AID does generate for Azure is the Helm chart: set `target: kubernetes` and install it on AKS.

### `container`

- **`aws`:** ECS on Fargate
- **`gcp`:** Cloud Run
- **`azure`:** refused with `cli/infra-cloud-target-unsupported` — AID emits no Container Apps module. `target: container` builds the image and `target: kubernetes` places it, so an Azure deployment declares the cluster target and keeps `cloud: azure` for its registry and audit sink.

### `batch`

- **`aws`:** AWS Batch
- **`gcp`:** Cloud Run job
- **`azure`:** refused with `cli/infra-cloud-target-unsupported` — AID emits no Azure Container Instances or Container Apps Job module, so a run-to-completion job has no resource to map to.

### `edge`

- **`aws`:** Lambda@Edge on CloudFront
- **`gcp`:** refused with `cli/infra-cloud-target-unsupported` — Cloud CDN serves static assets and cannot run the app, so there is no GCP resource to map `edge` to.
- **`azure`:** refused with `cli/infra-cloud-target-unsupported` — Azure Front Door serves assets and cannot run the app, so there is no Azure resource to map `edge` to.

## Model providers

Every provider in `SERVED_PROVIDERS` has a section. The capabilities it advertises are the ones the spec's `capabilities` enum may declare; a spec that names one the adapter does not advertise is refused with `ir/model-capability-missing`, because the provider's API has no such endpoint.

The **Catalog** count is not coverage of the provider. `models[]` requires only `provider` and `modelId`, and `modelId` is an open string, so any id the provider serves can be pinned. A catalog entry exists to supply default `limits` and a verified price: an id with no entry builds from the `limits` and `costProfile` the spec declares, and is refused with `ir/cost-profile-unknown` if an eval declares a budget that cannot be priced. The table is offline and deterministic by design, so it never learns about a model the provider launches until someone verifies its rates by hand.

### `anthropic`

- **Adapter:** `AnthropicProvider`
- **Advertises:** tools, structured output, streaming
- **Refuses:** embeddings (`AnthropicProvider` does not advertise `EMBEDDINGS`).
- **Catalog:** 6 models, 6 priced

### `bedrock`

- **Adapter:** `BedrockProvider`
- **Advertises:** tools, structured output, streaming, embeddings
- **Catalog:** 7 models, 7 priced

### `gemini`

- **Adapter:** `GeminiProvider`
- **Advertises:** tools, structured output, streaming, embeddings
- **Catalog:** 2 models, 2 priced

### `google`

- **Adapter:** `VertexProvider`
- **Advertises:** tools, structured output, streaming, embeddings
- **Catalog:** 5 models, 5 priced

### `openai`

- **Adapter:** `OpenAICompatibleProvider`
- **Advertises:** tools, structured output, streaming, embeddings
- **Catalog:** 10 models, 10 priced

### `openai-compatible`

- **Adapter:** `OpenAICompatibleProvider`
- **Advertises:** tools, structured output, streaming, embeddings
- **Catalog:** none — no pinned model or cost profile is published for this provider, so the spec must give an explicit `modelId` and the call prices as unknown.

### `fake`

- **Adapter:** `FakeProvider`
- **Advertises:** tools, structured output, streaming, embeddings
- **Catalog:** none — no pinned model or cost profile is published for this provider, so the spec must give an explicit `modelId` and the call prices as unknown.

## Cloud AI infrastructure

The generated infrastructure does not only run the service; it grants the service the cloud identity it needs to call a managed model. Where a cloud needs extra configuration to reach its model platform, the module sets that too.

### Bedrock from the AWS module

- **Declared by:** `models[].provider: bedrock`
- **Emitted:** `bedrock:InvokeModel`, plus `bedrock:InvokeModelWithResponseStream` when a service declares `streaming`, scoped to the foundation-model and inference-profile ARNs. The stream grant follows the service flag, so it is written for a Bedrock app too, and a streaming route now spends it — `BedrockProvider` decodes `ConverseStream` — see the `bedrock` provider section
- **Runtime credential:** the IAM role the module creates for the service
- **Since:** `0.1.81`

### Vertex AI from the GCP modules

- **Declared by:** `models[].provider: google`
- **Emitted:** `roles/aiplatform.user` on the project, plus `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_REGION` on the Cloud Run service or job, which Cloud Run does not set
- **Runtime credential:** the service account the module creates
- **Since:** `0.1.83`

### Bedrock Guardrails as the guardrail engine

- **Declared by:** `guardrails[].engine: bedrock`
- **Emitted:** an `aws_bedrock_guardrail` and its numbered version from the `bedrock:` block, `BEDROCK_GUARDRAIL_ID` and `BEDROCK_GUARDRAIL_VERSION` on the service, and `bedrock:ApplyGuardrail` on that guardrail alone — the CDK construct mirrors all of it; omit the block and the app reads the two variables for a guardrail the operator owns
- **Runtime credential:** the IAM role the module creates for the service
- **Since:** `0.1.98`

### Vertex AI Model Armor as the guardrail engine

- **Declared by:** `guardrails[].engine: model-armor`
- **Emitted:** `MODEL_ARMOR_TEMPLATE`, the full template name `projects/{project}/locations/{location}/templates/{id}` the runtime reads, and `sanitizeUserPrompt` / `sanitizeModelResponse` calls against it; a 0.15 `modelArmor:` block makes the module create a `google_model_armor_template` from the spec and hand its name to the service, and without one the app reads the variable for a template the operator owns
- **Runtime credential:** a service account the operator grants `roles/modelarmor.user`
- **Since:** `0.1.109`

### Bedrock knowledge bases

- **Declared by:** `knowledgeBases[].engine: aws-bedrock`
- **Emitted:** an `aws_bedrockagent_knowledge_base` over an S3 prefix, its `aws_bedrockagent_data_source`, an OpenSearch Serverless collection with the data-access policy the base needs, and `bedrock:Retrieve` on the service that reads it — the base is created empty, so ingestion is a separate operator step
- **Runtime credential:** the IAM role the module creates for the service
- **Since:** `0.1.99`

### Vertex AI RAG corpora

- **Declared by:** `knowledgeBases[].engine: vertex-rag`
- **Emitted:** a `google_vertex_ai_rag_corpus` on the RAG-managed store with the spec’s embedding model, one `google_vertex_ai_rag_file` per object under the `gs://` prefix, `roles/storage.objectViewer` for the RAG service agent, and `VERTEX_RAG_CORPUS_&lt;ID&gt;` on the Cloud Run service or job
- **Runtime credential:** the service account the module creates
- **Since:** `0.1.99`

## Out of the box

Each row is behaviour that exists in the tree as well as in the spec, and each names the file that backs it — a test refuses a row whose file is gone or no longer mentions the symbol the row cites. What `maturity` adds is the shape of that existence: `emitted` is written into your tree by a generator, `runtime` is implemented on the request path, `enforced` is a build-time refusal with nothing emitted beside it, and `tooling` is a command that does the work when you run it. A construct that needs a later spec version is refused by name rather than ignored.

### Versioned spec language

A construct that needs a later version is refused by name instead of being ignored, so a spec never silently means less than it says.

- **Turned on by:** `specVersion`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/spec/src/validate.ts`)
- **Reference:** [spec](./reference/spec.md#top-level-keys)
- **Since:** `0.1.0`

### Pinned model ids

A model alias is what the rest of the spec refers to; the vendor id is pinned in one place and never floats to a vendor default.

- **Turned on by:** `models[].modelId`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/gateway.ts`)
- **Reference:** [spec](./reference/spec.md#model)
- **Since:** `0.1.0`

### Priced calls

A committed cost profile prices every call. An unpriced model is reported as unknown, never as free.

- **Turned on by:** `models[].costProfile`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/gateway.ts`)
- **Reference:** [spec](./reference/spec.md#model)
- **Since:** `0.1.0`

### Capability refusal

A spec that asks a target for something it cannot serve is refused at plan time with a named diagnostic, not shipped and debugged in production.

- **Turned on by:** `deployments[].target`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/ir/src/gates/capability.ts`)
- **Reference:** [targets](./reference/targets.md#capability-matrix)
- **Since:** `0.1.2`

### Eval coverage

An HTTP pipeline with no CI eval claiming it is a build error, so a prompt edit cannot ship unmeasured.

- **Turned on by:** `evals[].gate.ci`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/ir/src/gates/eval-coverage.ts`)
- **Reference:** [spec](./reference/spec.md#eval)
- **Since:** `0.1.2`

### Retrieval with citations

A retriever can require that retrieved items carry the source path and offsets a generated answer cites.

- **Turned on by:** `retrievers[].traits`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/retrieval.ts`)
- **Reference:** [spec](./reference/spec.md#retriever)
- **Since:** `0.1.6`

### Embeddings on Bedrock, Vertex AI and the Gemini API

A pinned embedding is routed by its provider, so Titan on Bedrock is signed with SigV4, `google` on Vertex AI is sent under the project and bearer token, and `gemini` is sent to the AI Studio `:batchEmbedContents` endpoint with `x-goog-api-key` — each instead of the OpenAI-compatible shape.

- **Turned on by:** `models[].capabilities`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/retrieval.ts`)
- **Reference:** [spec](./reference/spec.md#model)
- **Since:** `0.1.109`

### Guardrail stages

Policies are evaluated at declared stages, and a failing policy has a declared action rather than a default.

- **Turned on by:** `guardrails[]`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/guardrails.ts`)
- **Reference:** [spec](./reference/spec.md#guardrail)
- **Since:** `0.1.18`

### Unprotected routes are refused

An HTTP route that passes caller text to a prompt with no input guardrail fails the build before it can be exposed.

- **Turned on by:** `guardrails[].stages`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/ir/src/gates/security.ts`)
- **Reference:** [spec](./reference/spec.md#guardrail)
- **Since:** `0.1.18`

### Agents and handoffs

An agent declares its model, instructions, tools, retrievers and budget; a handoff cycle and an exhausted budget are plan-time errors.

- **Turned on by:** `agents[]`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/agents.ts`)
- **Reference:** [spec](./reference/spec.md#agent)
- **Since:** `0.1.19`

### Step-level human approval

A tool that writes something pauses the run for a person, and the approved run continues from the same step instead of starting over; a side-effecting tool with no approval policy is refused under the enterprise profile.

- **Turned on by:** `agents[].humanInTheLoop, tools[].requiresConfirmation`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/agents.ts`)
- **Reference:** [spec](./reference/spec.md#agent-humanintheloop)
- **Since:** `0.1.27`

### Durable run state

A spec that declares a store gets a run written to it under an id the app owns, so a pause outlives the process rather than only the request: the response carries `run_id` and `POST /agents/runs/{run_id}/resume` continues that run, with the decision in the body and the run named in the path. The row is claimed in the same write that reads it, so one resume lands once across replicas. The store is not a queue and nothing sweeps an expired row -- it is pruned on the next write -- and `ir/state-retention` refuses a retention shorter than the checkpoint window, because a run that expires before its approval arrives is a run that cannot be resumed.

- **Turned on by:** `state, agents[].state`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/agents.ts`)
- **Reference:** [spec](./reference/spec.md#agentstate)
- **Since:** `0.1.186`

### Memory tiers

What is remembered, for how long, within what token budget, and where it lives.

- **Turned on by:** `memory[]`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/generators/py-fastapi/src/validate.ts`)
- **Reference:** [spec](./reference/spec.md#memory)
- **Since:** `0.1.19`

### Semantic cache

The opt-in fuzzy layer beside exact-match caching, carrying its own similarity threshold rather than a global default.

- **Turned on by:** `models[].cache.semantic`
- **What exists:** the Python runtime implements it on the request path (`runtimes/python/src/aid_runtime/gateway.py`)
- **Reference:** [spec](./reference/spec.md#semanticcache)
- **Since:** `0.1.25`

### Local trace capture

A run writes JSONL spans to a directory you name, and `aid trace` prints the span tree from them. No collector to stand up.

- **Turned on by:** `aid trace`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/trace.ts`)
- **Reference:** [cli](./reference/cli.md#trace)
- **Since:** `0.1.56`

### Infrastructure from the spec

A deployment plan derives OpenTofu modules for the chosen cloud, byte-asserted against fixtures and validated with `tofu` in CI.

- **Turned on by:** `deployments[]`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/infra.ts`)
- **Reference:** [spec](./reference/spec.md#deployment)
- **Since:** `0.1.54`

### A CDK backend

The same deployment plan can emit a CDK app instead, for a team already deploying with it.

- **Turned on by:** `aid infra --iac cdk`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/infra.ts`)
- **Reference:** [cli](./reference/cli.md#infra)
- **Since:** `0.1.57`

### A Helm chart for a cluster target

A `kubernetes` deployment emits a chart instead of a cloud module: a Deployment, a Service, an Ingress when one is declared, and a values file covering the image, the replicas, the resource requests and the pod security context. The chart is cloud-neutral, so the same bytes install on AKS, EKS or GKE, and `cloud` and `region` still name where the image registry and the audit sink live.

- **Turned on by:** `aid infra gen --iac helm`
- **What exists:** a generator writes it into the tree (`packages/cli/src/infra/helm.ts`)
- **Reference:** [cli](./reference/cli.md#infra)
- **Since:** `0.1.189`

### A cluster placement with an addressable ingress

A `kubernetes` deployment declares its namespace and, optionally, the ingress that publishes it. A `kubernetes` block on a deployment that is not placed on a cluster is refused rather than ignored, because it would read as a placement that never happened. An ingress must name an `ingressClassName`, and under `profile: enterprise` the TLS secret that terminates it.

- **Turned on by:** `deployments[].kubernetes`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/ir/src/gates/kubernetes.ts`)
- **Reference:** [spec](./reference/spec.md#deployment)
- **Since:** `0.1.189`

### A network placement and an egress rule that reach the generator

`network.ingress` says how a deployment is reached — `public`, `internal`, or `private-link` — and unlike the retired `network.private` flag it selects what the emitter builds: an `internal` container deployment gets an internal load balancer whose security group admits only the `allowFrom` ranges, and a `kubernetes` deployment gets a `NetworkPolicy` admitting the same set. `network.egress: declared-only` is read the same way: the container task security group stops admitting `0.0.0.0/0` on every protocol and admits DNS, HTTPS and the private ranges instead; a `serverless` deployment attaches the function to the VPC you name behind its own restricted security group carrying the same rules; and the Helm chart emits an egress `NetworkPolicy` whose internet rule subtracts `169.254.0.0/16` — a subtraction a security group cannot make, which is why the two forms do not match exactly. The gate refuses a placement the target cannot express, `internal` with no `allowFrom`, `allowFrom` on a public placement, `private-link` this build does not emit, and `declared-only` on a target whose emitters place no workload egress rule. `serverless` is the asymmetric case: egress is satisfiable, internal ingress never is, because a function has no load balancer to make internal — so the profile gate tells an enterprise `serverless` deployment to retarget rather than to declare an ingress it can never have, and the IR gate cannot see the cloud, so on a cloud whose `serverless` path emits no egress rule the declaration is refused at `infra gen` instead. A `NetworkPolicy` is enforced by the cluster CNI, not by the build, and the generated chart says so where it is emitted.

- **Turned on by:** `deployments[].network`
- **What exists:** a generator writes it into the tree (`packages/cli/src/infra/modules/container.ts`)
- **Reference:** [spec](./reference/spec.md#deployment)
- **Since:** `0.1.191`

### Eject

Take ownership of a generated file: it stops being regenerated and the app keeps booting, because it never depended on a control plane.

- **Turned on by:** `aid eject`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/eject.ts`)
- **Reference:** [cli](./reference/cli.md#eject)
- **Since:** `0.1.58`

### Generated project CI

Every generated project ships the workflow that runs its evals, so the gate travels with the code it gates.

- **Turned on by:** `aid gen`
- **What exists:** a generator writes it into the tree (`packages/generator-sdk/src/scaffold.ts`)
- **Reference:** [cli](./reference/cli.md#gen)
- **Since:** `0.1.59`

### Cost and latency ceilings in CI

A cost or latency budget is an eval metric the harness measures around every case, so the generated workflow exits non-zero when a run spends or takes more than the spec allowed.

- **Turned on by:** `evals[].metrics[].kind: cost`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/evals.ts`)
- **Reference:** [spec](./reference/spec.md#kind-cost)
- **Since:** `0.1.153`

### A Dockerfile and an image

A container deployment emits the Dockerfile and the release workflow that builds and pushes the image it deploys.

- **Turned on by:** `deployments[].image`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/dockerfile.ts`)
- **Reference:** [spec](./reference/spec.md#image)
- **Since:** `0.1.70`

### Decision-backed points

A named question with its own reply shape, answered by TypeSafe AI Jev, the OpenAI Decisions API or the Gemini Decisions API, and referenced by guardrails, routers and evals.

- **Turned on by:** `decisions[]`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/guardrails.ts`)
- **Reference:** [spec](./reference/spec.md#decision)
- **Since:** `0.1.88`

### A decision-backed guardrail

An input guardrail asks a declared decision and enforces a minimum confidence, so the check is a typed answer rather than free text.

- **Turned on by:** `guardrails[].decision`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/guardrails.ts`)
- **Reference:** [spec](./reference/spec.md#guardrail)
- **Since:** `0.1.90`

### A decision eval metric

An eval scores a decision on its own reply shape, so a guardrail change is measured like any other behaviour.

- **Turned on by:** `evals[].metrics[].kind: decision`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/evals.ts`)
- **Reference:** [spec](./reference/spec.md#kind-decision)
- **Since:** `0.1.91`

### S3 and HTTP corpus sources

A retriever indexes an `s3://` prefix or one `http(s)://` document instead of a local directory, under the same glob grammar, with document ids relative to the prefix.

- **Turned on by:** `retrievers[].source.kind`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/retrieval.ts`)
- **Reference:** [spec](./reference/spec.md#retriever)
- **Since:** `0.1.134`

### Semantic chunking

A retriever cuts a document where the cosine similarity between adjacent units dips, so a boundary follows the topic rather than a character count; the units are embedded before the chunks are, and that boundary pass is priced into the ingest report.

- **Turned on by:** `retrievers[].chunking.strategy: semantic`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/retrievalIngest.ts`)
- **Reference:** [spec](./reference/spec.md#retriever)
- **Since:** `0.1.135`

### Scheduled re-ingestion

A retriever the application ingests itself declares a five-field cron read as UTC, and the generated module emits a cloud scheduler that submits the job running that retriever's ingest.

- **Turned on by:** `retrievers[].refresh.schedule`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/retrievalSync.ts`)
- **Reference:** [spec](./reference/spec.md#retriever)
- **Since:** `0.1.136`

### Tools federated behind a managed MCP endpoint

A `gateways` entry names an Amazon Bedrock AgentCore Gateway, its authorizer and the OpenAPI or MCP-server targets behind it, so a runtime reaches federated tools over one MCP endpoint instead of bundling every tool; an `aws-agentcore` runtime that names a gateway is handed its URL and the permission to invoke it.

- **Turned on by:** `gateways[], deployments[].runtime.gateway`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/gateway.ts`)
- **Reference:** [spec](./reference/spec.md#gateway)
- **Since:** `0.1.139`

### Cedar-governed gateways

A gateway can declare a managed Cedar policy engine (`gateways[].policyEngine`, spec 0.40) with its mode, validation mode and named Cedar policies. Both the OpenTofu module and the CDK construct render the engine, its policies and the gateway attachment, substituting the generated gateway ARN for `&#123;&#123;gatewayArn&#125;&#125;`; `log-only` records decisions before `enforce` applies them, and statements are authored explicitly rather than translated from `PolicyExpr`.

- **Turned on by:** `gateways[].policyEngine`
- **What exists:** a generator writes it into the tree (`packages/cli/src/infra/modules/gateway.ts`)
- **Reference:** [spec](./reference/spec.md#gatewaypolicyengine)
- **Since:** `0.1.218`

### Delivery profiles with a pinned placement and audit sink

A top-level `profile` names a bundle of required controls -- `standard` is the default and `enterprise` is the regulated one -- and a deployment can pin the `cloud`, `region` and `audit` sink it lands in, so the placement and the audit record are properties of the customer rather than of whoever ran the apply. The `profile` gate refuses an `enterprise` spec that omits a region pin, an audit sink, or a guardrail that runs on output.

- **Turned on by:** `profile, deployments[].cloud, deployments[].region, deployments[].audit`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/ir/src/gates/profile.ts`)
- **Reference:** [spec](./reference/spec.md#top-level-keys)
- **Since:** `0.1.142`

### A declared place for the spans, and an exporter that reaches it

Spec 0.27 gives a document an `observability` block: whether to record spans, what to redact, and whether they belong somewhere other than the process (`export: otlp`, with `endpointEnv` naming the variable that holds the collector address). The `observability/export` gate refuses an `otlp` export beside `trace: false`, and an `enterprise` profile that exports nothing, because an audit trail whose spans stay in the process is not one. From spec 0.41, `headersEnv` names the variable holding `key=value,...` request headers (never a value), `signals` selects traces and/or metrics so trace-only backends such as LangSmith and Langfuse receive no `/v1/metrics` posts, and `metricsEndpointEnv`/`metricsHeadersEnv` can give metrics their own destination; `ir/export-signals` and `ir/export-headers-without-otlp` refuse contradictory selections. Both targets emit the exporter wiring. `py-fastapi` emits `start_observability()`, `install_tracing()` and `shutdown_observability()` into `app/generated/observability.py`, which the app calls from its own entrypoint and lifespan to install OTLP/HTTP exporters over batched processors from `aid-runtime-python[otlp]` and flush them at exit. `ts-vercel` emits `tracing_export_status()`, `metrics_export_status()`, `start_observability()`, `startRouteObservability()`, `flushTelemetry()` and `shutdown_observability()` into `app/generated/observability.ts`; each generated route starts the exporters once, opens a SERVER span that honours incoming W3C `traceparent`/`tracestate`, and flushes buffered telemetry before the response resolves (or when a streamed response closes), so a serverless host does not drop the last batch. The TypeScript exporter is a dependency-free OTLP/HTTP JSON client over `fetch`; nothing is installed on import, so embedding AID does not decide telemetry for you. A target that installs no exporter refuses `export: otlp` rather than accept a destination nothing is sent to.

- **Turned on by:** `observability`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/observability.ts`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.150`

### A withheld field is removed from the text a trace keeps

`observability.redact` stopped being a declaration. A pipeline renders a prompt from named bindings, so the generated app knows which value went where and replaces the value of each named field in the text it records with `[redacted:&lt;name&gt;]`: the provider still receives the original, and the copy that outlives the request does not. An omitted list defaults to the field names the security gate already derives as sensitive, so a document that declares nothing is still covered. An agent run has no render -- it binds the same names somewhere else as of 0.1.165: every tool call arrives as a mapping keyed by declared argument names, the runner learns `name -&gt; value` from them, and the gateway -- the only code that writes model text to a span -- redacts both the prompt it records and the answer it records with those bindings. `aid trace export` reports `observability.redact` alone as `withheld` -- the set the runtime actually applies to model-call text -- and under `profile: enterprise` refuses a document that withholds nothing. The limit is stated rather than papered over: a value that enters only through the free text of a run request, never passed as a tool argument under its declared name, has no field name to match and is recorded as written. A document that runs an agent and declares no tool at all is refused by name, because its run has no structured record to bind.

- **Turned on by:** `observability.redact`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/observability.ts`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.161`

### The series the alarms watch, recorded and exported

Four series -- `agent.cost`, `agent.tokens`, `eval.cost` and `eval.latency.p95` -- are recorded by both `aid-runtime-python` and `@aid-framework/runtime` and leave by the same opt-in export as the spans: `configure_metrics()` / `configureMetrics()` install an OTLP/HTTP reader and the generated `metrics_export_status()` / `metricsExportStatus()` reports where it went. From spec 0.41, `observability.signals` selects which signals export (a trace-only backend uses `[traces]` and sends no `/v1/metrics`), while `metricsEndpointEnv` and `metricsHeadersEnv` override the metrics destination and headers. A run stopped by a guardrail or an exhausted ceiling publishes what it spent before the refusal propagates, and an eval suite publishes one `eval.cost` and one `eval.latency.p95` sample per case per run under the declared eval id, so the series an alarm filters on is the eval the spec declares. Both `py-fastapi` and `ts-vercel` declare `metrics` and emit the lifecycle that installs the reader; an alert over a series the target does not record is refused by `ir/alerts-unproduced` rather than shipped as an alarm that would never fire, and a target whose manifest lacks `metrics` records none and refuses all four.

- **Turned on by:** `observability`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/metrics.ts`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.152`

### A report across every deployment

`aid report &lt;dir&gt;` reads one directory of deployments -- each holding the `*.jsonl` files that deployment's trace sink wrote and any `*.baseline.json` it committed -- and prints spans, traces, measured cost, p95 latency, errors and baseline scores side by side, then a fleet total. A deployment with no trace files shows a dash rather than `$0.000000`, because "nothing was measured" and "measured zero" are different answers. Nothing is uploaded and nothing is joined to the repository, so the same command runs on a CI artifact download; `--budget` turns the total into a ceiling that fails the job.

- **Turned on by:** `aid report`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/report.ts`)
- **Reference:** [cli](./reference/cli.md#report)
- **Since:** `0.1.148`

### A review pack that keeps proved and declared apart

`aid review [spec]` prints what the build checked and what it only accepted as a declaration, each with the path a reviewer has to go and confirm: the identity issuer, the audit sink and its retention, the region pin, the private placement and its egress rule, the approvers and how many are required, and the secret names the platform must supply. It re-uses the `validate` pipeline and adds no gate, so a spec the build refuses is refused here too -- a pack for a spec that does not build would itemise controls the build never reached. The distinction it prints is the one the framework insists on everywhere else: the build reads the document, and it cannot contact your identity provider, look inside your network, or ask your approvers whether they agreed.

- **Turned on by:** `aid review`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/review.ts`)
- **Reference:** [cli](./reference/cli.md#review)
- **Since:** `0.1.185`

### Promotion policy for a candidate

Spec 0.28 states what a candidate is allowed to cost in quality and in spend: `evals[].gate.promotion` names the baseline prompt version, the quality drop and cost increase it may not exceed, and -- under `enterprise` -- who records the approval. `aid eval --compare` judges a recorded candidate baseline against a recorded accepted one and exits non-zero on a regression. Nothing auto-deploys: promotion is a gate pass plus a file in the tree.

- **Turned on by:** `evals[].gate.promotion`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/ir/src/gates/promotion.ts`)
- **Reference:** [spec](./reference/spec.md#eval)
- **Since:** `0.1.146`

### A spend allowance judged against recorded runs

A recorded baseline carries the model spend and wall-clock time of the run that produced it, next to its metric means. `aid eval --compare` computes the relative increase in spend between the accepted and candidate baselines and refuses a candidate above `gate.promotion.allowedCostIncrease`, printing both dollar figures and the move between them. The block is written only when the run metered it, so "spent nothing" and "did not measure" stay distinguishable: a baseline without spend is refused as unjudged rather than read as a zero.

- **Turned on by:** `aid eval --compare, evals[].gate.promotion.allowedCostIncrease`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/eval-compare.ts`)
- **Reference:** [cli](./reference/cli.md#eval)
- **Since:** `0.1.162`

### A stated list of what a customer may change

Spec 0.29 adds `overridable`: the base spec names every path an overlay may set and the bound each may move within -- a closed set of values (`from`) or a ceiling (`max`). A path that is not listed is not overridable, so "what may differ per customer" is a reviewable line in the base repo rather than a convention nobody wrote down. Listing a path does not open its children, and `allowWeaken` is a separate permission the base author grants per path.

- **Turned on by:** `overridable`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/spec/src/overlay.ts`)
- **Reference:** [spec](./reference/spec.md#overridablerule)
- **Since:** `0.1.147`

### One base spec, one file per customer

A per-customer overlay names its base and the paths it changes; `aid resolve` writes the concrete spec beside it, so the document that actually deploys is reviewed in the pull request like any other file. Six refusals stand between a customer file and a weakened control: an unlisted path, a relaxed guardrail action, a value outside its bound, a removed CI-gating eval, a profile that disagrees with the base, and a base that is not there. `aid resolve --check` fails in CI when the resolved artifact has drifted from its overlay.

- **Turned on by:** `aid resolve`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/resolve.ts`)
- **Reference:** [cli](./reference/cli.md#resolve)
- **Since:** `0.1.147`

### A fleet inventory computed from the tree

`aid fleet` discovers every overlay in the repository and reports one row per customer -- profile, pinned models, region, cost ceiling and whether the resolved document still passes every gate today -- with `--json` for a script. Discovery is by content rather than by a directory convention, and the gates are re-run rather than trusted, so `ok` means "passes now" and not "passed once". There is no service to keep warm and no state to drift.

- **Turned on by:** `aid fleet`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/fleet.ts`)
- **Reference:** [cli](./reference/cli.md#fleet)
- **Since:** `0.1.147`

### Generalized standard and enterprise bases

`aid init --template` scaffolds a spec that already passes the gates instead of an empty one: `standard` and `enterprise` are generalized bases to specialize for your domain, carrying the guards, budgets, ownership labels and enterprise controls each profile expects, while `support-copilot` and `enterprise-approvals` remain worked golden paths in a concrete domain. The test suite scaffolds and compiles all four, so a template that stops passing a gate breaks the build rather than onboarding someone into a broken spec.

- **Turned on by:** `aid init`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/init.ts`)
- **Reference:** [cli](./reference/cli.md#init)
- **Since:** `0.1.147`

### Alarms as generated infrastructure

Spec 0.30 lets a document declare `observability.alerts`: a metric, a window, a reduction and a threshold, optionally scoped to one agent or eval. The infra planner turns each one into a real alarm -- a CloudWatch alarm in the Terraform env root, a Cloud Monitoring policy on GCP, a `CfnAlarm` in the CDK app -- that pages `alert_channel_ids` and treats missing data as `missing` rather than healthy. The metric list is closed to the four series the deploy plan already derives (`agent.cost`, `agent.tokens`, `eval.cost`, `eval.latency.p95`), so an alarm cannot watch a number nothing produces. The unit comes from the metric rather than the author, so the description and the threshold cannot disagree.

- **Turned on by:** `observability.alerts`
- **What exists:** a generator writes it into the tree (`packages/cli/src/infra/modules/alerts.ts`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.149`

### A dataset from the runs you already have

`aid trace export --dataset &lt;name&gt;` turns a directory of traced runs into an eval dataset, so the first cases for a new agent come from production traffic instead of from someone guessing what people will ask. One run is one case: the prompt it was first given, the answer it last produced, and the calls, cost, wall time, model and tools beside it. The file is written in the same canonical form the Python `Dataset` writes, so a regenerated dataset diffs cleanly. The exit code separates the two failures that matter -- a run that recorded no payloads (the sink keeps text only when the application ran with `AID_TRACE_CONTENT=1`, and the refusal names that variable) and a file that already exists (refused without `--force`, because it may have been curated by hand since). Every case is tagged `unreviewed`, because `expected` is what the run happened to output: it is a record of behaviour, not a judgement about a good answer, and the honest next step is a person editing the file. The export reads the spec first and applies the policy it finds: it withholds `observability.redact` alone (the set the runtime actually replaces in recorded model text; feedback PII is a separate payload policy and is not proof), reports that applied set as `withheld` in its JSON output, and under `profile: enterprise` refuses a document that withholds nothing, because nothing would have removed a value before the trace was written. From spec 0.41, `--since`/`--until` select complete runs whose span timestamps overlap the window, `--sample`/`--seed` deterministically keep complete runs by trace-id hash, `--limit` caps the newest cases, and a case whose captured input or output was shortened by `contentMaxChars` is refused unless `--allow-truncated` is passed, in which case it carries the `truncated` tag and a warning. Window, sample rate/seed, selected/skipped and truncated counts are reported in the JSON and human summaries.

- **Turned on by:** `aid trace export`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/trace-export.ts`)
- **Reference:** [cli](./reference/cli.md#trace)
- **Since:** `0.1.154`

### A durable trace archive with checksums and manifests

Spec 0.41 gives a document a second trace lane for evaluation: `observability.archive` names the destination variable (`uriEnv`), a deterministic `sampleRate`, and an explicit content policy (`content: none` records metadata only; `content: redacted` records bounded payloads anyway). `py-fastapi` emits `start_archive()` and `archive_export_status()`, and `start_observability()` starts it beside the OTLP exporters; `ts-vercel` emits `startArchive()`, `archiveStatus()`, `startObservability()` and `flushArchive()` and flushes the archive inline after each generated route request, with `edge` deployments refused because the writer needs Node. Both runtimes buffer complete traces off the request path and commit gzip JSONL segments with a sidecar `aid.trace-archive.v1` manifest carrying the SHA-256, counts, time range, redaction set, sample rate and truncation flag; the data file is renamed before the manifest exists, so a crash before commit leaves no visible segment. Sampling is a SHA-256 of the trace id, so a trace is complete or absent and `aid cost` over an archive is a sample estimate rather than a full ledger. Payloads are bounded by `contentMaxChars` and truncation is marked with `aid.content.truncated`. The archive writer runs the same wire format on `filesystem`, `s3`, `gcs` and `azure-blob` through optional SDKs, with a bounded local spool, retry with backoff, checksum verification and status counters that never echo the destination or credentials.

- **Turned on by:** `observability.archive`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/observability.ts`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.223`

### Object storage adapters for trace archives

The archive writer stores checksummed, manifest-backed segments in a local or mounted filesystem, or in S3, Google Cloud Storage or Azure Blob Storage through optional adapters. The base runtimes install no cloud SDK: Python extras are `archive-s3`, `archive-gcs` and `archive-azure`; TypeScript declares the matching SDKs as optional peer dependencies. In both runtimes the adapter is loaded lazily at startup, a missing package reports `adapter-not-installed` on the status instead of failing requests, and writes are idempotent and conditional (S3 `IfNoneMatch: *` with SHA-256 checksums, GCS `ifGenerationMatch: 0`, Azure `ifNoneMatch: *`), so a retried upload never overwrites a committed segment and a conflicting object fails with a safe error. Transient provider failures retry with bounded jittered exponential backoff; non-retryable failures drop the segment visibly in the status counters. Credentials come only from the official SDK identity chain, and errors never echo a destination URI, response body or header.

- **Turned on by:** `observability.archive`
- **What exists:** the Python runtime implements it on the request path (`runtimes/python/src/aid_runtime/archive_store.py`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.224`

### Managed trace archive buckets with write-only workload grants

With `observability.archive.managed: true`, `aid infra gen --iac tofu` emits a private, versioned, encrypted bucket in the same environment, separate from any audit sink: `aws_s3_bucket` with public access blocked and SSE for `kind: s3` on AWS, or `google_storage_bucket` with uniform access and public access prevention for `kind: gcs` on GCP, each with a lifecycle expiry when `retentionDays` is declared. The bucket name is the operator-supplied `archive_bucket_name` because object-store names are globally unique. Compute modules inject the managed destination into the declared `uriEnv` and grant the workload only prefix write (`s3:PutObject` on AWS; `roles/storage.objectCreator` on GCP with a prefix condition) — never read, list or delete. Managed archives for filesystem, Azure Blob, Kubernetes, CDK or Helm are refused at plan time.

- **Turned on by:** `observability.archive.managed`
- **What exists:** a generator writes it into the tree (`packages/cli/src/infra/modules/archive.ts`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.224`

### Pull production archive segments locally

`aid trace pull --from &lt;path\|file://\|s3://\|gs://\|azure://&gt; --to &lt;dir&gt;` lists archive manifests under a local, mounted or object-store prefix, selects segments overlapping an optional inclusive `--since`/`--until` window (newest first, bounded by `--limit`), verifies each compressed segment against its manifest SHA-256 and span-record schema, and writes a flat directory of `.jsonl.gz` files plus manifests with `aid trace`, `aid cost`, `aid report` and `aid trace export` working unchanged. Resume skips verified files; a mismatching destination file is refused without `--force`; `--decompress` also writes plain `.jsonl` companions without double-reading them. Pulling is read-only against the source, lists only manifests, and never reads an orphan data object. S3, GCS and Azure Blob sources load optional provider packages (`@aid-framework/trace-provider-s3`, `-gcs`, `-azure`), retry transient failures with bounded backoff, delegate authentication to the official SDK identity chains, and answer `cli/trace-pull-adapter-missing` when a provider package or its SDK is absent. Corrupt segments fail with `cli/trace-pull-checksum` and partial results are counted; credentials never travel on the command line, in a URI or in an error.

- **Turned on by:** `aid trace pull`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/trace-pull.ts`)
- **Reference:** [cli](./reference/cli.md#trace)
- **Since:** `0.1.223`

### Scheduled trace collection to a review artifact

When a spec declares an evaluation archive with `observability.content: redacted`, both generators scaffold `.github/workflows/trace-collection.yml`: a weekly and manual workflow that pulls a bounded archive window with `aid trace pull`, samples it with `aid trace export --sample` into an unreviewed dataset, and uploads that dataset as a short-retention GitHub Actions artifact. The job targets the operator-configured `trace-collection` environment, reads the destination from the declared `uriEnv` variable, and authenticates to S3, GCS or Azure through the official OIDC actions with no stored credentials; filesystem archives run on an operator-selected runner with the share mounted. It requests `contents: read` only (plus `id-token: write` for cloud logins), never commits, pushes, opens a promotion PR, merges or applies, and leaves human curation as the only path to a versioned `gate.ci` dataset.

- **Turned on by:** `observability.archive`
- **What exists:** a generator writes it into the tree (`packages/generator-sdk/src/scaffold.ts`)
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.225`

### Unreviewed cases refuse a CI gate

`expected` in an exported case is what a run happened to output, so every case is tagged `unreviewed` and the tag is operative rather than advisory: a `gate.ci: true` eval refuses a dataset that still carries it, naming up to five of the cases and the two ways forward -- review each case and drop the tag, or take the eval out of the gate. A hand-curated dataset is unaffected, and so is an exported one until it is wired into a gate, which is exactly the moment an unexamined expectation would otherwise start deciding whether a change ships. The refusal lives in the runtime `Dataset` layer rather than in generated code, so a module edited by hand keeps it.

- **Turned on by:** `evals[].gate.ci`
- **What exists:** the Python runtime implements it on the request path (`runtimes/python/src/aid_runtime/evals/dataset.py`)
- **Reference:** [cli](./reference/cli.md#trace)
- **Since:** `0.1.160`

### A trajectory eval that runs an agent

An eval can name an agent (`target: agent:&lt;id&gt;`) instead of a pipeline, and the `py-fastapi` target -- which declares `agent-evals` -- emits an offline evaluator that runs the agent against each case and scores the calls it made with `tool-trace`, beside the response metrics, within the step and cost ceiling the agent declares. The evaluator drives the agent with a scripted or recorded model, so a case verifies the policy and plumbing of a run -- which tools were reachable, in what order they were called, whether an approval was respected -- and not the quality of a model answer; model quality is what the prompt and pipeline evals measure. A target that does not declare the capability is refused by `ir/eval-trajectory` rather than shipping an eval nothing runs.

- **Turned on by:** `evals[].target`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/evals.ts`)
- **Reference:** [spec](./reference/spec.md#eval)
- **Since:** `0.1.158`

### A real run, captured so CI can replay it

`aid eval --record &lt;path&gt;` makes the recording `AID_EVAL_TRANSCRIPT` replays: it runs the agent against the provider the spec pins and writes each request and response to `&lt;path&gt;` in the same shape replay reads, so a trajectory can be captured once against a real model and then re-run offline. Every agent eval prints a `provenance:` line after its summary -- `scripted` when the agent is declared on the `fake` provider, `recorded` when the turns came from a transcript, `live` otherwise, with the capture path appended when one was written -- because a green gate means something different in each mode. Recording is never automatic: only a run that asked for it writes a transcript, and the combinations that would produce a misleading one are refused instead. The command refuses `--record` beside `--compare`, `--record` unless exactly one suite runs, and `--record` on a target that is not an `agent:`, all as `cli/eval-record-unsupported`; the generated evaluator refuses a capture while `AID_EVAL_TRANSCRIPT` is also set, a capture of a scripted agent, a path that already exists, and a run that made no model call. A captured run is still a check on policy and plumbing rather than on model quality: it describes what the model did when the capture was taken, so a stale recording is a statement about the model that was pinned then.

- **Turned on by:** `aid eval --record`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/commands/eval.ts`)
- **Reference:** [cli](./reference/cli.md#eval)
- **Since:** `0.1.166`

### Metrics that score the run, not the answer

Spec 0.31 adds three metrics for an agent run: `step-count` (how many model calls a case took, against a ceiling the case sets), `forbidden-tool` (whether the run reached for a tool it was told never to call) and `approval-respected` (whether it stopped at the pauses it was given and honoured the decision it was handed). Each reads the trajectory the offline agent evaluator already produces, so all three need an `agent:` target and a spec naming one elsewhere is refused. The `evals/metrics` gate then refuses a metric that could only ever pass: a `step-count` ceiling at or above the agent's own `maxSteps` is reached by the agent's budget first, and an `approval-respected` metric on an agent with no `humanInTheLoop` and no tool declaring `requiresConfirmation` has no decision to score.

- **Turned on by:** `evals[].metrics`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/metrics.ts`)
- **Reference:** [spec](./reference/spec.md#eval)
- **Since:** `0.1.159`

### Coverage an enterprise document cannot waive

The coverage rule has always named the HTTP pipelines no CI-gating eval claims; from spec 0.31 an `enterprise` document is refused for one instead of warned about, and the same escalation covers a retrieval surface no eval measures. The rule and its diagnostic are unchanged -- what changes is the consequence, keyed to the profile rather than to a flag, so a document cannot claim the change control `enterprise` promises and still ship an unmeasured route. The escalation is version-gated, so a 0.30 document keeps the warning it was written against.

- **Turned on by:** `profile: enterprise`
- **What exists:** a build-time refusal holds the line; nothing is emitted for it (`packages/ir/src/gates/eval-coverage.ts`)
- **Reference:** [spec](./reference/spec.md#top-level-keys)
- **Since:** `0.1.159`

### A token verifier the build writes, not one it names

Spec 0.35 reserves `deployments[].identity.verifiedBy: aid`, and `py-fastapi` answers it by generating a real check instead of a seam. Every earlier `verifiedBy` named a component -- a module path, a gateway, a service -- and `ir/identity-verified-by` proved only that somebody was named. The literal `aid` is an instruction: the runtime ships `JwksVerifier`, which fetches `identity.jwksUri`, verifies the signature over the algorithms OIDC allows (RS, PS and ES at 256, 384 and 512 -- never `none`, never HMAC, so the key-confusion class is not reachable), compares `iss`, `aud` and `exp` with 30 seconds of leeway, caches the key set for five minutes and refetches once on an unknown `kid`. The generated `current_principal` keeps its signature and stops admitting everyone: no header, or a token it will not honour, is a `401` with `WWW-Authenticate: Bearer`. Four refusals gate the form -- `ir/identity-kind` (no SAML is generated), `ir/identity-audience`, `ir/identity-keys` (a `jwksUri` over `https` is required) and `ir/identity-conflict` (two deployments that disagree, including one that asks and one that declares an identity but stays silent). The limit is stated rather than hidden: it trusts the `jwksUri` the document declares, so it proves the token was signed by whoever publishes at that URI, not that the URI is the tenant the reviewers meant. A component name is still a declaration, and a document that omits `verifiedBy` still gets the anonymous principal.

- **Turned on by:** `deployments[].identity`
- **What exists:** a generator writes it into the tree (`packages/generators/py-fastapi/src/emit/agents.ts`)
- **Reference:** [spec](./reference/spec.md#top-level-keys)
- **Since:** `0.1.188`

### The whole spec as one picture, architecture first, live

`aid visualize` reads the spec through the same parser and IR build the generators use, then draws what it found: the project, every model, prompt, tool, retriever, guardrail, eval, agent step, pipeline and deployment, with an edge for each reference the spec actually makes, so a prompt naming a model the spec never declared shows up as a dangling fact instead of staying invisible. The project is drawn in three layers. The first is the architecture of the running service in five fixed columns -- triggers, declared identity and the runtime gateway, one box per deployment, the stores, knowledge bases and run state a served pipeline actually reaches, and the model providers, MCP servers, audit sinks and OTel collector they call -- joined only by the relationships the document states: `serves`, `connects`, and `records` with its retention; a secret is a name on its deployment, never a store box, because the spec never names the store. Below it are the process -- one lane per pipeline with its steps in the order the spec declares them and a header naming the deployments that serve it -- and the inventory of everything the document mentions. Selecting any component opens its detail: the facts the declaration states, what it stands for in the inventory, and, for a deployment, trigger, store, model or tool, the request path that reaches it step by step with the guardrail stage, redaction, approval, retrieval and fan-out facts declared at that point; a compute box carries the pipelines it serves by the same rule that draws its `serves` arrow, and selecting a flow row switches to the process layer with that step drawn. Run order comes only from what the declaration states -- list adjacency, and the arms of a branch, route, parallel or map step -- so the arrows never guess, and a pipeline no deployment serves is drawn and labelled as such rather than dropped. The layout is computed as a pure function of the IR, which is why it can be asserted in a test rather than eyeballed, and why the same spec always draws the same picture. The server is a `node:http` listener bound to `127.0.0.1` that ships its own page: no hosted backend, no CDN, no bundle, and no spec text in the HTML -- the client fetches the graph from `/api/graph` and writes every string with `textContent`, so `--json` and the browser are looking at one document. Saving the spec redraws in place over server-sent events rather than reloading, and a spec a gate refuses renders the diagnostics as an overlay with their codes, paths and hints, because a picture of a spec that does not build would be a lie. The same picture is on the documentation site: the Visualize page lets a visitor paste a spec or upload a file and compiles it in the browser through that same read, lower and gate path, drawing the identical three bands in an embedded frame. Nothing is sent anywhere and no install is needed, so the graph on the page is the graph the build would produce, refusals included: a spec a gate rejects is shown with its codes, paths and hints rather than declined.

- **Turned on by:** `aid visualize`
- **What exists:** a command does it when you run it; no generated file changes (`packages/cli/src/visualize/graph.ts`)
- **Reference:** [cli](./reference/cli.md#visualize)
- **Since:** `0.1.196`

## Declared and gated, not generated

These constructs are in the spec language and a gate enforces them, but no generator emits the behaviour they name, so they are listed apart from the inventory above and are not counted on the homepage. The declaration is what a reviewer reads before an apply; the last bullet is the part still to write.

### Durable run state, deployment identity and change approval

- **Declared by:** `state, deployments[].identity, deployments[].approvals`
- **Enforced by:** `ir/profile-identity, ir/identity-verified-by`
- **Not yet generated:** What *is* generated: the region pin and the audit sink reach the OpenTofu, `requiresApproval` reaches the generated tool step, the checkpoint is signed with the key `state.signingKeyEnv` names, a declared `state` store holds the checkpoint nonce, and a paused run is written to that store so `POST /agents/runs/{run_id}/resume` continues it after a restart. What is not: no generator verifies a token unless the deployment writes `verifiedBy: aid`, which from spec 0.35 makes `py-fastapi` generate the check (`generated-verifier` above) -- any other value names a component and is a declaration only. The same is true of the approval policy: the build refuses an `enterprise` deployment with none and generates the pause it names, but it cannot confirm the named reviewers are real people. The network placement these controls describe is inventoried separately (`network-placement`), because from 0.37 the container and cluster modules act on it.
- **Reference:** [spec](./reference/spec.md#top-level-keys)
- **Since:** `0.1.143`

### Declared feedback signals

- **Declared by:** `observability.feedback`
- **Enforced by:** `ir/feedback-pii`
- **Not yet generated:** A document can say which feedback it collects (thumbs, corrections, escalations) and which fields may ride along, and the `feedback` gate refuses a persistent store with no retention window or a correction store whose redaction list misses a field the spec already marks sensitive -- so a signal that could carry a customer name cannot be declared without a rule about it. Nothing is routed or stored: no endpoint is generated and no signal is captured. Feedback redaction governs feedback payloads, not model-call text, so it is deliberately not counted as proof for `aid trace export`: that command reports only `observability.redact`, the set the runtime actually applies to a trace.
- **Reference:** [spec](./reference/spec.md#observability)
- **Since:** `0.1.146`

## Refused, on purpose

An absent capability is stated once, here, with the diagnostic that enforces it, instead of being discovered during an apply or debugged in production.

### Jev as a generation model

Jev answers a declared decision. It is not in `SERVED_PROVIDERS`, so a `models[]` entry naming it has no adapter and is refused.

- **Enforced by:** `ir/provider-unsupported`

### Embeddings on a provider with no embeddings endpoint

The Anthropic Messages API serves chat only, so its adapter does not advertise `embeddings` and a spec that declares it is refused; Bedrock, Vertex AI and the Gemini API do advertise it, because each serves an embedding model over `invoke`, `:predict` and `:batchEmbedContents`.

- **Enforced by:** `ir/model-capability-missing`

### Streaming on an HTTP API

A deployment whose transport cannot stream is refused instead of buffering the response and calling it streaming.

- **Enforced by:** `ir/deploy-streaming`

### A stream from a model whose adapter returns the whole reply

Streaming is refused three ways. `ir/deploy-streaming` catches a transport that cannot stream at all. On `ts-vercel`, whose provider seam answers every request with one buffered body, the emitted route calls the gateway stream on the one model the pipeline generates with, so a model whose adapter cannot frame a reply is refused with `streaming-unsupported` when the app is generated instead of raising on the first request. `py-fastapi` no longer has that case: all six of its adapters decode a frame stream -- Bedrock included, from `ConverseStream` -- so a deployment that streams generates there and the plan-time refusals that remain under `unsupported-streaming` are the transport, the output guardrail and the pipeline shape.

- **Enforced by:** `streaming-unsupported`

### An image registry the release workflow cannot log in to

A generated release workflow knows four credential paths: the workflow token `ghcr.io` accepts, the repository secret pair `docker.io` names, and the OIDC federation `aws.ecr` and `gcp.artifact-registry` use. A registry id outside that table has no login the emitter can write, so the schema admits no other value and the spec is refused rather than publishing a workflow that fails on the first tag. A cloud registry is named by its id, not its host: the account, region and project are separate fields, and the workflow derives the host from them.

- **Enforced by:** `ir/deploy-image-incomplete`

### A registry whose login secrets are not named

The spec holds the *names* of the repository secrets a login reads, never the values. A `docker.io` image that omits `usernameSecret` or `tokenSecret` is refused, because the emitted workflow would otherwise log in with an empty credential and fail on the first tag. A cloud image is refused the same way when its `roleArn`, `serviceAccount` or `workloadIdentityProvider` is missing, or when it declares a field its registry does not read.

- **Enforced by:** `ir/deploy-image-credentials`

### `edge` on GCP

Cloud CDN serves static assets and cannot run the app, so the infra planner refuses the plan instead of emitting part of a project.

- **Enforced by:** `cli/infra-cloud-target-unsupported`

### A `kubernetes` deployment sent through an OpenTofu or CDK backend

A cluster is not a cloud module: the plan for a `kubernetes` deployment is a Helm chart, and neither OpenTofu nor CDK emits one. The refusal names the backend that does, because "run `aid infra gen --iac helm`" is a fix and "pick another cloud" is not.

- **Enforced by:** `cli/infra-kubernetes-backend-required`

### A `kubernetes` block on a deployment that is not placed on a cluster

The block declares a namespace and an ingress, and both are meaningless unless the workload is placed on a cluster. Ignoring it would let a spec read as a cluster placement while the plan emitted a serverless function, so the `kubernetes` gate refuses the mismatch instead.

- **Enforced by:** `ir/kubernetes-block-misplaced`

### An `enterprise` profile with a required control missing

`enterprise` is a promise that the controls a regulated deployment cannot go without are present, so a spec that declares it and then omits a region pin, an audit sink, or a guardrail that runs on output is refused by the `profile` gate. The three are reported separately -- `ir/profile-region`, `ir/profile-audit` and `ir/profile-guardrail` -- because each has its own fix, and the gate is what keeps the word `enterprise` from meaning nothing.

- **Enforced by:** `ir/profile-audit`

### An `enterprise` profile with no identity reference

A regulated deployment has to say where a caller is authenticated, so an `enterprise` spec with no `deployments[].identity` is refused by the `profile` gate. The block carries an issuer, an audience and the claim names that become the runtime `Principal`, and from spec 0.35 it can also name a key set: `verifiedBy: aid` makes `py-fastapi` generate the verification, while any other value names a component to write in `business/`. Either way AID never holds a tenant's signing key -- a generated verifier reads the public keys at `jwksUri`. `network`, `region` and `approvals` are refused separately -- `ir/profile-network` and `ir/profile-approvals` -- because each has its own fix.

- **Enforced by:** `ir/profile-identity`

### A generated verifier the document has not given enough to check

`verifiedBy: aid` is the one value of the key that asks the build to write a check, so it is refused unless the document supplies what a check needs. `ir/identity-kind` refuses it on `kind: saml`, because no SAML verification is generated. `ir/identity-audience` refuses a deployment with no `audience`, because a token checked for issuer alone is a token from any application on that issuer. `ir/identity-keys` refuses a deployment with no `jwksUri`, because there is no key set to verify against. `ir/identity-conflict` refuses two deployments that ask for different things -- a generated verifier beside a named one, or a generated verifier beside a deployment that declares an identity and asks for nothing -- because `current_principal` is one dependency for the whole tree and honouring only the asking deployment would check tokens from an issuer the other never named.

- **Enforced by:** `ir/identity-keys`

### A private network that is not private, or not declared

The `network` block requires `private` to be stated, so a spec that omits it is refused rather than read as false -- silence is not a decision about whether traffic leaves a VPC. Under `enterprise`, `private: false` is refused too, because the profile promises otherwise.

- **Enforced by:** `ir/profile-network`

### An `enterprise` profile with no production approval policy

A change-control policy is what makes a production apply reviewable, so an `enterprise` spec that deploys to production with no `deployments[].approvals` is refused. The policy is emitted as infrastructure, not read from repository settings: AID writes `infra/approvals.json` and binds it to the plan workflow, and never reads or sets a repo's protection rules.

- **Enforced by:** `ir/profile-approvals`

### An OTLP export with tracing turned off

A destination for spans that are not recorded is a contradiction, so `export: otlp` beside `trace: false` is refused by the `observability/export` gate. The exporter installs itself only when it is called, so the block names a destination the app may reach and the gate keeps the declaration from contradicting itself.

- **Enforced by:** `ir/observability-export`

### An `enterprise` profile whose spans never leave the process

The profile promises an audit trail, and a trail that stays inside the process disappears with the process. An `enterprise` document that records spans without exporting them to a collector is refused, which is the same argument the profile already makes about a missing audit sink.

- **Enforced by:** `ir/observability-export`

### An eval that targets an agent, on a generator that cannot run one

A target is judged by what it declares. `py-fastapi` declares `agent-evals` and emits an offline evaluator that runs the agent against a case and records the calls it made, so an `agent:` target builds there. `ts-vercel` does not declare it, so the gate refuses an `agent:` eval that targets it and names the generator, rather than shipping an eval nothing runs. `agents` alone is not the promise: a target can emit the agent loop without emitting anything that runs one offline.

- **Enforced by:** `ir/eval-trajectory`

### A `tool-trace` metric on a target that returns a response

Comparing the tool calls a run made needs a run. A prompt or pipeline target returns one response, which has no trajectory to score, so the metric is refused there and the hint points at `target: agent:&lt;id&gt;`. The three `0.31` trajectory metrics — `step-count`, `forbidden-tool`, `approval-respected` — read the same run, so they are refused on the same targets and the message names the quantity each one asks about. On an agent target `tool-trace` is measured, not refused; `cost` and `latency` ceilings are measured everywhere and each also sets a budget the cost gate and the deploy plan check.

- **Enforced by:** `ir/eval-trajectory`

### An approval policy that names fewer reviewers than it requires

`approvals.require: [security, platform]` with `minApprovers: 3` is not stricter, it is dead: every change would wait forever. The profile gate refuses it and quotes both numbers back, rather than emitting a workflow binding that reads as governance and behaves as an outage.

- **Enforced by:** `ir/profile-approvals`

### An agent that can write, with no durable store

An agent that can call a writing tool can be paused mid-write, and a paused run with no store dies with the process, leaving a write the operator cannot account for. So the `state` gate refuses an `enterprise` agent that reaches a `write` or `destructive` tool and declares no state.

- **Enforced by:** `ir/agents-state-store`

### An approval pause in front of a read

`requiresApproval` on a tool with no side effects pauses a run to ask a human about a read; the operator learns to approve without reading, which is worse than no approval step at all. The `approvals` gate refuses it, and refuses a pause whose run has nowhere to wait.

- **Enforced by:** `ir/approval-step-tool`

### A promotion policy with no baseline to promote from

A promotion compares two named prompt versions, so `gate.promotion.baseline` is required rather than defaulted. Without it the gate could not tell a bump from a no-op, and the CLI would compare a candidate against whatever happened to be in the tree.

- **Enforced by:** `ir/prompt-version-stale`

### A promotion of the version already in force

Promoting a prompt whose declared version is not greater than the baseline is refused: equal means nothing was bumped, so the candidate is the baseline and there is nothing to promote; behind means a rollback wearing the name of a promotion. Both are named, because the fix differs.

- **Enforced by:** `ir/prompt-version-stale`

### A quality allowance that no metric can spend

`allowedQualityDrop` is a budget over a quality metric. An eval whose metrics are all `cost` or `latency` has no quality to spend it on, so the policy is refused rather than read as a looser cost ceiling -- a stale allowance is how a regression ships.

- **Enforced by:** `ir/promotion-regression`

### A cost ceiling on an eval that records no cost

`allowedCostIncrease` compares two cost measurements. An eval with no `cost` metric records none, so the ceiling would be checked against nothing; the gate refuses it and points at the `cost` metric that would make it real.

- **Enforced by:** `ir/promotion-cost`

### A spend allowance no target in the build can measure

The allowance is judged against spend a runtime records. When every declared target lacks the `metrics` capability, no generated app will ever write that number, so the policy is refused rather than shipped as a promise nothing can keep. A mixed build still passes: one target that measures is enough.

- **Enforced by:** `ir/promotion-cost`

### An `enterprise` promotion nobody has to approve

The enterprise profile promises recorded change control. A promotion is a change to what production answers, so a `gate.promotion` with no `approval` block is refused under `enterprise` -- and `aid eval --compare` refuses to report a candidate as promotable until the approval record it names exists and is not empty.

- **Enforced by:** `ir/promotion-approval`

### Feedback kept forever, or kept without a redaction rule

A persistent feedback store with no `retentionDays` is refused, and so is one that collects `correction` text while its `pii.redact` list misses a field the spec already marks sensitive. Collected free text is the most likely place for a customer identifier to end up, so the gate asks both questions at build time rather than at audit time.

- **Enforced by:** `ir/feedback-pii`

### A customer overlay that edits a path the base never opened

An overlay is a strict allowlist, not a merge patch: a path absent from the base `overridable` block is refused by name, so a customer file cannot quietly set a field the framework author never considered per-customer. Adding the path to the base is the fix, and it is a diff somebody reviews.

- **Enforced by:** `overlay/path-not-overridable`

### A customer overlay that relaxes a control

Lowering a guardrail from `block` to `flag`, shortening an audit retention, or deleting a path is refused unless the base author wrote `allowWeaken: true` on that exact path -- so a weakened control is a decision recorded in the base repo rather than an edit buried in a customer file.

- **Enforced by:** `overlay/weakens-control`

### A customer overlay that deletes the eval gating CI

No base can permit this one. `allowWeaken` buys a weaker value, never the absence of the check, so an overlay that removes an eval with `gate.ci: true` is refused before the value is even compared. Deleting the `gate.ci` flag and keeping the eval is refused the same way -- it removes the check, not a value.

- **Enforced by:** `overlay/removes-eval`

### A customer overlay that moves a value past its declared bound

A `from` list is a closed set of values and a `max` is a ceiling, so a cost budget above the ceiling is refused even when the path is overridable and even when weakening is permitted: the bound is the answer, and the hint says which bound was hit.

- **Enforced by:** `overlay/value-out-of-bounds`

### An alarm whose series never leave the process

An alarm watches a metric, so the series has to be recorded and has to leave. A document that declares `observability.alerts` without `export: otlp` is refused by the `observability/alerts` gate, because the emitted alarm would watch a series that is recorded into a process that never sends it and stay silent forever -- which reads as health.

- **Enforced by:** `ir/alerts-unexported`

### An alarm over a series this build never writes

A series is only real where the generated runtime writes it, so an alarm over a metric the build does not record is refused by `ir/alerts-unproduced` rather than emitted as an alarm that reports no data forever. The diagnostic names the metric, the target that would have written nothing, and the capability plus `export: otlp` the document needs. Both `py-fastapi` and `ts-vercel` record all four -- `agent.cost`, `agent.tokens`, `eval.cost` and `eval.latency.p95` -- while a target that records none refuses every alert in the document.

- **Enforced by:** `ir/alerts-unproduced`

### An alarm whose reduction the series cannot answer

Alerts are limited to the four metrics the deploy plan derives, and each declares which reductions make sense for it. A `p95` over a cost total, or an `average` over a per-eval spend, is refused rather than emitted as an alarm that fires on a quantity nobody meant -- the diagnostic names the metric and the reductions it does support.

- **Enforced by:** `ir/alerts-aggregate`

### An alarm scoped to a name the document does not declare

An alarm may name the agent or eval it watches; that name becomes a metric dimension, so a typo would emit an alarm that filters on a value nothing writes and never fires. The gate resolves the name against the document and refuses an unknown one instead of letting it become a permanently silent alarm.

- **Enforced by:** `ir/alerts-source`

### A customer overlay whose profile label disagrees with the spec it resolves to

An overlay's `profile` is a checked label, not a second source of truth: it must match what the resolved document actually declares, so a customer file cannot claim `enterprise` control over a base that imposes none. Raising one customer to `enterprise` means marking `profile` overridable in the base and setting it in the overlay, so the stronger controls are gated on the resolved document.

- **Enforced by:** `overlay/profile-mismatch`

---

Next: [the full support matrix](./reference/support.md), [the generator targets](./reference/targets.md), or [the spec reference](./reference/spec.md).
