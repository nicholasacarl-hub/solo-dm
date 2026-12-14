/**
 * The books a shared campaign's files point into, read from this device's Library (docs/DESIGN.md, Two devices):
 * which copies are here, their texts and indexes, and the encoded files themselves. Every local import counts,
 * switched on or off: what matters is that the exact text is on this device.
 */
import { nameKey } from '@/lib/id';
import type { LibrarySource } from '@/types';
import { listLibrarySources } from '../library';
import { getSourceEntries } from '../structured';
import { bookCopyId, decodeRuns, encodeRuns, indexBook, UnreadableShare, type BookIndex, type Encoded } from './bookRuns';
import { MAX_FILE_CHARS, type SharedBook } from './format';

export interface LocalBook {
  sourceId: string;
  copyId: string;
  /** LibrarySource.fingerprint ('' when the source has none). */
  fingerprint: string;
  title: string;
  /** "Use in rules search" is on. */
  enabled: boolean;
}

export type BookState = 'here' | 'different' | 'missing';

export interface BookCheck {
  book: SharedBook;
  state: BookState;
}

/** A commit can't be sent: a book it needs isn't on this device as the campaign uses it (A8's checks). */
export class BooksNeeded extends Error {
  constructor(readonly checks: BookCheck[]) {
    super('This device is missing books the shared campaign uses.');
  }
}

export const SELF_CHECK_ERROR = 'A shared file failed its self-check, so it was not sent.';
export const FILE_TOO_LONG_ERROR = 'A shared file would be over 25,000,000 characters, longer than a device reads, so it was not sent.';

/** The first `max` code points of `text`: a surrogate pair (an emoji) is never split. */
export function firstCodePoints(text: string, max: number): string {
  let end = 0;
  for (let points = 0; end < text.length && points < max; points += 1) end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  return text.slice(0, end);
}

/**
 * A book's title as head.json carries it: its first 200 code points, the most parseHead reads (format.ts). A longer
 * title (an import named after its file) would make the head unreadable on the other device.
 */
const headTitle = (title: string) => firstCodePoints(title, 200);

// ---------------------------------------------------------------------------
// What this page has read (an import's entries never change under its id; a copy id names its exact texts)
// ---------------------------------------------------------------------------

const copyIds = new Map<string, string>();
const copyTexts = new Map<string, readonly string[]>();
const copyIndexes = new Map<string, BookIndex>();

/** Forget what this page has read of the Library (tests, and two devices in one test process). */
export function forgetBookCaches(): void {
  copyIds.clear();
  copyTexts.clear();
  copyIndexes.clear();
}

const sourceKey = (s: LibrarySource) => [s.id, s.updatedAt, s.entryCount, s.fingerprint ?? ''].join('\u0000');

async function entryTexts(sourceId: string): Promise<string[]> {
  return (await getSourceEntries(sourceId)).map((entry) => entry.text);
}

async function copyIdOf(source: LibrarySource): Promise<string> {
  const key = sourceKey(source);
  const known = copyIds.get(key);
  if (known !== undefined) return known;
  const texts = await entryTexts(source.id);
  const copyId = bookCopyId(texts);
  copyIds.set(key, copyId);
  if (!copyTexts.has(copyId)) copyTexts.set(copyId, texts);
  return copyId;
}

/** Every imported book in this device's Library, switched on or off (copy ids cached per source for the page). */
export async function localBooks(): Promise<LocalBook[]> {
  const sources = (await listLibrarySources()).filter((source) => source.kind === 'import');
  const books: LocalBook[] = [];
  for (const source of sources) {
    books.push({
      sourceId: source.id,
      copyId: await copyIdOf(source),
      fingerprint: source.fingerprint ?? '',
      title: source.title,
      enabled: source.enabled,
    });
  }
  return books;
}

/** A book's entry texts in ordinal order (getSourceEntries), by copy id; null when this device has no such copy. */
export async function bookTexts(copyId: string): Promise<readonly string[] | null> {
  const book = (await localBooks()).find((b) => b.copyId === copyId);
  if (!book) return null;
  let texts = copyTexts.get(copyId);
  if (!texts) {
    texts = await entryTexts(book.sourceId);
    copyTexts.set(copyId, texts);
  }
  return texts;
}

