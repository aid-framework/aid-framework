/**
 * `aid trace pull` — materialize archive segments locally for `trace`, `cost` and `export`.
 *
 * The command is read-only against its source: it lists manifest objects under the
 * source prefix, filters them by their manifest's time range, verifies each selected
 * segment's SHA-256 and record schema, and writes a flat local directory of
 * `.jsonl.gz` files plus their manifests. It never reads an orphan data object (one with
 * no manifest), never deletes or moves anything remote, and never accepts credentials on
 * the command line: remote providers are optional companion packages resolved lazily by
 * dynamic import for the URI scheme in use, and they use the provider's standard
 * environment/identity chain.
 *
 * Supported `--from` sources:
 *
 * - a local directory or `file://` URI to one;
 * - `s3://<bucket>/<prefix>` via `@aid-framework/trace-provider-s3`;
 * - `gs://<bucket>/<prefix>` (and `gcs://` alias) via `@aid-framework/trace-provider-gcs`;
 * - `azure://<account>/<container>/<prefix>`, `az://...`, `azure-blob://...` and
 *   `https://<account>.blob.core.windows.net/<container>/<prefix>` via
 *   `@aid-framework/trace-provider-azure`.
 *
 * The base `aid` install ships no cloud SDKs. When the companion package for a remote
 * scheme is not installed (or cannot load its optional SDK), the command refuses with
 * `cli/trace-pull-adapter-missing` and names the package and SDK to install.
 *
 * Exit codes:
 *
 * - `2` for a wrong invocation, an unknown/unsupported provider URI, or a source with no
 *   archive manifests to select.
 * - `1` for a corrupt or missing segment, an invalid manifest, an unreadable remote
 *   source, an overwrite the caller did not authorize with `--force`, or a destination
 *   that cannot be written; other segments are still processed and the counts are
 *   reported.
 * - `0` when the selection is complete, including a window that matches nothing (with a
 *   warning).
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

import type { CliContext } from '../context.js';
import type { CliDiagnostic } from '../diagnostics.js';
import { CLI_DIAGNOSTIC_CODES, cliError, cliWarning } from '../diagnostics.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type ExitCode } from '../exit.js';
import type { CommandOutcome } from '../output.js';
import { group, outcome } from '../output.js';
import { parseSince, parseTraceLines } from '../trace.js';
import { displayPath } from '../trace-dir.js';
import type { ArchiveManifest } from '../trace-manifest.js';
import { ARCHIVE_KINDS, overlapsWindow, parseManifest, sha256Hex } from '../trace-manifest.js';

/** The remote archive providers `aid trace pull` can resolve. */
export type RemoteProviderKind = 's3' | 'gcs' | 'azure-blob';

/**
 * The narrow contract every provider package implements: display its URI, list only
 * `*.manifest.json` paths under the prefix (relative POSIX paths, sorted), and fetch one
 * object's bytes by relative path. Reads are lazy: listing never fetches a data object.
 */
export interface TraceArchiveSource {
  readonly uri: string;
  listManifests(): Promise<readonly string[]>;
  getObject(relativePath: string): Promise<Uint8Array>;
}

/** The factory each provider package exposes as `createSource(uri, options?)`. */
export interface TraceProviderModule {
  createSource(uri: string): Promise<TraceArchiveSource>;
}

/** Injectable provider modules, keyed by provider kind. Intended for tests and embedding. */
export type TracePullProviders = Readonly<Partial<Record<RemoteProviderKind, TraceProviderModule>>>;

export interface TracePullOptions {
  /** The archive root: local path, file:// URI, or a configured provider URI. */
  readonly from: string | undefined;
  /** Flat local directory to write `.jsonl.gz` segments and manifests into. */
  readonly to: string | undefined;
  readonly since: string | undefined;
  readonly until: string | undefined;
  /** Maximum newest matching segments. */
  readonly limit: string | undefined;
  /** Verify checksums and record schema (default; `--no-verify` disables). */
  readonly verify: boolean;
  /** Also write a decompressed `.jsonl` companion for each pulled segment. */
  readonly decompress: boolean;
  /** Replace a mismatching existing destination file. */
  readonly force: boolean;
  /**
   * Test seam: provider modules supplied directly, so remote pulls can be exercised
   * without installing the optional companion packages. Never set by the command line.
   */
  readonly providers?: TracePullProviders;
}

interface ListedManifest {
  readonly relativePath: string;
  readonly name: string;
  readonly manifest: ArchiveManifest;
  readonly manifestBytes: Uint8Array;
}

interface PulledSegment {
  readonly segment: string;
  readonly sha256: string;
  readonly spanCount: number;
  readonly traceCount: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly status: 'pulled' | 'skipped' | 'failed';
}

type SourceResolution =
  | {
      readonly ok: true;
      readonly kind: 'local';
      readonly absolute: string;
      readonly display: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'remote';
      readonly provider: RemoteProviderKind;
      readonly raw: string;
      readonly display: string;
      readonly injected: TraceProviderModule | undefined;
    }
  | { readonly ok: false; readonly outcome: CommandOutcome };

