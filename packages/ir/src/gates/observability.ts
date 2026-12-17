/**
 * Observability — the two gates that make a declared trace and a declared eval mean
 * something.
 *
 * `export: otlp` is a promise about where spans go, so it has to agree with `trace`: a
 * document that turns tracing off and still declares an export has promised a stream it
 * has switched off, and resolving that contradiction silently in either direction is
 * exactly the approximation AID refuses. The enterprise profile raises the same question
 * from the other side. Its audit-sink requirement is only answerable if the run records
 * something, so an enterprise deployment whose spans stay in the process cannot produce
 * the trail the profile promises. Both checks are scoped to spec 0.27 and above, because
 * a 0.26 document has no `observability` key to satisfy them with.
 *
 * The trajectory gate covers the two things a 0.27 document can say about a run that part
 * of this build cannot honour, and it refuses each with its own reason. An `agent:` target
 * needs a generator that runs an agent offline and reports the calls it made, so it is
 * refused unless every targeted generator declares `agent-evals` -- a target is judged by
 * what it declares, and `agents` alone is not that promise. A `tool-trace` metric compares
 * tool calls, which a prompt or pipeline target never returns, so declaring one there
 * promises a score that will never be produced. `cost` and `latency` are
 * *not* refused, because both are measured: the runner carries the spend and the wall time
 * of each case, so a ceiling is scored like any other metric rather than estimated, and
 * each also carries a second meaning this build honours -- a `cost` ceiling becomes the
 * eval's `costBudget` for the cost gate, and a `latency` ceiling reaches the deploy plan as
 * `latencyBudgetP95Ms`. Refusing the rest here rather than in codegen is the point --
 * `aid validate` says it before a generator is ever entered.
 */

import { ALERTS_MIN_VERSION, specVersionAtLeast } from '@aid-framework/spec';
import { sensitiveNames } from '../build.js';
import { resolveRequiredCapability } from '../capabilities.js';
import { IR_DIAGNOSTIC_CODES, type IrDiagnostic } from '../diagnostics.js';
import { type FeedbackSignalShape, type IR, isArchiveKind, isLatencyMetric } from '../shapes.js';
import { type GateOptions, type GateResult, NO_SUPPRESSIONS, reporter } from './contract.js';

/** The spec version that first let a document state where its spans go. */
export const OBSERVABILITY_MIN_VERSION = '0.27';

/** The spec version that first let a document declare a feedback intake. */
export const FEEDBACK_MIN_VERSION = '0.28';

/** The spec version that first let a document declare content policy and an archive. */
export const CONTENT_ARCHIVE_MIN_VERSION = '0.41';

const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const MANAGED_KIND_CLOUD: Readonly<Record<string, 'aws' | 'gcp'>> = { s3: 'aws', gcs: 'gcp' };

