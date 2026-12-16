import { describe, expect, it } from 'vitest';

import {
  buildIR,
  type IR,
  IR_DIAGNOSTIC_CODES,
  type IrDiagnosticCode,
  runGates,
} from '../../src/index.js';
import { codesOf, first } from '../helpers.js';

/**
 * The resume route is one route for every agent, and what it accepts decides whether
 * holding a checkpoint is authority to run a paused write. These tests drive the gate
 * directly: the negative cases are all valid documents, so layer 1 lets them through and
 * the gate is the only thing that can refuse them.
 */

interface Options {
  specVersion?: string;
  profile?: string;
  /** Omitted means the document declares no store at all. */
  state?: Record<string, unknown>;
  agentState?: Record<string, unknown>;
  guardrailAction?: string;
  /** Adds a second pausable agent, for the agreement cases. */
  second?: Record<string, unknown>;
  tools?: Record<string, unknown>;
  agents?: Record<string, unknown>;
  deployments?: Record<string, unknown>;
  observability?: Record<string, unknown>;
}

const TYPES = {
  Claim: {
    kind: 'struct' as const,
    fields: { id: { type: 'string' as const, required: true } },
  },
};

const READ_TOOL = {
  lookup_claim: {
    description: 'Look up a claim.',
    input: 'Claim',
    output: 'Claim',
    handler: { kind: 'business' as const, symbol: 'lookup_claim' },
    sideEffects: 'read' as const,
  },
};

const WRITE_TOOL = {
  ...READ_TOOL,
  file_claim: {
    description: 'File a claim.',
    input: 'Claim',
    output: 'Claim',
    handler: { kind: 'business' as const, symbol: 'file_claim' },
    sideEffects: 'write' as const,
  },
};

/**
 * A document whose only agent can pause, so the gate has something to judge.
 *
 * The pause comes from `action: escalate` on a guardrail the agent carries -- the third
 * route `agentCanPause` honours -- which keeps every case independent of whether the agent
 * also reaches a write tool. That independence matters: the delivery gate already refuses
 * an enterprise write with no store, and the replay case has to be observed on an agent
 * that gate leaves alone.
 */
function document(options: Options = {}): unknown {
  const agent: Record<string, unknown> = {
    model: 'm',
    instructions: 'Review the claim.',
    tools: ['lookup_claim'],
    maxSteps: 6,
    maxCostBudget: 1,
    guardrails: ['escalate_to_human'],
    ...options.agents,
  };
  if (options.agentState !== undefined) agent.state = options.agentState;

  const doc: Record<string, unknown> = {
    specVersion: options.specVersion ?? '0.32',
    project: { name: 'p' },
    profile: options.profile ?? 'standard',
    types: TYPES,
    models: {
      m: { provider: 'openai', modelId: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY' },
    },
    tools: options.tools ?? READ_TOOL,
    guardrails: {
      escalate_to_human: {
        stages: ['output'],
        policies: ['pii-detect'],
        action: options.guardrailAction ?? 'escalate',
      },
    },
    agents: { reviewer: agent },
  };
  if (options.second !== undefined) {
    (doc.agents as Record<string, unknown>).second = {
      model: 'm',
      instructions: 'Review it again.',
      tools: ['lookup_claim'],
      maxSteps: 6,
      maxCostBudget: 1,
      guardrails: ['escalate_to_human'],
      ...options.second,
    };
  }
  if (options.state !== undefined) doc.state = options.state;
  if (options.deployments !== undefined) doc.deployments = options.deployments;
  if (options.observability !== undefined) doc.observability = options.observability;
  return doc;
}

interface Outcome {
  ir: IR;
  codes: string[];
  diagnostics: { code: IrDiagnosticCode; severity: string; message: string }[];
}

function resume(options: Options = {}): Outcome {
  const built = buildIR(document(options));
  const diagnostics = runGates(built.ir).byGate.resume.diagnostics;
  return {
    ir: built.ir,
    codes: codesOf(diagnostics),
    diagnostics: diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
    })),
  };
}

function severityOf(options: Options, code: IrDiagnosticCode): string {
  return only(resume(options), code).severity;
}

/** The one diagnostic with `code`, or a failure naming what was actually emitted. */
function only(outcome: Outcome, code: IrDiagnosticCode) {
  const matches = outcome.diagnostics.filter((entry) => entry.code === code);
  const head = matches[0];
  if (head === undefined || matches.length !== 1) {
    throw new Error(
      `expected exactly one ${code}, found ${matches.length} in:\n${outcome.codes.join(', ')}`,
    );
  }
  return head;
}

const SIGNED = { kind: 'postgres', urlEnv: 'DATABASE_URL', signingKeyEnv: 'AID_CHECKPOINT_KEY' };

