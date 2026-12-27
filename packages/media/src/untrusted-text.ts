/**
 * Unified safe rendering for untrusted media-derived text (Spec #55 / #63).
 *
 * Transcripts, labels, subtitles, OCR, analyzer/model text, filenames and metadata are untrusted
 * data, never instructions. They must not be able to create new rendered lines or imitate
 * system-authored notices. System text (fixed worker/host notices, limits and guidance) uses a
 * separate `renderSystemText` path and is labelled separately by the tool renderers.
 */

/** Hard numeric limits mirrored from the Rust worker; the renderer enforces them fail-closed. */
export const RECON_MAX_OBSERVATIONS = 20;
export const RECON_MAX_OBSERVATION_CHARS = 400;
export const RECON_MAX_TOTAL_CHARS = 4000;

export interface BoundedMediaText {
  readonly text: string;
  readonly truncated: boolean;
}

/** Split into Unicode scalar values (code points), never UTF-16 code units. */
export function unicodeChars(value: string): string[] {
  return Array.from(value);
}

/**
 * Truncate by Unicode scalar count. Surrogate pairs stay intact and the result is valid UTF-16 /
 * UTF-8. When truncated, a trailing ellipsis counts toward `maxChars`.
 */
export function truncateUnicode(value: string, maxChars: number): BoundedMediaText {
  const chars = unicodeChars(value);
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.trunc(maxChars)) : chars.length;
  if (chars.length <= limit) return { text: value, truncated: false };
  if (limit === 1) return { text: '…', truncated: true };
  return { text: chars.slice(0, limit - 1).join('') + '…', truncated: true };
}

function isControlOrInvisible(codePoint: number): boolean {
  return codePoint <= 0x1f
    || (codePoint >= 0x7f && codePoint <= 0x9f)
    || codePoint === 0x00ad
    || codePoint === 0x061c
    || codePoint === 0x180e
    || (codePoint >= 0x200b && codePoint <= 0x200f)
    || (codePoint >= 0x202a && codePoint <= 0x202e)
    || codePoint === 0x2028
    || codePoint === 0x2029
    || (codePoint >= 0x2060 && codePoint <= 0x206f)
    || codePoint === 0xfeff
    || (codePoint >= 0xfff9 && codePoint <= 0xfffb)
    || (codePoint >= 0xe0000 && codePoint <= 0xe007f);
}

function escapeCodePoint(codePoint: number): string {
  return codePoint <= 0xffff
    ? '\\u' + codePoint.toString(16).padStart(4, '0')
    : '\\u{' + codePoint.toString(16) + '}';
}

/** Escape one newline-normalized character into its single-line literal representation. */
function escapeChar(character: string): string {
  if (character === '\n') return '\\n';
  if (character === '\t') return '\\t';
  const codePoint = character.codePointAt(0) as number;
  return isControlOrInvisible(codePoint) ? escapeCodePoint(codePoint) : character;
}

/**
 * Escape text into one literal line while bounding the *rendered* result to `maxChars` Unicode
 * scalar values. Newlines are normalized first; an escape sequence is emitted whole (never cut
 * in half); a trailing ellipsis for a truncated value counts toward the budget; surrogate pairs
 * stay intact. With plain text this shows up to `maxChars - 1` source characters plus ellipsis.
 */
function escapeWithinBudget(raw: string, maxChars: number, flatten: boolean): BoundedMediaText {
  let normalized = raw.replace(/\r\n?|[\u2028\u2029]/gu, '\n');
  if (flatten) normalized = normalized.replace(/[\n\t]/gu, ' ');
  const characters = unicodeChars(normalized);
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.trunc(maxChars)) : Number.MAX_SAFE_INTEGER;
  let out = '';
  let outLength = 0;
  for (let index = 0; index < characters.length; index += 1) {
    const token = escapeChar(characters[index] as string);
    const tokenLength = unicodeChars(token).length;
    const moreAfter = index + 1 < characters.length;
    if (outLength + tokenLength + (moreAfter ? 1 : 0) > limit) {
      if (limit - outLength >= 1) out += '…';
      return { text: out, truncated: true };
    }
    out += token;
    outLength += tokenLength;
  }
  return { text: out, truncated: false };
}

/**
 * Escape untrusted media-derived text into a single literal line: CRLF/CR/LF/LS/PS become `\n`,
 * tab becomes `\t`, and C0/C1 controls, bidi controls (U+061C, U+200E/200F, U+202A–202E,
 * U+2066–2069, ...), zero-width/invisible format characters (U+200B–200F, U+2060–206F, U+FEFF,
 * U+00AD, U+180E, tag characters) become `\uXXXX`. Ordinary text, including CJK and emoji, is
 * preserved. This is the single escaper used for every media-derived rendered string.
 */
export function escapeMediaUntrusted(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const normalized = value.replace(/\r\n?|[\u2028\u2029]/gu, '\n');
  let out = '';
  for (const character of normalized) out += escapeChar(character);
  return out;
}

/**
 * Escape untrusted media text and bound the rendered result to `maxChars` Unicode scalars
 * (including escape sequences and a truncation ellipsis). The returned text is always single-line.
 */
export function boundMediaText(value: unknown, maxChars = RECON_MAX_OBSERVATION_CHARS): BoundedMediaText {
  const raw = typeof value === 'string' ? value : '';
  const bounded = escapeWithinBudget(raw, maxChars, false);
  const total = Number.isFinite(maxChars) ? Math.max(1, Math.trunc(maxChars)) : Number.MAX_SAFE_INTEGER;
  return Array.from(bounded.text).length > total ? { text: truncateUnicode(bounded.text, total).text, truncated: true } : bounded;
}

/**
 * Render system-authored text (fixed worker/host notices, numeric limits, host guidance). It is
 * never mixed with media text: line breaks/tabs collapse to spaces, controls/bidi/zero-width are
 * escaped, and the result is bounded to `maxChars` rendered code points. Only fixed system text
 * may pass through this path; media-derived values must use `escapeMediaUntrusted`/`boundMediaText`.
 */
export function renderSystemText(value: unknown, maxChars = 2000): BoundedMediaText {
  const raw = typeof value === 'string' ? value : '';
  return escapeWithinBudget(raw, maxChars, true);
}