interface PreparedPull {
  readonly destination: string;
  readonly destinationDisplay: string;
  readonly since: string | undefined;
  readonly until: string | undefined;
  readonly limit: number | undefined;
}

type PreparedResult =
  | { readonly ok: true; readonly value: PreparedPull }
  | { readonly ok: false; readonly outcome: CommandOutcome };

type ErrorCode = Parameters<typeof cliError>[0]['code'];

interface SegmentFailure {
  readonly code: ErrorCode;
  readonly message: string;
}

interface CommitResult {
  readonly segment: PulledSegment;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly status: 'pulled' | 'skipped' | 'failed';
}

const PROVIDER_PACKAGES: Readonly<Record<RemoteProviderKind, string>> = {
  s3: '@aid-framework/trace-provider-s3',
  gcs: '@aid-framework/trace-provider-gcs',
  'azure-blob': '@aid-framework/trace-provider-azure',
};

const PROVIDER_SDKS: Readonly<Record<RemoteProviderKind, string>> = {
  s3: '@aws-sdk/client-s3',
  gcs: '@google-cloud/storage',
  'azure-blob': '@azure/storage-blob and @azure/identity',
};

const PROVIDER_SDK_MODULES: Readonly<Record<RemoteProviderKind, readonly string[]>> = {
  s3: ['@aws-sdk/client-s3'],
  gcs: ['@google-cloud/storage'],
  'azure-blob': ['@azure/storage-blob', '@azure/identity'],
};

const PROVIDER_SCHEMES: Readonly<Record<string, RemoteProviderKind>> = {
  s3: 's3',
  gs: 'gcs',
  gcs: 'gcs',
  az: 'azure-blob',
  azure: 'azure-blob',
  'azure-blob': 'azure-blob',
};

const requireFromCli = createRequire(import.meta.url);

function pullRefusal(
  code: ErrorCode,
  message: string,
  hint: string,
  text: string,
  exitCode: ExitCode,
): CommandOutcome {
  return outcome({
    command: 'trace pull',
    exitCode,
    diagnostics: [cliError({ code, message, hint })],
    text,
  });
}

function adapterMissingOutcome(
  provider: RemoteProviderKind,
  reason: 'package' | 'sdk',
): CommandOutcome {
  const pkg = PROVIDER_PACKAGES[provider];
  const sdk = PROVIDER_SDKS[provider];
  const message =
    reason === 'sdk'
      ? `the "${pkg}" provider package could not load its SDK; install its optional peer ${sdk} to read "${provider}://" sources.`
      : `no installed adapter can read "${provider}://" sources: the optional provider package "${pkg}" is not installed.`;
  return pullRefusal(
    CLI_DIAGNOSTIC_CODES.tracePullAdapterMissing,
    message,
    `Install ${pkg} alongside @aid-framework/cli; it uses ${sdk} as an optional peer (the base aid install ships no cloud SDKs). Credentials come from the provider's standard environment/identity chain, never flags or URIs.`,
    `aid: trace pull has no adapter for "${provider}".\n`,
    EXIT_USAGE,
  );
}

function providerAvailability(
  provider: RemoteProviderKind,
): 'available' | 'package-missing' | 'sdk-missing' {
  let providerEntry: string;
  try {
    providerEntry = requireFromCli.resolve(PROVIDER_PACKAGES[provider]);
  } catch {
    return 'package-missing';
  }
  // Resolve the SDK from the provider package's own entry point, exactly where its
  // dynamic import will resolve from: a pnpm-style install may link the peer SDK into
  // the provider package's node_modules rather than hoisting it beside the CLI.
  const fromProvider = createRequire(providerEntry);
  for (const sdk of PROVIDER_SDK_MODULES[provider]) {
    try {
      fromProvider.resolve(sdk);
    } catch {
      return 'sdk-missing';
    }
  }
  return 'available';
}

function resolveRemoteSource(
  value: string,
  parsed: URL,
  options: TracePullOptions,
): SourceResolution {
  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
        'the archive source URI must not contain credentials.',
        'Configure credentials through the provider environment/identity chain; URIs and flags never hold secrets.',
        'aid: source URI must not contain credentials.\n',
        EXIT_USAGE,
      ),
    };
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
        'the archive source URI must not carry a query or fragment.',
        'Pass the archive prefix as the URI path; configure endpoints through the provider environment.',
        'aid: source URI must not carry a query or fragment.\n',
        EXIT_USAGE,
      ),
    };
  }
  const scheme = parsed.protocol.replace(/:$/, '');
  const host = parsed.hostname.toLowerCase();
  let provider = PROVIDER_SCHEMES[scheme];
  if (
    provider === undefined &&
    parsed.protocol === 'https:' &&
    /^[a-z0-9][a-z0-9-]*\.blob\.core\.windows\.net$/.test(host)
  ) {
    provider = 'azure-blob';
  }
  if (provider === undefined) {
    const known = scheme === 'gs' ? 'gcs' : scheme === 'az' ? 'azure-blob' : scheme;
    const providerName = (ARCHIVE_KINDS as readonly string[]).includes(known) ? known : scheme;
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullAdapterMissing,
        `no installed adapter can read "${providerName}://" sources.`,
        'Use a local path, file:// URI, or a supported provider URI: s3://, gs://, azure://, az://, azure-blob://, or https://<account>.blob.core.windows.net/<container>/<prefix>.',
        `aid: trace pull has no adapter for "${providerName}".\n`,
        EXIT_USAGE,
      ),
    };
  }
  const injected = options.providers?.[provider];
  if (injected === undefined) {
    const availability = providerAvailability(provider);
    if (availability === 'package-missing') {
      return { ok: false, outcome: adapterMissingOutcome(provider, 'package') };
    }
    if (availability === 'sdk-missing') {
      return { ok: false, outcome: adapterMissingOutcome(provider, 'sdk') };
    }
  }
  return {
    ok: true,
    kind: 'remote',
    provider,
    raw: value,
    display: value,
    injected,
  };
}

