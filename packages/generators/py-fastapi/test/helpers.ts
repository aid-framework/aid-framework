/**
 * Shared fixtures for this package's suite.
 *
 * Every test drives the generator the way a caller does -- spec text in, plan out --
 * and the spec it drives is the committed example. That is deliberate: the example is
 * the fixture, so the tree a reader can open and the bytes the golden test compares
 * cannot drift apart, and there is no second copy of the output to keep in sync.
 *
 * The plan is built once per process. It is a pure function of the IR, so rebuilding it
 * per test would re-prove the same thing at the cost of re-running the whole pipeline.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AidManifest, AidManifestProvenance, Plan } from '@aid-framework/generator-sdk';
import {
  CI_WORKFLOW_PATH,
  EVALS_WORKFLOW_PATH,
  INFRA_PLAN_WORKFLOW_PATH,
  parseAidManifestJson,
  sortByPath,
  TRACE_COLLECTION_WORKFLOW_PATH,
} from '@aid-framework/generator-sdk';
import type { IR } from '@aid-framework/ir';
import { buildIR, runGates } from '@aid-framework/ir';
import {
  AGENT_EVAL_TARGET_MIN_VERSION,
  checkSpecText,
  RUN_STATE_MIN_VERSION,
  type SpecVersion,
  specVersionAtLeast,
} from '@aid-framework/spec';

import { PY_FASTAPI_MANIFEST, PY_FASTAPI_TARGET, planPyFastApi } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = resolve(here, '..', '..', '..', '..');

/** The example app root: the directory the plan's paths are relative to. */
export const EXAMPLE_ROOT = join(REPO_ROOT, 'examples', 'support-copilot');
export const EXAMPLE_SPEC_PATH = join(EXAMPLE_ROOT, 'app', 'app.spec.yaml');
export const EXAMPLE_MANIFEST_PATH = join(EXAMPLE_ROOT, 'app', 'aid.manifest.json');

/** Directories that hold interpreter and linter caches rather than generated output. */
const CACHE_DIRS = new Set([
  '.git',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '__pycache__',
  'node_modules',
]);

/** A path inside the example's app directory, POSIX-joined, as the plan holds it. */
export function exampleAppPath(...segments: string[]): string {
  return ['app', ...segments].join('/');
}

/** A plan-relative path as an absolute OS path. */
export function absoluteFor(planPath: string): string {
  return join(EXAMPLE_ROOT, ...planPath.split('/'));
}

export interface SpecDiagnostic {
  severity: string;
  message: string;
  path?: readonly (string | number)[];
}

/**
 * Diagnostics as the CLI prints them. Rendered here rather than through
 * `formatDiagnostics` because this suite collects diagnostics from two packages whose
 * shapes agree structurally but not nominally.
 */
export function renderDiagnostics(diagnostics: readonly SpecDiagnostic[]): string {
  return diagnostics
    .map((line) => {
      const where = (line.path ?? []).join('.') || '<document>';
      return `  ${line.severity}: ${where}: ${line.message}`;
    })
    .join('\n');
}

function requireNoErrors(stage: string, diagnostics: readonly SpecDiagnostic[]): void {
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  if (errors.length === 0) return;
  throw new Error(`${stage}:\n${renderDiagnostics(errors)}`);
}

export interface ExampleBuild {
  ir: IR;
  plan: Plan;
}

/** Spec text to a checked, gated IR -- stopping before this target's own plan checks. */
export function lowerForSpecText(text: string, file = EXAMPLE_SPEC_PATH): IR {
  const spec = checkSpecText(text, { file });
  requireNoErrors('the spec did not pass the spec checks', spec.diagnostics);
  if (spec.value === undefined) {
    throw new Error('the spec parsed to nothing');
  }

  const { ir, diagnostics } = buildIR(spec.value, { file });
  requireNoErrors('the spec did not lower to an IR', diagnostics);

  const gates = runGates(ir, {
    targetCapabilities: { [PY_FASTAPI_TARGET]: PY_FASTAPI_MANIFEST.capabilities },
  });
  requireNoErrors('the IR did not pass the build gates', gates.diagnostics);

  return ir;
}