export function observabilityExportGate(ir: IR, options: GateOptions): GateResult {
  const diagnostics: IrDiagnostic[] = [];
  const report = reporter(options);
  if (!specVersionAtLeast(ir.specVersion, OBSERVABILITY_MIN_VERSION)) {
    return { diagnostics, suppressed: NO_SUPPRESSIONS };
  }

  const observability = ir.observability;
  const exportsOtlp = observability.export === 'otlp';
  const signals = observability.signals;

  if (!exportsOtlp) {
    for (const field of ['headersEnv', 'metricsEndpointEnv', 'metricsHeadersEnv'] as const) {
      if (observability[field] === undefined) continue;
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.exportHeadersWithoutOtlp,
          message: `the observability gate rejected \`observability.${field}\`: OTLP header and metrics endpoint configuration only applies to \`export: otlp\`, so it would never be read`,
          path: ['observability', field],
          hint: 'set `export: otlp` with `endpointEnv` to send telemetry, or remove the OTLP transport field',
        }),
      );
    }
    if (signals !== undefined) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.exportSignals,
          message:
            'the observability gate rejected `observability.signals`: a signal selection only applies to `export: otlp`, so declaring it while spans stay in-process selects nothing',
          path: ['observability', 'signals'],
          hint: 'set `export: otlp` with `endpointEnv`, or remove `signals` to keep the default in-process behavior',
        }),
      );
    }
  }

  if (exportsOtlp && signals !== undefined) {
    if (signals.length === 0) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.exportSignals,
          message:
            'the observability gate rejected `observability.signals`: an empty selection exports nothing, so `export: otlp` would install no exporter',
          path: ['observability', 'signals'],
          hint: 'include `traces`, `metrics`, or both; omit `signals` to keep the pre-0.41 default of both',
        }),
      );
    } else if (ir.profile === 'enterprise' && !signals.includes('traces')) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.exportSignals,
          message:
            'the observability gate rejected `observability.signals`: profile enterprise promises an audit trail of spans, but `traces` is not selected',
          path: ['observability', 'signals'],
          hint: 'include `traces` in `signals`; metrics may still be sent to a separate endpoint with `metricsEndpointEnv`',
        }),
      );
    }
  }

  if (exportsOtlp && !observability.trace) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.observabilityExport,
        message:
          'the observability gate rejected this document: it declares `export: otlp` while `trace` is false, so there is nothing to export',
        path: ['observability', 'export'],
        hint: 'set `trace: true` to record the spans you are exporting, or `export: none` to keep them in the process',
      }),
    );
  }

  if (ir.profile === 'enterprise' && !exportsOtlp) {
    const declared = observability.export === undefined ? 'nothing' : `\`${observability.export}\``;
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.observabilityExport,
        message: `the observability gate rejected this deployment: profile enterprise promises an audit trail, but observability exports ${declared}, so every span stays inside the process`,
        path: ['observability', 'export'],
        hint: 'add `observability: { trace: true, export: otlp, endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT }`; the variable holds the collector address, and the py-fastapi target emits `tracing_export_status()` for your entrypoint to call at startup',
      }),
    );
  }

  collectContentAndArchiveDiagnostics(ir, report, diagnostics);

  return { diagnostics, suppressed: NO_SUPPRESSIONS };
}

/**
 * Content policy and the evaluation archive lane (spec 0.41). The archive is a declared
 * destination like OTLP, so every contradictory combination gets its own reason:
 *
 *   - recording payload content or archiving traces while `trace` is false promises data
 *     nothing records;
 *   - an archive kind outside the closed set, or a `uriEnv` that is not an environment
 *     variable name, cannot name a readable destination;
 *   - `managed: true` is only meaningful for a cloud object kind the infrastructure backend
 *     can provision and grant; a filesystem, Azure or Kubernetes target has no bucket to
 *     create;
 *   - `retentionDays` without `managed: true` is an unenforced promise;
 *   - an enterprise archive that captures redacted content needs a non-empty redaction set
 *     as proof that something was withheld.
 *
 * The scheme/kind check (a `file://` URI under `kind: s3`) depends on the operator's
 * environment value, which the spec never holds; it is enforced when the runtime or CLI
 * reads the destination.
 */
