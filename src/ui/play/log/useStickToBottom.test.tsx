import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStickToBottom, type StickToBottom } from './useStickToBottom';

/** A ResizeObserver the test drives: it records what is observed and fires on demand. */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  observed: Element[] = [];
  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(el: Element) {
    this.observed.push(el);
  }
  unobserve() {}
  disconnect() {
    this.observed = [];
  }
  fire() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

let hook: StickToBottom | null = null;

function Log() {
  hook = useStickToBottom(0);
  return (
    <div ref={hook.scrollRef} onScroll={hook.onScroll} data-testid="scroll">
      <div ref={hook.contentRef}>story</div>
    </div>
  );
}

/** jsdom lays nothing out: give the scroll container a size and a scroll position. */
function layout(el: HTMLElement, sizes: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: sizes.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: sizes.clientHeight });
  el.scrollTop = sizes.scrollTop;
}

beforeEach(() => {
  FakeResizeObserver.instances = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
  hook = null;
});

describe('useStickToBottom (spec §7.10)', () => {
  it('watches the scroll container as well as the content, so the log re-pins when the map’s dock shrinks it', () => {
    const { getByTestId } = render(<Log />);
    const el = getByTestId('scroll');
    const observer = FakeResizeObserver.instances.at(-1) as FakeResizeObserver;
    expect(observer.observed).toContain(el);
    expect(observer.observed).toContain(el.firstElementChild);

    const scrollTo = vi.fn();
    el.scrollTo = scrollTo as unknown as typeof el.scrollTo;
    // The dock opens above the log: the container gets shorter while the reader was at the bottom.
    layout(el, { scrollHeight: 2000, clientHeight: 290, scrollTop: 1710 });
    act(() => observer.fire());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 2000, behavior: 'auto' });
  });

  it('leaves a reader who scrolled up where they are', () => {
    const { getByTestId } = render(<Log />);
    const el = getByTestId('scroll');
    const observer = FakeResizeObserver.instances.at(-1) as FakeResizeObserver;
    const scrollTo = vi.fn();
    el.scrollTo = scrollTo as unknown as typeof el.scrollTo;
    layout(el, { scrollHeight: 2000, clientHeight: 336, scrollTop: 400 });
    act(() => hook?.onScroll());
    expect(hook?.atBottom).toBe(false);
    scrollTo.mockClear();
    act(() => observer.fire());
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe('scrollToElement ("New since you last played", extras E2)', () => {
  /** Rectangles for the container and the target (jsdom's are zeros). */
  function place(el: HTMLElement, target: HTMLElement, tops: { container: number; target: number }) {
    el.getBoundingClientRect = () => ({ top: tops.container }) as DOMRect;
    target.getBoundingClientRect = () => ({ top: tops.target }) as DOMRect;
  }

  it('brings the target 16 px below the top and unpins the log, so new entries no longer pull it down', () => {
    const { getByTestId } = render(<Log />);
    const el = getByTestId('scroll');
    const target = el.firstElementChild as HTMLElement;
    const observer = FakeResizeObserver.instances.at(-1) as FakeResizeObserver;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => {
      el.scrollTop = top ?? 0;
    });
    el.scrollTo = scrollTo as unknown as typeof el.scrollTo;
    layout(el, { scrollHeight: 2000, clientHeight: 300, scrollTop: 1700 });
    // The target sits 600 px above the container's top edge.
    place(el, target, { container: 100, target: -500 });

    act(() => hook?.scrollToElement(target));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1700 - 500 - 100 - 16 });
    expect(el.scrollTop).toBe(1084);
    expect(hook?.atBottom).toBe(false);

    scrollTo.mockClear();
    act(() => observer.fire());
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('stays unpinned through that scroll’s own scroll event when the news ends less than 96 px below', () => {
    const { getByTestId } = render(<Log />);
    const el = getByTestId('scroll');
    const target = el.firstElementChild as HTMLElement;
    const observer = FakeResizeObserver.instances.at(-1) as FakeResizeObserver;
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => {
      el.scrollTop = top ?? 0;
    });
    el.scrollTo = scrollTo as unknown as typeof el.scrollTo;
    layout(el, { scrollHeight: 2000, clientHeight: 300, scrollTop: 1700 });
    // The view stops 50 px before the end of the news.
    place(el, target, { container: 100, target: 66 });

    act(() => hook?.scrollToElement(target));
    expect(el.scrollTop).toBe(1650);
    // The browser's scroll event for that scroll comes in later.
    fireEvent.scroll(el);
    expect(hook?.atBottom).toBe(false);
    scrollTo.mockClear();
    act(() => observer.fire());
    expect(scrollTo).not.toHaveBeenCalled();

    // The reader's own scroll near the end still pins the log.
    el.scrollTop = 1690;
    fireEvent.scroll(el);
    expect(hook?.atBottom).toBe(true);
    act(() => observer.fire());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 2000, behavior: 'auto' });
  });

  it('keeps the log pinned when that scroll reaches the very bottom (short news)', () => {
    const { getByTestId } = render(<Log />);
    const el = getByTestId('scroll');
    const target = el.firstElementChild as HTMLElement;
    const observer = FakeResizeObserver.instances.at(-1) as FakeResizeObserver;
    // The browser stops at the end of the content.
    const scrollTo = vi.fn(() => {
      el.scrollTop = el.scrollHeight - el.clientHeight;
    });
    el.scrollTo = scrollTo as unknown as typeof el.scrollTo;
    layout(el, { scrollHeight: 2000, clientHeight: 300, scrollTop: 1700 });
    place(el, target, { container: 100, target: 250 });

    act(() => hook?.scrollToElement(target));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1700 + 250 - 100 - 16 });
    expect(hook?.atBottom).toBe(true);
    fireEvent.scroll(el);
    expect(hook?.atBottom).toBe(true);

    scrollTo.mockClear();
    act(() => observer.fire());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 2000, behavior: 'auto' });
  });
});
