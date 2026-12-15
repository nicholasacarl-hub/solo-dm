import { beforeEach, describe, expect, it } from 'vitest';
import { bookFingerprint } from '@/lib/importedContent';
import { TEST_BOOK_TEXTS, testBookSource } from '@/test/fixtures';
import { saveLibrarySource } from '../library';
import { resetDatabase } from '../testData';
import { bookCopyId, MissingBooks, UnreadableShare } from './bookRuns';
import {
  bookIndexes,
  bookTexts,
  checkBooks,
  decodeFile,
  encodeFile,
  forgetBookCaches,
  localBooks,
  SELF_CHECK_ERROR,
} from './books';
import { MAX_FILE_CHARS, type SharedBook } from './format';

const COPY = bookCopyId(TEST_BOOK_TEXTS);
const FINGERPRINT = bookFingerprint(TEST_BOOK_TEXTS);
/** A file name used as a book's title: 250 code points, the 200th an emoji (two UTF-16 units). */
const LONG_TITLE = `${'Tides of the Drowned Coast, notes '.repeat(6).slice(0, 199)}🌊${' kept by the harbor wardens'.padEnd(50, '.')}`;
/** Its first 200 code points, the emoji whole: the title head.json carries. */
const HEAD_TITLE = `${LONG_TITLE.slice(0, 199)}🌊`;

async function addBook(opts: Parameters<typeof testBookSource>[0] = {}): Promise<string> {
  const { source, entries } = testBookSource(opts);
  await saveLibrarySource(source, entries);
  return bookCopyId(opts.texts ?? TEST_BOOK_TEXTS);
}

const shared = (overrides: Partial<SharedBook> = {}): SharedBook => ({
  id: COPY,
  fingerprint: FINGERPRINT,
  title: 'Tides of the Drowned Coast',
  from: 'device-b',
  ...overrides,
});

beforeEach(async () => {
  await resetDatabase();
  forgetBookCaches();
});

describe('the books on this device', () => {
  it("lists every import, switched on or off, with its copy id, and reads a copy's texts by that id", async () => {
    await addBook({ enabled: false });
    await saveLibrarySource(
      { id: 'srd-5.2.1', title: 'SRD 5.2.1', kind: 'builtin', enabled: true, entryCount: 0, createdAt: 1, updatedAt: 1 },
      [],
    );

    expect(await localBooks()).toEqual([
      { sourceId: 'book-tides', copyId: COPY, fingerprint: FINGERPRINT, title: 'Tides of the Drowned Coast', enabled: false },
    ]);
    expect(await bookTexts(COPY)).toEqual(TEST_BOOK_TEXTS);
    expect(await bookTexts('0'.repeat(16))).toBeNull();
  });

  it('checkBooks: here (an exact copy, switched off too), different (same fingerprint; same title) and missing', async () => {
    await addBook({ enabled: false });
    await addBook({ id: 'book-plain', title: 'Untitled notes', texts: ['Notes kept by Ash about the harbor bells.'], fingerprint: '' });

    const checks = await checkBooks([
      shared(),
      shared({ id: 'f'.repeat(16), title: 'Another name for it' }),
      shared({ id: '1'.repeat(16), fingerprint: 'e'.repeat(16), title: 'TIDES of the drowned coast!' }),
      shared({ id: '2'.repeat(16), fingerprint: '', title: 'A Book Nobody Here Has' }),
    ]);

    expect(checks.map((c) => c.state)).toEqual(['here', 'different', 'different', 'missing']);
    expect(checks[0].book).toEqual(shared());
  });

  it("bookIndexes: head.books first, then books switched on, then the rest, each copy's index built once", async () => {
    const alpha = TEST_BOOK_TEXTS.map((t) => `${t} (alpha)`);
    const beta = TEST_BOOK_TEXTS.map((t) => `${t} (beta)`);
    const gamma = TEST_BOOK_TEXTS.map((t) => `${t} (gamma)`);
    const a = await addBook({ id: 'book-a', title: 'Alpha', enabled: false, texts: alpha });
    const b = await addBook({ id: 'book-b', title: 'Beta', enabled: true, texts: beta });
    const c = await addBook({ id: 'book-c', title: 'Gamma', enabled: false, texts: gamma });

    const first = await bookIndexes([c, '9'.repeat(16)]);
    expect(first.map((index) => index.id)).toEqual([c, b, a]);
    expect(first[0].texts).toEqual(gamma);
    expect((await bookIndexes([])).map((index) => index.id)).toEqual([b, a, c]);

    const again = await bookIndexes([a]);
    expect(again.map((index) => index.id)).toEqual([a, b, c]);
    expect(again[0]).toBe(first[2]);
    expect(again[1]).toBe(first[1]);
    expect(again[2]).toBe(first[0]);
  });
});

