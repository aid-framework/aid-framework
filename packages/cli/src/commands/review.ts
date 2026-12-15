/**
 * `aid review` — the review pack for one service: what the build proved, what only the
 * platform owner can confirm, and optionally what post-deploy evidence shows.
 *
 * The framework's delivery story ends at a document. `aid validate` proves the document is
 * buildable, and the profile gate proves an enterprise spec *declares* its controls. Neither
 * can take the next step: no build opens a connection to an identity provider, inspects a
 * VPC, or asks whether the named approvers are real people. A reviewer handed "the gates
 * passed" will reasonably assume they did.
 *
 * So this command prints the split rather than a verdict. It re-uses the same read and
 * lower pipeline `aid validate` uses, adds no gate of its own, and refuses the same specs --
 * a review pack for a spec the build rejects would itemise controls the build never reached.
 * What it adds is the second list: every declaration the spec makes that survives the build
 * as a claim, with the exact path a reviewer has to go and confirm.
 *
 * `--evidence <file>` accepts a post-deploy evidence file and matches it against that
 * second list. Each entry says whether a machine verified the deployed value or an operator
 * attested to it; the command refuses an entry that does not match what the spec declared,
 * one that names a path the spec never declared, and any declared control left unevidenced.
 * The three verdicts stay distinct in the output: **build-proved** by `aid validate`,
 * **machine-verified** by an observed check, and **operator-attested** by a named person.
 *
 * It reads files and nothing else, so it runs in CI and produces the same pack every time.
 * A pack is a starting point for a review, never a substitute for one.
 */

import { readFileSync } from 'node:fs';
import type { DeploymentShape, IR } from '@aid-framework/ir';
import { countBySeverity, errorDiagnostic } from '@aid-framework/spec';
import { parse as parseYaml } from 'yaml';

import type { CliContext } from '../context.js';
import type { CliDiagnostic } from '../diagnostics.js';
import { CLI_DIAGNOSTIC_CODES, cliError } from '../diagnostics.js';
import { EXIT_FAILURE, EXIT_OK } from '../exit.js';
import type { CommandOutcome } from '../output.js';
import { outcome } from '../output.js';
import { absolutePath, repoPath } from '../paths.js';
import { lowerSpec, readSpec } from '../pipeline.js';
import { DEFAULT_SPEC_PATH } from '../targets.js';

export interface ReviewOptions {
  readonly spec: string | undefined;
  readonly evidence?: string | undefined;
}

/** One thing the spec claims and the build cannot check. */
export interface UnverifiedControl {
  readonly control: string;
  readonly declared: string;
  readonly path: string;
}

const EVIDENCE_METHODS = ['machine-verified', 'operator-attested'] as const;
type EvidenceMethod = (typeof EVIDENCE_METHODS)[number];

export interface EvidenceEntry {
  readonly path: string;
  readonly method: EvidenceMethod;
  readonly observed: string;
  readonly by?: string;
  readonly source?: string;
  readonly checkedAt?: string;
}

export interface EvidenceDocument {
  readonly version: 1;
  readonly deployment?: string;
  readonly entries: readonly EvidenceEntry[];
}

export interface EvidenceCheck {
  readonly path: string;
  readonly control: string;
  readonly declared: string;
  readonly status: 'matched' | 'mismatch' | 'missing';
  readonly method?: EvidenceMethod;
  readonly observed?: string;
  readonly by?: string;
  readonly source?: string;
  readonly checkedAt?: string;
}

