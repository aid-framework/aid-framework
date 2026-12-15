/**
 * Reusable accelerator packs: versioned spec fragments a practice composes into a project
 * without forking its base.
 *
 * A pack is a directory under a pack library, `<library>/<name>/<version>/aid.pack.yaml`,
 * beside one or more partial spec documents and any fixture files the fragment references.
 * Composition happens at the **spec layer**: the fragment is merged into the base document,
 * the result is serialized as an ordinary spec, and every existing gate, overlay, generator
 * and runtime sees only that spec. There is no pack-aware IR and no pack-aware runtime.
 *
 * The merge is additive by construction. A pack can add entries the base does not have; it
 * cannot replace or remove anything the base already declares. A fragment that tries to set
 * a different value at an existing path is `cli/pack-conflict`, not a silent override, and
 * `overridable`, `profile`, `project`, `specVersion` and `deployments` are refused outright
 * so a pack cannot open an override contract or change the delivery boundary.
 *
 * A lockfile (`aid.pack.lock.yaml`) pins each pack by name, version and content hash. The
 * hash covers the fragment and fixture bytes, not the prose description, so editing a
 * description does not invalidate a lock while changing a fragment does. `aid pack check`
 * compares the lock against the library and reports current, outdated, modified and missing
 * packs, which gates an upgrade would introduce, and which customer overlays resolve against
 * the locked spec.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Diagnostic } from '@aid-framework/spec';
import { errorDiagnostic, sortDiagnostics } from '@aid-framework/spec';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { CLI_DIAGNOSTIC_CODES } from './diagnostics.js';

export type PackDiagnostic = Diagnostic<string>;

const SLUG = /^[a-z][a-z0-9_-]{0,63}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const SPEC_VERSION = /^\d+\.\d+$/;
const MANIFEST_KEYS = new Set([
  'version',
  'name',
  'packVersion',
  'description',
  'minSpecVersion',
  'requires',
  'fragment',
  'files',
]);

/**
 * Sections a pack fragment may contribute. Delivery-boundary decisions stay in the base:
 * a pack cannot change the profile, the project identity, the spec version, the override
 * contract or the deployment controls a customer review is about.
 */
const ALLOWED_SECTIONS = new Set([
  'types',
  'models',
  'prompts',
  'tools',
  'stores',
  'retrievers',
  'knowledgeBases',
  'gateways',
  'agents',
  'state',
  'guardrails',
  'decisions',
  'memory',
  'observability',
  'evals',
  'pipelines',
]);

export interface PackManifest {
  readonly version: 1;
  readonly name: string;
  readonly packVersion: string;
  readonly description?: string;
  readonly minSpecVersion?: string;
  readonly requiresEnv: readonly string[];
  readonly fragment: string;
  readonly files: readonly string[];
}

export interface PackFile {
  readonly target: string;
  readonly text: string;
}

export interface Pack {
  readonly name: string;
  readonly packVersion: string;
  readonly description?: string;
  readonly minSpecVersion?: string;
  readonly requiresEnv: readonly string[];
  /** The parsed fragment, always a mapping. */
  readonly fragment: Readonly<Record<string, unknown>>;
  readonly files: readonly PackFile[];
  /** Content hash: load-bearing fragment and fixture bytes, independent of path. */
  readonly sha256: string;
  /** The pack directory, library-relative (for diagnostics and reporting). */
  readonly directory: string;
}

export interface PackManifestParseResult {
  readonly manifest?: PackManifest;
  readonly diagnostics: readonly PackDiagnostic[];
}

export interface PackLoadResult {
  readonly pack?: Pack;
  readonly diagnostics: readonly PackDiagnostic[];
}

export interface PackApplication {
  readonly name: string;
  readonly packVersion: string;
  readonly sha256: string;
  readonly added: readonly string[];
}

export interface PackComposeResult {
  readonly value?: Record<string, unknown>;
  readonly text?: string;
  readonly applied: readonly PackApplication[];
  readonly requiredEnv: readonly string[];
  readonly diagnostics: readonly PackDiagnostic[];
}