function collectContentAndArchiveDiagnostics(
  ir: IR,
  report: ReturnType<typeof reporter>,
  diagnostics: IrDiagnostic[],
): void {
  if (!specVersionAtLeast(ir.specVersion, CONTENT_ARCHIVE_MIN_VERSION)) return;
  const observability = ir.observability;
  const { archive } = observability;

  if (observability.content === 'redacted' && !observability.trace) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.traceContentOff,
        message:
          'the observability gate rejected `observability.content`: payload capture is declared while `trace` is false, so nothing can record it',
        path: ['observability', 'content'],
        hint: 'set `trace: true` to record spans with redacted content, or remove `content`',
      }),
    );
  }

  if (archive === undefined) return;

  if (!observability.trace) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.archiveTraceOff,
        message:
          'the archive gate rejected `observability.archive`: an archive destination is declared while `trace` is false, so no spans would ever be written to it',
        path: ['observability', 'archive'],
        hint: 'set `trace: true` to record spans for the archive, or remove the archive block',
      }),
    );
  }

  if (!isArchiveKind(archive.kind) || !ENV_NAME_PATTERN.test(archive.uriEnv)) {
    const problem = !isArchiveKind(archive.kind)
      ? `kind "${archive.kind}" is not one of filesystem, s3, gcs or azure-blob`
      : `uriEnv "${archive.uriEnv}" is not an environment variable name`;
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.archiveKindUri,
        message: `the archive gate rejected \`observability.archive\`: ${problem}`,
        path: ['observability', 'archive', isArchiveKind(archive.kind) ? 'uriEnv' : 'kind'],
        hint: 'use one of filesystem, s3, gcs or azure-blob, and name the destination with an UPPER_SNAKE_CASE environment variable such as AID_TRACE_ARCHIVE_URI',
      }),
    );
  }

  if (archive.managed === true) {
    const expectedCloud = MANAGED_KIND_CLOUD[archive.kind];
    const mismatchedClouds = ir.deployments
      .filter((deployment) => deployment.cloud !== undefined && deployment.cloud !== expectedCloud)
      .map((deployment) => `${deployment.id}=${deployment.cloud}`);
    const kubernetes = ir.deployments.some((deployment) => deployment.target === 'kubernetes');
    let problem: string | undefined;
    if (!isArchiveKind(archive.kind) || expectedCloud === undefined) {
      problem = `managed archives are only supported for s3 and gcs, not "${archive.kind}"`;
    } else if (kubernetes) {
      problem = 'managed archives are not supported for a kubernetes deployment in this version';
    } else if (mismatchedClouds.length > 0) {
      problem = `an "${archive.kind}" archive must live in ${expectedCloud}, but this document places ${mismatchedClouds.join(', ')}`;
    }
    if (problem !== undefined) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.archiveManagedUnsupported,
          message: `the archive gate rejected \`observability.archive.managed\`: ${problem}`,
          path: ['observability', 'archive', 'managed'],
          hint: 'drop `managed` and supply the bucket or mounted directory yourself, or use a supported cloud target matching the archive kind',
        }),
      );
    }
  }

  if (archive.retentionDays !== undefined && archive.managed !== true) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.archiveRetentionUnmanaged,
        message:
          'the archive gate rejected `observability.archive.retentionDays`: a retention window is only enforced when AID provisions the bucket, so without `managed: true` it would be an unenforced promise',
        path: ['observability', 'archive', 'retentionDays'],
        hint: 'configure a bucket lifecycle rule or share policy, or set `managed: true`',
      }),
    );
  }

  if (
    observability.content === 'redacted' &&
    ir.profile === 'enterprise' &&
    observability.redact.length === 0
  ) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.archiveContentUnredacted,
        message:
          'the archive gate rejected `observability.content`: profile enterprise captures redacted content into an archive, but the redaction set is empty, so nothing would be withheld',
        path: ['observability', 'archive'],
        hint: 'declare `observability.redact` with the fields to withhold, or record metadata only',
      }),
    );
  }
}

/**
 * What each 0.31 trajectory metric reads off a run, phrased as the quantity it scores.
 *
 * `tool-trace` is deliberately absent: its refusal predates these three and names what it
 * compares ("tool calls") in its own message, which a release has already quoted.
 */
const RUN_QUANTITY: Readonly<Record<string, string>> = {
  'step-count': 'how many model calls a run took',
  'forbidden-tool': 'the tools a run reached for',
  'approval-respected': 'the pauses a run took and the decisions it was given',
};

