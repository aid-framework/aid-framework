/**
 * `aid cost --estimate` prices a document before it is deployed.
 *
 * The rules this pins are the ones a reader would otherwise have to trust: the numbers come
 * from the same catalog the cost gate uses, an unpriceable path is a dash rather than zero,
 * an agent target is not guessed at, and a trace flag beside `--estimate` is a wrong
 * invocation because the two read different things.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { aid, diagnosticsOf, type Project, project } from './helpers.js';

const created: Project[] = [];

function scratch(specText?: string): Project {
  const made = project(specText);
  created.push(made);
  return made;
}

afterAll(() => {
  for (const made of created) made.close();
});

interface EstimateRow {
  readonly eval: string;
  readonly target: string;
  readonly costPerRun?: number;
  readonly costPerThousandRuns?: number;
  readonly unestimated: boolean;
  readonly unpriced: readonly string[];
}

interface Estimate {
  readonly spec: string;
  readonly estimated: boolean;
  readonly evals: readonly EstimateRow[];
}

describe('aid cost --estimate', () => {
  it('prices each eval target and says on its own line that nothing was measured', () => {
    const made = scratch();
    const run = aid(made, ['cost', '--estimate']);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(
      'estimate: per run, from the committed catalog; nothing below is measured',
    );
    expect(run.stdout).toContain('classify_quality');
    expect(run.stdout).toContain('per 1,000');
  });

  it('reports the same facts as one JSON document', () => {
    const made = scratch();
    const doc = aid(made, ['cost', '--estimate', '--json']).json<Estimate>();

    expect(doc.estimated).toBe(true);
    expect(doc.spec).toBe('app/app.spec.yaml');
    const priced = doc.evals.find((row) => row.eval === 'classify_quality');
    expect(priced?.costPerRun).toBeGreaterThan(0);
    expect(priced?.costPerThousandRuns).toBeCloseTo((priced?.costPerRun ?? 0) * 1000, 6);
  });

  it('marks an agent target as unestimated rather than pricing a guess', () => {
    const made = scratch();
    const doc = aid(made, ['cost', '--estimate', '--json']).json<Estimate>();
    const agent = doc.evals.find((row) => row.target.startsWith('agent:'));

    expect(agent?.unestimated).toBe(true);
    expect(agent?.costPerRun).toBeUndefined();
    expect(aid(made, ['cost', '--estimate']).stdout).toContain('no per-run estimate');
  });

  it('refuses a trace flag beside --estimate, because the two read different things', () => {
    const made = scratch();
    const run = aid(made, ['cost', '--estimate', '--budget', '1', '--json']);

    expect(run.code).toBe(2);
    expect(diagnosticsOf(run).map((diagnostic) => diagnostic.code)).toContain(
      'cli/cost-estimate-flags',
    );
  });

  it('refuses a positional trace directory beside --estimate', () => {
    const made = scratch();
    expect(aid(made, ['cost', 'traces', '--estimate']).code).toBe(2);
  });

  it('refuses a spec the build refuses instead of estimating part of it', () => {
    const made = scratch();
    made.setSpec('specVersion: "0.39"\nproject:\n  name: x\nunknownSection: true\n');
    const run = aid(made, ['cost', '--estimate']);

    expect(run.code).toBe(1);
    expect(run.stdout).toContain('not estimable');
  });

  it('shows a dash and a warning when a model on the path has no price', () => {
    const made = scratch();
    // Remove the committed profile and pin an id the catalog does not know. The document
    // still builds -- an unpriced model is a warning, not an error -- and the estimate says
    // so rather than reading the missing rate as zero.
    const original = made.read('app/app.spec.yaml');
    made.setSpec(
      original
        .replace('    costProfile: openai-gpt-4o-mini\n', '')
        .replace('modelId: gpt-4o-mini', 'modelId: not-in-the-catalog'),
    );
    const run = aid(made, ['cost', '--estimate', '--json']);
    const doc = run.json<Estimate>();

    expect(run.code).toBe(0);
    const priced = doc.evals.find((row) => row.eval === 'classify_quality');
    expect(priced?.costPerRun).toBeUndefined();
    expect(priced?.unpriced).toContain('fast');
    expect(diagnosticsOf(run).map((diagnostic) => diagnostic.code)).toContain(
      'cli/cost-estimate-unpriced',
    );
  });
});
