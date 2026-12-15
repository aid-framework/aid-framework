/**
 * `aid fleet --portfolio` reads a multi-project manifest, resolves every customer overlay
 * it names, and reports one row per project x customer. These tests build two templates in
 * separate project directories so the manifest has to do the cross-project join that a
 * single-directory fleet cannot.
 */

import { cpSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { templateSpec } from '../src/templates.js';
import { aid, diagnosticsOf, emptyProject, REPO_ROOT } from './helpers.js';

const MANIFEST = 'aid.portfolio.yaml';
const SUPPORT_BASE = 'projects/support/app/app.spec.yaml';
const SUPPORT_OVERLAY = 'projects/support/customers/acme-eu.yaml';
const SUPPORT_RESOLVED = 'projects/support/customers/acme-eu.spec.yaml';
const CLAIMS_BASE = 'projects/claims/app/app.spec.yaml';
const CLAIMS_OVERLAY = 'projects/claims/customers/contoso-us.yaml';
const CLAIMS_RESOLVED = 'projects/claims/customers/contoso-us.spec.yaml';

const MANIFEST_TEXT = [
  'version: 1',
  'name: acme-practice',
  'artifacts: artifacts',
  'projects:',
  '  - id: support',
  `    base: ${SUPPORT_BASE}`,
  '    owner: platform-support',
  '    criticality: high',
  '    lifecycle: operate',
  '    overlays:',
  `      - ${SUPPORT_OVERLAY}`,
  '  - id: claims',
  `    base: ${CLAIMS_BASE}`,
  '    owner: platform-claims',
  '    criticality: critical',
  '    lifecycle: pilot',
  '    overlays:',
  `      - ${CLAIMS_OVERLAY}`,
  '',
].join('\n');

const SUPPORT_OVERLAY_TEXT = [
  'base: ../app/app.spec.yaml',
  'customer: acme-eu',
  'overrides:',
  '  deployments.api.region: eu-west-1',
  '  agents.triage_agent.maxCostBudget: 0.01',
  '',
].join('\n');

const CLAIMS_OVERLAY_TEXT = [
  'base: ../app/app.spec.yaml',
  'customer: contoso-us',
  'profile: enterprise',
  'overrides:',
  '  deployments.prod.region: us-east-1',
  '',
].join('\n');

const created: ReturnType<typeof emptyProject>[] = [];

function portfolio(options: { manifest?: string; resolved?: boolean } = {}) {
  const made = emptyProject();
  created.push(made);
  made.write(SUPPORT_BASE, templateSpec('support-copilot', 'support-desk'));
  made.write(CLAIMS_BASE, templateSpec('enterprise-approvals', 'claims-desk'));
  made.write(SUPPORT_OVERLAY, SUPPORT_OVERLAY_TEXT);
  made.write(CLAIMS_OVERLAY, CLAIMS_OVERLAY_TEXT);
  made.write(MANIFEST, options.manifest ?? MANIFEST_TEXT);
  if (options.resolved !== false) {
    expect(aid(made, ['resolve', SUPPORT_OVERLAY, '--out', SUPPORT_RESOLVED]).code).toBe(0);
    expect(aid(made, ['resolve', CLAIMS_OVERLAY, '--out', CLAIMS_RESOLVED]).code).toBe(0);
  }
  return made;
}

interface PortfolioReport {
  counts: { projects: number; customers: number; ok: number; refused: number; policy: number };
  customers: Array<{
    project: string;
    customer: string;
    owner: string;
    criticality: string;
    lifecycle: string;
    status: string;
    codes: string[];
    policy: string[];
    resolved: { path: string; state: string };
    packs: {
      lockfile: string;
      state: string;
      inherits: string[];
      packs: Array<{ name: string; state: string; libraryVersion?: string }>;
    } | null;
    measured: { baselines: Array<{ metrics: Array<{ metric: string; mean: number }> }> } | null;
  }>;
}

afterAll(() => {
  for (const made of created) made.close();
});

describe('aid fleet --portfolio', () => {
  it('reports every project and customer from one manifest', () => {
    const made = portfolio();
    const run = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']);
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    const report = run.json<PortfolioReport>();

    expect(report.counts).toMatchObject({
      projects: 2,
      customers: 2,
      ok: 2,
      refused: 0,
      policy: 0,
    });
    expect(report.customers.map((row) => [row.project, row.customer, row.owner])).toEqual([
      ['claims', 'contoso-us', 'platform-claims'],
      ['support', 'acme-eu', 'platform-support'],
    ]);
    expect(report.customers.every((row) => row.resolved.state === 'current')).toBe(true);
  });

  it('renders the human table with the project and customer columns', () => {
    const made = portfolio();
    const run = aid(made, ['fleet', '--portfolio', MANIFEST]);

    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    expect(run.stdout).toContain(
      '2 projects, 2 customers under aid.portfolio.yaml (acme-practice)',
    );
    expect(run.stdout).toContain('2 ok, 0 need attention, 0 policy issues');
    expect(run.stdout).toContain('support');
    expect(run.stdout).toContain('acme-eu');
  });

  it('refuses a stale resolved spec and names the customer row', () => {
    const made = portfolio();
    made.write(
      SUPPORT_BASE,
      templateSpec('support-copilot', 'support-desk').replace('maxSteps: 4', 'maxSteps: 3'),
    );
    const run = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']);

    expect(run.code).toBe(1);
    const report = run.json<PortfolioReport>();
    const support = report.customers.find((row) => row.project === 'support');
    expect(support?.status).toBe('policy (1)');
    expect(support?.codes).toContain('cli/portfolio-resolved-outdated');
    expect(report.counts.policy).toBe(1);
    expect(diagnosticsOf(run).map((one) => one.code)).toContain('cli/portfolio-resolved-outdated');
  });

  it('refuses a missing resolved spec rather than silently treating it as current', () => {
    const made = portfolio();
    made.remove(SUPPORT_RESOLVED);
    const report = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']).json<PortfolioReport>();
    const support = report.customers.find((row) => row.project === 'support');
    expect(support?.resolved.state).toBe('missing');
    expect(support?.codes).toContain('cli/portfolio-resolved-outdated');
  });

  it('refuses a project with no owner unless it is retired', () => {
    const made = portfolio({
      manifest: MANIFEST_TEXT.replace('    owner: platform-support\n', ''),
    });
    const run = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']);
    expect(run.code).toBe(1);
    const support = run.json<PortfolioReport>().customers.find((row) => row.project === 'support');
    expect(support?.status).toBe('policy (1)');
    expect(support?.codes).toContain('cli/portfolio-owner-missing');
  });

  it('refuses an overlay that resolves against a different base', () => {
    const made = portfolio();
    made.write(
      SUPPORT_OVERLAY,
      SUPPORT_OVERLAY_TEXT.replace('../app/app.spec.yaml', `../../claims/app/app.spec.yaml`),
    );
    const report = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']).json<PortfolioReport>();
    const support = report.customers.find((row) => row.project === 'support');
    expect(support?.codes).toContain('cli/portfolio-base-mismatch');
  });

  it('joins report artifacts under <artifacts>/<project>/<customer>', () => {
    const made = portfolio();
    made.write(
      'artifacts/support/acme-eu/run.baseline.json',
      JSON.stringify({
        dataset: 'reply_quality',
        dataset_version: 1,
        metrics: [{ metric: 'exact', mean: 0.9 }],
      }),
    );
    const run = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']);
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
    const support = run.json<PortfolioReport>().customers.find((row) => row.project === 'support');
    expect(support?.measured?.baselines).toHaveLength(1);

    const textRun = aid(made, ['fleet', '--portfolio', MANIFEST]);
    expect(textRun.stdout).toContain('1 baseline(s): exact 0.9');
  });

  it('refuses a directory and a portfolio together', () => {
    const made = portfolio();
    const run = aid(made, ['fleet', 'customers', '--portfolio', MANIFEST, '--json']);
    expect(run.code).toBe(2);
    expect(diagnosticsOf(run)[0]?.code).toBe('cli/fleet-portfolio-conflict');
  });

  it('refuses an unreadable portfolio and a malformed one', () => {
    const made = emptyProject();
    created.push(made);
    const missing = aid(made, ['fleet', '--portfolio', 'nope.yaml', '--json']);
    expect(missing.code).toBe(1);
    expect(diagnosticsOf(missing)[0]?.code).toBe('cli/portfolio-unreadable');

    made.write(MANIFEST, 'version: 2\nprojects: []\n');
    const invalid = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']);
    expect(invalid.code).toBe(1);
    expect(diagnosticsOf(invalid).every((one) => one.code === 'cli/portfolio-invalid')).toBe(true);
  });

  it('reports a project pack lockfile and flags a stale one under policy', () => {
    const made = portfolio();
    cpSync(join(REPO_ROOT, 'packs'), join(made.root, 'packs'), { recursive: true });
    const lock = aid(made, [
      'pack',
      'resolve',
      SUPPORT_BASE,
      '--packs',
      'pii-guardrails@1.0.0',
      '--out',
      'projects/support/app/app.composed.yaml',
      '--lock',
      'projects/support/app/aid.pack.lock.yaml',
    ]);
    expect(lock.code, `${lock.stdout}${lock.stderr}`).toBe(0);
    made.write(
      MANIFEST,
      MANIFEST_TEXT.replace(
        `    overlays:\n      - ${SUPPORT_OVERLAY}`,
        `    packs: projects/support/app/aid.pack.lock.yaml\n    overlays:\n      - ${SUPPORT_OVERLAY}`,
      ),
    );

    const current = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']);
    expect(current.code, `${current.stdout}${current.stderr}`).toBe(0);
    const currentSupport = current
      .json<PortfolioReport>()
      .customers.find((row) => row.project === 'support');
    expect(currentSupport?.packs?.state).toBe('current');
    expect(currentSupport?.packs?.packs[0]).toMatchObject({
      name: 'pii-guardrails',
      state: 'current',
    });
    expect(aid(made, ['fleet', '--portfolio', MANIFEST]).stdout).toContain('packs');

    made.remove('packs/pii-guardrails/1.0.0/aid.pack.yaml');
    const stale = aid(made, ['fleet', '--portfolio', MANIFEST, '--json']);
    expect(stale.code).toBe(1);
    const staleSupport = stale
      .json<PortfolioReport>()
      .customers.find((row) => row.project === 'support');
    expect(staleSupport?.packs?.state).toBe('missing');
    expect(staleSupport?.status).toBe('policy (1)');
    expect(staleSupport?.codes).toContain('cli/portfolio-packs-stale');
  });
});
