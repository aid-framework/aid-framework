/**
 * Finding the directory `aid cost` and `aid trace` both read.
 *
 * The two commands answer different questions about the same files, so they must agree
 * on which files those are. Discovery lives here rather than in either command: if one
 * of them grew its own default, `cost` could report a directory `trace` refused, and
 * nothing would explain the difference.
 *
 * Both outcomes are wrong invocations, so both exit `2`: no directory was named and
 * `AID_TRACE_DIR` is unset, or the named path is not a directory. Neither says anything
 * about the project, which is why neither is `1`.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

import type { CliContext } from './context.js';
import { CLI_DIAGNOSTIC_CODES, cliError } from './diagnostics.js';
import { EXIT_USAGE } from './exit.js';
import type { CommandOutcome } from './output.js';
import { outcome } from './output.js';
import type { TraceSpan } from './trace.js';
import { parseTraceLines } from './trace.js';
import type { ArchiveManifest } from './trace-manifest.js';
import { parseManifest, sha256Hex } from './trace-manifest.js';

/** The variable the runtimes read. Named here, not imported, because it is a runtime knob. */
export const TRACE_DIR_ENV = 'AID_TRACE_DIR';

/** Everything one trace directory yielded, with failures counted rather than thrown. */
export interface TraceDir {
  /** The trace data entries (`.jsonl` and `.jsonl.gz`), sorted, so two reads agree. */
  readonly files: readonly string[];
  readonly spans: readonly TraceSpan[];
  /** Lines that were not a span. */
  readonly skipped: number;
  /**
   * Files (or manifests) that existed but could not be read or failed verification.
   * A corrupt archive segment is counted here and its contents are never parsed.
   */
  readonly unreadable: number;
  /** Segments whose bytes did not match the manifest's SHA-256. */
  readonly checksumFailures: readonly string[];
  /** Manifests or compressed segments that were invalid, missing, or unreadable. */
  readonly manifestErrors: readonly string[];
  /**
   * Legacy files read without a manifest while the directory also holds archive
   * manifests. They are still parsed (a flat directory can mix both), and callers warn
   * that they were not checksum-verified.
   */
  readonly unverified: readonly string[];
}

/**
 * Read every trace file directly inside `absolute`: legacy flat `.jsonl` files and
 * archive `.jsonl.gz` segments.
 *
 * A file that cannot be read is **counted and skipped**, for the same reason a bad line
 * is: one unreadable file must not hide the spans in the others, and the caller decides
 * whether the count fails the run. Subdirectories are ignored -- the sink writes flat
 * files, and walking a tree would silently mix in traces the caller did not point at.
 *
 * When a `.jsonl.gz` segment has a sidecar manifest, its compressed bytes are verified
 * against the manifest's SHA-256 before gunzip or parse; a missing, malformed or
 * mismatching manifest leaves the segment unread and counted. Legacy `.jsonl` files
 * remain readable with no manifest, as they were before the archive existed.
 *
 * The exception is the directory itself: `readdirSync` throws when it is missing or is
 * not a directory, and the caller has to have checked that before it can say anything
 * useful about it.
 */
export function readTraceDir(absolute: string): TraceDir {
  const entries = readdirSync(absolute, { withFileTypes: true }).filter((entry) => entry.isFile());
  const names = entries.map((entry) => entry.name);
  const compressed = names.filter((name) => name.endsWith('.jsonl.gz'));
  const compressedSet = new Set(compressed);
  const files = names
    .filter(
      (name) =>
        name.endsWith('.jsonl.gz') || (name.endsWith('.jsonl') && !compressedSet.has(`${name}.gz`)),
    )
    .sort();
  const manifestNames = names.filter((name) => name.endsWith('.manifest.json')).sort();
  const archiveMode = manifestNames.length > 0;

  const manifests = new Map<string, ArchiveManifest>();
  const manifestErrors: string[] = [];
  let unreadable = 0;

  for (const name of manifestNames) {
    let text: string;
    try {
      text = readFileSync(join(absolute, name), 'utf8');
    } catch {
      manifestErrors.push(name);
      unreadable += 1;
      continue;
    }
    const parsed = parseManifest(text);
    if (!parsed.ok) {
      manifestErrors.push(name);
      unreadable += 1;
      continue;
    }
    if (manifests.has(parsed.manifest.segment)) {
      manifestErrors.push(name);
      unreadable += 1;
      continue;
    }
    manifests.set(parsed.manifest.segment, parsed.manifest);
  }

  const spans: TraceSpan[] = [];
  let skipped = 0;
  const checksumFailures: string[] = [];
  const unverified: string[] = [];
  const fileSet = new Set(files);

  for (const name of files) {
    if (name.endsWith('.jsonl')) {
      if (archiveMode) unverified.push(name);
      let text: string;
      try {
        text = readFileSync(join(absolute, name), 'utf8');
      } catch {
        unreadable += 1;
        continue;
      }
      const parsed = parseTraceLines(text);
      spans.push(...parsed.spans);
      skipped += parsed.skipped;
      continue;
    }
    const manifest = manifests.get(name);
    if (manifest === undefined) {
      // An archive segment requires its sidecar manifest; without one the segment is
      // not a committed archive object and must not be read.
      manifestErrors.push(name);
      unreadable += 1;
      continue;
    }
    let compressed: Buffer;
    try {
      compressed = readFileSync(join(absolute, name));
    } catch {
      unreadable += 1;
      continue;
    }
    if (sha256Hex(compressed) !== manifest.sha256) {
      checksumFailures.push(name);
      unreadable += 1;
      continue;
    }
    let text: string;
    try {
      text = gunzipSync(compressed).toString('utf8');
    } catch {
      manifestErrors.push(name);
      unreadable += 1;
      continue;
    }
    const parsed = parseTraceLines(text);
    spans.push(...parsed.spans);
    skipped += parsed.skipped;
  }

  // A manifest whose segment is absent is a broken commit, not an empty segment.
  for (const [segment] of manifests) {
    if (!fileSet.has(segment)) {
      manifestErrors.push(segment);
      unreadable += 1;
    }
  }

  return {
    files,
    spans,
    skipped,
    unreadable,
    checksumFailures,
    manifestErrors,
    unverified,
  };
}

