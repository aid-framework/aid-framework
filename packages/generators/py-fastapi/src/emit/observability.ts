/**
 * `app/generated/observability.py`: a machine-readable account of what was emitted.
 *
 * The generator makes two promises about a spec -- the target capabilities in its
 * manifest and the capabilities each model declares -- and both are smaller or larger
 * than what the runtime can express. Rather than let the difference live only in prose,
 * the emitted app carries the reconciled answer: what was promised, what was wired, and
 * what had no runtime name to land in. It also carries the delivery profile it was built
 * for and each deployment's placement, so a running app can report the controls it was
 * generated under rather than leaving that to a README.
 */

import type { IR } from '@aid-framework/ir';

import { GENERATOR_NAME, PY_FASTAPI_MANIFEST, PY_FASTAPI_TARGET } from '../manifest.js';
import { capabilityReport, modelCapabilities, providerAdapter } from '../names.js';
import { INDENT, pythonStatement } from '../python.js';
import { assemble, HEADER, importBlock, importFrom } from '../template.js';
import type { EmittedFile } from './file.js';
import { GENERATED_ROOT, generated } from './file.js';
import { pythonDoc } from './text.js';

export const OBSERVABILITY_PATH = `${GENERATED_ROOT}/observability.py`;

/**
 * The variable named when a document declares no `endpointEnv`. Only reachable when
 * `export` is not `otlp` -- the schema requires the two together -- so it is the name the
 * helper would read if a caller ever asked, never an address that gets used.
 */
const FALLBACK_ENDPOINT_ENV = 'OTEL_EXPORTER_OTLP_ENDPOINT';
const FALLBACK_ARCHIVE_URI_ENV = 'AID_TRACE_ARCHIVE_URI';
const DEFAULT_CONTENT_MAX_CHARS = 4000;

/** A Python tuple literal for the resolved signals, with the one-element comma. */
function signallingLiteral(signals: readonly string[]): string {
  const items = signals.map((signal) => JSON.stringify(signal));
  return `(${items.join(', ')}${signals.length === 1 ? ',' : ''})`;
}

/** A keyword argument whose value is a literal env-var name or `None`. */
function optionalEnvArgument(name: string, value: string | undefined): string {
  return `${INDENT}${INDENT}${name}=${value === undefined ? 'None' : JSON.stringify(value)},`;
}

