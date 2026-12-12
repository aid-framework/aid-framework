import { describe, expect, it } from 'vitest';

import { IR_DIAGNOSTIC_CODES, runGates } from '../../src/index.js';
import { codesOf, first, mutateIR } from '../helpers.js';

const GATE = 'ownership';

/** The enterprise fixture, moved to the version that introduced the labels. */
function enterpriseAt39() {
  const ir = mutateIR('v26-controls.yaml');
  ir.specVersion = '0.39';
  return ir;
}

describe('ownership gate', () => {
  it('passes a standard document that declares no owner or data class', () => {
    const ir = mutateIR('v26-controls.yaml');
    ir.profile = 'standard';
    ir.specVersion = '0.39';
    expect(runGates(ir).byGate[GATE].diagnostics).toEqual([]);
  });

  it('passes an enterprise document written before the labels existed', () => {
    const ir = mutateIR('v26-controls.yaml');
    ir.specVersion = '0.38';
    expect(runGates(ir).byGate[GATE].diagnostics).toEqual([]);
  });

  it('refuses an enterprise 0.39 document that leaves every label unanswered', () => {
    const { diagnostics } = runGates(enterpriseAt39()).byGate[GATE];

    expect(diagnostics).toHaveLength(5);
    expect(codesOf(diagnostics)).toEqual([
      IR_DIAGNOSTIC_CODES.dataClassMissing,
      IR_DIAGNOSTIC_CODES.dataClassMissing,
      IR_DIAGNOSTIC_CODES.ownerMissing,
      IR_DIAGNOSTIC_CODES.ownerMissing,
      IR_DIAGNOSTIC_CODES.ownerMissing,
    ]);
  });

  it('names the project, the agent and the pipeline it rejected', () => {
    const ir = enterpriseAt39();
    const { diagnostics } = runGates(ir).byGate[GATE];

    const project = diagnostics.find((diagnostic) => diagnostic.path[0] === 'project');
    expect(project?.code).toBe(IR_DIAGNOSTIC_CODES.ownerMissing);
    expect(project?.message).toContain('requires a project owner');

    const agent = first(ir.agents);
    expect(
      diagnostics.some(
        (diagnostic) =>
          diagnostic.code === IR_DIAGNOSTIC_CODES.ownerMissing &&
          diagnostic.path.join('.') === `agents.${agent.id}`,
      ),
    ).toBe(true);
    expect(
      diagnostics.some(
        (diagnostic) =>
          diagnostic.code === IR_DIAGNOSTIC_CODES.dataClassMissing &&
          diagnostic.path.join('.') === `agents.${agent.id}`,
      ),
    ).toBe(true);

    const pipeline = first(ir.pipelines);
    expect(
      diagnostics.some(
        (diagnostic) =>
          diagnostic.code === IR_DIAGNOSTIC_CODES.ownerMissing &&
          diagnostic.path.join('.') === `pipelines.${pipeline.id}`,
      ),
    ).toBe(true);
  });

  it('passes once the labels are declared', () => {
    const ir = enterpriseAt39();
    ir.project.owner = 'team-claims';
    first(ir.agents).owner = 'team-claims';
    first(ir.agents).dataClass = 'confidential';
    first(ir.pipelines).owner = 'team-claims';
    first(ir.pipelines).dataClass = 'confidential';

    expect(runGates(ir).byGate[GATE].diagnostics).toEqual([]);
  });

  it('reports the two labels separately, so the fix names the missing one', () => {
    const ir = enterpriseAt39();
    ir.project.owner = 'team-claims';
    first(ir.agents).owner = 'team-claims';
    first(ir.pipelines).owner = 'team-claims';

    const { diagnostics } = runGates(ir).byGate[GATE];
    expect(diagnostics).toHaveLength(2);
    expect(
      diagnostics.every((diagnostic) => diagnostic.code === IR_DIAGNOSTIC_CODES.dataClassMissing),
    ).toBe(true);
    expect(first(diagnostics).hint ?? '').toContain(
      'checks that a label is declared, not that it is correct',
    );
  });
});
