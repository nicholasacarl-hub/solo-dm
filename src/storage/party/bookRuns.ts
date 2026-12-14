/**
 * Book runs (docs/DESIGN.md, Two devices): a published file never holds a book's text. Every stretch of RUN_MIN or
 * more UTF-16 code units that equals a stretch of an imported book's entry text becomes a pointer, and each device
 * puts the exact characters back from its own Library. Pure: no I/O, and nothing imported but the types.
 */

/** [book index in the file's `books`, entry ordinal (1-based), start, end] — UTF-16 offsets into that entry's text. */
export type Run = [book: number, entry: number, start: number, end: number];

/** A published file's body: `data` with every book run replaced by `⟦<mark>:<run index>⟧`. */
export interface Encoded {
  mark: string;
  /** Copy ids (bookCopyId) of the books the runs point into. */
  books: string[];
  runs: Run[];
  data: unknown;
}

export const RUN_MIN = 32;

/** The indexed pieces' length: any equal stretch of RUN_MIN - 1 units holds a whole piece at an offset of 16n. */
const PIECE = 16;
/** Places kept per piece: a book's most repeated pieces (its boilerplate) keep their first places only. */
const MAX_PLACES = 64;

/** A file this device can't use: malformed, too long, or failing its checks. */
export class UnreadableShare extends Error {}

export class MissingBooks extends Error {
  constructor(readonly ids: string[]) {
    super('This device is missing books the shared campaign uses.');
  }
}

/** FNV-1a 64 over UTF-16 code units (low byte, then high byte), no normalization: 16 hex characters. */
export function exactTextHash(text: string): string {
  // textFingerprint's state (src/lib/importedContent.ts): four 16-bit limbs, low first; the prime is 2^40 + 0x1b3.
  let h0 = 0x2325;
  let h1 = 0x8422;
  let h2 = 0x9ce4;
  let h3 = 0xcbf2;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    for (let half = 0; half < 2; half += 1) {
      h0 ^= half === 0 ? unit & 0xff : unit >>> 8;
      const t0 = h0 * 0x1b3;
      let t1 = h1 * 0x1b3;
      let t2 = h2 * 0x1b3 + (h0 << 8);
      let t3 = h3 * 0x1b3 + (h1 << 8);
      t1 += t0 >>> 16;
      t2 += t1 >>> 16;
      t3 += t2 >>> 16;
      h0 = t0 & 0xffff;
      h1 = t1 & 0xffff;
      h2 = t2 & 0xffff;
      h3 = t3 & 0xffff;
    }
  }
  return [h3, h2, h1, h0].map((h) => h.toString(16).padStart(4, '0')).join('');
}

/** The exact copy of a book: exactTextHash(texts.join('\u0000')) over its entry texts in ordinal order. */
export function bookCopyId(texts: readonly string[]): string {
  return exactTextHash(texts.join('\u0000'));
}

export interface BookIndex {
  id: string;
  texts: readonly string[];
}

/** Each indexed piece's places as flat [entry index, offset] pairs, in reading order. */
type Pieces = Map<string, number[]>;

/** The pieces of each indexed book, kept with the BookIndex it was built for. */
const PIECES = new WeakMap<BookIndex, Pieces>();

function buildPieces(texts: readonly string[]): Pieces {
  const pieces: Pieces = new Map();
  texts.forEach((text, entry) => {
    for (let offset = 0; offset + PIECE <= text.length; offset += PIECE) {
      const piece = text.slice(offset, offset + PIECE);
      const places = pieces.get(piece);
      if (!places) pieces.set(piece, [entry, offset]);
      else if (places.length < MAX_PLACES * 2) places.push(entry, offset);
    }
  });
  return pieces;
}

function piecesOf(book: BookIndex): Pieces {
  let pieces = PIECES.get(book);
  if (!pieces) {
    pieces = buildPieces(book.texts);
    PIECES.set(book, pieces);
  }
  return pieces;
}

/** Index a book's entry texts for encodeRuns (the pieces map is built here and kept on the returned object). */
export function indexBook(id: string, texts: readonly string[]): BookIndex {
  const book: BookIndex = { id, texts };
  PIECES.set(book, buildPieces(texts));
  return book;
}

/** Strings that are never scanned or decoded: image bytes and thinking signatures (keys are never touched). */
function leftAlone(text: string, key: string | null): boolean {
  return key === 'signature' || key === 'data' || text.startsWith('data:');
}

/** An own property, even one named __proto__ (rows parsed from another device's file can hold any key). */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
}

/** A deep copy of `value` (key order kept) with `change` applied to every string that isn't left alone. */
function mapStrings(value: unknown, key: string | null, change: (text: string) => string): unknown {
  if (typeof value === 'string') return leftAlone(value, key) ? value : change(value);
  if (Array.isArray(value)) return value.map((item: unknown) => mapStrings(item, null, change));
  if (typeof value === 'object' && value !== null) {
    const copy: Record<string, unknown> = {};
    for (const name of Object.keys(value)) setOwn(copy, name, mapStrings((value as Record<string, unknown>)[name], name, change));
    return copy;
  }
  return value;
}

