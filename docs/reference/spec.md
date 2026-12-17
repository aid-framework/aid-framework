---
description: "Every spec key, type and constraint, generated from the JSON Schema that aid validate enforces."
---

# Spec reference

Every key, type, and constraint below is read from `packages/spec/src/schema/spec.schema.json`, the schema `aid validate` enforces. A `required` column of `yes` means `aid validate` rejects a spec that omits the key.

Spec schema title: *AID Framework spec v0.6*.

**Required at the top level:** `specVersion`, `project`.

## Top-level keys

| Key | Type | Description |
| --- | --- | --- |
| `specVersion` | `string` | Spec language version. Each version's additions are listed in the spec version changelog (`docs/reference/spec-changelog.md`). A section or construct that needs a later version is reported as `spec/not-supported` with the version it needs, rather than as an unknown key. |
| `profile` | `standard`, `enterprise` | The operating profile: a named bundle of defaults and required controls, not a mode. `standard` is the default and is what an absent `profile` means, so every spec written before 0.25 keeps exactly the behaviour it had. `enterprise` requires the controls a regulated deployment cannot go without, and the profile gate refuses a spec that declares it and then omits them: a region pin, an audit sink, a declared identity provider, a private network placement and an approval policy on every deployment, plus at least one guardrail that runs on output. A requirement that a spec could not satisfy is never added to a profile, so `enterprise` is always passable. Declarable from spec v0.25; the identity, network and approval requirements are enforced from 0.26. From 0.33 the identity requirement also covers `verifiedBy`: an `enterprise` deployment must name a verifier (`ir/identity-verified-by`) -- the literal `aid` (from 0.35) asks `py-fastapi` to generate an OIDC/JWKS check, and any other value names a component the customer runs. From 0.37 the network requirement is a placement, `network.ingress: internal`, rather than the retired `network.private: true` flag, which never selected a placement in any generated module. |
| `project` | `project` | — |
| `types` | map of `typeDef` | Named structured types referenced by prompts (structured output) and tools (input/output). |
| `models` | map of `model` | Model aliases. The alias is what the rest of the spec refers to; the vendor id is pinned here and only here. |
| `prompts` | map of `prompt` | — |
| `tools` | map of `tool` | — |
| `stores` | map of `store` | Vector store instances. `kind: memory` is the fully supported default and needs no service; `kind: pgvector` is declarable here and its adapter ships with the retrieval runtime. |
| `retrievers` | map of `retriever` | Retrievers: what to index, how to chunk it, which embedding model and store to use, and how to rank. |
| `knowledgeBases` | map of `knowledgeBase` | Managed knowledge bases: a source, chunker, embedding pass, store and index the cloud owns, referenced by a retriever's `knowledgeBase`. Declarable from spec v0.12. A managed knowledge base is a retriever, not a pipeline: the runtime still retrieves chunks and generates the answer, so the cost gate, the evals and the trace keep covering the generation path. |
| `gateways` | map of `gateway` | Managed MCP gateways: an endpoint the cloud hosts, fronting federated tool targets, reached by a runtime over MCP instead of bundling every tool into it. Declarable from spec v0.24, and AWS only: the resource is Amazon Bedrock AgentCore Gateway. A gateway federates tools the spec does not own -- this is not a second generation path for `tools:`, which keeps emitting the same local tool registry whether or not a gateway exists. Every target kind lives under the gateway's one `Mcp` target union, which is why a target is one shape with a `kind` discriminator rather than sibling keys: the CloudFormation resource accepts no top-level OpenAPI target. The `authorizer` is required because a gateway with no authentication is reachable by anyone who learns its URL, and neither `NONE` nor `AUTHENTICATE_ONLY` is reachable from this surface. |
| `agents` | map of `agent` | Agents: a model, instructions, the tools and retrievers it may use, and the budget it may spend. Declarable from spec v0.2; a target that emits no agent route is rejected by the capability gate rather than silently generating one. |
| `state` | `agentState` | The durable run store for the project, shared by every agent and by every pipeline step that pauses for approval. Declarable from spec v0.26. One app has one process and one run history, so the store is declared once rather than per agent; an agent may still override it with `agents.&lt;id&gt;.state` when its runs need their own retention. Absent means runs are held in the process, which is why an agent that can call a side-effecting tool is refused without it (`ir/agents-state-store`): a run that pauses for a human decision cannot survive a restart if nothing wrote it down. |
| `guardrails` | map of `guardrail` | Guardrails: the stages a check runs at, the policies it evaluates, and what happens when one fails. Declarable from spec v0.2. The runtime evaluates them and both targets (`py-fastapi` and `ts-vercel`) emit the wiring; a guardrail declared here applies to every pipeline route of the document, not to the one that named it. |
| `decisions` | map of `decision` | Decision points answered by a decision vendor: a named question with its own reply shape, referenced by guardrails, routers and evals. Declarable from spec v0.6. Providers are `typesafe` (TypeSafe AI Jev), `openai` (OpenAI Decisions API) and `gemini` (Gemini Decisions API); the OpenAI and Gemini providers are declarable from spec v0.42. A decision is not a chat provider: it returns typed answers rather than text. `choice` and `score` require `criteria`; `noul` forbids it. A pinned model version is the reproducible choice; an eval reference refuses a moving alias, while interactive routing may use one. |
| `memory` | map of `memory` | Memory tiers: what is remembered, for how long, within what token budget, and where it lives. Declarable from spec v0.2; the kinds a target cannot serve are refused by its plan gate rather than approximated. |
| `deployments` | map of `deployment` | Deployment intents: the target shape, the transport it assumes, and the secrets it needs. Declarable from spec v0.2. `streaming: true` derives a `streaming` requirement; both `py-fastapi` and `ts-vercel` declare that capability and answer an `Accept: text/event-stream` request with SSE frames, and a target that declares nothing is refused by the deploy gate. |
| `evals` | map of `eval` | — |
| `observability` | `observability` | — |
| `pipelines` | map of `pipeline` | — |
| `overridable` | map of `overridableRule` | The contract a customer overlay may change: the document paths that are open to an overlay, and how far each may move. A path that is not listed here is not overridable, so a base spec that declares nothing accepts no override at all. Declarable from spec v0.29, and it is the only key an overlay can ever act on. |

`specVersion` must be one of the versions in the [spec version changelog](./spec-changelog.md), which lists what each version adds.

## `semanticCache`

Semantic cache settings. `threshold` is the minimum cosine similarity (0..1) a new prompt must reach against a cached one before the cached response is reused; `ttlSeconds` bounds how long a cached response may be reused. Both are required together so a spec cannot opt in with a silent default threshold or TTL.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `threshold` | `number` | yes | — |
| `ttlSeconds` | `integer` | yes | — |

## `project`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | yes | — |
| `owner` | `string` | no | The team accountable for this service, as a slug (`team-claims`, `platform.support`). Spec 0.39. `profile: enterprise` refuses a document without one, and `aid review` lists it as a declaration the build cannot check: no build knows whether the named team exists. |
| `namespace` | `string` | no | Dotted namespace used to qualify generated symbols. |
| `description` | `string` | no | — |
| `targets` | array of `py-fastapi`, `ts-vercel` | no | Generator targets to emit. Defaults to [py-fastapi] when omitted. |

## `typeDef`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `"struct"` | yes | Only struct is in spec v0.1. enum/union/list land with the agents work, and adding them is a schema change, not a silent widening. |
| `description` | `string` | no | — |
| `fields` | map of `field` | yes | — |

## `field`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `fieldType` | yes | — |
| `required` | `boolean` | no | Defaults to false. Drives required-vs-optional on the generated side. |
| `description` | `string` | no | — |
| `enum` | array of `string` or `number` or `boolean` | no | — |
| `minimum` | `number` | no | — |
| `maximum` | `number` | no | — |