export interface PackLockEntry {
  readonly name: string;
  readonly packVersion: string;
  readonly sha256: string;
  readonly requiresEnv: readonly string[];
}

export interface PackLock {
  readonly version: 1;
  readonly spec: string;
  readonly resolved: string;
  readonly packs: readonly PackLockEntry[];
}

export interface PackLockParseResult {
  readonly lock?: PackLock;
  readonly diagnostics: readonly PackDiagnostic[];
}

export type PackState = 'current' | 'outdated' | 'modified' | 'missing';

export interface PackCheckEntry {
  readonly name: string;
  readonly packVersion: string;
  readonly state: PackState;
  readonly libraryVersion?: string;
  readonly sha256: string;
  readonly inherits: readonly string[];
}

export interface PackLockCheck {
  readonly lockfile: string;
  readonly spec: string;
  readonly resolved: string;
  readonly state: PackState | 'invalid';
  readonly packs: readonly PackCheckEntry[];
  readonly inherits: readonly string[];
  readonly specState: 'current' | 'outdated' | 'missing' | 'unchecked';
  readonly diagnostics: readonly PackDiagnostic[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function packError(
  code: string,
  message: string,
  file: string,
  path: readonly (string | number)[] = [],
  hint?: string,
): PackDiagnostic {
  return errorDiagnostic({
    code,
    message,
    path: [...path],
    ...(hint === undefined ? {} : { hint }),
    ...{ file },
  });
}

function isSafeRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\\')) return false;
  const normalized = posix.normalize(path);
  return normalized === path && !normalized.startsWith('../') && normalized !== '..';
}

/** Parse a `major.minor` spec version into a comparable pair. */
function versionPair(version: string): readonly [number, number] | undefined {
  if (!SPEC_VERSION.test(version)) return undefined;
  const [major, minor] = version.split('.').map(Number);
  return major === undefined || minor === undefined ? undefined : [major, minor];
}

export function specVersionAtLeast(actual: string, minimum: string): boolean {
  const right = versionPair(minimum);
  if (right === undefined) return false;
  const left = versionPair(actual);
  if (left === undefined) return false;
  return left[0] > right[0] || (left[0] === right[0] && left[1] >= right[1]);
}

function semverParts(version: string): readonly [number, number, number] | undefined {
  if (!SEMVER.test(version)) return undefined;
  const [major, minor, patch] = version.split('.').map(Number);
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  return [major, minor, patch];
}

export function comparePackVersions(left: string, right: string): number {
  const a = semverParts(left);
  const b = semverParts(right);
  if (a === undefined || b === undefined) return left.localeCompare(right);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * Parse and shape-check `aid.pack.yaml`. The manifest is returned only when every field is
 * valid, so a caller never has to decide what half a manifest means.
 */
export function parsePackManifest(text: string, file: string): PackManifestParseResult {
  const diagnostics: PackDiagnostic[] = [];
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packUnreadable,
        `cannot parse the pack manifest: ${describeError(error).split('\n')[0] ?? ''}`,
        file,
        [],
        'A pack manifest is YAML with version, name, packVersion, fragment and files.',
      ),
    );
    return { diagnostics };
  }
  if (!isRecord(parsed)) {
    diagnostics.push(
      packError(CLI_DIAGNOSTIC_CODES.packInvalid, 'the pack manifest must be a mapping.', file, []),
    );
    return { diagnostics };
  }
  for (const key of Object.keys(parsed)) {
    if (!MANIFEST_KEYS.has(key)) {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packInvalid,
          `unknown pack manifest key "${key}".`,
          file,
          [key],
          `Use one of ${[...MANIFEST_KEYS].join(', ')}.`,
        ),
      );
    }
  }
  if (parsed.version !== 1) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        'the pack manifest must declare `version: 1`.',
        file,
        ['version'],
      ),
    );
  }
  if (typeof parsed.name !== 'string' || !SLUG.test(parsed.name)) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        '`name` must be a lowercase slug (a-z, 0-9, _ or -).',
        file,
        ['name'],
      ),
    );
  }
  if (typeof parsed.packVersion !== 'string' || !SEMVER.test(parsed.packVersion)) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        '`packVersion` must be a semantic version such as `1.0.0`.',
        file,
        ['packVersion'],
      ),
    );
  }
  if (parsed.description !== undefined && !isNonEmptyString(parsed.description)) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        '`description` must be a non-empty string when present.',
        file,
        ['description'],
      ),
    );
  }
  if (
    parsed.minSpecVersion !== undefined &&
    (typeof parsed.minSpecVersion !== 'string' || !SPEC_VERSION.test(parsed.minSpecVersion))
  ) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        '`minSpecVersion` must be a spec version such as `0.39`.',
        file,
        ['minSpecVersion'],
      ),
    );
  }

  let requiresEnv: string[] = [];
  if (parsed.requires !== undefined) {
    if (!isRecord(parsed.requires)) {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packInvalid,
          '`requires` must be a mapping with an optional `env` list.',
          file,
          ['requires'],
        ),
      );
    } else {
      for (const key of Object.keys(parsed.requires)) {
        if (key !== 'env') {
          diagnostics.push(
            packError(
              CLI_DIAGNOSTIC_CODES.packInvalid,
              `unknown key "${key}" under \`requires\`.`,
              file,
              ['requires', key],
              'The only supported requirement is `env`.',
            ),
          );
        }
      }
      const env = parsed.requires.env;
      if (env !== undefined) {
        if (!Array.isArray(env) || env.some((entry) => !isNonEmptyString(entry))) {
          diagnostics.push(
            packError(
              CLI_DIAGNOSTIC_CODES.packInvalid,
              '`requires.env` must be a list of non-empty environment variable names.',
              file,
              ['requires', 'env'],
            ),
          );
        } else {
          requiresEnv = [...new Set(env as string[])];
        }
      }
    }
  }

  const fragment = parsed.fragment ?? 'fragment.yaml';
  if (typeof fragment !== 'string' || !isSafeRelativePath(fragment)) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        '`fragment` must be a relative path inside the pack directory.',
        file,
        ['fragment'],
      ),
    );
  }
  let files: string[] = [];
  if (parsed.files !== undefined) {
    if (
      !Array.isArray(parsed.files) ||
      parsed.files.some((entry) => typeof entry !== 'string' || !isSafeRelativePath(entry))
    ) {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packInvalid,
          '`files` must be a list of relative paths inside the pack directory.',
          file,
          ['files'],
        ),
      );
    } else {
      files = [...(parsed.files as string[])];
    }
  }

  if (diagnostics.length > 0) return { diagnostics };
  return {
    manifest: {
      version: 1,
      name: parsed.name as string,
      packVersion: parsed.packVersion as string,
      description: parsed.description as string | undefined,
      minSpecVersion: parsed.minSpecVersion as string | undefined,
      requiresEnv,
      fragment: fragment as string,
      files,
    },
    diagnostics: [],
  };
}

