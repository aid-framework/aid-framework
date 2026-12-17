import { describe, expect, it } from 'vitest';
import { CRON_FIELD_LIST } from '../src/cron.js';
import {
  checkSpecText,
  DEFERRED_SECTIONS,
  DEFERRED_STEP_KINDS,
  DEPLOYMENT_IMAGE_MIN_VERSION,
  DIAGNOSTIC_CODES,
  type Diagnostic,
  formatPath,
  GATEWAY_MIN_VERSION,
  GATEWAY_POLICY_ENGINE_MIN_VERSION,
  GEMINI_PROVIDER_MIN_VERSION,
  GOOGLE_PROVIDER_MIN_VERSION,
  KNOWLEDGE_BASE_MIN_VERSION,
  MODEL_CACHE_MIN_VERSION,
  type PathSegment,
  RETIRED_STEP_KINDS,
  RETRIEVAL_INCREMENTAL_MIN_VERSION,
  RUNTIME_MIN_VERSION,
  SECTION_MIN_VERSION,
  SPEC_VERSION,
  SPEC_VERSION_LATEST,
  SUPPORTED_SECTIONS,
  SUPPORTED_SPEC_VERSIONS,
  SUPPORTED_STEP_KINDS,
  specJsonSchema,
  validateSpec,
} from '../src/index.js';
import { readFixture, readFixtureDir } from './fixtures.js';

function codes(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((diagnostic) => diagnostic.code);
}

function paths(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((diagnostic) => formatPath(diagnostic.path));
}

describe('spec version', () => {
  it('matches the versions the JSON Schema enforces', () => {
    expect(specJsonSchema()).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: { specVersion: { enum: [...SUPPORTED_SPEC_VERSIONS] } },
    });
    // `aid init` writes SPEC_VERSION, so it has to be a version the schema accepts.
    expect([...SUPPORTED_SPEC_VERSIONS]).toContain(SPEC_VERSION);
  });

  it('names the newest supported version, so docs cannot claim an older language', () => {
    // The homepage and `/features` state this number. It was `0.6` while the build read
    // through `0.8`, which made the site describe a language two versions behind the one
    // `aid validate` accepts.
    expect(SPEC_VERSION_LATEST).toBe(SUPPORTED_SPEC_VERSIONS[SUPPORTED_SPEC_VERSIONS.length - 1]);
  });

  it('lists the twenty-one supported sections, eleven of which need a later version', () => {
    expect([...SUPPORTED_SECTIONS].sort()).toEqual([
      'agents',
      'decisions',
      'deployments',
      'evals',
      'gateways',
      'guardrails',
      'knowledgeBases',
      'memory',
      'models',
      'observability',
      'overridable',
      'pipelines',
      'profile',
      'project',
      'prompts',
      'retrievers',
      'specVersion',
      'state',
      'stores',
      'tools',
      'types',
    ]);
    // The version boundary, named explicitly: four sections are supported from 0.2,
    // `decisions` from 0.6, `knowledgeBases` from 0.12, `gateways` from 0.24, `profile`
    // from 0.25, `state` from 0.26, `observability` from 0.27 and `overridable` from 0.29.
    // A section that gains a minimum version without appearing here would be enforced by
    // the schema and quietly refused by the scope rule.
    expect(SECTION_MIN_VERSION).toEqual({
      agents: '0.2',
      decisions: '0.6',
      deployments: '0.2',
      gateways: '0.24',
      guardrails: '0.2',
      knowledgeBases: '0.12',
      memory: '0.2',
      observability: '0.27',
      overridable: '0.29',
      profile: '0.25',
      state: '0.26',
    });
  });

  it('keeps the supported, deferred and retired step kinds pairwise disjoint', () => {
    const retired = Object.keys(RETIRED_STEP_KINDS);
    const overlap = SUPPORTED_STEP_KINDS.filter(
      (kind) => (DEFERRED_STEP_KINDS as readonly string[]).includes(kind) || retired.includes(kind),
    );
    expect(overlap).toEqual([]);
    expect([...SUPPORTED_STEP_KINDS].sort()).toEqual([
      'agent',
      'branch',
      'emit',
      'generate',
      'guard',
      'map',
      'parallel',
      'reduce',
      'rerank',
      'retrieve',
      'route',
      'tool',
    ]);
    // The phase-exit criterion itself: nothing is pending. L7b gave the last entry,
    // `assert`, real semantics in the eval layer, so re-adding any kind here -- and
    // `assert` specifically, which now has a metric arm -- is a regression, not a
    // no-op. A retired kind belongs in `RETIRED_STEP_KINDS` instead.
    expect([...DEFERRED_STEP_KINDS]).toEqual([]);
    expect(retired.sort()).toEqual(['human']);
  });
});

describe('valid fixtures', () => {
  const fixtures = readFixtureDir('valid');

  it.each(fixtures.map((fixture) => [fixture.name, fixture.text] as const))(
    '%s produces no diagnostics',
    (name, text) => {
      const result = checkSpecText(text, { file: name });
      expect(result.diagnostics.map((diagnostic) => formatDiagnosticLine(diagnostic))).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );

  it('accepts every section declared as supported', () => {
    // No single fixture carries every section: four require spec 0.2, `decisions` needs
    // 0.6, `knowledgeBases` needs 0.12, `gateways` needs 0.24, `profile` needs 0.25, the
    // 0.26 controls need 0.26, `observability` needs 0.27 and `overridable` needs 0.29, and
    // the v0.1 fixture is the byte-identical baseline this layer must leave alone. The union
    // is the assertion, so a supported section that no valid fixture carries fails here.
    const fixtureNames = [
      'valid/full.spec.yaml',
      'valid/v02-sections.spec.yaml',
      'valid/v06-decisions.spec.yaml',
      'valid/v12-knowledge-bases.spec.yaml',
      'valid/v24-gateways.spec.yaml',
      'valid/v25-profile.spec.yaml',
      'valid/v26-controls.spec.yaml',
      'valid/v27-observability.spec.yaml',
      'valid/v29-overridable.spec.yaml',
    ] as const;
    const documents = fixtureNames.map(
      (name) => checkSpecText(readFixture(name)).value as Record<string, unknown>,
    );
    const [v01, v02, v06, v12, v24, v25, v26, v27] = documents as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    const carried = new Set(documents.flatMap((document) => Object.keys(document)));
    expect([...carried].sort()).toEqual([...SUPPORTED_SECTIONS].sort());

    // The split is exactly the version boundary, so nothing was silently promoted by
    // being added to SUPPORTED_SECTIONS without a minimum version.
    expect(Object.keys(v01).sort()).toEqual(
      [...SUPPORTED_SECTIONS].filter((section) => !(section in SECTION_MIN_VERSION)).sort(),
    );
    expect(Object.keys(v02).sort()).toEqual(
      [...SUPPORTED_SECTIONS]
        .filter(
          (section) =>
            section !== 'decisions' &&
            section !== 'knowledgeBases' &&
            section !== 'gateways' &&
            section !== 'profile' &&
            section !== 'state' &&
            section !== 'observability' &&
            section !== 'overridable',
        )
        .sort(),
    );
    expect(Object.keys(v06).sort()).toEqual(['decisions', 'project', 'specVersion']);
    expect(Object.keys(v12).sort()).toEqual(['knowledgeBases', 'project', 'specVersion']);
    expect(Object.keys(v24).sort()).toEqual([
      'deployments',
      'gateways',
      'models',
      'pipelines',
      'project',
      'prompts',
      'specVersion',
    ]);
    expect(Object.keys(v25).sort()).toEqual(['deployments', 'profile', 'project', 'specVersion']);
    expect(Object.keys(v26).sort()).toEqual([
      'agents',
      'deployments',
      'guardrails',
      'models',
      'pipelines',
      'profile',
      'project',
      'prompts',
      'specVersion',
      'state',
      'tools',
      'types',
    ]);
    expect(Object.keys(v27).sort()).toEqual([
      'agents',
      'deployments',
      'evals',
      'guardrails',
      'models',
      'observability',
      'pipelines',
      'profile',
      'project',
      'prompts',
      'specVersion',
      'state',
      'tools',
      'types',
    ]);
  });
});

/**
 * One assertion per invalid fixture, each shaped to contain exactly one problem.
 * Iterating the directory means a new fixture with no expectation fails rather
 * than being skipped.
 */
const EXPECTED: Record<string, { code: string; path: PathSegment[] }> = {
  'section-below-version.spec.yaml': { code: DIAGNOSTIC_CODES.notSupported, path: ['agents'] },
  'assert-metric-no-floor.spec.yaml': {
    code: DIAGNOSTIC_CODES.metricAssertNeedsFloor,
    path: ['evals', 'answer_shape', 'gate'],
  },
  'assert-metric-duplicate.spec.yaml': {
    code: DIAGNOSTIC_CODES.metricAssertDuplicate,
    path: ['evals', 'answer_shape', 'metrics', 1],
  },
  'deferred-step.spec.yaml': {
    code: DIAGNOSTIC_CODES.unsupportedStep,
    path: ['pipelines', 'probe', 'steps', 0],
  },
  'duplicate-binding.spec.yaml': {
    code: DIAGNOSTIC_CODES.duplicateBinding,
    path: ['pipelines', 'probe', 'steps', 1, 'generate', 'as'],
  },
  'fake-with-api-key.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['models', 'offline'],
  },
  'guardrail-decision-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['guardrails', 'gate', 'decision'],
  },
  'guardrail-decision-undeclared.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['guardrails', 'gate', 'decision'],
  },
  'guardrail-decision-not-choice.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['guardrails', 'gate', 'decision'],
  },
  'guardrail-decision-noul-confidence.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['guardrails', 'gate', 'minConfidence'],
  },
  'guardrail-decision-missing-label.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['guardrails', 'gate', 'onDecision'],
  },
  'guardrail-decision-extra-label.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['guardrails', 'gate', 'onDecision', 'sale'],
  },
  'guardrail-decision-no-source.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['guardrails', 'gate'],
  },
  'guardrail-decision-stray-map.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['guardrails', 'gate', 'onDecision'],
  },
  'llm-judge-in-ci.spec.yaml': {
    code: DIAGNOSTIC_CODES.metricUnavailableInCi,
    path: ['evals', 'quality', 'metrics', 0],
  },
  'decision-metric-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['evals', 'quality', 'metrics', 1],
  },
  'decision-metric-unknown.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['evals', 'quality', 'metrics', 1],
  },
  'decision-metric-not-score.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['evals', 'quality', 'metrics', 1],
  },
  'decision-metric-moving-alias.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['decisions', 'helpfulness', 'model'],
  },
  'decision-metric-in-ci.spec.yaml': {
    code: DIAGNOSTIC_CODES.metricUnavailableInCi,
    path: ['evals', 'quality', 'metrics', 1],
  },
  'decision-metric-two.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['evals', 'quality', 'metrics', 2],
  },
  'malformed-template.spec.yaml': {
    code: DIAGNOSTIC_CODES.malformedTemplate,
    path: ['prompts', 'classify', 'template'],
  },
  'retired-step.spec.yaml': {
    code: DIAGNOSTIC_CODES.unsupportedStep,
    path: ['pipelines', 'probe', 'steps', 0],
  },
  'model-cache-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['models', 'cached', 'cache'],
  },
  'retriever-filter-grammar.spec.yaml': {
    code: DIAGNOSTIC_CODES.filterExpression,
    path: ['retrievers', 'knowledge', 'filters', 0],
  },
  'retriever-filters-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'filters'],
  },
  'retriever-incremental-refresh-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'refresh', 'mode'],
  },
  'retriever-refresh-schedule.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'refresh', 'schedule'],
  },
  'retriever-semantic-chunking.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'chunking', 'strategy'],
  },
  'retriever-semantic-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'chunking', 'strategy'],
  },
  'retriever-source-remote.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'source', 'kind'],
  },
  'retriever-s3-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'source', 'kind'],
  },
  'retriever-db-reserved.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['retrievers', 'knowledge', 'source', 'kind'],
  },
  'retriever-http-glob.spec.yaml': {
    code: DIAGNOSTIC_CODES.invalidValue,
    path: ['retrievers', 'knowledge', 'source', 'glob'],
  },
  'retriever-source-scheme.spec.yaml': {
    code: DIAGNOSTIC_CODES.invalidValue,
    path: ['retrievers', 'knowledge', 'source', 'uri'],
  },
  'retriever-without-store.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['retrievers', 'knowledge', 'store'],
  },
  'route-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['pipelines', 'handle', 'steps', 0],
  },
  'route-dead-default.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['pipelines', 'handle', 'steps', 0, 'route', 'default'],
  },
  'route-decision-not-choice.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['pipelines', 'handle', 'steps', 0, 'route', 'decision'],
  },
  'route-decision-undeclared.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['pipelines', 'handle', 'steps', 0, 'route', 'decision'],
  },
  'route-on-unknown-label.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['pipelines', 'handle', 'steps', 0, 'route', 'on', 'refunds'],
  },
  'route-unmapped-label.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['pipelines', 'handle', 'steps', 0, 'route'],
  },
  'step-with-two-kinds.spec.yaml': {
    code: DIAGNOSTIC_CODES.unsupportedStep,
    path: ['pipelines', 'probe', 'steps', 0],
  },
  'store-literal-dsn.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['stores', 'docs', 'uri'],
  },
  'store-memory-with-uri.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['stores', 'docs'],
  },
  'store-pgvector-without-uri.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['stores', 'docs', 'uri'],
  },
  'structured-without-schema.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['prompts', 'classify', 'output', 'schema'],
  },
  'syntax-error.spec.yaml': { code: DIAGNOSTIC_CODES.yamlSyntax, path: [] },
  'unknown-key.spec.yaml': { code: DIAGNOSTIC_CODES.unknownKey, path: ['modles'] },
  'feedback-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['observability', 'feedback'],
  },
  'identity-generated-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['deployments', 'prod', 'identity', 'verifiedBy'],
  },
  'identity-jwks-uri-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['deployments', 'prod', 'identity', 'jwksUri'],
  },
  'identity-subject-claim-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['deployments', 'prod', 'identity', 'subjectClaim'],
  },
  'promotion-below-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.notSupported,
    path: ['evals', 'quality', 'gate', 'promotion'],
  },
  'wrong-spec-version.spec.yaml': {
    code: DIAGNOSTIC_CODES.schemaViolation,
    path: ['specVersion'],
  },
  'overridable-unknown-section.spec.yaml': {
    code: DIAGNOSTIC_CODES.overridableUnknownSection,
    path: ['overridable', 'colour.accent'],
  },
  'overridable-descends-into-value.spec.yaml': {
    code: DIAGNOSTIC_CODES.overridableDescendsIntoValue,
    path: ['overridable', 'project.name.length'],
  },
};

