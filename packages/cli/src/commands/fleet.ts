/**
 * `aid fleet` -- every customer this repository serves, read straight off the tree.
 *
 * There is no fleet database and no `aid fleet register`. A customer exists because an
 * overlay file declares one, and everything the table reports (profile, pinned models,
 * regions, cost ceilings, gate status) is derived from that file and the base it resolves
 * against. The repository is the inventory, which is what makes the fleet queryable in CI,
 * reviewable in a pull request, and reproducible on a laptop with no account anywhere.
 *
 * Discovery is by content, not by directory: a `.yaml` file is an overlay when it parses
 * as one. A convention would need documenting and would be wrong for the first team that
 * keeps overlays under `tenants/`; the file format is already the convention.
 *
 * `status` is the answer *now*, not a remembered verdict: every overlay is resolved and put
 * through `buildIR` and all 26 gates, so a table that says `ok` means the specification
 * this customer would be built from passes today. A stale committed marker would let the
 * table claim a green build for a base that has since changed underneath it.
 */

import type { Dirent } from 'node:fs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseOverlay } from '@aid-framework/spec';

import type { CliContext } from '../context.js';
import type { CliDiagnostic } from '../diagnostics.js';
import { CLI_DIAGNOSTIC_CODES, cliError } from '../diagnostics.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from '../exit.js';
import type { CommandOutcome } from '../output.js';
import { group, outcome, usd } from '../output.js';
import type { ResolvedOverlay } from '../overlays.js';
import { basePathOf, resolveOverlay } from '../overlays.js';
import type { PackState } from '../packs.js';
import { checkPackLock, parsePackLock } from '../packs.js';
import { absolutePath, repoPath } from '../paths.js';
import type { PortfolioManifest, PortfolioProject } from '../portfolio.js';
import { parsePortfolioManifest, portfolioPathOf } from '../portfolio.js';
import type { DeploymentReport } from '../report.js';
import { readFleetReport } from '../report.js';

export interface FleetOptions {
  readonly dir: string | undefined;
  /** Read a multi-project portfolio manifest instead of discovering one directory's overlays. */
  readonly portfolio?: string | undefined;
}

/** Directories that never hold a hand-written overlay, and that make the walk slow. */
const SKIP = new Set([
  '.git',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
  'dist',
  'node_modules',
  'vendor',
]);