function sha256Of(
  manifest: Pick<
    PackManifest,
    'name' | 'packVersion' | 'minSpecVersion' | 'requiresEnv' | 'fragment' | 'files'
  >,
  fragmentText: string,
  files: readonly PackFile[],
): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify({
      name: manifest.name,
      packVersion: manifest.packVersion,
      minSpecVersion: manifest.minSpecVersion ?? null,
      requiresEnv: manifest.requiresEnv,
      fragment: manifest.fragment,
      files: files.map((file) => file.target),
    }),
  );
  hash.update('\0');
  hash.update(fragmentText);
  for (const file of [...files].sort((a, b) => a.target.localeCompare(b.target))) {
    hash.update('\0');
    hash.update(file.target);
    hash.update('\0');
    hash.update(file.text);
  }
  return hash.digest('hex');
}

/** Parse and validate a fragment document, refusing sections that belong to the base. */
export function parsePackFragment(
  text: string,
  file: string,
): { readonly value?: Record<string, unknown>; readonly diagnostics: readonly PackDiagnostic[] } {
  const diagnostics: PackDiagnostic[] = [];
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        `the pack fragment is not valid YAML: ${describeError(error).split('\n')[0] ?? ''}`,
        file,
      ),
    );
    return { diagnostics };
  }
  if (!isRecord(parsed)) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packInvalid,
        'the pack fragment must be a mapping of spec sections.',
        file,
      ),
    );
    return { diagnostics };
  }
  if (Object.keys(parsed).length === 0) {
    diagnostics.push(
      packError(CLI_DIAGNOSTIC_CODES.packInvalid, 'the pack fragment is empty.', file),
    );
  }
  for (const section of Object.keys(parsed)) {
    if (!ALLOWED_SECTIONS.has(section)) {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packForbiddenSection,
          `a pack fragment may not declare "${section}".`,
          file,
          [section],
          `Packs contribute ${[...ALLOWED_SECTIONS].join(', ')}; the base owns the delivery boundary.`,
        ),
      );
    }
  }
  return diagnostics.length > 0 ? { diagnostics } : { value: parsed, diagnostics };
}

