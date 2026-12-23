import type { ButtonHTMLAttributes } from "react";

/** A VS Code codicon (bundled font, no network). */
export const Icon = ({ name }: { name: string }) => <span className={`codicon codicon-${name}`} aria-hidden="true" />;

/** Square icon button; `label` is both the tooltip and the accessible name. */
export function IconButton({ icon, label, badge, ...rest }: { icon: string; label: string; badge?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className="icon-btn" title={label} aria-label={label} {...rest}>
      <Icon name={icon} />
      {badge && <span className="badge" aria-hidden="true" />}
    </button>
  );
}

export const Brand = () => (
  <span className="brand">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 6Q7 3 2 4.5v14Q7 17 12 20q5-3 10-1.5v-14Q17 3 12 6v14" />
      <path d="m8.5 9-3 2.5 3 2.5m7-5 3 2.5-3 2.5" />
    </svg>
    Code Reader
  </span>
);
