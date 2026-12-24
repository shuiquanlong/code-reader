import { useEffect, useState, type RefObject } from "react";

type Hint = { x: number; top: number; bottom: number; text: string };

/** Keep one tooltip outside the transformed graph so zooming never scales its text. */
export function ReadingHint({ root }: { root: RefObject<HTMLElement> }) {
  const [hint, setHint] = useState<Hint>();
  useEffect(() => {
    const container = root.current;
    if (!container) return;
    let closing: number | undefined;
    let anchor: HTMLElement | null = null;
    const updates = new MutationObserver(() => {
      const text = anchor?.dataset.summary;
      setHint(previous => previous && text ? { ...previous, text } : undefined);
    });
    const hide = () => {
      window.clearTimeout(closing);
      updates.disconnect();
      anchor = null;
      setHint(undefined);
    };
    const inside = (event: Event) => event.target instanceof Element && !!event.target.closest(".reader-hint");
    const hideOutside = (event: Event) => {
      if (!inside(event)) hide();
    };
    const enter = (event: Event) => {
      if (inside(event)) return window.clearTimeout(closing);
      if (!(event.target instanceof Element)) return;
      if (event.type === "focusin" && !event.target.matches(":focus-visible")) return;
      const target = event.target.closest<HTMLElement>("[data-summary]");
      if (!target) {
        if (anchor && event.target.closest(".reader-card,.reader-player,.reader-header")) hide();
        return;
      }
      if (target === anchor) return window.clearTimeout(closing);
      if (anchor && target.contains(anchor)) return;
      hide();
      if (!target.dataset.summary) return;
      anchor = target;
      // A language provider can finish after the pointer has already stopped on a project node.
      updates.observe(target, { attributes: true, attributeFilter: ["data-summary"] });
      const text = target.dataset.summary;
      const rect = target.getBoundingClientRect();
      setHint({ x: rect.left, top: rect.top, bottom: rect.bottom, text });
    };
    const leave = (event: MouseEvent | FocusEvent) => {
      if (event.relatedTarget instanceof Node && anchor?.contains(event.relatedTarget)) return;
      if (!anchor) return;
      window.clearTimeout(closing);
      // Let the pointer cross the short gap to scroll long signatures and comments.
      closing = window.setTimeout(hide, 160);
    };
    const dismiss = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("dialog")) return;
      if (event.key === "Escape" && anchor) {
        hide();
        event.preventDefault();
      }
    };
    container.addEventListener("mouseover", enter);
    container.addEventListener("mouseout", leave);
    container.addEventListener("focusin", enter);
    container.addEventListener("focusout", leave);
    container.addEventListener("pointerdown", hideOutside);
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("wheel", hideOutside, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    return () => {
      window.clearTimeout(closing);
      updates.disconnect();
      container.removeEventListener("mouseover", enter);
      container.removeEventListener("mouseout", leave);
      container.removeEventListener("focusin", enter);
      container.removeEventListener("focusout", leave);
      container.removeEventListener("pointerdown", hideOutside);
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("wheel", hideOutside, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
    };
  }, [root]);

  if (!hint) return null;
  const left = Math.max(8, Math.min(hint.x, window.innerWidth - 348));
  const above = hint.top > window.innerHeight - hint.bottom;
  const offset = Math.min(window.innerHeight * 0.6 - 8, Math.max(8, (above ? window.innerHeight - hint.top : hint.bottom) + 8));
  return (
    <div className="reader-hint" role="tooltip" style={{ left, [above ? "bottom" : "top"]: offset }}
      ref={element => {
        // Short tips must not intercept clicks on the next node underneath.
        if (element) element.dataset.scrollable = String(element.scrollHeight > element.clientHeight);
      }}>
      {hint.text}
    </div>
  );
}
