/**
 * `aid cost` Ã¢â‚¬â€ a cost and latency report read from the local trace sink.
 *
 * The numbers already exist. `runtimes/{python,typescript}` write one JSONL span per line
 * whenever `AID_TRACE_DIR` is set, and those spans carry the GenAI token attributes and
 * the priced `aid.cost.usd` the gateway computed. This command adds no pricing rule: it
 * reads what the runtime recorded and aggregates it.
 *
 * `--estimate` is the one exception, and it is not a second pricing implementation. It
 * lowers the spec and calls `estimateEvalCost`, the same function the IR's cost gate
 * calls, so the pre-build number and the build-time budget check cannot disagree. The
 * output says which one it is: a measured report names the directory it read, and an
 * estimate says, on its own line, that nothing in it was measured.
 *
 * Exit codes follow the CLI's taxonomy rather than "did the bill look big":
 *
 * - `2` when there is nowhere to read from (no directory, or one that does not exist), when
 *   `--since` is not a date, or when `--budget` is not a non-negative number. The
 *   invocation or the environment is wrong, so no judgement about the project has been
 *   made.
 * - `1` when a trace file exists and could not be read, or when `--budget` was given and
 *   the measured spend exceeds it. The report still prints what was readable, because a
 *   partial report is more useful than none.
 * - `0` otherwise, including for an empty directory: a report of zero spans is true, and
 *   the warning on stderr says why it is zero.
 *
 * `--budget` is a ceiling on the directory's total, not a price model: it compares the
 * runtime's recorded `aid.cost.usd` against a number the caller chose, so the CLI still
 * holds exactly one answer to "what does this cost".
 */

import { estimateEvalCost, type IR } from '@aid-framework/ir';

import type { CliContext } from '../context.js';
import type { CliDiagnostic } from '../diagnostics.js';
import { CLI_DIAGNOSTIC_CODES, cliError, cliWarning } from '../diagnostics.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from '../exit.js';
import type { CommandOutcome } from '../output.js';
import { group, outcome, usd } from '../output.js';
import { lowerSpec, readSpec } from '../pipeline.js';
import { DEFAULT_SPEC_PATH } from '../targets.js';
import type { CostSummary, ModelSpend } from '../trace.js';
import { parseSince, summariseSpans } from '../trace.js';
import { confirmTraceDir, locateTraceDir, readTraceDir, TRACE_DIR_ENV } from '../trace-dir.js';

export interface CostOptions {
  /** The directory to read; defaults to `$AID_TRACE_DIR`. */
  readonly dir: string | undefined;
  readonly since: string | undefined;
  /** A ceiling in USD for the directory's total measured spend; unset means report only. */
  readonly budget: string | undefined;
  /** Estimate per-run cost from the spec instead of reading the trace sink. */
  readonly estimate: boolean;
  /** The spec to estimate; defaults to `app/app.spec.yaml`. */
  readonly spec: string | undefined;
}

/**
 * A budget is a plain non-negative decimal. `Number('')` is `0` and `Number('0x10')` is
 * `16`, so the accepted shape is pinned here rather than left to the constructor.
 */
export function parseBudget(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^(\d+(\.\d+)?|\.\d+)$/.test(text)) return undefined;
  return Number(text);
}

function modelLines(models: readonly ModelSpend[]): string[] {
  if (models.length === 0) return [];
  const width = Math.max(...models.map((model) => model.model.length));
  const lines = ['by model:'];
  for (const model of models) {
    const unpriced = model.unpricedCalls === 0 ? '' : `  (${model.unpricedCalls} unpriced)`;
    lines.push(
      [
        `  ${model.model.padEnd(width)}`,
        `${String(model.calls).padStart(4)} calls`,
        `${group(model.inputTokens).padStart(9)} in`,
        `${group(model.outputTokens).padStart(9)} out`,
        usd(model.costUsd, 6).padStart(14),
        unpriced,
      ].join('  '),
    );
  }
  return lines;
}