/**
 * Load one pack from a library directory. The library is an absolute path at this layer;
 * diagnostics name the pack-relative file so a reader can open the file in the library.
 */
export function loadPack(libraryDir: string, name: string, packVersion: string): PackLoadResult {
  const directory = posix.join(name, packVersion);
  const manifestPath = join(libraryDir, name, packVersion, 'aid.pack.yaml');
  let manifestText: string;
  try {
    manifestText = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    return {
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packNotFound,
          `pack "${name}@${packVersion}" is not in the library: ${describeError(error)}`,
          `${directory}/aid.pack.yaml`,
          [],
          'Run `aid pack list` to see the packs the library provides.',
        ),
      ],
    };
  }
  const parsed = parsePackManifest(manifestText, `${directory}/aid.pack.yaml`);
  if (parsed.manifest === undefined) return { diagnostics: parsed.diagnostics };
  const manifest = parsed.manifest;
  if (manifest.name !== name || manifest.packVersion !== packVersion) {
    return {
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packInvalid,
          `the manifest at "${directory}/aid.pack.yaml" declares "${manifest.name}@${manifest.packVersion}", not "${name}@${packVersion}".`,
          `${directory}/aid.pack.yaml`,
          ['name'],
        ),
      ],
    };
  }

  const fragmentFile = `${directory}/${manifest.fragment}`;
  let fragmentText: string;
  try {
    fragmentText = readFileSync(join(libraryDir, ...fragmentFile.split('/')), 'utf8');
  } catch (error) {
    return {
      diagnostics: [
        packError(
          CLI_DIAGNOSTIC_CODES.packUnreadable,
          `cannot read the fragment for "${name}@${packVersion}": ${describeError(error)}`,
          fragmentFile,
        ),
      ],
    };
  }
  const fragment = parsePackFragment(fragmentText, fragmentFile);
  if (fragment.value === undefined) return { diagnostics: fragment.diagnostics };

  const files: PackFile[] = [];
  const diagnostics: PackDiagnostic[] = [];
  for (const target of manifest.files) {
    try {
      files.push({
        target,
        text: readFileSync(join(libraryDir, ...directory.split('/'), ...target.split('/')), 'utf8'),
      });
    } catch (error) {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packUnreadable,
          `cannot read fixture "${target}" for "${name}@${packVersion}": ${describeError(error)}`,
          `${directory}/${target}`,
        ),
      );
    }
  }
  if (diagnostics.length > 0) return { diagnostics };

  return {
    pack: {
      name: manifest.name,
      packVersion: manifest.packVersion,
      ...(manifest.description === undefined ? {} : { description: manifest.description }),
      ...(manifest.minSpecVersion === undefined ? {} : { minSpecVersion: manifest.minSpecVersion }),
      requiresEnv: manifest.requiresEnv,
      fragment: fragment.value,
      files,
      sha256: sha256Of(manifest, fragmentText, files),
      directory,
    },
    diagnostics: [],
  };
}