/** Every `.yaml`/`.yml` file under `root`, repository-relative and POSIX-joined. */
function yamlFiles(root: string, prefix = '', depth = 0): string[] {
  if (depth > 8) return [];
  const found: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(join(root, ...prefix.split('/').filter(Boolean)), {
      withFileTypes: true,
    });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
      found.push(...yamlFiles(root, path, depth + 1));
    } else if (/\.ya?ml$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Row {
  readonly overlay: string;
  readonly customer: string;
  readonly profile: string;
  readonly models: string;
  readonly regions: string;
  readonly owners: string;
  readonly dataClasses: string;
  readonly ceiling: string;
  readonly status: string;
  readonly applied: number;
  readonly codes: readonly string[];
}

type ProjectPackState = PackState | 'invalid' | 'unreadable';

interface ProjectPacks {
  readonly lockfile: string;
  readonly state: ProjectPackState;
  readonly packs: readonly {
    readonly name: string;
    readonly packVersion: string;
    readonly state: PackState;
    readonly libraryVersion?: string;
    readonly inherits: readonly string[];
  }[];
  readonly inherits: readonly string[];
}

interface PortfolioRow extends Row {
  readonly project: string;
  readonly owner: string;
  readonly criticality: string;
  readonly lifecycle: string;
  readonly policyCodes: readonly string[];
  readonly measured: MeasuredRow | undefined;
  readonly resolvedPath: string;
  readonly resolvedState: 'current' | 'outdated' | 'missing' | 'not-applicable';
  readonly packs: ProjectPacks | undefined;
}

interface MeasuredRow {
  readonly dir: string;
  readonly spans: number | undefined;
  readonly traces: number | undefined;
  readonly costUsd: number | undefined;
  readonly p95Ms: number | undefined;
  readonly errors: number | undefined;
  readonly baselines: DeploymentReport['baselines'];
}

/** The customer's pinned models, in declaration order and deduplicated. */
function pinnedModels(value: unknown): string {
  if (!isRecord(value) || !isRecord(value.models)) return '-';
  const ids = new Set<string>();
  for (const model of Object.values(value.models)) {
    if (!isRecord(model)) continue;
    const id = model.modelId ?? model.model;
    if (typeof id === 'string') ids.add(id);
  }
  return ids.size === 0 ? '-' : [...ids].join(',');
}

/** Every region the customer's deployments pin, which is the residency answer. */
function regionsOf(value: unknown): string {
  if (!isRecord(value) || !isRecord(value.deployments)) return '-';
  const regions = new Set<string>();
  for (const deployment of Object.values(value.deployments)) {
    if (isRecord(deployment) && typeof deployment.region === 'string')
      regions.add(deployment.region);
  }
  return regions.size === 0 ? '-' : [...regions].join(',');
}

/**
 * Every team the customer's resolved document holds accountable, deduplicated: the
 * project, every agent and every pipeline. Empty when the document declares none, which
 * is what a fleet on a standard profile looks like.
 */
function ownersOf(value: unknown): string {
  if (!isRecord(value)) return '-';
  const owners = new Set<string>();
  if (isRecord(value.project) && typeof value.project.owner === 'string') {
    owners.add(value.project.owner);
  }
  for (const section of ['agents', 'pipelines'] as const) {
    if (!isRecord(value[section])) continue;
    for (const entry of Object.values(value[section])) {
      if (isRecord(entry) && typeof entry.owner === 'string') owners.add(entry.owner);
    }
  }
  return owners.size === 0 ? '-' : [...owners].join(',');
}

/** The classifications the customer's agents and pipelines declare, deduplicated. */
function dataClassesOf(value: unknown): string {
  if (!isRecord(value)) return '-';
  const classes = new Set<string>();
  for (const section of ['agents', 'pipelines'] as const) {
    if (!isRecord(value[section])) continue;
    for (const entry of Object.values(value[section])) {
      if (isRecord(entry) && typeof entry.dataClass === 'string') classes.add(entry.dataClass);
    }
  }
  return classes.size === 0 ? '-' : [...classes].join(',');
}

/**
 * The sum of the customer's per-run cost ceilings. A sum rather than a list because the
 * fleet question is "what is the worst case here", and one number answers it; an agent with
 * no ceiling contributes nothing and is a spec the profile gate already refuses for
 * enterprise customers.
 */
function ceilingOf(value: unknown): string {
  if (!isRecord(value) || !isRecord(value.agents)) return '-';
  let total = 0;
  let found = false;
  for (const agent of Object.values(value.agents)) {
    if (isRecord(agent) && typeof agent.maxCostBudget === 'number') {
      total += agent.maxCostBudget;
      found = true;
    }
  }
  return found ? usd(total) : '-';
}

function rowOf(resolved: ResolvedOverlay, value: unknown): Row {
  // An overlay whose base is missing resolved to no document at all, so the fleet has
  // nothing to report and must not fall back to the schema default -- printing "standard"
  // for a customer with no readable spec would be a guess.
  const profile =
    isRecord(value) && typeof value.profile === 'string'
      ? value.profile
      : value === undefined
        ? '-'
        : 'standard';
  const errors = resolved.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  return {
    overlay: resolved.overlayPath,
    customer: resolved.customer ?? '-',
    profile,
    models: pinnedModels(value),
    regions: regionsOf(value),
    owners: ownersOf(value),
    dataClasses: dataClassesOf(value),
    ceiling: ceilingOf(value),
    status: resolved.ok ? 'ok' : `refused (${errors.length})`,
    applied: resolved.applied.length,
    codes: errors.map((diagnostic) => diagnostic.code),
  };
}

function readCommitted(context: CliContext, path: string): string | undefined {
  try {
    return readFileSync(absolutePath(context.cwd, path), 'utf8');
  } catch {
    return undefined;
  }
}

function measuredOf(report: DeploymentReport | undefined, dir: string): MeasuredRow | undefined {
  if (report === undefined) return undefined;
  return {
    dir,
    spans: report.summary?.spans,
    traces: report.summary?.traces,
    costUsd: report.summary?.costUsd,
    p95Ms: report.summary?.latency?.p95,
    errors: report.summary?.errors,
    baselines: report.baselines,
  };
}

function baselineCell(measured: MeasuredRow | undefined): string {
  if (measured === undefined || measured.baselines.length === 0) return '-';
  const named = measured.baselines.flatMap((baseline) =>
    baseline.metrics.map((metric) => `${metric.metric} ${metric.mean}`),
  );
  return named.length === 0
    ? `${measured.baselines.length} baseline(s)`
    : `${measured.baselines.length} baseline(s): ${named.join(', ')}`;
}

/** The project's pack lockfile against the library, or undefined when it declares none. */
function projectPacksOf(
  context: CliContext,
  manifestPath: string,
  manifest: PortfolioManifest,
  project: PortfolioProject,
  diagnostics: CliDiagnostic[],
): ProjectPacks | undefined {
  if (project.packs === undefined) return undefined;
  const lockfile = portfolioPathOf(manifestPath, project.packs);
  const lockText = readCommitted(context, lockfile);
  if (lockText === undefined) {
    diagnostics.push(
      cliError({
        code: CLI_DIAGNOSTIC_CODES.portfolioPacksStale,
        message: `${project.id}: cannot read the pack lockfile "${lockfile}".`,
        path: [lockfile],
        hint: `Run \`aid pack resolve ${project.base} --packs <name@version> --out <composed> --lock ${lockfile}\`.`,
      }),
    );
    return { lockfile, state: 'unreadable', packs: [], inherits: [] };
  }
  const parsed = parsePackLock(lockText, lockfile);
  if (parsed.lock === undefined) {
    diagnostics.push(...parsed.diagnostics);
    return { lockfile, state: 'invalid', packs: [], inherits: [] };
  }
  const library = portfolioPathOf(manifestPath, manifest.packLibrary ?? 'packs');
  const check = checkPackLock(parsed.lock, lockfile, absolutePath(context.cwd, library));
  diagnostics.push(...check.diagnostics);
  return {
    lockfile,
    state: check.state,
    packs: check.packs.map((pack) => ({
      name: pack.name,
      packVersion: pack.packVersion,
      state: pack.state,
      ...(pack.libraryVersion === undefined ? {} : { libraryVersion: pack.libraryVersion }),
      inherits: pack.inherits,
    })),
    inherits: check.inherits,
  };
}

/** One row of the cross-project portfolio report. */
function portfolioRow(
  context: CliContext,
  manifestPath: string,
  project: PortfolioProject,
  overlayPath: string,
  artifacts: ReadonlyMap<string, DeploymentReport> | undefined,
  artifactRoot: string | undefined,
  projectPacks: ProjectPacks | undefined,
  diagnostics: CliDiagnostic[],
): PortfolioRow {
  const projectBase = portfolioPathOf(manifestPath, project.base);
  const resolved = resolveOverlay(context, overlayPath);
  const row = rowOf(resolved, resolved.value);
  const policyCodes: string[] = [];
  const policyDiagnostics: CliDiagnostic[] = [];

  const overlayText = readCommitted(context, overlayPath);
  if (overlayText !== undefined) {
    const parsed = parseOverlay(overlayText);
    if (parsed.overlay !== undefined) {
      const overlayBase = basePathOf(overlayPath, parsed.overlay.base);
      if (overlayBase !== projectBase) {
        policyCodes.push(CLI_DIAGNOSTIC_CODES.portfolioBaseMismatch);
        policyDiagnostics.push(
          cliError({
            code: CLI_DIAGNOSTIC_CODES.portfolioBaseMismatch,
            message: `${project.id}/${row.customer}: overlay "${overlayPath}" resolves against "${overlayBase}", not the project base "${projectBase}".`,
            path: [overlayPath],
            hint: `Point the overlay's \`base\` at ${projectBase}, or correct the project's \`base\` in ${manifestPath}.`,
          }),
        );
      }
    }
  }

  let resolvedState: PortfolioRow['resolvedState'] = 'not-applicable';
  if (resolved.text !== undefined) {
    const committed = readCommitted(context, resolved.resolvedPath);
    if (committed === resolved.text) {
      resolvedState = 'current';
    } else {
      resolvedState = committed === undefined ? 'missing' : 'outdated';
      policyCodes.push(CLI_DIAGNOSTIC_CODES.portfolioResolvedOutdated);
      policyDiagnostics.push(
        cliError({
          code: CLI_DIAGNOSTIC_CODES.portfolioResolvedOutdated,
          message: `${project.id}/${row.customer}: "${resolved.resolvedPath}" is ${resolvedState} for "${overlayPath}".`,
          path: [resolved.resolvedPath],
          hint: `Run \`aid resolve ${overlayPath} --out ${resolved.resolvedPath}\` and commit the result.`,
        }),
      );
    }
  }

  const specOwner = row.owners === '-' ? undefined : row.owners;
  const owner = project.owner ?? specOwner;
  if (project.lifecycle !== 'retired' && resolved.value !== undefined && owner === undefined) {
    policyCodes.push(CLI_DIAGNOSTIC_CODES.portfolioOwnerMissing);
    policyDiagnostics.push(
      cliError({
        code: CLI_DIAGNOSTIC_CODES.portfolioOwnerMissing,
        message: `${project.id}/${row.customer}: no owner is declared on the project or in the resolved spec.`,
        path: [`projects.${project.id}.owner`],
        hint: 'Add `owner` to the project in the portfolio manifest, or `project.owner` in the base spec.',
      }),
    );
  }

  if (
    projectPacks !== undefined &&
    project.lifecycle !== 'retired' &&
    projectPacks.state !== 'current'
  ) {
    policyCodes.push(CLI_DIAGNOSTIC_CODES.portfolioPacksStale);
    policyDiagnostics.push(
      cliError({
        code: CLI_DIAGNOSTIC_CODES.portfolioPacksStale,
        message: `${project.id}/${row.customer}: pack lockfile "${projectPacks.lockfile}" is ${projectPacks.state}${
          projectPacks.inherits.length === 0
            ? ''
            : ` and would inherit ${projectPacks.inherits.join(', ')}`
        }.`,
        path: [projectPacks.lockfile],
        hint: 'Run `aid pack check` for the affected packs, then upgrade deliberately and re-resolve.',
      }),
    );
  }

  const measured =
    row.customer === '-'
      ? undefined
      : measuredOf(artifacts?.get(row.customer), `${artifactRoot ?? ''}/${row.customer}`);
  const errors = resolved.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  const codes = [...new Set([...row.codes, ...policyCodes])];
  const status =
    errors.length > 0
      ? `refused (${errors.length})`
      : policyCodes.length > 0
        ? `policy (${policyCodes.length})`
        : 'ok';

  diagnostics.push(...resolved.diagnostics, ...policyDiagnostics);

  return {
    ...row,
    project: project.id,
    owner: owner ?? '-',
    criticality: project.criticality ?? '-',
    lifecycle: project.lifecycle,
    status,
    codes,
    policyCodes,
    measured,
    resolvedPath: resolved.resolvedPath,
    resolvedState,
    packs: projectPacks,
  };
}

function portfolioFleet(context: CliContext, requestedPath: string): CommandOutcome {
  const command = 'fleet';
  const manifestPath = repoPath(requestedPath);
  const manifestText = readCommitted(context, manifestPath);
  if (manifestText === undefined) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { portfolio: manifestPath },
      diagnostics: [
        cliError({
          code: CLI_DIAGNOSTIC_CODES.portfolioUnreadable,
          message: `Cannot read the portfolio manifest at "${manifestPath}".`,
          path: [manifestPath],
          hint: 'Pass a YAML manifest naming `version: 1` and a `projects` list.',
        }),
      ],
      text: `${manifestPath}: cannot read portfolio manifest`,
    });
  }

  const parsed = parsePortfolioManifest(manifestText, manifestPath);
  if (parsed.manifest === undefined) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { portfolio: manifestPath },
      diagnostics: parsed.diagnostics,
      text: `${manifestPath}: not a portfolio manifest`,
    });
  }
  const manifest: PortfolioManifest = parsed.manifest;
  const diagnostics: CliDiagnostic[] = [...parsed.diagnostics];
  const rows: PortfolioRow[] = [];
  const artifactRoot =
    manifest.artifacts === undefined
      ? undefined
      : portfolioPathOf(manifestPath, manifest.artifacts);

  for (const project of manifest.projects) {
    const projectPacks = projectPacksOf(context, manifestPath, manifest, project, diagnostics);
    let artifacts: Map<string, DeploymentReport> | undefined;
    if (artifactRoot !== undefined) {
      const report = readFleetReport(absolutePath(context.cwd, `${artifactRoot}/${project.id}`));
      artifacts = new Map(
        report.deployments.map((deployment) => [deployment.deployment, deployment]),
      );
    }
    for (const declaredOverlay of project.overlays) {
      const overlayPath = portfolioPathOf(manifestPath, declaredOverlay);
      rows.push(
        portfolioRow(
          context,
          manifestPath,
          project,
          overlayPath,
          artifacts,
          artifactRoot === undefined ? undefined : `${artifactRoot}/${project.id}`,
          projectPacks,
          diagnostics,
        ),
      );
    }
  }

  rows.sort((left, right) =>
    left.project === right.project
      ? left.customer.localeCompare(right.customer)
      : left.project.localeCompare(right.project),
  );

  const refused = rows.filter((row) => row.status !== 'ok');
  const policyRows = rows.filter((row) => row.policyCodes.length > 0);
  const counts = {
    projects: manifest.projects.length,
    customers: rows.length,
    ok: rows.length - refused.length,
    refused: refused.length,
    policy: policyRows.length,
  };

  const showMeasured = artifactRoot !== undefined;
  const showOwners = rows.some((row) => row.owner !== '-');
  const showPacks = rows.some((row) => row.packs !== undefined);
  const header = [
    'project',
    'customer',
    'profile',
    ...(showOwners ? ['owner'] : []),
    'criticality',
    'lifecycle',
    ...(showPacks ? ['packs'] : []),
    ...(showMeasured ? ['cost', 'p95', 'errors', 'evals'] : []),
    'status',
  ];
  const body = rows.map((row) => [
    row.project,
    row.customer,
    row.profile,
    ...(showOwners ? [row.owner] : []),
    row.criticality,
    row.lifecycle,
    ...(showPacks ? [row.packs?.state ?? '-'] : []),
    ...(showMeasured
      ? [
          row.measured?.costUsd === undefined ? '-' : usd(row.measured.costUsd, 6),
          row.measured?.p95Ms === undefined ? '-' : `${group(row.measured.p95Ms)}ms`,
          row.measured?.errors === undefined ? '-' : group(row.measured.errors),
          baselineCell(row.measured),
        ]
      : []),
    row.status,
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...body.map((cells) => cells[column]?.length ?? 0)),
  );
  const line = (cells: readonly string[]) =>
    `  ${cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd()}`;

  const title =
    manifest.name === undefined ? `${manifestPath}` : `${manifestPath} (${manifest.name})`;
  const text = [
    `${counts.projects} project${counts.projects === 1 ? '' : 's'}, ${counts.customers} customer${counts.customers === 1 ? '' : 's'} under ${title}`,
    `${counts.ok} ok, ${counts.refused} need attention, ${counts.policy} policy issue${counts.policy === 1 ? '' : 's'}`,
    '',
    line(header),
    ...body.map(line),
  ].join('\n');

  return outcome({
    command,
    exitCode: refused.length === 0 ? EXIT_OK : EXIT_FAILURE,
    fields: {
      portfolio: manifestPath,
      name: manifest.name ?? null,
      artifacts: artifactRoot ?? null,
      counts,
      projects: manifest.projects.map((project) => {
        const projectRows = rows.filter((row) => row.project === project.id);
        return {
          id: project.id,
          base: portfolioPathOf(manifestPath, project.base),
          owner: project.owner ?? '-',
          criticality: project.criticality ?? '-',
          lifecycle: project.lifecycle,
          customers: projectRows.length,
          ok: projectRows.filter((row) => row.status === 'ok').length,
        };
      }),
      customers: rows.map((row) => ({
        project: row.project,
        overlay: row.overlay,
        customer: row.customer,
        profile: row.profile,
        owner: row.owner,
        criticality: row.criticality,
        lifecycle: row.lifecycle,
        models: row.models,
        regions: row.regions,
        dataClasses: row.dataClasses,
        costCeiling: row.ceiling,
        applied: row.applied,
        status: row.status,
        codes: row.codes,
        policy: row.policyCodes,
        resolved: {
          path: row.resolvedPath,
          state: row.resolvedState,
        },
        packs: row.packs ?? null,
        measured: row.measured ?? null,
      })),
    },
    diagnostics,
    text,
  });
}