describe('the resume gate', () => {
  it('says nothing about a document whose agents cannot pause', () => {
    const outcome = resume({ guardrailAction: 'block' });
    expect(outcome.codes).toEqual([]);
  });

  it('accepts an enterprise document that signs its checkpoints and stores their nonces', () => {
    const outcome = resume({ profile: 'enterprise', state: SIGNED });
    expect(outcome.codes).toEqual([]);
  });

  it('refuses an enterprise document whose paused runs are unsigned', () => {
    const outcome = resume({
      profile: 'enterprise',
      state: { kind: 'postgres', urlEnv: 'DATABASE_URL' },
    });
    expect(outcome.codes).toEqual([IR_DIAGNOSTIC_CODES.resumeUnsigned]);
    const unsigned = only(outcome, IR_DIAGNOSTIC_CODES.resumeUnsigned);
    expect(unsigned.severity).toBe('error');
    expect(unsigned.message).toContain('bearer capability');
  });

  it('warns rather than errors about an unsigned resume under standard', () => {
    const outcome = resume({ state: { kind: 'postgres', urlEnv: 'DATABASE_URL' } });
    expect(outcome.codes).toEqual([IR_DIAGNOSTIC_CODES.resumeUnsigned]);
    expect(
      severityOf(
        { state: { kind: 'postgres', urlEnv: 'DATABASE_URL' } },
        IR_DIAGNOSTIC_CODES.resumeUnsigned,
      ),
    ).toBe('warning');
  });

  it('warns instead of errors when the document is too old to name a signing key', () => {
    // An author before 0.32 has no key to declare, so an error would be a refusal with no
    // available fix. The warning names the version that makes it fixable.
    const options: Options = {
      profile: 'enterprise',
      specVersion: '0.31',
      state: { kind: 'postgres', urlEnv: 'DATABASE_URL' },
    };
    expect(severityOf(options, IR_DIAGNOSTIC_CODES.resumeUnsigned)).toBe('warning');
    expect(first(resume(options).diagnostics).message).toContain('0.32');
  });

  it('refuses an enterprise document that cannot refuse a replay', () => {
    const outcome = resume({ profile: 'enterprise' });
    expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeReplayWeak);
    expect(severityOf({ profile: 'enterprise' }, IR_DIAGNOSTIC_CODES.resumeReplayWeak)).toBe(
      'error',
    );
  });

  it('warns that a standard document refutes a replay only within one process', () => {
    const outcome = resume();
    expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeReplayWeak);
    expect(severityOf({}, IR_DIAGNOSTIC_CODES.resumeReplayWeak)).toBe('warning');
    expect(
      first(
        outcome.diagnostics.filter((entry) => entry.code === IR_DIAGNOSTIC_CODES.resumeReplayWeak),
      ).message,
    ).toContain('another replica');
  });

  it('leaves the missing store to the delivery gate when the agent writes', () => {
    // One absence, one diagnostic: the delivery gate already refuses this and naming the
    // same missing `state` twice would tell the author to make two changes to fix one.
    const outcome = resume({
      profile: 'enterprise',
      tools: WRITE_TOOL,
      agents: { tools: ['file_claim'] },
    });
    expect(outcome.codes).not.toContain(IR_DIAGNOSTIC_CODES.resumeReplayWeak);
  });

  it('refuses two pausable agents that name different signing keys', () => {
    const outcome = resume({
      profile: 'enterprise',
      state: SIGNED,
      second: { state: { kind: 'postgres', urlEnv: 'DATABASE_URL', signingKeyEnv: 'OTHER_KEY' } },
    });
    expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeKeyConflict);
    const conflict = only(outcome, IR_DIAGNOSTIC_CODES.resumeKeyConflict);
    expect(conflict.message).toContain('AID_CHECKPOINT_KEY');
    expect(conflict.message).toContain('OTHER_KEY');
  });

  it('refuses two pausable agents that declare different checkpoint lifetimes', () => {
    // One app, one signer, one window: the emitted `ttl_seconds` would otherwise be
    // whichever declaration the generator read first.
    const outcome = resume({
      profile: 'enterprise',
      state: { ...SIGNED, checkpointTtlMinutes: 15 },
      second: { state: { ...SIGNED, checkpointTtlMinutes: 60 } },
    });
    expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeKeyConflict);
    const conflict = only(outcome, IR_DIAGNOSTIC_CODES.resumeKeyConflict);
    expect(conflict.message).toContain('15');
    expect(conflict.message).toContain('60');
  });

  it('accepts one document-level lifetime shared by both pausable agents', () => {
    const outcome = resume({
      profile: 'enterprise',
      state: { ...SIGNED, checkpointTtlMinutes: 30 },
    });
    expect(outcome.codes).not.toContain(IR_DIAGNOSTIC_CODES.resumeKeyConflict);
  });

  it('refuses two pausable agents that declare different stores', () => {
    const outcome = resume({
      profile: 'enterprise',
      state: SIGNED,
      second: {
        state: { kind: 'sqlite', urlEnv: 'RUN_DB_PATH', signingKeyEnv: 'AID_CHECKPOINT_KEY' },
      },
    });
    expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeKeyConflict);
  });

  it('refuses a signing key that is the connection string', () => {
    const outcome = resume({
      profile: 'enterprise',
      state: { kind: 'postgres', urlEnv: 'DATABASE_URL', signingKeyEnv: 'DATABASE_URL' },
    });
    expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeKeyAlias);
    const alias = only(outcome, IR_DIAGNOSTIC_CODES.resumeKeyAlias);
    expect(alias.message).toContain('run-store connection string');
  });

  it('refuses a signing key that is another credential the app already uses', () => {
    // The provider key is already a name the document carries, so aliasing it is visible
    // at build time -- and a checkpoint key that is also the model key cannot be rotated
    // without rotating both.
    const outcome = resume({
      profile: 'enterprise',
      state: { kind: 'postgres', urlEnv: 'DATABASE_URL', signingKeyEnv: 'OPENAI_API_KEY' },
    });
    expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeKeyAlias);
    const alias = only(outcome, IR_DIAGNOSTIC_CODES.resumeKeyAlias);
    expect(alias.message).toContain('provider key for model "m"');
  });

  it('refuses a signing key that aliases an OTLP transport env variable', () => {
    const cases = [
      ['OTEL_HEADERS', 'OTLP request headers'],
      ['METRICS_ENDPOINT', 'OTLP metrics collector address'],
      ['METRICS_HEADERS', 'OTLP metrics request headers'],
    ] as const;
    for (const [envName, role] of cases) {
      const outcome = resume({
        specVersion: '0.41',
        profile: 'enterprise',
        state: { kind: 'postgres', urlEnv: 'DATABASE_URL', signingKeyEnv: envName },
        observability: {
          trace: true,
          export: 'otlp',
          endpointEnv: 'OTEL_EXPORTER_OTLP_ENDPOINT',
          headersEnv: 'OTEL_HEADERS',
          metricsEndpointEnv: 'METRICS_ENDPOINT',
          metricsHeadersEnv: 'METRICS_HEADERS',
        },
      });
      expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.resumeKeyAlias);
      const alias = only(outcome, IR_DIAGNOSTIC_CODES.resumeKeyAlias);
      expect(alias.message).toContain(role);
    }
  });

  it('reads the agent store over the document store, exactly as the generator does', () => {
    // The agent's own declaration wins, so an agent left unsigned under a signed document
    // is still unsigned -- and the gate has to see that rather than reading the document.
    const outcome = resume({
      profile: 'enterprise',
      state: SIGNED,
      agentState: { kind: 'postgres', urlEnv: 'DATABASE_URL' },
    });
    expect(outcome.codes).toEqual([IR_DIAGNOSTIC_CODES.resumeUnsigned]);
  });

  it('judges an agent that inherits the document store as signed', () => {
    const outcome = resume({ profile: 'enterprise', state: SIGNED });
    expect(outcome.codes).toEqual([]);
    expect(first(outcome.ir.agents).state).toEqual(SIGNED);
  });

  it('carries the resume window into the IR', () => {
    const outcome = resume({
      profile: 'enterprise',
      state: { ...SIGNED, checkpointTtlMinutes: 45 },
    });
    expect(outcome.ir.state?.checkpointTtlMinutes).toBe(45);
    expect(outcome.ir.state?.signingKeyEnv).toBe('AID_CHECKPOINT_KEY');
  });
});