/** Spec text to a plan, through the same checks and gates the CLI will run. */
export function buildForSpecText(text: string, file = EXAMPLE_SPEC_PATH): ExampleBuild {
  const spec = checkSpecText(text, { file });
  requireNoErrors('the spec did not pass the spec checks', spec.diagnostics);
  if (spec.value === undefined) {
    throw new Error('the spec parsed to nothing');
  }

  const { ir, diagnostics } = buildIR(spec.value, { file });
  requireNoErrors('the spec did not lower to an IR', diagnostics);

  // The catalog is injected rather than defaulted, exactly as the CLI injects it: the
  // gate's own fallback is `@aid-framework/ir`'s placeholder vocabulary, which is narrower than
  // this target's declaration and would reject a spec this generator emits.
  const gates = runGates(ir, {
    targetCapabilities: { [PY_FASTAPI_TARGET]: PY_FASTAPI_MANIFEST.capabilities },
  });
  requireNoErrors('the IR did not pass the build gates', gates.diagnostics);

  return { ir, plan: planPyFastApi(ir) };
}

/** The example's spec as authored. Read fresh, so a test can plan it more than once. */
export function exampleSpecText(): string {
  return readFileSync(EXAMPLE_SPEC_PATH, 'utf8');
}

/**
 * The example at `version`, with what that version cannot express removed.
 *
 * The example is the only fixture, so a plain version rewrite would produce a spec that
 * is refused for a reason unrelated to whatever the caller is testing: it declares an
 * `agent:` eval, which the spec layer refuses below `AGENT_EVAL_TARGET_MIN_VERSION`, and a
 * `state:` block, which it refuses below `RUN_STATE_MIN_VERSION`. Each section is dropped
 * when the target version predates it. That is the honest reconstruction of what the
 * example looked like at that version, rather than a second hand-maintained fixture that
 * could drift from this one.
 *
 * The rewrite is asserted: a silent no-op here would leave the caller testing the current
 * version while believing it tested an old one.
 */
export function exampleSpecTextAt(version: SpecVersion): string {
  let text = exampleSpecText().replace(/^specVersion: "[^"]*"$/m, `specVersion: "${version}"`);
  if (!text.includes(`specVersion: "${version}"`)) {
    throw new Error(`the example does not declare a replaceable specVersion for ${version}`);
  }
  if (!specVersionAtLeast(version, '0.41')) {
    // The observability block declares 0.41-only content and archive fields; an older
    // version could not have carried it, so drop it the same way older sections are.
    text = text.replace(/^observability:\n(?:(?: {2}| {4}).*\n)*\n?/m, '');
  }
  if (!specVersionAtLeast(version, '0.26')) {
    // Deployment identity is a 0.26 field, and the example now declares one so a 0.41
    // pause-capable agent satisfies the resume owner-binding gate.
    text = text.replace(/^ {4}identity:\n(?: {6}.*\n)+/m, '');
  } else if (!specVersionAtLeast(version, '0.33')) {
    text = text.replace(/^ {6}verifiedBy:.*\n/m, '');
  }
  let lines = text.split('\n');
  if (!specVersionAtLeast(version, RUN_STATE_MIN_VERSION)) {
    lines = withoutSection(lines, 'state:', 'agents:');
  }
  if (!specVersionAtLeast(version, AGENT_EVAL_TARGET_MIN_VERSION)) {
    lines = withoutSection(lines, '  refund_trajectory:', 'pipelines:');
  }
  return lines.join('\n');
}

/**
 * `lines` with the section that starts at `heading` and ends at `until` removed.
 *
 * The comment block above the heading goes with it: a derived spec that kept a comment
 * about a section it does not declare would describe a document that is not there.
 */
function withoutSection(lines: string[], heading: string, until: string): string[] {
  const start = lines.indexOf(heading);
  const end = lines.indexOf(until);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`the example no longer declares ${heading} before ${until}`);
  }
  let from = start;
  while (from > 0 && (lines[from - 1] ?? '').trimStart().startsWith('#')) from -= 1;
  return [...lines.slice(0, from), '', ...lines.slice(end)];
}

let exampleBuild: ExampleBuild | undefined;

/** The example's spec, checked, lowered, gated and planned. Built at most once. */
export function example(): ExampleBuild {
  exampleBuild ??= buildForSpecText(exampleSpecText());
  return exampleBuild;
}

export function examplePlan(): Plan {
  return example().plan;
}

/** Every file on disk under `root`, POSIX-keyed and relative to it, caches excluded. */
export function readTree(root: string): Map<string, string> {
  const files = new Map<string, string>();

  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (CACHE_DIRS.has(entry.name)) continue;
        walk(join(directory, entry.name));
        continue;
      }
      const absolute = join(directory, entry.name);
      const key = relative(root, absolute).split(sep).join('/');
      files.set(key, readFileSync(absolute, 'utf8'));
    }
  };

  walk(root);
  return files;
}