function resolveSource(context: CliContext, options: TracePullOptions): SourceResolution {
  const raw = options.from;
  if (raw === undefined || raw.trim() === '') {
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
        'no archive source: `aid trace pull` needs a source prefix to list manifests under.',
        'Pass --from <path>, --from file://<absolute path>, or a provider URI once its adapter package is installed.',
        'aid: --from <path|uri> is required.\n',
        EXIT_USAGE,
      ),
    };
  }
  const value = raw.trim();
  let local = value;
  if (value.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      const shown = /[@?#]/.test(value) ? 'the archive source URI' : `"${value}"`;
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
          `${shown} is not a valid archive source URI.`,
          'Use a local path, file:// URI to a directory, or an installed provider adapter.',
          `aid: ${shown} is not a valid archive source URI.\n`,
          EXIT_USAGE,
        ),
      };
    }
    if (parsed.protocol !== 'file:') {
      return resolveRemoteSource(value, parsed, options);
    }
    if (parsed.hostname !== '' && parsed.hostname !== 'localhost') {
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
          'a file:// source must name a local path with no remote host.',
          'Use file:///absolute/path or a plain local path.',
          'aid: file:// source must be local.\n',
          EXIT_USAGE,
        ),
      };
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
          'the file:// source path is not valid percent-encoded text.',
          'Pass a plain local path instead.',
          'aid: invalid file:// source.\n',
          EXIT_USAGE,
        ),
      };
    }
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
    local = pathname;
  }
  const absolute = resolve(context.cwd, local);
  let isDirectory = false;
  try {
    isDirectory = statSync(absolute).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
        `"${displayPath(context.cwd, absolute)}" is not a directory containing archive manifests.`,
        'Point --from at the archive root or deployment prefix (the directory holding service/date directories), or mount a remote archive and use its local path.',
        `aid: archive source "${displayPath(context.cwd, absolute)}" is not a readable directory.\n`,
        EXIT_USAGE,
      ),
    };
  }
  return { ok: true, kind: 'local', absolute, display: displayPath(context.cwd, absolute) };
}

function preparePull(context: CliContext, options: TracePullOptions): PreparedResult {
  const destinationRaw = options.to?.trim();
  if (destinationRaw === undefined || destinationRaw === '') {
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullDestinationRequired,
        'no destination directory: set --to <dir> so pulled segments have a local directory.',
        'Pass --to artifacts/<deployment>; it will contain flat .jsonl.gz segments and their manifests.',
        'aid: --to <dir> is required.\n',
        EXIT_USAGE,
      ),
    };
  }
  const destination = resolve(context.cwd, destinationRaw);
  const destinationDisplay = displayPath(context.cwd, destination);

  let since: string | undefined;
  let until: string | undefined;
  for (const [flag, value] of [
    ['--since', options.since],
    ['--until', options.until],
  ] as const) {
    if (value === undefined) continue;
    const parsed = parseSince(value);
    if (parsed === undefined) {
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.traceSinceInvalid,
          `${flag} ${value} is not a date this command understands.`,
          'Use YYYY-MM-DD (UTC midnight), or an ISO 8601 instant with an explicit Z or offset.',
          `aid: ${flag} ${value} is not a valid date.\n`,
          EXIT_USAGE,
        ),
      };
    }
    if (flag === '--since') since = parsed;
    else until = parsed;
  }
  if (since !== undefined && until !== undefined && since > until) {
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.traceSinceInvalid,
        `--since ${since} is after --until ${until}: the window contains no instants.`,
        'Pass --since at or before --until, or omit one bound.',
        'aid: --since is after --until.\n',
        EXIT_USAGE,
      ),
    };
  }

  let limit: number | undefined;
  if (options.limit !== undefined) {
    const raw = options.limit.trim();
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.tracePullLimitInvalid,
          `--limit ${options.limit} must be a positive integer.`,
          'Pass --limit <n> with n >= 1 to bound the number of newest matching segments.',
          'aid: --limit must be a positive integer.\n',
          EXIT_USAGE,
        ),
      };
    }
    limit = Number(raw);
  }
  return { ok: true, value: { destination, destinationDisplay, since, until, limit } };
}

function listManifestFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && entry.name.endsWith('.manifest.json')) {
        found.push(relative(root, absolute).split(sep).join('/'));
      }
    }
  };
  walk(root);
  return found.sort();
}

function writeAtomic(target: string, bytes: Uint8Array): void {
  const temp = join(dirname(target), `.${basename(target)}.tmp-${randomUUID()}`);
  try {
    const fd = openSync(temp, 'wx');
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } finally {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // The temp file is best-effort cleanup; the write outcome is already decided.
    }
  }
}

function existingMatches(
  target: string,
  expected: Uint8Array,
): 'missing' | 'matching' | 'different' {
  if (!existsSync(target)) return 'missing';
  try {
    const current = readFileSync(target);
    if (current.length !== expected.length) return 'different';
    return current.equals(expected) ? 'matching' : 'different';
  } catch {
    return 'different';
  }
}

function selectEntries(
  listed: readonly ListedManifest[],
  prepared: PreparedPull,
): { readonly matched: ListedManifest[]; readonly selected: ListedManifest[] } {
  const { since, until, limit } = prepared;
  const hasWindow = since !== undefined || until !== undefined;
  const matched = listed.filter((entry) =>
    !hasWindow ? true : overlapsWindow(entry.manifest, since, until),
  );
  matched.sort((left, right) => {
    const leftStart = Date.parse(left.manifest.started_at);
    const rightStart = Date.parse(right.manifest.started_at);
    if (leftStart !== rightStart) return rightStart - leftStart;
    const leftEnd = Date.parse(left.manifest.ended_at);
    const rightEnd = Date.parse(right.manifest.ended_at);
    if (leftEnd !== rightEnd) return rightEnd - leftEnd;
    return left.relativePath < right.relativePath
      ? 1
      : left.relativePath > right.relativePath
        ? -1
        : 0;
  });
  const selected = limit === undefined ? matched : matched.slice(0, limit);
  return { matched, selected };
}

function noManifestsOutcome(
  sourceDisplay: string,
  destinationDisplay: string,
  hasWindow: boolean,
  diagnostics: CliDiagnostic[],
): CommandOutcome {
  if (hasWindow) {
    diagnostics.push(
      cliWarning({
        code: CLI_DIAGNOSTIC_CODES.tracePullEmpty,
        message: `no archive manifests under "${sourceDisplay}".`,
        hint: 'Check --from names the archive root or deployment prefix, and that segments have been committed.',
      }),
    );
    return outcome({
      command: 'trace pull',
      exitCode: EXIT_OK,
      fields: {
        source: sourceDisplay,
        destination: destinationDisplay,
        listed: 0,
        matched: 0,
        selected: 0,
        pulled: 0,
        skipped: 0,
        failed: 0,
        segments: [],
      },
      diagnostics,
      text: `pulled: 0 segment(s) into ${destinationDisplay} (no archive manifests found)\n`,
    });
  }
  return pullRefusal(
    CLI_DIAGNOSTIC_CODES.tracePullEmpty,
    `no archive manifests under "${sourceDisplay}".`,
    'Point --from at the archive root or deployment prefix that holds <service>/<yyyy>/<mm>/<dd>/*.manifest.json, or run the application with observability.archive configured and AID_TRACE_ARCHIVE_URI set.',
    'aid: no archive manifests found.\n',
    EXIT_USAGE,
  );
}

function noSelectedOutcome(
  sourceDisplay: string,
  destinationDisplay: string,
  listedCount: number,
  invalidManifests: number,
  prepared: PreparedPull,
  diagnostics: CliDiagnostic[],
): CommandOutcome {
  const { since, until } = prepared;
  const hasWindow = since !== undefined || until !== undefined;
  if (hasWindow) {
    diagnostics.push(
      cliWarning({
        code: CLI_DIAGNOSTIC_CODES.tracePullEmpty,
        message: `no archive manifest matches the requested window in "${sourceDisplay}".`,
        hint: 'Widen --since/--until, or list the manifests to confirm the segment timestamps.',
      }),
    );
    return outcome({
      command: 'trace pull',
      exitCode: invalidManifests > 0 ? EXIT_FAILURE : EXIT_OK,
      fields: {
        source: sourceDisplay,
        destination: destinationDisplay,
        listed: listedCount,
        matched: 0,
        selected: 0,
        pulled: 0,
        skipped: 0,
        failed: invalidManifests,
        segments: [],
        ...(since === undefined ? {} : { since }),
        ...(until === undefined ? {} : { until }),
      },
      diagnostics,
      text: `pulled: 0 segment(s) into ${destinationDisplay} (no segment matched the window)\n`,
    });
  }
  diagnostics.push(
    cliError({
      code: CLI_DIAGNOSTIC_CODES.tracePullEmpty,
      message: `no archive manifest under "${sourceDisplay}" could be selected.`,
      hint: 'Check the manifests are valid and list the archive again.',
    }),
  );
  return outcome({
    command: 'trace pull',
    exitCode: EXIT_FAILURE,
    fields: {
      source: sourceDisplay,
      destination: destinationDisplay,
      listed: listedCount,
      matched: 0,
      selected: 0,
      pulled: 0,
      skipped: 0,
      failed: invalidManifests,
      segments: [],
    },
    diagnostics,
    text: 'aid: no archive manifests could be selected.\n',
  });
}