describe('invalid fixtures', () => {
  const fixtures = readFixtureDir('invalid');

  it('covers every fixture on disk', () => {
    expect(fixtures.map((fixture) => fixture.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(fixtures.map((fixture) => [fixture.name, fixture.text] as const))(
    '%s reports exactly one error at the expected path',
    (name, text) => {
      const expected = EXPECTED[name];
      if (!expected) throw new Error(`no expectation for fixture ${name}`);

      const result = checkSpecText(text, { file: name });

      expect(codes(result.diagnostics)).toEqual([expected.code]);
      expect(paths(result.diagnostics)).toEqual([formatPath(expected.path)]);
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0]?.file).toBe(name);
    },
  );

  it('never reports both a version rule and a schema error for the same path', () => {
    // The fixture's `agents` content is schema-valid at 0.2; only the declared version
    // is wrong. The scope rule claims the path and the schema pass is suppressed
    // underneath it, so the reader gets one diagnostic rather than a pile of noise.
    const result = checkSpecText(readFixture('invalid/section-below-version.spec.yaml'));
    expect(result.diagnostics).toHaveLength(1);
    // The message names the section and the version it needs.
    expect(result.diagnostics[0]?.message).toContain("'agents'");
    expect(result.diagnostics[0]?.message).toContain('requires specVersion 0.2');
    expect(result.diagnostics[0]?.hint).toContain('set specVersion: "0.2"');
  });

  it('points a section below its version at its own line', () => {
    const text = readFixture('invalid/section-below-version.spec.yaml');
    const result = checkSpecText(text, { file: 'section-below-version.spec.yaml' });
    const [diagnostic] = result.diagnostics;
    if (!diagnostic?.line) throw new Error('expected a diagnostic carrying a line number');

    expect(text.split('\n')[diagnostic.line - 1]).toContain('agents:');
  });

  it('refuses an ownership label in a document that predates it, at its own path', () => {
    const text = 'specVersion: "0.38"\nproject:\n  name: desk\n  owner: team-claims\n';
    const result = checkSpecText(text);

    expect(result.diagnostics).toHaveLength(1);
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.code).toBe(DIAGNOSTIC_CODES.notSupported);
    expect(diagnostic?.path).toEqual(['project', 'owner']);
    expect(diagnostic?.message).toContain('requires specVersion 0.39');
    expect(diagnostic?.hint).toContain('set specVersion: "0.39"');
  });

  it('refuses an agent data class below 0.39 and accepts it at 0.39', () => {
    const agent = [
      'agents:',
      '  triage:',
      '    instructions: ask',
      '    model: fast',
      '    maxSteps: 2',
      '    dataClass: confidential',
    ].join('\n');
    const base = [
      'project:',
      '  name: desk',
      'models:',
      '  fast:',
      '    provider: fake',
      '    modelId: fake-deterministic-1',
      'prompts:',
      '  ask:',
      '    version: 1',
      '    model: fast',
      '    template: hi',
      '    output:',
      '      kind: text',
    ].join('\n');

    const refused = checkSpecText(`specVersion: "0.38"\n${base}\n${agent}\n`);
    expect(refused.diagnostics).toHaveLength(1);
    const [diagnostic] = refused.diagnostics;
    expect(diagnostic?.path).toEqual(['agents', 'triage', 'dataClass']);
    expect(diagnostic?.message).toContain('requires specVersion 0.39');

    expect(checkSpecText(`specVersion: "0.39"\n${base}\n${agent}\n`).diagnostics).toEqual([]);
  });
});

describe('remote retriever sources', () => {
  it('accepts s3 and http at 0.21', () => {
    expect(checkSpecText(readFixture('valid/v21-retriever-s3.spec.yaml')).diagnostics).toEqual([]);
    expect(checkSpecText(readFixture('valid/v21-retriever-http.spec.yaml')).diagnostics).toEqual(
      [],
    );
  });

  it('names the version an s3 source needs when the document predates it', () => {
    const result = checkSpecText(readFixture('invalid/retriever-s3-below-version.spec.yaml'));
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.message).toContain('requires specVersion 0.21');
    expect(diagnostic?.hint).toContain('set specVersion: "0.21"');
  });

  it('says the s3 and http loaders shipped, and that db and mcp did not', () => {
    // Both halves matter: a hint that named only the shipped kinds would read as "all
    // four remote kinds work now", and one that named only the reserved ones would not
    // tell a reader that their s3 source has a spelling that works.
    const result = checkSpecText(readFixture('invalid/retriever-db-reserved.spec.yaml'));
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.hint).toContain('s3 and http');
    expect(diagnostic?.hint).toContain('db and mcp');
    expect(diagnostic?.hint).toContain('0.21');
  });

  it('refuses a glob on an http source, because it describes a set', () => {
    const result = checkSpecText(readFixture('invalid/retriever-http-glob.spec.yaml'));
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.message).toContain('glob');
    expect(diagnostic?.message).toContain('http');
    expect(diagnostic?.hint).toContain('one document');
  });

  it('refuses a uri whose scheme does not match the kind', () => {
    const result = checkSpecText(readFixture('invalid/retriever-source-scheme.spec.yaml'));
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.message).toContain('does not match source.kind: s3');
    expect(diagnostic?.hint).toContain('s3://<bucket>');
  });

  it('accepts an http url over http and over https', () => {
    // The scheme check is a prefix test, so it must not accidentally require https.
    const text = readFixture('valid/v21-retriever-http.spec.yaml').replace(
      'https://handbook.example.com',
      'http://handbook.example.com',
    );
    expect(checkSpecText(text).diagnostics).toEqual([]);
  });
});

describe('semantic chunking', () => {
  it('accepts semantic at 0.22', () => {
    expect(
      checkSpecText(readFixture('valid/v22-retriever-semantic.spec.yaml')).diagnostics,
    ).toEqual([]);
  });

  it('names the version semantic chunking needs when the document predates it', () => {
    const result = checkSpecText(readFixture('invalid/retriever-semantic-below-version.spec.yaml'));
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.message).toContain('requires specVersion 0.22');
    expect(diagnostic?.message).toContain('declares version 0.21');
    expect(diagnostic?.hint).toContain('set specVersion: "0.22"');
  });

  it('keeps refusing semantic for a 0.1 document, which is below every gate', () => {
    // The older fixture predates the 0.22 versions list entirely. It must still fail,
    // through the same gate, rather than becoming an unknown-strategy schema error.
    const result = checkSpecText(readFixture('invalid/retriever-semantic-chunking.spec.yaml'));
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.code).toBe(DIAGNOSTIC_CODES.notSupported);
    expect(diagnostic?.message).toContain('requires specVersion 0.22');
    expect(diagnostic?.hint).toContain('chunks by size');
  });
});

describe('retired step kinds', () => {
  it('names the replacement spelling for a retired step', () => {
    const result = checkSpecText(readFixture('invalid/retired-step.spec.yaml'));
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.unsupportedStep]);
    // Falsifiable: delete the retired-kind branch and this falls through to the generic
    // "exactly one of ..." error, whose hint never names the replacement.
    expect(result.diagnostics[0]?.message).toContain('retired');
    expect(result.diagnostics[0]?.hint).toContain('agent.humanInTheLoop');
    expect(result.diagnostics[0]?.hint).toContain('agents[].humanInTheLoop');
  });

  it('does not confuse an eval-only kind with a retired one', () => {
    // `assert` is a metric kind, never a pipeline step. The document is still refused,
    // now by the generic "exactly one of ..." path, which is the branch that carries no
    // replacement hint -- so this pins the absence of a `hint` as well as the message.
    // Falsifiable: drop the step-level kind check and the schema's closed `oneOf` arm
    // rejects the same document, but with a hint-free schema error instead of this
    // message, so the message assertion is what keeps the two apart.
    const result = checkSpecText(readFixture('invalid/deferred-step.spec.yaml'));
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.unsupportedStep]);
    expect(result.diagnostics[0]?.message).toContain('step must contain exactly one of');
    expect(result.diagnostics[0]?.hint).toBeUndefined();
  });

  it('validates an agent that declares the replacement pause', () => {
    const diagnostics = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      agents: {
        refund: {
          instructions: 'p',
          model: 'm',
          maxSteps: 1,
          humanInTheLoop: { when: 'true', channel: 'refunds' },
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });
});

describe('assert metric', () => {
  it('accepts an assert metric that declares the floor it needs', () => {
    const result = checkSpecText(readFixture('valid/assert-metric.spec.yaml'));
    expect(result.diagnostics).toEqual([]);
  });

  it('refuses an assert metric without `gate.minMean: 1`', () => {
    const result = checkSpecText(readFixture('invalid/assert-metric-no-floor.spec.yaml'));
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.metricAssertNeedsFloor]);
    // The message says why, because the fix is not obvious: the regression allowance
    // is the reason the floor is mandatory for a 0/1 metric.
    expect(result.diagnostics[0]?.message).toContain('minMean: 1');
    expect(result.diagnostics[0]?.hint).toContain('maxRegression');
  });

  it('refuses a second assert metric in the same eval', () => {
    const result = checkSpecText(readFixture('invalid/assert-metric-duplicate.spec.yaml'));
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.metricAssertDuplicate]);
    expect(result.diagnostics[0]?.message).toContain('at most one');
  });

  it('does not require a floor for an eval without an assert metric', () => {
    // The rule is scoped to the metric, not to evals: a regression-based metric keeps
    // working with no floor at all, which is what every pre-L7b eval looks like.
    expect(
      validateSpec({
        specVersion: '0.1',
        project: { name: 'p' },
        evals: {
          q: {
            target: 'pipeline:p',
            dataset: { source: 'file', uri: 'e.jsonl' },
            metrics: [{ kind: 'exact', field: 'text' }],
            gate: { ci: true },
          },
        },
      }),
    ).toEqual([]);
  });

  it('rejects the step spelling as well as the metric spelling', () => {
    // One construct, one spelling: the metric arm exists, the step arm must not.
    const result = checkSpecText(readFixture('invalid/deferred-step.spec.yaml'));
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.unsupportedStep]);
  });
});

describe('document-level shape', () => {
  it('rejects an empty document', () => {
    const result = checkSpecText('');
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.emptyDocument]);
  });

  it('rejects a document whose top level is a sequence', () => {
    const result = checkSpecText('- specVersion: "0.1"\n');
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.documentNotAMapping]);
  });

  it('rejects a document whose top level is a scalar', () => {
    const result = checkSpecText('"specVersion"\n');
    expect(codes(result.diagnostics)).toEqual([DIAGNOSTIC_CODES.documentNotAMapping]);
  });

  it('reports a missing required top-level key', () => {
    const diagnostics = validateSpec({ specVersion: '0.1' });
    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('project');
  });
});

describe('model capabilities', () => {
  // The IR narrows these strings to the model vocabulary, so this enum is the only
  // place an unknown capability is caught. It is closed to the four DSL spellings, and
  // all four survive the mapping into that vocabulary (`tools` becomes `tool-calling`),
  // so the IR's filter is unreachable from validated spec text.
  const SPELLINGS = ['json-schema', 'tools', 'streaming', 'embeddings'];

  function capabilitiesDiagnostics(capabilities: unknown[]): readonly Diagnostic[] {
    return validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      models: { m: { provider: 'fake', modelId: 'fake-1', capabilities } },
    });
  }

  it.each(SPELLINGS)('admits the %s spelling', (capability) => {
    expect(capabilitiesDiagnostics([capability])).toEqual([]);
  });

  it('refuses a capability outside the enum, naming every spelling it admits', () => {
    const diagnostics = capabilitiesDiagnostics(['hologram']);

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['models.m.capabilities[0]']);
    expect(diagnostics[0]?.message).toContain('must be one of');
    for (const spelling of SPELLINGS) {
      expect(diagnostics[0]?.message).toContain(`"${spelling}"`);
    }
  });
});

