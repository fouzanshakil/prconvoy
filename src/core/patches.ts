import { createHash } from 'crypto';

/** Names one version of a change, for hosts that don't send a file's own hash. */
export const changeId = (...parts: string[]): string => createHash('sha1').update(parts.join('\0')).digest('hex');

export function countLines(patch: string): { additions: number; deletions: number } {
  let additions = 0, deletions = 0;
  for (const l of patch.split('\n')) if (l[0] === '+') additions++; else if (l[0] === '-') deletions++;
  return { additions, deletions };
}

/** Git writes unusual file names in quotes, with every other byte as an octal number. */
function unquote(name: string): string {
  if (!name.startsWith('"')) return name.replace(/\t$/, '');
  const bytes: Buffer[] = [];
  const plain: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };
  for (const m of name.slice(1, name.lastIndexOf('"')).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) bytes.push(m[1] ? Buffer.from([parseInt(m[1], 8)]) : Buffer.from(m[2] ? plain[m[2]] ?? m[2] : m[3]));
  return Buffer.concat(bytes).toString('utf8');
}

/** Splits a whole git diff into the hunks of each file, by its new path (the old one if it was deleted). */
export function splitDiff(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of diff.split(/^(?=diff --git )/m)) {
    const at = part.search(/^@@ /m);
    if (at < 0) continue;
    const head = part.slice(0, at);
    const side = (mark: string) => { const m = new RegExp(`^${mark} (.+)$`, 'm').exec(head); return m ? unquote(m[1]) : undefined; };
    const now = side('\\+\\+\\+'), old = side('---');
    const path = now && now !== '/dev/null' ? now : old;
    if (path) out.set(path.replace(/^(?:[ab]\/|(?:src|dst):\/\/)/, ''), part.slice(at).replace(/\n$/, ''));
  }
  return out;
}

type Edit = [' ' | '-' | '+', string];
/** Past this many changed lines, a rewritten part is shown as removed and added in full, which is quick to work out. */
const MOST_EDITS = 1500;

/** The shortest way from one list of lines to the other (Myers' algorithm). */
function edits(a: string[], b: string[]): Edit[] {
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const same = (l: string): Edit => [' ', l];
  return [...a.slice(0, s).map(same), ...middle(a.slice(s, a.length - e), b.slice(s, b.length - e)), ...a.slice(a.length - e).map(same)];
}
function middle(a: string[], b: string[]): Edit[] {
  const all = (): Edit[] => [...a.map((l): Edit => ['-', l]), ...b.map((l): Edit => ['+', l])];
  if (!a.length || !b.length) return all();
  const max = Math.min(a.length + b.length, MOST_EDITS), zero = max + 1;
  const v = new Int32Array(2 * max + 3);
  const rounds: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    rounds.push(v.slice(zero - d - 1, zero + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[zero + k - 1] < v[zero + k + 1]) ? v[zero + k + 1] : v[zero + k - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      v[zero + k] = x;
      if (x >= a.length && x - k >= b.length) return back(a, b, rounds);
    }
  }
  return all();
}
function back(a: string[], b: string[], rounds: Int32Array[]): Edit[] {
  const out: Edit[] = [];
  let x = a.length, y = b.length;
  for (let d = rounds.length - 1; d > 0; d--) {
    const at = (k: number) => rounds[d][k + d + 1], k = x - y;
    const from = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(from), py = px - from;
    while (x > px && y > py) { out.push([' ', a[--x]]); y--; }
    if (x === px) out.push(['+', b[--y]]); else out.push(['-', a[--x]]);
  }
  while (x > 0 && y > 0) { out.push([' ', a[--x]]); y--; }
  return out.reverse();
}

function linesOf(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop(); else lines[lines.length - 1] += '\n\\ No newline at end of file';
  return lines;
}

/** The hunks between two versions of a file, for hosts that don't send any. Undefined when no line differs. */
export function comparePatch(before: string, after: string, context = 3): string | undefined {
  const all = edits(linesOf(before), linesOf(after));
  const changed = all.flatMap(([op], i) => (op === ' ' ? [] : i));
  if (!changed.length) return undefined;
  const spans: [number, number][] = [];
  for (const i of changed) {
    const last = spans[spans.length - 1], from = Math.max(0, i - context), to = Math.min(all.length, i + context + 1);
    if (last && from <= last[1]) last[1] = to; else spans.push([from, to]);
  }
  const out: string[] = [];
  let i = 0, old = 0, now = 0;
  const count = (op: string) => { if (op !== '+') old++; if (op !== '-') now++; };
  for (const [from, to] of spans) {
    for (; i < from; i++) count(all[i][0]);
    const startOld = old, startNow = now, body: string[] = [];
    let added: string[] = [];
    for (; i < to; i++) {
      const [op, line] = all[i];
      count(op);
      // Within one change, removed lines go before added ones, as git writes them.
      if (op === '+') added.push(`+${line}`);
      else { if (op === ' ') { body.push(...added); added = []; } body.push(op + line); }
    }
    body.push(...added);
    const n = old - startOld, m = now - startNow;
    out.push(`@@ -${n ? startOld + 1 : startOld},${n} +${m ? startNow + 1 : startNow},${m} @@`, ...body);
  }
  return out.join('\n');
}
