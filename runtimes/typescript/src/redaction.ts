/**
 * Value-bound redaction for recorded traces.
 *
 * `observability.redact` names fields, not literal values. A field name cannot be
 * stripped out of prose, so the runtime binds the field to the value that entered a
 * rendered prompt or a structured tool call's arguments and removes that substring
 * from the recorded copy only. What the model receives is never rewritten.
 *
 * A pipeline learns values from the variables it interpolated. An agent run has no
 * render, so it learns values from the structured records it handles: the arguments of
 * the tool calls its model composes, recursing through nested objects and lists.
 * Free text the caller sent carries no field name and is therefore outside this
 * boundary, which is the same limit the Python runtime states.
 */

/** What replaces a stripped value. The field name, not the value. */
export const REDACTED_FORMAT = '[redacted:{name}]';

/** One `(name, value)` pair bound when a payload was rendered or inspected. */
export type Redaction = readonly [name: string, value: string];

function usable(pairs: readonly Redaction[]): Redaction[] {
  return pairs.filter(([, value]) => value.trim() !== '');
}

/**
 * Bind declared field names to the string values a structured payload carries.
 *
 * Only strings are bound: a number or boolean has no text to match in prose, and
 * binding `"1"` would rewrite every digit in the transcript rather than protect one
 * field. A name may bind more than one value, and every bound value is stripped.
 */
export function bindRedactions(names: Iterable<string>, payload: unknown): Redaction[] {
  const wanted = new Set(names);
  if (wanted.size === 0) return [];
  const bound: Redaction[] = [];
  bindInto(wanted, payload, bound);
  return bound;
}

function bindInto(wanted: ReadonlySet<string>, payload: unknown, bound: Redaction[]): void {
  if (Array.isArray(payload)) {
    for (const item of payload) bindInto(wanted, item, bound);
    return;
  }
  if (typeof payload !== 'object' || payload === null || payload instanceof Date) return;
  for (const [key, value] of Object.entries(payload)) {
    if (wanted.has(key) && typeof value === 'string') {
      if (value.trim() !== '' && !bound.some(([name, held]) => name === key && held === value)) {
        bound.push([key, value]);
      }
    } else {
      bindInto(wanted, value, bound);
    }
  }
}

/**
 * Replace every occurrence of a bound value with `[redacted:name]`.
 *
 * Longest value first: where one value contains another, the shorter pass would
 * otherwise leave a fragment of the longer one on either side of its marker.
 */
export function redactValues(text: string, pairs: readonly Redaction[]): string {
  if (text === '' || pairs.length === 0) return text;
  let redacted = text;
  for (const [name, value] of usable(pairs).sort(
    (left, right) => right[1].length - left[1].length,
  )) {
    redacted = redacted.split(value).join(REDACTED_FORMAT.replace('{name}', name));
  }
  return redacted;
}
