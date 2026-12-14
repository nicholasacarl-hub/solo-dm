import { describe, expect, it } from 'vitest';
import { bookFingerprint } from '@/lib/importedContent';
import { TEST_BOOK_TEXTS } from '@/test/fixtures';
import {
  bookCopyId,
  cutBeforeRuns,
  decodeRuns,
  encodeRuns,
  exactTextHash,
  indexBook,
  MissingBooks,
  RUN_MIN,
  UnreadableShare,
  type Encoded,
} from './bookRuns';

const [first, , third] = TEST_BOOK_TEXTS;
const book = indexBook(bookCopyId(TEST_BOOK_TEXTS), TEST_BOOK_TEXTS);
const texts = (id: string) => (id === book.id ? book.texts : null);
/** '#' is in no entry, so a stretch between two of them ends exactly there. */
const quoted = (text: string) => `#${text}#`;

describe('exactTextHash and copy ids', () => {
  it("is FNV-1a 64 over UTF-16 code units, printed like textFingerprint's", () => {
    expect(exactTextHash('')).toBe('cbf29ce484222325');
    expect(exactTextHash('a')).toBe('089be207b544f1e4');
    expect(exactTextHash('Ash')).toBe('ffadfd41733f047f');
  });

  it('gives the same book with one space changed another copy id (its fingerprint stays the same)', () => {
    const changed = [first.replace('the old lights', 'the  old lights'), ...TEST_BOOK_TEXTS.slice(1)];
    expect(bookCopyId(changed)).not.toBe(bookCopyId(TEST_BOOK_TEXTS));
    expect(bookFingerprint(changed)).toBe(bookFingerprint(TEST_BOOK_TEXTS));
    expect(bookCopyId([...TEST_BOOK_TEXTS])).toBe(book.id);
  });
});

