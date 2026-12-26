import { useContext, useEffect, useRef } from "react";
import type { AiItem, ReadingFocus, ReadingSnapshot, WalkAction, WalkState } from "@tracer/core";
import { Icon, IconButton } from "../ui/Icon";
import { Labels } from "./labels";

const speeds = [0.5, 1, 1.5, 2] as const;
export type WalkSpeed = typeof speeds[number];

type Props = {
  narration?: AiItem;
  walk: WalkState | null;
  cursor: ReadingFocus | null;
  line?: number;
  speed: number;
  enabled: boolean;
  act: (action: WalkAction) => void;
  changeSpeed: (speed: WalkSpeed) => void;
};

/** Controls reflect the host's actual successors. Actions never infer reachability from diagram edges. */
export function ReadingPlayer({ walk, speed, enabled, act, changeSpeed, cursor, line, narration }: Props) {
  const t = useContext(Labels);
  const choices = useRef<HTMLDivElement>(null);
  const playing = walk?.status === "playing";
  const waiting = !!walk?.choices.length;
  const canAdvance = !waiting && walk?.status !== "stopped" && walk?.status !== "guard";
  const canToggle = playing || canAdvance;

  useEffect(() => {
    if (!enabled || !walk) return;
    function keyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input,select,textarea,dialog,.reader-ai,[contenteditable=true]")) return;
      if (event.key === "Escape") {
        act({ type: "stop" });
      } else if (event.key === "ArrowLeft" && walk?.canBack) {
        act({ type: "back" });
      } else if (event.key === "ArrowRight" && canAdvance) {
        act({ type: "next" });
      } else if (event.key === " " && canToggle && !target?.closest("button")) {
        act({ type: playing ? "pause" : "play" });
      } else if (choices.current && ["ArrowDown", "ArrowUp", "ArrowRight"].includes(event.key)) {
        // Use native Enter/Space on the focused choice. Never choose a branch automatically.
        const buttons = [...choices.current.querySelectorAll("button")];
        const current = buttons.findIndex(b => b === target);
        const delta = event.key === "ArrowUp" ? -1 : 1;
        const index = current < 0 ? 0 : (current + delta + buttons.length) % buttons.length;
        buttons[index]?.focus();
      } else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [act, enabled, walk, canAdvance, canToggle, playing]);

  const speedControl = (
    <select className="reader-speed" title={t.speed} aria-label={t.speed} value={speed} disabled={!enabled}
      onChange={event => changeSpeed(speeds[event.target.selectedIndex] ?? 1)}>
      {speeds.map(value => <option key={value} value={value}>{value}×</option>)}
    </select>
  );
  const next = (
    <IconButton icon="debug-step-over" label={t.next} aria-keyshortcuts="ArrowRight" title={walk ? t.next + " (→)" : t.next}
      disabled={!enabled || !canAdvance}
      onClick={() => act({ type: "next" })} />
  );
  return (
    <section className="reader-player" data-status={walk?.status ?? "idle"} aria-label={t.player}>
      {!walk ? (
        <div className="reader-play-controls">
          <button className="reader-primary" type="button" disabled={!enabled} onClick={() => act({ type: "play" })}>
            <Icon name="play" />{t.start}
          </button>
          <button type="button" className="reader-here" disabled={!enabled || !cursor}
            onClick={() => cursor && act({ type: "start", nodeId: cursor.nodeId, spanIndex: cursor.spanIndex })}>
            {t.here}
          </button>
          {next}{speedControl}
          <span className="reader-static">{t.static}</span>
        </div>
      ) : (
        <>
          <div className="reader-step">
            <strong>{t.step(walk.step)}</strong>
            {line && <span className="reader-step-line">L{line}</span>}
            <span className="reader-status">{t.statuses[walk.status]}</span>
            {!!walk.loopCount && <span>{t.iterations(walk.loopCount)}</span>}
            <span className="reader-static">{t.static}</span>
          </div>
          <div aria-live="polite" aria-atomic="true">
            <div className="reader-explanation" key={walk.step}>
              {walk.explanation}
              {walk.reason && walk.reason !== walk.explanation && <strong>{walk.reason}</strong>}
              {narration && <div className="reader-narration"><Icon name="sparkle" /> AI · <strong>{narration.brief}</strong>
                {narration.detail && <span>{narration.detail}</span>}</div>}
            </div>
          </div>
          {waiting && (
            <div className="reader-choices" key={walk.nodeId} ref={choices} role="group" aria-label={t.statuses.choice}>
              {walk.choices.map(choice => (
                <button key={choice.edgeId} type="button" disabled={!enabled} title={choice.label}
                  onClick={() => act({ type: "choose", edgeId: choice.edgeId })}>
                  <Icon name="git-branch" />{choice.label}
                </button>
              ))}
            </div>
          )}
          <div className="reader-play-controls">
            <IconButton icon="debug-step-back" label={t.back} aria-keyshortcuts="ArrowLeft" title={t.back + " (←)"}
              disabled={!enabled || !walk.canBack} onClick={() => act({ type: "back" })} />
            <button className="reader-primary" type="button" disabled={!enabled || !canToggle}
              onClick={() => act({ type: playing ? "pause" : "play" })}>
              <Icon name={playing ? "debug-pause" : "play"} />{playing ? t.pause : t.play}
            </button>
            {next}
            <button type="button" className="reader-reselect" disabled={!enabled || !walk.canReselect}
              onClick={() => act({ type: "reselect" })}>
              <Icon name="discard" />{t.reselect}
            </button>
            {speedControl}
            <IconButton icon="close" className="icon-btn reader-stop" label={t.stop} title={t.stop + " (Esc)"}
              aria-keyshortcuts="Escape" disabled={!enabled} onClick={() => act({ type: "stop" })} />
          </div>
        </>
      )}
    </section>
  );
}

type PagerProps = {
  page: NonNullable<ReadingSnapshot["page"]>;
  changePage?: (index: number) => void;
};

export function ReaderPager({ page, changePage }: PagerProps) {
  const t = useContext(Labels);
  const { index, count, start, end, total, truncated } = page;
  return (
    <nav className="reader-pages" aria-label={t.page}>
      {truncated && <strong><Icon name="warning" />{t.partial}</strong>}
      <span>{start}–{end} / {t.nodes(total)}</span>
      {count > 1 && <>
        <IconButton icon="chevron-left" label={t.previousPage} disabled={!changePage || !index}
          onClick={() => changePage?.(index - 1)} />
        <select className="reader-page" aria-label={t.page} value={index} disabled={!changePage}
          onChange={event => changePage?.(Number(event.target.value))}>
          {Array.from({ length: count }, (_, n) => <option key={n} value={n}>{t.pageName(n + 1)} / {count}</option>)}
        </select>
        <IconButton icon="chevron-right" label={t.nextPage} disabled={!changePage || index + 1 === count}
          onClick={() => changePage?.(index + 1)} />
      </>}
    </nav>
  );
}
