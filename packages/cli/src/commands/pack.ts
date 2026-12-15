/**
 * `aid pack` -- list, compose and check reusable accelerator packs.
 *
 * - `list` shows what a pack library offers.
 * - `resolve` composes a base spec with pinned packs into an ordinary spec document, runs
 *   the same build pipeline every spec faces, and writes a lockfile pinning each pack's
 *   version and content hash. Without `--out` it prints the composed spec, like
 *   `aid resolve` prints an overlay's resolved spec.
 * - `check` scans lockfiles under a directory, compares their pins with the library, and
 *   reports which are current, outdated, modified or missing, what a newer pack would add
 *   that tightens a gate, and which customer overlays resolve against the locked spec.
 *
 * Composition stops at the spec layer: the output is a normal spec file, so `aid validate`,
 * `aid gen`, `aid resolve` and `aid fleet` need no pack-aware branch.
 */

import type { Dirent } from 'node:fs';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { errorDiagnostic, parseOverlay } from '@aid-framework/spec';

import type { CliContext } from '../context.js';
import type { CliDiagnostic } from '../diagnostics.js';
import { CLI_DIAGNOSTIC_CODES } from '../diagnostics.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from '../exit.js';
import type { CommandOutcome } from '../output.js';
import { outcome } from '../output.js';
import { basePathOf } from '../overlays.js';
import {
  checkPackLock,
  composePacks,
  discoverPacks,
  loadPack,
  lockPathOf,
  lockRelative,
  type Pack,
  type PackLock,
  type PackLockEntry,
  parsePackLock,
  serializePackLock,
} from '../packs.js';
import { absolutePath, repoPath } from '../paths.js';
import { lowerSpec } from '../pipeline.js';

export interface PackOptions {
  readonly subcommand: string | undefined;
  readonly target: string | undefined;
  readonly library: string | undefined;
  readonly packs: string | undefined;
  readonly out: string | undefined;
  readonly lock: string | undefined;
  readonly check: boolean;
}

const SKIP_DIRS = new Set([
  '.git',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
  'dist',
  'node_modules',
  'vendor',
]);

function readText(context: CliContext, path: string): string | undefined {
  try {
    return readFileSync(absolutePath(context.cwd, path), 'utf8');
  } catch {
    return undefined;
  }
}

function packError(code: string, message: string, hint?: string): CliDiagnostic {
  return errorDiagnostic({ code, message, ...(hint === undefined ? {} : { hint }) });
}

interface PackReference {
  readonly name: string;
  readonly packVersion: string;
}

/** Parse `--packs name@1.0.0,name2@2.0.0` into references. */
function parsePackReferences(raw: string): {
  readonly refs?: readonly PackReference[];
  readonly diagnostics: readonly CliDiagnostic[];
} {
  const diagnostics: CliDiagnostic[] = [];
  const refs: PackReference[] = [];
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    const at = entry.lastIndexOf('@');
    const name = at === -1 ? entry : entry.slice(0, at);
    const version = at === -1 ? '' : entry.slice(at + 1);
    if (name === '' || version === '') {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packInvalid,
          `"${entry}" is not a pack reference of the form name@version.`,
          'Run `aid pack list` to see the names and versions the library provides.',
        ),
      );
      continue;
    }
    refs.push({ name, packVersion: version });
  }
  if (refs.length === 0 && diagnostics.length === 0) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        '`--packs` is empty.',
        'Pass one or more comma-separated packs, for example `--packs pii-guardrails@1.0.0`.',
      ),
    );
  }
  return diagnostics.length > 0 ? { diagnostics } : { refs, diagnostics };
}

function libraryOf(
  context: CliContext,
  declared: string | undefined,
): {
  readonly display: string;
  readonly absolute: string;
} {
  const display = repoPath(declared ?? 'packs');
  return { display, absolute: absolutePath(context.cwd, display) };
}