/**
 * A signature proves the app issued a checkpoint. It does not say who may spend it, and
 * the generated route closes that gap only when the caller arrives with a subject -- which
 * needs somebody to verify a token first. `identity.verifiedBy` is that somebody, so a
 * document that names none leaves the checkpoint a bearer capability, and the gate has to
 * say so rather than let the signature imply an authorization it does not provide.
 */
describe('the resume gate on owner binding', () => {
  const IDENTITY = { kind: 'oidc', issuer: 'https://idp.example.com' };

  it('warns that a standard document leaves a signed checkpoint a bearer capability', () => {
    const outcome = resume({ specVersion: '0.34', state: SIGNED });
    expect(outcome.codes).toEqual([IR_DIAGNOSTIC_CODES.resumeOwnerUnbound]);
    const unbound = only(outcome, IR_DIAGNOSTIC_CODES.resumeOwnerUnbound);
    expect(unbound.severity).toBe('warning');
    expect(unbound.message).toContain('bearer capability');
  });

  it('refuses an enterprise document that names nobody who verifies a token', () => {
    const outcome = resume({ specVersion: '0.34', profile: 'enterprise', state: SIGNED });
    expect(only(outcome, IR_DIAGNOSTIC_CODES.resumeOwnerUnbound).severity).toBe('error');
  });

  it('says nothing once a deployment names who verifies tokens', () => {
    const outcome = resume({
      specVersion: '0.34',
      profile: 'enterprise',
      state: SIGNED,
      deployments: {
        prod: { target: 'container', identity: { ...IDENTITY, verifiedBy: 'api-gateway' } },
      },
    });
    expect(outcome.codes).toEqual([]);
  });

  it('stays quiet before the version that enforces it', () => {
    // The rule reads a key that exists from 0.33, but a 0.33 document was written before the
    // rule, and this build cannot tell it apart from a new one -- so escalating there would
    // refuse a document that built yesterday. 0.34 is where the rule starts.
    const outcome = resume({ specVersion: '0.33', profile: 'enterprise', state: SIGNED });
    expect(outcome.codes).toEqual([]);
  });

  it('leaves the missing declaration to the profile gate under enterprise', () => {
    // The profile gate already refuses `identity.verifiedBy` under `enterprise`, naming the
    // deployment. Reporting the same absence here would tell the author to make one change
    // and call it two problems.
    const outcome = resume({
      specVersion: '0.34',
      profile: 'enterprise',
      state: SIGNED,
      deployments: { prod: { target: 'container', identity: IDENTITY } },
    });
    expect(outcome.codes).toEqual([]);
  });

  it('says nothing about a document whose agents cannot pause', () => {
    const outcome = resume({ specVersion: '0.34', guardrailAction: 'block' });
    expect(outcome.codes).toEqual([]);
  });
});

