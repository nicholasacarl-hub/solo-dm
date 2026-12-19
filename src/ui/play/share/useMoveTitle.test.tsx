import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { setTitlePrefix, useDocumentTitle } from '@/ui/shell/Page';
import { useMoveTitle } from './useMoveTitle';

const SESSION_3 = 'The Drowned Lantern · Session 3';

function Table({ yours }: { yours: 'move' | 'turn' | null }) {
  useMoveTitle(yours);
  return null;
}

/** A screen with its own title, and the shared table's status on it unless `table` is false. */
function Screen({ title = SESSION_3, yours, table = true }: { title?: string; yours: 'move' | 'turn' | null; table?: boolean }) {
  useDocumentTitle(title);
  return table ? <Table yours={yours} /> : null;
}

/** Hide or show the tab as the browser does: the state, then the event. */
function setVisibility(state: 'hidden' | 'visible') {
  act(() => {
    if (state === 'hidden') Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    else Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

describe('useMoveTitle and the title prefix (extras E1)', () => {
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(document, 'visibilityState');
    setTitlePrefix('');
  });

  it("leaves a shown tab's title as the screen set it", () => {
    render(<Screen yours="move" />);
    expect(document.title).toBe('The Drowned Lantern · Session 3 · Solo DM');
  });

  it("starts a hidden tab's title with whose move or turn it is, and only when it is this device's", () => {
    const { rerender } = render(<Screen yours="move" />);
    setVisibility('hidden');
    expect(document.title).toBe('(Your move) The Drowned Lantern · Session 3 · Solo DM');
    rerender(<Screen yours="turn" />);
    expect(document.title).toBe('(Your turn) The Drowned Lantern · Session 3 · Solo DM');
    rerender(<Screen yours={null} />);
    expect(document.title).toBe('The Drowned Lantern · Session 3 · Solo DM');
  });

  it('keeps the prefix over a new title, and drops it when the tab is shown', () => {
    const { rerender } = render(<Screen yours="move" />);
    setVisibility('hidden');
    rerender(<Screen title="The Drowned Lantern · Session 4" yours="move" />);
    expect(document.title).toBe('(Your move) The Drowned Lantern · Session 4 · Solo DM');
    setVisibility('visible');
    expect(document.title).toBe('The Drowned Lantern · Session 4 · Solo DM');
  });

  it('says so at once in a tab hidden when the table opens, and drops it when the table goes', () => {
    setVisibility('hidden');
    const { rerender } = render(<Screen yours="move" />);
    expect(document.title).toBe('(Your move) The Drowned Lantern · Session 3 · Solo DM');
    rerender(<Screen yours="move" table={false} />);
    expect(document.title).toBe('The Drowned Lantern · Session 3 · Solo DM');
  });
});
