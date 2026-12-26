import { useMemo, useState } from "react";
import type { AiItem, ReadingSnapshot } from "@tracer/core";
import { Icon } from "../ui/Icon";

type Row = ReadingSnapshot["symbols"][number];
type Props = {
  snapshot: ReadingSnapshot;
  notes?: AiItem[];
  enabled: boolean;
  open(typeId: string): void;
  reveal(nodeId: string): void;
};

function localBrief(row: Row, members: Row[], owner: Row | undefined, en: boolean) {
  const lines = row.comment?.split("\n").map(line => line.trim()).filter(Boolean) ?? [];
  const comment = lines.find(line => /^[@\\]brief\s+/.test(line))?.replace(/^[@\\]brief\s+/, "")
    ?? lines.find(line => !/^[@\\]/.test(line));
  if (comment) return comment;
  if (row.category === "type") {
    const names = members.slice(0, 4).map(m => m.name).join(en ? ", " : "、");
    if (names) return (en ? "Groups " : "组织成员 ") + names + (members.length > 4 ? "…" : "");
    return row.signature || row.name;
  }
  if (row.category === "field") return row.signature || row.name;
  const name = row.name.split("::").at(-1);
  if (owner && (name === owner.name || name === "constructor" || name === "__init__"))
    return en ? "Initializes a " + owner.name + " instance." : "初始化 " + owner.name + " 实例。";
  if (owner && name === "~" + owner.name)
    return en ? "Runs when a " + owner.name + " instance is destroyed." : "在 " + owner.name + " 实例销毁时执行。";
  const named = /^(get|set|is|has|on|init|load|save|parse|validate|read|write)(?:_|(?=[A-Z]))(.+)$/.exec(name ?? "");
  if (named?.[1] && named[2]) {
    const verb: Record<string, [string, string]> = {
      get: ["读取", "Get"], set: ["设置", "Set"], is: ["检查是否为", "Check for"], has: ["检查是否包含", "Check for"],
      on: ["处理事件", "Handle"], init: ["初始化", "Initialize"], load: ["加载", "Load"], save: ["保存", "Save"],
      parse: ["解析", "Parse"], validate: ["校验", "Validate"], read: ["读取", "Read"], write: ["写入", "Write"],
    };
    const action = verb[named[1]]?.[en ? 1 : 0];
    if (action) return (en ? "By name · " : "按名称推测 · ") + action + " " + named[2];
  }
  if (row.callees?.length) return (en ? "Calls " : "调用 ") + row.callees.slice(0, 4).join(en ? ", " : "、") +
    (row.callees.length > 4 ? "…" : "");
  const result = row.signature?.split(row.name + "(")[0]?.replace(/^(?:(?:static|virtual|inline|constexpr)\s+)+/, "").trim();
  if (result && /^[\w:<>,*&]+$/.test(result) && result.length < 48 && row.signature?.includes(row.name + "(") &&
      !/^(?:function|def|fn|func|public|private|protected|async|static|auto)$/.test(result))
    return result === "void" ? en ? "Runs " + name + " without a return value." : "执行 " + name + "，无返回值。" :
      (en ? "Returns " : "返回 ") + result + (en ? "." : " 类型的结果。");
  return row.signature || row.name;
}

