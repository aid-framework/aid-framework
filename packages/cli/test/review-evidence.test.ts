/**
 * `aid review --evidence`: match a post-deploy evidence file against every control the
 * build accepted only as a declaration, keeping machine-verified distinct from
 * operator-attested and refusing missing, mismatched or unknown entries.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';

import { templateSpec } from '../src/templates.js';
import { aid, diagnosticsOf, emptyProject, type Project } from './helpers.js';

const SPEC = 'app/app.spec.yaml';
const EVIDENCE = 'app/evidence.yaml';
const created: Project[] = [];

interface ReviewReport {
  unverified: Array<{ control: string; declared: string; path: string }>;
  evidence?: {
    file: string;
    deployment: string | null;
    counts: {
      controls: number;
      matched: number;
      mismatch: number;
      missing: number;
      machineVerified: number;
      operatorAttested: number;
    };
    checks: Array<{
      path: string;
      status: string;
      method?: string;
      observed?: string;
      by?: string;
    }>;
  };
}

function enterprise(): Project {
  const made = emptyProject();
  created.push(made);
  made.write(SPEC, templateSpec('enterprise-approvals', 'claims-desk'));
  return made;
}

function controlsOf(made: Project): ReviewReport['unverified'] {
  const run = aid(made, ['review', SPEC, '--json']);
  expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
  return run.json<ReviewReport>().unverified;
}

function evidenceFor(
  controls: ReviewReport['unverified'],
  mutate: (entry: Record<string, unknown>, index: number) => void = () => {},
): string {
  const entries = controls.map((control, index) => {
    const entry: Record<string, unknown> = {
      path: control.path,
      method: index % 2 === 0 ? 'machine-verified' : 'operator-attested',
      observed: control.declared,
      ...(index % 2 === 0
        ? { source: `https://evidence.example/${index}` }
        : { by: 'platform-lead' }),
      checkedAt: '2026-11-20T10:00:00Z',
    };
    mutate(entry, index);
    return entry;
  });
  return stringifyYaml({ version: 1, deployment: 'prod', entries }, { lineWidth: 0 });
}

afterAll(() => {
  for (const made of created) made.close();
});

describe('aid review --evidence', () => {
  it('passes when every declared control is evidenced and matches', () => {
    const made = enterprise();
    const controls = controlsOf(made);
    made.write(EVIDENCE, evidenceFor(controls));
    const run = aid(made, ['review', SPEC, '--evidence', EVIDENCE, '--json']);
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    const report = run.json<ReviewReport>();
    expect(report.evidence?.counts).toMatchObject({
      controls: controls.length,
      matched: controls.length,
      mismatch: 0,
      missing: 0,
    });
    expect(report.evidence?.counts.machineVerified).toBeGreaterThan(0);
    expect(report.evidence?.counts.operatorAttested).toBeGreaterThan(0);
    expect(report.evidence?.checks.every((check) => check.status === 'matched')).toBe(true);
    const text = aid(made, ['review', SPEC, '--evidence', EVIDENCE]);
    expect(text.stdout).toContain('post-deploy evidence from');
    expect(text.stdout).toContain('machine-verified');
    expect(text.stdout).toContain('operator-attested');
  });

  it('fails when a declared control has no evidence entry', () => {
    const made = enterprise();
    const controls = controlsOf(made);
    made.write(EVIDENCE, evidenceFor(controls.slice(1)));
    const run = aid(made, ['review', SPEC, '--evidence', EVIDENCE, '--json']);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).some((one) => one.code === 'cli/review-evidence-missing')).toBe(true);
    expect(run.json<ReviewReport>().evidence?.counts.missing).toBe(1);
  });

  it('fails when the observed value differs from the declaration', () => {
    const made = enterprise();
    const controls = controlsOf(made);
    made.write(
      EVIDENCE,
      evidenceFor(controls, (entry, index) => {
        if (index === 0) entry.observed = 'somewhere-else';
      }),
    );
    const run = aid(made, ['review', SPEC, '--evidence', EVIDENCE, '--json']);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/review-evidence-mismatch');
    const report = run.json<ReviewReport>();
    expect(report.evidence?.counts.mismatch).toBe(1);
    expect(report.evidence?.checks[0]?.status).toBe('mismatch');
  });

  it('fails on an entry naming a path the spec never declared', () => {
    const made = enterprise();
    const controls = controlsOf(made);
    const unknown = [
      { path: 'deployments.prod.doesNotExist', method: 'machine-verified', observed: 'x' },
      ...controls.map((control, index) => ({
        path: control.path,
        method: index % 2 === 0 ? 'machine-verified' : 'operator-attested',
        observed: control.declared,
        ...(index % 2 === 0 ? { source: 'x' } : { by: 'platform-lead' }),
      })),
    ];
    made.write(EVIDENCE, stringifyYaml({ version: 1, entries: unknown }, { lineWidth: 0 }));
    const run = aid(made, ['review', SPEC, '--evidence', EVIDENCE, '--json']);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain(
      'cli/review-evidence-unknown-control',
    );
  });

  it('requires an attester for operator-attested and rejects duplicate paths', () => {
    const made = enterprise();
    const controls = controlsOf(made);
    made.write(
      EVIDENCE,
      evidenceFor(controls, (entry, index) => {
        if (index === 1) delete entry.by;
      }),
    );
    const missingBy = aid(made, ['review', SPEC, '--evidence', EVIDENCE, '--json']);
    expect(missingBy.code).toBe(1);
    expect(diagnosticsOf(missingBy).map((one) => one.code)).toContain(
      'cli/review-evidence-invalid',
    );

    const duplicated = [
      ...controls.map((control) => ({
        path: control.path,
        method: 'machine-verified',
        observed: control.declared,
        source: 'x',
      })),
      {
        path: controls[0]?.path,
        method: 'machine-verified',
        observed: controls[0]?.declared,
        source: 'y',
      },
    ];
    made.write(EVIDENCE, stringifyYaml({ version: 1, entries: duplicated }, { lineWidth: 0 }));
    const duplicate = aid(made, ['review', SPEC, '--evidence', EVIDENCE, '--json']);
    expect(duplicate.code).toBe(1);
    expect(diagnosticsOf(duplicate).map((one) => one.code)).toContain(
      'cli/review-evidence-duplicate',
    );
  });

  it('fails when the evidence file cannot be read', () => {
    const made = enterprise();
    const run = aid(made, ['review', SPEC, '--evidence', 'missing.yaml', '--json']);
    expect(run.code).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/review-evidence-unreadable');
  });
});
