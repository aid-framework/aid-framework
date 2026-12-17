---
description: "What aid gen writes into app/, which files belong to you, and why a second run reports kept files rather than unchanged ones."
---

# The generated tree

`aid gen` writes into `app/`. This page is what lands there, which files are yours, and what
happens on the second run.

## Two numbers, one rule

| Tree | Files in the tree | In the manifest |
| --- | --- | --- |
| The tutorial from [getting started](getting-started.md) | 28 | 20 |
| `examples/support-copilot` | 70 | 42 |

The difference is not the generator being inconsistent. It is the rule: **the generator only
manages what it can reproduce from the spec.** A file you write - `app/main.py`, an eval
dataset, a baseline, a document a retriever reads - appears on disk and never in the manifest.
`app/app.spec.yaml` and `app/aid.manifest.json` are always unmanaged, for the obvious reason.

The tutorial tree, in full:

```text
app/
  __init__.py                           scaffold
  aid.manifest.json                     unmanaged
  app.spec.yaml                         unmanaged
  business/
    __init__.py                         business
    prompts/__init__.py                 business
    tools/__init__.py                   business
  generated/
    __init__.py                         generated
    contracts/__init__.py               generated
    deps.py                             generated
    evals/__init__.py                   generated
    gateway/__init__.py                 generated
    gateway/models.py                   generated
    guardrails.py                       generated
    observability.py                    generated
    pipelines/__init__.py               generated
    pipelines/hello.py                  generated
    prompts/__init__.py                 generated
    prompts/greet.py                    generated
    requests.py                         generated
    routes/__init__.py                  generated
    routes/hello.py                     generated
    schemas.py                          generated
    tools/__init__.py                   generated
.github/
  workflows/
    ci.yml                              scaffold
    evals.yml                           scaffold, when a `gate.ci` eval is declared
    infra-plan.yml                      scaffold
    release.yml                         scaffold, when a deployment declares `image`
    trace-collection.yml                scaffold, when a redacted archive is declared
<project root>
  pyproject.toml                        scaffold
  requirements.txt                      scaffold
  tests/
    test_generated_tree.py              scaffold
```

`evals.yml` is scaffolded when the spec declares an eval with `gate.ci: true`;
`examples/support-copilot` has two, the tutorial has none. `infra-plan.yml` is scaffolded
for every project, because it detects its own inputs instead of assuming an `infra/`
directory exists. `release.yml` is scaffolded when a deployment declares `deployments[].image`
(spec `0.4`), because a project that never named a registry repository has nothing to publish.
`trace-collection.yml` is scaffolded when the spec declares an archive with
`observability.content: redacted`: it pulls a bounded archive window, exports a deterministic
review sample, and uploads it as an unreviewed artifact under the `trace-collection` environment,
never committing or promoting it.

## The three owned tiers

- **`app/generated/**`** is the generator's. It is rewritten whenever the spec or the generator
  changes, so an edit here survives until the next run and then becomes drift.
- **`app/business/**`** is yours. It is created once, never overwritten, never deleted - not
  even by `--force`. Tool bodies, prompt overrides and domain rules live here.