describe('encodeFile and decodeFile', () => {
  it('encodes against the books here, names the books it points into, and decodes back to the same JSON', async () => {
    await addBook({ enabled: false });
    const quote = TEST_BOOK_TEXTS[2].slice(30, 90);
    const data = { text: `Ash reads: #${quote}# and closes the book.`, n: 2 };

    const { text, books } = await encodeFile(data, 'device-a', []);

    expect(text).not.toContain(quote);
    expect(JSON.parse(text)).toMatchObject({ books: [COPY], runs: [[0, 3, 30, 90]] });
    expect(books).toEqual([{ id: COPY, fingerprint: FINGERPRINT, title: 'Tides of the Drowned Coast', from: 'device-a' }]);
    expect(JSON.stringify(await decodeFile(text))).toBe(JSON.stringify(data));
  });

  it("cuts a book's title to the 200 code points head.json takes, never splitting an emoji; checkBooks still matches it", async () => {
    expect([...LONG_TITLE]).toHaveLength(250);
    await addBook({ title: LONG_TITLE });

    const { books } = await encodeFile({ text: `Ash reads: ${TEST_BOOK_TEXTS[2].slice(30, 90)}` }, 'device-a', []);

    expect(books).toEqual([{ id: COPY, fingerprint: FINGERPRINT, title: HEAD_TITLE, from: 'device-a' }]);
    // Another copy under the same long title is a different copy, not a missing book.
    const other = shared({ id: 'f'.repeat(16), fingerprint: 'e'.repeat(16), title: HEAD_TITLE });
    expect(await checkBooks([books[0], other])).toEqual([
      { book: books[0], state: 'here' },
      { book: other, state: 'different' },
    ]);
  });

  it("refuses to send a file whose decode wouldn't give the same bytes (the self-check)", async () => {
    await expect(encodeFile({ when: new Date(0) }, 'device-a', [])).rejects.toThrow(SELF_CHECK_ERROR);
    const { text } = await encodeFile({ when: new Date(0).toISOString() }, 'device-a', []);
    expect(await decodeFile(text)).toEqual({ when: '1970-01-01T00:00:00.000Z' });
  });

  it('decodeFile refuses a bad envelope and an over-long text, and names missing books', async () => {
    const good = { mark: '0a1b2c3d', books: [COPY], runs: [[0, 1, 0, 40]], data: { text: '⟦0a1b2c3d:0⟧' } };
    const bad = [
      'not json',
      JSON.stringify([good]),
      JSON.stringify({ ...good, mark: '0A1B2C3D' }),
      JSON.stringify({ ...good, mark: 'abc' }),
      JSON.stringify({ ...good, books: ['not-a-copy-id'] }),
      JSON.stringify({ ...good, runs: [[0, 1, -1, 40]] }),
      JSON.stringify({ ...good, runs: [[0, 1, 0]] }),
      JSON.stringify({ ...good, runs: [[0, 1, 0.5, 40]] }),
      JSON.stringify({ mark: good.mark, books: good.books, runs: good.runs }),
    ];
    for (const text of bad) await expect(decodeFile(text)).rejects.toThrow(UnreadableShare);
    await expect(decodeFile(' '.repeat(MAX_FILE_CHARS + 1))).rejects.toThrow(UnreadableShare);

    await expect(decodeFile(JSON.stringify(good))).rejects.toThrow(MissingBooks);
    await addBook();
    expect(await decodeFile(JSON.stringify(good))).toEqual({ text: TEST_BOOK_TEXTS[0].slice(0, 40) });
  });
});
