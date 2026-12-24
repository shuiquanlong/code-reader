import { useEffect, useState } from "react";

export function Elapsed({ start, limit, en, label }: { start: number; limit?: number; en: boolean; label?: string }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  const time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, "0")).join(":");
  return <div className="reader-project-counts">
    {label && <span>{label} · </span>}
    <span role="timer">{en ? "Elapsed " : "已等待 "}{time}</span>
    <span>· {limit ? en ? limit + " min limit" : "上限 " + limit + " 分钟" : en ? "No extension timeout" : "扩展不限时"}</span>
  </div>;
}
