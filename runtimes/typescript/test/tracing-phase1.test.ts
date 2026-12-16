/**
 * Phase 1 tracing parity: content redaction, truncation markers, server spans,
 * pipeline/tool/retrieval spans, and the context passed to outbound calls.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ATTRIBUTES,
  bindRedactions,
  CompletionRequest,
  CostProfile,
  FakeDeterministicEmbedder,
  FakeProvider,
  flushLocalTrace,
  generateStep,
  InMemoryVectorStore,
  Message,
  ModelGateway,
  ModelSpec,
  outgoingTraceHeaders,
  Pipeline,
  PromptRegistry,
  PromptTemplate,
  parseTraceparent,
  Retriever,
  recordContent,
  redactValues,
  StopPipeline,
  serverSpan,
  startRuntimeSpan,
  Tool,
  ToolCall,
  ToolExecutor,
  TRACE_DIR_ENV,
  withActiveSpanContext,
  withRuntimeSpan,
  withServerSpan,
  withSpanAsyncIterable,
} from '../src/index.js';
import { binding, document, SMALL_ALIAS } from './support.js';

const created: string[] = [];

function traceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aid-trace-phase1-'));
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

describe('redaction', () => {
  it('binds only string values recursively and skips blanks', () => {
    expect(
      bindRedactions(['email', 'token', 'count'], {
        email: 'ada@example.com',
        nested: [{ token: 's3cret', email: false }],
        blank: '',
        count: 42,
        empty: '   ',
      }),
    ).toEqual([
      ['email', 'ada@example.com'],
      ['token', 's3cret'],
    ]);
    expect(bindRedactions(['email'], { blank: '  ' })).toEqual([]);
  });

  it('replaces longest values first with the named marker', () => {
    expect(
      redactValues('mail ada@example.com or ada@example', [
        ['short', 'ada@example'],
        ['email', 'ada@example.com'],
      ]),
    ).toBe('mail [redacted:email] or [redacted:short]');
    expect(redactValues('nothing', [['blank', '   ']])).toBe('nothing');
  });
});

describe('content capture and truncation', () => {
  it('records text only when AID_TRACE_CONTENT is enabled and marks truncation', async () => {
    const dir = traceDir();
    const long = 'x'.repeat(4005);

    await withRuntimeSpan(startRuntimeSpan('off'), async (span) => {
      recordContent(span, { inputText: 'hidden', outputText: 'hidden' });
    });
    let written = await records(dir);
    expect(
      attrs(written.find((entry) => entry.name === 'off'))[ATTRIBUTES.inputText],
    ).toBeUndefined();

    process.env.AID_TRACE_CONTENT = 'true';
    await withRuntimeSpan(startRuntimeSpan('on'), async (span) => {
      recordContent(span, { inputText: long, outputText: '  ' });
    });
    written = await records(dir);
    const on = written.find((entry) => entry.name === 'on');
    const attributes = attrs(on);
    expect(attributes[ATTRIBUTES.inputText]).toBe('x'.repeat(4000));
    expect(attributes[ATTRIBUTES.outputText]).toBeUndefined();
    expect(attributes[ATTRIBUTES.contentTruncated]).toBe(true);
    expect(attributes[ATTRIBUTES.contentTruncatedFields]).toEqual(['input']);
    expect(attributes[ATTRIBUTES.inputMessages]).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'x'.repeat(4000) }] },
    ]);
    expect(attributes['gen_ai.prompt.0.role']).toBe('user');
    expect(attributes['gen_ai.prompt.0.content']).toBe('x'.repeat(4000));
    expect(attributes['gen_ai.completion.0.role']).toBeUndefined();
  });

  it('records no truncation marker when text fits', async () => {
    const dir = traceDir();
    process.env.AID_TRACE_CONTENT = '1';

    await withRuntimeSpan(startRuntimeSpan('fit'), async (span) => {
      recordContent(span, { inputText: 'hello', outputText: 'world' });
    });

    const fit = (await records(dir)).find((entry) => entry.name === 'fit');
    expect(attrs(fit)[ATTRIBUTES.contentTruncated]).toBeUndefined();
    expect(attrs(fit)[ATTRIBUTES.outputText]).toBe('world');
    expect(eventsOf(fit)).toEqual([]);
  });
});

describe('server span and propagation', () => {
  it('parses a valid traceparent and ignores malformed or zero ids', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const spanId = '00f067aa0ba902b7';
    expect(parseTraceparent(`00-${traceId}-${spanId}-01`)).toEqual({
      traceId,
      spanId,
      traceFlags: 1,
    });
    expect(parseTraceparent(`00-${traceId}-${spanId}-00`)).toEqual({
      traceId,
      spanId,
      traceFlags: 0,
    });
    expect(parseTraceparent('garbage')).toBeUndefined();
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${spanId}-01`)).toBeUndefined();
    expect(parseTraceparent(`00-${traceId}-${'0'.repeat(16)}-01`)).toBeUndefined();
    expect(parseTraceparent(`01-${traceId}-${spanId}-01`)).toBeUndefined();
  });

  it('adopts the incoming traceparent and propagates the local span outward', async () => {
    const dir = traceDir();
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parentSpanId = '00f067aa0ba902b7';
    let outbound: Record<string, string> = {};

    await withServerSpan(
      'post',
      '/tickets/answer',
      { traceparent: `00-${traceId}-${parentSpanId}-01` },
      async (span) => {
        outbound = outgoingTraceHeaders();
        span.setAttribute(ATTRIBUTES.httpStatus, 200);
      },
    );

    const [server] = await records(dir);
    expect(server?.name).toBe('POST /tickets/answer');
    expect(server?.kind).toBe('SERVER');
    expect(server?.trace_id).toBe(traceId);
    expect(server?.parent_span_id).toBe(parentSpanId);
    expect(attrs(server)[ATTRIBUTES.httpMethod]).toBe('POST');
    expect(attrs(server)[ATTRIBUTES.httpRoute]).toBe('/tickets/answer');
    expect(attrs(server)[ATTRIBUTES.httpStatus]).toBe(200);
    expect(outbound.traceparent).toBe(`00-${traceId}-${server?.span_id}-01`);
  });

  it('ignores an invalid traceparent and starts a fresh local trace', async () => {
    const dir = traceDir();
    await withServerSpan('GET', '/health', { traceparent: 'invalid' }, async () => undefined);
    const [server] = await records(dir);
    expect(server?.parent_span_id).toBeNull();
    expect(String(server?.trace_id)).toMatch(/^[0-9a-f]{32}$/);
  });

  it('returns no propagation headers outside any span', () => {
    expect(outgoingTraceHeaders()).toEqual({});
  });
});

describe('streaming server span lifetime', () => {
  it('keeps a span active across an explicit context without ending it', async () => {
    const dir = traceDir();
    const parent = serverSpan('POST', '/stream');
    await withActiveSpanContext(parent, async () => {
      await withRuntimeSpan(startRuntimeSpan('child'), async () => undefined);
    });

    const beforeEnd = await records(dir);
    expect(beforeEnd.some((record) => record.name === 'child')).toBe(true);
    expect(beforeEnd.some((record) => record.name === 'POST /stream')).toBe(false);

    parent.end();
    const afterEnd = await records(dir);
    const server = afterEnd.find((record) => record.name === 'POST /stream');
    const child = afterEnd.find((record) => record.name === 'child');
    expect(child?.parent_span_id).toBe(server?.span_id);
    expect(child?.trace_id).toBe(server?.trace_id);
  });

  it('parents lazily-created spans and ends the server span when the stream completes', async () => {
    const dir = traceDir();
    const parent = serverSpan('POST', '/stream');
    const source = (async function* () {
      await withRuntimeSpan(startRuntimeSpan('lazy-child'), async () => undefined);
      yield 'one';
      yield 'two';
    })();
    const seen: string[] = [];
    for await (const item of withSpanAsyncIterable(parent, source)) seen.push(item);

    expect(seen).toEqual(['one', 'two']);
    const written = await records(dir);
    const server = written.find((record) => record.name === 'POST /stream');
    const child = written.find((record) => record.name === 'lazy-child');
    expect(server).toBeDefined();
    expect(child?.parent_span_id).toBe(server?.span_id);
    expect(child?.trace_id).toBe(server?.trace_id);
  });

  it('cancels the source and ends the span when a consumer stops early', async () => {
    const dir = traceDir();
    const parent = serverSpan('POST', '/stream');
    let cleaned = false;
    const source = (async function* () {
      try {
        yield 'one';
        yield 'two';
      } finally {
        cleaned = true;
      }
    })();
    for await (const item of withSpanAsyncIterable(parent, source)) {
      expect(item).toBe('one');
      break;
    }

    expect(cleaned).toBe(true);
    const written = await records(dir);
    expect(written.some((record) => record.name === 'POST /stream')).toBe(true);
  });

  it('records a stream failure once on the server span and ends it', async () => {
    const dir = traceDir();
    const parent = serverSpan('POST', '/stream');
    const source = (async function* () {
      yield 'one';
      throw new Error('upstream died');
    })();
    await expect(async () => {
      for await (const _item of withSpanAsyncIterable(parent, source)) {
        // consume until the provider error
      }
    }).rejects.toThrow('upstream died');

    const written = await records(dir);
    const server = written.find((record) => record.name === 'POST /stream');
    expect(server).toBeDefined();
    if (server === undefined) throw new Error('expected a server span');
    expect((server.status as { code: string }).code).toBe('ERROR');
    expect(eventsOf(server)[0]?.attributes['exception.message']).toBe('upstream died');
  });
});

describe('pipeline spans', () => {
  it('opens one root invoke_pipeline span with step children and a completed status', async () => {
    const dir = traceDir();
    const pipeline = new Pipeline(
      [
        ['first', () => ({ value: 1 })],
        ['second', (context) => context],
      ],
      { name: 'answer_ticket' },
    );

    await pipeline.run();

    const written = await records(dir);
    const root = written.find((record) => record.name === 'invoke_pipeline answer_ticket');
    const first = written.find((record) => record.name === 'pipeline.first');
    const second = written.find((record) => record.name === 'pipeline.second');
    expect(root?.kind).toBe('INTERNAL');
    expect(attrs(root)[ATTRIBUTES.operation]).toBe('invoke_pipeline');
    expect(attrs(root)[ATTRIBUTES.pipelineStatus]).toBe('completed');
    expect(first?.parent_span_id).toBe(root?.span_id);
    expect(second?.parent_span_id).toBe(root?.span_id);
    expect(first?.kind).toBe('INTERNAL');
    expect(attrs(first)[ATTRIBUTES.pipelineStep]).toBe('first');
    expect(first?.trace_id).toBe(root?.trace_id);
    expect(second?.parent_span_id).toBe(root?.span_id);
  });

  it('marks early StopPipeline as stopped with its reason and drops unreached steps', async () => {
    const dir = traceDir();
    const pipeline = new Pipeline(
      [
        ['guard', () => Promise.reject(new StopPipeline('nothing left to do'))],
        ['never', () => ({ reached: true })],
      ],
      { name: 'answer_ticket' },
    );

    await pipeline.run();

    const written = await records(dir);
    const root = written.find((record) => record.name === 'invoke_pipeline answer_ticket');
    const guard = written.find((record) => record.name === 'pipeline.guard');
    expect(attrs(root)[ATTRIBUTES.pipelineStatus]).toBe('stopped');
    expect(attrs(guard)[ATTRIBUTES.pipelineStopReason]).toBe('nothing left to do');
    expect(written.some((record) => record.name === 'pipeline.never')).toBe(false);
  });

  it('records a failing step once as ERROR and wraps the failure', async () => {
    const dir = traceDir();
    const pipeline = new Pipeline(
      [
        [
          'boom',
          () => {
            throw new TypeError('bad step');
          },
        ],
      ],
      { name: 'failing' },
    );

    await expect(pipeline.run()).rejects.toThrow(/step 'boom' failed: bad step/);

    const written = await records(dir);
    const boom = written.find((record) => record.name === 'pipeline.boom');
    const status = boom?.status as { code: string; message: string };
    expect(status.code).toBe('ERROR');
    expect(eventsOf(boom)).toHaveLength(1);
    expect(eventsOf(boom)[0]?.attributes['exception.type']).toBe('TypeError');
  });
});

describe('tool and retrieval spans', () => {
  it('records tool spans as CLIENT children with ok and error statuses', async () => {
    const dir = traceDir();
    const executor = new ToolExecutor([
      new Tool({
        name: 'lookup',
        description: 'lookup',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
        handler: (args) => ({ city: args.city }),
      }),
      new Tool({
        name: 'boom',
        description: 'boom',
        parameters: { type: 'object', properties: {} },
        handler: () => {
          throw new Error('handler failed');
        },
      }),
    ]);

    await withRuntimeSpan(startRuntimeSpan('agent-root'), async () => {
      await executor.execute(
        new ToolCall({ id: 'call-1', name: 'lookup', arguments: { city: 'Paris' } }),
      );
      await executor.execute(new ToolCall({ id: 'call-2', name: 'boom', arguments: {} }));
    });

    const written = await records(dir);
    const root = written.find((record) => record.name === 'agent-root');
    const ok = written.find((record) => record.name === 'execute_tool lookup');
    const failed = written.find((record) => record.name === 'execute_tool boom');
    expect(ok?.kind).toBe('CLIENT');
    expect(ok?.parent_span_id).toBe(root?.span_id);
    expect(attrs(ok)[ATTRIBUTES.operation]).toBe('execute_tool');
    expect(attrs(ok)[ATTRIBUTES.toolName]).toBe('lookup');
    expect(attrs(ok)[ATTRIBUTES.toolCallId]).toBe('call-1');
    expect(attrs(ok)[ATTRIBUTES.toolStatus]).toBe('ok');
    expect(ok?.status).toBeNull();
    expect(attrs(failed)[ATTRIBUTES.toolStatus]).toBe('error');
    expect(failed).toBeDefined();
    if (failed === undefined) throw new Error('expected a failed tool span');
    expect((failed.status as { code: string }).code).toBe('ERROR');
    expect(eventsOf(failed)[0]?.name).toBe('exception');
  });

  it('records retrieval spans with item counts and document ids', async () => {
    const dir = traceDir();
    const retriever = new Retriever(binding(), {
      embedder: new FakeDeterministicEmbedder(),
      store: new InMemoryVectorStore(),
    });
    await retriever.ingest([
      document('alpha.md', 'the quick brown fox jumps over the lazy dog'),
      document('bravo.md', 'a lazy afternoon with a good book'),
    ]);

    const result = await retriever.retrieve('lazy fox', { topK: 1 });

    const [span] = await records(dir);
    expect(span?.name).toBe('retrieve docs');
    expect(span?.kind).toBe('CLIENT');
    expect(attrs(span)[ATTRIBUTES.operation]).toBe('retrieve');
    expect(attrs(span)[ATTRIBUTES.retrieverId]).toBe('docs');
    expect(attrs(span)[ATTRIBUTES.retrievalTopK]).toBe(1);
    expect(attrs(span)[ATTRIBUTES.retrievalItems]).toBe(result.length);
    expect(attrs(span)[ATTRIBUTES.retrievalDocIds]).toEqual([...result.docIds]);
  });
});

describe('gateway prompt redaction', () => {
  it('redacts rendered and returned content while sending the raw prompt to the provider', async () => {
    const dir = traceDir();
    process.env.AID_TRACE_CONTENT = '1';
    const provider = new FakeProvider({
      responder: () => 'Contact ada@example.com for help.',
    });
    const gateway = new ModelGateway({
      providers: { fake: provider },
      aliases: {
        [SMALL_ALIAS]: new ModelSpec({
          name: 'fake-small-1',
          provider: 'fake',
          cost: new CostProfile({ inputPer1kUsd: 0.15, outputPer1kUsd: 0.6 }),
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          capabilities: ['tool-calling', 'structured-output'],
        }),
      },
    });
    const prompts = new PromptRegistry();
    prompts.register(
      new PromptTemplate({ name: 'greet', version: '1', template: 'Email {email}' }),
    );
    const step = generateStep(gateway, prompts, {
      binding: 'answer',
      prompt: 'greet',
      model: SMALL_ALIAS,
      values: { email: 'ada@example.com' },
      redact: ['email'],
    });

    await new Pipeline([['generate', step]], { name: 'greet' }).run({});

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.messages[0]?.content).toBe('Email ada@example.com');
    expect(provider.calls[0]?.redactions).toEqual([['email', 'ada@example.com']]);
    const written = await records(dir);
    const chat = written.find(
      (record) => record.name === `chat ${gateway.resolve(SMALL_ALIAS).model.name}`,
    );
    expect(attrs(chat)[ATTRIBUTES.inputText]).toBe('user: Email [redacted:email]');
    expect(attrs(chat)[ATTRIBUTES.outputText]).toBe('Contact [redacted:email] for help.');
    expect(attrs(chat)[ATTRIBUTES.inputText]).not.toContain('ada@example.com');
    expect(attrs(chat)[ATTRIBUTES.outputText]).not.toContain('ada@example.com');
  });

  it('redacts streamed content the same way and leaves the real request intact', async () => {
    const dir = traceDir();
    process.env.AID_TRACE_CONTENT = '1';
    const provider = new FakeProvider({ responder: () => 'Contact ada@example.com for help.' });
    const gateway = new ModelGateway({
      providers: { fake: provider },
      aliases: {
        [SMALL_ALIAS]: new ModelSpec({
          name: 'fake-small-1',
          provider: 'fake',
          cost: new CostProfile({ inputPer1kUsd: 0.15, outputPer1kUsd: 0.6 }),
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          capabilities: ['streaming', 'tool-calling', 'structured-output'],
        }),
      },
    });
    const request = new CompletionRequest({
      messages: [Message.user('Email ada@example.com')],
      redactions: [['email', 'ada@example.com']],
    });

    const frames: string[] = [];
    for await (const frame of gateway.stream(SMALL_ALIAS, request)) frames.push(frame);

    expect(frames.length).toBeGreaterThan(0);
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.messages[0]?.content).toBe('Email ada@example.com');
    const [chat] = await records(dir);
    expect(chat?.kind).toBe('CLIENT');
    expect(attrs(chat)[ATTRIBUTES.inputText]).toBe('user: Email [redacted:email]');
    expect(attrs(chat)[ATTRIBUTES.outputText]).toBe('Contact [redacted:email] for help.');
  });
});
