/**
 * Phase 1 observability wiring: transport config, lifecycle helpers and runtime extras.
 *
 * These assertions pin the generated helper surface a developer calls from `app/main.py`
 * and the scaffold's runtime install. The generator cannot execute the entrypoint, so the
 * truthful contract is what it emits: resolved signals/headers/env names, an idempotent
 * middleware helper, a single startup pair and a shutdown wrapper, plus extras in both
 * dependency manifests when a declared feature needs them.
 */

import { describe, expect, it } from 'vitest';

import { OBSERVABILITY_PATH } from '../src/emit/observability.js';
import { buildForSpecText, exampleSpecText } from './helpers.js';

function withoutObservability(text: string): string {
  return text.replace(/^observability:\n(?:(?: {2}| {4}).*\n)*\n?/m, '');
}

/** Drop the example's own deployment identity so these tests declare their own. */
function withoutIdentity(text: string): string {
  return text.replace(/\n {4}# Who verifies[\s\S]*?\n {4}identity:\n(?: {6}.*\n)+/m, '\n');
}

const IDENTITY_BLOCK = [
  '    identity:',
  '      kind: oidc',
  '      issuer: https://login.example.com',
  '      audience: aid-example',
  '      jwksUri: https://login.example.com/.well-known/jwks.json',
  '      verifiedBy: aid',
].join('\n');

function phase1Spec(withIdentity: boolean): string {
  let text = withoutIdentity(withoutObservability(exampleSpecText())).replace(
    /^specVersion: "[^"]*"$/m,
    'specVersion: "0.41"',
  );
  text = text.replace(
    '\ndeployments:',
    [
      '',
      'observability:',
      '  trace: true',
      '  export: otlp',
      '  endpointEnv: LANGSMITH_OTEL_ENDPOINT',
      '  headersEnv: LANGSMITH_OTEL_HEADERS',
      '  signals: [traces]',
      '  metricsEndpointEnv: OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
      '  metricsHeadersEnv: OTEL_EXPORTER_OTLP_METRICS_HEADERS',
      '',
      'deployments:',
    ].join('\n'),
  );
  if (withIdentity) {
    text = text.replace(
      '    secrets: [OPENAI_API_KEY]',
      `    secrets: [OPENAI_API_KEY]\n${IDENTITY_BLOCK}`,
    );
  }
  return text;
}

function filesFor(text: string): Map<string, string> {
  const { plan } = buildForSpecText(text);
  return new Map(plan.files.map((file) => [file.path, file.content]));
}

describe('the generated observability helpers', () => {
  it('reports the resolved signals and transport env names', () => {
    const source = filesFor(phase1Spec(false)).get(OBSERVABILITY_PATH) ?? '';
    expect(source).toContain('"endpointEnv": "LANGSMITH_OTEL_ENDPOINT",');
    expect(source).toContain('"headersEnv": "LANGSMITH_OTEL_HEADERS",');
    expect(source).toContain('"metricsEndpointEnv": "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",');
    expect(source).toContain('"metricsHeadersEnv": "OTEL_EXPORTER_OTLP_METRICS_HEADERS",');
    expect(source).toContain('"signals": ["traces"],');
  });

  it('passes headers, signals fallback and metrics overrides through to the runtime', () => {
    const source = filesFor(phase1Spec(false)).get(OBSERVABILITY_PATH) ?? '';
    expect(source).toContain('headers_env="LANGSMITH_OTEL_HEADERS",');
    expect(source).toContain('signals=("traces",),');
    expect(source).toContain('metrics_endpoint_env="OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",');
    expect(source).toContain('metrics_headers_env="OTEL_EXPORTER_OTLP_METRICS_HEADERS",');
  });

  it('emits a startup pair, an idempotent tracing installer and a shutdown wrapper', () => {
    const source = filesFor(phase1Spec(false)).get(OBSERVABILITY_PATH) ?? '';
    expect(source).toContain(
      'def start_observability(service_name: str) -> dict[str, ExportStatus]:',
    );
    expect(source).toContain('"traces": tracing_export_status(service_name),');
    expect(source).toContain('"metrics": metrics_export_status(service_name),');
    expect(source).toContain('def install_tracing(app: Any) -> Any:');
    expect(source).toContain('app.add_middleware(TracingMiddleware)');
    expect(source).toContain('app._aid_tracing_installed = True');
    expect(source).toContain(
      'def shutdown_observability(timeout_ms: int = 5000) -> telemetry.ShutdownStatus:',
    );
    expect(source).toContain('return telemetry.shutdown_observability(timeout_ms=timeout_ms)');
    expect(source).toContain('from aid_runtime.tracing import TracingMiddleware');
  });

  it('emits default both signals and None for absent optional env names', () => {
    const text = withoutIdentity(withoutObservability(exampleSpecText()))
      .replace(/^specVersion: "[^"]*"$/m, 'specVersion: "0.41"')
      .replace(
        '\ndeployments:',
        '\nobservability:\n  trace: true\n  export: otlp\n  endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT\n\ndeployments:',
      );
    const source = filesFor(text).get(OBSERVABILITY_PATH) ?? '';
    expect(source).toContain('signals=("traces", "metrics"),');
    expect(source).toContain('headers_env=None,');
    expect(source).toContain('metrics_endpoint_env=None,');
    expect(source).toContain('metrics_headers_env=None,');
  });

  it('keeps every generated helper line within the formatter budget', () => {
    const source = filesFor(phase1Spec(true)).get(OBSERVABILITY_PATH) ?? '';
    const overlong = source
      .split('\n')
      .map((line, index) => [index + 1, line] as const)
      .filter(([, line]) => line.length > 100);
    expect(overlong).toEqual([]);
  });
});

describe('runtime extras in scaffolded dependency metadata', () => {
  it('adds otlp and identity when the declared gates need them', () => {
    const files = filesFor(phase1Spec(true));
    const pyproject = files.get('pyproject.toml') ?? '';
    const requirements = files.get('requirements.txt') ?? '';
    expect(pyproject).toContain('"aid-runtime-python[identity,otlp]');
    expect(requirements).toContain('aid-runtime-python[identity,otlp]');
  });

  it('adds otlp only for export without a generated verifier', () => {
    const files = filesFor(phase1Spec(false));
    expect(files.get('pyproject.toml') ?? '').toContain('"aid-runtime-python[otlp]');
    expect(files.get('requirements.txt') ?? '').toContain('aid-runtime-python[otlp]');
    expect(files.get('pyproject.toml') ?? '').not.toContain('[identity');
  });

  it('keeps the base runtime when no declared feature needs an extra', () => {
    const files = filesFor(exampleSpecText());
    expect(files.get('pyproject.toml') ?? '').toContain('"aid-runtime-python>=');
    expect(files.get('pyproject.toml') ?? '').not.toContain('aid-runtime-python[');
    expect(files.get('requirements.txt') ?? '').toContain('aid-runtime-python>=');
    expect(files.get('requirements.txt') ?? '').not.toContain('aid-runtime-python[');
  });
});

describe('generated pipeline spans', () => {
  it('names the root pipeline span with the spec pipeline id', () => {
    const files = filesFor(exampleSpecText());
    const pipeline = files.get('app/generated/pipelines/answer_ticket.py') ?? '';
    expect(pipeline).toMatch(/Pipeline\.of\([\s\S]*?name="answer_ticket",?\s*\)/);
  });
});
