/**
 * Azure Blob source URIs for the trace archive provider.
 *
 * Accepted forms (the first matches the Python archive runtime, the rest are aliases):
 *
 * - `azure://<account>/<container>/<prefix>`
 * - `az://<account>/<container>/<prefix>`
 * - `azure-blob://<account>/<container>/<prefix>`
 * - `https://<account>.blob.core.windows.net/<container>/<prefix>`
 *
 * The account and container are required; the prefix may be empty. Credentials are never
 * accepted in the URI: the client uses `DefaultAzureCredential` against the account URL
 * (or `AZURE_STORAGE_CONNECTION_STRING` from the environment when set, which is how
 * Azurite and other emulators are addressed through the SDK's normal configuration). A
 * malformed URI becomes a safe provider error that never echoes user input.
 */

import { PROVIDER_ERROR_CODES, TraceProviderError } from './errors.js';

export interface AzureBlobLocation {
  readonly account: string;
  readonly accountUrl: string;
  readonly container: string;
  readonly prefix: string;
}

const ACCOUNT = /^[a-z0-9][a-z0-9-]*$/;
const CONTAINER = /^[a-z0-9][a-z0-9-]*$/;
const BLOB_HOST = /^([a-z0-9][a-z0-9-]*)\.blob\.core\.windows\.net$/;
const AZURE_SCHEMES = new Set(['az:', 'azure:', 'azure-blob:']);

function invalidUri(): TraceProviderError {
  return new TraceProviderError('azure-blob', 'parse', {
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

export function parseAzureBlobUri(uri: string): AzureBlobLocation {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw invalidUri();
  }
  if (parsed.username !== '' || parsed.password !== '') throw invalidUri();
  if (parsed.search !== '' || parsed.hash !== '') throw invalidUri();
  const hostname = parsed.hostname.toLowerCase();
  let account: string;
  let accountUrl: string;
  if (AZURE_SCHEMES.has(parsed.protocol)) {
    if (parsed.port !== '') throw invalidUri();
    account = hostname;
    if (!ACCOUNT.test(account)) throw invalidUri();
    accountUrl = `https://${account}.blob.core.windows.net`;
  } else if (parsed.protocol === 'https:') {
    if (parsed.port !== '') throw invalidUri();
    const match = BLOB_HOST.exec(hostname);
    if (match === null || match[1] === undefined) throw invalidUri();
    account = match[1];
    accountUrl = `https://${hostname}`;
  } else {
    throw invalidUri();
  }
  let decoded: string;
  try {
    const writtenPath = rawPath(uri);
    if (writtenPath === undefined) throw invalidUri();
    decoded = decodeURIComponent(writtenPath);
  } catch {
    throw invalidUri();
  }
  const trimmed = trimSlashes(decoded);
  if (trimmed === '') throw invalidUri();
  const segments = trimmed.split('/');
  if (
    segments.some(
      (segment) =>
        segment === '' || segment === '.' || segment === '..' || hasControlCharacter(segment),
    )
  ) {
    throw invalidUri();
  }
  const [container, ...rest] = segments;
  if (container === undefined || !CONTAINER.test(container)) throw invalidUri();
  return { account, accountUrl, container, prefix: rest.join('/') };
}