export function fleet(context: CliContext, options: FleetOptions): CommandOutcome {
  const command = 'fleet';
  if (options.portfolio !== undefined) {
    if (options.dir !== undefined) {
      return outcome({
        command,
        exitCode: EXIT_USAGE,
        fields: { dir: options.dir, portfolio: options.portfolio },
        diagnostics: [
          cliError({
            code: CLI_DIAGNOSTIC_CODES.fleetPortfolioConflict,
            message:
              'aid fleet takes a directory or --portfolio, and only one can choose what to read.',
            hint: 'Run `aid fleet [dir]` for one directory of overlays, or `aid fleet --portfolio aid.portfolio.yaml` for a multi-project manifest.',
          }),
        ],
      });
    }
    return portfolioFleet(context, options.portfolio);
  }
  const dir = repoPath(options.dir ?? '.');

  try {
    if (!statSync(absolutePath(context.cwd, dir)).isDirectory()) throw new Error('not a directory');
  } catch {
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      diagnostics: [
        cliError({
          code: CLI_DIAGNOSTIC_CODES.fleetDirUnreadable,
          message: `"${dir}" is not a directory this command can read.`,
          path: [dir],
          hint: 'Pass the directory that holds your overlays, or no argument for the root.',
        }),
      ],
    });
  }

  const overlays: string[] = [];
  const root = absolutePath(context.cwd, dir);
  // The walk is rooted at `dir`, so the paths it returns are relative to `dir`. Re-prefixing
  // them with `dir` is what makes the reported overlay path the one `aid resolve` accepts;
  // passing `dir` into the walk as well would make it look for `dir/dir`.
  const prefix = dir === '.' ? '' : `${dir.replace(/\/+$/, '')}/`;
  for (const found of yamlFiles(root)) {
    const path = `${prefix}${found}`;
    let text: string;
    try {
      text = readFileSync(absolutePath(context.cwd, path), 'utf8');
    } catch {
      continue;
    }
    // A file is an overlay when it parses as one. The diagnostics are discarded here: this
    // is a discovery test, and a spec file that is not an overlay is not a mistake.
    if (parseOverlay(text).overlay !== undefined) overlays.push(path);
  }

  if (overlays.length === 0) {
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      fields: { dir, counts: { customers: 0, ok: 0, refused: 0 } },
      diagnostics: [
        cliError({
          code: CLI_DIAGNOSTIC_CODES.fleetNoOverlays,
          message: `No overlay files under "${dir}", so there is no fleet to report.`,
          path: [dir],
          hint: 'An overlay is a YAML file with `base`, `customer` and `overrides`. Run `aid init --template support-copilot` to see one.',
        }),
      ],
      text: `no customer overlays under ${dir}`,
    });
  }

  const rows: Row[] = [];
  const diagnostics: CliDiagnostic[] = [];
  for (const path of overlays.sort()) {
    const resolved = resolveOverlay(context, path);
    rows.push(rowOf(resolved, resolved.value));
    diagnostics.push(...resolved.diagnostics);
  }
  rows.sort((left, right) =>
    left.customer === right.customer
      ? left.overlay.localeCompare(right.overlay)
      : left.customer.localeCompare(right.customer),
  );

  const refused = rows.filter((row) => row.status !== 'ok');
  const counts = {
    customers: rows.length,
    ok: rows.length - refused.length,
    refused: refused.length,
  };

  // The owner column appears only when at least one customer declares one, so a fleet
  // written before 0.39 prints the same bytes it always did rather than a column of dashes.
  const showOwners = rows.some((row) => row.owners !== '-');
  const header = [
    'customer',
    'profile',
    ...(showOwners ? ['owner'] : []),
    'models',
    'region',
    'ceiling',
    'status',
  ];
  const body = rows.map((row) => [
    row.customer,
    row.profile,
    ...(showOwners ? [row.owners] : []),
    row.models,
    row.regions,
    row.ceiling,
    row.status,
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...body.map((cells) => cells[column]?.length ?? 0)),
  );
  const line = (cells: readonly string[]) =>
    `  ${cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd()}`;

  const text = [
    `${counts.customers} customer${counts.customers === 1 ? '' : 's'} under ${dir}`,
    '',
    line(header),
    ...body.map(line),
  ].join('\n');

  return outcome({
    command,
    exitCode: refused.length === 0 ? EXIT_OK : EXIT_FAILURE,
    fields: {
      dir,
      counts,
      customers: rows.map((row) => ({
        overlay: row.overlay,
        customer: row.customer,
        profile: row.profile,
        models: row.models,
        regions: row.regions,
        owners: row.owners,
        dataClasses: row.dataClasses,
        costCeiling: row.ceiling,
        applied: row.applied,
        status: row.status,
        codes: row.codes,
      })),
    },
    diagnostics,
    text,
  });
}