/** Every pack in a library, sorted by name then version, with parse diagnostics kept. */
export function discoverPacks(libraryDir: string): {
  readonly packs: readonly Pack[];
  readonly diagnostics: readonly PackDiagnostic[];
} {
  const packs: Pack[] = [];
  const diagnostics: PackDiagnostic[] = [];
  let names: string[];
  try {
    names = readdirSync(libraryDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SLUG.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packUnreadable,
        `cannot read the pack library: ${describeError(error)}`,
        'packs',
        [],
        'Create `packs/<name>/<version>/aid.pack.yaml`, or pass `--library <dir>`.',
      ),
    );
    return { packs, diagnostics };
  }
  for (const name of names) {
    let versions: string[];
    try {
      versions = readdirSync(join(libraryDir, name), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && SEMVER.test(entry.name))
        .map((entry) => entry.name)
        .sort(comparePackVersions);
    } catch {
      continue;
    }
    for (const version of versions) {
      const loaded = loadPack(libraryDir, name, version);
      diagnostics.push(...loaded.diagnostics);
      if (loaded.pack !== undefined) packs.push(loaded.pack);
    }
  }
  return { packs, diagnostics };
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => deepEqual(item, right[i]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => key in right && deepEqual(left[key], right[key]))
    );
  }
  return false;
}

interface Conflict {
  readonly path: string;
  readonly kind: 'conflict' | 'forbidden';
}

function mergeFragment(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  pack: Pack,
  prefix: string,
  added: string[],
  conflicts: Conflict[],
): void {
  for (const [key, value] of Object.entries(source)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (prefix === '' && !ALLOWED_SECTIONS.has(key)) {
      // parsePackFragment already refuses these; kept as a second line of defence for
      // callers that construct a Pack directly.
      conflicts.push({ path, kind: 'forbidden' });
      continue;
    }
    if (!(key in target) || target[key] === undefined) {
      target[key] = structuredClone(value);
      added.push(path);
      continue;
    }
    const current = target[key];
    if (isRecord(current) && isRecord(value)) {
      mergeFragment(current, value, pack, path, added, conflicts);
      continue;
    }
    if (!deepEqual(current, value)) {
      conflicts.push({ path, kind: 'conflict' });
    }
  }
}

/**
 * Compose pack fragments into a base spec document.
 *
 * The base is never mutated. Every conflict is reported with its document path and pack
 * name, and composition returns no document when any conflict exists, so a caller cannot
 * accidentally write a partial composition.
 */
