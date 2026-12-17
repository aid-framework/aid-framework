// biome-ignore-all lint/suspicious/noTemplateCurlyInString: assertions read emitted Actions expressions literally.
/**
 * RFC 0014 Phase 2: archive and content-policy wiring in `app/generated/observability.py`.
 */

import { TRACE_COLLECTION_WORKFLOW_PATH } from '@aid-framework/generator-sdk';
import type { IR } from '@aid-framework/ir';
import { describe, expect, it } from 'vitest';

import { BATCH_PATH } from '../src/emit/batch.js';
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

describe('archive destinations and runtime extras', () => {
  for (const [kind, extra] of [
    ['s3', 'archive-s3'],
    ['gcs', 'archive-gcs'],
    ['azure-blob', 'archive-azure'],
  ] as const) {
    it(`accepts a ${kind} archive and asks for its runtime extra`, () => {
      const { plan } = buildForSpecText(
        archiveSpec(
          [
            '  trace: true',
            '  archive:',
            `    kind: ${kind}`,
            '    uriEnv: AID_TRACE_ARCHIVE_URI',
          ].join('\n'),
        ),
      );
      const files = new Map(plan.files.map((file) => [file.path, file.content]));
      expect(files.get('pyproject.toml')).toContain(`"aid-runtime-python[${extra}]`);
      expect(files.get('requirements.txt')).toContain(`aid-runtime-python[${extra}]`);
      const source = files.get(OBSERVABILITY_PATH) ?? '';
      expect(source).toContain(`declared="${kind}",`);
      expect(source).toContain('managed=False,');
    });
  }

  it('accepts a managed archive with retention and keeps the declared settings', () => {
    const { plan } = buildForSpecText(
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
    const files = new Map(plan.files.map((file) => [file.path, file.content]));
    expect(files.get('pyproject.toml')).toContain('"aid-runtime-python[archive-s3]');
    const source = files.get(OBSERVABILITY_PATH) ?? '';
    expect(source).toContain('managed=True,');
    expect(source).toContain('retention_days=30,');
  });

  it('keeps filesystem archives on the base runtime', () => {
    const { plan } = buildForSpecText(exampleSpecText());
    const files = new Map(plan.files.map((file) => [file.path, file.content]));
    expect(files.get('pyproject.toml')).not.toContain('archive-');
    expect(files.get('requirements.txt')).not.toContain('archive-');
  });

  it('refuses an archive on deployments without a shutdown or inline flush lifecycle', () => {
    for (const target of ['serverless', 'edge'] as const) {
      const ir: IR = lowerForSpecText(exampleSpecText());
      ir.observability.archive = {
        kind: 'filesystem',
        uriEnv: 'AID_TRACE_ARCHIVE_URI',
        sampleRate: 1,
      };
      if (ir.deployments[0] !== undefined) ir.deployments[0].target = target;
      const problems = checkPlan(ir);
      expect(problems.map((entry) => entry.code)).toContain('observability-archive-unsupported');
      expect(
        problems.find((entry) => entry.code === 'observability-archive-unsupported')?.message,
      ).toContain(target);
    }
  });

  it('starts and shuts down the archive inline for a batch deployment', () => {
    const batchSpec = `specVersion: "0.41"
project:
  name: nightly
  namespace: aid.test.nightly
  targets: [py-fastapi]
profile: standard
observability:
  trace: true
  archive:
    kind: filesystem
    uriEnv: AID_TRACE_ARCHIVE_URI
types:
  Reply:
    kind: struct
    fields:
      summary:
        type: string
        required: true
models:
  fast:
    provider: fake
    modelId: fake-deterministic-1
    capabilities: [json-schema]
prompts:
  draft:
    version: 1
    model: fast
    template: |
      Summarise this ticket: {{ subject }}
    variables:
      subject:
        type: string
        required: true
    output:
      kind: structured
      schema: Reply
pipelines:
  brief:
    description: Summarise one ticket.
    trigger:
      manual: true
    steps:
      - generate:
          prompt: draft
          input:
            subject: "{{ event.subject }}"
          as: brief
      - emit:
          event: Reply
deployments:
  nightly:
    target: batch
    pipeline: brief
    secrets: []
`;
    const { plan } = buildForSpecText(batchSpec);
    const batch = plan.files.find((file) => file.path === BATCH_PATH)?.content ?? '';
    expect(batch).toContain('start_observability("nightly")');
    expect(batch).toContain('finally:');
    expect(batch).toContain('shutdown_observability()');
    expect(checkPlan(lowerForSpecText(batchSpec)).map((entry) => entry.code)).not.toContain(
      'observability-archive-unsupported',
    );
  });

  it('leaves infrastructure provisioning to the deployment plan for a managed archive', () => {
    const ir: IR = lowerForSpecText(exampleSpecText());
    ir.observability.archive = {
      kind: 's3',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      sampleRate: 1,
      managed: true,
    };
    expect(checkPlan(ir).map((entry) => entry.code)).not.toContain(
      'observability-archive-managed-unsupported',
    );
    expect(checkPlan(ir).map((entry) => entry.code)).not.toContain(
      'observability-archive-unsupported',
    );
  });
});

describe('the scheduled trace collection recipe', () => {
  it('scaffolds a bounded pull, sampled export and artifact upload for a redacted archive', () => {
    const { plan } = buildForSpecText(exampleSpecText());
    const files = new Map(plan.files.map((file) => [file.path, file.content]));
    const workflow = files.get(TRACE_COLLECTION_WORKFLOW_PATH) ?? '';
    expect(workflow).toContain('name: Trace collection');
    expect(workflow).toContain('environment: trace-collection');
    expect(workflow).toContain('AID_TRACE_SOURCE: ${{ vars.AID_TRACE_ARCHIVE_URI }}');
    expect(workflow).toContain(
      'aid trace pull --from "$AID_TRACE_SOURCE" --to .aid-traces/pulled --since "$SINCE" --limit "$SEGMENTS" --verify',
    );
    expect(workflow).toContain(
      '--sample "$SAMPLE" --seed "$SEED" --limit "$LIMIT" --out ".aid-traces/review/$DATASET.json"',
    );
    expect(workflow).toContain('uses: actions/upload-artifact@');
    expect(workflow).toContain('if-no-files-found: error');
    expect(workflow).not.toContain('contents: write');
    expect(workflow).not.toContain('secrets.');
    expect(workflow).not.toContain('id-token: write');
  });

  it('selects the archive kind provider and OIDC login for cloud archives', () => {
    const cases = [
      ['s3', '@aid-framework/trace-provider-s3@', 'aws-actions/configure-aws-credentials@'],
      ['gcs', '@aid-framework/trace-provider-gcs@', 'google-github-actions/auth@'],
      ['azure-blob', '@aid-framework/trace-provider-azure@', 'azure/login@'],
    ] as const;
    for (const [kind, provider, action] of cases) {
      const { plan } = buildForSpecText(
        archiveSpec(
          [
            '  trace: true',
            '  content: redacted',
            '  redact: [email]',
            '  archive:',
            `    kind: ${kind}`,
            '    uriEnv: AID_TRACE_ARCHIVE_URI',
          ].join('\n'),
        ),
      );
      const workflow =
        plan.files.find((file) => file.path === TRACE_COLLECTION_WORKFLOW_PATH)?.content ?? '';
      expect(workflow).toContain(provider);
      expect(workflow).toContain(action);
      expect(workflow).toContain('  id-token: write');
    }
  });

  it('does not scaffold a recipe when the archive cannot export captured payloads', () => {
    for (const block of [
      ['  trace: true', '  archive:', '    kind: filesystem', '    uriEnv: AID_TRACE_ARCHIVE_URI'],
      [
        '  trace: true',
        '  content: none',
        '  archive:',
        '    kind: filesystem',
        '    uriEnv: AID_TRACE_ARCHIVE_URI',
      ],
    ]) {
      const { plan } = buildForSpecText(archiveSpec(block.join('\n')));
      expect(plan.files.some((file) => file.path === TRACE_COLLECTION_WORKFLOW_PATH)).toBe(false);
    }
  });
});