export function evalTrajectoryGate(ir: IR, options: GateOptions): GateResult {
  const diagnostics: IrDiagnostic[] = [];
  const report = reporter(options);

  // Only a target that generates an offline agent evaluator can report the calls a case
  // made, so an `agent:` eval is refused unless every targeted generator declares
  // `agent-evals`. Same shape as the deploy gate: a target is judged by what it declares,
  // and `agents` alone is not the promise -- a target can emit the agent loop without
  // emitting anything that runs one offline.
  const unable = ir.project.targets.filter((target) => {
    const declared = options.targetCapabilities[target] ?? [];
    return !declared.some((entry) => resolveRequiredCapability(entry) === 'agent-evals');
  });
  const able = ir.project.targets.filter((target) => !unable.includes(target));

  for (const evalShape of ir.evals) {
    const target = evalShape.target;

    if (target.kind === 'agent') {
      if (unable.length > 0) {
        diagnostics.push(
          report.error({
            code: IR_DIAGNOSTIC_CODES.evalTrajectory,
            message: `the trajectory gate rejected "${evalShape.id}": target "${target.qualified}" runs an agent, and ${unable.map((name) => `"${name}"`).join(', ')} ${unable.length === 1 ? 'does' : 'do'} not declare the "agent-evals" capability`,
            path: ['evals', evalShape.id, 'target'],
            hint: `target a generator that emits an offline agent evaluator (${able.join(', ') || 'none in this build'}), or drop the eval`,
          }),
        );
      }
      continue;
    }

    evalShape.metrics.forEach((metric, index) => {
      if (metric.kind !== 'tool-trace') {
        // The 0.31 trajectory metrics read the same run `tool-trace` reads, so a target that
        // cannot report a trajectory cannot measure any of them either. Each message names
        // the quantity, because "no trajectory" is true of four metrics that ask four
        // different questions.
        const reads = RUN_QUANTITY[metric.kind];
        if (reads === undefined) return;
        diagnostics.push(
          report.error({
            code: IR_DIAGNOSTIC_CODES.evalTrajectory,
            message: `the trajectory gate rejected "${evalShape.id}": metric ${index} scores ${reads}, which only a run has, and "${target.qualified}" returns a response`,
            path: ['evals', evalShape.id, 'metrics', index],
            hint: `a prompt or pipeline target returns one response, so it has no run to score: use \`target: agent:<id>\`, or score the response with exact, contains, json-schema, cost, latency or assert`,
          }),
        );
        return;
      }
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.evalTrajectory,
          message: `the trajectory gate rejected "${evalShape.id}": metric ${index} compares tool calls, and "${target.qualified}" returns a response with no tool calls to compare`,
          path: ['evals', evalShape.id, 'metrics', index],
          hint: `a prompt or pipeline target returns one response, so it has no trajectory: score the calls an agent makes with \`target: agent:<id>\`, or score the response with exact, contains, json-schema, llm-judge or assert`,
        }),
      );
    });
  }
  return { diagnostics, suppressed: NO_SUPPRESSIONS };
}

/**
 * The feedback gate — what a declared signal may store.
 *
 * Feedback is the one place this framework tells a user to send real user text back into
 * the app, so it is the one place where "we keep what they told us" has to be answerable
 * from the document. Two things are unanswerable as written and each gets its own reason:
 *
 *   - a persistent store with no `retentionDays` keeps whatever it is given forever. A
 *     spec may say that, but it may not say it by omission, so the absence is the refusal.
 *   - a `correction` is free text. Once it is stored, any field the spec itself marks
 *     sensitive and does not name in `pii.redact` is stored in the clear, which is the
 *     same under-covering the trace gate refuses for spans.
 *
 * A `thumbs` vote and an `escalation` outcome carry no prose, so neither pulls in the
 * redaction rule: refusing them would make the honest, minimal signal the expensive one.
 * Both checks are scoped to spec 0.28 and above, because a 0.27 document has no
 * `feedback` key to satisfy them with.
 */