const EVIDENCE_KEYS = new Set(['version', 'deployment', 'entries']);
const ENTRY_KEYS = new Set(['path', 'method', 'observed', 'by', 'source', 'checkedAt']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function evidenceError(
  code: string,
  message: string,
  file: string,
  path: readonly (string | number)[] = [],
  hint?: string,
): CliDiagnostic {
  return errorDiagnostic({
    code,
    message,
    path: [...path],
    ...(hint === undefined ? {} : { hint }),
    ...{ file },
  });
}

function parseEvidence(
  text: string,
  file: string,
): { readonly document?: EvidenceDocument; readonly diagnostics: readonly CliDiagnostic[] } {
  const diagnostics: CliDiagnostic[] = [];
  const fail = (
    code: string,
    message: string,
    path: readonly (string | number)[] = [],
    hint?: string,
  ) => {
    diagnostics.push(evidenceError(code, message, file, path, hint));
  };
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    diagnostics.push(
      evidenceError(
        CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
        `the evidence file is not valid YAML: ${message.split('\n')[0] ?? message}`,
        file,
      ),
    );
    return { diagnostics };
  }
  if (!isRecord(parsed)) {
    fail(CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid, 'the evidence file must be a mapping.');
    return { diagnostics };
  }
  for (const key of Object.keys(parsed)) {
    if (!EVIDENCE_KEYS.has(key)) {
      fail(
        CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
        `unknown evidence key "${key}".`,
        [key],
        `Use one of ${[...EVIDENCE_KEYS].join(', ')}.`,
      );
    }
  }
  if (parsed.version !== 1) {
    fail(
      CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
      'the evidence file must declare `version: 1`.',
      ['version'],
    );
  }
  if (parsed.deployment !== undefined && !isNonEmptyString(parsed.deployment)) {
    fail(
      CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
      '`deployment` must be a non-empty string when present.',
      ['deployment'],
    );
  }
  const entries: EvidenceEntry[] = [];
  if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    fail(CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid, '`entries` must be a non-empty list.', [
      'entries',
    ]);
  } else {
    parsed.entries.forEach((raw, index) => {
      const at = (key?: string): (string | number)[] =>
        key === undefined ? ['entries', index] : ['entries', index, key];
      if (!isRecord(raw)) {
        fail(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
          'each evidence entry must be a mapping.',
          at(),
        );
        return;
      }
      for (const key of Object.keys(raw)) {
        if (!ENTRY_KEYS.has(key)) {
          fail(
            CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
            `unknown evidence entry key "${key}".`,
            at(key),
            `Use one of ${[...ENTRY_KEYS].join(', ')}.`,
          );
        }
      }
      if (!isNonEmptyString(raw.path)) {
        fail(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
          'each evidence entry needs a `path` copied from `aid review --json`.',
          at('path'),
        );
      }
      if (
        typeof raw.method !== 'string' ||
        !(EVIDENCE_METHODS as readonly string[]).includes(raw.method)
      ) {
        fail(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
          '`method` must be `machine-verified` or `operator-attested`.',
          at('method'),
        );
      }
      const observed =
        typeof raw.observed === 'string' ||
        typeof raw.observed === 'number' ||
        typeof raw.observed === 'boolean'
          ? String(raw.observed)
          : undefined;
      if (observed === undefined || observed.trim() === '') {
        fail(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
          '`observed` must be the value that was observed, as a non-empty scalar.',
          at('observed'),
        );
      }
      if (raw.method === 'operator-attested' && !isNonEmptyString(raw.by)) {
        fail(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
          'an `operator-attested` entry needs `by` naming the person or role that attested it.',
          at('by'),
        );
      }
      for (const optional of ['by', 'source', 'checkedAt'] as const) {
        if (raw[optional] !== undefined && !isNonEmptyString(raw[optional])) {
          fail(
            CLI_DIAGNOSTIC_CODES.reviewEvidenceInvalid,
            `\`${optional}\` must be a non-empty string when present.`,
            at(optional),
          );
        }
      }
      if (diagnostics.length === 0) {
        entries.push({
          path: raw.path as string,
          method: raw.method as EvidenceMethod,
          observed: observed as string,
          ...(raw.by === undefined ? {} : { by: raw.by as string }),
          ...(raw.source === undefined ? {} : { source: raw.source as string }),
          ...(raw.checkedAt === undefined ? {} : { checkedAt: raw.checkedAt as string }),
        });
      }
    });
  }
  if (diagnostics.length > 0) return { diagnostics };
  return {
    document: {
      version: 1,
      ...(parsed.deployment === undefined ? {} : { deployment: parsed.deployment as string }),
      entries,
    },
    diagnostics: [],
  };
}

