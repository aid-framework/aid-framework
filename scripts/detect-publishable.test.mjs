/**
 * Tests for the publish detector, which decides what the publish workflow may ship.
 *
 * Two properties matter. The first is that, run against the real repository, it publishes
 * exactly the artifacts `release.config.json` lists and nothing else -- so a manifest
 * drifting in or out of publishability breaks this test, not a fixture. The second is that
 * it is not a stub that always finds everything: the fixture cases show each rule excluding
 * a manifest on its own, and the real repository is probed one version ahead of the stamped
 * manifests, so a detector that cannot fail cannot pass.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  detect,
  formatDetection,
  parseProjectTable,
  releasedVersionFromGit,
  stripTagPrefix,
} from './detect-publishable.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

/**
 * The artifacts the release publishes. Spelled out rather than derived from
 * `release.config.json`, so dropping or adding a package has to be a conscious edit here
 * too. Already sorted; the detector's order comes from a directory walk.
 */
const RELEASE_ARTIFACTS = [
  'packages/cli/package.json',
  'packages/generator-sdk/package.json',
  'packages/generators/py-fastapi/package.json',
  'packages/generators/ts-vercel/package.json',
  'packages/ir/package.json',
  'packages/spec/package.json',
  'packages/trace-provider-azure/package.json',
  'packages/trace-provider-gcs/package.json',
  'packages/trace-provider-s3/package.json',
  'runtimes/python/pyproject.toml',
  'runtimes/typescript/package.json',
];

/** @type {string[]} */
const temporaryRoots = [];

/** @returns {string} A fresh directory that is removed after the test. */
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'aid-publish-'));
  temporaryRoots.push(root);
  return root;
}

/**
 * @param {string} root
 * @param {string} path
 * @param {string} content
 */
function write(root, path, content) {
  const target = join(root, ...path.split('/'));
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
}

/**
 * The publishable paths in a detection, as repository-style paths.
 *
 * @param {ReturnType<typeof detect>} detection
 * @returns {string[]}
 */
function publishablePaths(detection) {
  return detection.publishable.map((candidate) => candidate.path);
}

afterEach(() => {
  while (temporaryRoots.length > 0) {
    rmSync(/** @type {string} */ (temporaryRoots.pop()), { force: true, recursive: true });
  }
});