describe('encodeRuns and decodeRuns', () => {
  it('turns a 40-unit stretch of an entry inside a longer string into one pointer, and decodes it back exactly', () => {
    const stretch = third.slice(37, 77);
    const data = { text: `Rook reads aloud: ${quoted(stretch)} and frowns.` };

    const encoded = encodeRuns(data, [book]);

    expect(encoded.books).toEqual([book.id]);
    expect(encoded.runs).toEqual([[0, 3, 37, 77]]);
    expect(encoded.mark).toMatch(/^[0-9a-f]{8}$/);
    expect(encoded.data).toEqual({ text: `Rook reads aloud: #⟦${encoded.mark}:0⟧# and frowns.` });
    expect(JSON.stringify(encoded)).not.toContain(stretch);
    expect(decodeRuns(encoded, texts)).toEqual(data);
    expect(data.text).toContain(stretch);
  });

  it('leaves a stretch of 31 units as it is', () => {
    const data = { text: `Ash only remembers ${quoted(third.slice(120, 120 + RUN_MIN - 1))} of it.` };
    const encoded = encodeRuns(data, [book]);
    expect(encoded.runs).toEqual([]);
    expect(encoded.books).toEqual([]);
    expect(encoded.data).toEqual(data);
  });

  it('gives stretches of two entries two runs', () => {
    const data = [`${quoted(first.slice(5, 45))}${quoted(third.slice(200, 245))}`];
    const encoded = encodeRuns(data, [book]);
    expect(encoded.runs).toEqual([
      [0, 1, 5, 45],
      [0, 3, 200, 245],
    ]);
    expect(encoded.data).toEqual([`#⟦${encoded.mark}:0⟧##⟦${encoded.mark}:1⟧#`]);
    expect(decodeRuns(encoded, texts)).toEqual(data);
  });

  it('gives a repeated stretch one index', () => {
    const stretch = quoted(third.slice(50, 100));
    const data = { a: stretch, b: [{ c: `${stretch} again ${stretch}` }] };
    const encoded = encodeRuns(data, [book]);
    expect(encoded.runs).toEqual([[0, 3, 50, 100]]);
    const pointer = `#⟦${encoded.mark}:0⟧#`;
    expect(encoded.data).toEqual({ a: pointer, b: [{ c: `${pointer} again ${pointer}` }] });
  });

  it("leaves keys, signature and data values and data: strings alone (thinking signatures, image bytes)", () => {
    const stretch = third.slice(10, 60);
    const data = {
      [stretch]: 1,
      signature: stretch,
      data: stretch,
      picture: `data:image/png;base64,${stretch}`,
      nested: { data: { note: quoted(stretch) } },
    };
    const encoded = encodeRuns(data, [book]);
    // Only the string under nested.data.note is scanned (an object under `data` is walked like any other).
    expect(encoded.runs).toEqual([[0, 3, 10, 60]]);
    expect(encoded.data).toEqual({ ...data, nested: { data: { note: `#⟦${encoded.mark}:0⟧#` } } });
    expect(decodeRuns(encoded, texts)).toEqual(data);
  });

  it('keeps key order through a decode (the same JSON)', () => {
    const data = { zeta: quoted(first.slice(100, 150)), alpha: { omega: 1, beta: quoted(third.slice(0, 40)) }, 10: 'ten', 2: 'two' };
    const decoded = decodeRuns(encodeRuns(data, [book]), texts);
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(data));
    expect(Object.keys(decoded as object)).toEqual(['2', '10', 'zeta', 'alpha']);
  });

  it('never changes the data it encodes, and encodes it the same way every time', () => {
    const data = { log: [{ text: quoted(first.slice(60, 120)) }, { text: 'short' }], n: 3, ok: true, none: null };
    const before = JSON.stringify(data);
    const once = encodeRuns(data, [book]);
    const again = encodeRuns(data, [indexBook(bookCopyId(TEST_BOOK_TEXTS), [...TEST_BOOK_TEXTS])]);
    expect(JSON.stringify(data)).toBe(before);
    expect(JSON.stringify(again)).toBe(JSON.stringify(once));
    expect(once.data).not.toBe(data);
  });

  it('takes another mark when the data already holds ⟦<mark>:', () => {
    // Every mark 00000000…00000fff is written out; the nonce makes this data's own hash start with 00000 (5fb).
    const taken = Array.from({ length: 4096 }, (_, i) => `⟦${i.toString(16).padStart(8, '0')}:`).join('');
    const data = { taken, nonce: 'n61008' };
    const natural = exactTextHash(JSON.stringify(data)).slice(0, 8);
    expect(natural).toBe('000005fb');
    expect(taken).toContain(`⟦${natural}:`);

    const encoded = encodeRuns(data, [book]);

    expect(encoded.mark).toBe(exactTextHash(natural).slice(0, 8));
    expect(encoded.mark).toBe('359de11b');
    expect(JSON.stringify(data)).not.toContain(`⟦${encoded.mark}:`);
  });

  it('throws MissingBooks with every missing copy id, and replaces nothing', () => {
    const encoded = encodeRuns({ text: quoted(third.slice(0, 64)) }, [book]);
    const before = JSON.stringify(encoded);
    let error: unknown;
    try {
      decodeRuns(encoded, () => null);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(MissingBooks);
    expect((error as MissingBooks).ids).toEqual([book.id]);
    expect(JSON.stringify(encoded)).toBe(before);
  });

  it('throws UnreadableShare for a run outside the book', () => {
    const encoded = encodeRuns({ text: quoted(third.slice(0, 64)) }, [book]);
    const broken = (runs: Encoded['runs'], data: unknown = encoded.data): Encoded => ({ ...encoded, runs, data });
    expect(() => decodeRuns(broken([[0, 3, 0, third.length + 1]]), texts)).toThrow(UnreadableShare);
    expect(() => decodeRuns(broken([[0, 4, 0, 10]]), texts)).toThrow(UnreadableShare);
    expect(() => decodeRuns(broken([[0, 0, 0, 10]]), texts)).toThrow(UnreadableShare);
    expect(() => decodeRuns(broken([[1, 3, 0, 10]]), texts)).toThrow(UnreadableShare);
    expect(() => decodeRuns(broken([[0, 3, 20, 10]]), texts)).toThrow(UnreadableShare);
    expect(() => decodeRuns(broken(encoded.runs, { text: `⟦${encoded.mark}:1⟧` }), texts)).toThrow(UnreadableShare);
  });

  it('finds a book run wherever its first indexed piece is, and nothing with no books', () => {
    const stretch = third.slice(17, 64);
    expect(encodeRuns({ text: stretch }, [book]).runs).toEqual([[0, 3, 17, 64]]);
    expect(encodeRuns({ text: stretch }, []).runs).toEqual([]);
  });
});

describe('cutBeforeRuns', () => {
  it('cuts at the first book run and leaves text without one whole', () => {
    const stretch = third.slice(37, 90);
    expect(cutBeforeRuns(`Linnet says ${quoted(stretch)} twice ${quoted(first.slice(0, 50))}`, [book])).toBe('Linnet says #');
    const plain = 'Mira Voss asks the keeper about the green lantern and the bells under the harbor.';
    expect(cutBeforeRuns(plain, [book])).toBe(plain);
    expect(cutBeforeRuns(stretch, [book])).toBe('');
  });
});