- **`.github/workflows/**`** is scaffolded once and then yours. With the dependency manifests and
  the test entry point in the next bullet it forms the *scaffold* tier, and it exists because a
  generated project is not deployable without a pipeline: the
  workflow runs the determinism gate (`aid gen --check`), lint, build and tests on every pull
  request, and checks the committed `infra/` tree against the spec when the project has one.
  The eval workflow runs on demand and nightly, because it measures a real model and a pull request
  from a fork cannot hold the credential it needs. That same workflow records the spans each eval
  run produces (`.aid-traces`) and reads them back with `aid cost`, so a run reports what it spent;
  setting the repository variable `AID_COST_BUDGET` turns that report into a ceiling the run fails
  against. The trace collection workflow runs weekly and on demand when a redacted archive is
  declared: it pulls a bounded production window, exports a deterministic `--sample` as an
  unreviewed dataset, and uploads that file as a review artifact, with operator OIDC/environment
  variables and no stored credential. It never commits, pushes, promotes or merges; a person
  curating the artifact is the only path to a versioned `gate.ci` dataset. The infra plan is manual for the same reason the eval run is: it assumes a cloud role
  through OIDC (`AID_INFRA_ROLE_ARN`, `AID_INFRA_REGION`), and a plan against a real account is
  something a human dispatches. It initialises the environment root before calling
  `aid infra plan`, which drives `tofu` or `cdk` but does not run `init` itself. The release
  workflow is the one pipeline a tag pushes: it re-checks the tagged tree against the spec,
  then builds the image the deployment named and pushes it to that registry, tagged with both
  the release name and the commit. Its credential follows the registry: `ghcr.io` logs in with
  the token the run already holds and asks for `packages: write` and nothing wider, `docker.io`
  (spec `0.16`) reads the two repository secrets the image names, and the cloud registries
  exchange the run's OIDC identity for a short-lived credential - `aws.ecr` (spec `0.17`)
  assumes the declared role and derives the host from the account and region, while
  `gcp.artifact-registry` (spec `0.18`) federates through Workload Identity and prefixes the
  repository with the project. A cloud login asks for `id-token: write` and stores no key.
  Publishing an image is not deploying it - no infrastructure is applied and no service
  restarts.
- **The dependency manifest and the test entry point** - `pyproject.toml` and `requirements.txt`
  for `py-fastapi`, `package.json` and `tsconfig.json` for `ts-vercel`, plus `app/__init__.py`
  and `tests/test_generated_tree.py` - are scaffolded once too, so a fresh project installs
  before you have decided anything. `pyproject.toml` is the whole selection: `uv sync` installs
  the runtime and the dev tools from it, `pip install -e ".[dev]"` reaches the same set through
  PEP 621 optional dependencies, and `requirements.txt` exists for the `pip install -r` workflow
  that does not read project metadata at all. Ranges, not exact pins, except where two packages
  have to move together - the runtime's peer range and the `deepagents` line the runtime is
  tested against. Change what your app needs in these files and the generator will not touch
  them again; they are not in the manifest, so `gen --check` never calls an edit drift.

Every file carries the tier in its first line, so a reader can tell without consulting the
manifest:

```text
# Code generated by AID Framework "@aid-framework/generator-py-fastapi". DO NOT EDIT.
# Owned by the generator: regenerate with `aid gen`. See aid.manifest.json.
```

```text
# Created once by AID Framework "@aid-framework/generator-py-fastapi". Edit freely.
# The generator never overwrites this file: it is yours. See aid.manifest.json.
```

The banner names the generator and deliberately carries no release version. A version there
would change every generated and seeded file on every framework release, so a one-line
dependency bump would arrive as a diff across the whole generated surface, and reviewing it
would mean re-reading files nothing had touched. Provenance belongs in one place:
`aid.manifest.json` records the release that wrote each file, and `aid doctor` is what compares
it.

```text
# Generated once by `aid gen` for the `py-fastapi` target, then yours.
# A scaffold file is never overwritten and never recorded in aid.manifest.json,
# so edit it freely: a new runner, a cache, an extra toolchain.
```

## What each generated module is for

| Module | Comes from |
| --- | --- |
| `schemas.py` | `types` with `kind: struct` - the response and structured-output models. |
| `requests.py` | One request model per HTTP trigger, derived from the pipeline's declared inputs. |
| `contracts/` | A module per tool, holding its `input` and `output` types. |
| `prompts/<name>.py` | A rendered template per `prompts` entry, plus its variable contract. |
| `pipelines/<name>.py` | The steps as awaitables, in declared order, with guardrail enforcement inlined. |
| `routes/<name>.py` | The HTTP endpoint for one pipeline. |
| `agents.py` | `agent_router`, carrying `POST /agents/{agent_id}/run` and `POST /agents/resume`. |
| `guardrails.py` | The policy table and `guardrail_block`, which turns a block into an HTTP 400. |
| `gateway/models.py` | Model aliases, params, cost profiles and the fallback chain as data. |
| `deps.py` | The `Deps` dataclass, `build_deps()` and the `get_deps()` singleton. |
| `observability.py` | Trace hooks the runtime calls around each step, plus the export helpers (`start_observability`, `install_tracing`, `shutdown_observability`). |
| `sse.py` | Event-stream framing. Emitted for a streaming deployment only. |
| `Dockerfile` | The image a deployment with `target: container` runs. |
| `retrieval/` | `bindings.py` for query-time search, `ingest/<store>.py` for the write path. |
| `evals/<name>.py` | One module per eval, runnable through `aid eval`. |