/** A directory relative to the cwd when it is below it, else the absolute path. */
export function displayPath(cwd: string, absolute: string): string {
  const path = relative(cwd, absolute);
  if (path === '') return '.';
  if (path.startsWith('..') || isAbsolute(path)) return absolute;
  return path.split(sep).join('/');
}

export type TraceDirResolution =
  | { readonly kind: 'ok'; readonly absolute: string; readonly shown: string }
  | { readonly kind: 'refused'; readonly outcome: CommandOutcome };

/**
 * Where the directory is, before asking whether it exists.
 *
 * Split from the existence check so `cost` can validate `--since` in the order it always
 * has: a missing directory is reported first, then a bad date, then a path that is not a
 * directory. A command that showed those in a different order would be telling the caller
 * to fix the second thing while the first is still wrong.
 *
 * An all-whitespace variable is treated as unset: a shell that exported an empty value
 * meant "nothing", and resolving it to the cwd would read whatever happened to be there.
 */
export function locateTraceDir(
  context: CliContext,
  argument: string | undefined,
  command: string,
  usage = '<dir>',
): TraceDirResolution {
  const configured = argument ?? context.env[TRACE_DIR_ENV]?.trim();
  if (configured === undefined || configured.trim() === '') {
    return {
      kind: 'refused',
      outcome: outcome({
        command,
        exitCode: EXIT_USAGE,
        diagnostics: [
          cliError({
            code: CLI_DIAGNOSTIC_CODES.traceDirMissing,
            message: `no trace directory: \`aid ${command}\` needs one to read.`,
            hint: `Pass it as \`aid ${command} ${usage}\`, or set ${TRACE_DIR_ENV} to the directory the runtime writes to.`,
          }),
        ],
        text: `aid: no trace directory. Pass one, or set ${TRACE_DIR_ENV}.\n`,
      }),
    };
  }

  const absolute = resolve(context.cwd, configured);
  return { kind: 'ok', absolute, shown: displayPath(context.cwd, absolute) };
}

/**
 * Confirm a located directory is one, refusing with `2` when it is not.
 *
 * A path that exists but is a file is refused the same way as one that does not: neither
 * is a directory this command can read, and the fix is the same.
 */
export function confirmTraceDir(
  located: { readonly absolute: string; readonly shown: string },
  command: string,
): TraceDirResolution {
  const { absolute, shown } = located;

  let isDirectory = false;
  try {
    isDirectory = statSync(absolute).isDirectory();
  } catch {
    isDirectory = false;
  }

  if (!isDirectory) {
    return {
      kind: 'refused',
      outcome: outcome({
        command,
        exitCode: EXIT_USAGE,
        diagnostics: [
          cliError({
            code: CLI_DIAGNOSTIC_CODES.traceDirNotFound,
            message: `"${shown}" is not a directory.`,
            hint: `Point \`aid ${command}\` at the directory ${TRACE_DIR_ENV} names, or unset it to be told which is missing.`,
          }),
        ],
        text: `aid: "${shown}" is not a directory.\n`,
      }),
    };
  }

  return { kind: 'ok', absolute, shown };
}

/** Locate and confirm in one call, for a command that has nothing to check in between. */
export function resolveTraceDir(
  context: CliContext,
  argument: string | undefined,
  command: string,
  usage = '<dir>',
): TraceDirResolution {
  const located = locateTraceDir(context, argument, command, usage);
  if (located.kind === 'refused') return located;
  return confirmTraceDir(located, command);
}