function normalized(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function checkEvidence(
  document: EvidenceDocument,
  controls: readonly UnverifiedControl[],
  file: string,
  deploymentIds: readonly string[],
): { readonly checks: readonly EvidenceCheck[]; readonly diagnostics: readonly CliDiagnostic[] } {
  const diagnostics: CliDiagnostic[] = [];
  if (document.deployment !== undefined && !deploymentIds.includes(document.deployment)) {
    diagnostics.push(
      evidenceError(
        CLI_DIAGNOSTIC_CODES.reviewEvidenceUnknownControl,
        `the evidence file names deployment "${document.deployment}", which the spec does not declare.`,
        file,
        ['deployment'],
        `Declared deployments: ${deploymentIds.join(', ') || 'none'}.`,
      ),
    );
  }
  const byPath = new Map<string, EvidenceEntry>();
  for (const [index, entry] of document.entries.entries()) {
    if (byPath.has(entry.path)) {
      diagnostics.push(
        evidenceError(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceDuplicate,
          `evidence path "${entry.path}" is listed more than once.`,
          file,
          ['entries', index, 'path'],
          'Keep one entry per declared control.',
        ),
      );
      continue;
    }
    byPath.set(entry.path, entry);
  }
  const controlPaths = new Set(controls.map((control) => control.path));
  for (const [index, entry] of document.entries.entries()) {
    if (!controlPaths.has(entry.path)) {
      diagnostics.push(
        evidenceError(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceUnknownControl,
          `evidence path "${entry.path}" is not a control this spec declares.`,
          file,
          ['entries', index, 'path'],
          'Copy the path from the `unverified` list of `aid review --json`.',
        ),
      );
    }
  }
  const checks: EvidenceCheck[] = controls.map((control) => {
    const entry = byPath.get(control.path);
    if (entry === undefined) {
      diagnostics.push(
        evidenceError(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceMissing,
          `control "${control.control}" at ${control.path} has no evidence entry.`,
          file,
          [],
          'Add an entry with the observed value and whether it was machine-verified or operator-attested.',
        ),
      );
      return { ...control, status: 'missing' };
    }
    const matched = normalized(entry.observed) === normalized(control.declared);
    if (!matched) {
      diagnostics.push(
        evidenceError(
          CLI_DIAGNOSTIC_CODES.reviewEvidenceMismatch,
          `control "${control.control}" at ${control.path} declares "${control.declared}", and the evidence observed "${entry.observed}".`,
          file,
          [],
          'Reconcile the deployment or the spec so the observed value matches the declaration.',
        ),
      );
    }
    return {
      ...control,
      status: matched ? 'matched' : 'mismatch',
      method: entry.method,
      observed: entry.observed,
      ...(entry.by === undefined ? {} : { by: entry.by }),
      ...(entry.source === undefined ? {} : { source: entry.source }),
      ...(entry.checkedAt === undefined ? {} : { checkedAt: entry.checkedAt }),
    };
  });
  return { checks, diagnostics };
}

/**
 * Every declaration on a deployment that the gates check for *presence and shape* and that
 * no build can check for *truth*. Ordered as the spec declares them, so a diff of two packs
 * reads like a diff of two specs.
 */
function controlsOf(deployment: DeploymentShape): UnverifiedControl[] {
  const at = `deployments.${deployment.id}`;
  const controls: UnverifiedControl[] = [];

  if (deployment.cloud !== undefined) {
    controls.push({
      control: 'cloud',
      declared: deployment.cloud,
      path: `${at}.cloud`,
    });
  }
  if (deployment.region !== undefined) {
    controls.push({
      control: 'region pin',
      declared: deployment.region,
      path: `${at}.region`,
    });
  }
  if (deployment.audit !== undefined) {
    controls.push({
      control: 'audit sink',
      declared: deployment.audit.sink,
      path: `${at}.audit.sink`,
    });
    if (deployment.audit.retentionDays !== undefined) {
      controls.push({
        control: 'audit retention',
        declared: `${deployment.audit.retentionDays} days`,
        path: `${at}.audit.retentionDays`,
      });
    }
  }
  if (deployment.identity !== undefined) {
    controls.push({
      control: 'identity issuer',
      declared: deployment.identity.issuer,
      path: `${at}.identity.issuer`,
    });
    if (deployment.identity.audience !== undefined) {
      controls.push({
        control: 'identity audience',
        declared: deployment.identity.audience,
        path: `${at}.identity.audience`,
      });
    }
  }
  if (deployment.network !== undefined) {
    controls.push({
      control: 'network placement',
      declared: deployment.network.ingress,
      path: `${at}.network.ingress`,
    });
    if (deployment.network.allowFrom !== undefined) {
      controls.push({
        control: 'network allow list',
        declared: deployment.network.allowFrom.join(', '),
        path: `${at}.network.allowFrom`,
      });
    }
    if (deployment.network.egress !== undefined) {
      controls.push({
        control: 'egress policy',
        declared: deployment.network.egress,
        path: `${at}.network.egress`,
      });
    }
  }
  if (deployment.approvals !== undefined) {
    controls.push({
      control: 'approval policy',
      declared:
        deployment.approvals.require.length === 0
          ? 'no approvers named'
          : deployment.approvals.require.join(', '),
      path: `${at}.approvals.require`,
    });
    controls.push({
      control: 'minimum approvers',
      declared: String(deployment.approvals.minApprovers),
      path: `${at}.approvals.minApprovers`,
    });
  }
  if (deployment.secrets.length > 0) {
    controls.push({
      control: 'secret references',
      declared: deployment.secrets.join(', '),
      path: `${at}.secrets`,
    });
  }

  return controls;
}

/**
 * The ownership labels the build can check for presence but not for truth. A reviewer is
 * the only thing that can confirm `team-claims` exists or that `confidential` is the right
 * classification for the data this service handles, so each label is listed with the path
 * that declared it -- the same treatment as a region pin or an audit sink.
 */
function governanceControls(ir: IR): UnverifiedControl[] {
  const controls: UnverifiedControl[] = [];
  if (ir.project.owner !== undefined) {
    controls.push({
      control: 'project owner',
      declared: ir.project.owner,
      path: 'project.owner',
    });
  }
  for (const agent of ir.agents) {
    if (agent.owner !== undefined) {
      controls.push({
        control: `agent owner (${agent.id})`,
        declared: agent.owner,
        path: `agents.${agent.id}.owner`,
      });
    }
    if (agent.dataClass !== undefined) {
      controls.push({
        control: `agent data class (${agent.id})`,
        declared: agent.dataClass,
        path: `agents.${agent.id}.dataClass`,
      });
    }
  }
  for (const pipeline of ir.pipelines) {
    if (pipeline.owner !== undefined) {
      controls.push({
        control: `pipeline owner (${pipeline.id})`,
        declared: pipeline.owner,
        path: `pipelines.${pipeline.id}.owner`,
      });
    }
    if (pipeline.dataClass !== undefined) {
      controls.push({
        control: `pipeline data class (${pipeline.id})`,
        declared: pipeline.dataClass,
        path: `pipelines.${pipeline.id}.dataClass`,
      });
    }
  }
  return controls;
}

function controlsFor(ir: IR): UnverifiedControl[] {
  return [...ir.deployments.flatMap(controlsOf), ...governanceControls(ir)];
}

/** A two-column block wide enough for any control name, so the pack stays diffable. */
function table(controls: readonly UnverifiedControl[]): string[] {
  if (controls.length === 0) return ['  nothing is declared, so there is nothing here to confirm'];
  const width = Math.max(...controls.map((control) => control.control.length));
  return controls.map(
    (control) => `  ${control.control.padEnd(width)}  ${control.declared}  (${control.path})`,
  );
}

function evidenceTable(checks: readonly EvidenceCheck[]): string[] {
  if (checks.length === 0) return [];
  const header = ['control', 'status', 'method', 'observed', 'attested by / source'];
  const body = checks.map((check) => [
    check.control,
    check.status,
    check.method ?? '-',
    check.observed ?? '-',
    check.by ?? check.source ?? '-',
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...body.map((cells) => cells[column]?.length ?? 0)),
  );
  const line = (cells: readonly string[]) =>
    `  ${cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd()}`;
  return ['', line(header), ...body.map(line)];
}

export function review(context: CliContext, options: ReviewOptions): CommandOutcome {
  const command = 'review';
  const specPath = options.spec ?? DEFAULT_SPEC_PATH;

  const read = readSpec(context, specPath);
  if (!read.ok) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { spec: specPath },
      diagnostics: read.diagnostics,
    });
  }

  const lowered = lowerSpec(read.text, specPath);
  if (!lowered.ok) {
    const counts = countBySeverity(lowered.diagnostics);
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { spec: specPath, counts },
      diagnostics: lowered.diagnostics,
      text: `${specPath}: not reviewable, the build refuses it (${counts.error} error(s))`,
    });
  }

  const ir = lowered.ir;
  const controls = controlsFor(ir);
  const counts = countBySeverity(lowered.diagnostics);
  const diagnostics: CliDiagnostic[] = [...lowered.diagnostics];

  let evidenceFile: string | undefined;
  let evidenceDocument: EvidenceDocument | undefined;
  if (options.evidence !== undefined) {
    evidenceFile = repoPath(options.evidence);
    let evidenceText: string;
    try {
      evidenceText = readFileSync(absolutePath(context.cwd, evidenceFile), 'utf8');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return outcome({
        command,
        exitCode: EXIT_FAILURE,
        fields: { spec: specPath, evidence: evidenceFile },
        diagnostics: [
          ...diagnostics,
          cliError({
            code: CLI_DIAGNOSTIC_CODES.reviewEvidenceUnreadable,
            message: `cannot read the evidence file at "${evidenceFile}": ${message}`,
            path: [evidenceFile],
            hint: 'Pass the path to a YAML evidence file with `version: 1` and an `entries` list.',
          }),
        ],
        text: `${specPath}: cannot read evidence file ${evidenceFile}`,
      });
    }
    const parsed = parseEvidence(evidenceText, evidenceFile);
    diagnostics.push(...parsed.diagnostics);
    if (parsed.document === undefined) {
      return outcome({
        command,
        exitCode: EXIT_FAILURE,
        fields: { spec: specPath, evidence: evidenceFile },
        diagnostics,
        text: `${specPath}: evidence file ${evidenceFile} is invalid`,
      });
    }
    evidenceDocument = parsed.document;
  }

  const evidence =
    evidenceDocument === undefined
      ? undefined
      : checkEvidence(
          evidenceDocument,
          controls,
          evidenceFile ?? 'evidence',
          ir.deployments.map((deployment) => deployment.id),
        );
  if (evidence !== undefined) diagnostics.push(...evidence.diagnostics);

  const hasEvidenceError = diagnostics.some((diagnostic) => diagnostic.severity === 'error');
  const lines = [
    `review pack for ${specPath} (profile ${ir.profile})`,
    '',
    'the build verified',
    `  the spec parses, reduces to the IR, and every build-time gate accepted it`,
    `  ${counts.warning} warning(s) at build time`,
    '',
    'the build did not verify',
    ...table(controls),
    '',
  ];
  if (evidenceFile !== undefined && evidence !== undefined) {
    const matched = evidence.checks.filter((check) => check.status === 'matched').length;
    const mismatch = evidence.checks.filter((check) => check.status === 'mismatch').length;
    const missing = evidence.checks.filter((check) => check.status === 'missing').length;
    const machine = evidence.checks.filter(
      (check) => check.status === 'matched' && check.method === 'machine-verified',
    ).length;
    const attested = evidence.checks.filter(
      (check) => check.status === 'matched' && check.method === 'operator-attested',
    ).length;
    lines.push(
      `post-deploy evidence from ${evidenceFile}`,
      `  ${evidence.checks.length} control(s): ${matched} matched, ${mismatch} mismatch, ${missing} missing`,
      `  matched by method: ${machine} machine-verified, ${attested} operator-attested`,
      ...evidenceTable(evidence.checks),
      '',
    );
  }
  lines.push(
    'The build reads the document. It does not contact your identity provider, look inside',
    'your network, or ask your approvers whether they agreed. Confirm each line above with',
    'the owner of that system before you approve the change.',
  );
  const text = lines.join('\n');

  const fields: Record<string, unknown> = {
    spec: specPath,
    profile: ir.profile,
    counts,
    deployments: ir.deployments.map((deployment) => deployment.id),
    unverified: controls,
    ...(evidence === undefined || evidenceFile === undefined
      ? {}
      : {
          evidence: {
            file: evidenceFile,
            deployment: evidenceDocument?.deployment ?? null,
            entries: evidenceDocument?.entries ?? [],
            checks: evidence.checks,
            counts: {
              controls: evidence.checks.length,
              matched: evidence.checks.filter((check) => check.status === 'matched').length,
              mismatch: evidence.checks.filter((check) => check.status === 'mismatch').length,
              missing: evidence.checks.filter((check) => check.status === 'missing').length,
              machineVerified: evidence.checks.filter(
                (check) => check.status === 'matched' && check.method === 'machine-verified',
              ).length,
              operatorAttested: evidence.checks.filter(
                (check) => check.status === 'matched' && check.method === 'operator-attested',
              ).length,
            },
          },
        }),
  };

  return outcome({
    command,
    exitCode: hasEvidenceError ? EXIT_FAILURE : EXIT_OK,
    fields,
    diagnostics,
    text,
  });
}