function loadReferences(
  libraryDir: string,
  refs: readonly PackReference[],
): { readonly packs: readonly Pack[]; readonly diagnostics: readonly CliDiagnostic[] } {
  const packs: Pack[] = [];
  const diagnostics: CliDiagnostic[] = [];
  for (const ref of refs) {
    const loaded = loadPack(libraryDir, ref.name, ref.packVersion);
    diagnostics.push(...loaded.diagnostics);
    if (loaded.pack !== undefined) packs.push(loaded.pack);
  }
  return { packs, diagnostics };
}

function lockEntriesOf(packs: readonly Pack[]): PackLockEntry[] {
  return packs.map((pack) => ({
    name: pack.name,
    packVersion: pack.packVersion,
    sha256: pack.sha256,
    requiresEnv: pack.requiresEnv,
  }));
}

function packList(context: CliContext, options: PackOptions): CommandOutcome {
  const command = 'pack';
  const library = libraryOf(context, options.library);
  const discovered = discoverPacks(library.absolute);
  if (discovered.packs.length === 0) {
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      fields: { subcommand: 'list', library: library.display, packs: [] },
      diagnostics:
        discovered.diagnostics.length > 0
          ? discovered.diagnostics
          : [
              packError(
                CLI_DIAGNOSTIC_CODES.packNotFound,
                `no packs found under "${library.display}".`,
                'Create `packs/<name>/<version>/aid.pack.yaml`, or pass `--library <dir>`.',
              ),
            ],
      text: `no packs under ${library.display}`,
    });
  }
  const header = ['name', 'version', 'sections', 'min spec', 'description'];
  const body = discovered.packs.map((pack) => [
    pack.name,
    pack.packVersion,
    Object.keys(pack.fragment).join(','),
    pack.minSpecVersion ?? '-',
    pack.description ?? '-',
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
    `${discovered.packs.length} pack${discovered.packs.length === 1 ? '' : 's'} under ${library.display}`,
    '',
    line(header),
    ...body.map(line),
  ].join('\n');
  return outcome({
    command,
    exitCode: EXIT_OK,
    fields: {
      subcommand: 'list',
      library: library.display,
      counts: { packs: discovered.packs.length },
      packs: discovered.packs.map((pack) => ({
        name: pack.name,
        packVersion: pack.packVersion,
        description: pack.description ?? null,
        minSpecVersion: pack.minSpecVersion ?? null,
        requiresEnv: pack.requiresEnv,
        sections: Object.keys(pack.fragment),
        files: pack.files.map((file) => file.target),
        sha256: pack.sha256,
      })),
    },
    diagnostics: discovered.diagnostics,
    text,
  });
}

interface Resolution {
  readonly packs: readonly Pack[];
  readonly lock?: PackLock;
  readonly diagnostics: readonly CliDiagnostic[];
}

function resolvePacks(
  context: CliContext,
  options: PackOptions,
  libraryDir: string,
  specPath: string,
  outPath: string | undefined,
  lockPath: string | undefined,
): Resolution {
  const diagnostics: CliDiagnostic[] = [];
  const lockText = lockPath === undefined ? undefined : readText(context, lockPath);
  let refs: readonly PackReference[] | undefined;

  if (options.packs !== undefined) {
    const parsed = parsePackReferences(options.packs);
    diagnostics.push(...parsed.diagnostics);
    refs = parsed.refs;
  } else if (options.check && lockText !== undefined) {
    const parsedLock = parsePackLock(lockText, lockPath ?? 'aid.pack.lock.yaml');
    diagnostics.push(...parsedLock.diagnostics);
    if (parsedLock.lock !== undefined) {
      refs = parsedLock.lock.packs.map((entry) => ({
        name: entry.name,
        packVersion: entry.packVersion,
      }));
    }
  }

  if (refs === undefined) {
    if (diagnostics.length === 0) {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packPacksRequired,
          'Name the packs to compose.',
          'Pass `--packs name@version[,name@version]`, or run `--check` with an existing lockfile.',
        ),
      );
    }
    return { packs: [], diagnostics };
  }

  const loaded = loadReferences(libraryDir, refs);
  diagnostics.push(...loaded.diagnostics);
  if (loaded.diagnostics.length > 0) return { packs: loaded.packs, diagnostics };

  const lock: PackLock | undefined =
    outPath === undefined || lockPath === undefined
      ? undefined
      : {
          version: 1,
          spec: lockRelative(lockPath, specPath),
          resolved: lockRelative(lockPath, outPath),
          packs: lockEntriesOf(loaded.packs),
        };
  return { packs: loaded.packs, ...(lock === undefined ? {} : { lock }), diagnostics };
}