export function composePacks(
  baseText: string,
  baseFile: string,
  packs: readonly Pack[],
): PackComposeResult {
  const diagnostics: PackDiagnostic[] = [];
  let base: unknown;
  try {
    base = parseYaml(baseText);
  } catch (error) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packUnreadable,
        `the base spec is not valid YAML: ${describeError(error).split('\n')[0] ?? ''}`,
        baseFile,
      ),
    );
    return { applied: [], requiredEnv: [], diagnostics };
  }
  if (!isRecord(base)) {
    diagnostics.push(
      packError(CLI_DIAGNOSTIC_CODES.packInvalid, 'the base spec must be a mapping.', baseFile),
    );
    return { applied: [], requiredEnv: [], diagnostics };
  }

  const specVersion =
    typeof base.specVersion === 'string' ? base.specVersion : String(base.specVersion ?? '');
  const resolved = structuredClone(base) as Record<string, unknown>;
  const applied: PackApplication[] = [];
  const requiredEnv = new Set<string>();

  for (const pack of packs) {
    if (
      pack.minSpecVersion !== undefined &&
      !specVersionAtLeast(specVersion, pack.minSpecVersion)
    ) {
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packVersionUnsupported,
          `pack "${pack.name}@${pack.packVersion}" needs spec version ${pack.minSpecVersion}, and the base declares "${specVersion}".`,
          baseFile,
          ['specVersion'],
          `Raise the base spec to ${pack.minSpecVersion}, or use a pack version that supports ${specVersion || 'this base'}.`,
        ),
      );
      continue;
    }
    const added: string[] = [];
    const conflicts: Conflict[] = [];
    mergeFragment(resolved, pack.fragment, pack, '', added, conflicts);
    if (conflicts.length > 0) {
      for (const conflict of conflicts) {
        diagnostics.push(
          packError(
            conflict.kind === 'forbidden'
              ? CLI_DIAGNOSTIC_CODES.packForbiddenSection
              : CLI_DIAGNOSTIC_CODES.packConflict,
            conflict.kind === 'forbidden'
              ? `pack "${pack.name}@${pack.packVersion}" may not declare "${conflict.path}".`
              : `pack "${pack.name}@${pack.packVersion}" cannot set "${conflict.path}": the base already declares a different value.`,
            baseFile,
            conflict.path.split('.'),
            'Resolve the conflict explicitly in the base spec, or remove the conflicting pack.',
          ),
        );
      }
      continue;
    }
    for (const env of pack.requiresEnv) requiredEnv.add(env);
    applied.push({
      name: pack.name,
      packVersion: pack.packVersion,
      sha256: pack.sha256,
      added,
    });
  }

  if (diagnostics.length > 0) {
    return {
      applied,
      requiredEnv: [...requiredEnv],
      diagnostics: sortDiagnostics(diagnostics),
    };
  }
  return {
    value: resolved,
    text: stringifyYaml(resolved, { lineWidth: 0 }),
    applied,
    requiredEnv: [...requiredEnv],
    diagnostics: [],
  };
}

/**
 * What an upgrade from `older` to `newer` would add that tightens a gate or requires more
 * from the operator. Used for lockfile drift reporting, before anyone pulls the upgrade.
 */
export function stricterChanges(
  older: Readonly<Record<string, unknown>>,
  newer: Readonly<Record<string, unknown>>,
): string[] {
  const changes: string[] = [];
  if (isRecord(newer.evals)) {
    const before = isRecord(older.evals) ? older.evals : {};
    for (const [name, entry] of Object.entries(newer.evals)) {
      if (name in before) continue;
      if (isRecord(entry) && isRecord(entry.gate) && entry.gate.ci === true) {
        changes.push(`eval ${name} (gate.ci)`);
      }
    }
  }
  if (isRecord(newer.guardrails)) {
    const before = isRecord(older.guardrails) ? older.guardrails : {};
    for (const [name, entry] of Object.entries(newer.guardrails)) {
      if (name in before) continue;
      const action = isRecord(entry) && typeof entry.action === 'string' ? entry.action : 'block';
      changes.push(`guardrail ${name} (${action})`);
    }
  }
  // A top-level `state` store: if neither had one, the new pack adds a durable-state
  // requirement to the operator's environment.
  if (newer.state !== undefined && older.state === undefined) {
    changes.push('durable state store');
  }
  return changes;
}

function lockError(
  message: string,
  file: string,
  path: readonly (string | number)[] = [],
  hint?: string,
): PackDiagnostic {
  return packError(CLI_DIAGNOSTIC_CODES.packInvalid, message, file, path, hint);
}

export function serializePackLock(lock: PackLock): string {
  return stringifyYaml(
    {
      version: 1,
      spec: lock.spec,
      resolved: lock.resolved,
      packs: lock.packs.map((entry) => ({
        name: entry.name,
        packVersion: entry.packVersion,
        sha256: entry.sha256,
        ...(entry.requiresEnv.length === 0 ? {} : { requiresEnv: entry.requiresEnv }),
      })),
    },
    { lineWidth: 0 },
  );
}