describe('detect against this repository', () => {
  it('publishes every artifact at the version the manifests all declare', () => {
    const { version } = parseProjectTable(
      readFileSync(join(repoRoot, 'runtimes', 'python', 'pyproject.toml'), 'utf8'),
    );
    expect(version).not.toBeNull();
    expect(version).not.toBe('0.0.0');

    const detection = detect({ root: repoRoot, version });

    // `stamp` writes one version into every manifest, so a disagreement here is exactly
    // the drift that would silence the release.
    expect(publishablePaths(detection).sort()).toEqual(RELEASE_ARTIFACTS);
  });

  it('refuses every artifact when the tag is ahead of the stamped manifests', () => {
    const detection = detect({ root: repoRoot, version: '99.0.0' });

    expect(publishablePaths(detection)).toEqual([]);
    // Not vacuous: each release artifact was seen and refused by claim 3, not missed.
    const released = detection.candidates.filter((candidate) =>
      RELEASE_ARTIFACTS.includes(candidate.path),
    );
    expect(released).toHaveLength(RELEASE_ARTIFACTS.length);
    expect(released.every((candidate) => candidate.status === 'unreleased-version')).toBe(true);
  });

  it('never publishes an example, whatever the released version is', () => {
    const detection = detect({ root: repoRoot, version: '99.0.0' });
    // Three examples, refused for two different reasons: both Python examples sit outside
    // the workspace, the TypeScript one is a workspace member marked `private`. Asserting
    // the set keeps this independent of whichever example the scan reaches first.
    const exampleCandidates = detection.candidates.filter((candidate) =>
      candidate.path.startsWith('examples/'),
    );

    expect(exampleCandidates.map((candidate) => candidate.path).sort()).toEqual([
      'examples/guarded-reply/pyproject.toml',
      'examples/support-copilot-ts/package.json',
      'examples/support-copilot/pyproject.toml',
    ]);
    expect(exampleCandidates.filter((candidate) => candidate.status === 'publishable')).toEqual([]);
    for (const path of [
      'examples/guarded-reply/pyproject.toml',
      'examples/support-copilot/pyproject.toml',
    ]) {
      expect(exampleCandidates.find((candidate) => candidate.path === path)?.status).toBe(
        'outside-workspace',
      );
    }
  });

  it('never publishes the 0.0.0 workspace placeholder, even when it matches', () => {
    const detection = detect({ root: repoRoot, version: '0.0.0' });

    expect(publishablePaths(detection)).toEqual([]);
  });

  it('finds nothing when no release has been tagged', () => {
    const detection = detect({ root: repoRoot, version: null });

    expect(detection.version).toBeNull();
    expect(publishablePaths(detection)).toEqual([]);
  });

  it('reads the released version from the tag, without the tag prefix', () => {
    const version = releasedVersionFromGit(repoRoot);

    // A shallow checkout has no tags; that is a "nothing has been released" answer rather
    // than a wrong one, and the publish workflow passes the tag explicitly anyway.
    if (version !== null) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('reads the version out of a directory that has no release config', () => {
    expect(releasedVersionFromGit(scratch())).toBeNull();
  });
});

describe('stripTagPrefix', () => {
  it('turns a release tag into the version a manifest declares', () => {
    expect(stripTagPrefix('v0.1.5', 'v')).toBe('0.1.5');
  });

  it('leaves a version alone when there is no prefix to strip', () => {
    expect(stripTagPrefix('0.1.5', '')).toBe('0.1.5');
    expect(stripTagPrefix('v0.1.5', '')).toBe('v0.1.5');
  });

  it('does not strip a prefix that is not there', () => {
    expect(stripTagPrefix('release-0.1.5', 'v')).toBe('release-0.1.5');
  });
});

describe('detect over a fixture workspace', () => {
  it('publishes a manifest that matches the release', () => {
    const root = scratch();
    write(
      root,
      'packages/thing/package.json',
      JSON.stringify({ name: '@aid/thing', version: '2.0.0' }),
    );

    const detection = detect({ root, version: '2.0.0' });

    expect(publishablePaths(detection)).toEqual(['packages/thing/package.json']);
    expect(detection.publishable[0]).toMatchObject({
      registry: 'npm',
      name: '@aid/thing',
      version: '2.0.0',
      status: 'publishable',
    });
  });

  it('skips private manifests', () => {
    const root = scratch();
    write(
      root,
      'package.json',
      JSON.stringify({ name: 'aid-framework', version: '2.0.0', private: true }),
    );

    const detection = detect({ root, version: '2.0.0' });

    expect(publishablePaths(detection)).toEqual([]);
    const [candidate] = detection.candidates;
    expect(candidate?.status).toBe('private');
  });

  it('skips the 0.0.0 placeholder even when that is the released version', () => {
    const root = scratch();
    write(root, 'packages/thing/package.json', JSON.stringify({ name: 'thing', version: '0.0.0' }));

    const detection = detect({ root, version: '0.0.0' });

    expect(publishablePaths(detection)).toEqual([]);
    expect(detection.candidates[0]?.status).toBe('placeholder');
  });

  it('skips a manifest whose version is not the release', () => {
    const root = scratch();
    write(root, 'packages/thing/package.json', JSON.stringify({ name: 'thing', version: '1.9.9' }));

    expect(publishablePaths(detect({ root, version: '2.0.0' }))).toEqual([]);
    const [candidate] = detect({ root, version: '2.0.0' }).candidates;
    expect(candidate?.status).toBe('unreleased-version');
  });

  it('skips a manifest that declares no usable version', () => {
    const root = scratch();
    write(root, 'packages/thing/package.json', JSON.stringify({ name: 'thing' }));
    write(root, 'pyproject.toml', '[project]\nname = "dynamic-thing"\ndynamic = ["version"]\n');

    const detection = detect({ root, version: '2.0.0' });

    expect(publishablePaths(detection)).toEqual([]);
    expect(detection.candidates.map((candidate) => candidate.status)).toEqual([
      'unreleased-version',
      'dynamic-version',
    ]);
  });

  it('ignores build output and dependency trees', () => {
    const root = scratch();
    write(
      root,
      'node_modules/thing/package.json',
      JSON.stringify({ name: 'vendored', version: '2.0.0' }),
    );
    write(root, 'dist/package.json', JSON.stringify({ name: 'built', version: '2.0.0' }));

    expect(publishablePaths(detect({ root, version: '2.0.0' }))).toEqual([]);
    expect(detect({ root, version: '2.0.0' }).candidates).toEqual([]);
  });

  it('fails loudly on a manifest that is not a JSON object', () => {
    const root = scratch();
    write(root, 'packages/thing/package.json', '["not", "an", "object"]\n');

    expect(() => detect({ root, version: '2.0.0' })).toThrow(/packages\/thing\/package\.json/);
  });
});

describe('parseProjectTable', () => {
  it('reads name and version from the project table', () => {
    expect(parseProjectTable('[project]\nname = "pkg"\nversion = "1.2.3"\n')).toEqual({
      name: 'pkg',
      version: '1.2.3',
    });
  });

  it('stops at the next table', () => {
    const text = '[project]\nname = "pkg"\n\n[tool.thing]\nversion = "9.9.9"\n';

    expect(parseProjectTable(text)).toEqual({ name: 'pkg', version: null });
  });

  it('ignores keys that are not in the project table', () => {
    expect(parseProjectTable('[tool.uv]\nname = "pkg"\nversion = "1.2.3"\n')).toEqual({
      name: null,
      version: null,
    });
  });

  it('ignores comments and blank lines', () => {
    const text = '# a comment\n[project]\n# another\nname = "pkg"\nversion = "1.2.3"\n';

    expect(parseProjectTable(text)).toEqual({ name: 'pkg', version: '1.2.3' });
  });
});

describe('formatDetection', () => {
  it('names the version, the count, and the reason for every candidate', () => {
    const root = scratch();
    write(root, 'packages/thing/package.json', JSON.stringify({ name: 'thing', version: '2.0.0' }));

    const text = formatDetection(detect({ root, version: '2.0.0' }));

    expect(text).toContain('release version: 2.0.0');
    expect(text).toContain('publishable: 1');
    expect(text).toMatch(/publishable\s+npm\s+thing@2\.0\.0\s+packages\/thing\/package\.json/);
  });

  it('says so when nothing has been released', () => {
    const text = formatDetection(detect({ root: scratch(), version: null }));

    expect(text).toContain('(unknown -- nothing has been released)');
    expect(text).toContain('publishable: 0');
  });
});