export function feedbackPiiGate(ir: IR, options: GateOptions): GateResult {
  const diagnostics: IrDiagnostic[] = [];
  const report = reporter(options);
  if (!specVersionAtLeast(ir.specVersion, FEEDBACK_MIN_VERSION)) {
    return { diagnostics, suppressed: NO_SUPPRESSIONS };
  }
  const feedback = ir.observability.feedback;
  if (feedback === undefined) return { diagnostics, suppressed: NO_SUPPRESSIONS };

  if (feedback.persistent === true && feedback.retentionDays === undefined) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.feedbackPii,
        message:
          'the feedback gate rejected this document: the feedback store is declared persistent with no retentionDays, so every signal it receives is kept indefinitely',
        path: ['observability', 'feedback', 'retentionDays'],
        hint: 'set a retentionDays limit, or `persistent: false` to keep feedback for the request only',
      }),
    );
  }

  const storesText =
    feedback.persistent === true &&
    (feedback.retentionDays === undefined || feedback.retentionDays > 0);
  if (!storesText) return { diagnostics, suppressed: NO_SUPPRESSIONS };

  const textSignals = feedback.signals.filter((signal) => carriesText(signal));
  if (textSignals.length === 0) return { diagnostics, suppressed: NO_SUPPRESSIONS };

  const sensitive = sensitiveNames(ir);
  const missing = sensitive.filter((name) => !feedback.redact.includes(name));
  if (missing.length === 0) return { diagnostics, suppressed: NO_SUPPRESSIONS };

  const names = textSignals.map((signal) => `"${signal.id}"`).join(', ');
  diagnostics.push(
    report.error({
      code: IR_DIAGNOSTIC_CODES.feedbackPii,
      message: `the feedback gate rejected this document: signal ${names} stores free text under pii.redact entries that do not cover ${missing.join(', ')}, and the store is declared as persistent`,
      path: ['observability', 'feedback', 'pii', 'redact'],
      hint: `add ${missing.join(', ')} to observability.feedback.pii.redact, or take the text signal out of the persistent store`,
    }),
  );
  return { diagnostics, suppressed: NO_SUPPRESSIONS };
}

/** The only declared kind that records prose rather than an outcome. */
function carriesText(signal: FeedbackSignalShape): boolean {
  return signal.kind === 'correction';
}

/**
 * The alerts gate — why an alarm that can never fire is refused.
 *
 * An alarm over a series nothing produces does not fail loudly; it sits in "no data",
 * and no data reads as healthy on the dashboard someone trusts. So each of the four
 * ways a declared alert can be permanently silent gets its own reason and its own fix:
 *
 *   - **No export.** The generated app is the producer: `observability.export` is the
 *     switch that installs the exporter, so a document whose spans stay in the process has
 *     no producer at all and the alarms would watch a stream that never leaves. This is the
 *     check that makes the rest meaningful, and it is why `export: otlp` is the price of an
 *     alarm.
 *   - **A target that records nothing.** Exporting is necessary but not sufficient: a
 *     target whose manifest lacks the `metrics` capability publishes no series, so the
 *     alarm would watch a series nothing writes. Refused per series, because the diagnostic
 *     has to name the metric and the alert a reader will change.
 *   - **An aggregate that cannot read its metric.** A percentile interprets a latency
 *     series and nothing else; `sum` of a p95 is a number with no definition. The gate
 *     refuses the crossing rather than emitting a threshold nobody can justify.
 *   - **A source that names nothing.** An alarm scoped to an agent or eval that the
 *     document does not declare watches a labelled series that will never carry that
 *     label, which is the same silence as the first case with a narrower cause.
 *
 * Guardrail rate and approval latency are not refused here because they are not
 * expressible: the schema's `metric` enum is closed to the four series the derivation
 * backs. A closed enum says "not supported" once, in the reference, instead of refusing
 * the same speculative declaration in every document that tries it.
 *
 * Scoped to spec 0.30 and above, because no earlier document has an `alerts` key.
 */
