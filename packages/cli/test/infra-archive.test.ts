/**
 * RFC 0014 Phase 3: managed evaluation trace archive buckets and write-only grants.
 *
 * The acceptance facts these tests protect:
 *
 * 1. A managed archive creates one private, versioned, encrypted bucket for the
 *    environment with lifecycle retention when declared, and never reuses the audit sink.
 * 2. The workload identity receives only prefix write (`s3:PutObject` /
 *    `roles/storage.objectCreator`), never read/list/delete.
 * 3. Every compute module receives the destination variable through the same mechanism as
 *    the other resource-bound environment values.
 * 4. Unsupported cloud/backend combinations refuse at plan time.
 * 5. A bring-your-own filesystem archive emits no bucket and documents the persistent
 *    mount requirement.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { aid, project } from './helpers.js';

const created: ReturnType<typeof project>[] = [];

function scratchSpec(spec: string) {
  const made = project(spec);
  created.push(made);
  return made;
}

afterAll(() => {
  for (const made of created) made.close();
});

const GENERATED = 'infra/generated';
const TFVARS = `${GENERATED}/deploy.auto.tfvars.json`;
const PLAN = `${GENERATED}/deploy.plan.json`;
const README_PATH = `${GENERATED}/README.md`;
const ARCHIVE_MAIN = `${GENERATED}/modules/archive/main.tf`;
const ARCHIVE_OUTPUTS = `${GENERATED}/modules/archive/outputs.tf`;
const CONTAINER_MAIN = `${GENERATED}/modules/container/main.tf`;
const CONTAINER_VARIABLES = `${GENERATED}/modules/container/variables.tf`;
const CLOUDRUN_MAIN = `${GENERATED}/modules/cloudrun/main.tf`;

function readme(made: ReturnType<typeof project>): string {
  return made.read(README_PATH);
}

function generate(made: ReturnType<typeof project>) {
  const result = aid(made, ['infra', 'gen']);
  if (result.code !== 0) {
    throw new Error(`infra gen failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

function spec(archive: string, cloud: 'aws' | 'gcp' = 'aws'): string {
  const region = cloud === 'gcp' ? 'europe-west1' : 'eu-central-1';
  const engine = cloud === 'gcp' ? 'model-armor' : 'bedrock';
  return `specVersion: "0.41"
project:
  name: ledger
  namespace: aid.test
  targets: [py-fastapi]
profile: standard
observability:
  trace: true
  archive:
${archive}
models:
  small:
    provider: openai
    modelId: gpt-4o-mini
    capabilities: [json-schema]
    apiKeyEnv: OPENAI_API_KEY
prompts:
  answer:
    version: 1
    model: small
    template: "Answer the request."
    output:
      kind: text
guardrails:
  both:
    engine: ${engine}
    stages: [input, output]
    action: block
    onFail:
      message: rejected.
      log: true
deployments:
  api:
    target: container
    cloud: ${cloud}
    region: ${region}
    secrets: [OPENAI_API_KEY]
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
`;
}

const S3_MANAGED = [
  '    kind: s3',
  '    uriEnv: AID_TRACE_ARCHIVE_URI',
  '    managed: true',
  '    retentionDays: 30',
].join('\n');

const GCS_MANAGED = [
  '    kind: gcs',
  '    uriEnv: AID_TRACE_ARCHIVE_URI',
  '    managed: true',
  '    retentionDays: 90',
].join('\n');

const FILESYSTEM = ['    kind: filesystem', '    uriEnv: AID_TRACE_ARCHIVE_URI'].join('\n');

describe('managed trace archive bucket', () => {
  it('creates one private, versioned, encrypted S3 bucket with lifecycle retention', () => {
    const made = scratchSpec(spec(S3_MANAGED));
    generate(made);

    expect(JSON.parse(made.read(PLAN)).archive).toEqual({
      kind: 's3',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      sampleRate: 1,
      managed: true,
      retentionDays: 30,
    });
    expect(JSON.parse(made.read(TFVARS)).archive).toEqual({
      kind: 's3',
      uri_env: 'AID_TRACE_ARCHIVE_URI',
      retention_days: 30,
    });
    // The archive is its own resource and never borrows the audit bucket.
    expect(readme(made).match(/module "archive"/g)).toHaveLength(1);
    expect(readme(made)).toContain('variable "archive_bucket_name"');
    expect(readme(made)).toContain('archive = module.archive.archive');
    expect(readme(made)).toContain('module.archive.archive.destination');

    const main = made.read(ARCHIVE_MAIN);
    expect(main).toContain('resource "aws_s3_bucket" "archive"');
    expect(main).toContain('bucket = var.archive_bucket_name');
    expect(main).toContain('resource "aws_s3_bucket_versioning" "archive"');
    expect(main).toContain('status = "Enabled"');
    expect(main).toContain(
      'resource "aws_s3_bucket_server_side_encryption_configuration" "archive"',
    );
    expect(main).toContain('sse_algorithm = "AES256"');
    expect(main).toContain('resource "aws_s3_bucket_public_access_block" "archive"');
    expect(main).toContain('restrict_public_buckets = true');
    expect(main).toContain('resource "aws_s3_bucket_lifecycle_configuration" "archive"');
    expect(main).toContain('days = var.archive.retention_days');
    expect(main).toContain(`prefix = "\${local.prefix}/"`);

    const outputs = made.read(ARCHIVE_OUTPUTS);
    expect(outputs).toContain(
      `destination = "s3://\${aws_s3_bucket.archive.bucket}/\${local.prefix}"`,
    );
    expect(outputs).toContain('uri_env     = var.archive.uri_env');
  });

  it('grants the workload only prefix write, never read, list or delete', () => {
    const made = scratchSpec(spec(S3_MANAGED));
    generate(made);

    const main = made.read(CONTAINER_MAIN);
    expect(made.read(CONTAINER_VARIABLES)).toContain('variable "archive"');
    expect(main).toContain('archive_env = {');
    expect(main).toContain('local.archive_env[id],');
    expect(main).toContain('resource "aws_iam_role_policy" "archive"');
    expect(main).toContain('Action   = ["s3:PutObject"]');
    expect(main).toContain(
      `Resource = ["arn:aws:s3:::\${var.archive.bucket}/\${var.archive.prefix}/*"]`,
    );
    expect(main).not.toContain('s3:GetObject');
    expect(main).not.toContain('s3:ListBucket');
    expect(main).not.toContain('s3:DeleteObject');
    expect(main).not.toContain('"s3:*"');
  });

  it('creates a private GCS bucket and grants objectCreator scoped to the archive prefix', () => {
    const made = scratchSpec(spec(GCS_MANAGED, 'gcp'));
    generate(made);

    const main = made.read(ARCHIVE_MAIN);
    expect(main).toContain('resource "google_storage_bucket" "archive"');
    expect(main).toContain('uniform_bucket_level_access = true');
    expect(main).toContain('public_access_prevention    = "enforced"');
    expect(main).toContain('versioning {');
    expect(main).toContain('lifecycle_rule.value');
    expect(main).toContain('force_destroy               = false');

    const cloudrun = made.read(CLOUDRUN_MAIN);
    expect(cloudrun).toContain('resource "google_storage_bucket_iam_member" "archive"');
    expect(cloudrun).toContain('role     = "roles/storage.objectCreator"');
    expect(cloudrun).toContain('bucket   = var.archive.bucket');
    expect(cloudrun).toContain(
      `resource.name.startsWith(\\"projects/_/buckets/\${var.archive.bucket}/objects/\${var.archive.prefix}/\\")`,
    );
    expect(cloudrun).not.toContain('roles/storage.objectViewer');
    expect(cloudrun).not.toContain('roles/storage.admin');
    expect(cloudrun).toContain('lookup(local.archive_env, each.key, {})');
    expect(readme(made)).toContain('archive = module.archive.archive');
    expect(readme(made)).toContain('modules/archive/');
  });

  it('refuses managed archive combinations the cloud or backend cannot emit', () => {
    const s3OnGcp = scratchSpec(spec(S3_MANAGED, 'gcp'));
    const s3GcpResult = aid(s3OnGcp, ['infra', 'gen']);
    expect(s3GcpResult.code).not.toBe(0);
    expect(`${s3GcpResult.stdout}${s3GcpResult.stderr}`).toContain('archive-managed-unsupported');

    const gcsOnAws = scratchSpec(spec(GCS_MANAGED, 'aws'));
    const gcsAwsResult = aid(gcsOnAws, ['infra', 'gen']);
    expect(gcsAwsResult.code).not.toBe(0);
    expect(`${gcsAwsResult.stdout}${gcsAwsResult.stderr}`).toContain('archive-managed-unsupported');

    const cdk = scratchSpec(spec(S3_MANAGED));
    const cdkResult = aid(cdk, ['infra', 'gen', '--iac', 'cdk']);
    expect(cdkResult.code).not.toBe(0);
    expect(`${cdkResult.stdout}${cdkResult.stderr}`).toContain('infra-archive-unsupported');

    const helm = scratchSpec(spec(S3_MANAGED));
    const helmResult = aid(helm, ['infra', 'gen', '--iac', 'helm']);
    expect(helmResult.code).not.toBe(0);
    expect(`${helmResult.stdout}${helmResult.stderr}`).toContain('infra-archive-unsupported');
  });

  it('emits no bucket for a bring-your-own archive and documents the persistent mount rule', () => {
    const made = scratchSpec(spec(FILESYSTEM));
    generate(made);

    expect(made.exists(ARCHIVE_MAIN)).toBe(false);
    expect(JSON.parse(made.read(PLAN)).archive).toEqual({
      kind: 'filesystem',
      uriEnv: 'AID_TRACE_ARCHIVE_URI',
      sampleRate: 1,
      managed: false,
    });
    expect(JSON.parse(made.read(TFVARS))).not.toHaveProperty('archive');
    const generated = readme(made);
    expect(generated).toContain('bring-your-own');
    expect(generated).toContain('persistent mount');
    expect(generated).toContain('emptyDir');
    expect(generated).not.toContain('module "archive"');
  });
});