interface Match {
  /** Index into the books searched. */
  book: number;
  entry: number;
  /** The stretch in the scanned string... */
  start: number;
  end: number;
  /** ...and in the entry's text. */
  from: number;
}

/**
 * The longest stretch around position `i` of `s` that equals a book's text, found through the piece at `i` (ties:
 * the earlier book, entry and offset); it never reaches back before `floor`. Null when the piece isn't indexed.
 */
function longestMatch(s: string, i: number, floor: number, books: readonly BookIndex[]): Match | null {
  const piece = s.slice(i, i + PIECE);
  let best: Match | null = null;
  books.forEach((book, b) => {
    const places = piecesOf(book).get(piece);
    if (!places) return;
    for (let p = 0; p < places.length; p += 2) {
      const entry = places[p];
      const offset = places[p + 1];
      const text = book.texts[entry];
      let back = 0;
      while (i - back > floor && offset - back > 0 && s.charCodeAt(i - back - 1) === text.charCodeAt(offset - back - 1)) back += 1;
      let ahead = PIECE;
      while (i + ahead < s.length && offset + ahead < text.length && s.charCodeAt(i + ahead) === text.charCodeAt(offset + ahead)) ahead += 1;
      if (!best || back + ahead > best.end - best.start) best = { book: b, entry, start: i - back, end: i + ahead, from: offset - back };
    }
  });
  return best;
}

/** The book runs of `s`, left to right (each scan resumes at the end of the run it found). */
function runsIn(s: string, books: readonly BookIndex[], firstOnly = false): Match[] {
  const found: Match[] = [];
  if (books.length === 0) return found;
  let floor = 0;
  let i = 0;
  while (i + PIECE <= s.length) {
    const match = longestMatch(s, i, floor, books);
    if (match && match.end - match.start >= RUN_MIN) {
      found.push(match);
      if (firstOnly) break;
      floor = match.end;
      i = match.end;
    } else i += 1;
  }
  return found;
}

/** The file's mark: a hash of the data, hashed again while the data already holds `⟦<mark>:`. */
function markFor(data: unknown): string {
  const json = JSON.stringify(data) ?? '';
  let mark = exactTextHash(json).slice(0, 8);
  while (json.includes(`⟦${mark}:`)) mark = exactTextHash(mark).slice(0, 8);
  return mark;
}

/** Replace every book run in every string of `data` (a deep copy; `data` is not changed). */
export function encodeRuns(data: unknown, books: readonly BookIndex[]): Encoded {
  const mark = markFor(data);
  const fileBooks: string[] = [];
  const runs: Run[] = [];
  const bookNumbers = new Map<string, number>();
  const runNumbers = new Map<string, number>();
  const pointer = (match: Match): string => {
    const copyId = books[match.book].id;
    let book = bookNumbers.get(copyId);
    if (book === undefined) {
      book = fileBooks.push(copyId) - 1;
      bookNumbers.set(copyId, book);
    }
    const run: Run = [book, match.entry + 1, match.from, match.from + match.end - match.start];
    const key = run.join(':');
    let index = runNumbers.get(key);
    if (index === undefined) {
      index = runs.push(run) - 1;
      runNumbers.set(key, index);
    }
    return `⟦${mark}:${index}⟧`;
  };
  const encoded = mapStrings(data, null, (s) => {
    if (s.length < RUN_MIN) return s;
    const found = runsIn(s, books);
    if (found.length === 0) return s;
    let out = '';
    let at = 0;
    for (const match of found) {
      out += s.slice(at, match.start) + pointer(match);
      at = match.end;
    }
    return out + s.slice(at);
  });
  return { mark, books: fileBooks, runs, data: encoded };
}

/** `text` up to its first book run (all of it when it has none): head.json's free text (A8). */
export function cutBeforeRuns(text: string, books: readonly BookIndex[]): string {
  const [first] = runsIn(text, books, true);
  return first ? text.slice(0, first.start) : text;
}

/** The data with each pointer replaced by its run's text; `texts` gives a book's entry texts by copy id. */
export function decodeRuns(file: Encoded, texts: (copyId: string) => readonly string[] | null): unknown {
  const books = file.books.map((copyId) => texts(copyId));
  const missing = file.books.filter((_, i) => books[i] === null);
  if (missing.length) throw new MissingBooks(missing);
  const pointer = new RegExp(`⟦${file.mark}:(\\d+)⟧`, 'g');
  const runText = (digits: string): string => {
    const run = file.runs[Number(digits)];
    const entries = run ? books[run[0]] : undefined;
    const text = run && entries ? entries[run[1] - 1] : undefined;
    const [, , start, end] = run ?? [];
    if (text === undefined || !Number.isInteger(start) || !Number.isInteger(end) || !(start >= 0 && start <= end && end <= text.length)) {
      throw new UnreadableShare('A shared file points outside the books it uses.');
    }
    return text.slice(start, end);
  };
  return mapStrings(file.data, null, (s) => (s.includes('⟦') ? s.replace(pointer, (_, digits: string) => runText(digits)) : s));
}