export function parsePackLock(text: string, file: string): PackLockParseResult {
  const diagnostics: PackDiagnostic[] = [];
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    diagnostics.push(
      packError(
        CLI_DIAGNOSTIC_CODES.packUnreadable,
        `cannot parse the pack lockfile: ${describeError(error).split('\n')[0] ?? ''}`,
        file,
      ),
    );
    return { diagnostics };
  }
  if (!isRecord(parsed)) {
    diagnostics.push(lockError('the pack lockfile must be a mapping.', file));
    return { diagnostics };
  }
  for (const key of Object.keys(parsed)) {
    if (!['version', 'spec', 'resolved', 'packs'].includes(key)) {
      diagnostics.push(lockError(`unknown pack lockfile key "${key}".`, file, [key]));
    }
  }
  if (parsed.version !== 1) {
    diagnostics.push(lockError('the pack lockfile must declare `version: 1`.', file, ['version']));
  }
  if (!isNonEmptyString(parsed.spec)) {
    diagnostics.push(
      lockError('`spec` must name the base spec the lock composes into.', file, ['spec']),
    );
  }
  if (!isNonEmptyString(parsed.resolved)) {
    diagnostics.push(
      lockError('`resolved` must name the composed spec the lock describes.', file, ['resolved']),
    );
  }
  const packs: PackLockEntry[] = [];
  if (!Array.isArray(parsed.packs) || parsed.packs.length === 0) {
    diagnostics.push(lockError('`packs` must be a non-empty list.', file, ['packs']));
  } else {
    parsed.packs.forEach((raw, index) => {
      const at = (key?: string): (string | number)[] =>
        key === undefined ? ['packs', index] : ['packs', index, key];
      if (!isRecord(raw)) {
        diagnostics.push(lockError('each pack entry must be a mapping.', file, at()));
        return;
      }
      if (typeof raw.name !== 'string' || !SLUG.test(raw.name)) {
        diagnostics.push(lockError('pack `name` must be a slug.', file, at('name')));
      }
      if (typeof raw.packVersion !== 'string' || !SEMVER.test(raw.packVersion)) {
        diagnostics.push(
          lockError('`packVersion` must be a semantic version.', file, at('packVersion')),
        );
      }
      if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sha256)) {
        diagnostics.push(
          lockError('`sha256` must be a 64-character lowercase hex digest.', file, at('sha256')),
        );
      }
      const requiresEnv =
        raw.requiresEnv === undefined
          ? []
          : Array.isArray(raw.requiresEnv) && raw.requiresEnv.every(isNonEmptyString)
            ? (raw.requiresEnv as string[])
            : undefined;
      if (requiresEnv === undefined) {
        diagnostics.push(
          lockError(
            '`requiresEnv` must be a list of environment variable names.',
            file,
            at('requiresEnv'),
          ),
        );
      }
      if (diagnostics.length === 0) {
        packs.push({
          name: raw.name as string,
          packVersion: raw.packVersion as string,
          sha256: raw.sha256 as string,
          requiresEnv: requiresEnv ?? [],
        });
      }
    });
  }
  if (diagnostics.length > 0) return { diagnostics };
  return {
    lock: {
      version: 1,
      spec: parsed.spec as string,
      resolved: parsed.resolved as string,
      packs,
    },
    diagnostics: [],
  };
}

/** Path relative to a lockfile directory, POSIX-separated. */
export function lockRelative(lockPath: string, path: string): string {
  const from = posix.dirname(lockPath);
  return from === '.' ? posix.normalize(path) : posix.relative(from, path);
}

/** Resolve a lockfile-relative path against the lockfile's directory. */
export function lockPathOf(lockPath: string, declared: string): string {
  if (posix.isAbsolute(declared)) return declared;
  const directory = posix.dirname(lockPath);
  return posix.normalize(directory === '.' ? declared : posix.join(directory, declared));
}