export function alertsGate(ir: IR, options: GateOptions): GateResult {
  const diagnostics: IrDiagnostic[] = [];
  const report = reporter(options);
  if (!specVersionAtLeast(ir.specVersion, ALERTS_MIN_VERSION)) {
    return { diagnostics, suppressed: NO_SUPPRESSIONS };
  }
  const alerts = ir.observability.alerts;
  if (alerts === undefined || alerts.length === 0) {
    return { diagnostics, suppressed: NO_SUPPRESSIONS };
  }

  if (ir.observability.export !== 'otlp') {
    const declared =
      ir.observability.export === undefined ? 'nothing' : `\`${ir.observability.export}\``;
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.alertsUnexported,
        message: `the alerts gate rejected this document: ${alerts.length} alert(s) are declared, but observability exports ${declared}, so no collector derives the series they watch and every alarm would report no data forever`,
        path: ['observability', 'alerts'],
        hint: 'add `export: otlp` and `endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT` so the generated app publishes the series, or remove the alerts block',
      }),
    );
    return { diagnostics, suppressed: NO_SUPPRESSIONS };
  }

  const signals = ir.observability.signals ?? ['traces', 'metrics'];
  if (!signals.includes('metrics')) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.exportSignals,
        message: `the alerts gate rejected this document: ${alerts.length} alert(s) are declared, but observability.signals excludes metrics, so no collector receives the series they watch and every alarm would report no data forever`,
        path: ['observability', 'signals'],
        hint: 'include `metrics` in `signals` and name a metrics-capable endpoint with `metricsEndpointEnv` if traces go to a trace-only backend, or remove the alerts block',
      }),
    );
    return { diagnostics, suppressed: NO_SUPPRESSIONS };
  }

  const agentIds = new Set(ir.agents.map((agent) => agent.id));
  const evalIds = new Set(ir.evals.map((evalShape) => evalShape.id));

  const silentTargets = ir.project.targets.filter((target) => {
    const declared = options.targetCapabilities[target] ?? [];
    return !declared.some((entry) => resolveRequiredCapability(entry) === 'metrics');
  });

  for (const alert of alerts) {
    const base = ['observability', 'alerts', alert.id];
    const latency = isLatencyMetric(alert.metric);

    if (silentTargets.length > 0) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.alertsUnproduced,
          message: `the alerts gate rejected "${alert.id}": metric "${alert.metric}" has no recording point in this build, so the alarm would watch a series nothing writes and report no data forever`,
          path: [...base, 'metric'],
          hint: `generate for a target that records this series. py-fastapi and ts-vercel publish all four when \`export: otlp\` is declared and the exporter is enabled (\`aid-runtime-python[otlp]\` on Python); a target whose manifest lacks the \`metrics\` capability records none (${silentTargets.join(', ')})`,
        }),
      );
    }

    if (latency !== (alert.aggregate === 'p95')) {
      const fix = latency
        ? `use \`aggregate: p95\`, because "${alert.metric}" is a percentile series and no other reduction interprets it`
        : `use \`sum\`, \`average\` or \`max\`, because "${alert.metric}" is a quantity and a percentile of it has no definition`;
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.alertsAggregate,
          message: `the alerts gate rejected "${alert.id}": \`aggregate: ${alert.aggregate}\` cannot interpret metric "${alert.metric}"`,
          path: [...base, 'aggregate'],
          hint: fix,
        }),
      );
    }

    if (alert.source !== undefined && !agentIds.has(alert.source) && !evalIds.has(alert.source)) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.alertsSource,
          message: `the alerts gate rejected "${alert.id}": source "${alert.source}" names no agent or eval in this document, so the series it watches never carries that label`,
          path: [...base, 'source'],
          hint: 'name a declared agent or eval id, or omit `source` to watch the whole environment',
        }),
      );
    }
  }

  return { diagnostics, suppressed: NO_SUPPRESSIONS };
}
