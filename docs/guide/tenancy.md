---
description: "How to isolate customers: one deployment per tenant by default, what a shared runtime would require, and the review checklist before promising either."
---

# Tenants and isolation

The default AID delivery is **one deployment per customer**. Each customer is an overlay
resolving to its own spec and its own generated service, with its own model credentials,
cost ceiling, region, identity audience, audit sink and durable state namespace. That is the
strongest isolation the framework can promise, and it is what every shipped template and the
portfolio report assume.

This page says what that buys, when a customer asks for a shared runtime, and what must be
true before you promise one.

## One deployment per customer (default)

Each overlay produces a separate resolved spec and separate deployment artefacts:

- **Identity:** each deployment has its own `identity.audience` and `identity.issuer`, and a
  generated `py-fastapi` verifier checks both. A token minted for one customer's audience does
  not pass another customer's service.
- **Secrets:** `deployments.<id>.secrets` are per deployment, so revoking one customer's
  model or tool credential does not affect another.
- **State:** a declared `state` store is named per app; with a shared database, give each
  deployment a separate schema or role rather than sharing rows.
- **Retrieval:** a retriever reads the corpus its spec names. Customer documents stay in the
  customer's corpus and store.
- **Audit and traces:** each deployment writes to its declared audit sink and trace
  directory. `aid report` joins them by deployment directory, keeping customers apart by
  path.
- **Cost:** `maxCostBudget` and the per-deployment artifacts bound each customer
  separately. A portfolio budget is a sum over measured deployments, not a shared pool.

Operationally, treat a new customer as a new overlay and a new deployment, not a new tenant
row inside an existing process. The [delivery guide](./delivery.md) is the sequence.

## If a customer asks for a shared runtime

A shared runtime moves the isolation boundary from infrastructure into application code: the
service must filter every read and write by tenant and enforce it at the point where the
tenant identity enters. AID does not generate a multi-tenant runtime switch today, and no
schema field claims to turn one on. If you build one in `app/business/` or around the
generated service, the following are the minimum conditions; each one is a place a tenant
boundary can be bypassed and should have a test or review item, not only a policy statement.

| Boundary | Requirement | Failure mode without it |
| --- | --- | --- |
| Caller identity | Every request resolves to a tenant from a verified token or signed session; the tenant id is never accepted from a request body or query parameter | A caller reads another tenant's data by changing one field |
| Retrieval | Every retriever query carries a tenant filter applied inside the store query, and the filter is derived from the verified principal | Vector search returns another tenant's chunks |
| Durable state | Run ids, checkpoint records and paused-run claims are keyed or scoped by tenant; the resume route re-checks that the caller's tenant owns the run | A leaked checkpoint resumes another tenant's approval |
| Tool execution | Tool calls receive the verified tenant context, and tools that read or write customer systems reject a missing tenant | A tool acts on the wrong account |
| Memory and cache | Conversation memory and prompt caches are namespaced by tenant, including same-prefix keys and cache expiration | A cached answer leaks across tenants |
| Traces and logs | Recorded content is redacted with `observability.redact`, and span attributes carry a tenant id only if your policy allows it; `aid trace export` runs per tenant directory | An export or dashboard mixes tenants |
| Cost and quota | Budgets and rate limits are enforced per tenant, not only per process; fallbacks and retries stay inside the tenant's ceiling | One tenant exhausts another's budget or provider quota |
| Approvals | Approver identity and tenant scope are checked on the approval callback, not only on the initial request | An approver from one tenant approves another tenant's write |

## Review checklist for a shared-runtime proposal

Run these before promising a shared deployment to a customer:

1. **Spec and gates.** `aid validate` and `aid review` show what the build has proved; list
   every tenant-boundary control the build cannot prove in the review pack.
2. **Threat model.** Name each path above where tenant data crosses a process boundary:
   retrieval, tool calls, durable state, memory, traces, caches and approval callbacks.
3. **Tests.** For each path, write an automated test that a request with tenant A's
   credentials cannot read or mutate tenant B's data, and run it in CI beside the eval gate.
4. **Evidence.** Record the controls and the test results in the evidence file and pass it
   to `aid review --evidence`; label machine-verified observations separately from
   operator-attested ones.
5. **Operations.** Agree per-tenant credentials, revocation, audit retention, data export and
   deletion with the customer before the first shared deployment.

If the customer cannot accept application-enforced isolation, stay on one deployment per
customer. For most enterprise contracts that is also the cheaper answer: the overlay, CI and
infrastructure path already produce a separate deployment per customer.

## What this is not

A multi-tenant control plane is not on the roadmap for this release. There is no tenant id
in the spec schema and no runtime tenant middleware to misconfigure. That absence is a
statement of scope rather than a hidden feature: a shared-runtime offering needs the controls
above built and evidenced first.
