/**
 * RFC 0014 Phase 2: compressed trace archives, `aid trace pull`, `aid trace export`
 * window/sample/limit/truncation flags, and the archive checks in `aid doctor`.
 *
 * The fixtures write the same on-disk shape the Python archive writer commits: a
 * `<segment>.jsonl.gz` plus a `<segment>.manifest.json` whose SHA-256 covers the
 * compressed bytes. The tests run the real CLI over those files.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

import { afterAll, describe, expect, it } from 'vitest';
import {
  aid,
  diagnosticsOf,
  EXAMPLE_SPEC,
  emptyProject,
  type Project,
  type Run,
} from './helpers.js';

const created: Project[] = [];

function scratch(): Project {
  const made = emptyProject();
  created.push(made);
  return made;
}

afterAll(() => {
  for (const made of created) made.close();
});

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeBytes(made: Project, relPath: string, bytes: Uint8Array): void {
  const absolute = join(made.root, ...relPath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
}

interface SpanOverrides {
  readonly trace_id?: string;
  readonly span_id?: string;
  readonly started_at?: string;
  readonly duration_ms?: number;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

const PAYLOAD: Readonly<Record<string, unknown>> = {
  'gen_ai.request.model': 'gpt-x',
  'gen_ai.usage.input_tokens': 10,
  'gen_ai.usage.output_tokens': 5,
  'aid.cost.usd': 0.25,
  'aid.input.text': 'hello',
  'aid.output.text': 'world',
};

function span(overrides: SpanOverrides = {}): Record<string, unknown> {
  const started = overrides.started_at ?? '2026-10-01T10:00:00.000Z';
  return {
    trace_id: overrides.trace_id ?? 'trace-1',
    span_id: overrides.span_id ?? 'span-1',
    parent_span_id: null,
    name: 'chat',
    kind: 'CLIENT',
    started_at: started,
    ended_at: started,
    duration_ms: overrides.duration_ms ?? 100,
    attributes: overrides.attributes ?? PAYLOAD,
    events: [],
    status: { code: 'OK' },
  };
}

function jsonl(spans: readonly Record<string, unknown>[]): string {
  return `${spans.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

interface ArchiveFixture {
  readonly dataRel: string;
  readonly manifestRel: string;
  readonly gz: Buffer;
  readonly manifest: Record<string, unknown>;
}

function archiveSegment(
  made: Project,
  options: {
    readonly name: string;
    readonly spans: readonly Record<string, unknown>[];
    readonly day?: string;
    readonly startedAt?: string;
    readonly endedAt?: string;
    readonly manifestOverrides?: Record<string, unknown>;
  },
): ArchiveFixture {
  const day = options.day ?? '01';
  const gz = gzipSync(Buffer.from(jsonl(options.spans), 'utf8'));
  const segment = `${options.name}.jsonl.gz`;
  const manifest = {
    schema: 'aid.trace-archive.v1',
    segment,
    sha256: sha256(gz),
    span_count: options.spans.length,
    trace_count: new Set(options.spans.map((entry) => entry.trace_id)).size,
    started_at: options.startedAt ?? '2026-10-01T10:00:00.000Z',
    ended_at: options.endedAt ?? '2026-10-01T10:00:01.000Z',
    service: 'support-copilot',
    project: 'support-copilot',
    deployment: 'api',
    content: 'redacted',
    redaction: ['email'],
    truncated: false,
    sample_rate: 1,
    aid_version: '0.1.222',
    ...options.manifestOverrides,
  };
  const prefix = `archive/support-copilot/2026/10/${day}`;
  const dataRel = `${prefix}/${segment}`;
  const manifestRel = `${prefix}/${options.name}.manifest.json`;
  writeBytes(made, dataRel, gz);
  made.write(manifestRel, `${JSON.stringify(manifest)}\n`);
  return { dataRel, manifestRel, gz, manifest };
}

function jsonRun(made: Project, argv: readonly string[]): Run {
  return aid(made, [...argv, '--json']);
}

function codesOf(run: Run): readonly string[] {
  return diagnosticsOf(run).map((diagnostic) => diagnostic.code);
}

function pullOf(
  source: string,
  destination: string,
  extra: readonly string[] = [],
): readonly string[] {
  return ['trace', 'pull', '--from', source, '--to', destination, ...extra];
}

function exportOf(made: Project, extra: readonly string[] = []): readonly string[] {
  return ['trace', 'export', '--dataset', 'demo', '--from', join(made.root, 'traces'), ...extra];
}

function withMinimalSpec(made: Project): void {
  made.setSpec('specVersion: "0.41"\nproject:\n  name: minimal\n');
}

function withTraces(spans: readonly Record<string, unknown>[]): Project {
  const made = scratch();
  made.write('traces/trace-1.jsonl', jsonl(spans));
  withMinimalSpec(made);
  return made;
}

describe('aid trace pull: local archive segments', () => {
  it('pulls verified flat segments, is resumable, and readers consume them unchanged', () => {
    const made = scratch();
    archiveSegment(made, {
      name: 'seg-a',
      spans: [span({ trace_id: 'trace-1', started_at: '2026-10-01T10:00:00.000Z' })],
    });
    const source = join(made.root, 'archive');
    const destination = join(made.root, 'pulled');

    const first = jsonRun(made, pullOf(source, destination));
    expect(first.code).toBe(0);
    expect(
      first.json<{ pulled: number; skipped: number; failed: number; listed: number }>(),
    ).toMatchObject({
      listed: 1,
      pulled: 1,
      skipped: 0,
      failed: 0,
    });
    expect(made.exists('pulled/seg-a.jsonl.gz')).toBe(true);
    expect(made.exists('pulled/seg-a.manifest.json')).toBe(true);

    const resume = jsonRun(made, pullOf(source, destination));
    expect(resume.code).toBe(0);
    expect(resume.json<{ pulled: number; skipped: number; failed: number }>()).toMatchObject({
      pulled: 0,
      skipped: 1,
      failed: 0,
    });

    // The same reader path now works on compressed archive files.
    const trace = jsonRun(made, ['trace', '--dir', destination]);
    expect(trace.code).toBe(0);
    expect(trace.json<{ spans: number; files: number; runs: unknown[] }>()).toMatchObject({
      spans: 1,
      files: 1,
      runs: [{ traceId: 'trace-1' }],
    });
    expect(codesOf(trace)).not.toContain('cli/trace-archive-unverified');

    const cost = jsonRun(made, ['cost', destination]);
    expect(cost.code).toBe(0);
    expect(cost.json<{ traces: number; spans: number }>()).toMatchObject({ traces: 1, spans: 1 });
  });

  it('accepts a file:// URI source', () => {
    const made = scratch();
    archiveSegment(made, { name: 'seg-uri', spans: [span()] });
    const source = join(made.root, 'archive');
    const destination = join(made.root, 'pulled');

    const run = jsonRun(made, pullOf(pathToFileURL(source).href, destination));
    expect(run.code).toBe(0);
    expect(run.json<{ pulled: number }>().pulled).toBe(1);
    expect(made.exists('pulled/seg-uri.jsonl.gz')).toBe(true);
  });

  it('refuses a corrupt checksum without writing the segment', () => {
    const made = scratch();
    const fixture = archiveSegment(made, { name: 'seg-bad', spans: [span()] });
    const bytes = Buffer.from(fixture.gz);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeBytes(made, fixture.dataRel, bytes);
    const source = join(made.root, 'archive');
    const destination = join(made.root, 'pulled');

    const run = jsonRun(made, pullOf(source, destination));
    expect(run.code).toBe(1);
    expect(codesOf(run)).toContain('cli/trace-pull-checksum');
    expect(made.exists('pulled/seg-bad.jsonl.gz')).toBe(false);
    expect(made.exists('pulled/seg-bad.manifest.json')).toBe(false);
  });

  it('ignores an orphan data object with no manifest, as a crash before commit leaves', () => {
    const made = scratch();
    archiveSegment(made, { name: 'seg-good', spans: [span()] });
    writeBytes(
      made,
      'archive/support-copilot/2026/10/01/seg-orphan.jsonl.gz',
      gzipSync(Buffer.from(jsonl([span({ trace_id: 'orphan' })]))),
    );
    const source = join(made.root, 'archive');
    const destination = join(made.root, 'pulled');

    const run = jsonRun(made, pullOf(source, destination));
    expect(run.code).toBe(0);
    expect(run.json<{ listed: number; pulled: number }>()).toMatchObject({
      listed: 1,
      pulled: 1,
    });
    expect(made.exists('pulled/seg-good.jsonl.gz')).toBe(true);
    expect(made.exists('pulled/seg-orphan.jsonl.gz')).toBe(false);

    const org = jsonRun(made, ['trace', '--dir', destination]);
    expect(org.json<{ spans: number }>().spans).toBe(1);
  });

  it('reports an invalid manifest and exits non-zero', () => {
    const made = scratch();
    made.write(
      'archive/support-copilot/2026/10/01/seg-bad.manifest.json',
      JSON.stringify({ schema: 'wrong', segment: '../escape.jsonl.gz' }),
    );
    const run = jsonRun(made, pullOf(join(made.root, 'archive'), join(made.root, 'pulled')));
    expect(run.code).toBe(1);
    expect(codesOf(run)).toContain('cli/trace-pull-manifest-invalid');
    expect(codesOf(run)).toContain('cli/trace-pull-empty');
  });

  it('requires --force to replace a mismatching destination file', () => {
    const made = scratch();
    archiveSegment(made, { name: 'seg-force', spans: [span()] });
    const source = join(made.root, 'archive');
    const destination = join(made.root, 'pulled');
    made.write('pulled/seg-force.jsonl.gz', 'different bytes\n');

    const refused = jsonRun(made, pullOf(source, destination));
    expect(refused.code).toBe(1);
    expect(codesOf(refused)).toContain('cli/trace-pull-would-overwrite');
    expect(made.read('pulled/seg-force.jsonl.gz')).toBe('different bytes\n');

    const forced = jsonRun(made, pullOf(source, destination, ['--force']));
    expect(forced.code).toBe(0);
    expect(forced.json<{ pulled: number }>().pulled).toBe(1);
    expect(made.exists('pulled/seg-force.manifest.json')).toBe(true);
  });

  it('selects segments by inclusive window and keeps the newest --limit', () => {
    const made = scratch();
    archiveSegment(made, {
      name: 'seg-old',
      spans: [span({ trace_id: 'old', started_at: '2026-10-01T10:00:00.000Z' })],
      startedAt: '2026-10-01T10:00:00.000Z',
      endedAt: '2026-10-01T10:00:01.000Z',
    });
    archiveSegment(made, {
      name: 'seg-mid',
      day: '02',
      spans: [span({ trace_id: 'mid', started_at: '2026-10-02T10:00:00.000Z' })],
      startedAt: '2026-10-02T10:00:00.000Z',
      endedAt: '2026-10-02T10:00:01.000Z',
    });
    archiveSegment(made, {
      name: 'seg-new',
      day: '03',
      spans: [span({ trace_id: 'new', started_at: '2026-10-03T10:00:00.000Z' })],
      startedAt: '2026-10-03T10:00:00.000Z',
      endedAt: '2026-10-03T10:00:01.000Z',
    });
    const source = join(made.root, 'archive');

    const windowed = jsonRun(
      made,
      pullOf(source, join(made.root, 'window'), [
        '--since',
        '2026-10-02T00:00:00Z',
        '--until',
        '2026-10-02T23:59:59Z',
      ]),
    );
    expect(windowed.code).toBe(0);
    expect(windowed.json<{ matched: number; pulled: number }>()).toMatchObject({
      matched: 1,
      pulled: 1,
    });
    expect(made.exists('window/seg-mid.jsonl.gz')).toBe(true);
    expect(made.exists('window/seg-old.jsonl.gz')).toBe(false);

    const limited = jsonRun(made, pullOf(source, join(made.root, 'limited'), ['--limit', '2']));
    expect(limited.code).toBe(0);
    expect(limited.json<{ matched: number; selected: number; pulled: number }>()).toMatchObject({
      matched: 3,
      selected: 2,
      pulled: 2,
    });
    expect(made.exists('limited/seg-new.jsonl.gz')).toBe(true);
    expect(made.exists('limited/seg-mid.jsonl.gz')).toBe(true);
    expect(made.exists('limited/seg-old.jsonl.gz')).toBe(false);

    const empty = jsonRun(
      made,
      pullOf(source, join(made.root, 'empty'), [
        '--since',
        '2026-01-01T00:00:00Z',
        '--until',
        '2026-01-02T00:00:00Z',
      ]),
    );
    expect(empty.code).toBe(0);
    expect(codesOf(empty)).toContain('cli/trace-pull-empty');
    expect(empty.json<{ pulled: number }>().pulled).toBe(0);
  });

  it('refuses a missing manifest set, remote provider URIs, and a missing destination', () => {
    const made = scratch();
    mkdirSync(join(made.root, 'empty-source'), { recursive: true });

    const noManifests = jsonRun(
      made,
      pullOf(join(made.root, 'empty-source'), join(made.root, 'to')),
    );
    expect(noManifests.code).toBe(2);
    expect(codesOf(noManifests)).toEqual(['cli/trace-pull-empty']);

    const remote = jsonRun(made, pullOf('s3://bucket/prefix', join(made.root, 'to')));
    expect(remote.code).toBe(2);
    expect(codesOf(remote)).toEqual(['cli/trace-pull-adapter-missing']);

    const gs = jsonRun(made, pullOf('gs://bucket/prefix', join(made.root, 'to')));
    expect(gs.code).toBe(2);
    expect(codesOf(gs)).toEqual(['cli/trace-pull-adapter-missing']);

    const noDestination = jsonRun(made, [
      'trace',
      'pull',
      '--from',
      join(made.root, 'empty-source'),
    ]);
    expect(noDestination.code).toBe(2);
    expect(codesOf(noDestination)).toEqual(['cli/trace-pull-destination-required']);

    const badLimit = jsonRun(
      made,
      pullOf(join(made.root, 'empty-source'), join(made.root, 'to'), ['--limit', '0']),
    );
    expect(badLimit.code).toBe(2);
    expect(codesOf(badLimit)).toEqual(['cli/trace-pull-limit-invalid']);
  });

  it('writes an optional plain JSONL companion without double-reading it', () => {
    const made = scratch();
    archiveSegment(made, { name: 'seg-plain', spans: [span()] });

    const pulled = jsonRun(
      made,
      pullOf(join(made.root, 'archive'), join(made.root, 'plain'), ['--decompress']),
    );
    expect(pulled.code).toBe(0);
    expect(made.exists('plain/seg-plain.jsonl.gz')).toBe(true);
    expect(made.exists('plain/seg-plain.jsonl')).toBe(true);
    expect(made.exists('plain/seg-plain.manifest.json')).toBe(true);
    expect(made.read('plain/seg-plain.jsonl')).toContain('"trace_id":"trace-1"');

    const trace = jsonRun(made, ['trace', '--dir', join(made.root, 'plain')]);
    expect(trace.json<{ spans: number; files: number }>()).toMatchObject({ spans: 1, files: 1 });
    expect(codesOf(trace)).not.toContain('cli/trace-archive-unverified');
  });
});

describe('archive readers verify compressed segments', () => {
  it('fails unreadable on a corrupt compressed checksum and never parses its contents', () => {
    const made = scratch();
    const fixture = archiveSegment(made, { name: 'seg-corrupt', spans: [span()] });
    const bytes = Buffer.from(fixture.gz);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeBytes(made, fixture.dataRel, bytes);

    const run = jsonRun(made, [
      'trace',
      '--dir',
      join(made.root, 'archive/support-copilot/2026/10/01'),
    ]);
    expect(run.code).toBe(1);
    expect(codesOf(run)).toContain('cli/trace-unreadable');
    expect(run.json<{ spans: number }>().spans).toBe(0);
  });

  it('reads legacy flat JSONL files as before, warning when an archive is also present', () => {
    const made = scratch();
    made.write('mixed/legacy.jsonl', jsonl([span({ trace_id: 'legacy' })]));
    const runLegacy = jsonRun(made, ['trace', '--dir', join(made.root, 'mixed')]);
    expect(runLegacy.code).toBe(0);
    expect(runLegacy.json<{ spans: number; files: number }>()).toMatchObject({
      spans: 1,
      files: 1,
    });
    expect(codesOf(runLegacy)).not.toContain('cli/trace-archive-unverified');

    const fixture = archiveSegment(made, {
      name: 'seg-mixed',
      spans: [span({ trace_id: 'archived' })],
    });
    made.write('mixed/seg-mixed.manifest.json', made.read(fixture.manifestRel));
    writeBytes(made, 'mixed/seg-mixed.jsonl.gz', fixture.gz);

    const mixed = jsonRun(made, ['trace', '--dir', join(made.root, 'mixed')]);
    expect(mixed.code).toBe(0);
    expect(mixed.json<{ spans: number }>().spans).toBe(2);
    expect(codesOf(mixed)).toContain('cli/trace-archive-unverified');
  });
});

describe('aid trace export: window, sample, limit and truncation', () => {
  function withThreeRuns(): Project {
    const made = scratch();
    made.write(
      'traces/runs.jsonl',
      jsonl([
        span({ trace_id: 't-old', span_id: 's1', started_at: '2026-10-01T10:00:00.000Z' }),
        span({ trace_id: 't-mid', span_id: 's2', started_at: '2026-10-02T10:00:00.000Z' }),
        span({ trace_id: 't-new', span_id: 's3', started_at: '2026-10-03T10:00:00.000Z' }),
      ]),
    );
    withMinimalSpec(made);
    return made;
  }

  it('filters by an inclusive overlap window and reports it in JSON', () => {
    const made = withThreeRuns();
    const run = jsonRun(
      made,
      exportOf(made, ['--since', '2026-10-02T00:00:00Z', '--until', '2026-10-02T23:59:59Z']),
    );
    expect(run.code).toBe(0);
    const dataset = JSON.parse(made.read('datasets/demo.json')) as {
      cases: { id: string; tags: string[] }[];
    };
    expect(dataset.cases.map((item) => item.id)).toEqual(['t-mid']);
    expect(dataset.cases[0]?.tags).toEqual(['trace-export', 'unreviewed']);
    const report = run.json<{
      window: { since: string | null; until: string | null };
      selected: number;
      skipped: number;
      truncated: number;
    }>();
    expect(report.window).toEqual({
      since: '2026-10-02T00:00:00.000Z',
      until: '2026-10-02T23:59:59.000Z',
    });
    expect(report.selected).toBe(1);
    expect(report.skipped).toBe(2);
    expect(report.truncated).toBe(0);
  });

  it('applies --limit to the newest matching cases and still writes chronological order', () => {
    const made = withThreeRuns();
    const run = jsonRun(made, exportOf(made, ['--limit', '2']));
    expect(run.code).toBe(0);
    const dataset = JSON.parse(made.read('datasets/demo.json')) as { cases: { id: string }[] };
    expect(dataset.cases.map((item) => item.id)).toEqual(['t-mid', 't-new']);
    expect(run.json<{ limitedOut: number }>().limitedOut).toBe(1);
  });

  it('samples deterministically with a seed and never splits a run', () => {
    const made = withThreeRuns();
    const first = jsonRun(made, exportOf(made, ['--sample', '0.65', '--seed', 'stable']));
    expect(first.code).toBe(0);
    const firstIds = (
      JSON.parse(made.read('datasets/demo.json')) as { cases: { id: string }[] }
    ).cases.map((item) => item.id);
    // SHA-256(t-'stable:t-old') and ('stable:t-new') fall under 0.65; t-mid does not.
    expect(firstIds).toEqual(['t-old', 't-new']);

    const second = jsonRun(
      made,
      exportOf(made, ['--sample', '0.65', '--seed', 'stable', '--force']),
    );
    expect(second.code).toBe(0);
    const secondIds = (
      JSON.parse(made.read('datasets/demo.json')) as { cases: { id: string }[] }
    ).cases.map((item) => item.id);
    expect(secondIds).toEqual(firstIds);
    expect(first.json<{ sampleRate: number; seed: string; skipped: number }>()).toMatchObject({
      sampleRate: 0.65,
      seed: 'stable',
      skipped: 1,
    });
  });

  it('refuses truncated cases unless --allow-truncated, then tags and warns', () => {
    const made = withTraces([
      span({
        attributes: { ...PAYLOAD, 'aid.content.truncated': true },
      }),
    ]);

    const refused = jsonRun(made, exportOf(made));
    expect(refused.code).toBe(2);
    expect(codesOf(refused)).toEqual(['cli/trace-export-truncated']);
    expect(made.exists('datasets/demo.json')).toBe(false);

    const allowed = jsonRun(made, exportOf(made, ['--allow-truncated']));
    expect(allowed.code).toBe(0);
    const dataset = JSON.parse(made.read('datasets/demo.json')) as {
      cases: { tags: string[] }[];
    };
    expect(dataset.cases[0]?.tags).toEqual(['trace-export', 'unreviewed', 'truncated']);
    const diagnostics = diagnosticsOf(allowed);
    expect(diagnostics.map((entry) => entry.code)).toContain('cli/trace-export-truncated');
    expect(diagnostics.find((entry) => entry.code === 'cli/trace-export-truncated')?.severity).toBe(
      'warning',
    );
    expect(allowed.json<{ truncated: number }>().truncated).toBe(1);
  });

  it('refuses invalid window, sample and limit flags with usage errors', () => {
    const made = withThreeRuns();
    for (const [flag, value, code] of [
      ['--since', 'not-a-date', 'cli/trace-since-invalid'],
      ['--until', 'not-a-date', 'cli/trace-since-invalid'],
      ['--sample', '0', 'cli/trace-export-sample-invalid'],
      ['--sample', '1.5', 'cli/trace-export-sample-invalid'],
      ['--sample', 'abc', 'cli/trace-export-sample-invalid'],
      ['--limit', '0', 'cli/trace-export-limit-invalid'],
      ['--limit', '1.5', 'cli/trace-export-limit-invalid'],
    ] as const) {
      const run = jsonRun(made, exportOf(made, [flag, value]));
      expect(run.code, `${flag} ${value}`).toBe(2);
      expect(codesOf(run), `${flag} ${value}`).toEqual([code]);
    }
  });

  it('exports compressed archive segments pulled from an archive', () => {
    const made = scratch();
    archiveSegment(made, { name: 'seg-export', spans: [span()] });
    const pulled = join(made.root, 'pulled');
    expect(jsonRun(made, pullOf(join(made.root, 'archive'), pulled)).code).toBe(0);
    withMinimalSpec(made);

    const run = jsonRun(made, ['trace', 'export', '--dataset', 'demo', '--from', pulled]);
    expect(run.code).toBe(0);
    expect(
      (JSON.parse(made.read('datasets/demo.json')) as { cases: { id: string }[] }).cases[0]?.id,
    ).toBe('trace-1');
  });
});

describe('aid trace export: policy proof uses the applied redaction set', () => {
  it('refuses an enterprise document whose only redaction is feedback PII', () => {
    const made = scratch();
    made.write('traces/trace-1.jsonl', jsonl([span()]));
    made.setSpec(
      `specVersion: "0.31"
project:
  name: ledger
  namespace: aid.test
  targets: [py-fastapi]
profile: enterprise
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
observability:
  trace: true
  export: otlp
  endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT
  feedback:
    signals:
      rating:
        kind: thumbs
        description: Was the answer useful
    pii:
      redact: [email]
    retentionDays: 30
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  both:
    engine: bedrock
    stages: [input, output]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: container
    cloud: aws
    region: eu-central-1
    secrets: [OPENAI_API_KEY]
    audit:
      sink: cloudwatch
      retentionDays: 400
    approvals:
      require: [platform]
      minApprovers: 1
    identity:
      kind: oidc
      issuer: https://idp.example.com
    network:
      private: true
evals:
  answers:
    target: pipeline:ledger
    dataset:
      source: file
      uri: datasets/ledger.jsonl
    metrics:
      - kind: contains
        field: reply
        value: ok
    gate:
      ci: true
pipelines:
  ledger:
    trigger:
      http:
        method: get
        path: /ledger
    steps:
      - generate:
          prompt: answer
          as: reply
`,
    );

    const refused = jsonRun(made, exportOf(made, ['--spec', 'app/app.spec.yaml']));
    expect(refused.code).toBe(2);
    expect(codesOf(refused)).toEqual(['cli/trace-export-enterprise-capture']);
    expect(made.exists('datasets/demo.json')).toBe(false);

    // Adding the trace redaction set reports only that applied set, not feedback PII.
    made.setSpec(
      made
        .read('app/app.spec.yaml')
        .replace('observability:\n', 'observability:\n  redact: [email]\n'),
    );
    const allowed = jsonRun(made, exportOf(made, ['--spec', 'app/app.spec.yaml']));
    expect(allowed.code).toBe(0);
    expect(allowed.json<{ withheld: string[] }>().withheld).toEqual(['email']);
  });
});

describe('aid doctor: archive wiring and environment names', () => {
  it('warns when the entrypoint omits the archive starter and shutdown, and lists only names', () => {
    const made = scratch();
    made.setSpec(
      EXAMPLE_SPEC.replace(
        'content: redacted',
        'content: none\n  # A filesystem archive records metadata only without content capture.',
      ),
    );
    expect(aid(made, ['gen']).code).toBe(0);
    made.write('app/main.py', 'app = object()\n');

    const name = 'AID_TRACE_ARCHIVE_URI';
    const previous = process.env[name];
    const secret = 'archive-destination-secret-must-not-appear';
    try {
      delete process.env[name];
      const warned = jsonRun(made, ['doctor']);
      expect(codesOf(warned)).toContain('cli/archive-uninstalled');
      expect(codesOf(warned)).toContain('cli/observability-shutdown-missing');
      expect(codesOf(warned)).toContain('cli/observability-env-missing');
      expect(codesOf(warned)).not.toContain('cli/tracing-uninstalled');
      expect(codesOf(warned)).not.toContain('cli/metrics-uninstalled');
      expect(
        warned.json<{ observability?: { requiredEnv: string[] } }>().observability?.requiredEnv,
      ).toEqual([name]);

      process.env[name] = secret;
      const wired = jsonRun(made, ['doctor']);
      expect(codesOf(wired)).not.toContain('cli/observability-env-missing');
      expect(wired.stdout).not.toContain(secret);
      const textRun = aid(made, ['doctor']);
      expect(textRun.stdout).toContain(`observability: required environment variables: ${name}`);
      expect(textRun.stdout).not.toContain(secret);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  it('does not warn about archive wiring when the entrypoint calls the lifecycle helpers', () => {
    const made = scratch();
    made.setSpec(
      EXAMPLE_SPEC.replace(
        'content: redacted',
        'content: none\n  # A filesystem archive records metadata only without content capture.',
      ),
    );
    expect(aid(made, ['gen']).code).toBe(0);
    made.write(
      'app/main.py',
      [
        'from app.generated.observability import shutdown_observability, start_observability',
        '',
        'start_observability("support-copilot")',
        'shutdown_observability()',
        '',
      ].join('\n'),
    );
    const run = jsonRun(made, ['doctor']);
    expect(codesOf(run)).not.toContain('cli/archive-uninstalled');
    expect(codesOf(run)).not.toContain('cli/observability-shutdown-missing');
  });
});