`retrieval/` is conditional: the tutorial spec declares no retriever and gets neither
`bindings.py` nor `ingest/`, while `support-copilot` gets both. `contracts/__init__.py` is
always emitted because it holds `ToolContext` - the dataclass the generated adapter hands a
tool - even when no tool is declared. `evals/__init__.py` is only a package marker; the eval
modules beside it appear once `evals` is declared.

`Dockerfile` is conditional too, and on a different axis: it exists only when a deployment
declares `target: container`. Where the app runs is the only thing that can justify an image,
and a project that deploys nowhere as a container is not missing a file. Because the build
needs `pyproject.toml`, which sits above `app/`, the context is the application root and the
file is named explicitly:

```console
docker build -f app/generated/Dockerfile -t support-copilot .
docker run --rm -p 8080:8080 -e OPENAI_API_KEY=... support-copilot
```

The image runs `app.main:app` - the same entry point the developer runs locally - as a
non-root user, with `exec` so the platform's `SIGTERM` reaches uvicorn. No secret is a build
argument or an environment layer: the process reads a declared secret when a model is called.

## The manifest

`app/aid.manifest.json` has exactly three top-level keys:

```json
{
  "manifestVersion": 1,
  "generatedBy": {
    "generator": "@aid-framework/generator-py-fastapi",
    "generatorVersion": "<version that ran gen>",
    "irVersion": "0.7.0"
  },
  "files": [
    {
      "path": "app/generated/routes/hello.py",
      "owner": "generated",
      "sha256": "f5d5510ec1753b488041f1a5d5884dbdb1f445aac3ef7916b88ebadf265b3f9d",
      "generator": "@aid-framework/generator-py-fastapi",
      "generatorVersion": "<version that ran gen>"
    }
  ]
}
```

Two things to read carefully.

**`generatorVersion` is the release that ran `aid gen`** - the package version that wrote the
file, the same in `generatedBy` and in every `files` entry. It is the only release version in
the tree, and it is provenance rather than content: an older `generatorVersion` beside a newer
installed CLI is the signal `aid doctor` uses to tell you the tree was built by a different
release, so re-record it by running `aid gen` rather than editing it. It is not a plugin
contract version, and the file banners deliberately do not repeat it. `irVersion` is the
*format* version - what the generator consumed, which moves only when the IR's own shape
changes - and `manifestVersion` describes this document's shape.

**There is no spec hash.** Drift is computed per file from `sha256` against what is on disk, so
a spec change that does not alter a file leaves it `unchanged`. That is what makes regeneration
cheap and what makes a CI job that runs `aid gen` and asserts a clean tree meaningful.

## The second run

Regenerating an unmodified tree is a no-op, and the summary says so:

```console
$ aid gen
py-fastapi: 0 created, 0 updated, 17 unchanged, 3 kept, 2 scaffold kept
```

`kept` is the important word: it is a `business/` file that already existed, and the generator
declined to touch it. `scaffold kept` is the same promise for a workflow file: it was written
once, it is yours now, and the generator will neither rewrite it nor count an edit as drift.
`unchanged` means a generated file whose bytes already match the plan.

## When you edit a generated file

The manifest hash is the detector. If `app/generated/routes/hello.py` on disk does not match its
recorded hash, the generator treats it as a human edit and:

1. refuses to overwrite it,
2. writes the new bytes beside it as `app/generated/routes/hello.py.aid-rej`,
3. exits non-zero with guidance naming the path.

`--force` discards the edit and rewrites the file. It does **not** touch `business/`. To keep the
edit instead, run `aid eject <path>`: it moves the file to `business/` and stops the generator from
ever planning that path again.

