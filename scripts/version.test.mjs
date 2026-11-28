/**
 * Tests for the release gate. The property that matters is that a docs-only or
 * CI-only merge cannot cut a release while a mixed docs+code merge does. The real
 * `release.config.json` is imported rather than a copy, so a rule change there has
 * to face these assertions.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  decide,
  declaredVersion,
  formatVersion,
  isReleasable,
  latestReleaseTag,
  matchingRule,
  nextVersion,
  packageFor,
  parseConfig,
  parseVersionTag,
  projectVersion,
  stampDrift,
} from './version.mjs';

const root = new URL('../', import.meta.url);
const config = parseConfig(
  JSON.parse(readFileSync(fileURLToPath(new URL('release.config.json', root)), 'utf8')),
);

/**
 * Convenience: run the real gate over a set of changed paths.
 *
 * @param {string[]} changedPaths
 * @param {{ tags?: string[], force?: boolean, cfg?: ReturnType<typeof parseConfig> }} [options]
 * @returns {ReturnType<typeof decide>}
 */
function decideFor(changedPaths, { tags = [], force = false, cfg = config } = {}) {
  return decide({ tags, changedPaths, force, config: cfg });
}

describe('the committed release config', () => {
  it('is repo-wide with a patch bump and a bootstrap version', () => {
    expect(config.mode).toBe('repo-wide');
    expect(config.bump).toBe('patch');
    expect(config.bootstrapVersion).toBe('0.1.0');
    expect(config.tagPrefix).toBe('v');
  });

  it('has a reason for every non-releasable rule', () => {
    expect(config.nonReleasable.length).toBeGreaterThan(0);
    for (const rule of config.nonReleasable) {
      expect(rule.reason, `rule ${rule.pattern} has no reason`).not.toBe('');
    }
  });

  it('treats the lockfile as derived and says why', () => {
    const lockfile = (config.derived ?? []).find((rule) =>
      new RegExp(rule.pattern).test('pnpm-lock.yaml'),
    );
    expect(lockfile, 'pnpm-lock.yaml must be listed under "derived"').toBeDefined();
    expect(lockfile?.reason).not.toBe('');
  });
});

describe('the first release', () => {
  it('bootstraps to v0.1.0 when no tags exist', () => {
    const decision = decideFor(['packages/spec/package.json']);

    expect(decision.release).toBe(true);
    expect(decision.version).toBe('v0.1.0');
    expect(decision.tag).toBe('v0.1.0');
    expect(decision.currentVersion).toBeNull();
  });

  it('increments the patch from the greatest existing tag', () => {
    const decision = decideFor(['packages/spec/src/index.ts'], {
      tags: ['v0.1.0', 'v0.1.1', 'v0.3.0', 'not-a-release'],
    });

    expect(decision.version).toBe('v0.3.1');
    expect(decision.currentVersion).toBe('v0.3.0');
  });

  it('bootstraps even though the repository has non-release tags', () => {
    expect(
      decideFor(['runtimes/python/aid_runtime/__init__.py'], { tags: ['nightly'] }).version,
    ).toBe('v0.1.0');
  });
});