function reportLines(
  summary: CostSummary,
  dir: string,
  since: string | undefined,
  budget: number | undefined,
): string[] {
  const scope = since === undefined ? '' : ` since ${since}`;
  const lines = [
    `dir: ${dir}`,
    `spans: ${group(summary.spans)} in ${group(summary.traces)} trace(s)${scope}`,
    summary.unpricedSpans === 0
      ? `cost: ${usd(summary.costUsd, 6)}`
      : `cost: ${usd(summary.costUsd, 6)} (${summary.unpricedSpans} unpriced span(s) not included)`,
    `tokens: ${group(summary.inputTokens)} input, ${group(summary.outputTokens)} output`,
  ];
  if (budget !== undefined) {
    const over = summary.costUsd - budget;
    lines.push(
      over > 0
        ? `budget: ${usd(budget, 6)} (over by ${usd(over, 6)})`
        : `budget: ${usd(budget, 6)} (within)`,
    );
  }
  if (summary.latency !== undefined) {
    lines.push(
      `latency: p50 ${group(summary.latency.p50)}ms, p95 ${group(summary.latency.p95)}ms over ${group(summary.latency.samples)} model call(s)`,
    );
  }
  if (summary.errors > 0) lines.push(`errors: ${group(summary.errors)} span(s)`);
  lines.push(...modelLines(summary.models));
  return lines;
}

/** One eval's pre-build estimate, shaped for both the table and the `--json` document. */
interface EstimateRow {
  readonly id: string;
  readonly target: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cost?: number;
  readonly budget?: number;
  readonly models: readonly string[];
  readonly retrieves: readonly string[];
  /** Models or knowledge bases on the path that the catalog cannot price. */
  readonly unpriced: readonly string[];
  /** True when the target has no priced path at all (an agent, or a prompt-only target). */
  readonly unestimated: boolean;
}

function estimateRows(ir: IR): EstimateRow[] {
  return ir.evals.map((evalShape) => {
    const estimate = estimateEvalCost(ir, evalShape);
    const unpriced = [
      ...estimate.models.filter((model) => model.cost === undefined).map((model) => model.model),
      ...estimate.retrieves
        .filter((retrieve) => retrieve.unitCost === undefined)
        .map((retrieve) => `knowledge base "${retrieve.knowledgeBase}"`),
    ];
    // An empty path makes `every` vacuously true, so the estimator returns `cost: 0` for a
    // target it priced nothing on -- an `agent:` eval, whose spend is bounded by
    // `maxCostBudget` rather than by a prompt template. Zero and "we did not price it" are
    // different answers, and only one of them is safe in a budget conversation, so the
    // report drops the zero rather than printing `$0.00`.
    const unestimated = estimate.models.length === 0 && estimate.retrieves.length === 0;
    const cost = unestimated ? undefined : estimate.cost;
    return {
      id: evalShape.id,
      target: evalShape.target.qualified,
      inputTokens: estimate.inputTokens,
      outputTokens: estimate.outputTokens,
      ...(cost === undefined ? {} : { cost }),
      ...(estimate.budget === undefined ? {} : { budget: estimate.budget }),
      models: estimate.models.map((model) => model.model),
      retrieves: estimate.retrieves.map((retrieve) => retrieve.knowledgeBase),
      unpriced,
      unestimated,
    };
  });
}

function estimateText(specPath: string, rows: readonly EstimateRow[]): string[] {
  if (rows.length === 0) {
    return [`spec: ${specPath}`, 'estimate: nothing to price, the document declares no evals', ''];
  }
  const header = ['eval', 'target', 'input', 'output', 'per run', 'per 1,000', 'budget'];
  const body = rows.map((row) => [
    row.id,
    row.target,
    group(row.inputTokens),
    group(row.outputTokens),
    row.cost === undefined ? '-' : usd(row.cost, 6),
    row.cost === undefined ? '-' : usd(row.cost * 1000, 2),
    row.budget === undefined ? '-' : usd(row.budget, 6),
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...body.map((cells) => cells[column]?.length ?? 0)),
  );
  const line = (cells: readonly string[]) =>
    `  ${cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd()}`;

  return [
    `spec: ${specPath}`,
    'estimate: per run, from the committed catalog; nothing below is measured',
    '',
    line(header),
    ...body.map(line),
  ];
}