Files that are no longer in the plan are reported as "no longer generated" and left on disk.
Deletion needs an explicit `prune`, because it is the one operation with no recovery.

## Infrastructure

`aid infra gen` writes the same kind of tree one level up. Everything under
`infra/generated/` is derived and managed; everything else under `infra/` is yours:

```text
infra/
  aid.infra.manifest.json               managed record
  generated/
    deploy.plan.json                    generated
    deploy.auto.tfvars.json             generated
    deploy.cdk-context.json             generated
    README.md                           generated
    modules/serverless/                 generated, when a deployment targets serverless
      versions.tf
      variables.tf
      main.tf
      outputs.tf
    modules/container/                  generated, when a deployment targets container
      versions.tf
      variables.tf
      main.tf
      outputs.tf
    modules/batch/                      generated, when a deployment targets batch on AWS
      versions.tf
      variables.tf
      main.tf
      outputs.tf
    modules/edge/                       generated, when a deployment targets edge on AWS
      versions.tf
      variables.tf
      main.tf
      outputs.tf
    modules/cloudrun/                   generated, when a deployment targets container or serverless on GCP
      versions.tf
      variables.tf
      main.tf
      outputs.tf
    modules/cloudrunjob/                generated, when a deployment targets batch on GCP
      versions.tf
      variables.tf
      main.tf
      outputs.tf
    cdk/serverless.cjs                  generated, when a deployment targets serverless on AWS
    cdk/container.cjs                   generated, when a deployment targets container on AWS
    cdk/knowledge-base.cjs              generated, when an `aws-bedrock` base is declared
  envs/dev/                             scaffolded once, then yours
    main.tf
    variables.tf
  envs/gcp-dev/                         scaffolded once on `--cloud gcp`, then yours
    main.tf
    variables.tf
```

The plan and both spellings of it are always emitted. A module is emitted only when a
deployment declares its target, so a serverless-only project on AWS gains no
`modules/container` directory to ignore. On GCP `serverless` and `container` share
`modules/cloudrun`, because both run the same image, and `batch` becomes
`modules/cloudrunjob`, because a Cloud Run job takes the same image too. `edge` exists only on
AWS, because it is Lambda@Edge on CloudFront. Each module's bytes are constant: it loops over
the generated tfvars
instead of naming services, which is what lets it be validated once and be correct for every
project.

Beside the modules sit the CDK files, one per target the plan declares.
`generated/cdk/serverless.cjs` is the AWS CDK counterpart of `modules/serverless` - the
construct an app adds to a stack with `addServerless(scope, context, inputs)`.
`generated/cdk/container.cjs` is the counterpart of `modules/container`, exporting
`addContainer(scope, context, inputs)`: an ECS Fargate service per `container` deployment,
one target group per service and one listener rule per declared path behind a single
application load balancer, creating a two-AZ VPC when `vpcId` is empty. It returns
`{ endpoint, services, cluster }`, and `endpoint` is the URL the plan records.
`generated/cdk/knowledge-base.cjs` is the
counterpart of `modules/knowledge-base`, exporting `addKnowledgeBase(scope, context, inputs)`
and returning each base's id and ARN, which a stack passes to `addServerless` or
`addContainer` as the `knowledgeBases` input so a bound service learns the base id and its
role may call `Retrieve`. All three read `deploy.cdk-context.json`, the same document the
HCL modules read, so the two backends cannot disagree about what a service is or which base
exists. Each is emitted only on AWS, and only when the plan declares what it provisions
(`serverless`, `container`, or an `aws-bedrock` base); OpenTofu/Terraform stays the default
and CDK is the alternative. The extension is `.cjs` rather than `.js` because a generated
project may be an ES module, and a `.js` construct there would be parsed as ESM before
`require` could run. Its bytes are constant for the same reason the modules' are:
`cdk synth` validates it once in CI instead of once per project.

A managed knowledge base moves ingestion, chunking, embedding and the vector store into the
cloud, so the two engines create different things for the same declaration:

| | `aws-bedrock` | `vertex-rag` |
| --- | --- | --- |
| Store created when `provisioned` | An OpenSearch Serverless collection with the data-access policy the base needs | The RAG-managed index inside the corpus, so there is no endpoint or index resource to size |
| Ingestion | One data source per prefix, and `StartIngestionJob` is asynchronous | One `RagFile` per source object, because the provider has no prefix import; each import is asynchronous |
| A fresh `apply` | The base answers nothing until a job completes | The same: the corpus is empty until the imports finish |
| Destroy protection | `prevent_destroy` on the base and its collection | `deletion_policy = "PREVENT"` at the API and `prevent_destroy` in the plan |

Ingestion is not a deploy step. An `apply` that spends money on a background job is not a
deploy, so the module creates the base empty and the generated README names the one command
that starts ingestion for the chosen engine. Until it finishes, a retrieve fails with
`knowledge base '<name>' has no completed ingestion job` rather than answering with empty
context. `aid infra plan` reads the saved OpenTofu plan and warns, naming the resource, when
it would delete a base: a teardown is still allowed, but it cannot be silent, and a
replacement is not a delete. CDK has no saved plan to read, so the warning is OpenTofu-only.

`aid infra gen` scaffolds the OpenTofu env root once at `infra/envs/<env>/` (AWS) or
`infra/envs/gcp-<env>/` (GCP), and it is yours from then on: later runs create a missing file
but never overwrite your edits, and the env root is not recorded in the manifest. Delete a file
to have the next `aid infra gen` restore its starting version. `main.tf` calls one module per
platform the plan targets -
`../../generated/modules/serverless`, `../../generated/modules/container`,
`../../generated/modules/batch`, `../../generated/modules/edge`, or
`../../generated/modules/cloudrun` on GCP - plus
`../../generated/modules/cloudrunjob` when a deployment targets `batch` there - and
`variables.tf` declares the inputs no spec can supply. An `edge`-only root declares none of
`image_uris`, `secret_arns` or the network inputs: the function is a zip, and its configuration
is the secret the module creates. CDK and Helm have no OpenTofu env root to scaffold, so a CDK
app remains the operator's own code.

| Input | Why it cannot be derived |
| --- | --- |
| `image_uris` | The spec names a repository, not a released tag, and the release chooses the tag. |
| `secret_arns` | An ARN names one account, so it belongs to the environment, not the spec. |
| `sizing` | Memory and timeout are a cost decision, not an inference from the pipeline. |
| `container_sizing` | CPU units, memory and task count are a budget decision. |
| `batch_sizing` | vCPU, memory, attempts and the run timeout are a budget decision; GCP reads the same input as a Cloud Run job's CPU, memory, retries and task timeout. |
| `batch_subnet_ids`, `batch_security_group_ids` | A batch task runs in a network you own; the module refuses an empty subnet list rather than guessing a default VPC. |
| `batch_assign_public_ip`, `batch_max_vcpus`, `batch_log_retention_days` | Public addressing, queue ceiling and log retention are operator decisions. |
| `edge_zip_path` | The archive `aid package edge` writes; where it lands is a build decision, and the module refuses to plan without it. Copy it into the environment root, where the default `"edge.zip"` is resolved from. |
| `edge_sizing` | Memory and timeout are a budget decision; Lambda@Edge caps the timeout at 30 seconds. |
| `edge_aliases`, `edge_certificate_arn` | A hostname and its certificate belong to a domain you own. |
| `edge_price_class` | Which CloudFront edge locations serve the app is a cost decision. |
| `bedrock_region` | Bedrock models may live in a different region than the stack; empty means the stack's region. |
| `gcp_project` | A GCP project id names one account, so the provider is configured from it and the module names it in a Vertex grant. |
| `region` | Cloud Run names the region in a URL; it is a deployment choice. |
| `secret_ids` | A Secret Manager id names one project, the GCP counterpart of an ARN. |
| `cloudrun_sizing` | CPU, memory, instance bounds and concurrency are a budget decision. |
| `vpc_cidr` | A private range is an operator decision; the module refuses to guess one. |
| `public_subnet_ids`, `private_subnet_ids` | Only meaningful with `vpc_id`, when you bring a VPC. |