function existingPackFileProblem(
  context: CliContext,
  outPath: string,
  pack: Pack,
): { readonly path: string; readonly expected: string; readonly actual: string | undefined }[] {
  const problems: { path: string; expected: string; actual: string | undefined }[] = [];
  for (const file of pack.files) {
    const target = repoPath(join(dirname(outPath), file.target).replace(/\\/g, '/'));
    const actual = readText(context, target);
    if (actual !== file.text) problems.push({ path: target, expected: file.text, actual });
  }
  return problems;
}

function packResolve(context: CliContext, options: PackOptions): CommandOutcome {
  const command = 'pack';
  if (options.target === undefined) {
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      fields: { subcommand: 'resolve' },
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packSpecRequired,
          'Name the base spec to compose packs into.',
          'Run `aid pack resolve app/app.spec.yaml --packs pii-guardrails@1.0.0 --out app/app.resolved.yaml`.',
        ),
      ],
      text: 'aid pack resolve needs a base spec',
    });
  }

  const specPath = repoPath(options.target);
  const outPath = options.out === undefined ? undefined : repoPath(options.out);
  if (options.check && outPath === undefined) {
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      fields: { subcommand: 'resolve', spec: specPath },
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packInvalid,
          '`--check` needs `--out` so there is a composed spec to compare.',
          'Run `aid pack resolve <spec> --out <composed> --lock <lock> --check`.',
        ),
      ],
      text: 'aid pack resolve --check needs --out',
    });
  }
  const lockPath =
    options.lock !== undefined
      ? repoPath(options.lock)
      : outPath === undefined
        ? undefined
        : repoPath(join(dirname(outPath), 'aid.pack.lock.yaml').replace(/\\/g, '/'));
  const library = libraryOf(context, options.library);
  const baseText = readText(context, specPath);
  if (baseText === undefined) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { subcommand: 'resolve', spec: specPath },
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packUnreadable,
          `cannot read the base spec at "${specPath}".`,
          'Pass the path to the spec the packs compose into.',
        ),
      ],
      text: `${specPath}: cannot read base spec`,
    });
  }

  const resolution = resolvePacks(context, options, library.absolute, specPath, outPath, lockPath);
  const diagnostics: CliDiagnostic[] = [...resolution.diagnostics];
  const fields: Record<string, unknown> = {
    subcommand: 'resolve',
    spec: specPath,
    out: outPath ?? null,
    lock: lockPath ?? null,
    library: library.display,
    requiredEnv: [],
  };
  if (diagnostics.length > 0) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields,
      diagnostics,
      text: `${specPath}: cannot compose packs`,
    });
  }

  const composed = composePacks(baseText, specPath, resolution.packs);
  diagnostics.push(...composed.diagnostics);
  if (composed.text === undefined || composed.value === undefined) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields,
      diagnostics,
      text: `${specPath}: refused by pack composition`,
    });
  }
  const lowered = lowerSpec(composed.text, outPath ?? specPath);
  diagnostics.push(...lowered.diagnostics);
  if (!lowered.ok) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: {
        ...fields,
        applied: composed.applied,
        counts: { packs: composed.applied.length },
      },
      diagnostics,
      text: `${outPath ?? specPath}: composed spec is refused by the build gates`,
    });
  }

  const lockText = resolution.lock === undefined ? undefined : serializePackLock(resolution.lock);
  const resolveFields: Record<string, unknown> = {
    ...fields,
    requiredEnv: composed.requiredEnv,
    applied: composed.applied,
    counts: { packs: composed.applied.length },
  };

  if (options.check) {
    const existingOut = outPath === undefined ? undefined : readText(context, outPath);
    const existingLock = lockPath === undefined ? undefined : readText(context, lockPath);
    const problems: string[] = [];
    if (existingOut !== composed.text) problems.push(outPath ?? 'composed spec');
    if (existingLock !== lockText) problems.push(lockPath ?? 'lockfile');
    for (const pack of resolution.packs) {
      if (outPath === undefined) continue;
      for (const problem of existingPackFileProblem(context, outPath, pack)) {
        problems.push(problem.path);
      }
    }
    if (problems.length === 0) {
      return outcome({
        command,
        exitCode: EXIT_OK,
        fields: { ...resolveFields, status: 'ok' },
        diagnostics,
        text: `${outPath}: ok (${composed.applied.length} pack${composed.applied.length === 1 ? '' : 's'})`,
      });
    }
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: { ...resolveFields, status: 'outdated', outdated: problems },
      diagnostics: [
        ...diagnostics,
        packError(
          CLI_DIAGNOSTIC_CODES.packOutdated,
          `"${outPath}" is not current for "${specPath}" and the locked packs (${problems.join(', ')}).`,
          `Run \`aid pack resolve ${specPath} --out ${outPath} --lock ${lockPath}\` and commit the result.`,
        ),
      ],
      text: `${outPath}: outdated`,
    });
  }

  if (outPath === undefined) {
    return outcome({
      command,
      exitCode: EXIT_OK,
      fields: { ...resolveFields, status: 'printed' },
      diagnostics,
      text: composed.text,
    });
  }

  // Fixture files: refuse before writing anything when a target already holds different
  // content, so a composition never half-overwrites a project.
  const conflicts: CliDiagnostic[] = [];
  for (const pack of resolution.packs) {
    for (const problem of existingPackFileProblem(context, outPath, pack)) {
      if (problem.actual !== undefined) {
        conflicts.push(
          packError(
            CLI_DIAGNOSTIC_CODES.packFileConflict,
            `pack "${pack.name}@${pack.packVersion}" wants to write "${problem.path}", which already holds different content.`,
            `Rename the existing file, or remove the pack from this composition.`,
          ),
        );
      }
    }
  }
  if (conflicts.length > 0) {
    return outcome({
      command,
      exitCode: EXIT_FAILURE,
      fields: resolveFields,
      diagnostics: [...diagnostics, ...conflicts],
      text: `${outPath}: refused, a pack fixture would overwrite an existing file`,
    });
  }

  const outAbsolute = absolutePath(context.cwd, outPath);
  const existingOut = readText(context, outPath);
  const existingLock = lockPath === undefined ? undefined : readText(context, lockPath);
  const unchanged = existingOut === composed.text && existingLock === lockText;
  if (!unchanged) {
    mkdirSync(dirname(outAbsolute), { recursive: true });
    writeFileSync(outAbsolute, composed.text, 'utf8');
    if (lockPath !== undefined && lockText !== undefined) {
      const lockAbsolute = absolutePath(context.cwd, lockPath);
      mkdirSync(dirname(lockAbsolute), { recursive: true });
      writeFileSync(lockAbsolute, lockText, 'utf8');
    }
    for (const pack of resolution.packs) {
      for (const file of pack.files) {
        const target = repoPath(join(dirname(outPath), file.target).replace(/\\/g, '/'));
        const absolute = absolutePath(context.cwd, target);
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, file.text, 'utf8');
      }
    }
  }
  const status = unchanged ? 'unchanged' : 'written';
  return outcome({
    command,
    exitCode: EXIT_OK,
    fields: { ...resolveFields, status },
    diagnostics,
    text: `${outPath}: ${status} (${composed.applied.length} pack${composed.applied.length === 1 ? '' : 's'})`,
  });
}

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
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      found.push(...yamlFiles(root, path, depth + 1));
    } else if (/\.ya?ml$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

function packCheck(context: CliContext, options: PackOptions): CommandOutcome {
  const command = 'pack';
  const dir = repoPath(options.target ?? '.');
  const root = absolutePath(context.cwd, dir);
  const prefix = dir === '.' ? '' : `${dir.replace(/\/+$/, '')}/`;
  const library = libraryOf(context, options.library);
  const files = yamlFiles(root);
  const lockfiles = files.filter((path) => path.endsWith('.pack.lock.yaml')).sort();
  if (lockfiles.length === 0) {
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      fields: {
        subcommand: 'check',
        dir: dir === '.' ? '.' : dir,
        library: library.display,
        locks: [],
      },
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packNoLocks,
          `no pack lockfiles under "${dir}".`,
          'Run `aid pack resolve <spec> --packs name@version --out <spec>` to create one.',
        ),
      ],
      text: `no pack lockfiles under ${dir}`,
    });
  }

  const diagnostics: CliDiagnostic[] = [];
  const overlayPaths = files.filter((path) => !path.endsWith('.pack.lock.yaml'));
  const overlays: { path: string; base: string; customer: string }[] = [];
  for (const path of overlayPaths) {
    const text = readText(context, `${prefix}${path}`);
    if (text === undefined) continue;
    const parsed = parseOverlay(text);
    if (parsed.overlay === undefined) continue;
    overlays.push({
      path: `${prefix}${path}`,
      base: basePathOf(`${prefix}${path}`, parsed.overlay.base),
      customer: parsed.overlay.customer,
    });
  }

  const checks = lockfiles.map((relativeLock) => {
    const lockfile = `${prefix}${relativeLock}`;
    const lockText = readText(context, lockfile);
    const localDiagnostics: CliDiagnostic[] = [];
    if (lockText === undefined) {
      return {
        lockfile,
        spec: '-',
        resolved: '-',
        state: 'invalid' as const,
        packs: [],
        inherits: [],
        specState: 'unchecked' as const,
        customers: [] as string[],
        diagnostics: [
          packError(
            CLI_DIAGNOSTIC_CODES.packUnreadable,
            `cannot read the pack lockfile at "${lockfile}".`,
          ),
        ],
      };
    }
    const parsed = parsePackLock(lockText, lockfile);
    localDiagnostics.push(...parsed.diagnostics);
    if (parsed.lock === undefined) {
      return {
        lockfile,
        spec: '-',
        resolved: '-',
        state: 'invalid' as const,
        packs: [],
        inherits: [],
        specState: 'unchecked' as const,
        customers: [] as string[],
        diagnostics: localDiagnostics,
      };
    }
    const lock = parsed.lock;
    const specPath = lockPathOf(lockfile, lock.spec);
    const resolvedPath = lockPathOf(lockfile, lock.resolved);
    let check = checkPackLock(lock, lockfile, library.absolute);
    localDiagnostics.push(...check.diagnostics);

    const pinned = [] as Pack[];
    let canCompose = check.state === 'current' || check.state === 'outdated';
    if (canCompose) {
      for (const entry of lock.packs) {
        const loaded = loadPack(library.absolute, entry.name, entry.packVersion);
        if (loaded.pack === undefined) {
          canCompose = false;
          break;
        }
        pinned.push(loaded.pack);
      }
    }
    if (canCompose) {
      const baseText = readText(context, specPath);
      if (baseText === undefined) {
        localDiagnostics.push(
          packError(
            CLI_DIAGNOSTIC_CODES.packUnreadable,
            `cannot read the base spec "${specPath}" named by "${lockfile}".`,
          ),
        );
        check = { ...check, specState: 'missing' };
      } else {
        const composed = composePacks(baseText, specPath, pinned);
        localDiagnostics.push(...composed.diagnostics);
        if (composed.text === undefined) {
          check = { ...check, specState: 'outdated' };
        } else {
          const lowered = lowerSpec(composed.text, resolvedPath);
          localDiagnostics.push(...lowered.diagnostics);
          if (!lowered.ok) {
            check = { ...check, specState: 'outdated' };
          } else {
            check = checkPackLock(lock, lockfile, library.absolute, {
              composedText: composed.text,
              ...(readText(context, resolvedPath) === undefined
                ? {}
                : { committedResolved: readText(context, resolvedPath) }),
            });
            localDiagnostics.push(...check.diagnostics);
          }
        }
      }
    }
    const customers = [
      ...new Set(
        overlays
          .filter((overlay) => overlay.base === resolvedPath)
          .map((overlay) => overlay.customer),
      ),
    ].sort();
    return {
      lockfile,
      spec: specPath,
      resolved: resolvedPath,
      state: check.state,
      packs: check.packs,
      inherits: check.inherits,
      specState: check.specState,
      customers,
      diagnostics: localDiagnostics,
    };
  });

  for (const check of checks) diagnostics.push(...check.diagnostics);
  const stale = checks.filter(
    (check) => check.state !== 'current' || check.specState !== 'current',
  );
  const header = [
    'lockfile',
    'packs',
    'packs state',
    'spec',
    'inherits a stricter gate',
    'customers',
  ];
  const body = checks.map((check) => [
    check.lockfile,
    check.packs.map((pack) => `${pack.name}@${pack.packVersion}`).join(',') || '-',
    check.state === 'current' && check.specState === 'current'
      ? 'current'
      : check.inherits.length > 0
        ? `${check.state} (+stricter)`
        : check.state,
    check.specState,
    check.inherits.length === 0 ? '-' : check.inherits.join(', '),
    check.customers.length === 0 ? '-' : check.customers.join(', '),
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
    `${checks.length} pack lockfile${checks.length === 1 ? '' : 's'} under ${dir}`,
    `${checks.length - stale.length} current, ${stale.length} need attention`,
    '',
    line(header),
    ...body.map(line),
  ].join('\n');

  return outcome({
    command,
    exitCode: stale.length === 0 ? EXIT_OK : EXIT_FAILURE,
    fields: {
      subcommand: 'check',
      dir: dir === '.' ? '.' : dir,
      library: library.display,
      counts: { locks: checks.length, current: checks.length - stale.length, stale: stale.length },
      locks: checks.map((check) => ({
        lockfile: check.lockfile,
        spec: check.spec,
        resolved: check.resolved,
        state: check.state,
        specState: check.specState,
        packs: check.packs,
        inherits: check.inherits,
        customers: check.customers,
      })),
    },
    diagnostics,
    text,
  });
}

export function pack(context: CliContext, options: PackOptions): CommandOutcome {
  const command = 'pack';
  if (options.subcommand === undefined) {
    return outcome({
      command,
      exitCode: EXIT_USAGE,
      fields: {},
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packSubcommandRequired,
          'Name a pack subcommand.',
          'Run `aid pack list`, `aid pack resolve <spec>`, or `aid pack check [dir]`.',
        ),
      ],
      text: 'aid pack needs a subcommand: list, resolve or check',
    });
  }
  switch (options.subcommand) {
    case 'list':
      return packList(context, options);
    case 'resolve':
      return packResolve(context, options);
    case 'check':
      return packCheck(context, options);
    default:
      return outcome({
        command,
        exitCode: EXIT_USAGE,
        fields: { subcommand: options.subcommand },
        diagnostics: [
          packError(
            CLI_DIAGNOSTIC_CODES.packUnknownSubcommand,
            `unknown pack subcommand "${options.subcommand}".`,
            'Use `list`, `resolve` or `check`.',
          ),
        ],
        text: `unknown pack subcommand: ${options.subcommand}`,
      });
  }
}
