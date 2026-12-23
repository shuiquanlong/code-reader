import type { NodeSourceSpan } from "@tracer/core";

type Span = NodeSourceSpan["spans"][number];
type Call = NodeSourceSpan["calls"][number];
type Segment = { text: string; call?: Call; start: number; end: number };

/** Split at AST boundaries, keeping the innermost call for each piece of visible code. */
export function callSegments(span: Span, calls: Call[]): Segment[] {
  const pieces: Segment[] = [];
  const stack: Call[] = [];
  let position = span.start;
  function emit(end: number) {
    if (end > position) {
      const text = span.text.slice(position - span.start, end - span.start);
      pieces.push({ start: position, end, text, call: stack.at(-1) });
      position = end;
    }
  }
  function closeUntil(limit: number) {
    for (let current = stack.at(-1); current && current.end <= limit; current = stack.at(-1)) {
      emit(current.end);
      stack.pop();
    }
  }
  const ordered = calls.filter(c => c.spanIndex === span.spanIndex && c.start >= span.start &&
    c.end <= span.end && c.start < c.end).sort((a, b) => a.start - b.start || b.end - a.end);
  for (const call of ordered) {
    closeUntil(call.start);
    if ((stack.at(-1)?.end ?? span.end) < call.end) continue;
    emit(call.start);
    stack.push(call);
  }
  closeUntil(span.end);
  emit(span.end);
  return pieces;
}