/**
 * Compare one lockfile's pins with the library and with the composed spec it names.
 *
 * `compose` is deliberately not called here: the caller owns paths and the validation
 * pipeline, and this function answers only what the library and committed bytes say.
 */
export function checkPackLock(
  lock: PackLock,
  lockfile: string,
  libraryDir: string,
  options: { readonly committedResolved?: string; readonly composedText?: string } = {},
): PackLockCheck {
  const packs: PackCheckEntry[] = [];
  const diagnostics: PackDiagnostic[] = [];
  for (const entry of lock.packs) {
    const exact = loadPack(libraryDir, entry.name, entry.packVersion);
    if (exact.pack === undefined) {
      packs.push({
        name: entry.name,
        packVersion: entry.packVersion,
        state: 'missing',
        sha256: entry.sha256,
        inherits: [],
      });
      continue;
    }
    if (exact.pack.sha256 !== entry.sha256) {
      packs.push({
        name: entry.name,
        packVersion: entry.packVersion,
        state: 'modified',
        libraryVersion: exact.pack.packVersion,
        sha256: entry.sha256,
        inherits: [],
      });
      continue;
    }
    let libraryVersion: string | undefined;
    let latest: Pack | undefined;
    let versions: string[] = [];
    try {
      versions = readdirSync(join(libraryDir, entry.name), { withFileTypes: true })
        .filter((item) => item.isDirectory() && SEMVER.test(item.name))
        .map((item) => item.name)
        .sort(comparePackVersions);
    } catch {
      versions = [];
    }
    for (const version of versions) {
      if (comparePackVersions(version, entry.packVersion) > 0) {
        const loaded = loadPack(libraryDir, entry.name, version);
        if (loaded.pack !== undefined) {
          libraryVersion = version;
          latest = loaded.pack;
        }
      }
    }
    if (latest !== undefined) {
      packs.push({
        name: entry.name,
        packVersion: entry.packVersion,
        state: 'outdated',
        libraryVersion,
        sha256: entry.sha256,
        inherits: stricterChanges(exact.pack.fragment, latest.fragment),
      });
      continue;
    }
    packs.push({
      name: entry.name,
      packVersion: entry.packVersion,
      state: 'current',
      libraryVersion: entry.packVersion,
      sha256: entry.sha256,
      inherits: [],
    });
  }

  const worst = (states: readonly PackState[]): PackState => {
    if (states.includes('missing')) return 'missing';
    if (states.includes('modified')) return 'modified';
    if (states.includes('outdated')) return 'outdated';
    return 'current';
  };
  const state = worst(packs.map((pack) => pack.state));
  const inherits = [...new Set(packs.flatMap((pack) => pack.inherits))];

  let specState: PackLockCheck['specState'] = 'unchecked';
  if (options.composedText !== undefined) {
    if (options.committedResolved === undefined) {
      specState = 'missing';
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packOutdated,
          `"${lock.resolved}" is not in the tree, and "${lockfile}" says it is the composed spec.`,
          lock.resolved,
          [],
          `Run \`aid pack resolve ${lock.spec} --out ${lock.resolved} --lock ${lockfile}\` and commit the result.`,
        ),
      );
    } else if (options.committedResolved !== options.composedText) {
      specState = 'outdated';
      diagnostics.push(
        packError(
          CLI_DIAGNOSTIC_CODES.packOutdated,
          `"${lock.resolved}" does not match what "${lock.spec}" composes to with the locked packs.`,
          lock.resolved,
          [],
          `Run \`aid pack resolve ${lock.spec} --out ${lock.resolved} --lock ${lockfile}\` and commit the result.`,
        ),
      );
    } else {
      specState = 'current';
    }
  }

  return {
    lockfile,
    spec: lock.spec,
    resolved: lock.resolved,
    state,
    packs,
    inherits,
    specState,
    diagnostics,
  };
}

/** True when the path exists as a file. Kept here so callers do not repeat the try/catch. */
export function fileExists(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