function ensureDestination(prepared: PreparedPull): CommandOutcome | undefined {
  try {
    mkdirSync(prepared.destination, { recursive: true });
    return undefined;
  } catch {
    return pullRefusal(
      CLI_DIAGNOSTIC_CODES.tracePullUnwritable,
      `could not create destination directory "${prepared.destinationDisplay}".`,
      'Check the path is a writable directory, or pass --to somewhere writable.',
      `aid: could not create "${prepared.destinationDisplay}".\n`,
      EXIT_FAILURE,
    );
  }
}

function failedSegmentOf(manifest: ArchiveManifest): PulledSegment {
  return {
    segment: manifest.segment,
    sha256: manifest.sha256,
    spanCount: manifest.span_count,
    traceCount: manifest.trace_count,
    startedAt: manifest.started_at,
    endedAt: manifest.ended_at,
    status: 'failed',
  };
}

function commitSegment(
  entry: ListedManifest,
  bytes: Uint8Array | undefined,
  initialFailure: SegmentFailure | undefined,
  options: TracePullOptions,
  prepared: PreparedPull,
): CommitResult {
  const { manifest } = entry;
  const { destination, destinationDisplay } = prepared;
  let failure = initialFailure;

  if (bytes !== undefined && options.verify) {
    if (sha256Hex(bytes) !== manifest.sha256) {
      failure = {
        code: CLI_DIAGNOSTIC_CODES.tracePullChecksum,
        message: `segment "${manifest.segment}" failed verification: sha256 does not match manifest "${entry.relativePath}".`,
      };
    }
  }
  let plain: Buffer | undefined;
  if (bytes !== undefined && failure === undefined && (options.verify || options.decompress)) {
    try {
      plain = gunzipSync(bytes);
      if (options.verify) {
        const parsed = parseTraceLines(plain.toString('utf8'));
        if (parsed.skipped > 0) {
          failure = {
            code: CLI_DIAGNOSTIC_CODES.tracePullChecksum,
            message: `segment "${manifest.segment}" failed record schema verification: ${group(parsed.skipped)} line(s) are not span records.`,
          };
        }
      }
    } catch {
      failure = {
        code: CLI_DIAGNOSTIC_CODES.tracePullChecksum,
        message: `segment "${manifest.segment}" failed verification: it could not be decompressed as gzip JSONL.`,
      };
    }
  }

  if (failure !== undefined || bytes === undefined) {
    return {
      status: 'failed',
      segment: failedSegmentOf(manifest),
      diagnostics: [
        cliError({
          code: failure?.code ?? CLI_DIAGNOSTIC_CODES.tracePullChecksum,
          message: failure?.message ?? `segment "${manifest.segment}" failed verification.`,
          hint: 'The source segment is corrupt or incomplete. Re-run the application/uploader to commit a fresh segment; pulling never repairs or overwrites the source.',
        }),
      ],
    };
  }

  const manifestBytes = entry.manifestBytes;
  const destSegment = join(destination, manifest.segment);
  const destManifest = join(destination, entry.name);
  const destPlain = join(destination, `${manifest.segment.slice(0, -'.jsonl.gz'.length)}.jsonl`);
  const segmentState = existingMatches(destSegment, bytes);
  const manifestState = existingMatches(destManifest, manifestBytes);
  const plainState =
    options.decompress && plain !== undefined ? existingMatches(destPlain, plain) : 'missing';

  if (
    !options.force &&
    (segmentState === 'different' ||
      manifestState === 'different' ||
      (options.decompress && plainState === 'different'))
  ) {
    return {
      status: 'failed',
      segment: failedSegmentOf(manifest),
      diagnostics: [
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullWouldOverwrite,
          message: `"${destinationDisplay}" already holds a different file for segment "${manifest.segment}".`,
          hint: 'Pass --force to replace mismatching destination files, or pull into a fresh --to directory.',
        }),
      ],
    };
  }

  const plainDone = !options.decompress || plainState === 'matching';
  if (segmentState === 'matching' && manifestState === 'matching' && plainDone) {
    return {
      status: 'skipped',
      diagnostics: [],
      segment: {
        segment: manifest.segment,
        sha256: manifest.sha256,
        spanCount: manifest.span_count,
        traceCount: manifest.trace_count,
        startedAt: manifest.started_at,
        endedAt: manifest.ended_at,
        status: 'skipped',
      },
    };
  }

  try {
    // Segment and optional plain companion first, manifest last: the destination never
    // shows a manifest without its verified segment, and a crash mid-pull is resumable.
    if (segmentState !== 'matching') writeAtomic(destSegment, bytes);
    if (options.decompress && plain !== undefined && plainState !== 'matching') {
      writeAtomic(destPlain, plain);
    }
    if (manifestState !== 'matching') writeAtomic(destManifest, manifestBytes);
  } catch (error) {
    const reason =
      error instanceof Error
        ? ((error as NodeJS.ErrnoException).code ?? error.message)
        : String(error);
    return {
      status: 'failed',
      segment: failedSegmentOf(manifest),
      diagnostics: [
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullUnwritable,
          message: `could not write segment "${manifest.segment}" into "${destinationDisplay}" (${reason}).`,
          hint: 'Check the destination is writable and has free space; an existing verified file is skipped on the next run.',
        }),
      ],
    };
  }

  return {
    status: 'pulled',
    diagnostics: [],
    segment: {
      segment: manifest.segment,
      sha256: manifest.sha256,
      spanCount: manifest.span_count,
      traceCount: manifest.trace_count,
      startedAt: manifest.started_at,
      endedAt: manifest.ended_at,
      status: 'pulled',
    },
  };
}