describe('rule-level unit tests', () => {
  it('distinguishes a deferred section from a misspelled one', () => {
    const deferred = validateSpec({ specVersion: '0.1', project: { name: 'p' }, agents: {} });
    expect(codes(deferred)).toEqual([DIAGNOSTIC_CODES.notSupported]);

    const typo = validateSpec({ specVersion: '0.1', project: { name: 'p' }, agants: {} });
    expect(codes(typo)).toEqual([DIAGNOSTIC_CODES.unknownKey]);
  });

  it('tells the reader which version a section needs', () => {
    const [diagnostic] = validateSpec({
      specVersion: '0.1',
      project: { name: 'p' },
      memory: {},
    });
    expect(diagnostic?.message).toContain("'memory' requires specVersion 0.2");
    expect(diagnostic?.hint).toContain('set specVersion: "0.2"');
  });

  it('refuses the google provider below spec 0.6 and names the version it needs', () => {
    const diagnostics = validateSpec({
      specVersion: '0.5',
      project: { name: 'p' },
      models: { gemini: { provider: 'google', modelId: 'gemini-2.5-flash' } },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['models.gemini.provider']);
    expect(diagnostics[0]?.message).toContain(
      "'models.gemini.provider: google' requires specVersion 0.6",
    );
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${GOOGLE_PROVIDER_MIN_VERSION}"`);
  });

  it('accepts the google provider from spec 0.6', () => {
    const diagnostics = validateSpec({
      specVersion: '0.6',
      project: { name: 'p' },
      models: { gemini: { provider: 'google', modelId: 'gemini-2.5-flash' } },
    });
    expect(diagnostics).toEqual([]);
  });

  it('refuses the gemini provider below spec 0.10 and names the version it needs', () => {
    const diagnostics = validateSpec({
      specVersion: '0.9',
      project: { name: 'p' },
      models: {
        flash: { provider: 'gemini', modelId: 'gemini-2.5-flash', apiKeyEnv: 'GEMINI_API_KEY' },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['models.flash.provider']);
    expect(diagnostics[0]?.message).toContain(
      "'models.flash.provider: gemini' requires specVersion 0.10",
    );
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${GEMINI_PROVIDER_MIN_VERSION}"`);
  });

  it('accepts the gemini provider from spec 0.10', () => {
    const diagnostics = validateSpec({
      specVersion: '0.10',
      project: { name: 'p' },
      models: {
        flash: { provider: 'gemini', modelId: 'gemini-2.5-flash', apiKeyEnv: 'GEMINI_API_KEY' },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('requires an api key variable for gemini, which has no ambient credential', () => {
    const diagnostics = validateSpec({
      specVersion: '0.10',
      project: { name: 'p' },
      models: { flash: { provider: 'gemini', modelId: 'gemini-2.5-flash' } },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['models.flash.apiKeyEnv']);
  });

  it('refuses a model cache below spec 0.3 and names the version it needs', () => {
    const diagnostics = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      models: {
        cached: { provider: 'fake', modelId: 'fake-deterministic-1', cache: { prompt: true } },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['models.cached.cache']);
    expect(diagnostics[0]?.message).toContain("'models.cached.cache' requires specVersion 0.3");
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${MODEL_CACHE_MIN_VERSION}"`);
  });

  it('accepts a model cache from spec 0.3, with a semantic threshold and TTL', () => {
    const diagnostics = validateSpec({
      specVersion: '0.3',
      project: { name: 'p' },
      models: {
        cached: {
          provider: 'fake',
          modelId: 'fake-deterministic-1',
          cache: { prompt: true, semantic: { threshold: 0.9, ttlSeconds: 3600 } },
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('refuses a semantic cache that omits its explicit threshold or TTL', () => {
    const diagnostics = validateSpec({
      specVersion: '0.3',
      project: { name: 'p' },
      models: {
        cached: {
          provider: 'fake',
          modelId: 'fake-deterministic-1',
          cache: { semantic: { threshold: 0.9 } },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['models.cached.cache.semantic.ttlSeconds']);
  });

  it('leaves a v0.1 document that declares no cache byte-identical in its verdict', () => {
    const diagnostics = validateSpec({
      specVersion: '0.1',
      project: { name: 'p' },
      models: { m: { provider: 'fake', modelId: 'fake-deterministic-1' } },
    });
    expect(diagnostics).toEqual([]);
  });

  it('lists the supported vocabulary when the key is simply misspelled', () => {
    // The counterpart to the version rule: a key the DSL does not know at any version
    // still gets the full list of what it does know, so the two failures read
    // differently instead of both saying "no".
    const [diagnostic] = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      memroy: {},
    });
    expect(diagnostic?.message).toContain("'memroy'");
    expect(diagnostic?.hint).toContain(SUPPORTED_SECTIONS.join(', '));
  });

  it('refuses a key inside a promoted section instead of passing it through', () => {
    // Closed vocabulary is the whole point of promoting these sections: an unknown
    // agent key is a spec the generator would have to ignore, so it is rejected here.
    const diagnostics = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      agents: {
        support: { instructions: 'p', model: 'm', maxSteps: 1, persona: 'unbounded' },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['agents.support.persona']);
  });

  it('refuses a guardrail policy outside the closed vocabulary', () => {
    const diagnostics = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          stages: ['input'],
          policies: ['vibes'],
          action: 'block',
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.policies[0]']);
  });

  it('accepts a managed guardrail at 0.11, with its policy under heading bedrock', () => {
    const diagnostics = validateSpec({
      specVersion: '0.11',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'bedrock',
          stages: ['input', 'output'],
          action: 'block',
          bedrock: {
            content: { 'prompt-attack': 'high', hate: 'medium' },
            pii: ['email', 'credit-card'],
          },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('refuses a managed policy below 0.11 rather than silently ignoring it', () => {
    const diagnostics = validateSpec({
      specVersion: '0.10',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'bedrock',
          stages: ['input'],
          action: 'block',
          bedrock: { pii: ['email'] },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.engine']);
  });

  it('refuses local policies on a guardrail the managed service evaluates', () => {
    const diagnostics = validateSpec({
      specVersion: '0.11',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'bedrock',
          stages: ['input'],
          policies: ['prompt-injection'],
          action: 'block',
          bedrock: { pii: ['email'] },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound']);
  });

  it('refuses a managed policy block on a builtin guardrail', () => {
    const diagnostics = validateSpec({
      specVersion: '0.11',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          stages: ['input'],
          policies: ['prompt-injection'],
          action: 'block',
          bedrock: { pii: ['email'] },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.engine']);
  });

  it('accepts a Model Armor guardrail at 0.14 with no policy block', () => {
    // The template is operator-owned: the declaration names the engine and the
    // deployment names the template through MODEL_ARMOR_TEMPLATE. Nothing about the
    // policy is expressible here, which is why the case has no `modelArmor` key.
    const diagnostics = validateSpec({
      specVersion: '0.14',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'model-armor',
          stages: ['input', 'output'],
          action: 'block',
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('refuses a Model Armor engine below 0.14 rather than silently ignoring it', () => {
    const diagnostics = validateSpec({
      specVersion: '0.13',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'model-armor',
          stages: ['input'],
          action: 'block',
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.engine']);
  });

  it('refuses redaction on a Model Armor guardrail, whose filters only report', () => {
    const diagnostics = validateSpec({
      specVersion: '0.14',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'model-armor',
          stages: ['input'],
          action: 'redact',
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.action']);
  });

  it('refuses a Bedrock policy block on a Model Armor guardrail', () => {
    const diagnostics = validateSpec({
      specVersion: '0.14',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'model-armor',
          stages: ['input'],
          action: 'block',
          bedrock: { pii: ['email'] },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.engine']);
  });

  it('accepts a Model Armor policy block at 0.15 and lets the spec own the template', () => {
    const diagnostics = validateSpec({
      specVersion: '0.15',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'model-armor',
          stages: ['input'],
          action: 'block',
          modelArmor: {
            rai: { hate: 'medium-and-above', dangerous: 'high' },
            promptInjection: 'low-and-above',
            maliciousUri: false,
          },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('refuses a Model Armor policy block below 0.15 rather than silently dropping it', () => {
    // 0.14 keeps working: the engine still names a template the operator created. What
    // 0.14 cannot say is "this deployment creates the template", so the block is
    // reported instead of ignored -- an ignored filter is a filter nobody applied.
    const diagnostics = validateSpec({
      specVersion: '0.14',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'model-armor',
          stages: ['input'],
          action: 'block',
          modelArmor: { rai: { hate: 'high' } },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.modelArmor']);
  });

  it('refuses a Model Armor policy block on a builtin or Bedrock guardrail', () => {
    // The block is the policy a managed template carries, so an engine that cannot own
    // one has nowhere to put it. Both spellings land on `engine`, where the fix is.
    for (const engine of ['builtin', 'bedrock']) {
      const diagnostics = validateSpec({
        specVersion: '0.15',
        project: { name: 'p' },
        guardrails: {
          inbound: {
            ...(engine === 'builtin' ? {} : { engine }),
            stages: ['input'],
            action: 'block',
            policies: engine === 'builtin' ? ['prompt-injection'] : undefined,
            modelArmor: { rai: { hate: 'high' } },
            onFail: { message: 'nope', log: true },
          },
        },
      });
      expect(codes(diagnostics), engine).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
      expect(paths(diagnostics), engine).toEqual(['guardrails.inbound.engine']);
    }
  });

  it('refuses redaction that also blocks a content category', () => {
    const diagnostics = validateSpec({
      specVersion: '0.11',
      project: { name: 'p' },
      guardrails: {
        inbound: {
          engine: 'bedrock',
          stages: ['input'],
          action: 'redact',
          bedrock: { content: { hate: 'low' }, pii: ['email'] },
          onFail: { message: 'nope', log: true },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['guardrails.inbound.action']);
  });

  it('refuses a memory scope outside the three the runtime can honour', () => {
    const diagnostics = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      memory: { conversation: { kind: 'window', scope: 'organisation', tokenBudget: 512 } },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['memory.conversation.scope']);
  });

  it('accepts deployment streaming here, leaving the gate to refuse the build', () => {
    // The staging in one assertion: the spec layer recognizes the intent, and
    // `deploy/streaming` is the gate that fails closed because no runtime streams yet.
    const diagnostics = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      deployments: { prod: { target: 'container', streaming: true, secrets: [] } },
    });
    expect(diagnostics).toEqual([]);
  });

  it('accepts a deepagents engine here, leaving the orchestration gate to refuse it', () => {
    const diagnostics = validateSpec({
      specVersion: '0.2',
      project: { name: 'p' },
      agents: {
        support: {
          instructions: 'p',
          model: 'm',
          maxSteps: 1,
          engine: 'deepagents',
          engineVersion: '0.0.1',
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('never claims a deferred section is supported', () => {
    for (const section of DEFERRED_SECTIONS) {
      expect(SUPPORTED_SECTIONS).not.toContain(section);
    }
  });

  it('rejects a step that names no supported kind', () => {
    const diagnostics = validateSpec({
      specVersion: '0.1',
      project: { name: 'p' },
      pipelines: {
        p: { trigger: { http: { method: 'post', path: '/p' } }, steps: [{ emit_if: {} }] },
      },
    });
    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.unsupportedStep);
  });

  it('accepts a step that names exactly one supported kind', () => {
    const diagnostics = validateSpec({
      specVersion: '0.1',
      project: { name: 'p' },
      pipelines: {
        p: {
          trigger: { http: { method: 'post', path: '/p' } },
          steps: [{ emit: { event: 'Answer' } }],
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('allows an llm-judge metric on an eval that is not gated in CI', () => {
    const diagnostics = validateSpec({
      specVersion: '0.1',
      project: { name: 'p' },
      evals: {
        quality: {
          target: 'pipeline:p',
          dataset: { source: 'file', uri: 'evals/q.jsonl' },
          metrics: [{ kind: 'llm-judge', rubric: 'Is it good?' }],
          gate: { ci: false, maxRegression: 0.1, samples: 3 },
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('attaches positions only when a document is supplied', () => {
    const parsed = checkSpecText(readFixture('invalid/unknown-key.spec.yaml'), {
      file: 'unknown-key.spec.yaml',
    });
    expect(parsed.diagnostics[0]?.line).toBe(6);

    const bare = validateSpec({ specVersion: '0.1', project: { name: 'p' }, modles: {} });
    expect(bare[0]?.line).toBeUndefined();
  });
});

describe('managed knowledge bases', () => {
  const base = {
    engine: 'aws-bedrock',
    dataSource: { kind: 's3', uri: 's3://docs-bucket/corpus' },
    chunking: { strategy: 'fixed', size: 512, overlap: 64 },
    embedModel: 'embed',
  } as const;

  function managed(overrides: Record<string, unknown> = {}, version = '0.12') {
    return {
      specVersion: version,
      project: { name: 'p' },
      knowledgeBases: { docs: base },
      retrievers: { docs: { knowledgeBase: 'docs', topK: 4 } },
      ...overrides,
    };
  }

  it('accepts a retriever bound to a managed knowledge base', () => {
    expect(validateSpec(managed())).toEqual([]);
  });

  it('refuses the section below spec 0.12 and names the version it needs', () => {
    const diagnostics = validateSpec(managed({}, '0.11'));
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['knowledgeBases']);
    expect(diagnostics[0]?.message).toContain("'knowledgeBases' requires specVersion 0.12");
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${KNOWLEDGE_BASE_MIN_VERSION}"`);
  });

  it('gates the retriever binding even when no section is declared', () => {
    // The section gate cannot see `retrievers[].knowledgeBase`, and a 0.11 document that
    // names one has no `source`, so without this rule it would validate and then index
    // nothing at build time.
    const diagnostics = validateSpec({
      specVersion: '0.11',
      project: { name: 'p' },
      retrievers: { docs: { knowledgeBase: 'docs', topK: 4 } },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.knowledgeBase']);
    expect(diagnostics[0]?.message).toContain(
      "'retrievers.docs.knowledgeBase' requires specVersion 0.12",
    );
  });

  it('refuses a retriever that declares a local pipeline beside a knowledge base', () => {
    for (const owned of ['source', 'chunking', 'embedModel', 'store', 'index']) {
      const value =
        owned === 'source'
          ? { kind: 'file', uri: './corpus' }
          : owned === 'chunking'
            ? { strategy: 'recursive', size: 512, overlap: 64 }
            : owned === 'embedModel'
              ? 'embed'
              : owned === 'store'
                ? 'vectors'
                : { metric: 'cosine' };
      const diagnostics = validateSpec({
        ...managed(),
        retrievers: { docs: { knowledgeBase: 'docs', topK: 4, [owned]: value } },
      });
      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.knowledgeBaseAmbiguous]);
      expect(paths(diagnostics)).toEqual(['retrievers.docs']);
      expect(diagnostics[0]?.message).toContain(`also declares '${owned}'`);
    }
  });

  it('refuses refresh on a managed retriever, because ingestion is the engineâ€™s', () => {
    const diagnostics = validateSpec({
      ...managed(),
      retrievers: { docs: { knowledgeBase: 'docs', topK: 4, refresh: { mode: 'full' } } },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.knowledgeBaseRefresh]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.refresh']);
    expect(diagnostics[0]?.hint).toContain('README names the ingestion command');
  });

  it('refuses a schedule on a managed retriever, so a clock cannot bypass the engine', () => {
    // Layer boundary: scheduling a managed ingestion is the engine's decision, not the
    // spec's, so 0.23 must not open this door. Exactly one diagnostic proves the schedule
    // gate is never reached for a managed binding.
    const diagnostics = validateSpec({
      ...managed(),
      retrievers: {
        docs: {
          knowledgeBase: 'docs',
          topK: 4,
          refresh: { mode: 'full', schedule: '0 3 * * *' },
        },
      },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.knowledgeBaseRefresh]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.refresh']);
  });

  it('allows filters on a managed retriever, which both engines evaluate natively', () => {
    const diagnostics = validateSpec({
      ...managed(),
      retrievers: {
        docs: {
          knowledgeBase: 'docs',
          topK: 4,
          filters: ['tenant = "acme"'],
        },
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it('refuses a binding that names a knowledge base the spec does not declare', () => {
    const diagnostics = validateSpec({
      ...managed(),
      retrievers: { docs: { knowledgeBase: 'missing', topK: 4 } },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.knowledgeBaseUnknown]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.knowledgeBase']);
    expect(diagnostics[0]?.hint).toContain('knowledgeBases.missing');
  });

  it('refuses a data source from the other cloud, naming the engine', () => {
    const diagnostics = validateSpec({
      ...managed(),
      knowledgeBases: { docs: { ...base, dataSource: { kind: 'gcs', uri: 'gs://b/c' } } },
    });
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.knowledgeBaseSource]);
    expect(paths(diagnostics)).toEqual(['knowledgeBases.docs.dataSource.kind']);
    expect(diagnostics[0]?.message).toContain("engine 'aws-bedrock'");
    expect(diagnostics[0]?.hint).toContain("reads 's3' only");
  });

  it('binds the vertex engine to a gcs source the same way', () => {
    expect(
      validateSpec({
        ...managed(),
        knowledgeBases: { docs: { ...base, engine: 'vertex-rag' } },
      }),
    ).toHaveLength(1);

    expect(
      validateSpec({
        ...managed(),
        knowledgeBases: {
          docs: { ...base, engine: 'vertex-rag', dataSource: { kind: 'gcs', uri: 'gs://b/c' } },
        },
      }),
    ).toEqual([]);
  });

  it('requires an arn when the vector store already exists', () => {
    const without = validateSpec({
      ...managed(),
      knowledgeBases: { docs: { ...base, vectorStore: { kind: 'existing' } } },
    });
    expect(codes(without)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(without)[0]).toContain('knowledgeBases.docs.vectorStore');

    const withArn = validateSpec({
      ...managed(),
      knowledgeBases: {
        docs: { ...base, vectorStore: { kind: 'existing', arn: 'arn:aws:opensearch:...' } },
      },
    });
    expect(withArn).toEqual([]);
  });

  it('still requires a source from a local retriever at 0.12', () => {
    const diagnostics = validateSpec({
      specVersion: '0.12',
      project: { name: 'p' },
      retrievers: { docs: { topK: 4 } },
    });
    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('retrievers.docs.source');
  });
});

describe('deployments', () => {
  /** A deployment the schema admits, so each test varies exactly one field. */
  const spec = (extra: Record<string, unknown> = {}) => ({
    specVersion: '0.2',
    project: { name: 'p' },
    deployments: { prod: { target: 'container', secrets: [], ...extra } },
  });

  /** A container deployment at a named version, so version-gated fields stay testable. */
  const at = (specVersion: string, extra: Record<string, unknown> = {}) => ({
    specVersion,
    project: { name: 'p' },
    deployments: { prod: { target: 'container', secrets: [], ...extra } },
  });

  it('accepts a scaling range whose floor sits at its ceiling', () => {
    const diagnostics = validateSpec(spec({ autoscale: { min: 2, max: 2, metric: 'cpu' } }));
    expect(diagnostics).toEqual([]);
  });

  it('refuses a scaling range whose floor sits above its ceiling', () => {
    const diagnostics = validateSpec(spec({ autoscale: { min: 10, max: 1, metric: 'cpu' } }));
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentAutoscaleRange]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.autoscale']);
  });

  it('accepts one env entry per distinct name', () => {
    const diagnostics = validateSpec(
      spec({
        env: [
          { name: 'A', value: '1' },
          { name: 'B', value: '2' },
        ],
      }),
    );
    expect(diagnostics).toEqual([]);
  });

  it('refuses two env entries sharing a name, naming the second', () => {
    const diagnostics = validateSpec(
      spec({
        env: [
          { name: 'A', value: '1' },
          { name: 'A', value: '2' },
        ],
      }),
    );
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentEnvDuplicate]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.env[1]']);
  });

  it('refuses an env entry that is both a literal and a secret reference', () => {
    const diagnostics = validateSpec(spec({ env: [{ name: 'TOKEN', value: 'x', secret: true }] }));
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentEnvValueAndSecret]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.env[0]']);
  });

  it('accepts a secret entry that carries no literal value', () => {
    const diagnostics = validateSpec(spec({ env: [{ name: 'TOKEN', secret: true }] }));
    expect(diagnostics).toEqual([]);
  });

  it('accepts an image on a 0.4 container deployment', () => {
    const diagnostics = validateSpec(
      at('0.4', { image: { registry: 'ghcr.io', name: 'acme/support-copilot' } }),
    );
    expect(diagnostics).toEqual([]);
  });

  it('refuses an image below spec 0.4 and names the version it needs', () => {
    const diagnostics = validateSpec(at('0.3', { image: { registry: 'ghcr.io', name: 'acme/p' } }));
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image']);
    expect(diagnostics[0]?.message).toContain("'deployments.prod.image' requires specVersion 0.4");
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${DEPLOYMENT_IMAGE_MIN_VERSION}"`);
  });

  it('refuses an image on a deployment whose target builds no image', () => {
    const diagnostics = validateSpec(
      at('0.4', { target: 'serverless', image: { registry: 'ghcr.io', name: 'acme/p' } }),
    );
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentImageWithoutContainer]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image']);
    expect(diagnostics[0]?.message).toContain("targets 'serverless'");
  });

  it('refuses an image name a registry would reject', () => {
    const diagnostics = validateSpec(at('0.4', { image: { registry: 'ghcr.io', name: 'Acme/P' } }));
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image.name']);
  });

  it('refuses a registry it cannot push to', () => {
    const diagnostics = validateSpec(at('0.4', { image: { registry: 'quay.io', name: 'acme/p' } }));
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image.registry']);
  });

  it('refuses a registry before the version that admits it', () => {
    const diagnostics = validateSpec(
      at('0.4', {
        image: {
          registry: 'docker.io',
          name: 'acme/p',
          usernameSecret: 'DOCKERHUB_USERNAME',
          tokenSecret: 'DOCKERHUB_TOKEN',
        },
      }),
    );
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image.registry']);
    expect(diagnostics[0]?.message).toContain('requires specVersion 0.16');
  });

  it('accepts a registry whose credential the document declares', () => {
    const diagnostics = validateSpec(
      at('0.16', {
        image: {
          registry: 'docker.io',
          name: 'acme/p',
          usernameSecret: 'DOCKERHUB_USERNAME',
          tokenSecret: 'DOCKERHUB_TOKEN',
        },
      }),
    );
    expect(diagnostics).toEqual([]);
  });

  it('refuses a registry whose credential the document does not declare', () => {
    const diagnostics = validateSpec(
      at('0.16', { image: { registry: 'docker.io', name: 'acme/p' } }),
    );
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentImageCredentials]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image']);
    expect(diagnostics[0]?.message).toContain('no `usernameSecret` or `tokenSecret`');
  });

  it('refuses a credential the registry does not read', () => {
    const diagnostics = validateSpec(
      at('0.4', {
        image: {
          registry: 'ghcr.io',
          name: 'acme/p',
          usernameSecret: 'DOCKERHUB_USERNAME',
          tokenSecret: 'DOCKERHUB_TOKEN',
        },
      }),
    );
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentImageCredentials]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image']);
    expect(diagnostics[0]?.message).toContain('which registry');
  });
});

/**
 * The two cloud registries, which differ from the others in a way a static enum would
 * hide: their host is not their identity. `aws.ecr` and `gcp.artifact-registry` are fixed
 * ids in the DSL, and the account, region and project decide which registry the workflow
 * actually pushes to. The gate therefore checks the fields, not just the id, and the
 * schema checks the shape of each one -- an account id that is not twelve digits would
 * derive a host nothing can resolve.
 */
describe('a cloud registry', () => {
  const at = (specVersion: string, extra: Record<string, unknown> = {}) => ({
    specVersion,
    project: { name: 'p' },
    deployments: { prod: { target: 'container', secrets: [], ...extra } },
  });
  const ECR = {
    registry: 'aws.ecr',
    name: 'acme/support-copilot',
    accountId: '123456789012',
    region: 'eu-west-1',
    roleArn: 'arn:aws:iam::123456789012:role/publisher',
  };
  const AR = {
    registry: 'gcp.artifact-registry',
    name: 'acme/support-copilot',
    project: 'acme-prod',
    region: 'europe-west1',
    workloadIdentityProvider:
      'projects/123456789/locations/global/workloadIdentityPools/gh/providers/main',
    serviceAccount: 'publisher@acme-prod.iam.gserviceaccount.com',
  };

  it('accepts an ECR image from spec 0.17', () => {
    expect(validateSpec(at('0.17', { image: ECR }))).toEqual([]);
  });

  it('tells a 0.16 document that ECR needs 0.17', () => {
    const diagnostics = validateSpec(at('0.16', { image: ECR }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image.registry']);
    expect(diagnostics[0]?.message).toContain("'deployments.prod.image.registry: aws.ecr'");
    expect(diagnostics[0]?.message).toContain('requires specVersion 0.17');
  });

  it('refuses an ECR image with no role to assume', () => {
    const { roleArn: _roleArn, ...withoutRole } = ECR;
    const diagnostics = validateSpec(at('0.17', { image: withoutRole }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentImageCredentials]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image']);
    expect(diagnostics[0]?.message).toContain('no `roleArn`');
    expect(diagnostics[0]?.hint).toContain('`accountId`, `region` and `roleArn`');
  });

  it('refuses a Google field on an ECR image', () => {
    const diagnostics = validateSpec(at('0.17', { image: { ...ECR, project: 'acme-prod' } }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentImageCredentials]);
    expect(diagnostics[0]?.message).toContain('`project`');
    expect(diagnostics[0]?.message).toContain('does not read');
  });

  it('refuses an Artifact Registry image before 0.18', () => {
    const diagnostics = validateSpec(at('0.17', { image: AR }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(diagnostics[0]?.message).toContain('requires specVersion 0.18');
  });

  it('accepts an Artifact Registry image from spec 0.18', () => {
    expect(validateSpec(at('0.18', { image: AR }))).toEqual([]);
  });

  it('refuses an Artifact Registry image with no service account', () => {
    const { serviceAccount: _serviceAccount, ...withoutAccount } = AR;
    const diagnostics = validateSpec(at('0.18', { image: withoutAccount }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentImageCredentials]);
    expect(diagnostics[0]?.message).toContain('no `serviceAccount`');
  });

  it('refuses an account id a host cannot be derived from', () => {
    const diagnostics = validateSpec(at('0.17', { image: { ...ECR, accountId: '1234' } }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image.accountId']);
  });

  it('refuses a role that is not an IAM role ARN', () => {
    const diagnostics = validateSpec(
      at('0.17', { image: { ...ECR, roleArn: 'arn:aws:iam::123456789012:user/publisher' } }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image.roleArn']);
  });

  it('refuses a Workload Identity provider that is not a full resource name', () => {
    const diagnostics = validateSpec(
      at('0.18', { image: { ...AR, workloadIdentityProvider: 'github' } }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.image.workloadIdentityProvider']);
  });
});

/**
 * The delivery placement: `profile` at the top level and `cloud`/`region`/`audit` on a
 * deployment, all of which arrived together in 0.25.
 *
 * The section gate covers `profile`; the three deployment keys are nested inside a section
 * that has existed since 0.2, so they need their own rule. Both are tested here because a
 * 0.24 customer migrating to a profile hits them in the same edit, and each must hear a
 * version and not a shape error it cannot act on.
 */
describe('the delivery placement', () => {
  /** A deployment the schema admits, so each test varies exactly one field. */
  function doc(
    specVersion: string,
    deployment: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      specVersion,
      project: { name: 'p' },
      deployments: { prod: { target: 'container', secrets: [], ...deployment } },
    };
  }

  it('accepts cloud, region and audit from spec 0.25', () => {
    expect(
      validateSpec(
        doc('0.25', { cloud: 'aws', region: 'eu-central-1', audit: { sink: 'cloudwatch' } }),
      ),
    ).toEqual([]);
  });

  it('tells a 0.24 document that a pinned cloud needs 0.25', () => {
    const diagnostics = validateSpec(doc('0.24', { cloud: 'aws' }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.cloud']);
    expect(diagnostics[0]?.message).toContain(
      "'deployments.prod.cloud' requires specVersion 0.25, but this specification declares version 0.24",
    );
    expect(diagnostics[0]?.hint).toContain('set specVersion: "0.25"');
  });

  it('refuses each placement key separately, so the fix names one key', () => {
    // One diagnostic per key rather than one per deployment: a spec that pins a region
    // and forgets the version should learn which line to touch, not that a deployment
    // is wrong somehow.
    const diagnostics = validateSpec(
      doc('0.24', {
        cloud: 'gcp',
        region: 'europe-west1',
        audit: { sink: 'gcs', retentionDays: 30 },
      }),
    );

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
    ]);
    expect(paths(diagnostics)).toEqual([
      'deployments.prod.cloud',
      'deployments.prod.region',
      'deployments.prod.audit',
    ]);
  });

  it('leaves a 0.24 document with no placement keys alone', () => {
    // The backward-compatibility promise: the keys were additive, so nothing a 0.24
    // document could already write changes meaning or starts failing.
    expect(validateSpec(doc('0.24'))).toEqual([]);
  });

  it('tells a 0.24 document that profile needs 0.25', () => {
    const diagnostics = validateSpec({
      specVersion: '0.24',
      profile: 'enterprise',
      project: { name: 'p' },
    });

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.notSupported);
    const diagnostic = diagnostics.find((entry) =>
      entry.message.startsWith("'profile' requires specVersion"),
    );
    expect(diagnostic?.path).toEqual(['profile']);
    expect(diagnostic?.message).toContain(
      "'profile' requires specVersion 0.25, but this specification declares version 0.24",
    );
  });
});

/**
 * The cluster placement, which arrived in 0.36.
 *
 * Two things are asserted here that no other test can see: the version rule names both
 * the target and the block separately (they are two different edits for the author), and
 * an Azure region name is admitted by the schema, whose `region` pattern is a shape check
 * only -- membership is `ir/region-target`'s job, against the regions each cloud actually
 * has.
 */
describe('the kubernetes placement', () => {
  function doc(
    specVersion: string,
    deployment: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      specVersion,
      project: { name: 'p' },
      deployments: { prod: { target: 'kubernetes', secrets: [], ...deployment } },
    };
  }

  it('accepts a cluster workload with its placement at 0.36', () => {
    expect(
      validateSpec(
        doc('0.36', {
          cloud: 'azure',
          region: 'uksouth',
          kubernetes: {
            namespace: 'claims-prod',
            ingress: { host: 'claims.example.com', className: 'nginx', tlsSecret: 'claims-tls' },
          },
        }),
      ),
    ).toEqual([]);
  });

  it('accepts the placement block alone, which is where the chart defaults come from', () => {
    expect(validateSpec(doc('0.36', { kubernetes: {} }))).toEqual([]);
  });

  it('accepts an Azure region spelling, leaving membership to the region gate', () => {
    // `uksouth` and `eastus2` are Azure's spellings; the AWS/GCP shape rejected both,
    // which meant an Azure customer could not pin the region the profile gate demands.
    expect(validateSpec(doc('0.36', { cloud: 'azure', region: 'uksouth' }))).toEqual([]);
    expect(validateSpec(doc('0.36', { cloud: 'azure', region: 'eastus2' }))).toEqual([]);
    expect(validateSpec(doc('0.36', { cloud: 'aws', region: 'eu-central-1' }))).toEqual([]);
  });

  it('accepts an Azure audit sink at 0.36', () => {
    expect(validateSpec(doc('0.36', { cloud: 'azure', audit: { sink: 'azure-monitor' } }))).toEqual(
      [],
    );
  });

  it('tells a 0.35 document that a cluster target needs 0.36', () => {
    const diagnostics = validateSpec(doc('0.35'));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.target']);
    expect(diagnostics[0]?.message).toContain(
      "'deployments.prod.target: kubernetes' requires specVersion 0.36",
    );
    expect(diagnostics[0]?.hint).toContain('set specVersion: "0.36"');
  });

  it('reports the placement block separately, because it is a different edit', () => {
    const diagnostics = validateSpec(doc('0.35', { kubernetes: { namespace: 'claims' } }));

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
    ]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.target', 'deployments.prod.kubernetes']);
    expect(diagnostics[1]?.message).toContain("'deployments.prod.kubernetes' requires specVersion");
  });

  it('leaves a 0.35 document with no cluster target alone', () => {
    expect(
      validateSpec({
        specVersion: '0.35',
        project: { name: 'p' },
        deployments: { prod: { target: 'container', secrets: [], cloud: 'aws' } },
      }),
    ).toEqual([]);
  });

  it('refuses an ingress with no class, which would route to a controller nobody named', () => {
    const diagnostics = validateSpec(
      doc('0.36', { kubernetes: { ingress: { host: 'claims.example.com' } } }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.kubernetes.ingress.className']);
  });

  it('refuses a namespace that is not a DNS label', () => {
    expect(codes(validateSpec(doc('0.36', { kubernetes: { namespace: 'Claims_Prod' } })))).toEqual([
      DIAGNOSTIC_CODES.schemaViolation,
    ]);
  });

  it('refuses an ingress host that is not a hostname', () => {
    expect(
      codes(
        validateSpec(
          doc('0.36', { kubernetes: { ingress: { host: 'claims', className: 'nginx' } } }),
        ),
      ),
    ).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
  });
});

/**
 * The delivery controls: the top-level `state` store, its `agents[].state` override, a
 * deployment's `identity`/`network`/`approvals` and a step's `requiresApproval`, all of
 * which arrived together in 0.26.
 *
 * The 0.26 fixture carries every control, so it is read back at 0.25 rather than rebuilt
 * here: one document proves each construct names its own version, and the fixture is the
 * same one the valid-fixture loop and the generators are asserted against. A customer
 * migrating hears one line per key instead of "a deployment is wrong".
 */
describe('the delivery controls', () => {
  /** The 0.26 fixture as a mutable value, so a test can change one thing about it. */
  function controls(): Record<string, unknown> {
    return structuredClone(
      checkSpecText(readFixture('valid/v26-controls.spec.yaml')).value as Record<string, unknown>,
    );
  }

  it('accepts every control from spec 0.26', () => {
    expect(validateSpec(controls())).toEqual([]);
  });

  it('tells a 0.25 document that each control needs 0.26', () => {
    const document = controls();
    document.specVersion = '0.25';

    const diagnostics = validateSpec(document);

    // `state` is refused by the section rule and the five nested controls by their own,
    // deployments before agents before pipelines. The exact sequence is the evidence that
    // no control hides behind another.
    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
    ]);
    expect(paths(diagnostics)).toEqual([
      'state',
      'deployments.prod.identity',
      'deployments.prod.network',
      'deployments.prod.approvals',
      'agents.claims_adjudicator.state',
      'pipelines.refund.steps[0].tool.requiresApproval',
    ]);
    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).toContain('but this specification declares version 0.25');
      expect(diagnostic.hint).toContain('set specVersion: "0.26"');
    }
  });

  it('leaves a 0.25 document that declares no control alone', () => {
    // The backward-compatibility promise: the controls are additive, so a 0.25 deployment
    // that names none of them validates exactly as it did before 0.26 existed.
    expect(
      validateSpec({
        specVersion: '0.25',
        project: { name: 'p' },
        deployments: { prod: { target: 'container', secrets: [] } },
      }),
    ).toEqual([]);
  });
});
/**
 * The batch surface: `trigger.manual` and `deployments[].pipeline`, which only make sense
 * together and only from spec 0.5.
 *
 * The two version cases are separate from the four shape cases because they are the
 * boundary the feature ships behind: a 0.4 document must hear "0.5" and not a
 * contradiction it has no way to fix. The schema cases pin the closure -- `manual` has one
 * legal value and a trigger names one kind -- because a trigger that meant both would have
 * two routes and one deployment.
 */
/**
 * `observability`: where traces go, declarable from spec 0.27.
 *
 * The cases below cover three distinct boundaries. The version boundary (a 0.26 document
 * must hear "0.27"), the schema's mutual requirement (`export: otlp` and `endpointEnv`
 * need each other, and neither may be declared alone), and the agent eval target, whose
 * version cannot live in the schema because an alternation has one version rather than
 * one per branch.
 */
describe('observability', () => {
  /** The 0.27 fixture as a mutable value, so a test can change one thing about it. */
  function doc(): Record<string, unknown> {
    return structuredClone(
      checkSpecText(readFixture('valid/v27-observability.spec.yaml')).value as Record<
        string,
        unknown
      >,
    );
  }

  it('accepts the export contract from spec 0.27', () => {
    expect(validateSpec(doc())).toEqual([]);
  });

  it('tells a 0.26 document that the section needs 0.27', () => {
    const document = doc();
    document.specVersion = '0.26';
    delete document.evals;

    const diagnostics = validateSpec(document);

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['observability']);
    expect(diagnostics[0]?.message).toContain('but this specification declares version 0.26');
    expect(diagnostics[0]?.hint).toContain('set specVersion: "0.27"');
  });

  it('tells a 0.26 document that an agent eval target needs 0.27', () => {
    const document = doc();
    document.specVersion = '0.26';
    delete document.observability;

    const diagnostics = validateSpec(document);

    // The eval names an agent, and the agent target arrived with 0.27. The rest of the
    // document is a valid 0.26 claim, so this is the only diagnostic.
    expect(paths(diagnostics)).toEqual(['evals.adjudicator_trajectory.target']);
    expect(diagnostics[0]?.message).toContain('names an agent, which requires specVersion 0.27');
    expect(diagnostics[0]?.hint).toContain('set specVersion: "0.27"');
    expect(diagnostics[0]?.hint).toContain('an eval that targets a pipeline is unchanged');
  });

  it('leaves a 0.26 document with a pipeline eval target alone', () => {
    // The other half of the widening: `pipeline:` targets are unchanged, so the new
    // alternation cannot retroactively refuse a document that already had one.
    const document = doc();
    document.specVersion = '0.26';
    delete document.observability;
    const evals = document.evals as Record<string, Record<string, unknown>>;
    const evaluated = evals.adjudicator_trajectory ?? {};
    evaluated.target = 'pipeline:refund';
    // A pipeline target carries no tool calls, so the trajectory metrics come off with it.
    evaluated.metrics = [{ kind: 'exact', field: 'text' }];
    evals.adjudicator_trajectory = evaluated;

    expect(validateSpec(document)).toEqual([]);
  });

  it('refuses an otlp export with no endpoint variable', () => {
    const document = doc();
    delete (document.observability as Record<string, unknown>).endpointEnv;

    const diagnostics = validateSpec(document);

    expect(diagnostics).toHaveLength(1);
    expect(paths(diagnostics)).toEqual(['observability.endpointEnv']);
  });

  it('refuses an endpoint variable with no export to send to', () => {
    const document = doc();
    delete (document.observability as Record<string, unknown>).export;

    const diagnostics = validateSpec(document);

    expect(diagnostics).toHaveLength(1);
    expect(paths(diagnostics)).toEqual(['observability.export']);
  });

  it('refuses an endpoint variable that holds an address instead of a name', () => {
    // Following `models.*.apiKeyEnv`: the spec carries the *name*, so the same document
    // moves between environments without edit. A URL here would be baked into the image.
    const document = doc();
    (document.observability as Record<string, unknown>).endpointEnv =
      'http://collector.internal:4317';

    const diagnostics = validateSpec(document);

    expect(diagnostics).toHaveLength(1);
    expect(paths(diagnostics)).toEqual(['observability.endpointEnv']);
  });

  it('accepts an in-process trace with no destination', () => {
    // `export: none` is the shape every pre-0.27 deployment already had, and it needs no
    // endpoint because there is nowhere to send a span.
    const document = doc();
    const observability = document.observability as Record<string, unknown>;
    observability.export = 'none';
    delete observability.endpointEnv;

    expect(validateSpec(document)).toEqual([]);
  });

  function doc41(): Record<string, unknown> {
    const document = doc();
    document.specVersion = '0.41';
    const deployments = document.deployments as Record<string, Record<string, unknown>>;
    const prod = deployments.prod;
    if (prod === undefined) throw new Error('the fixture has no prod deployment');
    prod.network = {
      ingress: 'internal',
      allowFrom: ['10.0.0.0/8'],
      egress: 'declared-only',
    };
    return document;
  }

  it('accepts the 0.41 OTLP transport fields', () => {
    const document = doc41();
    Object.assign(document.observability as Record<string, unknown>, {
      headersEnv: 'OTEL_EXPORTER_OTLP_HEADERS',
      signals: ['traces', 'metrics'],
      metricsEndpointEnv: 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
      metricsHeadersEnv: 'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
    });

    expect(validateSpec(document)).toEqual([]);
  });

  it('accepts a trace-only signal selection', () => {
    const document = doc41();
    (document.observability as Record<string, unknown>).signals = ['traces'];

    expect(validateSpec(document)).toEqual([]);
  });

  it('refuses the 0.41 transport fields below 0.41 with the version that needs them', () => {
    const document = doc41();
    document.specVersion = '0.40';
    Object.assign(document.observability as Record<string, unknown>, {
      headersEnv: 'OTEL_EXPORTER_OTLP_HEADERS',
      signals: ['traces'],
      metricsEndpointEnv: 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
      metricsHeadersEnv: 'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
    });

    const diagnostics = validateSpec(document);

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
    ]);
    expect(paths(diagnostics).sort()).toEqual([
      'observability.headersEnv',
      'observability.metricsEndpointEnv',
      'observability.metricsHeadersEnv',
      'observability.signals',
    ]);
    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).toContain('requires specVersion 0.41');
      expect(diagnostic.hint).toContain('set specVersion: "0.41"');
    }
  });

  it('refuses a transport env field that holds a value instead of a variable name', () => {
    const document = doc41();
    Object.assign(document.observability as Record<string, unknown>, {
      headersEnv: 'x-api-key=secret',
    });

    const diagnostics = validateSpec(document);

    expect(diagnostics).toHaveLength(1);
    expect(paths(diagnostics)).toEqual(['observability.headersEnv']);
  });

  it('refuses an empty, unknown or duplicated signal selection', () => {
    const cases: readonly [readonly string[], readonly string[]][] = [
      [[], ['observability.signals']],
      [['logs'], ['observability.signals[0]']],
      [['traces', 'traces'], ['observability.signals']],
    ];
    for (const [signals, expectedPaths] of cases) {
      const document = doc41();
      (document.observability as Record<string, unknown>).signals = signals;

      const diagnostics = validateSpec(document);

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
      expect(paths(diagnostics)).toEqual(expectedPaths);
    }
  });

  it('accepts the 0.41 content policy and archive declaration', () => {
    const document = doc41();
    Object.assign(document.observability as Record<string, unknown>, {
      content: 'redacted',
      contentMaxChars: 16000,
      archive: {
        kind: 's3',
        uriEnv: 'AID_TRACE_ARCHIVE_URI',
        sampleRate: 0.25,
        managed: true,
        retentionDays: 30,
      },
    });

    expect(validateSpec(document)).toEqual([]);
  });

  it('refuses content and archive fields below 0.41 with the version that needs them', () => {
    const document = doc41();
    document.specVersion = '0.40';
    Object.assign(document.observability as Record<string, unknown>, {
      content: 'redacted',
      contentMaxChars: 16000,
      archive: { kind: 'filesystem', uriEnv: 'AID_TRACE_ARCHIVE_URI' },
    });

    const diagnostics = validateSpec(document);

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
    ]);
    expect(paths(diagnostics).sort()).toEqual([
      'observability.archive',
      'observability.content',
      'observability.contentMaxChars',
    ]);
  });

  it('refuses malformed archive and content bounds', () => {
    const cases: readonly [Record<string, unknown>, readonly string[]][] = [
      [{ content: 'raw' }, ['observability.content']],
      [{ contentMaxChars: 0 }, ['observability.contentMaxChars']],
      [{ contentMaxChars: 64001 }, ['observability.contentMaxChars']],
      [
        { archive: { kind: 'ftp', uriEnv: 'AID_TRACE_ARCHIVE_URI' } },
        ['observability.archive.kind'],
      ],
      [
        { archive: { kind: 'filesystem', uriEnv: 'file:///tmp/traces' } },
        ['observability.archive.uriEnv'],
      ],
      [
        { archive: { kind: 'filesystem', uriEnv: 'AID_TRACE_ARCHIVE_URI', sampleRate: 0 } },
        ['observability.archive.sampleRate'],
      ],
      [
        { archive: { kind: 'filesystem', uriEnv: 'AID_TRACE_ARCHIVE_URI', retentionDays: 0 } },
        ['observability.archive.retentionDays'],
      ],
    ];
    for (const [fields, expectedPaths] of cases) {
      const document = doc41();
      Object.assign(document.observability as Record<string, unknown>, fields);

      const diagnostics = validateSpec(document);

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
      expect(paths(diagnostics)).toEqual(expectedPaths);
    }
  });
});

describe('the batch surface', () => {
  /** A document with one model and one prompt, so a pipeline can have a real step list. */
  function doc(
    specVersion: string,
    pipelines: Record<string, unknown>,
    deployments: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      specVersion,
      project: { name: 'jobs', namespace: 'aid.test.jobs', targets: ['py-fastapi'] },
      types: {
        Reply: { kind: 'struct', fields: { summary: { type: 'string', required: true } } },
      },
      models: {
        fast: { provider: 'fake', modelId: 'fake-deterministic-1', capabilities: ['json-schema'] },
      },
      prompts: {
        draft: {
          version: 1,
          model: 'fast',
          template: 'Summarise this ticket: {{ subject }}',
          variables: { subject: { type: 'string', required: true } },
          output: { kind: 'structured', schema: 'Reply' },
        },
      },
      pipelines,
      deployments,
    };
  }

  const STEPS = [
    { generate: { prompt: 'draft', input: { subject: '{{ event.subject }}' }, as: 'answer' } },
    { emit: { event: 'Reply' } },
  ];
  const MANUAL = { trigger: { manual: true }, steps: STEPS };
  const HTTP = { trigger: { http: { method: 'post', path: '/jobs/run' } }, steps: STEPS };
  const container = { target: 'container', secrets: [] };
  const batch = { target: 'batch', pipeline: 'brief', secrets: [] };

  it('accepts a manual pipeline run by a batch deployment', () => {
    expect(validateSpec(doc('0.5', { brief: MANUAL }, { nightly: batch }))).toEqual([]);
  });

  it('accepts an http pipeline and a route-serving deployment, unchanged', () => {
    expect(validateSpec(doc('0.5', { brief: HTTP }, { api: container }))).toEqual([]);
  });

  it('tells a 0.4 document to move to 0.5 before it uses the manual trigger', () => {
    const diagnostics = validateSpec(doc('0.4', { brief: MANUAL }, { api: container }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['pipelines.brief.trigger.manual']);
    expect(diagnostics[0]?.message).toContain(
      "'pipelines.brief.trigger.manual' requires specVersion 0.5",
    );
    expect(diagnostics[0]?.hint).toContain('a document with no manual pipeline is unchanged');
  });

  it('tells a 0.4 document to move to 0.5 before it binds a job', () => {
    const diagnostics = validateSpec(doc('0.4', { brief: HTTP }, { nightly: batch }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.nightly.pipeline']);
    expect(diagnostics[0]?.message).toContain(
      "'deployments.nightly.pipeline' requires specVersion 0.5",
    );
    expect(diagnostics[0]?.hint).toContain('a document that binds no job is unchanged');
  });

  it('refuses a pipeline on a deployment that serves routes', () => {
    const diagnostics = validateSpec(
      doc('0.5', { brief: MANUAL }, { api: { ...container, pipeline: 'brief' } }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.deploymentPipelineWithoutBatch]);
    expect(paths(diagnostics)).toEqual(['deployments.api.pipeline']);
    expect(diagnostics[0]?.message).toContain("targets 'container'");
    expect(diagnostics[0]?.hint).toContain('a route is selected by the request');
  });

  it('refuses a batch deployment that names no pipeline', () => {
    const diagnostics = validateSpec(
      doc('0.5', { brief: MANUAL }, { nightly: { target: 'batch', secrets: [] } }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.batchDeploymentWithoutPipeline]);
    expect(paths(diagnostics)).toEqual(['deployments.nightly']);
    expect(diagnostics[0]?.message).toContain('the job would run nothing');
  });

  it('refuses a batch deployment naming a pipeline the document lacks', () => {
    const diagnostics = validateSpec(
      doc('0.5', { brief: MANUAL }, { nightly: { ...batch, pipeline: 'digest' } }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.batchPipelineUnknown]);
    expect(paths(diagnostics)).toEqual(['deployments.nightly.pipeline']);
    expect(diagnostics[0]?.hint).toContain('declare `pipelines.digest`');
    expect(diagnostics[0]?.hint).toContain('brief');
  });

  it('refuses to run a pipeline that also declares a route', () => {
    const diagnostics = validateSpec(doc('0.5', { brief: HTTP }, { nightly: batch }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.batchPipelineNotManual]);
    expect(paths(diagnostics)).toEqual(['deployments.nightly.pipeline']);
    expect(diagnostics[0]?.hint).toContain("set `trigger: { manual: true }` on 'brief'");
  });

  it('closes trigger.manual to the literal true', () => {
    const diagnostics = validateSpec(
      doc('0.5', { brief: { trigger: { manual: false }, steps: STEPS } }, { nightly: batch }),
    );

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('pipelines.brief.trigger.manual');
  });

  it('refuses a trigger that is both http and manual', () => {
    const diagnostics = validateSpec(
      doc(
        '0.5',
        { brief: { trigger: { ...HTTP.trigger, manual: true }, steps: STEPS } },
        { nightly: batch },
      ),
    );

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('pipelines.brief.trigger');
  });
});

describe('the decisions section', () => {
  function doc(decisions: Record<string, unknown>, specVersion = '0.6'): Record<string, unknown> {
    return { specVersion, project: { name: 'gate' }, decisions };
  }

  const choice = {
    provider: 'typesafe',
    model: 'jev-1.14.0',
    type: 'choice',
    instructions: 'Which queue should handle this ticket',
    criteria: { billing: 'Money movement', technical: 'A bug report' },
  };
  const score = {
    provider: 'typesafe',
    model: 'jev-1.14.0',
    type: 'score',
    instructions: 'How urgent is this ticket',
    criteria: ['low', 'medium', 'high'],
  };
  const noul = {
    provider: 'typesafe',
    model: 'jev-1.14.0',
    type: 'noul',
    instructions: 'The message conveys urgency',
  };

  it('accepts all three question shapes', () => {
    expect(validateSpec(doc({ triage: choice, urgency: score, is_urgent: noul }))).toEqual([]);
  });

  it('accepts a declared failure posture and a description', () => {
    expect(
      validateSpec(doc({ is_urgent: { ...noul, onError: 'allow', description: 'Advisory only' } })),
    ).toEqual([]);
  });

  it('tells a 0.5 document to move to 0.6 before it declares a decision', () => {
    const diagnostics = validateSpec(doc({ triage: choice }, '0.5'));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['decisions']);
    expect(diagnostics[0]?.message).toContain("'decisions' requires specVersion 0.6");
  });

  it('closes the provider to the served decision vendors', () => {
    const diagnostics = validateSpec(doc({ triage: { ...choice, provider: 'jev' } }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['decisions.triage.provider']);
  });

  it('accepts the OpenAI and Gemini decision providers from spec 0.42', () => {
    expect(
      validateSpec(
        doc(
          {
            triage: { ...choice, provider: 'openai', model: 'gpt-6-luna' },
            urgency: { ...score, provider: 'gemini', model: 'gemini-decision-2' },
          },
          '0.42',
        ),
      ),
    ).toEqual([]);
  });

  it('refuses the OpenAI and Gemini decision providers below spec 0.42', () => {
    const diagnostics = validateSpec(
      doc(
        {
          triage: { ...choice, provider: 'openai', model: 'gpt-6-luna' },
          urgency: { ...score, provider: 'gemini', model: 'gemini-decision-2' },
        },
        '0.41',
      ),
    );

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
    ]);
    expect(paths(diagnostics)).toEqual(['decisions.triage.provider', 'decisions.urgency.provider']);
    expect(diagnostics[0]?.message).toContain('requires specVersion 0.42');
  });

  it('refuses criteria on a noul question, which has nothing to choose between', () => {
    const diagnostics = validateSpec(doc({ is_urgent: { ...noul, criteria: ['urgent'] } }));

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('decisions.is_urgent');
  });

  it('refuses a choice question without criteria', () => {
    const withoutCriteria: Record<string, unknown> = { ...choice };
    delete withoutCriteria.criteria;
    const diagnostics = validateSpec(doc({ triage: withoutCriteria }));

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('decisions.triage.criteria');
  });

  it('refuses a choice whose criteria are an ordered list rather than a label map', () => {
    const diagnostics = validateSpec(
      doc({ triage: { ...choice, criteria: ['billing', 'technical'] } }),
    );

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('decisions.triage.criteria');
  });

  it('refuses a score question with fewer than two levels', () => {
    const diagnostics = validateSpec(doc({ urgency: { ...score, criteria: ['high'] } }));

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('decisions.urgency.criteria');
  });

  it('refuses a score question with more than ten levels', () => {
    const diagnostics = validateSpec(
      doc({ urgency: { ...score, criteria: Array.from({ length: 11 }, (_, i) => `level-${i}`) } }),
    );

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('decisions.urgency.criteria');
  });

  it('refuses a blank instruction, which is not a question', () => {
    const diagnostics = validateSpec(doc({ is_urgent: { ...noul, instructions: '' } }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    expect(paths(diagnostics)).toEqual(['decisions.is_urgent.instructions']);
  });

  it('keeps a moving alias legal here; only an eval reference refuses one', () => {
    // The refusal belongs at the reference site (`evals[].scorer`), not in the
    // declaration: interactive routing may deliberately want the newest Jev.
    expect(validateSpec(doc({ triage: { ...choice, model: 'jev-latest' } }))).toEqual([]);
  });
});

/** Renders the message alone, so a failure diff stays readable. */
function formatDiagnosticLine(diagnostic: Diagnostic): string {
  return `${formatPath(diagnostic.path)}:${diagnostic.code}: ${diagnostic.message}`;
}

describe('managed agent runtimes', () => {
  const ANSWER_PIPELINE = {
    trigger: { http: { method: 'post', path: '/answer' } },
    steps: [{ generate: { prompt: 'answer', as: 'reply' } }],
  };

  function runtimeDoc(
    runtime: Record<string, unknown> = { platform: 'aws-agentcore' },
    version = '0.13',
    deployment: Record<string, unknown> = {},
    extra: {
      deployments?: Record<string, Record<string, unknown>>;
      pipelines?: Record<string, unknown>;
    } = {},
  ) {
    return {
      specVersion: version,
      project: { name: 'p' },
      models: {
        small: { provider: 'openai', modelId: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY' },
      },
      prompts: {
        answer: {
          version: 1,
          model: 'small',
          template: 'Answer the request.',
          output: { kind: 'text' },
        },
      },
      deployments: {
        api: { target: 'container', secrets: [], runtime, ...deployment },
        ...extra.deployments,
      },
      pipelines: extra.pipelines ?? { answer: ANSWER_PIPELINE },
    };
  }

  it('accepts a container deployment on a managed runtime at 0.13', () => {
    expect(validateSpec(runtimeDoc())).toEqual([]);
  });

  it('refuses the destination below spec 0.13 and names the version it needs', () => {
    const diagnostics = validateSpec(runtimeDoc(undefined, '0.12'));
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.api.runtime']);
    expect(diagnostics[0]?.message).toContain("'deployments.api.runtime' requires specVersion");
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${RUNTIME_MIN_VERSION}"`);
  });

  it('refuses a runtime on a target the platform cannot address', () => {
    for (const target of ['serverless', 'edge']) {
      const diagnostics = validateSpec(runtimeDoc(undefined, '0.13', { target }));
      expect(codes(diagnostics), target).toEqual([DIAGNOSTIC_CODES.runtimeWithoutContainer]);
      expect(paths(diagnostics)).toEqual(['deployments.api.runtime']);
      expect(diagnostics[0]?.message).toContain(`targets '${target}'`);
    }
  });

  it('refuses two platforms in one root, because the root has one provider set', () => {
    const diagnostics = validateSpec(
      runtimeDoc(
        undefined,
        '0.13',
        {},
        {
          deployments: {
            worker: {
              target: 'container',
              secrets: [],
              runtime: { platform: 'gcp-agent-platform' },
            },
          },
        },
      ),
    );
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.runtimePlatformConflict]);
    expect(paths(diagnostics)).toEqual(['deployments.worker.runtime.platform']);
    expect(diagnostics[0]?.hint).toContain("use 'aws-agentcore' on both");
  });

  it('accepts the longest session AgentCore runs, and refuses one minute more', () => {
    const at = (ttlMinutes: number) =>
      validateSpec(runtimeDoc({ platform: 'aws-agentcore', session: { ttlMinutes } }));
    expect(at(480)).toEqual([]);
    const diagnostics = at(481);
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.runtimeSessionTtl]);
    expect(paths(diagnostics)).toEqual(['deployments.api.runtime.session.ttlMinutes']);
    expect(diagnostics[0]?.message).toContain('481-minute session');
  });

  it('accepts managed memory on GCP, where the engine carries a Memory Bank', () => {
    expect(
      validateSpec(
        runtimeDoc({ platform: 'gcp-agent-platform', memory: { shortTerm: true } }, '0.24'),
      ),
    ).toEqual([]);
  });

  it('allows memory on AgentCore, where the module creates the bank', () => {
    expect(
      validateSpec(runtimeDoc({ platform: 'aws-agentcore', memory: { shortTerm: true } })),
    ).toEqual([]);
  });

  it('refuses a PORT the Dockerfile does not listen on', () => {
    const diagnostics = validateSpec(
      runtimeDoc(undefined, '0.13', {
        env: [{ name: 'PORT', secret: false, value: '9000' }],
      }),
    );
    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.runtimePort]);
    expect(paths(diagnostics)).toEqual(['deployments.api.runtime']);
    expect(diagnostics[0]?.message).toContain('PORT=9000');
  });

  it('accepts PORT=8080, because that is the port the contract calls', () => {
    const spec = runtimeDoc(undefined, '0.13', {
      env: [{ name: 'PORT', secret: false, value: '8080' }],
    });
    expect(validateSpec(spec)).toEqual([]);
  });

  it('needs exactly one HTTP-triggered pipeline for the invocation route', () => {
    const zero = validateSpec(
      runtimeDoc(
        undefined,
        '0.13',
        {},
        {
          pipelines: {
            answer: {
              trigger: { manual: true },
              steps: [{ generate: { prompt: 'answer', as: 'reply' } }],
            },
          },
        },
      ),
    );
    expect(codes(zero)).toEqual([DIAGNOSTIC_CODES.runtimeInvocationRoutes]);
    expect(zero[0]?.message).toContain('declares 0 HTTP-triggered pipelines');

    const many = validateSpec(
      runtimeDoc(
        undefined,
        '0.13',
        {},
        {
          pipelines: {
            answer: ANSWER_PIPELINE,
            other: {
              trigger: { http: { method: 'get', path: '/other' } },
              steps: [{ generate: { prompt: 'answer', as: 'reply' } }],
            },
          },
        },
      ),
    );
    expect(codes(many)).toEqual([DIAGNOSTIC_CODES.runtimeInvocationRoutes]);
    expect(many[0]?.message).toContain('declares 2 HTTP-triggered pipelines');
    expect(many[0]?.hint).toContain('answer, other');
  });
});

describe('incremental retrieval', () => {
  const doc = (specVersion: string) => ({
    specVersion,
    project: { name: 'p' },
    models: { embed: { provider: 'fake', modelId: 'e', capabilities: ['embeddings'] } },
    stores: { docs: { kind: 'memory', dimensions: 8 } },
    retrievers: {
      docs: {
        source: { kind: 'file', uri: './docs' },
        chunking: { strategy: 'recursive', size: 512, overlap: 64 },
        embedModel: 'embed',
        store: 'docs',
        index: { metric: 'cosine' },
        topK: 4,
        refresh: { mode: 'incremental' },
      },
    },
  });

  it('accepts the mode from spec 0.19', () => {
    expect(validateSpec(doc('0.19'))).toEqual([]);
  });

  it('refuses the mode below 0.19 and names the version it needs', () => {
    const diagnostics = validateSpec(doc('0.18'));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.refresh.mode']);
    expect(diagnostics[0]?.message).toContain(
      "'retrievers.docs.refresh.mode: incremental' requires specVersion 0.19",
    );
    expect(diagnostics[0]?.hint).toContain(
      `set specVersion: "${RETRIEVAL_INCREMENTAL_MIN_VERSION}"`,
    );
  });

  it('still refuses a schedule at 0.19, below the version that implements it', () => {
    // Incremental mode shipped at 0.19 and scheduling at 0.23, so the older gate must not
    // take the newer construct with it: a 0.19 document names the version it needs.
    const withSchedule = doc('0.19');
    withSchedule.retrievers.docs.refresh = {
      mode: 'incremental',
      schedule: '0 * * * *',
    } as typeof withSchedule.retrievers.docs.refresh;

    const diagnostics = validateSpec(withSchedule);

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.refresh.schedule']);
  });
});

describe('refresh schedules', () => {
  const STEPS = [
    { generate: { prompt: 'draft', input: { subject: '{{ event.subject }}' }, as: 'answer' } },
    { emit: { event: 'Reply' } },
  ];
  const NIGHTLY = { target: 'batch', pipeline: 'ingest', secrets: [] };
  const CONTAINER = { target: 'container', secrets: [] };

  function doc(
    specVersion: string,
    {
      schedule = '0 3 * * *',
      deployments = { nightly: NIGHTLY },
    }: { schedule?: string; deployments?: Record<string, unknown> } = {},
  ) {
    return {
      specVersion,
      project: { name: 'p' },
      types: {
        Reply: { kind: 'struct', fields: { summary: { type: 'string', required: true } } },
      },
      models: {
        embed: { provider: 'fake', modelId: 'e', capabilities: ['embeddings'] },
        fast: {
          provider: 'fake',
          modelId: 'fake-deterministic-1',
          capabilities: ['json-schema'],
        },
      },
      prompts: {
        draft: {
          version: 1,
          model: 'fast',
          template: 'Summarise this ticket: {{ subject }}',
          variables: { subject: { type: 'string', required: true } },
          output: { kind: 'structured', schema: 'Reply' },
        },
      },
      stores: { docs: { kind: 'memory', dimensions: 8 } },
      retrievers: {
        docs: {
          source: { kind: 'file', uri: './docs' },
          chunking: { strategy: 'recursive', size: 512, overlap: 64 },
          embedModel: 'embed',
          store: 'docs',
          index: { metric: 'cosine' },
          topK: 4,
          refresh: { mode: 'full', schedule },
        },
      },
      pipelines: { ingest: { trigger: { manual: true }, steps: STEPS } },
      deployments,
    };
  }

  it('accepts a UTC cron at 0.23, with a batch deployment to trigger', () => {
    expect(validateSpec(doc('0.23'))).toEqual([]);
  });

  it('accepts the whole five-field grammar the docs promise', () => {
    for (const schedule of ['*/15 * * * *', '30 9 * * 1-5', '0 0 1,15 * *']) {
      expect(validateSpec(doc('0.23', { schedule })), schedule).toEqual([]);
    }
  });

  it('refuses a schedule below 0.23 and names the version it needs', () => {
    const diagnostics = validateSpec(doc('0.22'));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.refresh.schedule']);
    expect(diagnostics[0]?.message).toContain(
      "'retrievers.docs.refresh.schedule' requires specVersion 0.23",
    );
    expect(diagnostics[0]?.hint).toContain('set specVersion: "0.23"');
  });

  it('refuses an expression the providers would read differently, naming the field', () => {
    const diagnostics = validateSpec(doc('0.23', { schedule: '0 0 3 * * 2027' }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.invalidValue]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.refresh.schedule']);
    expect(diagnostics[0]?.message).toContain('five-field UTC cron expression');
    expect(diagnostics[0]?.message).toContain('6 fields');
    expect(diagnostics[0]?.hint).toContain(CRON_FIELD_LIST);
  });

  it('refuses a schedule no deployment would run', () => {
    // A scheduler with nothing to submit to fires at a job that does not exist, which is
    // the silent no-op this construct exists to avoid.
    const diagnostics = validateSpec(doc('0.23', { deployments: { api: CONTAINER } }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.invalidValue]);
    expect(paths(diagnostics)).toEqual(['retrievers.docs.refresh.schedule']);
    expect(diagnostics[0]?.message).toContain('needs a `target: batch` deployment');
    expect(diagnostics[0]?.hint).toContain('add a `deployments.<id>` with `target: batch`');
  });

  it('reports the version and the unreadable expression in one pass', () => {
    const diagnostics = validateSpec(doc('0.22', { schedule: '@daily' }));

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.invalidValue,
    ]);
  });
});

describe('managed MCP gateways', () => {
  const GATEWAY = {
    authorizer: {
      kind: 'jwt',
      discoveryUrl: 'https://issuer.example.com/.well-known/openid-configuration',
      audience: ['aid-gateway'],
    },
    targets: [
      { name: 'orders', kind: 'openApiSchema', openApiSchema: { uri: 's3://acme/orders.json' } },
      { name: 'search', kind: 'mcpServer', mcpServer: { endpoint: 'https://mcp.example.com/mcp' } },
    ],
  };
  const ASK = [{ generate: { prompt: 'draft', as: 'answer' } }];
  const RUNTIME = {
    api: {
      target: 'container',
      secrets: [],
      runtime: { platform: 'aws-agentcore', gateway: 'tools' },
    },
  };

  function doc(
    specVersion: string,
    {
      gateway = true,
      gatewayBody = GATEWAY as Record<string, unknown>,
      deployments = RUNTIME as Record<string, unknown> | null,
    }: {
      gateway?: boolean;
      gatewayBody?: Record<string, unknown>;
      deployments?: Record<string, unknown> | null;
    } = {},
  ) {
    return {
      specVersion,
      project: { name: 'p' },
      models: {
        fast: {
          provider: 'fake',
          modelId: 'fake-deterministic-1',
          capabilities: ['json-schema'],
        },
      },
      prompts: {
        draft: {
          version: 1,
          model: 'fast',
          template: 'Answer the request.',
          output: { kind: 'text' },
        },
      },
      ...(gateway ? { gateways: { tools: gatewayBody } } : {}),
      pipelines: { ask: { trigger: { http: { method: 'post', path: '/ask' } }, steps: ASK } },
      ...(deployments === null ? {} : { deployments }),
    };
  }

  it('accepts a gateway a runtime reaches at 0.24', () => {
    expect(validateSpec(doc('0.24'))).toEqual([]);
  });

  it('refuses a bucket owner beside an inline schema', () => {
    // `bucketOwnerAccountId` qualifies an `s3://` bucket. With `inline` there is no bucket,
    // so the account id could only be dropped on the floor; refuse the combination instead.
    const diagnostics = validateSpec(
      doc('0.24', {
        gatewayBody: {
          ...GATEWAY,
          targets: [
            {
              name: 'orders',
              kind: 'openApiSchema',
              openApiSchema: {
                inline: '{"openapi":"3.0.0"}',
                bucketOwnerAccountId: '123456789012',
              },
            },
          ],
        },
        deployments: null,
      }),
    );

    const reported = paths(diagnostics);

    // Ajv reports each failing `oneOf` branch as well as the branch itself, so only the
    // account-id path is asserted: it is the one that names the field that would vanish.
    expect(codes(diagnostics).every((code) => code === DIAGNOSTIC_CODES.schemaViolation)).toBe(
      true,
    );
    expect(reported).toContain('gateways.tools.targets[0].openApiSchema.bucketOwnerAccountId');
  });

  it('refuses the section below 0.24 and names the version it needs', () => {
    const diagnostics = validateSpec(doc('0.23', { deployments: null }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['gateways']);
    expect(diagnostics[0]?.message).toContain("'gateways' requires specVersion 0.24");
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${GATEWAY_MIN_VERSION}"`);
  });

  it('gates the runtime reference even when no section is declared', () => {
    // The section gate cannot see `deployments[].runtime.gateway`, and a 0.23 document that
    // names one would otherwise deploy a runtime whose environment names a gateway nothing
    // creates.
    const diagnostics = validateSpec(doc('0.23', { gateway: false }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.api.runtime.gateway']);
    expect(diagnostics[0]?.message).toContain(
      "'deployments.api.runtime.gateway' requires specVersion 0.24",
    );
    expect(diagnostics[0]?.hint).toContain(`set specVersion: "${GATEWAY_MIN_VERSION}"`);
  });

  it('reports the section once when a below-version document declares both', () => {
    const diagnostics = validateSpec(doc('0.23'));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['gateways']);
  });

  it('still reports a duplicate target name below 0.24', () => {
    // Grammar and shape checks are siblings of the version branch, so one pass tells the
    // author everything a bump would not fix.
    const diagnostics = validateSpec(
      doc('0.23', {
        gatewayBody: {
          ...GATEWAY,
          targets: [
            { name: 'orders', kind: 'mcpServer', mcpServer: { endpoint: 'https://a.example.com' } },
            { name: 'orders', kind: 'mcpServer', mcpServer: { endpoint: 'https://b.example.com' } },
          ],
        },
        deployments: null,
      }),
    );

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.invalidValue,
    ]);
    expect(paths(diagnostics)).toEqual(['gateways', 'gateways.tools.targets']);
    expect(diagnostics[1]?.message).toContain("target name 'orders' more than once");
  });

  it('refuses a gateway beside a Google-platform runtime, naming the cloud', () => {
    const diagnostics = validateSpec(
      doc('0.24', {
        deployments: {
          api: { target: 'container', secrets: [], runtime: { platform: 'gcp-agent-platform' } },
        },
      }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayOnGcp]);
    expect(paths(diagnostics)).toEqual(['gateways']);
    expect(diagnostics[0]?.message).toContain("'gcp-agent-platform', which is Google Cloud");
    expect(diagnostics[0]?.hint).toContain('no Google Cloud counterpart');
  });

  it('does not blame an unrelated Google-platform runtime for the gateway', () => {
    // A mixed document is refused on its own `runtime-platform-conflict` grounds, so what
    // matters here is only that the gateway section is not named as the reason: `gcpSvc`
    // names no gateway and has nothing to do with one.
    const diagnostics = validateSpec(
      doc('0.24', {
        deployments: {
          ...RUNTIME,
          gcpSvc: { target: 'container', secrets: [], runtime: { platform: 'gcp-agent-platform' } },
        },
      }),
    );

    expect(codes(diagnostics)).not.toContain(DIAGNOSTIC_CODES.gatewayOnGcp);
  });

  it('refuses a runtime that reaches a gateway from the Google platform', () => {
    const diagnostics = validateSpec(
      doc('0.24', {
        gateway: false,
        deployments: {
          api: {
            target: 'container',
            secrets: [],
            runtime: { platform: 'gcp-agent-platform', gateway: 'tools' },
          },
        },
      }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayOnPlatform]);
    expect(paths(diagnostics)).toEqual(['deployments.api.runtime.gateway']);
    expect(diagnostics[0]?.message).toContain("reaches a gateway from 'gcp-agent-platform'");
  });

  it('refuses a runtime naming a gateway this document does not declare', () => {
    const diagnostics = validateSpec(
      doc('0.24', {
        deployments: {
          api: {
            target: 'container',
            secrets: [],
            runtime: { platform: 'aws-agentcore', gateway: 'missing' },
          },
        },
      }),
    );

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayUnknown]);
    expect(paths(diagnostics)).toEqual(['deployments.api.runtime.gateway']);
    expect(diagnostics[0]?.message).toContain("reaches gateway 'missing'");
    expect(diagnostics[0]?.hint).toContain('gateways.missing');
    expect(diagnostics[0]?.hint).toContain('tools');
  });

  it('refuses an NONE or AUTHENTICATE_ONLY authorizer the schema does not carry', () => {
    for (const kind of ['none', 'authenticate_only']) {
      const diagnostics = validateSpec(
        doc('0.24', { gatewayBody: { ...GATEWAY, authorizer: { kind } }, deployments: null }),
      );

      expect(codes(diagnostics), kind).toContain(DIAGNOSTIC_CODES.schemaViolation);
      expect(paths(diagnostics), kind).toContain('gateways.tools.authorizer.kind');
    }
  });

  it('refuses a target that names both source configurations', () => {
    const diagnostics = validateSpec(
      doc('0.24', {
        gatewayBody: {
          ...GATEWAY,
          targets: [
            {
              name: 'both',
              kind: 'mcpServer',
              mcpServer: { endpoint: 'https://mcp.example.com/mcp' },
              openApiSchema: { uri: 's3://acme/orders.json' },
            },
          ],
        },
        deployments: null,
      }),
    );

    expect(codes(diagnostics)).toContain(DIAGNOSTIC_CODES.schemaViolation);
    expect(paths(diagnostics)).toContain('gateways.tools.targets[0].openApiSchema');
  });

  describe('Cedar policy engine', () => {
    const ENGINE = {
      policies: [
        {
          name: 'RefundLimit',
          description: 'Refunds above 1000 need a human',
          statement:
            'permit(principal, action == AgentCore::Action::"orders___refund", resource == AgentCore::Gateway::"{{gatewayArn}}");',
        },
      ],
    };

    function policyDoc(engine: Record<string, unknown>, specVersion = '0.40') {
      return doc(specVersion, {
        gatewayBody: { ...GATEWAY, policyEngine: engine },
        deployments: null,
      });
    }

    it('accepts a policy engine at 0.40 with the mode and validation mode defaulted', () => {
      expect(validateSpec(policyDoc(ENGINE))).toEqual([]);
      expect(
        validateSpec(
          policyDoc({ ...ENGINE, mode: 'enforce', validationMode: 'ignore-all-findings' }),
        ),
      ).toEqual([]);
    });

    it('refuses a policy engine below 0.40 and names the version it needs', () => {
      const diagnostics = validateSpec(policyDoc(ENGINE, '0.39'));

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
      expect(paths(diagnostics)).toEqual(['gateways.tools.policyEngine']);
      expect(diagnostics[0]?.message).toContain(
        `'gateways.tools.policyEngine' requires specVersion ${GATEWAY_POLICY_ENGINE_MIN_VERSION}`,
      );
      expect(diagnostics[0]?.hint).toContain(
        `set specVersion: "${GATEWAY_POLICY_ENGINE_MIN_VERSION}"`,
      );
    });

    it('reports the section once when a pre-0.24 document declares both', () => {
      const diagnostics = validateSpec(policyDoc(ENGINE, '0.23'));

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
      expect(paths(diagnostics)).toEqual(['gateways']);
    });

    it('refuses a policy engine with no policies or an empty policy list', () => {
      for (const engine of [{}, { policies: [] }]) {
        const diagnostics = validateSpec(policyDoc(engine));

        expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayPolicyEngineEmpty]);
        expect(paths(diagnostics)).toEqual(['gateways.tools.policyEngine']);
      }
    });

    it('refuses a mode outside the enforcement vocabulary by name', () => {
      const diagnostics = validateSpec(policyDoc({ ...ENGINE, mode: 'dry-run' }));

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayPolicyMode]);
      expect(paths(diagnostics)).toEqual(['gateways.tools.policyEngine.mode']);
    });

    it('refuses a validation mode outside the vocabulary by name', () => {
      const diagnostics = validateSpec(policyDoc({ ...ENGINE, validationMode: 'warn' }));

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayPolicyValidationMode]);
      expect(paths(diagnostics)).toEqual(['gateways.tools.policyEngine.validationMode']);
    });

    it('accepts a PascalCase policy name and refuses one the platform would reject', () => {
      for (const name of ['bad-name', '9Refund', 'R'.repeat(49)]) {
        const diagnostics = validateSpec(
          policyDoc({ policies: [{ name, statement: 'permit(principal, action, resource);' }] }),
        );

        expect(codes(diagnostics), name).toEqual([DIAGNOSTIC_CODES.gatewayPolicyName]);
        expect(paths(diagnostics), name).toEqual(['gateways.tools.policyEngine.policies[0].name']);
      }
    });

    it('refuses two policies that share a name', () => {
      const policy = { name: 'RefundLimit', statement: 'permit(principal, action, resource);' };
      const diagnostics = validateSpec(policyDoc({ policies: [policy, policy] }));

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayPolicyDuplicate]);
      expect(paths(diagnostics)).toEqual(['gateways.tools.policyEngine.policies[1].name']);
    });

    it('refuses a statement that uses a placeholder the emitter cannot resolve', () => {
      const diagnostics = validateSpec(
        policyDoc({
          policies: [
            {
              name: 'RefundLimit',
              statement:
                'permit(principal, action, resource == AgentCore::Gateway::"{{gatewayArn}}" && context.account == "{{accountId}}");',
            },
          ],
        }),
      );

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayPolicyPlaceholder]);
      expect(paths(diagnostics)).toEqual(['gateways.tools.policyEngine.policies[0].statement']);
      expect(diagnostics[0]?.message).toContain("'{{accountId}}'");
    });

    it('refuses an unbalanced placeholder wrapper in a statement', () => {
      const diagnostics = validateSpec(
        policyDoc({
          policies: [
            {
              name: 'RefundLimit',
              statement:
                'permit(principal, action, resource == AgentCore::Gateway::"{{gatewayArn}");',
            },
          ],
        }),
      );

      expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.gatewayPolicyPlaceholder]);
      expect(diagnostics[0]?.message).toContain('unbalanced');
    });

    it('accepts a statement with repeated gatewayArn placeholders and none at all', () => {
      expect(
        validateSpec(
          policyDoc({
            policies: [
              {
                name: 'Scoped',
                statement:
                  'permit(principal, action, resource == AgentCore::Gateway::"{{gatewayArn}}") when { resource == AgentCore::Gateway::"{{gatewayArn}}" };',
              },
              { name: 'Unscoped', statement: 'forbid(principal, action, resource);' },
            ],
          }),
        ),
      ).toEqual([]);
    });
  });
});

/**
 * The reachability vocabulary, which arrived in 0.37.
 *
 * The rule is two-directional on purpose. Below 0.37 the document cannot write `ingress`,
 * and above it the retired flag is refused: a version is the only thing a document carries
 * that says which vocabulary its author was writing against, so a 0.36 spec keeps the
 * meaning 0.36 offered and a 0.37 spec cannot silently keep a key that no longer decides
 * anything.
 */
describe('the reachability vocabulary', () => {
  function doc(
    specVersion: string,
    network: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      specVersion,
      project: { name: 'p' },
      deployments: { prod: { target: 'container', secrets: [], cloud: 'aws', network } },
    };
  }

  it('accepts an internal ingress and its networks at 0.37', () => {
    expect(validateSpec(doc('0.37', { ingress: 'internal', allowFrom: ['10.0.0.0/8'] }))).toEqual(
      [],
    );
  });

  it('accepts a public ingress with no networks named at 0.37', () => {
    expect(validateSpec(doc('0.37', { ingress: 'public' }))).toEqual([]);
  });

  it('accepts the egress declaration alongside a placement', () => {
    expect(validateSpec(doc('0.37', { egress: 'declared-only', ingress: 'public' }))).toEqual([]);
  });

  it('tells a 0.36 document that the ingress key needs 0.37', () => {
    const diagnostics = validateSpec(doc('0.36', { ingress: 'internal' }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.network.ingress']);
    expect(diagnostics[0]?.message).toContain(
      "'deployments.prod.network.ingress' requires specVersion 0.37",
    );
    expect(diagnostics[0]?.hint).toContain('set specVersion: "0.37"');
  });

  it('reports the network list separately, because it is a different edit', () => {
    const diagnostics = validateSpec(
      doc('0.36', { ingress: 'internal', allowFrom: ['10.0.0.0/8'] }),
    );

    expect(codes(diagnostics)).toEqual([
      DIAGNOSTIC_CODES.notSupported,
      DIAGNOSTIC_CODES.notSupported,
    ]);
    expect(paths(diagnostics)).toEqual([
      'deployments.prod.network.ingress',
      'deployments.prod.network.allowFrom',
    ]);
  });

  it('accepts the retired flag below 0.37, where it was the only placement key', () => {
    expect(validateSpec(doc('0.36', { private: true, egress: 'declared-only' }))).toEqual([]);
  });

  it('refuses the retired flag at 0.37 and names the replacement', () => {
    const diagnostics = validateSpec(doc('0.37', { private: true }));

    expect(codes(diagnostics)).toEqual([DIAGNOSTIC_CODES.notSupported]);
    expect(paths(diagnostics)).toEqual(['deployments.prod.network.private']);
    expect(diagnostics[0]?.message).toContain('the key was retired in 0.37');
    expect(diagnostics[0]?.hint).toContain('ingress: internal');
  });

  it('refuses an ingress value the vocabulary does not carry', () => {
    expect(codes(validateSpec(doc('0.37', { ingress: 'vpn' })))).toEqual([
      DIAGNOSTIC_CODES.schemaViolation,
    ]);
  });

  it('refuses a network block that names no placement', () => {
    // The block exists to say how the deployment is reachable; one that names only
    // `egress` leaves the placement to a default the author never chose.
    expect(codes(validateSpec(doc('0.37', { egress: 'declared-only' })))).toEqual([
      DIAGNOSTIC_CODES.schemaViolation,
    ]);
  });

  it('refuses an address range that is not a CIDR', () => {
    for (const cidr of ['10.0.0.0', '10.0.0.0/33', 'corp']) {
      expect(
        codes(validateSpec(doc('0.37', { ingress: 'internal', allowFrom: [cidr] }))),
        cidr,
      ).toEqual([DIAGNOSTIC_CODES.schemaViolation]);
    }
  });
});