describe('path-based release gating', () => {
  it('does not release for a docs-only change', () => {
    const decision = decideFor(['docs/design.md']);

    expect(decision.release).toBe(false);
    expect(decision.version).toBeNull();
    expect(decision.tag).toBeNull();
    expect(decision.reason).toBe('no releasable paths changed');
  });

  it('does not release for a CI-only change', () => {
    const decision = decideFor(['.github/workflows/ci.yml', '.github/CODEOWNERS']);

    expect(decision.release).toBe(false);
  });

  it('does not release for a repository-hygiene-only change', () => {
    const decision = decideFor([
      'README.md',
      'CONTRIBUTING.md',
      '.gitignore',
      '.editorconfig',
      '.nvmrc',
      '.gitattributes',
    ]);

    expect(decision.release).toBe(false);
  });

  it('does not release for a root workspace-manifest-only change', () => {
    // The root manifest is private, declares 0.0.0 and holds scripts plus workspace
    // settings. Treating it as releasable let a docs-only PR add a docs script and mint
    // a version that could never publish: detection requires the shipped manifests to
    // declare the released version, and they declared an older one.
    expect(decideFor(['package.json']).release).toBe(false);
    expect(
      decideFor(['package.json', 'docs/contributing.md', 'site/scripts/check-a11y.mjs']).release,
    ).toBe(false);
    expect(matchingRule('package.json', config.nonReleasable)?.pattern).toBe('^package[.]json$');
  });

  it('ignores the lockfile when nothing releasable changed beside it', () => {
    // A docs PR that adds a site dependency touches site/package.json and the lockfile.
    // Counting the lockfile made every such PR mint a version that no consumer could
    // observe — the same failure the root-manifest rule above fixed.
    const decision = decideFor(['site/package.json', 'pnpm-lock.yaml', 'site/scripts/x.mjs']);

    expect(decision.release).toBe(false);
    expect(decision.reason).toContain('derived path(s) ignored');
    expect(decision.releasablePaths).toEqual([]);
  });

  it('still releases for a lockfile-only change', () => {
    // Manifests untouched but the resolution moved: what ships can change, so the
    // gate must stay open. This is why the derived file is not simply denylisted.
    expect(decideFor(['pnpm-lock.yaml']).release).toBe(true);
  });

  it('still releases when a releasable path changed beside the lockfile', () => {
    expect(decideFor(['packages/cli/package.json', 'pnpm-lock.yaml']).release).toBe(true);
    expect(decideFor(['packages/cli/src/index.ts', 'site/package.json']).release).toBe(true);
    expect(decideFor(['package.json', 'pnpm-lock.yaml']).release).toBe(false);
  });

  it('keeps a package manifest releasable even though the root one is not', () => {
    for (const path of [
      'packages/spec/package.json',
      'packages/cli/package.json',
      'runtimes/python/pyproject.toml',
    ]) {
      expect(isReleasable(path, config.nonReleasable), `${path} should stay releasable`).toBe(true);
    }
  });

  it('releases when a single PR contains both docs and code', () => {
    const decision = decideFor(['docs/design.md', 'README.md', 'packages/spec/src/parse.ts']);

    expect(decision.release).toBe(true);
    expect(decision.releasablePaths).toEqual(['packages/spec/src/parse.ts']);
    expect(decision.reason).toContain('1 releasable path');
  });

  it('releases for runtime and generator changes', () => {
    for (const path of [
      'runtimes/python/pyproject.toml',
      'packages/generators/py-fastapi/src/emit.ts',
      'packages/ir/src/build.ts',
      'scripts/version.mjs',
      'pnpm-lock.yaml',
    ]) {
      expect(decideFor([path]).release, `${path} should release`).toBe(true);
    }
  });

  it('treats a package README as releasable while a root README is not', () => {
    expect(decideFor(['README.md']).release).toBe(false);
    expect(decideFor(['packages/spec/README.md']).release).toBe(true);
  });

  it('records which rule suppressed a path', () => {
    const rule = matchingRule('docs/design.md', config.nonReleasable);
    expect(rule?.pattern).toBe('^docs/');
    expect(rule?.reason).not.toBe('');
    expect(isReleasable('docs/design.md', config.nonReleasable)).toBe(false);
    expect(isReleasable('packages/spec/src/index.ts', config.nonReleasable)).toBe(true);
  });

  it('releases nothing when no paths changed at all', () => {
    const decision = decideFor([]);
    expect(decision.release).toBe(false);
    expect(decision.changedPaths).toEqual([]);
  });
});

describe('forcing a release', () => {
  it('releases a docs-only change when forced', () => {
    const decision = decideFor(['docs/design.md'], { force: true, tags: ['v0.1.0'] });

    expect(decision.release).toBe(true);
    expect(decision.forced).toBe(true);
    expect(decision.version).toBe('v0.1.1');
    expect(decision.reason).toContain('forced');
  });

  it('ignores the flag when there is nothing to release and no force', () => {
    expect(decideFor(['docs/design.md'], { force: false }).forced).toBe(false);
  });

  it('is not "forced" when a releasable path is present anyway', () => {
    const decision = decideFor(['docs/design.md', 'packages/spec/src/index.ts'], { force: true });
    expect(decision.release).toBe(true);
    expect(decision.forced).toBe(false);
  });
});

describe('version arithmetic', () => {
  it('parses only tags that match the prefix', () => {
    expect(parseVersionTag('v1.2.3', 'v')).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseVersionTag('@aid-framework/spec@0.1.0', 'v')).toBeNull();
    expect(parseVersionTag('v1.2', 'v')).toBeNull();
    expect(parseVersionTag('v1.2.3-rc.1', 'v')).toBeNull();
    expect(parseVersionTag('1.2.3', 'v')).toBeNull();
  });

  it('formats a version back to text', () => {
    expect(formatVersion({ major: 2, minor: 10, patch: 0 })).toBe('2.10.0');
  });

  it('compares numerically, not lexically', () => {
    expect(
      compareVersions({ major: 0, minor: 10, patch: 0 }, { major: 0, minor: 9, patch: 9 }),
    ).toBe(1);
    expect(
      compareVersions({ major: 1, minor: 0, patch: 0 }, { major: 1, minor: 0, patch: 0 }),
    ).toBe(0);
    expect(
      compareVersions({ major: 0, minor: 0, patch: 1 }, { major: 0, minor: 1, patch: 0 }),
    ).toBe(-1);
  });

  it('picks the greatest release tag and ignores everything else', () => {
    expect(latestReleaseTag(['v0.1.0', 'v0.10.0', 'v0.9.0'], 'v')).toBe('v0.10.0');
    expect(latestReleaseTag(['v0.1.0', '@aid-framework/spec@9.9.9'], 'v')).toBe('v0.1.0');
    expect(latestReleaseTag([], 'v')).toBeNull();
    expect(latestReleaseTag(['nope'], 'v')).toBeNull();
  });

  it('bootstraps rather than guessing when the latest tag is unparseable', () => {
    expect(nextVersion(null, config)).toBe('v0.1.0');
    expect(nextVersion('garbage', config)).toBe('v0.1.0');
    expect(nextVersion('v0.0.0', config)).toBe('v0.0.1');
  });
});

