/**
 * The portfolio manifest: one file that names every project and customer a practice runs.
 *
 * `aid fleet` already reports the customers of one base spec by discovering overlays. A
 * consultancy serving several solutions needs the row above that -- which projects exist,
 * who owns them, how critical and what stage they are in, and which customer overlays
 * belong to each. The manifest supplies only that structure; a customer row still comes
 * from the overlay, and its health still comes from re-running the gates.
 *
 * Paths in the manifest are relative to the manifest's own directory, the same rule an
 * overlay's `base` uses. Keeping them relative makes a portfolio checkout portable between
 * a laptop and CI. This module is pure: it parses and checks shape, and the command that
 * owns the filesystem resolves the paths.
 */

import { posix } from 'node:path';
import type { Diagnostic } from '@aid-framework/spec';
import { errorDiagnostic } from '@aid-framework/spec';
import { parse as parseYaml } from 'yaml';

import { CLI_DIAGNOSTIC_CODES } from './diagnostics.js';

export const PORTFOLIO_LIFECYCLES = ['build', 'pilot', 'operate', 'retired'] as const;
export type PortfolioLifecycle = (typeof PORTFOLIO_LIFECYCLES)[number];

export const PORTFOLIO_CRITICALITIES = ['low', 'medium', 'high', 'critical'] as const;
export type PortfolioCriticality = (typeof PORTFOLIO_CRITICALITIES)[number];

export interface PortfolioProject {
  readonly id: string;
  /** The project's base spec, relative to the manifest file. */
  readonly base: string;
  /** The accountable team. Falls back to `project.owner` in a resolved spec when absent. */
  readonly owner?: string;
  readonly criticality?: PortfolioCriticality;
  readonly lifecycle: PortfolioLifecycle;
  /** Optional pack lockfile for this project, relative to the manifest file. */
  readonly packs?: string;
  /** Customer overlays for this project, relative to the manifest file. */
  readonly overlays: readonly string[];
}

export interface PortfolioManifest {
  readonly version: 1;
  readonly name?: string;
  /** Root for per-project report artifacts: `<artifacts>/<project>/<customer>/`. */
  readonly artifacts?: string;
  /** Pack library root, relative to the manifest file; defaults to `packs`. */
  readonly packLibrary?: string;
  readonly projects: readonly PortfolioProject[];
}

export interface PortfolioParseResult {
  readonly manifest?: PortfolioManifest;
  readonly diagnostics: readonly Diagnostic<string>[];
}