The modules turn a spec mistake into a plan-time refusal rather than a broken deploy. The
serverless module refuses a `streaming` service (an HTTP API cannot deliver a streamed body; on
GCP the same service deploys as `serverless` on Cloud Run),
a service with no image, and a secret with no ARN. The container module refuses those too,
plus two services claiming one path - a load balancer routes by path, not by method - a load
balancer with fewer than two public subnets, and a service with fewer than two private
subnets. The Cloud Run module refuses a service with no image, a secret with no Secret Manager
id, and a name Cloud Run cannot route; it does not refuse `streaming`, because Cloud Run
forwards a streamed body. The batch module refuses a deployment with no `pipeline` (the job
would run nothing), one with no image, a secret with no ARN, and an empty subnet list. The
Cloud Run job module refuses the same missing `pipeline` and image, a secret with no Secret
Manager id, and a name Cloud Run cannot accept; it needs no subnet, because a job runs on
Google's network. The edge module refuses a build with more than one `edge` deployment (one
distribution serves the app), a `streaming` service, an `edge_zip_path` that does not exist, a
timeout above 30 seconds, and memory outside 128 to 3008 MB. Each refusal is a `precondition`
whose message names the input to fix.

The container module runs each service as a Fargate task behind one load balancer, in private
subnets with egress through a single NAT gateway and reachable only from the balancer. Tasks
listen on 8080 because that is the port the generated `Dockerfile` exposes, and the target
group probes `health_check_path` (default `/`) accepting any answer below 500: the generated
app declares no health route, and a 404 still proves the task is serving.

The module sets no docker credentials of its own. The execution role carries
`AmazonECSTaskExecutionRolePolicy`, which already includes ECR pull in the same account, so a
tag in `image_uris` can name a private ECR repository the release workflow pushed to. A
private package on any other registry needs a pull secret that belongs to your account, and
the module will not invent one.

The batch module runs each job on Fargate behind one managed compute environment and one job
queue, with a job definition per `batch` deployment and a CloudWatch log group per job. The
job command is `python -m app.generated.batch <pipeline>`, using the `pipeline` the deployment
names: a build with more than one manual pipeline cannot resolve a default, and a job
definition is the thing that knows which job it is. Secrets become job-definition `secrets`
entries resolved by the execution role, so a secret value never enters state or a plan file.
Submission targets the queue the module outputs, for example
`aws batch submit-job --job-queue <job_queue_arn> --job-name nightly --job-definition <arn>`.