export function FileGuide({ snapshot, notes, enabled, open, reveal }: Props) {
  const { symbols } = snapshot;
  const typeId = snapshot.fileGuide?.typeId;
  const en = snapshot.language === "en";
  const [query, setQuery] = useState("");
  const { byId, children, types, functions } = useMemo(() => {
    const byId = new Map(symbols.map(r => [r.nodeId, r]));
    const children = new Map<string, Row[]>();
    const types: Row[] = [], functions: Row[] = [];
    for (const row of symbols) {
      if (row.ownerId) {
        const list = children.get(row.ownerId) ?? [];
        list.push(row);
        children.set(row.ownerId, list);
      }
      if (row.category === "type") types.push(row);
      else if (!row.ownerId) functions.push(row);
    }
    return { byId, children, types, functions };
  }, [symbols]);
  const ai = new Map(notes?.map(item => [item.nodeId, item]));
  const active = typeId && byId.get(typeId);
  const scope = typeId ? children.get(typeId) ?? [] : symbols;
  const count = (kind: string) => scope.filter(row => row.category === kind).length;
  const needle = query.trim().toLowerCase();
  const match = (row: Row) => !needle || [row.name, row.signature, row.comment, ai.get(row.nodeId)?.brief]
    .some(value => value?.toLowerCase().includes(needle));

  function entry(row: Row) {
    const { nodeId, name, category, line, signature, comment } = row;
    const note = ai.get(nodeId);
    const type = category === "type";
    const owner = row.ownerId ? byId.get(row.ownerId) : undefined;
    const brief = note?.brief ?? localBrief(row, children.get(nodeId) ?? [], owner, en);
    const icon = type ? "symbol-class" : category === "field" ? "symbol-field" : "symbol-method";
    const action = type && nodeId !== typeId ? en ? "Members" : "成员" :
      category === "definition" ? en ? "Flow" : "流程" : "L" + line;
    return <div key={nodeId} className="code-row" data-kind={category}>
      <details>
        <summary>
          <span className="code-name"><Icon name="chevron-right" /><Icon name={icon} /><b>{name}</b>
            {category === "declaration" && <small>{en ? "Declaration" : "声明"}</small>}
            {note && <small className="code-ai">AI</small>}</span>
          <span className="code-brief" data-ai={!!note}>{brief}</span>
        </summary>
        <div className="code-more">
          {note?.detail && <p>{note.detail}</p>}
          {signature && <code>{signature}</code>}
          {comment && <p>{comment}</p>}
          {row.callees?.length && <p>{en ? "Calls · " : "调用 · "}{row.callees.join(" · ")}</p>}
          <button type="button" disabled={!enabled} onClick={() => reveal(nodeId)}>
            <Icon name="go-to-file" />{en ? "Go to source" : "定位源码"} · L{line}</button>
        </div>
      </details>
      <button type="button" className="code-jump" disabled={!enabled} aria-label={name + " · " + action}
        title={snapshot.fileName + " · L" + line} onClick={() => type && nodeId !== typeId ? open(nodeId) : reveal(nodeId)}>
        {action}{(category === "definition" || type && nodeId !== typeId) && <Icon name="chevron-right" />}</button>
    </div>;
  }

  function group(row: Row) {
    const members = children.get(row.nodeId) ?? [];
    const all = match(row);
    const visible = members.filter(r => (typeId || r.category !== "type") && (all || match(r)));
    if (!all && !visible.length) return null;
    const methods = visible.filter(r => r.category !== "field" && r.category !== "type");
    const fields = visible.filter(r => r.category === "field");
    const nested = visible.filter(r => r.category === "type");
    return <section key={row.nodeId} className="code-group">
      {entry(row)}
      {methods.length > 0 && <><h3>{en ? "Member functions" : "成员函数"} · {methods.length}</h3>{methods.map(entry)}</>}
      {fields.length > 0 && <><h3>{en ? "Fields" : "成员字段"} · {fields.length}</h3>{fields.map(entry)}</>}
      {nested.length > 0 && <><h3>{en ? "Nested types" : "嵌套类型"} · {nested.length}</h3>{nested.map(entry)}</>}
      {row.truncated && <p>{en ? "Only some fields are shown." : "成员过多，仅展示部分字段。"}</p>}
    </section>;
  }
  const groups = (active ? [active] : types).map(group).filter(Boolean);
  const free = active ? [] : functions.filter(match);
  return <section className="code-guide">
    <div className="code-filter">
      <div>{!active && <span>{en ? "Types" : "类型"} <b>{types.length}</b></span>}
        <span>{en ? "Functions" : "函数"} <b>{count("definition") + count("declaration")}</b></span>
        <span>{en ? "Fields" : "字段"} <b>{count("field")}</b></span></div>
      <label><Icon name="search" /><input type="search" value={query} onChange={event => setQuery(event.currentTarget.value)}
        aria-label={en ? "Filter by name or role" : "筛选名称或职责"} placeholder={en ? "Name or role" : "搜索名称或职责"} /></label>
    </div>
    {groups}
    {free.length > 0 && <section className="code-group">
      <h3>{en ? "File functions" : "文件函数"} · {free.length}</h3>{free.map(entry)}</section>}
    {!groups.length && !free.length && <p>{en ? "No matches" : "没有匹配的条目"}</p>}
  </section>;
}
