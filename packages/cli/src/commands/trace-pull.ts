/**
 * `aid trace pull` — materialize archive segments locally for `trace`, `cost` and `export`.
 *
 * The command is read-only against its source: it lists manifest objects under the
 * source prefix, filters them by their manifest's time range, verifies each selected
 * segment's SHA-256 and record schema, and writes a flat local directory of
 * `.jsonl.gz` files plus their manifests. It never reads an orphan data object (one with
 * no manifest), never deletes or moves anything remote, and never accepts credentials on
 * the command line: cloud providers will be reached through optional adapters that use
 * the standard environment/identity chain (Phase 3).
 *
 * Exit codes:
 *
 * - `2` for a wrong invocation, an unknown/unsupported provider URI, or a source with no
 *   archive manifests to select.
 * - `1` for a corrupt or missing segment, an invalid manifest, an overwrite the caller
 *   did not authorize with `--force`, or a destination that cannot be written; other
 *   segments are still processed and the counts are reported.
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
}

interface ListedManifest {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly name: string;
  readonly manifest: ArchiveManifest;
  readonly manifestBytes: Buffer;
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
  | { readonly ok: true; readonly absolute: string; readonly display: string }
  | { readonly ok: false; readonly outcome: CommandOutcome };

function pullRefusal(
  code: Parameters<typeof cliError>[0]['code'],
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

function resolveSource(context: CliContext, raw: string | undefined): SourceResolution {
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
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.tracePullSourceInvalid,
          `"${value}" is not a valid archive source URI.`,
          'Use a local path, file:// URI to a directory, or an installed provider adapter.',
          `aid: "${value}" is not a valid archive source URI.\n`,
          EXIT_USAGE,
        ),
      };
    }
    if (parsed.protocol !== 'file:') {
      const provider = parsed.protocol.replace(/:$/, '');
      const known = provider === 'gs' ? 'gcs' : provider === 'az' ? 'azure-blob' : provider;
      const providerName = (ARCHIVE_KINDS as readonly string[]).includes(known) ? known : provider;
      return {
        ok: false,
        outcome: pullRefusal(
          CLI_DIAGNOSTIC_CODES.tracePullAdapterMissing,
          `no installed adapter can read "${providerName}://" sources; this build pulls local filesystem and file:// sources only.`,
          'Install the matching optional CLI provider package when it is available, or upload/mount the archive locally and pass its path.',
          `aid: trace pull has no adapter for "${providerName}".\n`,
          EXIT_USAGE,
        ),
      };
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
  return { ok: true, absolute, display: displayPath(context.cwd, absolute) };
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

export function tracePull(context: CliContext, options: TracePullOptions): CommandOutcome {
  const source = resolveSource(context, options.from);
  if (!source.ok) return source.outcome;

  const destinationRaw = options.to?.trim();
  if (destinationRaw === undefined || destinationRaw === '') {
    return pullRefusal(
      CLI_DIAGNOSTIC_CODES.tracePullDestinationRequired,
      'no destination directory: set --to <dir> so pulled segments have a local directory.',
      'Pass --to artifacts/<deployment>; it will contain flat .jsonl.gz segments and their manifests.',
      'aid: --to <dir> is required.\n',
      EXIT_USAGE,
    );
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
      return pullRefusal(
        CLI_DIAGNOSTIC_CODES.traceSinceInvalid,
        `${flag} ${value} is not a date this command understands.`,
        'Use YYYY-MM-DD (UTC midnight), or an ISO 8601 instant with an explicit Z or offset.',
        `aid: ${flag} ${value} is not a valid date.\n`,
        EXIT_USAGE,
      );
    }
    if (flag === '--since') since = parsed;
    else until = parsed;
  }
  if (since !== undefined && until !== undefined && since > until) {
    return pullRefusal(
      CLI_DIAGNOSTIC_CODES.traceSinceInvalid,
      `--since ${since} is after --until ${until}: the window contains no instants.`,
      'Pass --since at or before --until, or omit one bound.',
      'aid: --since is after --until.\n',
      EXIT_USAGE,
    );
  }

  let limit: number | undefined;
  if (options.limit !== undefined) {
    const raw = options.limit.trim();
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
      return pullRefusal(
        CLI_DIAGNOSTIC_CODES.tracePullLimitInvalid,
        `--limit ${options.limit} must be a positive integer.`,
        'Pass --limit <n> with n >= 1 to bound the number of newest matching segments.',
        `aid: --limit must be a positive integer.\n`,
        EXIT_USAGE,
      );
    }
    limit = Number(raw);
  }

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
      absolutePath,
      name: basename(relativePath),
      manifest: parsed.manifest,
      manifestBytes: rawBytes,
    });
  }

  const hasWindow = since !== undefined || until !== undefined;
  if (listed.length === 0 && invalidManifests === 0) {
    if (hasWindow) {
      diagnostics.push(
        cliWarning({
          code: CLI_DIAGNOSTIC_CODES.tracePullEmpty,
          message: `no archive manifests under "${source.display}".`,
          hint: 'Check --from names the archive root or deployment prefix, and that segments have been committed.',
        }),
      );
      return outcome({
        command: 'trace pull',
        exitCode: EXIT_OK,
        fields: {
          source: source.display,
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
      `no archive manifests under "${source.display}".`,
      'Point --from at the archive root or deployment prefix that holds <service>/<yyyy>/<mm>/<dd>/*.manifest.json, or run the application with observability.archive configured and AID_TRACE_ARCHIVE_URI set.',
      'aid: no archive manifests found.\n',
      EXIT_USAGE,
    );
  }

  const matched = listed.filter((entry) =>
    since === undefined && until === undefined
      ? true
      : overlapsWindow(entry.manifest, since, until),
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

  if (selected.length === 0) {
    if (hasWindow) {
      diagnostics.push(
        cliWarning({
          code: CLI_DIAGNOSTIC_CODES.tracePullEmpty,
          message: `no archive manifest matches the requested window in "${source.display}".`,
          hint: 'Widen --since/--until, or list the manifests to confirm the segment timestamps.',
        }),
      );
      return outcome({
        command: 'trace pull',
        exitCode: invalidManifests > 0 ? EXIT_FAILURE : EXIT_OK,
        fields: {
          source: source.display,
          destination: destinationDisplay,
          listed: manifestPaths.length,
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
        message: `no archive manifest under "${source.display}" could be selected.`,
        hint: 'Check the manifests are valid and list the archive again.',
      }),
    );
    return outcome({
      command: 'trace pull',
      exitCode: EXIT_FAILURE,
      fields: {
        source: source.display,
        destination: destinationDisplay,
        listed: manifestPaths.length,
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

  try {
    mkdirSync(destination, { recursive: true });
  } catch {
    return pullRefusal(
      CLI_DIAGNOSTIC_CODES.tracePullUnwritable,
      `could not create destination directory "${destinationDisplay}".`,
      'Check the path is a writable directory, or pass --to somewhere writable.',
      `aid: could not create "${destinationDisplay}".\n`,
      EXIT_FAILURE,
    );
  }

  const segments: PulledSegment[] = [];
  let pulled = 0;
  let skipped = 0;
  let failed = invalidManifests;

  for (const entry of selected) {
    const { manifest } = entry;
    const sourceDir = dirname(entry.absolutePath);
    const sourceSegment = join(sourceDir, manifest.segment);
    let failure: { code: Parameters<typeof cliError>[0]['code']; message: string } | undefined;
    let bytes: Buffer | undefined;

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
      failed += 1;
      diagnostics.push(
        cliError({
          code: failure?.code ?? CLI_DIAGNOSTIC_CODES.tracePullChecksum,
          message: failure?.message ?? `segment "${manifest.segment}" failed verification.`,
          hint: 'The source segment is corrupt or incomplete. Re-run the application/uploader to commit a fresh segment; pulling never repairs or overwrites the source.',
        }),
      );
      segments.push({
        segment: manifest.segment,
        sha256: manifest.sha256,
        spanCount: manifest.span_count,
        traceCount: manifest.trace_count,
        startedAt: manifest.started_at,
        endedAt: manifest.ended_at,
        status: 'failed',
      });
      continue;
    }

    const manifestBytes = entry.manifestBytes;
    const destSegment = join(destination, manifest.segment);
    const destManifest = join(destination, entry.name);
    const destPlain = join(destination, manifest.segment.slice(0, -'.jsonl.gz'.length) + '.jsonl');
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
      failed += 1;
      diagnostics.push(
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullWouldOverwrite,
          message: `"${destinationDisplay}" already holds a different file for segment "${manifest.segment}".`,
          hint: 'Pass --force to replace mismatching destination files, or pull into a fresh --to directory.',
        }),
      );
      segments.push({
        segment: manifest.segment,
        sha256: manifest.sha256,
        spanCount: manifest.span_count,
        traceCount: manifest.trace_count,
        startedAt: manifest.started_at,
        endedAt: manifest.ended_at,
        status: 'failed',
      });
      continue;
    }

    const plainDone = !options.decompress || plainState === 'matching';
    if (segmentState === 'matching' && manifestState === 'matching' && plainDone) {
      skipped += 1;
      segments.push({
        segment: manifest.segment,
        sha256: manifest.sha256,
        spanCount: manifest.span_count,
        traceCount: manifest.trace_count,
        startedAt: manifest.started_at,
        endedAt: manifest.ended_at,
        status: 'skipped',
      });
      continue;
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
      failed += 1;
      const reason =
        error instanceof Error
          ? ((error as NodeJS.ErrnoException).code ?? error.message)
          : String(error);
      diagnostics.push(
        cliError({
          code: CLI_DIAGNOSTIC_CODES.tracePullUnwritable,
          message: `could not write segment "${manifest.segment}" into "${destinationDisplay}" (${reason}).`,
          hint: 'Check the destination is writable and has free space; an existing verified file is skipped on the next run.',
        }),
      );
      segments.push({
        segment: manifest.segment,
        sha256: manifest.sha256,
        spanCount: manifest.span_count,
        traceCount: manifest.trace_count,
        startedAt: manifest.started_at,
        endedAt: manifest.ended_at,
        status: 'failed',
      });
      continue;
    }

    pulled += 1;
    segments.push({
      segment: manifest.segment,
      sha256: manifest.sha256,
      spanCount: manifest.span_count,
      traceCount: manifest.trace_count,
      startedAt: manifest.started_at,
      endedAt: manifest.ended_at,
      status: 'pulled',
    });
  }

  const exitCode = failed > 0 ? EXIT_FAILURE : EXIT_OK;
  const fields = {
    source: source.display,
    destination: destinationDisplay,
    listed: manifestPaths.length,
    matched: matched.length,
    selected: selected.length,
    pulled,
    skipped,
    failed,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(limit === undefined ? {} : { limit }),
    decompress: options.decompress,
    segments,
  };
  const windowText =
    since === undefined && until === undefined ? '' : ` (${since ?? 'start'} .. ${until ?? 'now'})`;
  return outcome({
    command: 'trace pull',
    exitCode,
    fields,
    diagnostics,
    text: [
      `pulled: ${group(pulled)} segment(s) into ${destinationDisplay}${windowText}`,
      `listed ${group(manifestPaths.length)} manifest(s), matched ${group(matched.length)}, selected ${group(selected.length)}: ${group(pulled)} pulled, ${group(skipped)} skipped, ${group(failed)} failed`,
    ].join('\n'),
  });
}