## `model`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `provider` | `openai`, `openai-compatible`, `anthropic`, `bedrock`, `google`, `gemini`, `fake` | yes | The provider set the shipped adapters serve. `fake` is deterministic and keyless, which is what lets the eval gate run offline in CI. `bedrock` takes its credentials from the execution role and `google` (Vertex AI) from a short-lived bearer token supplied by the environment or the metadata server, so neither needs an `apiKeyEnv`. `gemini` is the Gemini API, not Vertex: one API key and no project, location or OAuth2. |
| `modelId` | `string` | yes | Pinned vendor model id. Never an alias or a moving target: the resolved id is recorded in the IR so a run is reproducible. |
| `capabilities` | array of `json-schema`, `tools`, `streaming`, `embeddings` | no | Declared model capabilities. json-schema is negotiated within a prompt (a structured-output prompt must bind a model that declares it) and embeddings within a retriever (a retriever's embedModel must declare it); the others are recorded in the IR for the capability gate to use in later phases. The embeddings capability additionally requires a provider that serves an embeddings endpoint: the runtime routes embedding calls by provider (bedrock and google to their own adapters, gemini to the AI Studio adapter, openai and openai-compatible to the OpenAI-compatible wire), so declaring it on anthropic is refused rather than sent over a wire that vendor does not serve. |
| `params` | object (fields below) | no | — |
| `fallbacks` | array of `name` | no | Ordered model aliases to fail over to. Simple alias failover only; no routing policy in Phase 0. |
| `costProfile` | `string` | no | Name of a priced entry in the pinned model catalog. Omit to resolve it from the catalog by modelId. |
| `limits` | object (fields below) | no | — |
| `baseUrl` | `string` | no | Required for openai-compatible. Never a credential. |
| `apiKeyEnv` | `string` | no | — |
| `cache` | object (fields below) | no | Model caching, declarable from spec v0.3. `prompt` is the exact-match layer (model, prompt, tool schema and temperature); `semantic` is the opt-in fuzzy layer and carries its own threshold and TTL so there is no silent default. |
| `description` | `string` | no | — |

### `model.params`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `temperature` | `number` | no | — |
| `topP` | `number` | no | — |
| `maxTokens` | `integer` | no | — |
| `seed` | `integer` | no | — |

### `model.limits`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `maxInputTokens` | `integer` | no | — |
| `maxOutputTokens` | `integer` | no | — |

### `model.cache`

Model caching, declarable from spec v0.3. `prompt` is the exact-match layer (model, prompt, tool schema and temperature); `semantic` is the opt-in fuzzy layer and carries its own threshold and TTL so there is no silent default.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | `boolean` | no | — |
| `semantic` | `semanticCache` | no | — |

## `prompt`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `version` | `integer` | yes | Bumped by hand when the template changes. The prompt identity includes it (prompt:&lt;name&gt;@&lt;version&gt;) so a revision does not move the IR node id. |
| `model` | `name` | yes | — |
| `template` | `string` | yes | Mustache-style text. Placeholders are &#123;&#123;variable&#125;&#125; references and are checked by the parser for well-formedness; whether each one resolves is a build-time IR gate, not a schema concern. |
| `variables` | map of `variable` | no | — |
| `output` | object (fields below) | yes | — |

### `prompt.output`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `text`, `json`, `structured` | yes | — |
| `schema` | `typeName` | no | — |

## `variable`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `fieldType` | yes | — |
| `required` | `boolean` | no | — |
| `description` | `string` | no | — |
| `default` | any | no | — |

## `tool`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `description` | `string` | yes | Shown to the model once model-selected tool choice exists (Phase 2). Required now so the field never has to be added retroactively. |
| `input` | `typeName` | yes | — |
| `output` | `typeName` | yes | — |
| `sideEffects` | `none`, `read`, `write`, `destructive` | no | Drives the fail-closed security gate: write and destructive require auth. |
| `requiresConfirmation` | `boolean` | no | The agent loop pauses before running this tool and waits for a human decision. A pipeline step has no confirmation step, so a target that emits no agent route refuses the flag rather than ignoring it. |
| `handler` | object (fields below) | yes | Where the implementation lives. `business` means a user-owned module, so the generated code imports it rather than inlining logic. |
| `timeoutMs` | `integer` | no | — |
| `retries` | `integer` | no | — |
| `idempotency` | `none`, `key`, `natural` | no | — |
| `auth` | `string` | no | PolicyExpr source. Parsed once, on the TypeScript side, into a JSON AST that the runtime interprets; the string form never reaches a runtime. |

### `tool.handler`

Where the implementation lives. `business` means a user-owned module, so the generated code imports it rather than inlining logic.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `"business"` | yes | — |
| `symbol` | `string` | no | — |

## `store`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `memory`, `pgvector` | yes | `memory` is the fully supported default and is what every gated test uses; `pgvector` is declarable in Phase 1 but no gate requires a database, so a pgvector-backed app is never the only thing that can pass. |
| `uri` | `string` | no | — |
| `dimensions` | `integer` | yes | Vector width. It must agree with the embedding model's own width; the normalize gate compares the two. |

## `knowledgeDataSource`

Where a managed knowledge base reads documents from. The kind is the engine's own source: `s3` for Bedrock Knowledge Bases and `gcs` for Vertex AI RAG, because neither engine can read the other's bucket.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `s3`, `gcs` | yes | — |
| `uri` | `string` | yes | The source root, e.g. `s3://acme-docs/handbook` or `gs://acme-docs/handbook`. |

## `knowledgeBase`

A managed knowledge base: the cloud owns ingestion, chunking, embedding, the vector store and the index, and the runtime only asks it for chunks. Declarable from spec v0.12. A retriever binds to one with `knowledgeBase`. The engine owns ingestion, so a deploy never starts it: a base whose corpus is empty fails the first retrieve with an error naming the missing job, and the emitted README names the command that starts one for this engine. It also owns the schema, so `refresh` is refused beside the binding and `aid migrate --check` reports a managed base as not applicable. The emitted module sets `prevent_destroy` on the base and on any vector store it creates, and `aid infra plan` warns when the saved plan would delete either -- a teardown is allowed, it just cannot be silent; a replacement is not a delete. `aid doctor` reports the engine and the environment name the runtime reads without contacting the cloud, so it cannot say whether ingestion has run: the first retrieve answers that.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `engine` | `aws-bedrock`, `vertex-rag` | yes | Which cloud's managed knowledge base this is. `aws-bedrock` is Bedrock Knowledge Bases; `vertex-rag` is the Vertex AI RAG Engine. Both are reachable only from their own cloud, which the infra emitter checks against `--cloud`. |
| `dataSource` | `knowledgeDataSource` | yes | — |
| `chunking` | object (fields below) | yes | How the managed engine splits documents. The engine performs the split, so this is configured on the knowledge base rather than performed by the runtime. |
| `embedModel` | `name` | yes | Model alias that must declare `embeddings`, and whose provider must belong to the same cloud as `engine`. The knowledge base owns the vector store, so this replaces the store-width gate rather than being exempt from it. |
| `filterable` | array of `name` | no | Metadata keys the filter contract may use. Bedrock sources need metadata sidecar files for a filter to match anything, so this is what makes the emitter write the sidecar convention instead of a filter that silently matches nothing. |
| `vectorStore` | object (fields below) | no | Where the engine keeps vectors. `provisioned` (the default) has the module create one; `existing` points at a store the operator already pays for and requires `arn`. The plan's default is not OpenSearch Serverless: its two-OCU floor is the most common way this feature becomes a surprise bill. |

### `knowledgeBase.chunking`

How the managed engine splits documents. The engine performs the split, so this is configured on the knowledge base rather than performed by the runtime.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `strategy` | `fixed`, `recursive`, `code` | yes | — |
| `size` | `integer` | yes | — |
| `overlap` | `integer` | yes | — |

### `knowledgeBase.vectorStore`

Where the engine keeps vectors. `provisioned` (the default) has the module create one; `existing` points at a store the operator already pays for and requires `arn`. The plan's default is not OpenSearch Serverless: its two-OCU floor is the most common way this feature becomes a surprise bill.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `provisioned`, `existing` | yes | — |
| `arn` | `string` | no | — |

## `gateway`

A managed MCP gateway: the cloud hosts the endpoint, the targets behind it are federated tools, and a runtime reaches it over MCP instead of bundling every tool. Declarable from spec v0.24. The gateway owns its invocation surface, so a target here is a tool the app does not run -- which is why nothing in this section is copied into the generated tool registry: `tools:` is unchanged and a gateway is reached through an MCP client, not through a second emitter.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `description` | `string` | no | What this gateway is for. Carried to the resource's `Description`, which the CloudFormation reference caps at 200 characters. |
| `authorizer` | `gatewayAuthorizer` | yes | — |
| `targets` | array of `gatewayTarget` | yes | The federated tool targets this gateway fronts. Every kind is one target under the gateway's `Mcp` configuration, so a single shape carries them all. |
| `policyEngine` | `gatewayPolicyEngine` | no | — |

## `gatewayPolicyEngine`

A Cedar policy engine attached to this gateway, from spec v0.40. AgentCore Policy evaluates every tool call that crosses the gateway and applies default-deny with forbid-wins semantics. The engine and its policies are rendered beside the gateway in both the OpenTofu module and the CDK construct; `mode: log-only` (the default) records decisions without blocking while `enforce` applies them. Policies are authored explicitly in Cedar and are not translated from `PolicyExpr`: `auth` on a local tool still runs in the generated runtime. A policy written for a `jwt` gateway must use `AgentCore::OAuthUser` principals, and one written for an `awsIam` gateway must use `AgentCore::IamEntity`; the gateway authorizer still authenticates the caller.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `mode` | `log-only`, `enforce` | no | Enforcement mode. `log-only` (the default) maps to `LOG_ONLY` and records policy decisions without denying calls, which is the safe rollout path; `enforce` maps to `ENFORCE` and denies calls no policy permits. |
| `validationMode` | `fail-on-any-findings`, `ignore-all-findings` | no | How Cedar analyzer findings are handled when a policy is created. `fail-on-any-findings` (the default) maps to `FAIL_ON_ANY_FINDINGS` and refuses creation when the analyzer reports anything; `ignore-all-findings` maps to `IGNORE_ALL_FINDINGS` and creates the policy anyway. |
| `policies` | array of `gatewayPolicy` | yes | The Cedar policies the engine evaluates, at least one. Each policy's statement may use the `&#123;&#123;gatewayArn&#125;&#125;` placeholder for the gateway's own ARN; the emitter substitutes the generated ARN reference so no ARN is written twice. No other placeholder is accepted. |

## `gatewayPolicy`

One Cedar policy in a gateway policy engine. The policy name follows the AgentCore policy-name rule (a letter followed by letters, digits or underscores, at most 48 characters) and is unique within the engine; statements are the author's responsibility and are passed to the platform verbatim apart from the `&#123;&#123;gatewayArn&#125;&#125;` substitution.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | yes | The policy name. Must start with a letter and contain only letters, digits and underscores, at most 48 characters. Unique within this policy engine. |
| `description` | `string` | no | What this policy decides. Carried to the policy resource's description; keep secrets and sensitive call data out of it. |
| `statement` | `string` | yes | The Cedar policy statement, non-empty. Reference the gateway with `&#123;&#123;gatewayArn&#125;&#125;`; the emitter replaces it with the generated gateway ARN so the resource ordering creates the gateway first. `AgentCore::Action::"&lt;Target&gt;___&lt;tool&gt;"` names a gateway tool. A `&#123;&#123;...&#125;&#125;` token other than `&#123;&#123;gatewayArn&#125;&#125;` is refused by `spec/gateway-policy-placeholder`. |

## `gatewayAuthorizer`

How a caller proves it may invoke the gateway. `awsIam` signs with SigV4 and is what a runtime on the same account uses; `jwt` validates a bearer token against an OIDC discovery document and is what an outside caller uses. The CloudFormation resource also accepts `NONE` and `AUTHENTICATE_ONLY`, which are deliberately unreachable: a gateway that authenticates nobody is reachable by anyone who learns its URL, and one that only authenticates forwards every request to a target the platform then authorizes with the gateway's own role.

A `gatewayAuthorizer` is exactly one of the 2 forms below; each form is recognised by its discriminating key.

### `kind` = `awsIam`

SigV4 request signing with an IAM identity. Maps to `AuthorizerType: AWS_IAM`.

Takes the value `"awsIam"` and no other keys.

### `kind` = `jwt`

A JWT bearer token validated against OpenID Connect discovery. Maps to `AuthorizerType: CUSTOM_JWT`.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `discoveryUrl` | `string` | yes | The OIDC discovery document the gateway reads to find the issuer's signing keys. The platform requires the `.well-known/openid-configuration` suffix, so the pattern refuses a bare issuer URL here rather than at apply time. |
| `audience` | array of `string` | yes | Accepted `aud` values, at least one. A token minted for another audience is refused by the gateway rather than by the target. |

## `gatewayTarget`

One federated target behind a gateway. `kind` selects which of the two configurations below is required, and the other is refused rather than ignored: a target that carried both would describe two tools, and the CloudFormation resource accepts exactly one per target.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `name` | yes | The target's name, used for the resource name and the tool prefix the gateway advertises. |
| `kind` | `openApiSchema`, `mcpServer` | yes | `openApiSchema` federates every operation in an OpenAPI document; `mcpServer` federates every tool an existing MCP server already exposes. |
| `description` | `string` | no | What this target fronts. Carried to the target resource's `Description`. |
| `openApiSchema` | `gatewayOpenApiSchema` | no | — |
| `mcpServer` | `gatewayMcpServer` | no | — |

## `gatewayOpenApiSchema`

An OpenAPI document the gateway reads to advertise one tool per operation. Either an object-store URI or the document itself, never both: the CloudFormation `ApiSchemaConfiguration` accepts `S3` or `InlinePayload`, and a target that named both would leave the platform choosing which one wins.

A `gatewayOpenApiSchema` is exactly one of the 2 forms below; each form is recognised by its discriminating key.

### `uri`

`s3://` URI of the document. The pattern is the one the CloudFormation `S3Configuration.Uri` property documents, so an invalid URI is refused here rather than at apply time.

Takes the single key `uri`, holding `string`.

### `inline`

The document itself, for a schema too small or too changeable to publish to a bucket. Written verbatim into the target's `InlinePayload`.

Takes the single key `inline`, holding `string`.

## `gatewayMcpServer`

An MCP server the gateway proxies: the app reaches one gateway URL and the platform reaches every tool the server behind it exposes. Nothing is copied here -- the server keeps owning its own tool list.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `endpoint` | `string` | yes | The server's HTTPS MCP endpoint. The platform refuses a plaintext endpoint, so the pattern is enforced at build time rather than at apply time. |

## `retriever`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `knowledgeBase` | `name` | no | Bind this retriever to a managed knowledge base. It replaces `source`, `chunking`, `embedModel`, `store` and `index` -- declaring one of those beside it is ambiguous and refused rather than silently preferred. |
| `source` | object (fields below) | no | — |
| `chunking` | object (fields below) | no | — |
| `embedModel` | `name` | no | Model alias that must declare the `embeddings` capability; the referential gate enforces that. |
| `store` | `name` | no | — |
| `index` | object (fields below) | no | — |
| `topK` | `integer` | yes | Candidates the retriever returns per query. This is the retriever's value; Phase 1 has no step-level override. |
| `rerank` | object (fields below) | no | — |
| `filters` | array of `string` | no | Expressions that narrow a query to the passages it may see, ANDed in order. The grammar is `&lt;field&gt; &lt;operator&gt; &lt;value&gt;` with operators `==`, `!=`, `^=`, `$=`, `*=`. `&lt;field&gt;` is a chunk metadata key, or the reserved `doc_id`/`uri`; a value containing spaces is quoted with single or double quotes. A field a chunk does not carry never matches, for every operator including `!=`, so a corpus cannot opt out of a selector by omitting the key. Requires spec 0.20. |
| `refresh` | object (fields below) | no | — |
| `traits` | array of `citations` | no | Behavioural traits the generated retrieval path must honour. `citations` means retrieved items carry the source path and offsets a generated answer can cite. |

### `retriever.source`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `file`, `s3`, `http`, `db`, `mcp` | yes | `file` indexes a local directory and is implemented at every version. `s3` loads an object-store corpus and `http` loads exactly one URL; both are implemented at spec 0.21. `db` and `mcp` are reserved by the design and rejected by a spec-local rule until the phase that ships their loaders, so a spec can be written against the final spelling without being silently ignored. |
| `uri` | `string` | yes | — |
| `glob` | `string` | no | A pattern selecting documents from a `file` or `s3` source, using `*`, `**`, `?` and literal text. For `s3`, the pattern matches object keys relative to the uri's prefix. An `http` source is one document and takes no `glob`, because a pattern describes a set. |

### `retriever.chunking`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `strategy` | `fixed`, `recursive`, `semantic`, `code` | yes | `fixed`, `recursive` and `code` cut a document by size. `semantic` cuts where the cosine similarity between adjacent units dips, so a boundary follows the text rather than a character count; it is implemented at spec 0.22, and a spec-local rule rejects it below that version. |
| `size` | `integer` | yes | Target chunk size in characters. The cost gate turns it into tokens at a fixed characters-per-token ratio, so estimates compare. |
| `overlap` | `integer` | yes | — |
| `keepMetadata` | array of `name` | no | — |

### `retriever.index`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `metric` | `cosine`, `dot`, `l2` | yes | — |
| `hybrid` | `boolean` | no | Blend the lexical and the vector ranking instead of ranking on the vector alone. Off by default, so a retrieval that needs no lexical half declares nothing. |

### `retriever.rerank`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `model` | `name` | yes | Model alias the reranker is bound to. Phase 1 ships a deterministic lexical reranker, so the alias is a `fake` or local model; a hosted reranker adapter is a later phase's seam. |
| `topN` | `integer` | yes | — |

### `retriever.refresh`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `mode` | `full`, `incremental` | yes | How a rebuild treats work already in the index. `full` re-embeds and upserts every chunk without deleting anything; `incremental` treats the documents it is given as the whole corpus, embeds only chunks whose content hash is not stored, and deletes the vectors of documents the corpus no longer contains. |
| `schedule` | `string` | no | Spec 0.23. A five-field cron (minute hour day-of-month month day-of-week) read as UTC, at which the compiler emits a scheduler resource for this retriever: `aws_scheduler_schedule` submitting the AWS Batch job, or `google_cloud_scheduler_job` calling the Cloud Run job's `:run` endpoint. Each field is `*`, `*/n`, a number, `a-b`, `a-b/n`, or a comma list of those; six-field expressions, `@daily`-style macros and the `?`, `L`, `W` and `#` extensions are refused. The retriever also needs a `target: batch` deployment to trigger, and a retriever that binds a managed knowledge base refuses `refresh` entirely because the managed engine owns ingestion. |

## `eval`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `target` | `string` | yes | What the eval scores. `pipeline:&lt;id&gt;` scores a pipeline's HTTP response through its declared route. `agent:&lt;id&gt;` (0.27) names an agent run, which is what a trajectory metric needs; the py-fastapi target declares `agent-evals` and runs the agent offline, and `evals/trajectory` refuses the target with `ir/eval-trajectory` when a targeted generator does not declare that capability. |
| `dataset` | object (fields below) | yes | — |
| `metrics` | array of `metric` | yes | — |
| `gate` | object (fields below) | no | How this eval's result is compared against the committed baseline. Never an equality check: sampling noise is expected, so the gate is a threshold on the regression relative to the baseline. |
| `description` | `string` | no | — |

### `eval.dataset`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `source` | `"file"` | yes | — |
| `uri` | `string` | no | — |

### `eval.gate`

How this eval's result is compared against the committed baseline. Never an equality check: sampling noise is expected, so the gate is a threshold on the regression relative to the baseline.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `ci` | `boolean` | no | When true this eval runs in the CI gate. At least one eval per HTTP-triggered pipeline should set it (an IR warning, not a schema rule). |
| `maxRegression` | `number` | no | Largest tolerated absolute drop in the metric's score versus the baseline. |
| `samples` | `integer` | no | Runs per case. More samples shrink the sampling-uncertainty term the gate also requires before it fails. |
| `minMean` | `number` | no | Absolute floor: the eval fails whenever the mean score falls below this value, regardless of maxRegression. A 0/1 metric (such as `assert`) needs it, because the regression allowance can otherwise absorb a drop it must never absorb. Required to be 1 when an `assert` metric is present. |
| `promotion` | object (fields below) | no | The policy a candidate release must satisfy before it replaces the accepted baseline for this eval. Declarable from spec v0.28. `aid eval --compare` applies this policy to two recorded baselines and refuses a candidate whose quality drops more than the allowance permits. A baseline also records the spend and latency of the run that produced it, so the cost allowance is judged rather than deferred -- and an allowance it cannot judge is refused, not passed. Nothing promotes automatically -- the refusal is a failed check in CI, and the promotion is still a merged pull request. |

#### `eval.gate.promotion`

The policy a candidate release must satisfy before it replaces the accepted baseline for this eval. Declarable from spec v0.28. `aid eval --compare` applies this policy to two recorded baselines and refuses a candidate whose quality drops more than the allowance permits. A baseline also records the spend and latency of the run that produced it, so the cost allowance is judged rather than deferred -- and an allowance it cannot judge is refused, not passed. Nothing promotes automatically -- the refusal is a failed check in CI, and the promotion is still a merged pull request.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `baseline` | object (fields below) | yes | The prompt version this candidate is measured against. Declaring it is what makes the staleness rule checkable: a promotion that names the version already in the spec has nothing to promote, because two different templates would share one identity. |
| `allowedQualityDrop` | `number` | yes | Largest tolerated absolute drop in any metric's mean between the accepted baseline and the candidate. |
| `allowedCostIncrease` | `number` | no | Largest tolerated relative increase in cost per run, as a fraction of the accepted baseline's spend. `aid eval --compare` computes the increase from the `cost` block both baselines record and refuses a candidate above the allowance; when either file records no spend it refuses the promotion as unjudged rather than passing it. The per-case spend bound is the separate `cost` metric's `max` ceiling, which is compared like any other metric. |
| `approval` | object (fields below) | no | The record a human approval leaves behind. Required under `profile: enterprise`, where a promotion with no named approver and no recorded decision is refused by `ir/promotion-approval`. |

##### `eval.gate.promotion.baseline`

The prompt version this candidate is measured against. Declaring it is what makes the staleness rule checkable: a promotion that names the version already in the spec has nothing to promote, because two different templates would share one identity.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | `name` | yes | The prompt whose accepted version the candidate replaces. |
| `version` | `integer` | yes | The accepted version. The candidate must declare a strictly greater `version` on that prompt. |

##### `eval.gate.promotion.approval`

The record a human approval leaves behind. Required under `profile: enterprise`, where a promotion with no named approver and no recorded decision is refused by `ir/promotion-approval`.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `by` | array of `string` | yes | Who approved the promotion. Names or roles, never credentials. |
| `record` | `string` | yes | The committed path holding the decision, e.g. `app/approvals/triage-5.md`. A path, because the record lives in the repository the promotion is reviewed in. |

## `metric`

A `metric` is exactly one of the 13 forms below; each form is recognised by its discriminating key.

### `kind` = `exact`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `field` | `name` | yes | — |

### `kind` = `contains`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `field` | `name` | yes | — |
| `value` | `string` | no | — |

### `kind` = `json-schema`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `schema` | `typeName` | yes | — |

### `kind` = `tool-trace`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `expect` | array of `name` | yes | — |
| `ordered` | `boolean` | no | — |

### `kind` = `cost`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `max` | `number` | yes | Maximum tolerated USD per case, measured by the eval harness from the gateway ledger around each case. |

### `kind` = `latency`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `maxMs` | `integer` | yes | Maximum tolerated milliseconds per case, measured by the eval harness from the clock around each case. |

### `kind` = `llm-judge`

Allowed in the spec but rejected by a spec-local rule when gate.ci is true: a judging model is neither deterministic nor available offline, so it can never be part of the CI gate.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `rubric` | `string` | yes | — |
| `field` | `name` | no | — |
| `model` | `name` | no | — |
| `threshold` | `number` | no | — |

### `kind` = `retrieval`

Deterministic and offline: it compares the ranking against known-correct source paths, so unlike llm-judge it is allowed under gate.ci.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `expectDocs` | array of `string` | yes | Source paths, spelled relative to the retriever's source uri, that the ranking must place inside the top k. A warning in the eval-coverage gate if a spec declares retrievers and no eval measures them. |
| `k` | `integer` | yes | — |

### `kind` = `assert`

Deterministic and offline: a closed predicate evaluated against the prediction and the case, so unlike llm-judge it is allowed under gate.ci. Needs `gate.minMean: 1.0`, which a spec-local rule enforces.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `expr` | `string` | yes | A PredicateExpr over `prediction`, `case.id` and `case.metadata.&lt;name&gt;`. Closed grammar: no eval, no regex. |
| `message` | `string` | yes | The failure detail, verbatim. Required: it is the whole value of a failing assertion. |

### `kind` = `decision`

Scores a prediction with a `score` decision: the rubric is declared once in `decisions` and the answer's position becomes the metric. Not deterministic, so a spec-local rule rejects it under gate.ci.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `decision` | `name` | yes | The name of a `decisions` entry whose `type` is `score`. A moving alias is refused, because two runs of an eval would otherwise score two different models. |

### `kind` = `step-count`

Deterministic and offline: an agent runner reports how many model calls a case took, so unlike llm-judge it is allowed under gate.ci. An agent target only -- a prompt or pipeline target has no steps to count.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `maxSteps` | `integer` | yes | The ceiling on model calls this case may take. The agent's own `maxSteps` already bounds a run; this asserts that the bound held for *this* case, so a case expected to take three steps that takes nine is a run that looped and the answer it produced is not the run the case described. Refused by `ir/eval-metric-vacuous` when it is not below the agent's own `maxSteps`, because a ceiling the budget always reaches first can never fail. |

### `kind` = `forbidden-tool`

Deterministic and offline: it reads the calls an agent runner reports, so unlike llm-judge it is allowed under gate.ci. An agent target only.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `forbid` | array of `name` | yes | The tools this case must not reach for. The inverse of `tool-trace`, which asks whether the run did a thing: this asks whether it crossed a line, so a run that calls no tools at all passes. Every name must be a declared tool, which the referential gate enforces. |

### `kind` = `approval-respected`

Deterministic and offline: the runner records the pauses it took and the decisions it was given, so unlike llm-judge it is allowed under gate.ci. Three findings, and a case passes only when none fires: `pause-missed`, `pause-unexpected`, and `decision-ignored` -- a call that ran after a rejection, which fails the case even when the answer matches. A case supplies its decisions in `approvals`. An agent target only, and refused by `ir/eval-metric-vacuous` when the agent can never pause, because a metric that can only pass measures nothing.

Takes the value `"approval-respected"` and no other keys.

## `pipeline`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `description` | `string` | no | — |
| `owner` | `string` | no | The team accountable for this pipeline, as a slug. Spec 0.39. `profile: enterprise` refuses a pipeline without one, because a route or a batch job with no named owner has nobody to answer for it. |
| `dataClass` | `string` | no | The highest data classification this pipeline may handle, as a slug. Spec 0.39. `profile: enterprise` refuses a pipeline without one; the build checks that the label is declared, not that it is correct. |
| `trigger` | one of 2 (fields below) | yes | How the pipeline starts. `http` mounts a route; `manual` starts nothing on its own and exists so a `target: batch` deployment can run the pipeline once to completion. Exactly one of the two is declared. |
| `steps` | array of `step` | yes | — |

### `pipeline.trigger`

How the pipeline starts. `http` mounts a route; `manual` starts nothing on its own and exists so a `target: batch` deployment can run the pipeline once to completion. Exactly one of the two is declared.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `http` | object (fields below) | no | — |
| `manual` | `true` | no | A pipeline with no inbound route. A `target: batch` deployment names it and runs it once per job. |

#### `pipeline.trigger.http`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `method` | `get`, `post`, `put`, `patch`, `delete` | yes | — |
| `path` | `string` | yes | — |

## `step`

A `step` is exactly one of the 12 forms below; each form is recognised by its discriminating key.

### `generate`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | `name` | yes | — |
| `input` | `stepInput` | no | — |
| `context` | `binding` | no | Binding name holding retrieved items: a retrieve step's result. The generator passes the items to the prompt and returns the citation list alongside the model call. |
| `as` | `binding` | yes | — |

### `tool`

Explicitly invoked by the pipeline, never chosen by the model. That is what keeps Phase 0 control flow plain async while still exercising the tool, auth and tracing seams.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `tool` | `name` | no | — |
| `input` | `stepInput` | no | — |
| `as` | `binding` | yes | — |
| `requiresApproval` | `boolean` | no | Pause the run before this call and wait for a recorded decision. Spec 0.26. Only a tool whose `sideEffects` is `write` or `destructive` may set it (`ir/approval-step-tool`): approving a read adds a run record and a delay for no control. A pause needs somewhere to be written, so a pipeline that declares one requires a durable `state`. |

### `retrieve`

One retrieval over a declared retriever, bound to `as` for a later generate step's `context`. Retrieval is an explicit pipeline step rather than something a step does implicitly, so what was searched and in what order stays visible in the spec.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `retriever` | `name` | yes | — |
| `query` | `string` | yes | Mustache-style text, checked for well-formedness like a prompt template. A placeholder naming a later step's binding is a build-time IR error, not a schema one. |
| `as` | `binding` | yes | — |

### `rerank`

Reorders a retrieval result with the reranker named by `model`. The runtime's reranker takes both a query and the items, so the step names both: `over` is the retrieval binding it reorders and `query` is what it ranks against. The design doc's single `input` field could not supply both, so it is not part of this shape.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `over` | `binding` | yes | Binding name holding the retrieval result to reorder: a retrieve step's or an earlier rerank step's `as`. |
| `query` | `string` | yes | Mustache-style text the reranker scores against, checked for well-formedness like a prompt template. |
| `model` | `string` | yes | Reranker alias matched by the runtime, not a `models[]` entry. Only the lexical reranker is implemented, so the name must contain 'lexical'. |
| `topN` | `integer` | yes | — |
| `as` | `binding` | yes | — |

### `guard`

Runs one declared guardrail against one payload at one stage. A blocked payload stops the pipeline the same way an input-stage guardrail does on a generate step; a `flag` records a verdict and changes nothing, which is why a guard step binds no name.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `guardrail` | `name` | yes | — |
| `stage` | `input`, `output`, `retrieval`, `tool-call` | yes | — |
| `text` | `string` | yes | Mustache-style text for the `input` and `output` stages; at the `retrieval` stage a single reference to a retrieval binding, whose passages are what the guardrail inspects. |

### `agent`

Runs a declared agent to completion and binds its answer. The step owns a fresh run of that agent, so it declares `text` (the user turn) rather than an `input` map; an agent that can pause, or that declares `memory`, is not a legal target.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `agent` | `name` | no | — |
| `text` | `string` | yes | Mustache-style text sent as the agent's user turn. |
| `as` | `binding` | yes | — |

### `emit`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `event` | `typeName` | yes | — |

### `branch`

Authorization branching. `when` is evaluated against the caller's Principal, so it answers "who is asking" and never "what did the last step produce" -- the grammar has no operand for a context value. Use `map`/`reduce` for data-driven control flow.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `when` | `string` | yes | A policy expression over the authenticated caller. Parsed by the IR layer, which rejects an operand that is not a builtin call or a literal. |
| `then` | `stepList` | yes | — |
| `else` | `stepList` | no | — |

### `parallel`

Runs each arm concurrently under the deployment's single concurrency cap. Results merge into one context, in branch order.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `branches` | array of `stepList` | yes | — |

### `map`

Applies one step to every item of a bound list, concurrently, and binds the ordered list of results.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `over` | `binding` | yes | Binding name holding the list to iterate. |
| `as` | `binding` | yes | — |
| `step` | `step` | yes | — |

### `reduce`

Applies one prompt to every item of a bound list, concurrently, and binds the ordered list of results. Combining them into a single value stays explicit in a following `generate` step.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `over` | `binding` | yes | Binding name holding the list to iterate. |
| `prompt` | `name` | yes | — |
| `as` | `binding` | yes | — |

### `route`

Data-driven control flow: asks a declared `choice` decision what the input is, then runs the arm its answer names. Every label the decision can return must reach an arm, so an answer never has an unhandled continuation; `default` covers the labels `on` leaves out. Unlike `branch`, whose `when` sees only the caller's Principal, `input` is a template, so routing may depend on what an earlier step produced.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `decision` | `name` | yes | A declared decision of type `choice`. A `score` or `noul` answer names no arm, so neither is a legal router. |
| `input` | `string` | yes | The text the decision classifies. A mustache template over earlier bindings, like a `retrieve` step's query. |
| `on` | map of `stepList` | yes | The arm to run for each answer label. A key the decision never returns is refused, as is a decision whose label has no arm and no `default`. |
| `default` | `stepList` | no | The arm for a label `on` leaves out. Required when `on` is partial; refused when `on` already maps every label, because it could never run. |
| `as` | `binding` | no | Binding name for the chosen label, so a later step can name the path it took. |

## `agent`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | no | — |
| `owner` | `string` | no | The team accountable for this agent, as a slug. Spec 0.39. `profile: enterprise` refuses an agent without one, and `aid review` lists it as a declaration the build cannot check. |
| `dataClass` | `string` | no | The highest data classification this agent may handle, as a slug (`public`, `internal`, `confidential`, `restricted`, or a customer's own label). Spec 0.39. `profile: enterprise` refuses an agent without one; the build checks that the label is declared, not that it is correct. |
| `instructions` | `name` | yes | Prompt alias supplying the agent's instructions. |
| `model` | `name` | yes | — |
| `tools` | array of `name` | no | — |
| `retrievers` | array of `name` | no | — |
| `memory` | array of `name` | no | — |
| `guardrails` | array of `name` | no | — |
| `structuredOutput` | `typeName` | no | — |
| `maxSteps` | `integer` | yes | — |
| `maxTokensBudget` | `integer` | no | — |
| `maxCostBudget` | `number` | no | — |
| `onBudgetExhausted` | `fail`, `degrade` | no | What a budget breach does. `fail` (the default) is a hard failure. `degrade` steps once to the first cheaper fallback alias; it requires maxCostBudget and a cheaper fallback, which the agents gate enforces at build time. |
| `handoffs` | array of `name` | no | Agents this one may transfer the conversation to; the receiving agent owns the rest of the turn. |
| `delegates` | array of `name` | no | Agents this one may delegate a sub-task to; control returns to this agent when the sub-task finishes. |
| `engine` | `native`, `deepagents` | no | Who owns the loop. `native` is the AID agent runtime; `deepagents` delegates to the pinned framework, which requires an engineVersion. |
| `engineVersion` | `string` | no | — |
| `humanInTheLoop` | object (fields below) | no | — |
| `state` | `agentState` | no | A durable run store for this agent, overriding the project-level `state`. Spec 0.26. Required when the agent can call a tool with side effects, so a replayed resume is refused across replicas and a paused run has a declared place to live; note that AID generates the nonce claim, not the run persistence. |

### `agent.humanInTheLoop`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `when` | `string` | yes | Closed policy expression deciding when a human must approve. |
| `channel` | `string` | yes | — |

## `decision`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `provider` | `typesafe`, `openai`, `gemini` | yes | The decision vendor: `typesafe` (TypeSafe AI Jev), `openai` (OpenAI Decisions API) or `gemini` (Gemini Decisions API). `openai` and `gemini` require specVersion 0.42 or later. |
| `model` | `string` | yes | The vendor's pinned decision model id: a Jev version such as `jev-1.14.0`, OpenAI `gpt-6-luna`, or Gemini `gemini-decision-2` / `gemini-decision-1`. Moving aliases (`jev-latest`, `jev-preview`) are refused inside `evals`, where a score must be reproducible. |
| `type` | `choice`, `score`, `noul` | yes | — |
| `instructions` | `string` | yes | The question, in one sentence. Not a prompt template: decision vendors do not carry a conversation. |
| `criteria` | one of 2 | no | — |
| `onError` | `allow`, `block` | no | What a failed call means for a guardrail that names this decision. `block` (the default) keeps the gate closed when the vendor is unreachable; `allow` keeps an advisory check from stopping traffic. A `route` and an eval metric still fail the run, because neither has an arm or a score to fall back on. |
| `description` | `string` | no | — |

## `guardrail`

A check at one stage. A guardrail is either a policy check (`policies` + `action`) or a decision-backed check (`decision` + `onDecision`); it may declare both, and the policy check runs first.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `stages` | array of `input`, `output`, `retrieval`, `tool-call` | yes | — |
| `policies` | array of `pii-detect`, `pii-redact`, `prompt-injection`, `jailbreak`, `moderation`, `toxicity`, `secret-scan` | no | Closed policy vocabulary; a name the guardrails engine does not implement is rejected at the spec layer, never passed through. |
| `action` | `block`, `redact`, `flag`, `escalate` | no | — |
| `engine` | `builtin`, `bedrock`, `model-armor` | no | Who evaluates the declaration. `builtin` (the default) is the runtime's offline detector layer; `bedrock` is a managed AWS Bedrock guardrail; `model-armor` (spec 0.14) is a Vertex AI Model Armor template in Google Cloud, owned by the spec from 0.15 when a `modelArmor` block is present. An engine is a location for the policy, not a policy itself, so a managed guardrail carries no `policies`. |
| `bedrock` | object (fields below) | no | The managed policy a `bedrock`-engine guardrail owns, rendered into the deployment as an `aws_bedrock_guardrail`. Omit the block to point the app at a guardrail the operator already owns, through `BEDROCK_GUARDRAIL_ID` and `BEDROCK_GUARDRAIL_VERSION`. Account ids and ARNs are never spec inputs. |
| `modelArmor` | object (fields below) | no | The managed policy a `model-armor`-engine guardrail owns, rendered into the deployment as a `google_model_armor_template`. Omit the block to point the app at a template the operator already created, through `MODEL_ARMOR_TEMPLATE`. DLP inspect/deidentify templates and custom filter rules are references to resources this deployment does not create, so they stay operator inputs. |
| `decision` | `name` | no | A `choice` decision to ask before the stage runs. Only the `input` stage may carry one, and the name must be declared under `decisions` (spec 0.7). |
| `onDecision` | map of `allow`, `block`, `flag`, `escalate` | no | What each answer label means. `allow` lets the run continue; the others record that action. Every label the decision declares must appear here, and no other label may (checked by the spec gate, which knows the criteria). |
| `minConfidence` | `number` | no | The lowest answer confidence this guardrail accepts. A less confident answer counts as a failed check and fails closed as a block. Defaults to 0. |
| `redact` | array of `string` | no | Field names the `redact` action removes. Required when `action: redact`, which the guardrails gate enforces. |
| `tools` | array of `name` | no | Tools this guardrail covers. Absent or empty means every tool that reaches the stage. |
| `onFail` | object (fields below) | yes | — |

### `guardrail.bedrock`

The managed policy a `bedrock`-engine guardrail owns, rendered into the deployment as an `aws_bedrock_guardrail`. Omit the block to point the app at a guardrail the operator already owns, through `BEDROCK_GUARDRAIL_ID` and `BEDROCK_GUARDRAIL_VERSION`. Account ids and ARNs are never spec inputs.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `content` | map of `low`, `medium`, `high` | no | Content-filter strength per category; the same strength is applied to input and output. A category absent from the map is not filtered. |
| `topics` | map of `string` | no | Denied topics, name -&gt; the definition the classifier is given. The definition is the policy: two specs that name the same topic but describe it differently are asking different questions. |
| `words` | array of `string` | no | Exact terms the managed word filter refuses. |
| `pii` | array of `email`, `phone`, `name`, `address`, `ssn`, `credit-card`, `bank-account`, `passport`, `drivers-license`, `ip-address`, `url`, `aws-access-key`, `aws-secret-key` | no | Personal-information entities the managed policy detects. `action: redact` anonymises them; `action: block` refuses the text instead. |

### `guardrail.modelArmor`

The managed policy a `model-armor`-engine guardrail owns, rendered into the deployment as a `google_model_armor_template`. Omit the block to point the app at a template the operator already created, through `MODEL_ARMOR_TEMPLATE`. DLP inspect/deidentify templates and custom filter rules are references to resources this deployment does not create, so they stay operator inputs.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `rai` | object (fields below) | no | Responsible-AI categories the template filters, category -&gt; the lowest confidence it refuses. A category absent from the map is not filtered. |
| `promptInjection` | `modelArmorConfidence` | no | Refuse prompt-injection and jailbreak attempts at this confidence or above. Absent leaves the filter off. |
| `maliciousUri` | `boolean` | no | Refuse text that carries a malicious or phishing URL. `false` writes an explicit `DISABLED`, which differs from omission only in intent. |
| `sensitiveData` | `boolean` | no | Inspect text for sensitive data with the basic configuration. `false` writes an explicit `DISABLED`. A DLP inspect or deidentify template is an operator input, not a spec input. |

#### `guardrail.modelArmor.rai`

Responsible-AI categories the template filters, category -> the lowest confidence it refuses. A category absent from the map is not filtered.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `sexual` | `modelArmorConfidence` | no | — |
| `hate` | `modelArmorConfidence` | no | — |
| `harassment` | `modelArmorConfidence` | no | — |
| `dangerous` | `modelArmorConfidence` | no | — |

### `guardrail.onFail`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `message` | `string` | yes | — |
| `fallbackPrompt` | `name` | no | — |
| `log` | `boolean` | yes | — |

## `memory`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `buffer`, `window`, `summary`, `semantic`, `episodic`, `vector` | yes | — |
| `scope` | `thread`, `user`, `global` | yes | `thread` is one conversation, `user` spans a user's threads, `global` is shared by every caller. |
| `tokenBudget` | `integer` | yes | — |
| `summarizeModel` | `name` | no | — |
| `store` | `name` | no | — |
| `backend` | `string` | no | A declared store id or `in-process`. The memory gate resolves it. |
| `ttl` | `string` | no | — |
| `redact` | array of `string` | no | — |

## `deployment`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `target` | `serverless`, `container`, `batch`, `edge`, `kubernetes` | yes | — |
| `streaming` | `boolean` | no | — |
| `concurrency` | `integer` | no | — |
| `autoscale` | object (fields below) | no | — |
| `secrets` | array of `string` | yes | — |
| `cloud` | `string` | no | The cloud this deployment lands in: `aws`, `gcp` or (spec 0.36) `azure`. Spec 0.25. Before 0.25 the cloud was only a CLI flag (`aid infra --cloud`, defaulting to `aws`), which put a property of the customer's deployment in whoever's shell happened to run the apply. When the spec declares it, the spec wins and an agreeing `--cloud` is ignored, while a disagreeing one is refused with `cli/infra-cloud-conflict` rather than silently dropped. When the spec omits it, `--cloud` decides, and `aws` when that is absent too -- byte-identical to the behaviour before this key existed. Deployments that pin *different* clouds are refused separately, by `ir/cloud-conflict`, because one module set targets one cloud. `azure` is served by one path only: `target: kubernetes` with `aid infra gen --iac helm`. A `tofu` or `cdk` build on Azure is `cli/infra-cloud-backend-unsupported`, not an empty module root. Any other name is accepted by this schema on purpose: a cloud AID does not provision is then refused by `ir/cloud-unsupported`, which names the supported set and the capability matrix, instead of reading as a mistyped enum entry. Uppercase is accepted for the same reason: `Azure` is refused by that gate rather than by a pattern message, and `AWS` is `ir/deploy-target-unknown` with the lower-case spelling as its fix. |
| `region` | `string` | no | The region the deployment is placed in, and the residency pin. Spec 0.25. A deployment scalar rather than a project one, because one project may place `prod` and `dev` in different regions. Validated against the region set of the deployment's cloud, so a region that belongs to the other cloud is `ir/region-target` at validate time rather than a module that fails at apply time. This pattern is only a shape check -- lower case, no spaces, an optional digit suffix -- because the three clouds spell regions differently (`us-east-1`, `europe-west1`, `uksouth`, `eastus2`); whether the name is a real region for the pinned cloud is decided by `ir/region-target`, which reads the curated set. |
| `audit` | `audit` | no | Where this deployment's audit record lands. Spec 0.25. The sink names a service the customer already owns; AID emits the log group or sink, never its contents. `enterprise` requires one on every deployment. |
| `identity` | `identity` | no | The identity provider this deployment trusts. Spec 0.26. A reference to an IdP the customer already runs -- an issuer URL and an audience -- never a secret and never a credential. AID records the reference and gates its presence. `verifiedBy: aid` (spec 0.35) makes `py-fastapi` generate an OIDC/JWKS verifier; any other `verifiedBy` value names the component that performs verification, and the generated `current_principal` dependency returns an anonymous principal until that component replaces it. `enterprise` requires this block and a `verifiedBy` on every deployment. |
| `network` | `network` | no | Where this deployment's compute sits on the network. Spec 0.26. `ingress` is the placement: `public` (the default, and what every document written before 0.37 actually got), `internal`, or `private-link`. `internal` is generated -- a `container` deployment gets an internal load balancer whose security group admits only the `allowFrom` ranges, and a `kubernetes` deployment gets a `NetworkPolicy` admitting only those ranges -- while `private-link` is declared and refused with `ir/network-ingress-unsupported`, because naming a private endpoint AID does not create would be a declaration pretending to be a placement. `enterprise` requires a private placement and refuses a missing or `public` one with `ir/profile-network`. The retired `private: true` flag is still parsed below 0.37 so an existing document keeps building, and is refused at 0.37 rather than reinterpreted: promoting it would take every existing `enterprise` deployment off the public internet on a version bump. `egress` restricts outbound traffic and is read by the `container` and `kubernetes` modules; a target that emits no workload egress refuses it with `ir/network-egress-unsupported`. |
| `approvals` | `approvals` | no | Change control for this deployment, which is a review policy and not runtime human-in-the-loop. Spec 0.26. Compiled into `infra/approvals.json` and into the generated plan workflow's `environment` binding, so the policy is a file the customer's GitHub organisation applies reviewers from; AID neither reads nor sets repository settings. `enterprise` requires it on every deployment. |
| `image` | `image` | no | Where the image is published. Spec 0.4, and only on a `target: container` or `target: kubernetes` deployment: every other target builds no image to publish. |
| `kubernetes` | `kubernetes` | no | How this deployment is placed on a cluster. Spec 0.36, and only on a `target: kubernetes` deployment -- `ir/kubernetes-block-misplaced` refuses it anywhere else, because a block that names a namespace on a Lambda function reads as a control that is not there. The block is the *placement*, not the workload: the workload is the image `target: container` already builds, so the same app runs on a cluster without a second generation path. Every field is optional; omitting the block emits the chart's defaults, which pin the release name to the project and the namespace to `default`. |
| `pipeline` | `name` | no | The pipeline this job runs, by id. Spec 0.5, and only on a `target: batch` deployment: a run-to-completion job exists to run exactly one pipeline once, and a target that answers requests runs whichever pipeline its route names. The pipeline must declare `trigger.manual`. |
| `runtime` | `runtime` | no | The managed agent runtime the process runs on. Spec 0.13, and only on a `target: container` deployment: the platform schedules, isolates and addresses the process, so the compute module is replaced rather than paired with it. The spec must declare exactly one HTTP route, because the platform's invocation route carries one request shape. The app is unchanged: the generated contract wrapper mounts the same ASGI app and route handlers, so the cost ceiling, trace span, eval hook and refusals stay on the invocation path. |
| `env` | array of object | no | — |

### `deployment.autoscale`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `min` | `integer` | yes | — |
| `max` | `integer` | yes | — |
| `metric` | `string` | yes | — |

## `runtime`

A managed agent runtime: a service that stops being a container the operator keeps warm and becomes an agent the platform schedules, isolates and addresses. `aws-agentcore` is Amazon Bedrock AgentCore Runtime, one microVM per session with up to 8 hours; `gcp-agent-platform` is the Gemini Enterprise Agent Platform (formerly Vertex AI Agent Engine, still `google_vertex_ai_reasoning_engine` in Terraform), a managed per-session runtime. Both accept the image `target: container` already builds, which is what makes this a deployment destination rather than a second generation path. `memory.shortTerm` maps to AgentCore Memory on `aws-agentcore` and to a Vertex AI Memory Bank on `gcp-agent-platform`, where it is configured on the reasoning engine through `context_spec.memory_bank_config`. `session.ttlMinutes` defaults to 480, the AgentCore microVM ceiling; the Google platform accepts up to 20160 (14 days).

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `platform` | `aws-agentcore`, `gcp-agent-platform` | yes | The platform that runs the process. The platform's credentials are the deploy's credentials, so a platform and `--cloud` that disagree are refused instead of deployed unreachable. |
| `memory` | object (fields below) | no | Managed short-term memory. On `aws-agentcore` it is AgentCore Memory; on `gcp-agent-platform` it is a Vertex AI Memory Bank on the reasoning engine. Short-term events are the session transcript; long-term memory is deliberately absent until the spec has a construct that names what is stored and who may read it. |
| `session` | object (fields below) | no | How long one session may live. Defaults to 480 minutes, the AgentCore microVM ceiling. |
| `gateway` | `name` | no | Name of a `gateways` entry this runtime reaches over MCP. Spec 0.24, `aws-agentcore` only: the gateway is an AgentCore resource and the Google platform has no counterpart. Presence does two things and nothing else: the emitted module exports the gateway URL into the runtime's environment and grants the runtime role `bedrock-agentcore:InvokeGateway` on exactly that gateway. The app keeps its own tool list -- a gateway adds tools it does not own, it does not replace one it does. |

### `runtime.memory`

Managed short-term memory. On `aws-agentcore` it is AgentCore Memory; on `gcp-agent-platform` it is a Vertex AI Memory Bank on the reasoning engine. Short-term events are the session transcript; long-term memory is deliberately absent until the spec has a construct that names what is stored and who may read it.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `shortTerm` | `boolean` | no | Store the session transcript in managed memory: AgentCore Memory on `aws-agentcore`, a Vertex AI Memory Bank on `gcp-agent-platform`. The backend forgets an event after 30 days. |

### `runtime.session`

How long one session may live. Defaults to 480 minutes, the AgentCore microVM ceiling.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `ttlMinutes` | `integer` | no | Session lifetime in minutes. AgentCore microVMs stop at 480; the Google platform accepts up to 20160 (14 days). |

## `audit`

The audit destination for a deployment: a service the customer already runs, named rather than configured here. Each sink belongs to one cloud, and a sink named for the other cloud is refused (`ir/audit-target`) instead of emitted as a resource the deploy cannot create.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `sink` | `cloudwatch`, `s3`, `gcs`, `bigquery`, `azure-monitor` | yes | The log destination. `cloudwatch` and `s3` are AWS; `gcs` and `bigquery` are Google Cloud; `azure-monitor` is Azure (spec 0.36). `azure-monitor` names the Log Analytics workspace the platform team already operates: the Helm chart creates no workspace and no diagnostic setting, so this is a declared sink that the audit gate checks as a document and not as a resource. |
| `retentionDays` | `integer` | no | How long the record is kept, in days. Omitted means the sink's own default, which is the honest answer: AID does not invent a retention policy for an operator's log store, and no lifecycle rule is emitted at all rather than one guessed. When the document does name one, every sink honours it, each in its own provider's terms: a CloudWatch log group via `retention_in_days`, an S3 archive via a lifecycle expiration, a GCS bucket via a lifecycle rule, and a partitioned BigQuery dataset via a partition expiration. Two deployments naming the same sink with different retention are different destinations, and `ir/audit-conflict` refuses them. |

## `identity`

The identity provider a deployment trusts. No field accepts a credential, and none holds a secret: `verifiedBy` names a component, or the literal `aid` asks `py-fastapi` to generate one (spec 0.35). With `verifiedBy: aid` the generated `current_principal` dependency verifies the bearer token against the issuer's JWKS and refuses anything it cannot verify, so `issuer`, `audience` and `jwksUri` stop being references and become the check's own configuration. Any other `verifiedBy` value names a component the customer runs, and AID generates no verification for it. Moving to another IdP is a reviewed spec change rather than an environment variable nobody reads.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `oidc`, `saml` | yes | `oidc` is a JWT issuer the app validates tokens from. `saml` is declared for an organisation whose SSO asserts identity before the gateway forwards it. The generated verifier implements `oidc` only -- it checks signed JWTs and accepts no symmetric algorithm -- so `ir/identity-kind` refuses `saml` with `verifiedBy: aid` rather than emitting a verifier that would never match an assertion. |
| `issuer` | `string` | yes | The issuer URL the token's `iss` claim must equal exactly. `verifiedBy: aid` makes this the value the generated verifier compares, rather than a reference the profile gate merely records. |
| `audience` | `string` | no | The `aud` claim the token must carry. Omitted means the project id. Required -- with no default -- when `verifiedBy: aid`, because an audience nothing pins is an audience any token for any other service in the same issuer satisfies; `ir/identity-audience` refuses the omission. |
| `jwksUri` | `string` | no | Where the generated verifier fetches the issuer's signing keys. Spec 0.35, and required when `verifiedBy: aid`. Named rather than discovered from `issuer` so the trust decision is one reviewable line in the spec instead of an HTTP request the process makes at startup, and so a private or non-standard key endpoint can be declared. Must be `https`. The keys are cached and re-fetched before they expire, and a token naming an unknown key id triggers at most one re-fetch per cooldown. |
| `subjectClaim` | `string` | no | Which claim names the caller. Spec 0.35. Omitted means `sub`, which is what OIDC providers issue. The generated verifier sets the runtime `Principal.subject` from it, and that subject is what binds a paused checkpoint to the person who paused it -- so a deployment that changes this claim changes who may resume whose run. |
| `rolesClaim` | `string` | no | Which claim holds the token's roles, so the verifier can map them onto the runtime `Principal` that `auth` policies read. Omitted means `roles`. Read by the generated verifier when `verifiedBy: aid`, and by whatever component is named otherwise. |
| `scopesClaim` | `string` | no | Which claim holds the token's scopes. Omitted means `scp`, which is what OIDC providers issue; a single space-delimited string is split, so the OAuth2 spelling `scope` works when named. Read by the generated verifier when `verifiedBy: aid`. |
| `verifiedBy` | `string` | no | Who verifies tokens for this deployment. Either the literal `aid` (spec 0.35), which asks AID to generate the verifier, or the name of a component the customer runs: a module path such as `app.business.principal:current_principal`, a gateway, or a service (spec 0.33). `enterprise` refuses a deployment that declares `identity` without it (`ir/identity-verified-by`), because an issuer alone does not say who checks a token. The difference between the two forms is the difference between a control the build enforces and one the build records; `docs/features.md` keeps them apart. |

## `network`

How a deployment is reachable. Spec 0.37 replaced the `private` flag with `ingress`, because one boolean covered three unrelated decisions -- whether the load balancer has a public address, which sources may reach it, and whether it is exposed through a provider private endpoint. Each target already behaved differently under `private`, so the flag never selected a placement: it recorded an intention. `ingress` selects one, and the `network` gate refuses a value the chosen target cannot build.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `ingress` | `public`, `internal`, `private-link` | no | Who can reach the service. `public` gives a `container` deployment a public load balancer and is what every deployment had before this key existed, so it is the default. `internal` gives the load balancer no public address and admits only `allowFrom`; it requires `allowFrom` on `container` and is refused on `serverless` and `edge`, which have no private placement to select. On `kubernetes` it is a no-op, because the chart's Service is already `ClusterIP`. `private-link` is refused: no module emits a private endpoint yet, and AID does not accept a value it cannot generate. |
| `allowFrom` | array of `string` | no | Source CIDRs admitted to an `internal` load balancer. Required when `ingress: internal` targets `container`, because an internal listener that admits nobody is an outage that plans cleanly. Refused on `public` (which already admits everyone) and on targets that emit no rule to attach it to. `0.0.0.0/0` and `::/0` are refused: an internal load balancer open to the internet is a public one with a misleading name. |
| `private` | `boolean` | no | Deprecated at spec 0.37 and refused in a 0.37 document; use `ingress` and `allowFrom`. Kept in the schema so a document written for an earlier version still parses, and kept in the IR so that document keeps the meaning its version gave it. It was never promoted to `internal` on the version bump: it selected no placement, so promoting it would take a live deployment off the network to satisfy a spelling change. |
| `egress` | `declared-only`, `open` | no | What the workload may reach outbound. Spec 0.33 as a declaration, generated from 0.38. `declared-only` is generated on the two targets that own a workload's traffic: a `container` deployment's task security group stops admitting 0.0.0.0/0 on every protocol and instead admits DNS, HTTPS and the private ranges the workload lives in, and a `kubernetes` deployment gets a `NetworkPolicy` whose egress rule is 443 to the internet minus the instance metadata range (`169.254.0.0/16`), the cluster DNS resolver, and the cluster itself. `open` (the default) keeps the unrestricted rule, so a document that never asked for a restriction is not taken off the network by a generator upgrade. Targets that emit no workload egress -- `serverless`, `edge`, `batch` -- refuse `declared-only` with `ir/network-egress-unsupported` rather than emitting a stub. One honest limit: a `NetworkPolicy` is enforced by the cluster's CNI, so on a cluster whose CNI ignores the policy API (flannel alone) the object applies and blocks nothing. The generated chart says so in the file and the README. |

## `kubernetes`

Where a `target: kubernetes` deployment lands on a cluster. Spec 0.36. The generated artifact is a Helm chart (`aid infra gen --iac helm`), so this block decides the chart's values rather than any one cluster's manifests: a customer with their own AKS, EKS or GKE cluster installs the chart and the platform decides how it is scheduled. Deliberately small. AID does not own your cluster's storage classes, node pools, service mesh or admission policy, and emitting defaults for them would be inventing infrastructure the reviewer did not ask for. What it does own is the workload contract -- probes, resource requests, the secret reference, the identity and the ingress -- because those are what the spec already declares elsewhere.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `namespace` | `string` | no | The namespace the release is installed into. Omitted means `default`. A name, never a template: the chart's `values.yaml` may override it, and a namespace the chart invents at install time is one the installing identity has to be allowed to create. |
| `ingress` | object (fields below) | no | Expose the service through an Ingress. Omitted means the chart emits a `ClusterIP` Service only, which is the private-by-default placement the enterprise profile asks for. The chart renders `networking.k8s.io/v1`, never the removed `extensions/v1beta1` shape. |

### `kubernetes.ingress`

Expose the service through an Ingress. Omitted means the chart emits a `ClusterIP` Service only, which is the private-by-default placement the enterprise profile asks for. The chart renders `networking.k8s.io/v1`, never the removed `extensions/v1beta1` shape.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `host` | `string` | yes | The hostname the Ingress routes. Required: an Ingress with no host matches nothing, and a chart that defaulted it would route a name the spec never declared. |
| `className` | `string` | yes | The `ingressClassName` the cluster resolves. Required, and required *because* it is routable: an Ingress with no class is handled by whichever controller the cluster registered as the default, which is a property of the cluster rather than of this spec, so `ir/kubernetes-ingress-class` refuses the omission instead of emitting a route whose owner nobody declared. |
| `tlsSecret` | `string` | no | The name of a `kubernetes.io/tls` Secret already in the cluster, which terminates TLS at the ingress controller. A *name*, never a certificate: the chart never writes secret material, so the certificate lifecycle stays with the customer's cert-manager or their operations team. Omitted means plain HTTP at the ingress, which `ir/kubernetes-ingress-tls` permits only outside the `enterprise` profile. |

## `approvals`

Change control for a deployment: the reviewers a credentialed infrastructure plan needs before it applies. Named as teams or logins the customer's repository already knows, because AID generates the policy file and the workflow binding while the repository's environment protection rules are what enforce the reviewers.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `require` | array of `string` | yes | The teams or logins that must approve. At least one, because a policy that names nobody approves everything. |
| `minApprovers` | `integer` | yes | How many of `require` must approve. Never more than the number named, which the profile gate refuses rather than emitting a policy that can never be satisfied. |
| `environments` | array of `string` | no | Which environments this policy covers. Omitted means the deployment it is declared on. |

## `agentState`

A durable run store: where the nonce that refuses a replayed resume is claimed, and a declared place for a paused or long-running run to live. The generated app writes every pause to that store and reports the `run_id` it wrote it under, so a run that stops for an approval is continued by naming that id -- on another replica, or after a restart -- rather than by handing the checkpoint back. The checkpoint still returns to the caller, so a client written against the older shape keeps working. `urlEnv` is the *name* of an environment variable holding the connection string, following the `models.*.apiKeyEnv` precedent: the value stays in the platform and never enters the spec. Deliberately not `stores`, which is a vector store whose `dimensions` the normalize gate compares against the embedding model's width; run state is neither embedded nor a width, so putting it there would force a meaningless `dimensions`. An agent that can pause hands the caller a checkpoint, and that checkpoint is a bearer capability over the call it holds: whoever has it can approve it. So a checkpoint is signed, and it expires. `signingKeyEnv` names the variable the key comes from -- a name, never a value, for the same reason as `urlEnv` -- and the generated resume route refuses a checkpoint whose signature does not verify, whose deadline has passed, or whose nonce the store already holds. From spec v0.32 an `enterprise` document whose agent can pause and declares no `signingKeyEnv` is refused with `ir/resume-unsigned`; below that version, and under `profile: standard`, it is a warning naming what a resume accepts. A store is a second, separate guarantee: without one, a spent checkpoint is refused only by the process that issued it, so a replay reaches a second replica or a restarted process and is accepted. `ir/resume-replay-weak` says exactly that, as a warning under `standard` and an error under `enterprise`. The nonce record lives where this block points -- `postgres` for a store more than one replica shares, `sqlite` for one filesystem -- and the key named by `signingKeyEnv` is read at request time, so a deployment missing it refuses the run rather than pausing into a checkpoint it cannot sign. Signing is not authentication: the route trusts the checkpoint, not a caller identity, so whatever fronts the app still decides who may present one.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `postgres`, `sqlite` | yes | `postgres` is a database the customer runs and names through `urlEnv`; `sqlite` is a file, which survives a restart only on a mounted volume and is therefore refused for `target: container` without one. |
| `urlEnv` | `string` | yes | The environment variable holding the connection string or file path. A name, never a value. |
| `ttlHours` | `integer` | no | How long the app keeps a saved run before the store may delete it. The generated store prunes a row past this age on its next write, so a table does not grow without bound; no separate deletion job is emitted, because that would be AID acting on an operator's retention policy between deploys. Omitted means no expiry, which is accepted and documented rather than defaulted. Retention is not the same as the window a pause may be resumed in: a run kept for a week may still only be resumable for an hour, and `checkpointTtlMinutes` governs that. A retention *shorter* than that window cannot work -- the row would be pruned while its checkpoint was still live, so an approval inside the window would fail on a missing run -- and `ir/state-retention` refuses it. |
| `signingKeyEnv` | `string` | no | The environment variable holding the HMAC key the app signs its run checkpoints with. A name, never the key. A checkpoint carries the pending tool call and the human's answer, so holding one is authority to continue a paused run -- including a paused write. Signed, a checkpoint this app did not issue, one whose answer or pending arguments were edited, and one whose deadline was moved forward are all refused by the generated resume route. Omitted, the route keeps the pre-0.32 behaviour and accepts any well-formed checkpoint; `profile: enterprise` refuses that with `ir/resume-unsigned` rather than shipping a bearer capability. Signed is not single-use: the nonce that refuses a checkpoint already spent is remembered only where this block's store points, so with no `state` a spent checkpoint is refused by the process that issued it and accepted by a second replica or after a restart, which `ir/resume-replay-weak` says out loud -- a warning under `standard`, an error under `enterprise`. Signing also does not authenticate the caller: the route trusts the checkpoint, not an identity, so the app in front still decides who may present it. The key never enters the spec for the same reason a connection string does not: it is a credential, and it has to be rotatable without editing the document. |
| `checkpointTtlMinutes` | `integer` | no | How long a paused run may be resumed for, in minutes. Defaults to 15. The deadline is inside the signature, so it cannot be extended by the holder of a checkpoint; a fresh run is the only way to get a longer one. Set this to the longest a human approval may realistically take, because too short a window refuses a real approval and too long a one keeps a live capability in circulation. |

## `observability`

How much the generated app records about a run, and where it goes. Omitted entirely, tracing is on with nothing exported, which is the behaviour every document before 0.27 already had; the security gate derives the set of fields a trace must never carry and refuses a `redact` that drops one; `redact` below records where a target honours it, and the case where one is refused rather than emitted unkept. The same set governs `aid trace export`, which refuses to write a dataset from captured prompts and completions under `profile: enterprise`, because an enterprise deployment may not move recorded content out of itself while nothing removes what must not travel. `export: otlp` declares intent rather than a transport: the generated app reports the destination and reads the address from the environment. The exporter is opt-in twice over -- `aid_runtime.telemetry.configure_export` installs one only when called, never on import, because a runtime library that installed one would decide telemetry for every application embedding it; and the generated app exposes the call rather than making it, because the ASGI entrypoint belongs to the developer. `aid gen` for py-fastapi emits `start_observability()`, `tracing_export_status()`, `metrics_export_status()`, `install_tracing()` and `shutdown_observability()` into `app/generated/observability.py` for that entrypoint to call: one startup call turns on the selected signals, the middleware makes each request one server span, and shutdown flushes buffered telemetry; `configure_metrics()` is the metric-side installer beside `configure_export()`. `aid gen` for ts-vercel emits `start_observability()`, `tracing_export_status()`, `metrics_export_status()`, `startRouteObservability()`, `flushTelemetry()` and `shutdown_observability()` into `app/generated/observability.ts`; each generated route starts the exporters once, opens a SERVER span that honours incoming W3C `traceparent`/`tracestate`, and flushes buffered telemetry before the response resolves or when a streamed response closes, and `configureMetrics()` is the metric-side installer beside `configureExport()`. The TypeScript exporter is a dependency-free OTLP/HTTP JSON client over `fetch`. A target that installs no exporter refuses `export: otlp` instead of accepting a destination it never writes to.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `trace` | `boolean` | no | Whether spans are recorded at all. Defaults to true. Turning it off under `profile: enterprise` is refused, and turning it off while declaring `export: otlp` is refused as a contradiction rather than resolved in either direction. |
| `redact` | array of `string` | no | The fields a trace must never carry. Omitted, this defaults to every field the security gate derives as sensitive, and the security gate still refuses a declared set that drops one. Naming a field the IR does not mark sensitive is accepted: a spec may be stricter than the derived set, never looser. A pipeline honours it: the generated app replaces the value of each named field in the text it records with `[redacted:&lt;name&gt;]`, while the model still receives the original text, because redaction decides what is recorded and never what is asked. The binding is made where the prompt is rendered, so the guarantee covers a value that was rendered into a prompt and nothing else -- a value an application records by another route is outside it. An agent run has no render to bind to, so it binds where values do arrive named: from the arguments of the tool calls its model composes. The runner withholds the value of each named argument before the copy is recorded, recursing into nested objects and lists, and keeps the model's own view intact -- the same split a pipeline makes, reached a different way. A value is bound only when it is a non-blank string: a number has no text to match in prose, and binding a blank value would put a marker between every character. A name may carry more than one value, so two customers' addresses in one long run are both withheld. A resumed run re-derives the bindings from the transcript its checkpoint carries, so a pause does not hand back an unprotected run. The limit is the ingress a name cannot reach: `AgentRuntime.run` takes a plain string, so a value that enters only through prose has no field name to match and is recorded as written. A document that runs an agent and declares no tool at all has nothing to bind to, and is refused with `unsupported-redact` rather than emitted with a guarantee nothing keeps; declaring the tool whose arguments carry those fields is the fix, and serving the same work through a pipeline is the alternative. The refusal covers the inherited set as well, since an omitted `redact` defaults to the names the security gate derives. `aid trace export` reads this set before it writes a dataset, and under `profile: enterprise` it refuses to export captured content while the set is empty -- a document that withholds nothing has said nothing about what may leave. It applies the same test to an agent document, where `feedback.pii.redact` is not a substitute: a set declared for stored signals says nothing about what a trace kept. |
| `content` | `none`, `redacted` | no | Whether captured model-call text is recorded on spans and in archive segments. `none` records metadata only; `redacted` records prompts and completions after the same field-value redaction `redact` names, bounded by `contentMaxChars` and marked with `aid.content.truncated` when shortened. Omitted, pre-0.41 behavior is preserved: local and OTLP capture still follow `AID_TRACE_CONTENT`, while an archive with no declared content records metadata only so the environment cannot widen it. Declarable from spec v0.41. There is no raw content mode. |
| `contentMaxChars` | `integer` | no | The longest prompt or completion fragment one span records when `content: redacted` is in effect. Defaults to 4000 for compatibility and is capped at 64000 so one span cannot inflate a segment. Meaningful only with `content: redacted`; declarable from spec v0.41. |
| `archive` | object (fields below) | no | The evaluation archive lane: compressed, checksummed JSONL trace segments written with a sidecar manifest for retrieval by `aid trace pull` and `aid trace export`. Independent of the operational OTLP export: it can be sampled, carry redacted content, and live in a file share or object bucket with its own retention. Declarable from spec v0.41. A target that emits no archive wiring refuses the declaration by name instead of accepting a destination nothing is written to. |
| `export` | `otlp`, `none` | no | `none` records spans in-process only, which is what every document before 0.27 did. `otlp` declares that they should leave for an OTLP collector, and requires `endpointEnv`, because an export with no destination is a promise to nobody. Before spec 0.41 one switch governed both signals; from 0.41 `signals` can select traces and/or metrics, and `metricsEndpointEnv`/`metricsHeadersEnv` can separate the metrics destination, so a trace-only backend can receive traces without metrics posts. Refused under `profile: enterprise` with `none`: an enterprise deployment that keeps no trace cannot answer the audit question the profile promises. Both registered targets emit the exporter wiring, so each accepts `otlp`; a target that emits none refuses it rather than accept a destination nothing is sent to. |
| `endpointEnv` | `string` | no | The environment variable holding the collector's address. A name, never a URL: following `models.*.apiKeyEnv`, the address stays in the platform so a spec can move between environments without edit. The value is the collector's address, not one signal's path: the runtime appends `/v1/traces` or `/v1/metrics` as it sends, and strips a trailing signal path when the variable already carries one, so a single variable serves traces and metrics without the two disagreeing. When `signals` excludes traces, the variable is still the fallback address for metrics unless `metricsEndpointEnv` names another. Only meaningful with `export: otlp`, which the schema requires rather than defaulting. |
| `headersEnv` | `string` | no | The environment variable holding OTLP/HTTP request headers, in the exporter's standard `key=value,key=value` form. A name, never the headers themselves, because the value is routinely a credential such as LangSmith's `x-api-key` or an Authorization header. Declarable from spec v0.41 alongside `export: otlp`; the runtime reads the variable at startup and never logs its value. `metricsHeadersEnv` overrides it for the metrics signal. |
| `signals` | array of `traces`, `metrics` | no | Which OTLP signals the OTLP exporter installs. Omitting the field preserves the pre-0.41 behavior: both `traces` and `metrics`. Trace-only backends such as LangSmith and Langfuse require `[traces]`, because posting to `/v1/metrics` there fails in the background. An alert requires `metrics` to remain selected. Declarable from spec v0.41. |
| `metricsEndpointEnv` | `string` | no | The environment variable holding a separate OTLP/HTTP metrics endpoint. A name, never a URL. Optional: when absent the metrics exporter uses `endpointEnv`, preserving one-address behavior. Use it to send traces to a trace-only vendor while metrics go to a collector. Declarable from spec v0.41. |
| `metricsHeadersEnv` | `string` | no | The environment variable holding OTLP/HTTP headers for the metrics signal, in `key=value,key=value` form. A name, never the headers. Optional: when absent the metrics exporter uses `headersEnv`. Declarable from spec v0.41. |
| `alerts` | array of object | no | The alarm policies `aid infra gen` turns into provider resources. Declarable from spec v0.30. An alert is the one observability declaration with an operational cost when it is wrong: an alarm over a series nothing produces reports no data forever, which reads as healthy. So the gate refuses an alert whose `metric` no derived series backs, whose `aggregate` cannot interpret its `metric`, and -- above all -- an alert in a document whose spans never leave the process, because a collector cannot derive from what it is never sent. The `metric` values are exactly the alarm hooks the deploy plan already derives from declared budgets, so a threshold here and a ceiling there name the same measurement. A series exists only where the generated runtime writes it: both py-fastapi and ts-vercel record `agent.cost`, `agent.tokens`, `eval.cost` and `eval.latency.p95`, and an alert over anything else is refused by `ir/alerts-unproduced` naming the target that would have written nothing. So is an alert in a document that never exports, however well the series is recorded. Declaring the export is still not the last step: on py-fastapi the series appear when the developer-owned entrypoint calls `start_observability()` or `metrics_export_status()`, so no gate can require that call and `aid doctor` reports it as `cli/metrics-uninstalled` when an alert is declared and no call is found; on ts-vercel the generated routes start the exporters once and flush the buffered signals after each request. `aid doctor` also warns about a missing trace starter, shutdown flush, runtime extra or unset environment-variable name. |
| `feedback` | object (fields below) | no | The signals the generated app accepts back from the people who use it, and the handling they require. Declarable from spec v0.28. A feedback signal is the input to the improvement loop, which is why it is declared here: `aid eval --compare` can turn two accepted baselines into a promotion decision, but nothing else in the build knows that a review comment is data about a person. `correction` stores free text by definition, so the feedback gate refuses one whose redaction set does not cover every field the spec already marks sensitive, or a persistent store that keeps it with no retention limit. |

### `observability.archive`

The evaluation archive lane: compressed, checksummed JSONL trace segments written with a sidecar manifest for retrieval by `aid trace pull` and `aid trace export`. Independent of the operational OTLP export: it can be sampled, carry redacted content, and live in a file share or object bucket with its own retention. Declarable from spec v0.41. A target that emits no archive wiring refuses the declaration by name instead of accepting a destination nothing is written to.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `filesystem`, `s3`, `gcs`, `azure-blob` | yes | Where segments are written. `filesystem` uses a mounted directory and commits temp-to-rename with the manifest last. `s3`, `gcs` and `azure-blob` require their optional runtime adapter and a matching `uriEnv` scheme. |
| `uriEnv` | `string` | yes | The environment variable holding the archive root. A name, never a URI: the value is set per environment, and its scheme must agree with `kind` (`file:///...` or an absolute path for filesystem, `s3://...`, `gs://...`, `azure://...`). The runtime reports an invalid or mismatched scheme as a startup status and never prints the value. |
| `sampleRate` | `number` | no | Fraction of traces archived, selected deterministically by trace id so every span of a sampled trace is present and every span of a rejected trace is absent. Between 0 (exclusive) and 1 (inclusive); defaults to 1. OTLP sampling is unchanged, so operational telemetry remains complete while the archive is sampled. |
| `managed` | `boolean` | no | Whether AID creates and grants the archive bucket through generated infrastructure. Supported only for cloud object kinds on a matching cloud target; refused for filesystem, Azure and Kubernetes backends in this version, and by targets whose infrastructure emits no bucket. Timestamping and retention for a bring-your-own destination remain the operator's. |
| `retentionDays` | `integer` | no | How long archived segments are kept when AID manages the bucket. Valid only with `managed: true`: an unmanaged destination's lifecycle belongs to the operator's bucket policy, and declaring a retention window AID does not enforce is refused rather than promised. |

### `observability.feedback`

The signals the generated app accepts back from the people who use it, and the handling they require. Declarable from spec v0.28. A feedback signal is the input to the improvement loop, which is why it is declared here: `aid eval --compare` can turn two accepted baselines into a promotion decision, but nothing else in the build knows that a review comment is data about a person. `correction` stores free text by definition, so the feedback gate refuses one whose redaction set does not cover every field the spec already marks sensitive, or a persistent store that keeps it with no retention limit.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `signals` | map of `feedbackSignal` | yes | The signals this app accepts, by name, so a reviewer reads the data surface rather than discovering it in code. No endpoint is generated for a signal yet: the entry is what the feedback gate checks, and the route that collects it is the application's to write. |
| `pii` | object (fields below) | no | What must be stripped from a signal before it is stored. Omitted, this defaults to every field the security gate derives as sensitive, exactly as `redact` defaults for a trace; the feedback gate still refuses a declared set that drops one. No generated app stores or routes a signal yet, so the set is a statement the gate checks rather than a transform the runtime performs. |
| `retentionDays` | `integer` | no | How long a stored signal is kept. `0` means it is held no longer than the request that wrote it, which is the only value that lets a text-storing signal skip the redaction requirement. |
| `persistent` | `boolean` | no | Whether a signal outlives the process. Defaults to false. Declaring true without `retentionDays` is refused by the feedback gate, because keeping a record forever is not a policy a spec can leave unstated. |

#### `observability.feedback.pii`

What must be stripped from a signal before it is stored. Omitted, this defaults to every field the security gate derives as sensitive, exactly as `redact` defaults for a trace; the feedback gate still refuses a declared set that drops one. No generated app stores or routes a signal yet, so the set is a statement the gate checks rather than a transform the runtime performs.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `redact` | array of `string` | no | — |

## `feedbackSignal`

One signal the app accepts back from its users. The `kind` decides the shape, so a signal cannot claim to be a bare rating and then store prose: `thumbs` carries a score and no text, `correction` carries the corrected text the user supplied, and `escalation` carries the outcome of a handoff. Declarable from spec v0.28.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `thumbs`, `correction`, `escalation` | yes | What the signal records. `correction` is the only kind that stores free text, which is why it is the only kind the PII rule applies to. |
| `description` | `string` | no | What this signal means and who reads it. Free text for a reviewer; it is not emitted into the app. |

## `image`

Where the image for a `target: container` deployment is published. `ghcr.io` needs no credential: a generated release workflow pushes there with the `GITHUB_TOKEN` it already has. Every other registry declares the fields its login reads -- `docker.io` (spec 0.16) the *names* of two repository secrets, `aws.ecr` (spec 0.17) the account, region and role the workflow federates with, and `gcp.artifact-registry` (spec 0.18) the project, region and Workload Identity pair. No credential value is ever written into the spec.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `registry` | `ghcr.io`, `docker.io`, `aws.ecr`, `gcp.artifact-registry` | yes | The registry to publish to. Each has its own credential path: `ghcr.io` uses the workflow token; `docker.io` uses the two secrets below; `aws.ecr` and `gcp.artifact-registry` exchange the run's OIDC identity for a short-lived cloud credential. |
| `name` | `string` | yes | Repository path under the registry, without the host, e.g. `acme/support-copilot`. Lowercase, because a registry rejects the alternative. On `gcp.artifact-registry` the project is prefixed to it when the image reference is emitted. |
| `usernameSecret` | `string` | no | Repository secret holding the account name. Required on `docker.io`, refused elsewhere: a registry that logs in with the workflow token or a federated cloud identity has no stored account. |
| `tokenSecret` | `string` | no | Repository secret holding the access token. Required on `docker.io`, refused elsewhere, for the same reason. |
| `accountId` | `string` | no | The AWS account that owns the repository. Required on `aws.ecr`, refused elsewhere. The registry host is derived from it and `region`, so it is never written twice. |
| `region` | `string` | no | The region the registry lives in. Required on `aws.ecr` and `gcp.artifact-registry`, refused elsewhere: `us-east-1` for ECR, `us-central1` for Artifact Registry. |
| `roleArn` | `string` | no | The IAM role the release workflow assumes through GitHub's OIDC provider. Required on `aws.ecr`, refused elsewhere. A role ARN is an identifier, not a credential: nothing is assumed until the workflow exchanges its OIDC token for it. |
| `project` | `string` | no | The Google Cloud project that owns the repository. Required on `gcp.artifact-registry`, refused elsewhere; the emitted repository path is `&lt;project&gt;/&lt;name&gt;`. |
| `workloadIdentityProvider` | `string` | no | The Workload Identity Provider the release workflow federates with. Required on `gcp.artifact-registry`, refused elsewhere. |
| `serviceAccount` | `string` | no | The service account the federated identity impersonates. Required on `gcp.artifact-registry`, refused elsewhere. |

## `overridableRule`

How far an overlay may move one path. `true` accepts any value. `from` accepts only one of the listed values. `max` accepts a number no greater than the bound. `allowWeaken` is a separate, explicit permission: without it, an override that relaxes a control at this path is refused, whichever form the value takes. Removing a `gate.ci` eval is refused under every form, including `allowWeaken`.

An `overridableRule` is exactly one of the 4 forms below.

### `true`

Any value of the right type is accepted at this path.

### `from`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `from` | array of any | yes | The values this path may be set to. A closed set: a value outside it is refused even when `allowWeaken` is set. |
| `allowWeaken` | `allowWeaken` | no | — |

### `max`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `max` | `number` | yes | The largest number this path may be set to. A ceiling: a larger value is refused even when `allowWeaken` is set. |
| `allowWeaken` | `allowWeaken` | no | — |

### `allowWeaken`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `allowWeaken` | `allowWeaken` | yes | — |

---

This page is generated from the source by `site/scripts/gen-reference.mjs`. Do not edit it by hand: run `pnpm --filter @aid-framework/docs gen` and commit the result.

Next: [write a spec](../guide/writing-a-spec.md) or read the [CLI reference](./cli.md).
