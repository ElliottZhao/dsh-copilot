/** Deterministic lexical search tokenizer, scorer, excerpting and index signatures (no I/O, no locale dependence). */
import { createHash } from 'node:crypto';
import {
  MEDIA_SEARCH_EXCERPT_MAX_CHARS,
} from './contracts.ts';

const HAN = /\p{Script=Han}/u;
const WORD = /[\p{L}\p{N}]/u;
const UPPER = /\p{Lu}/u;
const LOWER = /\p{Ll}/u;
const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;
const CONNECTORS = new Set(['_', '-', '.']);

function isHan(ch: string): boolean { return HAN.test(ch); }
function isWord(ch: string): boolean { return WORD.test(ch); }
function isUpper(ch: string): boolean { return UPPER.test(ch); }
function isLower(ch: string): boolean { return LOWER.test(ch); }
function isLetter(ch: string): boolean { return LETTER.test(ch); }
function isDigit(ch: string): boolean { return DIGIT.test(ch); }

function splitCamelAndDigits(piece: string): string[] {
  const chars = Array.from(piece);
  const segments: string[] = [];
  let current = '';
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index] as string;
    if (current.length === 0) { current = ch; continue; }
    const currentChars = Array.from(current);
    const prev = currentChars[currentChars.length - 1] as string;
    const next = chars[index + 1];
    const boundary = (isUpper(ch) && (isLower(prev) || isDigit(prev)))
      || (isUpper(prev) && isUpper(ch) && next !== undefined && isLower(next))
      || (isDigit(ch) && isLetter(prev))
      || (isLetter(ch) && isDigit(prev));
    if (boundary) { segments.push(current); current = ch; } else current += ch;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function pushUnique(out: string[], token: string): void {
  if (token.length > 0 && !out.includes(token)) out.push(token);
}

/**
 * Deterministic tokenization used for both documents and queries:
 * - Han runs become unigrams + overlapping bigrams for documents; queries use bigrams (or one unigram for a single Han character).
 * - Latin/identifier runs are NFKC-normalized and lowercased; whole compact identifiers, separator-delimited pieces,
 *   and camelCase / letter-digit components are all indexed, so "media_search", "MediaSearch" and "search" meet.
 * Tokenization is purely lexical and locale-independent.
 */
export function tokenizeMediaSearchText(text: string, mode: 'document' | 'query'): string[] {
  const chars = Array.from(text.normalize('NFKC'));
  const tokens: string[] = [];
  let index = 0;
  while (index < chars.length) {
    const ch = chars[index] as string;
    if (isHan(ch)) {
      let run = '';
      while (index < chars.length && isHan(chars[index] as string)) { run += chars[index] as string; index += 1; }
      const runChars = Array.from(run);
      const runTokens: string[] = [];
      if (mode === 'document' || runChars.length === 1) {
        for (const item of runChars) pushUnique(runTokens, item);
      }
      if (runChars.length >= 2) {
        for (let i = 0; i + 1 < runChars.length; i += 1) pushUnique(runTokens, (runChars[i] as string) + (runChars[i + 1] as string));
      }
      for (const token of runTokens) tokens.push(token);
      continue;
    }
    if (isWord(ch)) {
      let chunk = '';
      while (index < chars.length) {
        const current = chars[index] as string;
        if (isWord(current)) { chunk += current; index += 1; continue; }
        if (CONNECTORS.has(current) && chunk.length > 0 && index + 1 < chars.length && isWord(chars[index + 1] as string)) {
          chunk += current; index += 1; continue;
        }
        break;
      }
      const chunkTokens: string[] = [];
      const pieces = chunk.split(/[_.\-]+/u).filter((piece) => piece.length > 0);
      pushUnique(chunkTokens, pieces.map((piece) => piece.toLowerCase()).join(''));
      for (const piece of pieces) {
        pushUnique(chunkTokens, piece.toLowerCase());
        for (const segment of splitCamelAndDigits(piece)) pushUnique(chunkTokens, segment.toLowerCase());
      }
      for (const token of chunkTokens) tokens.push(token);
      continue;
    }
    index += 1;
  }
  if (mode === 'query') {
    const unique: string[] = [];
    for (const token of tokens) pushUnique(unique, token);
    return unique;
  }
  return tokens;
}

export interface MediaSearchQueryInfo {
  readonly raw: string;
  readonly phrase: string;
  readonly terms: readonly string[];
  readonly ftsExpression: string;
}

