/**
 * The hand-written half of the boundary table in `docs/guide/boundary.md`.
 *
 * The table has five columns and they have two different owners. The second column -- the code,
 * its severity and the condition that triggers it -- is derived from the diagnostics registry by
 * `gen-reference`, because a doc that restates a severity by hand can restate it wrongly, and did:
 * `docs/rfcs/0006-citation-gate.md` records five citations in this page that disagreed with the
 * code. The other columns are judgement: what is generated, what is yours, and what remains if
 * you provide nothing. No registry holds those, so they live here, reviewed by a person.
 *
 * A row cites the published code strings, not enum keys. The generator resolves each one against
 * the registry and refuses a citation it cannot resolve, so a retired code fails the build here
 * rather than reading as true on the site.
 *
 * `{policyCodes}` is substituted with the derived number of registered codes in two
 * families: `ir/policy-*` (docs-claims: family; the published count is the size of this
 * group) and `ir/predicate-*` (docs-claims: family; one number covers both). The sentence
 * used to spell the number by hand, and got it wrong by ten.
 */

/** The concerns, in table order. A row key must appear here and here must be no other row. */
export const BOUNDARY_CONCERNS = Object.freeze([
  'Profile selection',
  'Ownership and data class',
  'Region pin',
  'Audit sink',
  'Private network',
  'Input and output guardrails',
  'Redaction of recorded text',
  'Change approval',
  'Identity and token verification',
  'Authorization',
  'Durable state',
  'Secrets',
  'Model pinning and cost',
  'Eval coverage',
  'Trajectory evals',
  'Observability export',
  'Promotion and self-improvement',
  'Deployment',
  'Cluster placement',
]);

