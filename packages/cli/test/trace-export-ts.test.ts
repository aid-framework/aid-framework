/**
 * A real TypeScript runtime trace becomes a curated-input dataset through `aid trace export`.
 *
 * The runtime is imported by relative path because the CLI package does not depend on it;
 * this is an integration pin between the two halves of the Phase 1 trace contract, mirroring
 * how the Python example's trace export is exercised. The test turns content capture on,
 * records one redacted model call under a server span with the runtime's local JSONL sink,
 * and checks that the exported dataset carries the marker -- never the raw value.
 */

import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CONTENT_ENV,
  CompletionRequest,
  CostProfile,
  FakeProvider,
  flushLocalTrace,
  Message,
  ModelGateway,
  ModelSpec,
  TRACE_DIR_ENV,
  withServerSpan,
} from '../../../runtimes/typescript/src/index.js';
import { aid, emptyProject, type Project } from './helpers.js';

const created: Project[] = [];
const originalTraceDir = process.env[TRACE_DIR_ENV];
const originalContent = process.env[CONTENT_ENV];

function scratch(): Project {
  const made = emptyProject();
  created.push(made);
  return made;
}

afterEach(() => {
  if (originalTraceDir === undefined) delete process.env[TRACE_DIR_ENV];
  else process.env[TRACE_DIR_ENV] = originalTraceDir;
  if (originalContent === undefined) delete process.env[CONTENT_ENV];
  else process.env[CONTENT_ENV] = originalContent;
  for (const made of created.splice(0)) made.close();
});

describe('a TypeScript runtime trace exports as a dataset', () => {
  it('writes the redacted prompt and completion, never the raw value', async () => {
    const made = scratch();
    made.setSpec(
      [
        'specVersion: "0.31"',
        'project:',
        '  name: parity',
        'observability:',
        '  redact: [email]',
        '',
      ].join('\n'),
    );
    const traceDir = join(made.root, 'traces');
    process.env[TRACE_DIR_ENV] = traceDir;
    process.env[CONTENT_ENV] = '1';

    const provider = new FakeProvider({
      answers: { 'ada@example.com': 'We can help with the duplicate charge.' },
    });
    const gateway = new ModelGateway({
      providers: { fake: provider },
      aliases: {
        fast: new ModelSpec({
          name: 'fake-small-1',
          provider: 'fake',
          cost: new CostProfile({ inputPer1kUsd: 0.15, outputPer1kUsd: 0.6 }),
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          capabilities: ['structured-output'],
        }),
      },
    });

    await withServerSpan('POST', '/tickets/answer', {}, async () => {
      await gateway.generate(
        'fast',
        new CompletionRequest({
          messages: [Message.user('Contact ada@example.com about the duplicate charge.')],
          redactions: [['email', 'ada@example.com']],
        }),
      );
    });
    await flushLocalTrace();

    const run = aid(made, [
      'trace',
      'export',
      '--dataset',
      'captured',
      '--from',
      traceDir,
      '--json',
    ]);

    expect(run.code).toBe(0);
    expect(run.json<{ withheld: string[] }>().withheld).toEqual(['email']);

    const dataset = JSON.parse(made.read('datasets/captured.json')) as {
      cases: {
        input: string;
        expected: string;
        tags: string[];
        metadata: { trace_id: string; duration_ms: string };
      }[];
    };
    expect(dataset.cases).toHaveLength(1);
    expect(dataset.cases[0]?.input).toBe(
      'user: Contact [redacted:email] about the duplicate charge.',
    );
    expect(dataset.cases[0]?.expected).toBe('We can help with the duplicate charge.');
    expect(dataset.cases[0]?.input).not.toContain('ada@example.com');
    expect(dataset.cases[0]?.tags).toEqual(['trace-export', 'unreviewed']);
    expect(dataset.cases[0]?.metadata.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });
});