function normalizedForPhrase(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

export function prepareMediaSearchQuery(raw: string): MediaSearchQueryInfo {
  const terms = tokenizeMediaSearchText(raw, 'query');
  const ftsExpression = terms.map((term) => '"' + term.replace(/"/gu, '""') + '"').join(' OR ');
  return Object.freeze({ raw, phrase: normalizedForPhrase(raw), terms: Object.freeze(terms), ftsExpression });
}

export function searchIndexTokens(text: string): string {
  return tokenizeMediaSearchText(text, 'document').join(' ');
}

export interface MediaSearchExcerpt {
  readonly excerpt: string;
  readonly excerptTruncated: boolean;
}

function isLowSurrogate(code: number): boolean { return code >= 0xDC00 && code <= 0xDFFF; }

/** A bounded deterministic excerpt centered on the first matched term/phrase in the evidence text. */
export function buildMediaSearchExcerpt(text: string, normalizedText: string, terms: readonly string[], phrase: string): MediaSearchExcerpt {
  const max = MEDIA_SEARCH_EXCERPT_MAX_CHARS;
  if (text.length <= max) return { excerpt: text, excerptTruncated: false };
  let anchor = -1;
  if (normalizedText.length === text.length) {
    if (phrase.length > 0) {
      const found = normalizedText.indexOf(phrase);
      if (found >= 0) anchor = found;
    }
    if (anchor < 0) {
      for (const term of terms) {
        const found = normalizedText.indexOf(term);
        if (found >= 0 && (anchor < 0 || found < anchor)) anchor = found;
      }
    }
  }
  if (anchor < 0) anchor = 0;
  const windowSize = max - 2;
  let start = Math.max(0, anchor - 40);
  let end = Math.min(text.length, start + windowSize);
  if (end - start < windowSize) start = Math.max(0, end - windowSize);
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start -= 1;
  if (end < text.length && end >= 2 && isLowSurrogate(text.charCodeAt(end))) end -= 1;
  if (start < 0) start = 0;
  if (end <= start) end = Math.min(text.length, start + windowSize);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  let excerpt = prefix + text.slice(start, end) + suffix;
  if (excerpt.length > max) excerpt = excerpt.slice(0, max);
  return { excerpt, excerptTruncated: true };
}

export interface MediaSearchScore {
  readonly score: number;
  readonly matchReason: string;
  readonly matchedTerms: readonly string[];
  readonly matchedTermCount: number;
  readonly phraseMatch: boolean;
  readonly occurrences: number;
}

const MATCHED_TERMS_OUTPUT_LIMIT = 8;

/**
 * Deterministic lexical score in [0,1]:
 *   0.70 * (matched query terms / all query terms)
 * + 0.20 * (exact normalized phrase present)
 * + 0.10 * min(1, total matched-term occurrences / 5)
 * Rounded to six decimals. Ties are broken by phrase match, earlier interval, then evidence id.
 */
export function scoreMediaSearchText(text: string, query: MediaSearchQueryInfo): (MediaSearchScore & MediaSearchExcerpt) | undefined {
  if (query.terms.length === 0) return undefined;
  const docTokens = tokenizeMediaSearchText(text, 'document');
  const counts = new Map<string, number>();
  for (const token of docTokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  const matched: string[] = [];
  let occurrences = 0;
  for (const term of query.terms) {
    const count = counts.get(term) ?? 0;
    if (count > 0) { matched.push(term); occurrences += count; }
  }
  if (matched.length === 0) return undefined;
  const normalizedText = text.normalize('NFKC').toLowerCase();
  const phraseMatch = query.phrase.length > 0 && normalizedText.replace(/\s+/gu, '').includes(query.phrase);
  const coverage = matched.length / query.terms.length;
  const score = Math.round((0.7 * coverage + 0.2 * (phraseMatch ? 1 : 0) + 0.1 * Math.min(1, occurrences / 5)) * 1_000_000) / 1_000_000;
  const matchReason = (phraseMatch ? 'exact phrase match' : 'term match') + '; matched ' + matched.length + '/' + query.terms.length + ' query term(s)';
  const excerpt = buildMediaSearchExcerpt(text, normalizedText, matched, query.phrase);
  return {
    score, matchReason, matchedTerms: Object.freeze(matched.slice(0, MATCHED_TERMS_OUTPUT_LIMIT)), matchedTermCount: matched.length,
    phraseMatch, occurrences, ...excerpt,
  };
}

export interface MediaSearchComparableHit {
  readonly score: number;
  readonly phraseMatch: boolean;
  readonly startMs: number;
  readonly endMs: number;
  readonly evidenceId: string;
}

/** Higher score first, then phrase match, earlier start, shorter interval and finally evidence id. */
export function compareMediaSearchHits(a: MediaSearchComparableHit, b: MediaSearchComparableHit): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.phraseMatch !== b.phraseMatch) return a.phraseMatch ? -1 : 1;
  if (a.startMs !== b.startMs) return a.startMs - b.startMs;
  if (a.endMs !== b.endMs) return a.endMs - b.endMs;
  return a.evidenceId < b.evidenceId ? -1 : (a.evidenceId > b.evidenceId ? 1 : 0);
}

export interface MediaSearchIndexDoc {
  readonly evidenceId: string;
  readonly tokens: string;
}

/** Stable signature of the complete expected document set for one media asset. */
export function mediaSearchDocsSignature(docs: readonly MediaSearchIndexDoc[]): string {
  const sorted = docs.slice().sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : (a.evidenceId > b.evidenceId ? 1 : 0)));
  const hash = createHash('sha256');
  for (const doc of sorted) {
    hash.update(doc.evidenceId, 'utf8');
    hash.update('\u0000', 'utf8');
    hash.update(createHash('sha256').update(doc.tokens, 'utf8').digest('hex'), 'utf8');
    hash.update('\n', 'utf8');
  }
  return hash.digest('hex');
}