describe('config validation', () => {
  it('rejects an unknown mode', () => {
    expect(() => parseConfig({ ...baseConfig(), mode: 'per-file' })).toThrow(/mode/);
  });

  it('rejects a bump other than patch', () => {
    expect(() => parseConfig({ ...baseConfig(), bump: 'minor' })).toThrow(/bump/);
  });

  it('rejects a malformed bootstrap version', () => {
    expect(() => parseConfig({ ...baseConfig(), bootstrapVersion: 'one' })).toThrow(
      /bootstrapVersion/,
    );
  });

  it('rejects a non-regex rule', () => {
    expect(() => parseConfig({ ...baseConfig(), nonReleasable: [{ pattern: '[' }] })).toThrow(
      /regular expression/,
    );
  });

  it('rejects a non-array packages table', () => {
    expect(() => parseConfig({ ...baseConfig(), packages: {} })).toThrow(/packages/);
  });

  it('rejects a malformed derived table', () => {
    expect(() => parseConfig({ ...baseConfig(), derived: {} })).toThrow(/derived/);
    expect(() => parseConfig({ ...baseConfig(), derived: [{ pattern: '[' }] })).toThrow(
      /regular expression/,
    );
    expect(parseConfig({ ...baseConfig(), derived: [] }).derived).toEqual([]);
  });
});

describe('per-package mode (kept working for a later switch)', () => {
  const independent = parseConfig({
    ...baseConfig(),
    mode: 'independent',
    packages: [
      { name: '@aid-framework/ir', path: 'packages/ir', registry: 'npm' },
      { name: '@aid-framework/spec', path: 'packages/spec', registry: 'npm' },
    ],
  });

  it('releases one tagged version per changed package, sorted by name', () => {
    const decision = decideFor(['packages/ir/src/build.ts', 'packages/spec/src/index.ts'], {
      cfg: independent,
    });

    expect(decision.release).toBe(true);
    expect(decision.version).toBeNull();
    expect(decision.packages?.map((entry) => entry.tag)).toEqual([
      '@aid-framework/ir@0.1.0',
      '@aid-framework/spec@0.1.0',
    ]);
  });

  it('increments each package independently', () => {
    const decision = decideFor(['packages/spec/src/index.ts'], {
      cfg: independent,
      tags: ['@aid-framework/spec@0.4.2', '@aid-framework/ir@0.1.0'],
    });

    expect(decision.packages).toHaveLength(1);
    expect(decision.packages?.[0]?.tag).toBe('@aid-framework/spec@0.4.3');
    expect(decision.packages?.[0]?.previousVersion).toBe('0.4.2');
  });

  it('fails loudly when a releasable path belongs to no package', () => {
    expect(() => decideFor(['runtimes/python/main.py'], { cfg: independent })).toThrow(
      /no packages\[\] entry covers/,
    );
  });

  it('matches package paths on a boundary, not a prefix', () => {
    expect(packageFor('packages/spec/src/a.ts', independent.packages)?.name).toBe(
      '@aid-framework/spec',
    );
    expect(packageFor('packages/spec-extra/src/a.ts', independent.packages)).toBeNull();
  });
});

describe('the command line release.yml calls', () => {
  const script = fileURLToPath(new URL('version.mjs', import.meta.url));
  const configPath = fileURLToPath(new URL('release.config.json', root));

  /**
   * Runs version.mjs exactly as release.yml does, through the file flags.
   *
   * @param {string | null} name
   * @param {{ tags?: string[], changed?: string[] }} [input]
   * @returns {{ status: number | null, stdout: string, release: string, version: string, tag: string, reason: string }}
   */
  function runCli(name, { tags = [], changed = [] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'aid-version-'));
    const tagsFile = join(dir, 'tags.txt');
    const changedFile = join(dir, 'changed.txt');
    const outputFile = join(dir, 'out.txt');
    writeFileSync(tagsFile, tags.join('\n'));
    writeFileSync(changedFile, changed.join('\n'));

    const argv = [
      ...(name === null ? [] : [name]),
      '--config',
      configPath,
      '--tags-file',
      tagsFile,
      '--changed-files-file',
      changedFile,
      '--github-output',
      outputFile,
    ];
    const result = spawnSync(process.execPath, [script, ...argv], { encoding: 'utf8' });

    /** @param {string} key */
    const readOutput = (key) => {
      if (!existsSync(outputFile)) return '';
      const line = readFileSync(outputFile, 'utf8')
        .split('\n')
        .find((entry) => entry.startsWith(`${key}=`));
      return line === undefined ? '' : line.slice(key.length + 1);
    };

    const run = {
      status: result.status,
      stdout: result.stdout ?? '',
      release: readOutput('release'),
      version: readOutput('version'),
      tag: readOutput('tag'),
      reason: readOutput('reason'),
    };

    rmSync(dir, { recursive: true, force: true });
    return run;
  }

  it('accepts the explicit decide subcommand the workflow passes', () => {
    const result = runCli('decide', { changed: ['packages/spec/src/parse.ts'] });

    expect(result.status).toBe(0);
    expect(result.release).toBe('true');
    expect(result.tag).toBe('v0.1.0');
    expect(result.reason).not.toBe('');
  });

  it('accepts an implicit decide subcommand', () => {
    const result = runCli(null, { changed: ['packages/spec/src/parse.ts'] });

    expect(result.status).toBe(0);
    expect(result.release).toBe('true');
  });

  it('writes release=false rather than omitting the key', () => {
    const result = runCli('decide', { tags: ['v0.1.0'], changed: ['docs/design.md'] });

    expect(result.status).toBe(0);
    expect(result.release).toBe('false');
    expect(result.tag).toBe('');
  });

  it('prints the latest tag for the latest subcommand', () => {
    const result = runCli('latest', { tags: ['v0.1.0', 'v0.2.3', 'nightly'] });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('v0.2.3');
  });

  it('resolves the base range for the first ever release', () => {
    const result = runCli('latest', { tags: [] });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('');
  });

  it('exits non-zero on an unknown option', () => {
    const broken = spawnSync(
      process.execPath,
      [script, 'decide', '--config', configPath, '--nope', 'x'],
      { encoding: 'utf8' },
    );
    expect(broken.status).not.toBe(0);
  });
});

