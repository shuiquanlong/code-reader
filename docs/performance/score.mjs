// Run from any directory. Read only local TSV files; never print participants' answers.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const base = dirname(fileURLToPath(import.meta.url));
const read = file => readFileSync(join(base, file), "utf8");
function rows(text) {
  return text.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/).map(s => s.split("\t"));
}
const [header, ...plan] = rows(read("trials.tsv"));
const answers = rows(read("answers.tsv")).slice(1);
const check = read("check.cpp");
const modes = ["原生", "本地", "AI"];
const answerFor = row => answers.find(a => a[2] === row[5]);
const groups = Array.from({ length: 10 }, (_, i) => String(i + 1));
const spread = values => Math.max(...values) - Math.min(...values);

// This small corpus deliberately avoids condition-like words in comments
// and literals. This is a check on these fixtures, not a general C++ parser.
function metrics(row) {
  const key = answerFor(row);
  assert.ok(key && key[0] === row[1] && key[1] === row[2] && key[3] === row[6] && key[4] === row[7]);
  const [, , fn, x, y, out] = key;
  assert.ok(check.includes('check("' + fn + '", ' + fn + "(" + x + ", " + y + "), " + out + ");"));
  assert.ok(["alpha.cpp", "beta.cpp", "gamma.cpp"].includes(row[4]));
  const body = read("tasks/" + row[4]).replace(/\r/g, "").split("int " + fn + "(")[1].split("\n}")[0];
  const lines = body.split("\n").slice(1).filter(s => /[^\s{}]/.test(s)).length;
  const complexity = 1 + (body.match(/\b(if|for|while|case)\b|\?|&&|\|\|/g) ?? []).length;
  const calls = [...body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].map(m => m[1])
    .filter(name => !["if", "while", "for", "switch"].includes(name));
  return { lines, complexity, fanOut: new Set(calls).size };
}
assert.equal(plan.length, 30);
assert.equal(answers.length, 30);
assert.equal(new Set(plan.map(row => row[5])).size, 30);
for (const id of groups) {
  const group = plan.filter(row => row[1] === id);
  assert.deepEqual(new Set(group.map(row => row[3])), new Set(modes));
  assert.deepEqual(new Set(group.map(row => row[2])), new Set(["A", "B", "C"]));
  const stats = group.map(metrics);
  const lines = stats.map(s => s.lines);
  assert.ok(spread(lines) <= .15 * Math.min(...lines));
  assert.ok(spread(stats.map(s => s.complexity)) <= 1);
  assert.ok(spread(stats.map(s => s.fanOut)) <= 1);
}

const path = process.argv[2];
if (!path || path === "--verify") {
  console.log("10 balanced groups, 30 distinct functions, 30 matching answer keys. No participant data scored.");
} else {
  const [head, ...results] = rows(readFileSync(path, "utf8"));
  assert.deepEqual(head, header);
  assert.equal(results.length, plan.length);
  const graded = results.map((row, i) => {
    const error = "请核对第 " + (i + 1) + " 题";
    const [, id, , mode, , , , , state, value, reason, audit, time, jumps] = row;
    assert.ok(row.length === header.length && row.slice(0, 8).join() === plan[i].slice(0, 8).join(), error);
    assert.ok(["冷", "热"].includes(state) && /^-?\d+$/.test(value) && /[^\s—]/.test(reason), error);
    assert.ok(["对", "错"].includes(audit) && /^\d+(?:[.]\d+)?$/.test(time) && +time > 0 && Number.isFinite(+time), error);
    assert.ok(/^\d+$/.test(jumps), error);
    return { id, state, mode, ok: audit === "对" && +value === +answerFor(row)[5], time: +time, jumps: +jumps };
  });
  const median = list => {
    const sorted = [...list].sort((a, b) => a - b);
    return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  };
  for (const state of ["冷", "热"]) {
    const subset = graded.filter(r => r.state === state);
    if (!subset.length) continue;
    const balanced = groups.filter(id => subset.filter(r => r.id === id && r.ok).length === 3);
    console.log(state + "态 · 三种模式均答对的同状态组数 " + balanced.length);
    let baseline;
    for (const mode of modes) {
      const tested = subset.filter(r => r.mode === mode);
      if (!tested.length) continue;
      const included = tested.filter(r => balanced.includes(r.id));
      const seconds = included.length ? median(included.map(r => r.time)) : undefined;
      if (mode === "原生") baseline = seconds;
      const gain = seconds && baseline ? ((1 - seconds / baseline) * 100).toFixed(1) + "%" : "无可比组";
      const incorrect = tested.filter(r => !r.ok).map(r => r.id);
      console.log(mode, { 答对: (tested.length - incorrect.length) + "/" + tested.length, 答错组: incorrect,
        可比组中位秒数: seconds, 相对原生用时降幅: gain, 可比组跳转总数: included.reduce((n, r) => n + r.jumps, 0) });
    }
  }
}