/**
 * The pre-build half of `aid cost`.
 *
 * It refuses the trace flags rather than ignoring them: `--since` filters measured spans
 * and `--budget` is a ceiling on measured spend, so pairing either with an estimate would
 * produce a number that looks like a measurement of something nobody measured.
 */
function estimateCost(context: CliContext, options: CostOptions): CommandOutcome {
  const command = 'cost';

  if (options.dir !== undefined || options.since !== undefined || options.budget !== undefined) {
    const message =
      '--estimate reads the spec, so it cannot be combined with a trace directory, --since or --budget.';
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      diagnostics: [
        cliError({
          code: CLI_DIAGNOSTIC_CODES.costEstimateFlags,
          message,
          hint: 'Run `aid cost --estimate --spec <file>` for the estimate, or drop --estimate to read the trace sink.',
        }),
      ],
      text: `aid: ${message}\n`,
    });
  }

  const specPath = options.spec ?? DEFAULT_SPEC_PATH;
  const read = readSpec(context, specPath);
  if (!read.ok) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { spec: specPath, estimated: true },
      diagnostics: read.diagnostics,
    });
  }

  const lowered = lowerSpec(read.text, specPath);
  if (!lowered.ok) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { spec: specPath, estimated: true },
      diagnostics: lowered.diagnostics,
      text: `${specPath}: not estimable, the build refuses it\n`,
    });
  }

  const rows = estimateRows(lowered.ir);
  const diagnostics: CliDiagnostic[] = [];

  if (rows.length === 0) {
    diagnostics.push(
      cliWarning({
        code: CLI_DIAGNOSTIC_CODES.costEstimateEmpty,
        message: `no evals in "${specPath}", so there is no target to price per run.`,
        hint: 'Add an eval targeting the pipeline you want priced; the estimate reuses the targets the cost gate already prices.',
      }),
    );
  }

  const unpriced = rows.filter((row) => row.unpriced.length > 0);
  if (unpriced.length > 0) {
    diagnostics.push(
      cliWarning({
        code: CLI_DIAGNOSTIC_CODES.costEstimateUnpriced,
        message: `${unpriced.length} eval(s) cannot be priced: ${unpriced
          .map((row) => `"${row.id}" (${row.unpriced.join(', ')})`)
          .join('; ')}.`,
        hint: 'Add the model to src/catalog/models.json, set models.<alias>.costProfile, or price the knowledge base under knowledgeBases in the same catalog. An unpriced path is shown as a dash rather than as zero.',
      }),
    );
  }

  const notes: string[] = [];
  if (rows.some((row) => row.unestimated)) {
    notes.push(
      'note: a target with no model on its static path -- an agent, for instance -- has no per-run estimate; its spend is bounded by maxCostBudget at run time.',
    );
  }
  const text = [
    ...estimateText(specPath, rows),
    ...(notes.length === 0 ? [] : ['', ...notes]),
  ].join('\n');

  return outcome({
    command,
    exitCode: EXIT_OK,
    fields: {
      spec: specPath,
      estimated: true,
      evals: rows.map((row) => ({
        eval: row.id,
        target: row.target,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        ...(row.cost === undefined ? {} : { costPerRun: row.cost }),
        ...(row.cost === undefined ? {} : { costPerThousandRuns: row.cost * 1000 }),
        ...(row.budget === undefined ? {} : { budget: row.budget }),
        models: row.models,
        retrieves: row.retrieves,
        unpriced: row.unpriced,
        unestimated: row.unestimated,
      })),
    },
    diagnostics,
    text,
  });
}

