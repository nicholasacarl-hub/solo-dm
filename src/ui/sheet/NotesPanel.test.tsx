import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SHEET_TEXT_MAX } from '@/engine';
import { sampleCharacter } from '@/test/fixtures';
import { NotesPanel } from './NotesPanel';
import { SheetLockContext } from './sheetLock';

describe('NotesPanel', () => {
  it("tells the player, under the field, when a backstory is past what the DM's sheet carries", () => {
    const long = sampleCharacter({ personality: { backstory: 'word '.repeat(SHEET_TEXT_MAX / 4) } });
    render(<NotesPanel character={long} editable onEdit={vi.fn()} />);
    const field = screen.getByLabelText('Backstory');
    const hint = screen.getByText(/The DM's sheet carries the first 20,000 characters of this/);
    expect(field.getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('shows no hint for a real backstory', () => {
    render(<NotesPanel character={sampleCharacter({ personality: { backstory: 'Grew up on the salt flats.' } })} editable onEdit={vi.fn()} />);
    expect(screen.queryByText(/The DM's sheet carries/)).toBeNull();
    expect(screen.getByLabelText('Backstory').getAttribute('aria-describedby')).toBeNull();
  });

  it("keeps every field in place while a shared campaign locks the sheet, disabled with the lock's words (C6, C8)", () => {
    const words = "Linnet Corbie's player changes this sheet on the other device.";
    const long = sampleCharacter({ personality: { backstory: 'word '.repeat(SHEET_TEXT_MAX / 4) }, notes: 'Ask the ferryman.' });
    render(
      <SheetLockContext.Provider value={{ words, id: 'sheet-lock' }}>
        <span id="sheet-lock">{words}</span>
        <NotesPanel character={long} editable onEdit={vi.fn()} />
      </SheetLockContext.Provider>,
    );
    const fields = screen.getAllByRole('textbox');
    expect(fields).toHaveLength(7);
    for (const field of fields) {
      expect(field).toBeDisabled();
      expect(field).toHaveAttribute('title', words);
    }
    expect(screen.getByLabelText('Notes')).toHaveAccessibleDescription(words);
    expect(screen.getByLabelText('Notes')).toHaveValue('Ask the ferryman.');
    // The length hint still describes the backstory, and the lock's words with it.
    const hint = screen.getByText(/The DM's sheet carries the first 20,000 characters of this/);
    expect(screen.getByLabelText('Backstory').getAttribute('aria-describedby')).toBe(`${hint.id} sheet-lock`);
  });
});