export const BOUNDARY_TABLE_METADATA = Object.freeze({
  'Profile selection': {
    codes: ['ir/profile-unknown'],
    generated: "The profile's requirements, as refusals on every deployment",
    provide: 'The choice: `standard` or `enterprise`',
    risk: '`standard` ships with weaker required controls, by design',
  },
  'Ownership and data class': {
    codes: ['ir/owner-missing', 'ir/data-class-missing'],
    // The second column is derived from the registry, so the wording lives there. This row
    // adds only the judgement: what is generated, what is yours, and the risk that remains.
    generated:
      'Nothing: the labels are declarations the build checks for presence. `aid fleet` reports the owners a fleet declares, and `aid review` lists every label as an item to confirm',
    provide:
      'The team that answers for the service, and the highest data classification it may handle',
    risk: 'The build proves a label is present, not that the team exists or that the classification is correct',
  },
  'Region pin': {
    codes: ['ir/profile-region'],
    generated: 'The region in the OpenTofu modules',
    provide: 'The region, and the residency obligation it satisfies',
    risk: 'Nothing places data in a region you did not name; the obligation itself is yours',
  },
  'Audit sink': {
    codes: ['ir/profile-audit', 'ir/audit-target'],
    generated: 'The log group or sink, and the archive only when the document pins one',
    provide: 'The sink you already own, its retention, and someone who reads it',
    risk: 'AID emits the sink, never its contents or its policy',
  },
  'Private network': {
    codes: [
      'ir/profile-network',
      'ir/network-ingress',
      'ir/network-ingress-unsupported',
      'ir/network-target-incapable',
      'ir/network-allow-from',
      'ir/network-ingress-conflict',
      'ir/network-egress-unsupported',
      'cli/infra-cloud-egress-unsupported',
    ],
    generated:
      'The container module builds a two-AZ VPC with one NAT gateway when you do not supply `vpc_id`, and an `ingress: internal` deployment gets an internal load balancer admitting only `allowFrom`; a `kubernetes` deployment gets a `NetworkPolicy` admitting the same ranges. `egress: declared-only` replaces the blanket rule with DNS, HTTPS and the private ranges on `container`; on `serverless` it attaches the function to the VPC you name behind its own restricted security group carrying the same rules; on `kubernetes` it writes a `NetworkPolicy` that subtracts the instance metadata range; the agent runtime is generated with `network_mode = "PUBLIC"`',
    provide:
      'Your VPC, its two private subnet ids, a route out of them and the peering, the DNS, and a CNI that enforces the policy',
    risk: 'The placement selects the topology; that your ranges reach it, that the VPC is peered and that the name resolves are your network’s. A `NetworkPolicy` is enforced by the CNI, so on a cluster whose CNI ignores the policy API it applies and blocks nothing -- and a security group cannot subtract a range, which is why only the cluster form excludes the metadata endpoint by name. A `serverless` deployment can never be privately placed, so `declared-only` bounds what it calls, not who calls it, and the attachment still needs a route out that the generator does not build. On a cloud whose `serverless` path emits no egress rule at all the declaration is refused at `infra gen`, because the gate cannot see the cloud a deployment will be pinned to',
  },
  'Input and output guardrails': {
    codes: ['ir/profile-guardrail', 'ir/security-input-guardrail'],
    generated: 'The guardrail call, before the model and after it',
    provide: 'The class, threshold and fallback',
    risk: 'A classifier is not a policy: its accuracy is the limit',
  },
  'Redaction of recorded text': {
    codes: ['ir/security-redaction-incomplete', 'ir/feedback-pii'],
    generated:
      'The redaction at the recording boundary, and the same set applied by `aid trace export`',
    provide: "The field names, and the fields' owners in your data",
    risk: 'A value that arrives only in prose has no field to match and is recorded as written',
  },
  'Change approval': {
    codes: ['ir/profile-approvals', 'ir/hitl-side-effect', 'ir/resume-owner-unbound'],
    generated: 'The pause, the signed checkpoint and the resume route',
    provide: 'Someone to approve, and authentication in front of `/agents/resume`',
    risk: 'A checkpoint proves the app issued it, not that the holder should have it',
  },
  'Cluster placement': {
    codes: [
      'ir/kubernetes-block-misplaced',
      'ir/kubernetes-ingress-class',
      'ir/kubernetes-ingress-tls',
    ],
    generated:
      'The chart -- a `Deployment`, a `Service` matching its pod labels, and an `Ingress` when one is declared -- with the namespace on every namespaced object',
    provide:
      'The cluster: an ingress controller that honours the `ingressClassName`, and a TLS secret that exists in that namespace',
    risk: 'The gate proves the ingress is addressable on paper. Nothing checks the controller is installed or the certificate is issued, so a chart that applies cleanly can still serve a 404 or an expired cert',
  },
  'Identity and token verification': {
    codes: [
      'ir/profile-identity',
      'ir/identity-verified-by',
      'ir/identity-kind',
      'ir/identity-audience',
      'ir/identity-keys',
      'ir/identity-conflict',
    ],
    generated:
      'The verifier itself when the deployment writes `verifiedBy: aid` -- `JwksVerifier`, fetching `identity.jwksUri`, checking the signature over the OIDC algorithms and comparing `iss`, `aud` and `exp` -- and otherwise one `current_principal` dependency whose default principal is anonymous',
    provide:
      'The verifier when you name a component, and always the trust decision: the `jwksUri` is checked for shape, not for being the tenant you meant',
    risk: '**With `verifiedBy: aid` a token is checked; with any other value nothing verifies it until you do.** The gate proves the URI is declared, not that it belongs to who you think',
  },
  Authorization: {
    codes: ['ir/security-missing-auth', 'ir/security-unauthenticated-path', 'ir/policy-syntax'],
    generated:
      'The policy check, evaluated per request, with a separate registered code for each of the {policyCodes} parse and predicate failures it can report',
    provide: 'The principal it evaluates against, from your verifier',
    risk: 'A policy requiring a signed-in caller refuses rather than trusts, but only if the principal is real',
  },
  'Durable state': {
    codes: ['ir/agents-state-store', 'ir/resume-replay-weak', 'ir/state-retention'],
    generated:
      'The paused run written to the store the `state` block names, under the `run_id` the response reports and continued by the stored-run resume route -- the run is named in the path, the decision in the body -- plus the nonce claimed in the same store so a replay is refused across replicas and restarts',
    provide:
      'The database, its backups, and someone watching how much a table that never shrinks on its own is holding',
    risk: 'Under `standard` the checkpoint is signed but replayable; `enterprise` refuses that document',
  },
  Secrets: {
    codes: [
      'ir/security-store-secret',
      'ir/resume-unsigned',
      'ir/resume-key-conflict',
      'ir/resume-key-alias',
    ],
    generated: 'Environment-variable references in the infra, never the value',
    provide: 'The value in your secret store, and a rotation plan',
    risk: 'Rotating the signing key invalidates the checkpoints outstanding at that moment',
  },
  'Model pinning and cost': {
    codes: ['ir/cost-profile-unknown', 'ir/cost-budget-exceeded'],
    generated: 'The pinned model id and the spend recorded per run',
    provide: 'The version bump when a pin changes, and the pricing when a provider moves',
    risk: 'A pin holds the id, not the behaviour behind it',
  },
  'Eval coverage': {
    codes: ['ir/eval-uncovered', 'ir/eval-metric-vacuous'],
    generated: 'The offline evaluator, its cases and its baseline comparison',
    provide: 'The cases, and the curation that keeps them honest',
    risk: 'An eval measures the cases it was given',
  },
  'Trajectory evals': {
    codes: ['ir/eval-trajectory'],
    generated:
      'An evaluator that scores the calls a run made: reachable tools, order, step count, cost, and whether an approval was respected',
    provide: 'A recorded run when you want a model that is not scripted',
    risk: 'A scripted trajectory verifies policy and plumbing, **not** model behaviour',
  },
  'Observability export': {
    codes: [
      'ir/observability-export',
      'ir/alerts-unexported',
      'ir/alerts-unproduced',
      'ir/export-signals',
      'ir/export-headers-without-otlp',
      'ir/archive-trace-off',
      'ir/archive-kind-uri',
      'ir/archive-managed-unsupported',
      'ir/archive-retention-unmanaged',
      'ir/archive-content-unredacted',
      'ir/trace-content-off',
    ],
    generated:
      'The OTel spans, the declared alarms as code, the generated helpers that install the exporters and flush them at shutdown (Python entrypoint calls; TypeScript generated routes), and for spec 0.41 an archive writer in both runtimes that commits gzip JSONL segments with checksum manifests to filesystem, S3, GCS or Azure Blob storage',
    provide:
      'A collector endpoint (and the `headersEnv` variable for an authenticated backend), `start_observability()`/`install_tracing()`/`shutdown_observability()` in your Python entrypoint (or the generated TypeScript route lifecycle), the Python runtime extras or TypeScript optional SDK peers, and for an archive the destination in the `uriEnv` variable on a durable mounted volume or object store, with a workload identity that has prefix write; managed archives also need the operator-supplied `archive_bucket_name`',
    risk: 'Traces are opt-in; a trace-only backend needs `signals: [traces]`; an undeclared signal has no dashboard. A filesystem archive written to container-local disk or an `emptyDir` is lost when the workload moves; managed buckets are provisioned only by OpenTofu on AWS/GCP (not CDK, Helm, Azure Blob or Kubernetes), a missing cloud adapter reports `adapter-not-installed`, and `aid cost` over a sampled archive is an estimate',
  },
  'Promotion and self-improvement': {
    codes: ['ir/promotion-regression', 'ir/promotion-cost', 'ir/promotion-approval'],
    generated: 'Nothing that deploys: the comparison, and the gate result',
    provide: 'The approval, and the merge that carries it',
    risk: 'Nothing auto-promotes; the record in the tree is what an auditor reads',
  },
  Deployment: {
    codes: [
      'ir/cloud-unsupported',
      'ir/deploy-target-unknown',
      'ir/cloud-conflict',
      'ir/region-target',
      'cli/infra-cloud-conflict',
    ],
    generated: 'The modules, the generated CI, and the plan',
    provide: 'The account, the apply, and the rollback',
    risk: 'AID plans and generates; it never applies for you',
  },
});