function finishOutcome(args: {
  readonly sourceDisplay: string;
  readonly destinationDisplay: string;
  readonly listed: number;
  readonly matched: number;
  readonly selected: number;
  readonly pulled: number;
  readonly skipped: number;
  readonly failed: number;
  readonly prepared: PreparedPull;
  readonly options: TracePullOptions;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly segments: readonly PulledSegment[];
}): CommandOutcome {
  const { since, until, limit } = args.prepared;
  const { destinationDisplay } = args;
  const exitCode = args.failed > 0 ? EXIT_FAILURE : EXIT_OK;
  const fields = {
    source: args.sourceDisplay,
    destination: destinationDisplay,
    listed: args.listed,
    matched: args.matched,
    selected: args.selected,
    pulled: args.pulled,
    skipped: args.skipped,
    failed: args.failed,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(limit === undefined ? {} : { limit }),
    decompress: args.options.decompress,
    segments: args.segments,
  };
  const windowText =
    since === undefined && until === undefined ? '' : ` (${since ?? 'start'} .. ${until ?? 'now'})`;
  return outcome({
    command: 'trace pull',
    exitCode,
    fields,
    diagnostics: args.diagnostics,
    text: [
      `pulled: ${group(args.pulled)} segment(s) into ${destinationDisplay}${windowText}`,
      `listed ${group(args.listed)} manifest(s), matched ${group(args.matched)}, selected ${group(args.selected)}: ${group(args.pulled)} pulled, ${group(args.skipped)} skipped, ${group(args.failed)} failed`,
    ].join('\n'),
  });
}

function pullLocal(
  options: TracePullOptions,
  prepared: PreparedPull,
  source: Extract<SourceResolution, { kind: 'local' }>,
): CommandOutcome {
  const { since, until } = prepared;
  const diagnostics: CliDiagnostic[] = [];
  const manifestPaths = listManifestFiles(source.absolute);
  const listed: ListedManifest[] = [];
  let invalidManifests = 0;

  for (const relativePath of manifestPaths) {
    const absolutePath = join(source.absolute, ...relativePath.split('/'));
    let rawBytes: Buffer;
    try {
      rawBytes = readFileSync(absolutePath);
    } catch {
      invalidManifests += 1;
      diagnostics.push(
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullManifestInvalid,
          message: `could not read manifest "${relativePath}" from "${source.display}".`,
          hint: 'Check the source permissions, or upload the archive again.',
        }),
      );
      continue;
    }
    const parsed = parseManifest(rawBytes.toString('utf8'));
    if (!parsed.ok) {
      invalidManifests += 1;
      diagnostics.push(
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullManifestInvalid,
          message: `manifest "${relativePath}" is invalid: ${parsed.reason}.`,
          hint: 'A manifest must follow schema aid.trace-archive.v1 with a flat segment name, sha256 and counts; re-upload the segment rather than editing its manifest.',
        }),
      );
      continue;
    }
    listed.push({
      relativePath,
      name: basename(relativePath),
      manifest: parsed.manifest,
      manifestBytes: rawBytes,
    });
  }

  const hasWindow = since !== undefined || until !== undefined;
  if (listed.length === 0 && invalidManifests === 0) {
    return noManifestsOutcome(source.display, prepared.destinationDisplay, hasWindow, diagnostics);
  }
  const { matched, selected } = selectEntries(listed, prepared);
  if (selected.length === 0) {
    return noSelectedOutcome(
      source.display,
      prepared.destinationDisplay,
      manifestPaths.length,
      invalidManifests,
      prepared,
      diagnostics,
    );
  }

  const unwritable = ensureDestination(prepared);
  if (unwritable !== undefined) return unwritable;

  const segments: PulledSegment[] = [];
  let pulled = 0;
  let skipped = 0;
  let failed = invalidManifests;

  for (const entry of selected) {
    const { manifest } = entry;
    const sourceDir = dirname(join(source.absolute, ...entry.relativePath.split('/')));
    const sourceSegment = join(sourceDir, manifest.segment);
    let failure: SegmentFailure | undefined;
    let bytes: Uint8Array | undefined;

    if (!existsSync(sourceSegment)) {
      failure = {
        code: CLI_DIAGNOSTIC_CODES.tracePullManifestInvalid,
        message: `manifest "${entry.relativePath}" references missing segment "${manifest.segment}".`,
      };
    } else {
      try {
        bytes = readFileSync(sourceSegment);
      } catch {
        failure = {
          code: CLI_DIAGNOSTIC_CODES.tracePullChecksum,
          message: `could not read segment "${manifest.segment}" referenced by "${entry.relativePath}".`,
        };
      }
    }

    const result = commitSegment(entry, bytes, failure, options, prepared);
    if (result.status === 'pulled') pulled += 1;
    else if (result.status === 'skipped') skipped += 1;
    else failed += 1;
    diagnostics.push(...result.diagnostics);
    segments.push(result.segment);
  }

  return finishOutcome({
    sourceDisplay: source.display,
    destinationDisplay: prepared.destinationDisplay,
    listed: manifestPaths.length,
    matched: matched.length,
    selected: selected.length,
    pulled,
    skipped,
    failed,
    prepared,
    options,
    diagnostics,
    segments,
  });
}