export function emitObservability(ir: IR): EmittedFile {
  const advertised: Record<string, string[]> = {};
  const unrepresentable: Record<string, string[]> = {};
  for (const model of ir.models) {
    const adapter = providerAdapter(model.provider);
    if (adapter === undefined) continue;
    const mapped = modelCapabilities(adapter, model.capabilities ?? []);
    advertised[model.id] = mapped.advertised;
    unrepresentable[model.id] = mapped.dropped;
  }

  // Stated rather than omitted, unlike the IR: this module is a report a consumer reads,
  // and "absent" would leave every reader to supply the same default. The IR keeps the
  // distinction because it records what a document said. `signals` is resolved here for
  // the same reason: omitting it in the schema means both, and the generated helper passes
  // the resolved tuple so the runtime never has to infer the document's intent.
  const declaredExport = ir.observability.export ?? 'none';
  const endpointEnv = ir.observability.endpointEnv ?? FALLBACK_ENDPOINT_ENV;
  const headersEnv = ir.observability.headersEnv;
  const metricsEndpointEnv = ir.observability.metricsEndpointEnv;
  const metricsHeadersEnv = ir.observability.metricsHeadersEnv;
  const signals = ir.observability.signals ?? ['traces', 'metrics'];
  const signalsLiteral = signallingLiteral(signals);

  // Spec 0.41 makes the declared content policy authoritative. A document that declares
  // an archive but omits `content` records metadata only, so the environment cannot widen
  // it; a document with neither keeps the pre-0.41 environment switch.
  const archive = ir.observability.archive;
  const declaredContent = ir.observability.content;
  const contentPolicy: 'none' | 'redacted' | null =
    declaredContent ?? (archive === undefined ? null : 'none');
  const contentMaxChars =
    contentPolicy === 'redacted'
      ? (ir.observability.contentMaxChars ?? DEFAULT_CONTENT_MAX_CHARS)
      : undefined;
  const contentPolicyLiteral = contentPolicy === null ? 'None' : JSON.stringify(contentPolicy);
  const contentMaxCharsLiteral = contentMaxChars === undefined ? 'None' : String(contentMaxChars);
  const archiveKind = archive === undefined ? 'None' : JSON.stringify(archive.kind);
  const archiveUriEnv = archive?.uriEnv ?? FALLBACK_ARCHIVE_URI_ENV;
  const archiveSampleRate = archive?.sampleRate ?? 1;
  const archiveContent = contentPolicy === 'redacted' ? 'redacted' : 'none';
  const archiveRedaction = signallingLiteral([...ir.observability.redact].sort());
  const archiveManaged = archive?.managed === true ? 'True' : 'False';
  const archiveRetention =
    archive?.retentionDays === undefined ? 'None' : String(archive.retentionDays);
  const defaultDeployment = ir.deployments.length === 1 ? (ir.deployments[0]?.id ?? '') : '';

  const report = {
    capabilities: capabilityReport(PY_FASTAPI_MANIFEST.capabilities),
    emitsAgainst: PY_FASTAPI_MANIFEST.emitsAgainst,
    generator: GENERATOR_NAME,
    irVersion: ir.irVersion,
    models: { advertised, unrepresentable },
    observability: {
      export: declaredExport,
      endpointEnv,
      ...(headersEnv === undefined ? {} : { headersEnv }),
      ...(metricsEndpointEnv === undefined ? {} : { metricsEndpointEnv }),
      ...(metricsHeadersEnv === undefined ? {} : { metricsHeadersEnv }),
      content: contentPolicy,
      ...(contentMaxChars === undefined ? {} : { contentMaxChars }),
      ...(archive === undefined
        ? {}
        : {
            archive: {
              kind: archive.kind,
              uriEnv: archive.uriEnv,
              sampleRate: archive.sampleRate,
              ...(archive.managed === undefined ? {} : { managed: archive.managed }),
              ...(archive.retentionDays === undefined
                ? {}
                : { retentionDays: archive.retentionDays }),
            },
          }),
      redact: ir.observability.redact,
      signals: [...signals],
      trace: ir.observability.trace,
    },
    placements: ir.deployments.map((deployment) => {
      const placement: Record<string, unknown> = { id: deployment.id };
      if (deployment.cloud !== undefined) placement.cloud = deployment.cloud;
      if (deployment.region !== undefined) placement.region = deployment.region;
      if (deployment.audit !== undefined) placement.audit = deployment.audit;
      return placement;
    }),
    profile: ir.profile,
    target: PY_FASTAPI_TARGET,
  };

  const tracingHelper = [
    'def tracing_export_status(service_name: str) -> ExportStatus:',
    pythonDoc(
      'Install the span exporter this document declared, and report what happened. Call ' +
        'it once at startup, before serving, from the entrypoint this app owns -- the ' +
        'generator cannot make the call for you because it does not own that file. ' +
        'Nothing here raises: an unset endpoint, unset headers or an uninstalled exporter ' +
        'comes back as a status whose `detail` names the fix, because telemetry that ' +
        'cannot start must not stop the service from serving.',
      INDENT,
    ),
    [
      `${INDENT}return configure_export(`,
      `${INDENT}${INDENT}service_name=service_name,`,
      `${INDENT}${INDENT}declared=${JSON.stringify(declaredExport)},`,
      `${INDENT}${INDENT}endpoint_env=${JSON.stringify(endpointEnv)},`,
      optionalEnvArgument('headers_env', headersEnv),
      `${INDENT}${INDENT}signals=${signalsLiteral},`,
      `${INDENT})`,
    ].join('\n'),
  ].join('\n');

  // A separate helper rather than one call that sets up both, because the alarm series and
  // the spans are separate decisions: an operator may want one exported and not the other,
  // and a single switch would make the choice invisible in the app's startup code.
  const metricsHelper = [
    'def metrics_export_status(service_name: str) -> ExportStatus:',
    pythonDoc(
      'Install the metric exporter that publishes the series alarms in this document ' +
        'watch, and report what happened. Call it beside `tracing_export_status`: an ' +
        'alarm over a series nothing publishes does not fail, it reports no data, which ' +
        'is the one failure mode that looks like health. When the document resolves ' +
        '`signals` without `metrics`, this reports `signal-disabled` and installs nothing, ' +
        'so a trace-only vendor is never sent a metrics request. Nothing here raises, for ' +
        'the same reason nothing in `configure_metrics` does.',
      INDENT,
    ),
    [
      `${INDENT}return configure_metrics(`,
      `${INDENT}${INDENT}service_name=service_name,`,
      `${INDENT}${INDENT}declared=${JSON.stringify(declaredExport)},`,
      `${INDENT}${INDENT}endpoint_env=${JSON.stringify(endpointEnv)},`,
      optionalEnvArgument('headers_env', headersEnv),
      `${INDENT}${INDENT}signals=${signalsLiteral},`,
      optionalEnvArgument('metrics_endpoint_env', metricsEndpointEnv),
      optionalEnvArgument('metrics_headers_env', metricsHeadersEnv),
      `${INDENT})`,
    ].join('\n'),
  ].join('\n');

  const archiveStartHelper = [
    'def start_archive(service_name: str, deployment: str = ' +
      `${JSON.stringify(defaultDeployment)}) -> archive.ArchiveStatus:`,
    pythonDoc(
      'Apply the content policy this document declared and start its evaluation archive ' +
        'writer. Call it once at startup; `start_observability` calls it for you. An ' +
        'undeclared archive, unset destination variable or unwritable spool comes back as ' +
        'a status rather than raising, and request handling is unaffected. The destination ' +
        'variable and any credentials are never echoed in the status.',
      INDENT,
    ),
    [
      `${INDENT}configure_content_policy(${`content=${contentPolicyLiteral}, `}max_chars=${contentMaxCharsLiteral})`,
      `${INDENT}return archive.configure_archive(`,
      `${INDENT}${INDENT}service_name=service_name,`,
      `${INDENT}${INDENT}project=${JSON.stringify(ir.project.name)},`,
      `${INDENT}${INDENT}deployment=deployment,`,
      `${INDENT}${INDENT}declared=${archiveKind},`,
      `${INDENT}${INDENT}uri_env=${JSON.stringify(archiveUriEnv)},`,
      `${INDENT}${INDENT}sample_rate=${archiveSampleRate},`,
      `${INDENT}${INDENT}content=${JSON.stringify(archiveContent)},`,
      `${INDENT}${INDENT}redaction=${archiveRedaction},`,
      `${INDENT}${INDENT}managed=${archiveManaged},`,
      `${INDENT}${INDENT}retention_days=${archiveRetention},`,
      `${INDENT})`,
    ].join('\n'),
  ].join('\n');

  const archiveStatusHelper = [
    'def archive_export_status() -> archive.ArchiveStatus:',
    pythonDoc(
      'Report the archive configuration, reason and counters as a status safe to log or ' +
        'expose on a health endpoint. It names the destination variable, never its value, ' +
        'and never includes span payloads or credentials. Call it at startup beside the ' +
        'other observability statuses to log why an archive stayed inactive.',
      INDENT,
    ),
    `${INDENT}return archive.archive_export_status()`,
  ].join('\n');

  const startHelper = [
    'def start_observability(service_name: str) -> dict[str, ExportStatus]:',
    pythonDoc(
      'Install the exporters and archive writer this document declared and report each ' +
        'OTLP signal status. Call once at startup, before serving; call ' +
        '`shutdown_observability` from the shutdown lifecycle so buffered spans, metrics ' +
        'and archive segments are flushed instead of lost. A signal the document excluded ' +
        'reports `signal-disabled` and installs nothing; the archive status is available ' +
        'from `archive_export_status()`.',
      INDENT,
    ),
    `${INDENT}start_archive(service_name)`,
    `${INDENT}return {`,
    `${INDENT}${INDENT}"traces": tracing_export_status(service_name),`,
    `${INDENT}${INDENT}"metrics": metrics_export_status(service_name),`,
    `${INDENT}}`,
  ].join('\n');

  const installHelper = [
    'def install_tracing(app: Any) -> Any:',
    pythonDoc(
      'Attach the HTTP tracing middleware to the FastAPI app so every request is one ' +
        'server span carrying method, route and status, with incoming W3C trace context ' +
        'honoured. Call before serving. Calling it twice leaves one middleware installed.',
      INDENT,
    ),
    `${INDENT}if getattr(app, "_aid_tracing_installed", False):`,
    `${INDENT}${INDENT}return app`,
    `${INDENT}app.add_middleware(TracingMiddleware)`,
    `${INDENT}app._aid_tracing_installed = True`,
    `${INDENT}return app`,
  ].join('\n');

  const shutdownHelper = [
    'def shutdown_observability(timeout_ms: int = 5000) -> telemetry.ShutdownStatus:',
    pythonDoc(
      'Flush and close the OTLP providers and archive writer installed by ' +
        '`start_observability`, bounded by `timeout_ms`. Call from the application ' +
        'shutdown lifecycle; safe to call more than once and when nothing was installed.',
      INDENT,
    ),
    `${INDENT}return telemetry.shutdown_observability(timeout_ms=timeout_ms)`,
  ].join('\n');

  const helpers = [
    tracingHelper,
    metricsHelper,
    archiveStartHelper,
    archiveStatusHelper,
    startHelper,
    installHelper,
    shutdownHelper,
  ].join('\n\n\n');

  const body = [
    'def generated_capabilities() -> dict[str, Any]:',
    pythonDoc(
      'The generator identity, the reconciliation of every declared capability, the ' +
        'profile and placement the app was generated under, and the target settings the ' +
        'emitted wiring honours.',
      INDENT,
    ),
    pythonStatement('return ', report, INDENT),
  ].join('\n');

  return generated(
    OBSERVABILITY_PATH,
    assemble([
      HEADER,
      pythonDoc(
        'Generated by the py-fastapi target: what this app declares, and where each ' +
          'declaration landed.',
      ),
      importFrom('typing', ['Any']),
      importBlock([
        [
          'from aid_runtime import archive, telemetry',
          importFrom('aid_runtime.telemetry', [
            'ExportStatus',
            'configure_export',
            'configure_metrics',
          ]),
          importFrom('aid_runtime.tracing', ['TracingMiddleware', 'configure_content_policy']),
        ],
      ]),
      `${body}\n\n\n${helpers}`,
    ]),
  );
}