/**
 * Every local import's index, built once per copy id for the page, in this order: the copies in `first` (the shared
 * copy's head.books), then books switched on, then the rest. encodeRuns' ties go to the earlier one.
 */
export async function bookIndexes(first: readonly string[]): Promise<BookIndex[]> {
  const books = await localBooks();
  const ordered = [...first.flatMap((id) => books.filter((b) => b.copyId === id)), ...books.filter((b) => b.enabled), ...books];
  const indexes: BookIndex[] = [];
  const seen = new Set<string>();
  for (const book of ordered) {
    if (seen.has(book.copyId)) continue;
    seen.add(book.copyId);
    let index = copyIndexes.get(book.copyId);
    if (!index) {
      index = indexBook(book.copyId, (await bookTexts(book.copyId)) ?? []);
      copyIndexes.set(book.copyId, index);
    }
    indexes.push(index);
  }
  return indexes;
}

/**
 * here: an exact copy (same copy id). different: same fingerprint or same title (nameKey), other copy. A local title
 * is compared as head.json carries it (headTitle).
 */
export async function checkBooks(books: readonly SharedBook[]): Promise<BookCheck[]> {
  const local = await localBooks();
  return books.map((book): BookCheck => {
    if (local.some((l) => l.copyId === book.id)) return { book, state: 'here' };
    const title = nameKey(book.title);
    const other = local.some(
      (l) => (book.fingerprint !== '' && l.fingerprint === book.fingerprint) || (title !== '' && nameKey(headTitle(l.title)) === title),
    );
    return { book, state: other ? 'different' : 'missing' };
  });
}

/** Encode `data` against bookIndexes(first); returns the file text and the SharedBooks its runs point into. */
export async function encodeFile(data: unknown, from: string, first: readonly string[]): Promise<{ text: string; books: SharedBook[] }> {
  const indexes = await bookIndexes(first);
  const encoded = encodeRuns(data, indexes);
  const text = JSON.stringify({ mark: encoded.mark, books: encoded.books, runs: encoded.runs, data: encoded.data });
  // The file must stand for exactly these bytes once the other device puts the text back (key order included).
  const texts = new Map(indexes.map((index) => [index.id, index.texts]));
  const same = (() => {
    try {
      return JSON.stringify(decodeRuns(JSON.parse(text) as Encoded, (id) => texts.get(id) ?? null)) === JSON.stringify(data);
    } catch {
      return false;
    }
  })();
  if (!same) throw new Error(SELF_CHECK_ERROR);
  if (text.length > MAX_FILE_CHARS) throw new Error(FILE_TOO_LONG_ERROR);
  const local = await localBooks();
  const books = encoded.books.map((id): SharedBook => {
    const book = local.find((l) => l.copyId === id);
    // A fingerprint is 16 hex characters (bookFingerprint, or a pack's, checked on import): only the title is cut.
    return { id, fingerprint: book?.fingerprint ?? '', title: headTitle(book?.title ?? ''), from };
  });
  return { text, books };
}

const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isEncoded(value: unknown): value is Encoded {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { mark, books, runs } = value as Record<string, unknown>;
  return (
    typeof mark === 'string' &&
    /^[0-9a-f]{8}$/.test(mark) &&
    Array.isArray(books) &&
    books.every((id) => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)) &&
    Array.isArray(runs) &&
    runs.every((run) => Array.isArray(run) && run.length === 4 && run.every(isCount)) &&
    Object.hasOwn(value, 'data')
  );
}

/** Parse and decode a file; throws MissingBooks or UnreadableShare. */
export async function decodeFile(text: string): Promise<unknown> {
  if (text.length > MAX_FILE_CHARS) throw new UnreadableShare('A shared file is too long.');
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new UnreadableShare("A shared file isn't valid JSON.");
  }
  if (!isEncoded(value)) throw new UnreadableShare("A shared file isn't in the shared format.");
  const texts = new Map<string, readonly string[] | null>();
  for (const id of value.books) texts.set(id, await bookTexts(id));
  return decodeRuns(value, (id) => texts.get(id) ?? null);
}