function baseConfig() {
  return {
    mode: 'repo-wide',
    tagPrefix: 'v',
    bump: 'patch',
    bootstrapVersion: '0.1.0',
    nonReleasable: [{ pattern: '^docs/', reason: 'documentation only' }],
    packages: [],
  };
}

/**
 * `stamp` closes the gap claim 3 of `detect-publishable.mjs` opens: the tag is the
 * source of truth, so the manifests have to be brought to the tag's version by hand.
 * It runs against a fixture repo rather than the real manifests -- a test that stamped
 * the working tree would dirty the checkout it is verifying.
 */
describe('the stamp subcommand', () => {
  const script = fileURLToPath(new URL('version.mjs', import.meta.url));

  /** @param {string} dir @param {string} name */
  function readNpm(dir, name) {
    return JSON.parse(readFileSync(join(dir, `packages/${name}/package.json`), 'utf8'));
  }

  /** @param {string} dir */
  function readPyproject(dir) {
    return readFileSync(join(dir, 'runtimes/python/pyproject.toml'), 'utf8');
  }

  /** @param {string} dir */
  function readBarrel(dir) {
    return readFileSync(join(dir, 'runtimes/python/src/aid_runtime/__init__.py'), 'utf8');
  }

  /**
   * The runtime exposes `__version__` as a literal next to its own metadata, and
   * `tests/test_package.py` pins the two equal, so a stamp has to move both.
   *
   * @param {string} dir
   * @param {string} [version]
   */
  function addBarrel(dir, version = '0.1.0') {
    mkdirSync(join(dir, 'runtimes/python/src/aid_runtime'), { recursive: true });
    writeFileSync(
      join(dir, 'runtimes/python/src/aid_runtime/__init__.py'),
      `"""Barrel."""\n\n__version__ = "${version}"\n`,
    );
  }

  /**
   * A committed example, shaped like the real ones: the release is recorded once in
   * `generatedBy` and once per generated file, while the business seeds carry a fixed
   * placeholder rather than a release.
   *
   * @param {string} dir
   * @param {string} [release]
   * @returns {string} the manifest path
   */
  function addExample(dir, release = '0.1.200') {
    const path = join(dir, 'examples/demo/app/aid.manifest.json');
    mkdirSync(join(dir, 'examples/demo/app'), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          files: [
            {
              generator: 'g',
              generatorVersion: '0.1.0',
              owner: 'business',
              path: 'app/business/tools/__init__.py',
              sha256: 'a',
            },
            {
              generator: 'g',
              generatorVersion: release,
              owner: 'generated',
              path: 'app/generated/main.py',
              sha256: 'b',
            },
          ],
          generatedBy: { generator: 'g', generatorVersion: release, irVersion: '0.5.0' },
          manifestVersion: 1,
        },
        null,
        2,
      )}\n`,
    );
    return path;
  }

  /**
   * One manifest of each registry shape, because the two are stamped differently: a
   * `package.json` through its parsed form, a `pyproject.toml` line by line.
   *
   * @param {{ npm?: string, pypi?: string }} [versions]
   * @returns {string} the fixture root
   */
  function fixture({ npm = '0.0.0', pypi = '0.1.0' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'aid-stamp-'));
    mkdirSync(join(dir, 'packages/spec'), { recursive: true });
    mkdirSync(join(dir, 'runtimes/python'), { recursive: true });
    writeFileSync(
      join(dir, 'packages/spec/package.json'),
      `${JSON.stringify({ name: '@aid-framework/spec', version: npm }, null, 2)}\n`,
    );
    writeFileSync(
      join(dir, 'runtimes/python/pyproject.toml'),
      `[project]\nname = "aid-runtime-python"\nversion = "${pypi}"\n`,
    );
    writeFileSync(
      join(dir, 'release.config.json'),
      JSON.stringify({
        ...baseConfig(),
        packages: [
          { name: '@aid-framework/spec', path: 'packages/spec', registry: 'npm' },
          { name: 'aid-runtime-python', path: 'runtimes/python', registry: 'pypi' },
        ],
      }),
    );
    return dir;
  }

  /**
   * @param {string} dir
   * @param {string[]} extra
   * @returns {{ status: number | null, stdout: string, stderr: string }}
   */
  function runStamp(dir, extra) {
    const result = spawnSync(
      process.execPath,
      [script, 'stamp', '--config', join(dir, 'release.config.json'), ...extra],
      { encoding: 'utf8' },
    );
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /**
   * @param {{ npm?: string, pypi?: string }} options
   * @param {(dir: string) => void} body
   */
  function withFixture(options, body) {
    const dir = fixture(options);
    try {
      body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes the version into every manifest the release config lists', () => {
    withFixture({}, (dir) => {
      const result = runStamp(dir, ['--version', '0.1.39']);

      expect(result.status).toBe(0);
      expect(readNpm(dir, 'spec').version).toBe('0.1.39');
      expect(readPyproject(dir)).toContain('version = "0.1.39"');
      expect(result.stdout).toContain('2 written, 0 unchanged');
    });
  });

  it('is a byte-identical no-op on a second run', () => {
    withFixture({}, (dir) => {
      expect(runStamp(dir, ['--version', '0.1.39']).status).toBe(0);
      const before = { npm: readNpm(dir, 'spec'), pypi: readPyproject(dir) };

      const second = runStamp(dir, ['--version', '0.1.39']);

      expect(second.status).toBe(0);
      expect({ npm: readNpm(dir, 'spec'), pypi: readPyproject(dir) }).toEqual(before);
      expect(second.stdout).toContain('0 written, 2 unchanged');
    });
  });

  it('stamps the module-level __version__ a pypi package exposes', () => {
    withFixture({}, (dir) => {
      addBarrel(dir);

      const result = runStamp(dir, ['--version', '0.1.39']);

      expect(result.status).toBe(0);
      expect(readBarrel(dir)).toContain('__version__ = "0.1.39"');
      expect(readPyproject(dir)).toContain('version = "0.1.39"');
      expect(result.stdout).toContain('3 written, 0 unchanged');
    });
  });

  it('leaves an already-matching __version__ byte-identical', () => {
    withFixture({}, (dir) => {
      addBarrel(dir, '0.1.39');
      expect(runStamp(dir, ['--version', '0.1.39']).status).toBe(0);
      const before = { barrel: readBarrel(dir), pypi: readPyproject(dir) };

      const second = runStamp(dir, ['--version', '0.1.39']);

      expect(second.status).toBe(0);
      expect({ barrel: readBarrel(dir), pypi: readPyproject(dir) }).toEqual(before);
      expect(second.stdout).toContain('0 written, 3 unchanged');
    });
  });

  it('rejects a tag instead of quietly stripping its v', () => {
    withFixture({}, (dir) => {
      const result = runStamp(dir, ['--version', 'v0.1.39']);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('bare semver');
      expect(readNpm(dir, 'spec').version).toBe('0.0.0');
      expect(readPyproject(dir)).toContain('version = "0.1.0"');
    });
  });

  it('rejects a version that is not x.y.z', () => {
    withFixture({}, (dir) => {
      const result = runStamp(dir, ['--version', '0.1']);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('x.y.z');
      expect(readNpm(dir, 'spec').version).toBe('0.0.0');
    });
  });

  it('leaves version-like strings outside the [project] table alone', () => {
    withFixture({}, (dir) => {
      const path = join(dir, 'runtimes/python/pyproject.toml');
      writeFileSync(
        path,
        [
          '[build-system]',
          'requires = ["hatchling"]',
          '',
          '[project]',
          'name = "aid-runtime-python"',
          'version = "0.1.0"',
          '',
          '[tool.hatch.version]',
          'version = "9.9.9"',
          '',
        ].join('\n'),
      );

      expect(runStamp(dir, ['--version', '0.1.39']).status).toBe(0);

      const text = readFileSync(path, 'utf8');
      expect(text).toContain('version = "0.1.39"');
      expect(text).toContain('version = "9.9.9"');
    });
  });

  it('stamps the release provenance a committed example records', () => {
    withFixture({}, (dir) => {
      const path = addExample(dir);

      const result = runStamp(dir, ['--version', '0.1.39']);

      expect(result.status).toBe(0);
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      expect(manifest.generatedBy.generatorVersion).toBe('0.1.39');
      /** @type {{ generatorVersion: string }[]} */
      const files = manifest.files;
      expect(files.map((file) => file.generatorVersion)).toEqual(['0.1.0', '0.1.39']);
      expect(result.stdout).toContain('3 written, 0 unchanged');
    });
  });

  it('leaves an example already recording the release byte-identical', () => {
    withFixture({}, (dir) => {
      const path = addExample(dir, '0.1.39');
      expect(runStamp(dir, ['--version', '0.1.39']).status).toBe(0);
      const before = readFileSync(path, 'utf8');

      const second = runStamp(dir, ['--version', '0.1.39']);

      expect(second.status).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(second.stdout).toContain('0 written, 3 unchanged');
    });
  });

  it('ignores an example that has no generated tree', () => {
    withFixture({}, (dir) => {
      mkdirSync(join(dir, 'examples/scenarios/only-a-spec'), { recursive: true });
      writeFileSync(
        join(dir, 'examples/scenarios/only-a-spec/app.spec.yaml'),
        'specVersion: "0.5"\n',
      );
      writeFileSync(join(dir, 'examples/README.md'), '# Examples\n');

      const result = runStamp(dir, ['--version', '0.1.39']);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('2 written, 0 unchanged');
    });
  });
});

describe('the verify subcommand', () => {
  const script = fileURLToPath(new URL('version.mjs', import.meta.url));

  /**
   * The shape that broke: manifests declaring an older version while `decide` derives
   * a newer tag from tags alone. `publish.yml` then refuses the tag and the release
   * stays empty, so the disagreement has to be caught before the tag is pushed.
   *
   * @param {{ npm?: string | null, pypi?: string | null }} [versions]
   * @returns {string} the fixture root
   */
  function fixture({ npm = '0.1.51', pypi = '0.1.51' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'aid-verify-'));
    mkdirSync(join(dir, 'packages/spec'), { recursive: true });
    mkdirSync(join(dir, 'runtimes/python'), { recursive: true });
    if (npm !== null) {
      writeFileSync(
        join(dir, 'packages/spec/package.json'),
        `${JSON.stringify({ name: '@aid-framework/spec', version: npm }, null, 2)}\n`,
      );
    }
    if (pypi !== null) {
      writeFileSync(
        join(dir, 'runtimes/python/pyproject.toml'),
        `[project]\nname = "aid-runtime-python"\nversion = "${pypi}"\n`,
      );
    }
    writeFileSync(
      join(dir, 'release.config.json'),
      JSON.stringify({
        ...baseConfig(),
        packages: [
          { name: '@aid-framework/spec', path: 'packages/spec', registry: 'npm' },
          { name: 'aid-runtime-python', path: 'runtimes/python', registry: 'pypi' },
        ],
      }),
    );
    return dir;
  }

  /**
   * @param {string} dir
   * @param {string[]} extra
   * @returns {{ status: number | null, stdout: string, stderr: string }}
   */
  function runVerify(dir, extra) {
    const result = spawnSync(
      process.execPath,
      [script, 'verify', '--config', join(dir, 'release.config.json'), ...extra],
      { encoding: 'utf8' },
    );
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /** @param {{ npm?: string | null, pypi?: string | null }} options @param {(dir: string) => void} body */
  function withFixture(options, body) {
    const dir = fixture(options);
    try {
      body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('passes when every manifest declares the version about to be tagged', () => {
    withFixture({}, (dir) => {
      const result = runVerify(dir, ['--version', '0.1.51']);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('all 2 manifests declare 0.1.51');
      expect(result.stderr).toBe('');
    });
  });

  it('fails and names the fix when a manifest lags the tag', () => {
    withFixture({ npm: '0.1.48', pypi: '0.1.48' }, (dir) => {
      const result = runVerify(dir, ['--version', '0.1.51']);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('refusing to release 0.1.51');
      expect(result.stderr).toContain('packages/spec/package.json');
      expect(result.stderr).toContain('declares 0.1.48, expected 0.1.51');
      // The message has to be actionable on its own; the failure is otherwise a
      // green release that ships nothing.
      expect(result.stderr).toContain('stamp --version 0.1.51');
    });
  });

  it('treats a missing manifest as drift rather than as agreement', () => {
    withFixture({ npm: null }, (dir) => {
      const result = runVerify(dir, ['--version', '0.1.51']);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('no version found');
    });
  });

  it('rejects a tag-prefixed version the way stamp does', () => {
    withFixture({}, (dir) => {
      const result = runVerify(dir, ['--version', 'v0.1.51']);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('use 0.1.51 instead of v0.1.51');
    });
  });

  it('reads the [project] version, not a version-like field elsewhere', () => {
    const text = [
      '[build-system]',
      'requires = ["hatchling"]',
      '',
      '[tool.hatch.version]',
      'version = "9.9.9"',
      '',
      '[project]',
      'version = "0.1.51"',
      '',
    ].join('\n');

    expect(projectVersion(text)).toBe('0.1.51');
    expect(projectVersion('[build-system]\nversion = "9.9.9"\n')).toBeNull();
  });

  it('reports drift per manifest so the CLI can name each offender', () => {
    withFixture({ npm: '0.1.48', pypi: '0.1.51' }, (dir) => {
      const drift = stampDrift({
        config: parseConfig(JSON.parse(readFileSync(join(dir, 'release.config.json'), 'utf8'))),
        root: dir,
        version: '0.1.51',
      });

      expect(drift.map((entry) => entry.path)).toEqual(['packages/spec/package.json']);
      expect(drift[0]?.declared).toBe('0.1.48');
    });
  });
});

/**
 * `release-plan` derives the version a pull request must stamp from the manifests on the
 * base branch instead of from the tag list. The tag list lags: `release.yml` mints the tag
 * only after CI on `main` passes, so for a minute or two after a releasable merge the
 * newest tag is a patch behind, and `decide` -- which derives a version from tags alone --
 * planned the patch that had already been released. A correctly stamped pull request then
 * failed `verify` with a mismatch that was not real.
 */
describe('the declared subcommand', () => {
  const script = fileURLToPath(new URL('version.mjs', import.meta.url));

  /**
   * @param {{ npm?: string | null, pypi?: string | null }} [versions]
   * @returns {string} the fixture root
   */
  function fixture({ npm = '0.1.51', pypi = '0.1.51' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'aid-declared-'));
    mkdirSync(join(dir, 'packages/spec'), { recursive: true });
    mkdirSync(join(dir, 'runtimes/python'), { recursive: true });
    if (npm !== null) {
      writeFileSync(
        join(dir, 'packages/spec/package.json'),
        `${JSON.stringify({ name: '@aid-framework/spec', version: npm }, null, 2)}\n`,
      );
    }
    if (pypi !== null) {
      writeFileSync(
        join(dir, 'runtimes/python/pyproject.toml'),
        `[project]\nname = "aid-runtime-python"\nversion = "${pypi}"\n`,
      );
    }
    writeFileSync(
      join(dir, 'release.config.json'),
      JSON.stringify({
        ...baseConfig(),
        packages: [
          { name: '@aid-framework/spec', path: 'packages/spec', registry: 'npm' },
          { name: 'aid-runtime-python', path: 'runtimes/python', registry: 'pypi' },
        ],
      }),
    );
    return dir;
  }

  /**
   * @param {string} dir
   * @returns {{ status: number | null, stdout: string, stderr: string }}
   */
  function runDeclared(dir) {
    const result = spawnSync(
      process.execPath,
      [script, 'declared', '--config', join(dir, 'release.config.json')],
      { encoding: 'utf8' },
    );
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  it('prints the tag the manifests declare, ready for decide --tags', () => {
    const result = runDeclared(fixture());

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('v0.1.51');
  });

  it('plans the next patch from that tag, which is what the base branch expects', () => {
    const tag = runDeclared(fixture({ npm: '0.1.51', pypi: '0.1.51' })).stdout.trim();
    const decision = decideFor(['packages/ir/src/index.ts'], { tags: [tag] });

    expect(decision.release).toBe(true);
    expect(decision.tag).toBe('v0.1.52');
  });

  it('refuses a checkout whose manifests disagree, naming both', () => {
    const result = runDeclared(fixture({ npm: '0.1.48', pypi: '0.1.51' }));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('do not agree on one x.y.z version');
    expect(result.stderr).toContain('packages/spec/package.json');
    expect(result.stderr).toContain('runtimes/python/pyproject.toml');
    expect(result.stdout.trim()).toBe('');
  });

  it('refuses a manifest with no version rather than reporting the other one', () => {
    const result = runDeclared(fixture({ npm: null }));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('packages/spec/package.json (@aid-framework/spec): no version');
    expect(result.stdout.trim()).toBe('');
  });

  it('refuses a version that is not x.y.z, which decide would silently bootstrap from', () => {
    const result = runDeclared(fixture({ npm: '0.1', pypi: '0.1' }));

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('do not agree on one x.y.z version');
  });

  it('matches the committed tree, so the next pull request branches from a real number', () => {
    const declared = spawnSync(process.execPath, [script, 'declared'], { encoding: 'utf8' });
    // The workspace root package.json is private and declares 0.0.0; the released version
    // lives on the packages release.config.json lists.
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('packages/spec/package.json', root)), 'utf8'),
    );

    expect(declared.status).toBe(0);
    expect(declared.stdout.trim()).toBe(`v${manifest.version}`);
  });

  it('returns the shared version as data, not only as text', () => {
    const dir = fixture({ npm: '0.1.53', pypi: '0.1.53' });
    const parsed = parseConfig(JSON.parse(readFileSync(join(dir, 'release.config.json'), 'utf8')));

    expect(declaredVersion({ config: parsed, root: dir })).toBe('0.1.53');
  });
});

/**
 * The `release-plan` pull request job (`ci.yml:493-571`) does not diff against the newest
 * tag. It archives the base branch, reads the version *its manifests declare*, writes that
 * single tag to `tags.txt`, runs `decide`, and then `verify`s that every manifest in the
 * pull request declares the planned version.
 *
 * Every part of that is unit-tested above; the composition is not, and the composition is
 * where a contributor loses an afternoon. Each case below is one the job really produces,
 * with the manifest tree it really verifies against.
 */
describe("the release-plan job's composition", () => {
  const script = fileURLToPath(new URL('version.mjs', import.meta.url));

  /**
   * The manifest tree the job's `verify` step runs against: two packages whose manifests
   * all declare `declared`, which is what a stamped pull request looks like.
   *
   * @param {string} declared
   * @returns {string} the fixture root
   */
  function stampedTree(declared) {
    const dir = mkdtempSync(join(tmpdir(), 'aid-plan-'));
    mkdirSync(join(dir, 'packages/spec'), { recursive: true });
    mkdirSync(join(dir, 'runtimes/python'), { recursive: true });
    writeFileSync(
      join(dir, 'packages/spec/package.json'),
      `${JSON.stringify({ name: '@aid-framework/spec', version: declared }, null, 2)}\n`,
    );
    writeFileSync(
      join(dir, 'runtimes/python/pyproject.toml'),
      `[project]\nname = "aid-runtime-python"\nversion = "${declared}"\n`,
    );
    writeFileSync(
      join(dir, 'release.config.json'),
      JSON.stringify({
        ...baseConfig(),
        packages: [
          { name: '@aid-framework/spec', path: 'packages/spec', registry: 'npm' },
          { name: 'aid-runtime-python', path: 'runtimes/python', registry: 'pypi' },
        ],
      }),
    );
    return dir;
  }

  /** @param {string} dir @param {string} version */
  function runVerify(dir, version) {
    const result = spawnSync(
      process.execPath,
      [script, 'verify', '--config', join(dir, 'release.config.json'), '--version', version],
      { encoding: 'utf8' },
    );
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /** @param {string} dir @param {(dir: string) => void} body */
  function withTree(dir, body) {
    try {
      body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * `base` is what the base branch declares, and therefore the only tag the job feeds
   * `decide`; `stamped` is what the pull request's manifests say. Nothing here is a tag
   * list, because the job reads no tags at all.
   */
  const cases = [
    {
      name: 'a single releasable pull request stamped for its own release',
      base: '0.1.179',
      stamped: '0.1.180',
      plan: 'v0.1.180',
      verifyStatus: 0,
    },
    {
      // The stacking failure mode: the child layer inherited the parent's stamp, so the
      // plan moves past it and `verify` refuses. Failing here is correct -- the fix is a
      // re-stamp, not a looser gate -- and this is the case a contributor will hit.
      name: 'a stacked pull request still carrying the parent layer’s stamp',
      base: '0.1.179',
      stamped: '0.1.179',
      plan: 'v0.1.180',
      verifyStatus: 1,
    },
    {
      name: 'the same stacked pull request after a re-stamp on the new base',
      base: '0.1.179',
      stamped: '0.1.180',
      plan: 'v0.1.180',
      verifyStatus: 0,
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name}: plans ${testCase.plan}`, () => {
      const plan = decideFor(['scripts/version.mjs'], { tags: [`v${testCase.base}`] });

      expect(plan.release).toBe(true);
      expect(plan.currentVersion).toBe(`v${testCase.base}`);
      expect(plan.tag).toBe(testCase.plan);

      withTree(stampedTree(testCase.stamped), (dir) => {
        const result = runVerify(dir, testCase.plan.slice(1));

        expect(result.status).toBe(testCase.verifyStatus);
        if (testCase.verifyStatus === 0) {
          expect(result.stdout).toContain(`all 2 manifests declare ${testCase.plan.slice(1)}`);
        } else {
          // The refusal has to name the planned version and the command that fixes it,
          // because the author sees this in a CI log and nothing else.
          expect(result.stderr).toContain(`refusing to release ${testCase.plan.slice(1)}`);
          expect(result.stderr).toContain('scripts/version.mjs stamp');
        }
      });
    });
  }

  it('plans from the base manifests, not the tag list, while a merge is still untagged', () => {
    // `release.yml` mints the tag only after CI on main passes, so between a releasable
    // merge and its tag the newest tag is a patch behind the manifests. Reading the
    // manifests plans 0.1.180; reading the tags would plan 0.1.179, the version the pull
    // request already declares, and fail a correctly stamped change.
    const fromManifests = decideFor(['scripts/version.mjs'], { tags: ['v0.1.179'] });
    const fromTagsOnly = decideFor(['scripts/version.mjs'], { tags: ['v0.1.178'] });

    expect(fromManifests.tag).toBe('v0.1.180');
    expect(fromTagsOnly.tag).toBe('v0.1.179');
  });

  it('releases nothing for a docs-only pull request, so the job exits before stamping', () => {
    const plan = decideFor(['docs/guide/boundary.md', 'docs/guide/delivery.md'], {
      tags: ['v0.1.179'],
    });

    expect(plan.release).toBe(false);
    expect(plan.tag).toBeNull();
    expect(plan.reason).toContain('no releasable paths changed');
  });
});
