/**
 * `aid pack`: compose versioned accelerator packs at the spec layer, write a content-hash
 * lockfile, and detect drift against the pack library. These tests drive the real CLI
 * against temporary projects and assert on files, exit codes, diagnostics and JSON.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { templateSpec } from '../src/templates.js';
import { aid, diagnosticsOf, emptyProject, type Project, REPO_ROOT } from './helpers.js';

const BASE = 'app/app.spec.yaml';
const OUT = 'app/app.composed.yaml';
const LOCK = 'app/aid.pack.lock.yaml';
const SHIPPED_LIBRARY = `${REPO_ROOT}/packs`;

const created: Project[] = [];

function projectWithBase(): Project {
  const made = emptyProject();
  created.push(made);
  made.write(BASE, templateSpec('support-copilot', 'desk'));
  return made;
}

function writePack(
  made: Project,
  name: string,
  version: string,
  fragment: string,
  options: { manifestExtra?: string; files?: Record<string, string> } = {},
): void {
  const root = `packs/${name}/${version}`;
  made.write(
    `${root}/aid.pack.yaml`,
    [
      'version: 1',
      `name: ${name}`,
      `packVersion: ${version}`,
      'description: test pack',
      ...(options.manifestExtra === undefined ? [] : [options.manifestExtra]),
      ...(options.files === undefined
        ? []
        : ['files:', ...Object.keys(options.files).map((path) => `  - ${path}`)]),
      'fragment: fragment.yaml',
      '',
    ].join('\n'),
  );
  made.write(`${root}/fragment.yaml`, fragment);
  for (const [path, text] of Object.entries(options.files ?? {})) {
    made.write(`${root}/${path}`, text);
  }
}

interface PackListReport {
  packs: Array<{ name: string; packVersion: string; sections: string[]; sha256: string }>;
}

interface ResolveReport {
  status: string;
  applied: Array<{ name: string; packVersion: string; added: string[] }>;
  requiredEnv: string[];
}

interface CheckReport {
  counts: { locks: number; current: number; stale: number };
  locks: Array<{
    lockfile: string;
    state: string;
    specState: string;
    inherits: string[];
    customers: string[];
    packs: Array<{ name: string; state: string; libraryVersion?: string; inherits: string[] }>;
  }>;
}

afterAll(() => {
  for (const made of created) made.close();
});

describe('aid pack list', () => {
  it('lists the shipped accelerator library with sections', () => {
    const made = projectWithBase();
    const run = aid(made, ['pack', 'list', '--library', SHIPPED_LIBRARY, '--json']);
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    const report = run.json<PackListReport>();
    const names = report.packs.map((pack) => `${pack.name}@${pack.packVersion}`);
    expect(names).toEqual([
      'approval-state@1.0.0',
      'injection-guardrails@1.0.0',
      'managed-guardrails-bedrock@1.0.0',
      'managed-guardrails-model-armor@1.0.0',
      'observability-otlp@1.0.0',
      'pii-guardrails@1.0.0',
      'rag-citations@1.0.0',
    ]);
    expect(report.packs.every((pack) => /^[0-9a-f]{64}$/.test(pack.sha256))).toBe(true);
    expect(report.packs.find((pack) => pack.name === 'pii-guardrails')?.sections).toEqual([
      'guardrails',
    ]);
  });

  it('renders a human table', () => {
    const made = projectWithBase();
    const run = aid(made, ['pack', 'list', '--library', SHIPPED_LIBRARY]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('pii-guardrails');
    expect(run.stdout).toContain('guardrails');
  });
});

describe('aid pack resolve', () => {
  it('composes shipped packs into a normal spec that passes every gate', () => {
    const made = projectWithBase();
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      SHIPPED_LIBRARY,
      '--packs',
      'pii-guardrails@1.0.0,observability-otlp@1.0.0',
      '--out',
      OUT,
      '--json',
    ]);
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    const report = run.json<ResolveReport>();
    expect(report.status).toBe('written');
    expect(report.applied.map((pack) => pack.name)).toEqual([
      'pii-guardrails',
      'observability-otlp',
    ]);
    expect(report.requiredEnv).toEqual(['OTEL_EXPORTER_OTLP_ENDPOINT']);
    expect(made.read(OUT)).toContain('pack_pii_inbound');
    expect(made.read(OUT)).toContain('endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(made.read(LOCK)).toContain('pii-guardrails');
    expect(made.exists('app/evals/pii-guardrail-cases.jsonl')).toBe(true);

    const validate = aid(made, ['validate', OUT]);
    expect(validate.code, `${validate.stdout}${validate.stderr}`).toBe(0);

    const check = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--out',
      OUT,
      '--check',
      '--library',
      SHIPPED_LIBRARY,
    ]);
    expect(check.code, `${check.stdout}${check.stderr}`).toBe(0);
  });

  it.each([
    ['approval-state@1.0.0'],
    ['injection-guardrails@1.0.0'],
    ['managed-guardrails-bedrock@1.0.0'],
    ['managed-guardrails-model-armor@1.0.0'],
    ['rag-citations@1.0.0'],
    ['pii-guardrails@1.0.0'],
    ['observability-otlp@1.0.0'],
  ])('ships a valid %s pack', (pack) => {
    const made = projectWithBase();
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      SHIPPED_LIBRARY,
      '--packs',
      pack,
      '--out',
      OUT,
    ]);
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    expect(aid(made, ['validate', OUT]).code).toBe(0);
  });

  it('prints the composed spec when --out is omitted', () => {
    const made = projectWithBase();
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      SHIPPED_LIBRARY,
      '--packs',
      'pii-guardrails@1.0.0',
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('specVersion:');
    expect(run.stdout).toContain('pack_pii_outbound');
    expect(made.exists(LOCK)).toBe(false);
  });

  it('refuses a pack that conflicts with an existing base entry', () => {
    const made = projectWithBase();
    writePack(
      made,
      'conflicting',
      '1.0.0',
      [
        'guardrails:',
        '  reply_pii:',
        '    stages: [input]',
        '    policies: [pii-detect]',
        '    action: flag',
        '',
      ].join('\n'),
    );
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      'packs',
      '--packs',
      'conflicting@1.0.0',
      '--out',
      OUT,
      '--json',
    ]);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/pack-conflict');
    expect(made.exists(OUT)).toBe(false);
  });

  it('refuses a fragment that declares the override contract or delivery boundary', () => {
    const made = projectWithBase();
    writePack(
      made,
      'boundary',
      '1.0.0',
      ['overridable:', '  models.fast.modelId:', '    from: [gpt-4o-mini]', ''].join('\n'),
    );
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      'packs',
      '--packs',
      'boundary@1.0.0',
      '--json',
    ]);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/pack-forbidden-section');
  });

  it('refuses a pack whose minSpecVersion exceeds the base', () => {
    const made = projectWithBase();
    writePack(
      made,
      'future',
      '1.0.0',
      'guardrails:\n  pack_future:\n    stages: [input]\n    policies: [prompt-injection]\n    action: block\n',
      {
        manifestExtra: 'minSpecVersion: "0.99"',
      },
    );
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      'packs',
      '--packs',
      'future@1.0.0',
      '--json',
    ]);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/pack-version-unsupported');
  });

  it('refuses a composed spec that fails the build gates', () => {
    const made = projectWithBase();
    writePack(
      made,
      'broken-ref',
      '1.0.0',
      [
        'agents:',
        '  pack_agent:',
        '    name: Broken',
        '    instructions: missing_prompt',
        '    model: fast',
        '',
      ].join('\n'),
    );
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      'packs',
      '--packs',
      'broken-ref@1.0.0',
      '--out',
      OUT,
    ]);
    expect(run.code).toBe(1);
    expect(made.exists(OUT)).toBe(false);
  });

  it('refuses to overwrite a fixture whose content differs', () => {
    const made = projectWithBase();
    writePack(
      made,
      'fixture',
      '1.0.0',
      'guardrails:\n  pack_fixture:\n    stages: [input]\n    policies: [prompt-injection]\n    action: block\n    onFail:\n      message: blocked\n      log: true\n',
      { files: { 'evals/cases.jsonl': '{"id":"a"}\n' } },
    );
    made.write('app/evals/cases.jsonl', 'different\n');
    const run = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      'packs',
      '--packs',
      'fixture@1.0.0',
      '--out',
      OUT,
      '--json',
    ]);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/pack-file-conflict');
    expect(made.exists(OUT)).toBe(false);
  });
});

describe('aid pack check', () => {
  function lockProject(): Project {
    const made = projectWithBase();
    writePack(
      made,
      'starter',
      '1.0.0',
      'guardrails:\n  starter_guard:\n    stages: [input]\n    policies: [prompt-injection]\n    action: block\n    onFail:\n      message: blocked\n      log: true\n',
    );
    const resolved = aid(made, [
      'pack',
      'resolve',
      BASE,
      '--library',
      'packs',
      '--packs',
      'starter@1.0.0',
      '--out',
      OUT,
      '--lock',
      'aid.pack.lock.yaml',
    ]);
    expect(resolved.code, `${resolved.stdout}${resolved.stderr}`).toBe(0);
    return made;
  }

  it('reports a current lockfile, including the customers whose overlays use it', () => {
    const made = lockProject();
    made.write(
      'customers/acme.yaml',
      `base: ../${OUT}\ncustomer: acme\noverrides:\n  deployments.api.region: eu-west-1\n`,
    );
    const run = aid(made, ['pack', 'check', '.', '--json']);
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    const report = run.json<CheckReport>();
    expect(report.counts).toMatchObject({ locks: 1, current: 1, stale: 0 });
    expect(report.locks[0]?.state).toBe('current');
    expect(report.locks[0]?.specState).toBe('current');
    expect(report.locks[0]?.customers).toEqual(['acme']);
  });

  it('reports a stale composed spec when the base changes', () => {
    const made = lockProject();
    const changed = made.read(BASE).replace('maxSteps: 4', 'maxSteps: 5');
    made.write(BASE, changed);
    const run = aid(made, ['pack', 'check', '.', '--json']);
    expect(run.code).toBe(1);
    const report = run.json<CheckReport>();
    expect(report.locks[0]?.specState).toBe('outdated');
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/pack-outdated');
  });

  it('reports an outdated pack, the stricter gate it would inherit, and still checks the spec', () => {
    const made = lockProject();
    writePack(
      made,
      'starter',
      '1.1.0',
      [
        'guardrails:',
        '  starter_guard:',
        '    stages: [input]',
        '    policies: [prompt-injection]',
        '    action: block',
        '    onFail:',
        '      message: blocked',
        '      log: true',
        '  starter_strict_guard:',
        '    stages: [output]',
        '    policies: [pii-detect]',
        '    action: block',
        '    onFail:',
        '      message: blocked',
        '      log: true',
        'evals:',
        '  starter_gate:',
        '    target: pipeline:answer_message',
        '    dataset:',
        '      source: file',
        '      uri: evals/reply.jsonl',
        '    metrics:',
        '      - kind: json-schema',
        '        schema: Reply',
        '    gate:',
        '      ci: true',
        '      maxRegression: 0.05',
        '',
      ].join('\n'),
    );
    const run = aid(made, ['pack', 'check', '.', '--json']);
    expect(run.code).toBe(1);
    const report = run.json<CheckReport>();
    const lock = report.locks[0];
    expect(lock?.state).toBe('outdated');
    expect(lock?.specState).toBe('current');
    expect(lock?.packs[0]).toMatchObject({
      name: 'starter',
      state: 'outdated',
      libraryVersion: '1.1.0',
    });
    expect(lock?.inherits).toEqual([
      'eval starter_gate (gate.ci)',
      'guardrail starter_strict_guard (block)',
    ]);
  });

  it('reports a modified pack when the hash of a pinned version changes', () => {
    const made = lockProject();
    writePack(
      made,
      'starter',
      '1.0.0',
      'guardrails:\n  starter_guard:\n    stages: [input]\n    policies: [prompt-injection]\n    action: escalate\n    onFail:\n      message: blocked\n      log: true\n',
    );
    const run = aid(made, ['pack', 'check', '.', '--json']);
    expect(run.code).toBe(1);
    expect(run.json<CheckReport>().locks[0]?.state).toBe('modified');
  });

  it('reports a missing pack when a pinned version is gone from the library', () => {
    const made = lockProject();
    made.remove('packs/starter/1.0.0/aid.pack.yaml');
    const run = aid(made, ['pack', 'check', '.', '--json']);
    expect(run.code).toBe(1);
    expect(run.json<CheckReport>().locks[0]?.state).toBe('missing');
  });

  it('exits 2 when there are no lockfiles', () => {
    const made = projectWithBase();
    const run = aid(made, ['pack', 'check', '.', '--json']);
    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/pack-no-locks');
  });
});
