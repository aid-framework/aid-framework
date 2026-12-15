# Default accelerator packs

These packs are the default library `aid pack list` reads. Compose them into a base spec
with `aid pack resolve <spec> --packs <name>@<version> ... --out <composed.spec.yaml>` and
commit the lockfile beside it. Packs only add entries a base does not already declare; a
conflict is refused and must be resolved explicitly in the base.

| Pack | Cloud | What you wire |
| --- | --- | --- |
| `pii-guardrails` | Any | Reference `pack_pii_inbound` / `pack_pii_outbound` / `pack_pii_tool_call` from agents and pipelines |
| `injection-guardrails` | Any | Reference `pack_injection_inbound` / `pack_injection_outbound` |
| `managed-guardrails-bedrock` | AWS | Reference `pack_bedrock_screen`; deploy on AWS so the generated `aws_bedrock_guardrail` exists and sets `BEDROCK_GUARDRAIL_ID` / `BEDROCK_GUARDRAIL_VERSION` |
| `managed-guardrails-model-armor` | GCP | Reference `pack_model_armor_screen`; deploy on Google Cloud so the generated `google_model_armor_template` sets `MODEL_ARMOR_TEMPLATE` |
| `observability-otlp` | Any (target support) | Sets `observability` trace/export/feedback/redaction; supply `OTEL_EXPORTER_OTLP_ENDPOINT` |
| `approval-state` | Any | Adds a confirmed write tool and a durable state store; supply `AID_STATE_DATABASE_URL` and `AID_STATE_SIGNING_KEY` (or edit the names to match yours) |
| `rag-citations` | Any | Adds a local-document retriever with hybrid search and lexical rerank using offline models |

See `docs/guide/packs.md` for the manifest format, lockfile, conflict rules and upgrade
checks. `examples/scenarios/resident-services` shows the Model Armor pack's shape in full
alongside enterprise controls; `examples/scenarios/warranty-claims` uses a spec-owned
Bedrock guardrail.