function safeErrorToken(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value)
    ? value
    : undefined;
}

function providerErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as Record<string, unknown>).code;
  return typeof code === 'string' ? code : undefined;
}

function providerErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as Record<string, unknown>;
  for (const key of ['statusCode', 'status', 'httpStatusCode']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
      return value;
    }
  }
  return undefined;
}

/**
 * A provider failure expressed as class/status only. It deliberately never reads
 * `error.message`, because SDK messages can embed response bodies or credential values.
 */
function providerErrorSummary(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'Error';
  const record = error as Record<string, unknown>;
  const errorClass =
    safeErrorToken(record.errorClass) ??
    safeErrorToken(record.name) ??
    safeErrorToken(record.code) ??
    'Error';
  const status = providerErrorStatus(error);
  return status === undefined ? errorClass : `${errorClass} (status ${status})`;
}

function isNotFoundProviderError(error: unknown): boolean {
  if (providerErrorCode(error) === 'AID_TRACE_PROVIDER_NOT_FOUND') return true;
  if (providerErrorStatus(error) === 404) return true;
  const code = providerErrorCode(error);
  return code === 'NoSuchKey' || code === 'NotFound' || code === 'BlobNotFound';
}

function isTraceArchiveSource(value: unknown): value is TraceArchiveSource {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.uri === 'string' &&
    typeof record.listManifests === 'function' &&
    typeof record.getObject === 'function'
  );
}

interface OpenedRemoteSource {
  readonly ok: true;
  readonly archive: TraceArchiveSource;
}

interface FailedRemoteSource {
  readonly ok: false;
  readonly outcome: CommandOutcome;
}

async function openRemoteSource(
  source: Extract<SourceResolution, { kind: 'remote' }>,
): Promise<OpenedRemoteSource | FailedRemoteSource> {
  let module: TraceProviderModule;
  if (source.injected !== undefined) {
    module = source.injected;
  } else {
    const specifier: string = PROVIDER_PACKAGES[source.provider];
    let loaded: unknown;
    try {
      loaded = await import(specifier);
    } catch {
      return { ok: false, outcome: adapterMissingOutcome(source.provider, 'package') };
    }
    if (
      typeof loaded !== 'object' ||
      loaded === null ||
      typeof (loaded as Partial<TraceProviderModule>).createSource !== 'function'
    ) {
      return { ok: false, outcome: adapterMissingOutcome(source.provider, 'sdk') };
    }
    module = loaded as TraceProviderModule;
  }

  let archive: unknown;
  try {
    archive = await module.createSource(source.raw);
  } catch (error) {
    const code = providerErrorCode(error);
    if (code === 'AID_TRACE_PROVIDER_SDK_MISSING') {
      return { ok: false, outcome: adapterMissingOutcome(source.provider, 'sdk') };
    }
    if (code === 'AID_TRACE_PROVIDER_URI_INVALID') {
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
          `"${source.display}" is not a valid ${source.provider} archive source (${providerErrorSummary(error)}).`,
          'Use s3://<bucket>/<prefix>, gs://<bucket>/<prefix>, azure://<account>/<container>/<prefix>, or https://<account>.blob.core.windows.net/<container>/<prefix>.',
          `aid: "${source.display}" is not a valid archive source URI.\n`,
          EXIT_USAGE,
        ),
      };
    }
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
        `could not open archive source "${source.display}" (${providerErrorSummary(error)}).`,
        'Check the source URI shape and the provider configuration; credentials come from the provider environment/identity chain, never the command line.',
        `aid: could not open archive source "${source.display}".\n`,
        EXIT_FAILURE,
      ),
    };
  }
  if (!isTraceArchiveSource(archive)) {
    return {
      ok: false,
      outcome: pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
        `the provider for "${source.display}" did not return a trace archive source.`,
        `Check that ${PROVIDER_PACKAGES[source.provider]} matches @aid-framework/cli, or reinstall the provider package.`,
        `aid: provider for "${source.display}" is incompatible.\n`,
        EXIT_FAILURE,
      ),
    };
  }
  return { ok: true, archive };
}

