/**
 * RFC 0014 Phase 2: archive and content-policy wiring in `app/generated/observability.py`.
 */

import type { IR } from '@aid-framework/ir';
import { describe, expect, it } from 'vitest';

import { OBSERVABILITY_PATH } from '../src/emit/observability.js';
import { checkPlan } from '../src/validate.js';
import { buildForSpecText, exampleSpecText, lowerForSpecText } from './helpers.js';

function withoutObservability(text: string): string {
  return text.replace(/^observability:\n(?:(?: {2}| {4}).*\n)*\n?/m, '');
}

function archiveSpec(block: string): string {
  return `${withoutObservability(exampleSpecText())}\nobservability:\n${block}`;
}

function observabilityFor(text: string): string {
  const { plan } = buildForSpecText(text);
  return plan.files.find((file) => file.path === OBSERVABILITY_PATH)?.content ?? '';
}

describe('the generated archive wiring', () => {
  it('resolves the example archive, content policy and helpers', () => {
    const source = observabilityFor(exampleSpecText());
    expect(source).toContain(
      '"archive": {"kind": "filesystem", "sampleRate": 1, "uriEnv": "AID_TRACE_ARCHIVE_URI"},',
    );
    expect(source).toContain('"content": "redacted",');
    expect(source).toContain('def start_archive(service_name: str, deployment: str = "api")');
    expect(source).toContain('configure_content_policy(content="redacted", max_chars=4000)');
    expect(source).toContain('declared="filesystem",');
    expect(source).toContain('uri_env="AID_TRACE_ARCHIVE_URI",');
    expect(source).toContain('content="redacted",');
    expect(source).toContain('managed=False,');
    expect(source).toContain('def archive_export_status() -> archive.ArchiveStatus:');
    expect(source).toContain('return archive.archive_export_status()');
    expect(source).toContain('    start_archive(service_name)');
  });

  it('passes contentMaxChars and redaction through', () => {
    const source = observabilityFor(
      archiveSpec(
        [
          '  trace: true',
          '  redact: [email, authorization]',
          '  content: redacted',
          '  contentMaxChars: 16000',
          '  archive:',
          '    kind: filesystem',
          '    uriEnv: TRACE_ARCHIVE_ROOT',
          '    sampleRate: 0.25',
        ].join('\n'),
      ),
    );
    expect(source).toContain('configure_content_policy(content="redacted", max_chars=16000)');
    expect(source).toContain('uri_env="TRACE_ARCHIVE_ROOT",');
    expect(source).toContain('sample_rate=0.25,');
    expect(source).toContain('redaction=("authorization", "email"),');
    expect(source).toContain('"sampleRate": 0.25,');
  });

  it('records metadata only when an archive omits content, so the environment cannot widen it', () => {
    const source = observabilityFor(
      archiveSpec(
        [
          '  trace: true',
          '  archive:',
          '    kind: filesystem',
          '    uriEnv: AID_TRACE_ARCHIVE_URI',
        ].join('\n'),
      ),
    );
    expect(source).toContain('"content": "none",');
    expect(source).toContain('configure_content_policy(content="none", max_chars=None)');
    expect(source).toContain('content="none",');
  });

  it('keeps pre-0.41 environment behavior when neither content nor archive is declared', () => {
    const source = observabilityFor(withoutObservability(exampleSpecText()));
    expect(source).toContain('"content": None,');
    expect(source).toContain('configure_content_policy(content=None, max_chars=None)');
    expect(source).toContain('declared=None,');
    expect(source).not.toContain('"archive": {');
  });

  it('emits lines a formatter would leave alone', () => {
    const source = observabilityFor(exampleSpecText());
    const overlong = source
      .split('\n')
      .map((line, index) => [index + 1, line] as const)
      .filter(([, line]) => line.length > 100);
    expect(overlong).toEqual([]);
  });
});

describe('archive refusals that belong to the target', () => {
  it('refuses an object-storage archive kind', () => {
    const ir = lowerForSpecText(
      archiveSpec(
        ['  trace: true', '  archive:', '    kind: s3', '    uriEnv: AID_TRACE_ARCHIVE_URI'].join(
          '\n',
        ),
      ),
    );
    const problems = checkPlan(ir);
    expect(problems.map((entry) => entry.code)).toContain('observability-archive-unsupported');
    expect(
      problems.find((entry) => entry.code === 'observability-archive-unsupported')?.message,
    ).toContain('filesystem destination only');
  });

  it('refuses a managed archive with both target problems when the kind is also unsupported', () => {
    const ir = lowerForSpecText(
      archiveSpec(
        [
          '  trace: true',
          '  archive:',
          '    kind: s3',
          '    uriEnv: AID_TRACE_ARCHIVE_URI',
          '    managed: true',
          '    retentionDays: 30',
        ].join('\n'),
      ),
    );
    const problems = checkPlan(ir);
    const codes = problems.map((entry) => entry.code);
    expect(codes).toContain('observability-archive-managed-unsupported');
    expect(codes).toContain('observability-archive-unsupported');
  });

  it('refuses a managed filesystem archive even when built directly', () => {
    const ir: IR = lowerForSpecText(exampleSpecText());
    ir.observability.archive = {
      kind: 'filesystem',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      sampleRate: 1,
      managed: true,
    };
    const problems = checkPlan(ir);
    expect(problems.map((entry) => entry.code)).toContain(
      'observability-archive-managed-unsupported',
    );
    expect(problems.map((entry) => entry.code)).not.toContain('observability-archive-unsupported');
  });
});
