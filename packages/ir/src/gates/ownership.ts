/**
 * Gate — ownership and data class.
 *
 * The fleet questions at twenty customers are not technical: *who answers for this
 * service, and how sensitive is the data it handles?* Until 0.39 the document had no
 * place to say either, so `aid fleet` could list a customer's region and cost ceiling
 * but not the team that would be paged, and `aid review` could itemise a deployment's
 * controls but not the data classification they were chosen for.
 *
 * The labels are declarations, not controls. No build can check that `team-claims` exists
 * or that `confidential` is the right classification for a given workload, so the gate's
 * job is narrower and still worth having: it refuses an `enterprise` document that leaves
 * the question unanswered, and `aid review` lists the answers as things a reviewer has to
 * confirm. That is the same split the boundary page makes for identity and approvals.
 *
 * The rule is scoped to `profile: enterprise` and to spec 0.39 or later. A 0.38 document
 * has no key with which to satisfy it, and requiring one there would be a gate nobody can
 * pass -- the approximation this layer refuses everywhere else.
 */

import { specVersionAtLeast } from '@aid-framework/spec';
import { IR_DIAGNOSTIC_CODES, type IrDiagnostic } from '../diagnostics.js';
import type { IR } from '../shapes.js';
import { type GateOptions, type GateResult, NO_SUPPRESSIONS, reporter } from './contract.js';

/** The spec version that first let a document declare an owner and a data class. */
export const OWNERSHIP_MIN_VERSION = '0.39';

export function ownershipGate(ir: IR, options: GateOptions): GateResult {
  const diagnostics: IrDiagnostic[] = [];
  const report = reporter(options);

  if (ir.profile !== 'enterprise' || !specVersionAtLeast(ir.specVersion, OWNERSHIP_MIN_VERSION)) {
    return { diagnostics, suppressed: NO_SUPPRESSIONS };
  }

  if (ir.project.owner === undefined) {
    diagnostics.push(
      report.error({
        code: IR_DIAGNOSTIC_CODES.ownerMissing,
        message: `the ownership gate rejected this document: profile enterprise requires a project owner, and project.owner is absent`,
        path: ['project', 'owner'],
        hint: 'add `owner: <team-slug>` to project, so a fleet review names the team that answers for the service',
      }),
    );
  }

  for (const agent of ir.agents) {
    if (agent.owner === undefined) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.ownerMissing,
          message: `the ownership gate rejected "${agent.id}": profile enterprise requires an owner for every agent, and this one declares none`,
          path: ['agents', agent.id],
          hint: `add \`owner: <team-slug>\` to agents.${agent.id}`,
        }),
      );
    }
    if (agent.dataClass === undefined) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.dataClassMissing,
          message: `the ownership gate rejected "${agent.id}": profile enterprise requires a data class for every agent, and this one declares none`,
          path: ['agents', agent.id],
          hint: `add \`dataClass: <classification>\` to agents.${agent.id}; the build checks that a label is declared, not that it is correct`,
        }),
      );
    }
  }

  for (const pipeline of ir.pipelines) {
    // Every declared pipeline carries the requirement, not only the HTTP-triggered ones:
    // a manual pipeline still runs against a customer's data, and the reviewer's question
    // -- who answers for it, how sensitive is its input -- does not depend on whether a
    // route reaches it.
    if (pipeline.owner === undefined) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.ownerMissing,
          message: `the ownership gate rejected "${pipeline.id}": profile enterprise requires an owner for every pipeline, and this one declares none`,
          path: ['pipelines', pipeline.id],
          hint: `add \`owner: <team-slug>\` to pipelines.${pipeline.id}`,
        }),
      );
    }
    if (pipeline.dataClass === undefined) {
      diagnostics.push(
        report.error({
          code: IR_DIAGNOSTIC_CODES.dataClassMissing,
          message: `the ownership gate rejected "${pipeline.id}": profile enterprise requires a data class for every pipeline, and this one declares none`,
          path: ['pipelines', pipeline.id],
          hint: `add \`dataClass: <classification>\` to pipelines.${pipeline.id}; the build checks that a label is declared, not that it is correct`,
        }),
      );
    }
  }

  return { diagnostics, suppressed: NO_SUPPRESSIONS };
}