/**
 * The scaffold files the example keeps exactly as the generator wrote them.
 *
 * Workflows plus the dependency manifests and package marker. A scaffold file is created
 * once and then the developer's -- `drift` never compares one -- so pinning these is a
 * fixture choice, not a product rule: it is what makes a change to the emitted scaffold
 * show up as a diff instead of landing silently. Everything the example did not ship as
 * generated is left out, and {@link pinnedPlanFiles} drops the same paths from the plan.
 */
const PINNED_SCAFFOLD_PATHS = [
  CI_WORKFLOW_PATH,
  EVALS_WORKFLOW_PATH,
  INFRA_PLAN_WORKFLOW_PATH,
  TRACE_COLLECTION_WORKFLOW_PATH,
  'pyproject.toml',
  'requirements.txt',
  'app/__init__.py',
  'tests/test_generated_tree.py',
] as const;

/**
 * The managed tiers as the example ships them, POSIX-keyed: `generated/` and `business/`
 * app-relative, scaffold files at their project-relative path.
 *
 * Everything else in the example -- the spec, the entrypoint, the README -- is
 * hand-written and belongs to no tier, so including it would report the whole project as
 * stray.
 */
export function shippedManagedTree(): Map<string, string> {
  const tree = readTree(join(EXAMPLE_ROOT, 'app'));
  const managed = new Map<string, string>();

  for (const [path, content] of tree) {
    if (path.startsWith('generated/') || path.startsWith('business/')) {
      managed.set(exampleAppPath(path), content);
    }
  }

  for (const path of PINNED_SCAFFOLD_PATHS) {
    const absolute = join(EXAMPLE_ROOT, path);
    if (existsSync(absolute)) managed.set(path, readFileSync(absolute, 'utf8'));
  }

  return managed;
}

/**
 * The plan's files, less the scaffold files this package does not pin.
 *
 * `diffTree` counts a plan file that the tree lacks as `missing`, so the plan side has to
 * be filtered the same way the tree is.
 */
export function pinnedPlanFiles(): Plan['files'] {
  const pinned = new Set<string>(PINNED_SCAFFOLD_PATHS);
  return examplePlan().files.filter((file) => file.owner !== 'scaffold' || pinned.has(file.path));
}

/** The generated tier alone, from the same read as {@link shippedManagedTree}. */
export function shippedGeneratedTree(): Map<string, string> {
  const generated = new Map<string, string>();
  for (const [path, content] of shippedManagedTree()) {
    if (path.startsWith('app/generated/')) generated.set(path, content);
  }
  return generated;
}

/** The plan's files by owner, which is what the golden comparison and manifest check use. */
export function planFilesByOwner(
  owner: string,
): { path: string; content: string; owner: string }[] {
  return examplePlan().files.filter((file) => file.owner === owner);
}

/** A copy of a tree with one file's content replaced. */
export function withRewrite(
  tree: ReadonlyMap<string, string>,
  path: string,
  mutate: (content: string) => string,
): Map<string, string> {
  const next = new Map(tree);
  const current = next.get(path);
  if (current === undefined) throw new Error(`${path} is not in the tree`);
  next.set(path, mutate(current));
  return next;
}

/** A copy of a tree with one file removed. */
export function without(tree: ReadonlyMap<string, string>, path: string): Map<string, string> {
  const next = new Map(tree);
  if (!next.delete(path)) throw new Error(`${path} is not in the tree`);
  return next;
}