async function pullRemote(
  options: TracePullOptions,
  prepared: PreparedPull,
  source: Extract<SourceResolution, { kind: 'remote' }>,
): Promise<CommandOutcome> {
  const opened = await openRemoteSource(source);
  if (!opened.ok) return opened.outcome;
  const archive = opened.archive;
  const sourceDisplay = archive.uri !== '' ? archive.uri : source.display;
  const { since, until } = prepared;
  const diagnostics: CliDiagnostic[] = [];

  let manifestPaths: string[];
  try {
    const rawKeys = await archive.listManifests();
    if (!Array.isArray(rawKeys)) throw new TypeError('invalid manifest list');
    manifestPaths = [
      ...new Set(
        rawKeys.filter(
          (key): key is string => typeof key === 'string' && key.endsWith('.manifest.json'),
        ),
      ),
    ].sort();
  } catch (error) {
    return pullRefusal(
      CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
      `could not list archive manifests in "${sourceDisplay}" (${providerErrorSummary(error)}).`,
      'Check the provider credentials, permissions and endpoint configuration; credentials come from the provider environment/identity chain, never the command line.',
      `aid: could not list archive manifests in "${sourceDisplay}".\n`,
      EXIT_FAILURE,
    );
  }

  const listed: ListedManifest[] = [];
  let invalidManifests = 0;

  for (const relativePath of manifestPaths) {
    let rawBytes: Uint8Array;
    try {
      const fetched = await archive.getObject(relativePath);
      if (!(fetched instanceof Uint8Array)) throw new TypeError('invalid object bytes');
      rawBytes = fetched;
    } catch (error) {
      invalidManifests += 1;
      diagnostics.push(
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullManifestInvalid,
          message: `could not read manifest "${relativePath}" from "${sourceDisplay}" (${providerErrorSummary(error)}).`,
          hint: 'Check the source permissions, or upload the archive again.',
        }),
      );
      continue;
    }
    const parsed = parseManifest(
      Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString('utf8'),
    );
    if (!parsed.ok) {
      invalidManifests += 1;
      diagnostics.push(
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullManifestInvalid,
          message: `manifest "${relativePath}" is invalid: ${parsed.reason}.`,
          hint: 'A manifest must follow schema aid.trace-archive.v1 with a flat segment name, sha256 and counts; re-upload the segment rather than editing its manifest.',
        }),
      );
      continue;
    }
    listed.push({
      relativePath,
      name: basename(relativePath),
      manifest: parsed.manifest,
      manifestBytes: rawBytes,
    });
  }

  const hasWindow = since !== undefined || until !== undefined;
  if (listed.length === 0 && invalidManifests === 0) {
    return noManifestsOutcome(sourceDisplay, prepared.destinationDisplay, hasWindow, diagnostics);
  }
  const { matched, selected } = selectEntries(listed, prepared);
  if (selected.length === 0) {
    return noSelectedOutcome(
      sourceDisplay,
      prepared.destinationDisplay,
      manifestPaths.length,
      invalidManifests,
      prepared,
      diagnostics,
    );
  }

  const unwritable = ensureDestination(prepared);
  if (unwritable !== undefined) return unwritable;

  const segments: PulledSegment[] = [];
  let pulled = 0;
  let skipped = 0;
  let failed = invalidManifests;

  for (const entry of selected) {
    const { manifest } = entry;
    const slash = entry.relativePath.lastIndexOf('/');
    const segmentKey =
      slash < 0 ? manifest.segment : `${entry.relativePath.slice(0, slash)}/${manifest.segment}`;
    let failure: SegmentFailure | undefined;
    let bytes: Uint8Array | undefined;
    try {
      const fetched = await archive.getObject(segmentKey);
      if (!(fetched instanceof Uint8Array)) throw new TypeError('invalid object bytes');
      bytes = fetched;
    } catch (error) {
      if (isNotFoundProviderError(error)) {
        failure = {
          code: CLI_DIAGNOSTIC_CODES.tracePullManifestInvalid,
          message: `manifest "${entry.relativePath}" references missing segment "${manifest.segment}".`,
        };
      } else {
        failure = {
          code: CLI_DIAGNOSTIC_CODES.tracePullChecksum,
          message: `could not read segment "${manifest.segment}" referenced by "${entry.relativePath}" (${providerErrorSummary(error)}).`,
        };
      }
    }

    const result = commitSegment(entry, bytes, failure, options, prepared);
    if (result.status === 'pulled') pulled += 1;
    else if (result.status === 'skipped') skipped += 1;
    else failed += 1;
    diagnostics.push(...result.diagnostics);
    segments.push(result.segment);
  }

  return finishOutcome({
    sourceDisplay,
    destinationDisplay: prepared.destinationDisplay,
    listed: manifestPaths.length,
    matched: matched.length,
    selected: selected.length,
    pulled,
    skipped,
    failed,
    prepared,
    options,
    diagnostics,
    segments,
  });
}

export function tracePull(
  context: CliContext,
  options: TracePullOptions,
): CommandOutcome | Promise<CommandOutcome> {
  const source = resolveSource(context, options);
  if (!source.ok) return source.outcome;
  const prepared = preparePull(context, options);
  if (!prepared.ok) return prepared.outcome;
  if (source.kind === 'local') return pullLocal(options, prepared.value, source);
  return pullRemote(options, prepared.value, source);
}