export function cost(context: CliContext, options: CostOptions): CommandOutcome {
  const command = 'cost';

  if (options.estimate) return estimateCost(context, options);

  const located = locateTraceDir(context, options.dir, command);
  if (located.kind === 'refused') return located.outcome;
  const shown = located.shown;

  let since: string | undefined;
  if (options.since !== undefined) {
    since = parseSince(options.since);
    if (since === undefined) {
      return outcome({
        command,
        exitCode: EXIT_USAGE,
        diagnostics: [
          cliError({
            code: CLI_DIAGNOSTIC_CODES.traceSinceInvalid,
            message: `--since "${options.since}" is not a date.`,
            hint: 'Use YYYY-MM-DD (UTC midnight) or an ISO 8601 instant with an offset, such as 2026-10-01T12:00:00Z.',
          }),
        ],
        text: `aid: --since "${options.since}" is not a date.\n`,
      });
    }
  }

  const confirmed = confirmTraceDir(located, command);
  if (confirmed.kind === 'refused') return confirmed.outcome;

  let budget: number | undefined;
  if (options.budget !== undefined) {
    budget = parseBudget(options.budget);
    if (budget === undefined) {
      return outcome({
        command,
        exitCode: EXIT_USAGE,
        diagnostics: [
          cliError({
            code: CLI_DIAGNOSTIC_CODES.costBudgetInvalid,
            message: `--budget "${options.budget}" is not a non-negative amount in USD.`,
            hint: 'Use a decimal amount, such as 0.25 or 5. The value is compared against the cost the runtime recorded.',
          }),
        ],
        text: `aid: --budget "${options.budget}" is not a non-negative amount in USD.\n`,
      });
    }
  }

  const diagnostics: CliDiagnostic[] = [];
  const {
    files: names,
    spans: all,
    skipped,
    unreadable,
    unverified,
  } = readTraceDir(confirmed.absolute);

  if (unreadable > 0) {
    diagnostics.push(
      cliError({
        code: CLI_DIAGNOSTIC_CODES.traceUnreadable,
        message: `could not read ${unreadable} trace file(s) in "${shown}": the report covers only the files that were readable.`,
        hint: 'Check the file permissions, or move the unreadable file out of the directory.',
      }),
    );
  }
  if (unverified.length > 0) {
    diagnostics.push(
      cliWarning({
        code: CLI_DIAGNOSTIC_CODES.traceArchiveUnverified,
        message: `${unverified.length} legacy trace file(s) in "${shown}" have no archive manifest and were read without checksum verification.`,
        hint: 'Archive segments pulled with `aid trace pull` carry manifests; legacy flat JSONL files remain readable but are not checksum-verified.',
      }),
    );
  }

  if (skipped > 0) {
    diagnostics.push(
      cliWarning({
        code: CLI_DIAGNOSTIC_CODES.traceMalformed,
        message: `skipped ${skipped} line(s) in "${shown}" that are not complete span records.`,
        hint: 'A trace file is appended to while it is read, so a truncated last line is normal; a large count is not.',
      }),
    );
  }

  if (names.length === 0) {
    diagnostics.push(
      cliWarning({
        code: CLI_DIAGNOSTIC_CODES.traceEmpty,
        message: `no trace files in "${shown}".`,
        hint: `The runtime writes one when ${TRACE_DIR_ENV} is set and a model call runs; check that this is the directory it names.`,
      }),
    );
  }

  const summary = summariseSpans(all, since === undefined ? {} : { since });

  let budgetExceeded = false;
  if (budget !== undefined && summary.costUsd > budget) {
    budgetExceeded = true;
    const unpriced =
      summary.unpricedSpans === 0
        ? ''
        : ` ${summary.unpricedSpans} span(s) recorded no cost, so the total is a lower bound.`;
    diagnostics.push(
      cliError({
        code: CLI_DIAGNOSTIC_CODES.costOverBudget,
        message: `cost ${usd(summary.costUsd, 6)} exceeds the --budget ceiling ${usd(budget, 6)} by ${usd(summary.costUsd - budget, 6)}.`,
        hint: `The report above names the model that spent it.${unpriced}`,
      }),
    );
  }

  const exitCode = unreadable > 0 || budgetExceeded ? EXIT_FAILURE : EXIT_OK;

  return outcome({
    command,
    exitCode,
    fields: {
      dir: shown,
      ...(since === undefined ? {} : { since }),
      files: names.length,
      spans: summary.spans,
      traces: summary.traces,
      errors: summary.errors,
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      costUsd: summary.costUsd,
      unpricedSpans: summary.unpricedSpans,
      ...(budget === undefined ? {} : { budgetUsd: budget, overBudget: budgetExceeded }),
      ...(summary.latency === undefined
        ? {}
        : { latencyMs: { p50: summary.latency.p50, p95: summary.latency.p95 } }),
      models: summary.models,
    },
    diagnostics,
    text: reportLines(summary, shown, since, budget).join('\n'),
  });
}