/** A file's content at a plan-relative path, or `undefined` when it is absent. */
export function onDisk(planPath: string): string | undefined {
  try {
    return readFileSync(absoluteFor(planPath), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The layout the generator declares, needed to read back a manifest it wrote. */
export const MANIFEST_LAYOUT = {
  generatedDir: 'app/generated',
  businessDir: 'app/business',
} as const;

/** The manifest the example ships, parsed the way a caller reads it back. */
export function shippedManifest(): AidManifest {
  const parsed = parseAidManifestJson(readFileSync(EXAMPLE_MANIFEST_PATH, 'utf8'), MANIFEST_LAYOUT);
  requireNoErrors('the committed aid.manifest.json did not parse', parsed.diagnostics);
  if (parsed.manifest === undefined) {
    throw new Error('the committed aid.manifest.json parsed to no manifest');
  }
  return parsed.manifest;
}

/** The provenance a run of this generator records. */
export function provenanceFor(ir: IR): AidManifestProvenance {
  return {
    generator: PY_FASTAPI_MANIFEST.name,
    generatorVersion: PY_FASTAPI_MANIFEST.version,
    irVersion: ir.irVersion,
  };
}

/** The plan's files as a path-to-content map, for comparisons that ignore order. */
export function fileMap(files: readonly { path: string; content: string }[]): Map<string, string> {
  return new Map(files.map((file) => [file.path, file.content]));
}

export type TreeMismatch =
  | { kind: 'missing'; path: string }
  | { kind: 'content'; path: string }
  | { kind: 'extra'; path: string };

/**
 * How a set of expected files differs from what is on disk.
 *
 * Pure, so its branches are reachable without a filesystem: a tree that matches, one
 * that is missing a file, one whose bytes differ, and one with a file the plan does not
 * account for.
 *
 * Bytes are compared only for generated files. A `business` file belongs to the
 * developer -- the example's implemented tool deliberately differs from the seed that
 * created it -- so for those the only thing that can be asserted is that they are still
 * there. That is not a weaker check than it looks: an emitter that mislabelled a
 * business seed as generated would put the untouched seed's content in the plan and be
 * caught by the byte comparison on the next line.
 */
export function diffTree(
  expected: readonly { path: string; content: string; owner: string }[],
  actual: ReadonlyMap<string, string>,
): TreeMismatch[] {
  const mismatches: TreeMismatch[] = [];
  const planned = new Set<string>();

  for (const file of expected) {
    planned.add(file.path);
    const found = actual.get(file.path);
    if (found === undefined) mismatches.push({ kind: 'missing', path: file.path });
    else if (file.owner === 'generated' && found !== file.content) {
      mismatches.push({ kind: 'content', path: file.path });
    }
  }

  for (const path of actual.keys()) {
    if (!planned.has(path)) mismatches.push({ kind: 'extra', path });
  }

  return sortByPath(mismatches);
}

/** The first line on which two versions of a file disagree, for a readable failure. */
export function firstDifference(expected: string, actual: string): string {
  const expectedLines = expected.split('\n');
  const actualLines = actual.split('\n');
  const limit = Math.max(expectedLines.length, actualLines.length);

  for (let index = 0; index < limit; index += 1) {
    const left = expectedLines[index];
    const right = actualLines[index];
    if (left === right) continue;
    return [
      `line ${index + 1}:`,
      `  plan:   ${JSON.stringify(left ?? null)}`,
      `  on disk: ${JSON.stringify(right ?? null)}`,
    ].join('\n');
  }
  return 'the files differ without differing on any line';
}

export function formatMismatches(
  mismatches: readonly TreeMismatch[],
  tree: ReadonlyMap<string, string>,
): string {
  const plan = examplePlan();
  return mismatches
    .map((mismatch) => {
      if (mismatch.kind === 'content') {
        const expected = plan.files.find((file) => file.path === mismatch.path)?.content ?? '';
        return `content: ${mismatch.path}\n${firstDifference(expected, tree.get(mismatch.path) ?? '')}`;
      }
      return `${mismatch.kind}: ${mismatch.path}`;
    })
    .join('\n');
}

/**
 * The quoted string literals on a line, in order, scanned rather than matched.
 *
 * A scan keeps this linear: a regex over repeated quoted groups is exactly the
 * polynomial-backtracking shape that gets flagged, and there is no reason to write one
 * when the grammar here is a quote, some characters, a quote.
 */
export function quotedSegments(text: string): string[] {
  const segments: string[] = [];
  let index = 0;

  while (index < text.length) {
    if (text[index] !== '"') {
      index += 1;
      continue;
    }
    const close = text.indexOf('"', index + 1);
    if (close === -1) break;
    segments.push(text.slice(index + 1, close));
    index = close + 1;
  }

  return segments;
}

/** The right-hand side of the first `NAME = ` assignment in `source`. */
export function assignedValue(source: string, name: string): string | undefined {
  const marker = `\n${name} = `;
  const start = source.indexOf(marker);
  if (start === -1) return undefined;
  const from = start + marker.length;
  const end = source.indexOf('\n', from);
  return end === -1 ? source.slice(from) : source.slice(from, end);
}

/** The first quoted literal in a right-hand-side expression, unquoted. */
export function literalString(expression: string | undefined): string | undefined {
  return expression === undefined ? undefined : quotedSegments(expression)[0];
}