const SLUG = /^[a-z][a-z0-9._-]{0,63}$/;
const PROJECT_SLUG = /^[a-z][a-z0-9_-]{0,63}$/;
const TOP_LEVEL_KEYS = new Set(['version', 'name', 'artifacts', 'packLibrary', 'projects']);
const PROJECT_KEYS = new Set([
  'id',
  'base',
  'owner',
  'criticality',
  'lifecycle',
  'packs',
  'overlays',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Resolve a manifest-declared path against the manifest's own directory.
 *
 * A manifest-relative path is what lets the same file work from the repository root or a
 * CI checkout. An absolute path is left for `absolutePath` at the filesystem boundary.
 */
export function portfolioPathOf(manifestPath: string, declared: string): string {
  if (posix.isAbsolute(declared)) return declared;
  const directory = posix.dirname(manifestPath);
  return posix.normalize(directory === '.' ? declared : posix.join(directory, declared));
}

/**
 * Parse and shape-check an `aid.portfolio.yaml` document.
 *
 * Shape errors all use `cli/portfolio-invalid` with a path into the document: the fix is
 * always one edit in one field, and the specific path is what makes the message
 * actionable. The manifest is returned only when no error was reported, so a caller never
 * has to decide what half a manifest means.
 */
export function parsePortfolioManifest(text: string, file: string): PortfolioParseResult {
  const diagnostics: Diagnostic<string>[] = [];
  const fail = (message: string, path: (string | number)[], hint?: string): void => {
    diagnostics.push(
      errorDiagnostic({
        code: CLI_DIAGNOSTIC_CODES.portfolioInvalid,
        message,
        path,
        ...(hint === undefined ? {} : { hint }),
        ...{ file },
      }),
    );
  };

  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    diagnostics.push(
      errorDiagnostic({
        code: CLI_DIAGNOSTIC_CODES.portfolioUnreadable,
        message: `cannot parse the portfolio manifest: ${message}`,
        path: [],
        hint: 'The manifest is YAML with `version: 1` and a `projects` list.',
        ...{ file },
      }),
    );
    return { diagnostics };
  }

  if (!isRecord(parsed)) {
    fail('the portfolio manifest must be a mapping, not a list or a scalar.', []);
    return { diagnostics };
  }

  for (const key of Object.keys(parsed)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      fail(
        `unknown portfolio key "${key}".`,
        [key],
        `Use one of ${[...TOP_LEVEL_KEYS].join(', ')}.`,
      );
    }
  }

  if (parsed.version !== 1) {
    fail(
      'the portfolio manifest must declare `version: 1`.',
      ['version'],
      'The version reserves the shape for a future format change.',
    );
  }
  if (parsed.name !== undefined && !isNonEmptyString(parsed.name)) {
    fail('`name` must be a non-empty string when present.', ['name']);
  }
  if (parsed.artifacts !== undefined && !isNonEmptyString(parsed.artifacts)) {
    fail('`artifacts` must be a non-empty path when present.', ['artifacts']);
  }
  if (parsed.packLibrary !== undefined && !isNonEmptyString(parsed.packLibrary)) {
    fail('`packLibrary` must be a non-empty path when present.', ['packLibrary']);
  }

  if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) {
    fail(
      '`projects` must be a non-empty list.',
      ['projects'],
      'Each entry names a project id, its base spec, and the customer overlays that belong to it.',
    );
    return { diagnostics };
  }

  const projects: PortfolioProject[] = [];
  const seenIds = new Set<string>();
  parsed.projects.forEach((raw, index) => {
    const at = (key?: string): (string | number)[] =>
      key === undefined ? ['projects', index] : ['projects', index, key];
    if (!isRecord(raw)) {
      fail(`projects[${index}] must be a mapping.`, at());
      return;
    }
    for (const key of Object.keys(raw)) {
      if (!PROJECT_KEYS.has(key)) {
        fail(
          `unknown project key "${key}".`,
          at(key),
          `Use one of ${[...PROJECT_KEYS].join(', ')}.`,
        );
      }
    }
    if (!isNonEmptyString(raw.id) || !PROJECT_SLUG.test(raw.id)) {
      fail('each project needs an `id` matching `^[a-z][a-z0-9_-]{0,63}$`.', at('id'));
    }
    if (!isNonEmptyString(raw.base)) {
      fail('each project needs a non-empty `base` path to its specification.', at('base'));
    }
    if (raw.owner !== undefined && (!isNonEmptyString(raw.owner) || !SLUG.test(raw.owner))) {
      fail('`owner` must be a team slug such as `platform-support`.', at('owner'));
    }
    if (
      raw.criticality !== undefined &&
      !(PORTFOLIO_CRITICALITIES as readonly string[]).includes(String(raw.criticality))
    ) {
      fail(
        '`criticality` must be one of `low`, `medium`, `high` or `critical`.',
        at('criticality'),
      );
    }
    if (
      raw.lifecycle !== undefined &&
      !(PORTFOLIO_LIFECYCLES as readonly string[]).includes(String(raw.lifecycle))
    ) {
      fail('`lifecycle` must be one of `build`, `pilot`, `operate` or `retired`.', at('lifecycle'));
    }
    if (raw.packs !== undefined && !isNonEmptyString(raw.packs)) {
      fail(
        '`packs` must be a non-empty path to the project pack lockfile when present.',
        at('packs'),
      );
    }
    if (
      !Array.isArray(raw.overlays) ||
      raw.overlays.length === 0 ||
      raw.overlays.some((overlay) => !isNonEmptyString(overlay))
    ) {
      fail(
        'each project needs a non-empty `overlays` list of paths to customer overlays.',
        at('overlays'),
      );
    } else if (new Set(raw.overlays).size !== raw.overlays.length) {
      fail('`overlays` must not name the same path twice.', at('overlays'));
    }

    if (isNonEmptyString(raw.id)) {
      if (seenIds.has(raw.id)) {
        fail(`project id "${raw.id}" is declared more than once.`, at('id'));
      }
      seenIds.add(raw.id);
    }

    if (
      isNonEmptyString(raw.id) &&
      PROJECT_SLUG.test(raw.id) &&
      isNonEmptyString(raw.base) &&
      Array.isArray(raw.overlays) &&
      raw.overlays.length > 0 &&
      raw.overlays.every((overlay) => isNonEmptyString(overlay)) &&
      (raw.owner === undefined || (isNonEmptyString(raw.owner) && SLUG.test(raw.owner))) &&
      (raw.criticality === undefined ||
        (PORTFOLIO_CRITICALITIES as readonly string[]).includes(String(raw.criticality))) &&
      (raw.lifecycle === undefined ||
        (PORTFOLIO_LIFECYCLES as readonly string[]).includes(String(raw.lifecycle))) &&
      (raw.packs === undefined || isNonEmptyString(raw.packs))
    ) {
      projects.push({
        id: raw.id,
        base: raw.base,
        ...(raw.owner === undefined ? {} : { owner: raw.owner }),
        ...(raw.criticality === undefined
          ? {}
          : { criticality: raw.criticality as PortfolioCriticality }),
        lifecycle: (raw.lifecycle as PortfolioLifecycle | undefined) ?? 'operate',
        ...(raw.packs === undefined ? {} : { packs: raw.packs }),
        overlays: raw.overlays as string[],
      });
    }
  });

  if (diagnostics.length > 0) return { diagnostics };

  return {
    manifest: {
      version: 1,
      ...(parsed.name === undefined ? {} : { name: parsed.name as string }),
      ...(parsed.artifacts === undefined ? {} : { artifacts: parsed.artifacts as string }),
      ...(parsed.packLibrary === undefined ? {} : { packLibrary: parsed.packLibrary as string }),
      projects,
    },
    diagnostics,
  };
}
