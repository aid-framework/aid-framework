/**
 * `gs://<bucket>/<prefix>` (and the `gcs://` alias) parsing for the GCS provider.
 *
 * Credentials are never accepted in the URI: Application Default Credentials and
 * `STORAGE_EMULATOR_HOST` configure the official Storage client. A malformed URI becomes a
 * safe provider error that never echoes user input.
 */

import { PROVIDER_ERROR_CODES, TraceProviderError } from './errors.js';

export interface GcsLocation {
  readonly bucket: string;
  readonly prefix: string;
}

const BUCKET = /^[a-z0-9][a-z0-9._-]{0,221}$/;

function invalidUri(): TraceProviderError {
  return new TraceProviderError('gcs', 'parse', {
    code: PROVIDER_ERROR_CODES.uriInvalid,
    errorClass: 'invalid-uri',
    retryable: false,
  });
}

/** The path as written in the URI, before URL dot-segment normalisation. */
function rawPath(uri: string): string | undefined {
  const schemeEnd = uri.indexOf('://');
  if (schemeEnd < 0) return undefined;
  const rest = uri.slice(schemeEnd + 3);
  const slash = rest.indexOf('/');
  if (slash < 0) return '';
  const path = rest.slice(slash);
  const cut = path.search(/[?#]/);
  return cut < 0 ? path : path.slice(0, cut);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Trim leading and trailing slashes in linear time. */
function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '/') start += 1;
  while (end > start && value[end - 1] === '/') end -= 1;
  return value.slice(start, end);
}

export function parseGcsUri(uri: string): GcsLocation {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw invalidUri();
  }
  if (parsed.protocol !== 'gs:' && parsed.protocol !== 'gcs:') throw invalidUri();
  if (parsed.username !== '' || parsed.password !== '') throw invalidUri();
  if (parsed.port !== '' || parsed.search !== '' || parsed.hash !== '') throw invalidUri();
  const bucket = parsed.hostname;
  if (bucket === '' || !BUCKET.test(bucket)) throw invalidUri();
  let decoded: string;
  try {
    const writtenPath = rawPath(uri);
    if (writtenPath === undefined) throw invalidUri();
    decoded = decodeURIComponent(writtenPath);
  } catch {
    throw invalidUri();
  }
  const trimmed = trimSlashes(decoded);
  if (trimmed === '') return { bucket, prefix: '' };
  const segments = trimmed.split('/');
  if (
    segments.some(
      (segment) =>
        segment === '' || segment === '.' || segment === '..' || hasControlCharacter(segment),
    )
  ) {
    throw invalidUri();
  }
  return { bucket, prefix: segments.join('/') };
}
