/**
 * Agent tracing parity: agent spans, child model/tool spans, guardrail and HITL events,
 * delegation/transfer attributes, and value-bound redaction of recorded model text.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AgentCheckpoint,
  ATTRIBUTES,
  flushLocalTrace,
  GuardrailBlockedError,
  Principal,
  ScriptedTurn,
  Tool,
  TRACE_DIR_ENV,
} from '../src/index.js';
import {
  ADMIN_ONLY,
  agentDef,
  build,
  CHEAP_COST,
  document,
  guardrailDef,
  modelDef,
  promptDef,
  recordingTool,
  solo,
  toolDef,
} from './agent-support.js';

const ADDRESS = 'ada@example.com';
const ADMIN = new Principal({ roles: ['admin'] });
const created: string[] = [];

function traceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aid-agent-trace-'));
  created.push(dir);
  process.env[TRACE_DIR_ENV] = dir;
  return dir;
}

async function records(dir: string): Promise<Record<string, unknown>[]> {
  await flushLocalTrace();
  const names = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  return names.flatMap((name) =>
    readFileSync(join(dir, name), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
}

function attrs(record: Record<string, unknown> | undefined): Record<string, unknown> {
  return (record?.attributes ?? {}) as Record<string, unknown>;
}

function eventsOf(
  record: Record<string, unknown> | undefined,
): { name: string; attributes: Record<string, unknown> }[] {
  return (record?.events ?? []) as { name: string; attributes: Record<string, unknown> }[];
}

afterEach(() => {
  delete process.env[TRACE_DIR_ENV];
  delete process.env.AID_TRACE_CONTENT;
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('agent spans', () => {
  it('opens one invoke_agent INTERNAL span with model children under it', async () => {
    const dir = traceDir();
    const harness = build(solo({ models: [modelDef('cheap', { cost: CHEAP_COST })] }), {
      script: [ScriptedTurn.answer('hello')],
    });

    await harness.runtime.run('solo', 'hi', { principal: ADMIN });

    const written = await records(dir);
    const agent = written.find((record) => record.name === 'invoke_agent solo');
    const chat = written.find((record) => record.name === 'chat cheap-1');
    expect(agent?.kind).toBe('INTERNAL');
    expect(attrs(agent)[ATTRIBUTES.operation]).toBe('invoke_agent');
    expect(attrs(agent)[ATTRIBUTES.agentName]).toBe('solo');
    expect(attrs(agent)[ATTRIBUTES.agentStandardId]).toBe('solo');
    expect(attrs(agent)[ATTRIBUTES.agentId]).toBe('solo');
    expect(attrs(agent)[ATTRIBUTES.agentEngine]).toBe('native');
    expect(attrs(agent)[ATTRIBUTES.agentStatus]).toBe('completed');
    expect(attrs(agent)[ATTRIBUTES.agentSteps]).toBe(1);
    expect(chat?.kind).toBe('CLIENT');
    expect(chat?.parent_span_id).toBe(agent?.span_id);
    expect(chat?.trace_id).toBe(agent?.trace_id);
  });

  it('records guardrail events on the agent span for flag decisions', async () => {
    const dir = traceDir();
    const harness = build(
      solo({
        guardrailSpecs: [
          guardrailDef('pii', {
            stages: ['input'],
            policies: ['pii-detect'],
            action: 'flag',
          }),
        ],
      }),
      { script: [ScriptedTurn.answer('ok')] },
    );

    const result = await harness.runtime.run('solo', `mail ${ADDRESS}`, { principal: ADMIN });

    expect(result.guardrails).toHaveLength(1);
    const agent = (await records(dir)).find((record) => record.name === 'invoke_agent solo');
    const guardrail = eventsOf(agent).find((event) => event.name === 'aid.guardrail');
    expect(guardrail?.attributes).toEqual({
      [ATTRIBUTES.guardrailId]: 'pii',
      [ATTRIBUTES.guardrailStage]: 'input',
      [ATTRIBUTES.guardrailAction]: 'flag',
      [ATTRIBUTES.guardrailPolicies]: 'pii-detect',
    });
  });

  it('records approval pauses and resumes as HITL events on separate drive spans', async () => {
    const dir = traceDir();
    const { tool } = recordingTool();
    const harness = build(
      solo({
        models: [modelDef('cheap', { cost: CHEAP_COST })],
        toolSpecs: [toolDef('search', 'search', { sideEffects: 'read' })],
        tools: ['search'],
        hitl: { when: ADMIN_ONLY, channel: 'ops' },
      }),
      {
        tools: [tool],
        script: [ScriptedTurn.tool('search', { query: 'order' }), ScriptedTurn.answer('done')],
      },
    );

    const paused = await harness.runtime.run('solo', 'Refund', { principal: ADMIN });
    expect(paused.status).toBe('paused');
    const afterPause = (await records(dir)).filter((record) => record.name === 'invoke_agent solo');
    expect(afterPause).toHaveLength(1);
    const pause = eventsOf(afterPause[0]).find((event) => event.name === 'aid.hitl');
    expect(pause?.attributes).toMatchObject({
      [ATTRIBUTES.hitlPhase]: 'pause',
      [ATTRIBUTES.hitlChannel]: 'ops',
      [ATTRIBUTES.hitlStep]: 1,
    });
    expect(attrs(afterPause[0])[ATTRIBUTES.agentStatus]).toBe('paused');

    const resumed = await harness.runtime.resume(paused.checkpoint as AgentCheckpoint, 'approve', {
      principal: ADMIN,
    });
    expect(resumed.status).toBe('completed');
    const spans = (await records(dir)).filter((record) => record.name === 'invoke_agent solo');
    const resume = spans
      .flatMap((span) => eventsOf(span))
      .find(
        (event) => event.name === 'aid.hitl' && event.attributes[ATTRIBUTES.hitlPhase] === 'resume',
      );
    expect(resume?.attributes).toMatchObject({
      [ATTRIBUTES.hitlPhase]: 'resume',
      [ATTRIBUTES.hitlChannel]: 'ops',
      [ATTRIBUTES.hitlDecision]: 'approve',
    });
  });

  it('records guardrail escalation pauses with the guardrail as their when', async () => {
    const dir = traceDir();
    const { tool, recorder } = recordingTool();
    const harness = build(
      solo({
        toolSpecs: [toolDef('search', 'search', { sideEffects: 'read' })],
        tools: ['search'],
        guardrailSpecs: [
          guardrailDef('ask', {
            stages: ['tool-call'],
            tools: ['search'],
            policies: ['pii-detect'],
            action: 'escalate',
          }),
        ],
      }),
      {
        tools: [tool],
        script: [ScriptedTurn.tool('search', { query: ADDRESS }), ScriptedTurn.answer('done')],
      },
    );

    const paused = await harness.runtime.run('solo', 'Refund', { principal: ADMIN });
    expect(paused.status).toBe('paused');
    expect(recorder.calls).toBe(0);

    const agent = (await records(dir)).find((record) => record.name === 'invoke_agent solo');
    const events = eventsOf(agent);
    expect(events.find((event) => event.name === 'aid.guardrail')?.attributes).toMatchObject({
      [ATTRIBUTES.guardrailId]: 'ask',
      [ATTRIBUTES.guardrailStage]: 'tool-call',
      [ATTRIBUTES.guardrailAction]: 'escalate',
    });
    expect(events.find((event) => event.name === 'aid.hitl')?.attributes).toMatchObject({
      [ATTRIBUTES.hitlPhase]: 'pause',
      [ATTRIBUTES.hitlWhen]: 'guardrail:ask',
      [ATTRIBUTES.hitlStep]: 1,
    });
    expect(attrs(agent)[ATTRIBUTES.agentStatus]).toBe('paused');

    const resumed = await harness.runtime.resume(paused.checkpoint as AgentCheckpoint, 'approve', {
      principal: ADMIN,
    });
    expect(resumed.status).toBe('completed');
    expect(recorder.queries).toEqual([ADDRESS]);
  });

  it('marks a blocked run failed with an exception event', async () => {
    const dir = traceDir();
    const harness = build(
      solo({
        guardrailSpecs: [
          guardrailDef('toxic', { stages: ['output'], policies: ['toxicity'], action: 'block' }),
        ],
      }),
      { script: [ScriptedTurn.answer('you should die')] },
    );

    await expect(harness.runtime.run('solo', 'hi', { principal: ADMIN })).rejects.toBeInstanceOf(
      GuardrailBlockedError,
    );

    const agent = (await records(dir)).find((record) => record.name === 'invoke_agent solo');
    expect(agent).toBeDefined();
    if (agent === undefined) throw new Error('expected invoke_agent span');
    expect((agent.status as { code: string }).code).toBe('ERROR');
    expect(eventsOf(agent).some((event) => event.name === 'exception')).toBe(true);
  });

  it('records delegate and transfer targets on the caller span', async () => {
    const dir = traceDir();
    const delegated = build(
      document({
        models: [modelDef('cheap', { cost: CHEAP_COST })],
        prompts: [promptDef('front', 'front'), promptDef('worker', 'worker')],
        agents: [
          agentDef('front', { prompt: 'front', delegates: ['worker'], tools: [] }),
          agentDef('worker', { prompt: 'worker', tools: [] }),
        ],
      }),
      {
        script: [
          ScriptedTurn.tool('delegate_to_worker', { message: 'check' }),
          ScriptedTurn.answer('worker answer'),
          ScriptedTurn.answer('front answer'),
        ],
      },
    );

    const result = await delegated.runtime.run('front', 'question', { principal: ADMIN });
    expect(result.answer).toBe('front answer');
    const spans = await records(dir);
    const front = spans.find((record) => record.name === 'invoke_agent front');
    const worker = spans.find((record) => record.name === 'invoke_agent worker');
    expect(attrs(front)[ATTRIBUTES.agentDelegateTo]).toBe('worker');
    expect(worker?.parent_span_id).toBe(front?.span_id);
    expect(worker?.trace_id).toBe(front?.trace_id);

    const transferred = build(
      document({
        models: [modelDef('cheap', { cost: CHEAP_COST })],
        prompts: [promptDef('front', 'front'), promptDef('worker', 'worker')],
        agents: [
          agentDef('front', { prompt: 'front', handoffs: ['worker'], tools: [] }),
          agentDef('worker', { prompt: 'worker', tools: [] }),
        ],
      }),
      {
        script: [
          ScriptedTurn.tool('transfer_to_worker', { message: 'take over' }),
          ScriptedTurn.answer('worker answer'),
        ],
      },
    );
    const moved = await transferred.runtime.run('front', 'question', { principal: ADMIN });
    expect(moved.agentId).toBe('worker');
    const movedSpans = (await records(dir)).filter(
      (record) => record.name === 'invoke_agent front',
    );
    expect(movedSpans.some((span) => attrs(span)[ATTRIBUTES.agentTransferTo] === 'worker')).toBe(
      true,
    );
  });
});

describe('agent content redaction', () => {
  it('redacts bound tool arguments from recorded model text without changing what the model sees', async () => {
    const dir = traceDir();
    process.env.AID_TRACE_CONTENT = '1';
    const tool = Tool.of({
      name: 'lookup',
      description: 'lookup',
      parameters: {
        type: 'object',
        properties: { email: { type: 'string' }, query: { type: 'string' } },
        additionalProperties: false,
      },
      handler: () => `found ${ADDRESS}`,
    });
    const doc = solo({
      models: [modelDef('cheap', { cost: CHEAP_COST })],
      toolSpecs: [toolDef('lookup', 'lookup', { sideEffects: 'read' })],
      tools: ['lookup'],
    });
    doc.observability = { redact: ['email'] };
    const harness = build(doc, {
      tools: [tool],
      script: [
        ScriptedTurn.tool('lookup', { email: ADDRESS, query: 'order' }),
        ScriptedTurn.answer('done'),
      ],
    });

    await harness.runtime.run('solo', 'Refund', { principal: ADMIN });

    const secondRequest = harness.provider.calls[1];
    expect(secondRequest?.messages.map((message) => message.content).join('\n')).toContain(ADDRESS);
    const chats = (await records(dir)).filter((record) => record.name === 'chat cheap-1');
    expect(chats).toHaveLength(2);
    const second = chats[1];
    expect(attrs(second)[ATTRIBUTES.inputText]).toContain('[redacted:email]');
    expect(attrs(second)[ATTRIBUTES.inputText]).not.toContain(ADDRESS);
    expect(attrs(second)[ATTRIBUTES.inputText]).toContain('found [redacted:email]');
  });
});