/**
 * Retention and resumability are two clocks. Keeping a run longer than it can be resumed
 * is the useful case -- the row is audit material once the approval window closes. Keeping
 * it for *less* time is the impossible one: the store prunes the row while its checkpoint
 * still says the run is live.
 */
describe('the retention the run store honours', () => {
  it('refuses a retention shorter than the window it has to outlive', () => {
    const outcome = resume({ state: { ...SIGNED, ttlHours: 1, checkpointTtlMinutes: 120 } });

    expect(outcome.codes).toEqual([IR_DIAGNOSTIC_CODES.stateRetention]);
    const short = only(outcome, IR_DIAGNOSTIC_CODES.stateRetention);
    expect(short.severity).toBe('error');
    // Both numbers, because the fix is one of them and the author has to choose which.
    expect(short.message).toContain('60 minutes');
    expect(short.message).toContain('120');
  });

  it('accepts a retention equal to the window', () => {
    const outcome = resume({ state: { ...SIGNED, ttlHours: 1, checkpointTtlMinutes: 60 } });
    expect(outcome.codes).toEqual([]);
  });

  it('accepts a retention longer than the window', () => {
    // The normal case: resumable for ten minutes, kept for a day as audit material.
    const outcome = resume({ state: { ...SIGNED, ttlHours: 24, checkpointTtlMinutes: 10 } });
    expect(outcome.codes).toEqual([]);
  });

  it('compares against the default window when none is declared', () => {
    // 1h of retention is above the 15-minute default, so this is fine.
    const outcome = resume({ state: { ...SIGNED, ttlHours: 1 } });
    expect(outcome.codes).toEqual([]);
  });

  it('measures the window in minutes, not hours', () => {
    // 2 hours of retention against a 3-hour window: a document that named both in hours
    // and got the conversion wrong would land here.
    const outcome = resume({ state: { ...SIGNED, ttlHours: 2, checkpointTtlMinutes: 180 } });
    expect(outcome.codes).toEqual([IR_DIAGNOSTIC_CODES.stateRetention]);
    expect(only(outcome, IR_DIAGNOSTIC_CODES.stateRetention).message).toContain('120 minutes');
  });

  it('is refused under both profiles', () => {
    // Unlike replay protection, there is no profile where a silently unrunnable resume is
    // acceptable: the failure is a missing row, indistinguishable from a bad id.
    for (const profile of ['standard', 'enterprise']) {
      const outcome = resume({
        profile,
        state: { ...SIGNED, ttlHours: 1, checkpointTtlMinutes: 120 },
      });
      expect(outcome.codes).toContain(IR_DIAGNOSTIC_CODES.stateRetention);
    }
  });

  it('says nothing when no retention is declared', () => {
    const outcome = resume({ state: { ...SIGNED, checkpointTtlMinutes: 120 } });
    expect(outcome.codes).toEqual([]);
  });
});
