/**
 * The sidecar manifest for an archive segment (RFC 0014).
 *
 * A segment is visible only once its `.manifest.json` exists beside it, and every reader
 * verifies the compressed bytes against the manifest's SHA-256 before parsing anything.
 * This module owns the schema check so `readTraceDir` and `aid trace pull` cannot
 * disagree about what a valid manifest is or what its checksum covers.
 */

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

export const ARCHIVE_SCHEMA = 'aid.trace-archive.v1';

export const ARCHIVE_KINDS = ['filesystem', 's3', 'gcs', 'azure-blob'] as const;

export interface ArchiveManifest {
  readonly schema: typeof ARCHIVE_SCHEMA;
  readonly segment: string;
  readonly sha256: string;
  readonly span_count: number;
  readonly trace_count: number;
  readonly started_at: string;
  readonly ended_at: string;
  readonly service: string;
  readonly project: string;
  readonly deployment: string;
  readonly content: 'none' | 'redacted';
  readonly redaction: readonly string[];
  readonly truncated: boolean;
  readonly sample_rate: number;
  readonly aid_version: string;
}

export type ManifestParse =
  | { readonly ok: true; readonly manifest: ArchiveManifest }
  | { readonly ok: false; readonly reason: string };

const SHA256 = /^[0-9a-f]{64}$/;

function isIsoInstant(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !Number.isNaN(Date.parse(value));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Parse and validate one manifest JSON document. */
export function parseManifest(text: string): ManifestParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'manifest is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'manifest is not a JSON object' };
  }
  const record = parsed as Record<string, unknown>;
  if (record.schema !== ARCHIVE_SCHEMA) {
    return { ok: false, reason: `manifest schema is not "${ARCHIVE_SCHEMA}"` };
  }
  const segment = record.segment;
  if (
    typeof segment !== 'string' ||
    segment === '' ||
    segment !== segment.split(/[\\/]/).at(-1) ||
    !segment.endsWith('.jsonl.gz')
  ) {
    return { ok: false, reason: 'manifest segment is not a flat .jsonl.gz file name' };
  }
  const checksum = record.sha256;
  if (typeof checksum !== 'string' || !SHA256.test(checksum)) {
    return { ok: false, reason: 'manifest sha256 is not a 64-character hex digest' };
  }
  if (!isCount(record.span_count) || !isCount(record.trace_count)) {
    return {
      ok: false,
      reason: 'manifest span_count and trace_count must be non-negative integers',
    };
  }
  if (!isIsoInstant(record.started_at) || !isIsoInstant(record.ended_at)) {
    return { ok: false, reason: 'manifest started_at and ended_at must be ISO timestamps' };
  }
  for (const field of ['service', 'project', 'deployment', 'aid_version'] as const) {
    if (typeof record[field] !== 'string') {
      return { ok: false, reason: `manifest ${field} must be a string` };
    }
  }
  if (record.content !== 'none' && record.content !== 'redacted') {
    return { ok: false, reason: 'manifest content must be "none" or "redacted"' };
  }
  if (
    !Array.isArray(record.redaction) ||
    !record.redaction.every((entry) => typeof entry === 'string')
  ) {
    return { ok: false, reason: 'manifest redaction must be an array of field names' };
  }
  if (typeof record.truncated !== 'boolean') {
    return { ok: false, reason: 'manifest truncated must be a boolean' };
  }
  const rate = record.sample_rate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > 1) {
    return { ok: false, reason: 'manifest sample_rate must be greater than 0 and at most 1' };
  }
  return {
    ok: true,
    manifest: {
      schema: ARCHIVE_SCHEMA,
      segment,
      sha256: checksum,
      span_count: record.span_count as number,
      trace_count: record.trace_count as number,
      started_at: record.started_at as string,
      ended_at: record.ended_at as string,
      service: record.service as string,
      project: record.project as string,
      deployment: record.deployment as string,
      content: record.content,
      redaction: record.redaction as string[],
      truncated: record.truncated,
      sample_rate: rate,
      aid_version: record.aid_version as string,
    },
  };
}

/** The SHA-256 hex digest of a byte buffer, matching the runtime's manifest checksum. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Whether two manifests describe the same committed segment. */
export function sameManifest(left: ArchiveManifest, right: ArchiveManifest): boolean {
  return (
    left.schema === right.schema &&
    left.segment === right.segment &&
    left.sha256 === right.sha256 &&
    left.span_count === right.span_count &&
    left.trace_count === right.trace_count &&
    left.started_at === right.started_at &&
    left.ended_at === right.ended_at &&
    left.service === right.service &&
    left.project === right.project &&
    left.deployment === right.deployment &&
    left.content === right.content &&
    left.truncated === right.truncated &&
    left.sample_rate === right.sample_rate &&
    left.aid_version === right.aid_version &&
    left.redaction.length === right.redaction.length &&
    left.redaction.every((entry, index) => entry === right.redaction[index])
  );
}

/** Whether `timestamp` falls within the inclusive `[since, until]` window, if either is set. */
export function overlapsWindow(
  manifest: Pick<ArchiveManifest, 'started_at' | 'ended_at'>,
  since: string | undefined,
  until: string | undefined,
): boolean {
  const started = Date.parse(manifest.started_at);
  const ended = Date.parse(manifest.ended_at);
  if (since !== undefined && ended < Date.parse(since)) return false;
  if (until !== undefined && started > Date.parse(until)) return false;
  return true;
}

/** Whether a path is a regular file, without throwing when it is not present. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
