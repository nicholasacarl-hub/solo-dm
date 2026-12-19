import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** How close (px) to the bottom still counts as "reading the latest". */
const NEAR_BOTTOM_PX = 96;

export interface StickToBottom {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  atBottom: boolean;
  onScroll: () => void;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  scrollToElement: (target: HTMLElement) => void;
}

/**
 * Keep a scroll container pinned to the bottom while the reader is near it (streaming text grows
 * the last entry, so content size is watched with a ResizeObserver), and report when they have
 * scrolled away so the UI can offer "Jump to latest".
 */
export function useStickToBottom(changeKey: unknown): StickToBottom {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  /** Where scrollToElement left the view, until the reader scrolls elsewhere or scrollToBottom runs. */
  const elementTopRef = useRef<number | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    elementTopRef.current = null;
    pinnedRef.current = true;
    setAtBottom(true);
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior });
    else el.scrollTop = el.scrollHeight;
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // The scroll event of scrollToElement's own scroll keeps what it decided: news that ends less than
    // NEAR_BOTTOM_PX below the view stays unpinned, so a resize doesn't pull the divider out of view.
    const elementTop = elementTopRef.current;
    if (elementTop !== null && Math.abs(el.scrollTop - elementTop) <= 1) return;
    elementTopRef.current = null;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
    pinnedRef.current = near;
    setAtBottom(near);
  }, []);

  /** Bring `target` 16 px below the top; the log stays pinned only if that reached the very bottom (short news). */
  const scrollToElement = useCallback((target: HTMLElement) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
    if (typeof el.scrollTo === 'function') el.scrollTo({ top });
    else el.scrollTop = top;
    // Where the browser stopped (it clamps at the ends): this scroll's own scroll event comes later.
    elementTopRef.current = el.scrollTop;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
    pinnedRef.current = bottom;
    setAtBottom(bottom);
  }, []);

  // New entries: follow them if the reader was at the bottom.
  useLayoutEffect(() => {
    if (pinnedRef.current) scrollToBottom();
  }, [changeKey, scrollToBottom]);

  // Growing entries (streaming narration, expanded details, images), and a shrinking container (the battle map's
  // dock opening or growing above the log): stay pinned to the latest.
  useEffect(() => {
    const content = contentRef.current;
    const el = scrollRef.current;
    if ((!content && !el) || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) scrollToBottom();
    });
    if (content) observer.observe(content);
    if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [scrollToBottom]);

  return { scrollRef, contentRef, atBottom, onScroll, scrollToBottom, scrollToElement };
}
