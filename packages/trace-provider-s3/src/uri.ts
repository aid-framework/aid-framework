/**
 * `s3://<bucket>/<prefix>` parsing and key safety for the S3 provider.
 *
 * Credentials are never accepted in the URI: the AWS SDK's default credential chain and
 * standard environment (`AWS_REGION`, `AWS_ENDPOINT_URL`, profile, role, ...) configure
 * access. A malformed URI becomes a safe provider error that never echoes user input, so a
 * pasted secret cannot end up in a diagnostic.
 */

import { PROVIDER_ERROR_CODES, TraceProviderError } from './errors.js';

export interface S3Location {
  readonly bucket: string;
  readonly prefix: string;
}

const BUCKET = /^[a-z0-9][a-z0-9._-]{0,252}$/;

function invalidUri(): TraceProviderError {
  return new TraceProviderError('s3', 'parse', {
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

export function parseS3Uri(uri: string): S3Location {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw invalidUri();
  }
  if (parsed.protocol !== 's3:') throw invalidUri();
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