A service that names `bedrock` in its `providers` gets its credentials from IAM rather than
from an API key, so each module adds the grant that makes that true. The serverless and
container modules attach `bedrock:InvokeModel` to the function or task role, add
`bedrock:InvokeModelWithResponseStream` only when the service streams, and set `AWS_REGION`
from `bedrock_region` (or the stack's region) because the Bedrock client reads it. The batch
module had no task role at all, which leaves a job with no credentials, so it now creates one
and passes it as `taskRoleArn`; the grant applies to a job only when a job in that build names
Bedrock. The policy is scoped to `foundation-model/*` and to the account's
`inference-profile/*`, which is what a cross-region inference profile needs. A build that
names only `openai` or `anthropic` gets no policy, and every other service is unaffected.

An `edge` deployment becomes one Lambda@Edge function on one CloudFront distribution. The
function must live in `us-east-1`, and CloudFront can associate only a numbered version, so the
module pins a `us-east-1` provider alias, publishes the function, and associates its
`qualified_arn` through an origin-request association that includes the body. The role trusts
both `lambda.amazonaws.com` and `edgelambda.amazonaws.com`, because a replica is invoked by the
latter. Lambda@Edge forbids environment variables, so the module leaves the function's
environment empty and creates an empty Secrets Manager secret named after the function; the
generated handler reads it on its first request and copies its entries into `os.environ`, which
is how the same pipeline code sees the configuration a `serverless` deployment passes through
`environment`. Populate that secret after the first apply. The association answers origin
requests for the app's HTTP pipeline routes; agent routes stay in `app.main:app`, which a
Lambda@Edge association does not run. CloudFront still requires an origin, so the module names
a documented placeholder and never fetches from it.

`--cloud gcp` selects Cloud Run for a `container` service, and for a `serverless` one too.
The gen2 Functions API accepts only a source zip and builds it, so it would mean a second
packaging pipeline; Cloud Run is what gen2 runs on, and it takes the image the generator
already produces. A `serverless` service still scales to zero and serves one request per
instance unless `cloudrun_sizing` lowers that further, so the function model is kept. Nothing
else changes: the image is the same one the Dockerfile builds, because that Dockerfile already
binds `$PORT` on `0.0.0.0`. The module creates a service account per service, grants it
`secretAccessor` on each declared secret, references secrets by `secret_key_ref` rather than
inlining them, and creates one Artifact Registry repository for the images. Invocation is
public by default but through an explicit `allUsers` binding, so it can be turned off with
`allow_unauthenticated = false`. `gcp_project` and `region` are the only account facts it
needs; there is no VPC input, because Cloud Run provisions no network of its own.

`streaming` is served here from either target, so a service that must move to a container on
AWS because API Gateway cannot stream needs no change on GCP.

A `batch` deployment lands on a Cloud Run job. The stable `hashicorp/google` provider has no
Cloud Batch resource, and Cloud Run jobs is the service that runs one container to completion
and then stops: `task_count = 1` and `parallelism = 1`, so a retried attempt cannot run two
model calls at once. The module invokes the same entrypoint the AWS module does,
`python -m app.generated.batch <pipeline>`, seals secrets into `secret_key_ref`, grants the
job's service account `secretAccessor` and `roles/logging.logWriter`, and grants
`roles/aiplatform.user` when a model names the `google` provider. `batch_sizing` maps to CPU,
memory, retries (`attempts - 1`) and the task timeout. Creating the job does not run it;
`gcloud run jobs execute <name> --region <region> --wait` starts it, which keeps a deploy from
spending model budget.

A service whose models name the `google` provider gets `roles/aiplatform.user` on that
project, and `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_REGION` in its environment. Both are
needed: the Vertex adapter reads its project and location from the environment and Cloud Run
sets neither, and the role is what lets the service account call the model. No key is stored,
because the same service account authenticates. This mirrors the AWS `bedrock` grant, and it
is derived from `services[].providers` rather than from a flag, so a build that names no
provider gets no grant and no extra variable. A service that declares either variable itself
keeps its own value, so pointing one service at another project is a decision, not an
overwrite.

Generated AWS modules exist for `serverless`, `container`, `batch` and `edge`; GCP has one
that covers `container` and `serverless` (Cloud Run) and one that covers `batch` (a Cloud Run
job).
`--cloud gcp` refuses a plan containing a target it has no module for, naming each service,
rather than emitting a tree that silently omits it.

`aid infra plan` and `aid infra apply` spawn the backend but never run `init`, because
initialising is a decision about a backend and a lock table, not a consequence of the spec. Run
it yourself in the env root first:

```console
tofu -chdir=infra/envs/dev init
tofu -chdir=infra/envs/gcp-dev init
aid infra plan --env dev
```

The generated modules are validated in CI: a job runs `tofu init -backend=false` and
`tofu validate` over both fixtures under `packages/cli/test/fixtures/infra/envs`, which are
asserted byte-identical to what the emitter writes. A second job runs `cdk synth` over
`packages/cli/test/fixtures/infra/cdk` and fails if the construct produces any validation
message - the counterpart check for the backend that is not the default. Both prove the
committed fixture is what the emitter writes and that the toolchain still accepts it.

## What you write

- `app/main.py` - the ASGI entry point. `aid gen` never emits it. See [Serving](serving.md).
- `app/business/tools/__init__.py` - the `IMPLEMENTATIONS` mapping the generated executor reads.
  Adding a tool means adding it here too.
- Any prompt override or tool body the example ships in `business/`.
- `app/evals/*.json` datasets and `*.baseline.json` files.

Read next: [Serving](serving.md) for what to do with the tree once it exists.
