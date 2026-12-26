import { common, createLowlight } from 'lowlight';
import type { DiffFile, LineTalk } from '../protocol';
import { h } from './dom';
import { talkBox } from './people';

const low = createLowlight(common);
const EXT: Record<string, string> = { mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', yml: 'yaml', vue: 'xml', svelte: 'xml', html: 'xml', svg: 'xml', h: 'c', hpp: 'cpp', cc: 'cpp', kts: 'kotlin', zsh: 'bash', toml: 'ini', dockerfile: 'bash', jsonc: 'json', webmanifest: 'json', mdc: 'markdown' };
function languageOf(path: string): string | undefined {
  const ext = path.split('/').pop()!.split('.').pop()!.toLowerCase();
  const name = EXT[ext] ?? ext;
  return low.registered(name) ? name : undefined;
}

interface Row { kind: 'add' | 'del' | 'same' | 'hunk'; old?: number; now?: number; text: string; mark?: [number, number] }

export function parsePatch(patch: string): Row[] {
  const rows: Row[] = [];
  let a = 0, b = 0;
  for (const l of patch.split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m) { a = Number(m[1]); b = Number(m[2]); rows.push({ kind: 'hunk', text: l }); }
    else if (l[0] === '+') rows.push({ kind: 'add', now: b++, text: l.slice(1) });
    else if (l[0] === '-') rows.push({ kind: 'del', old: a++, text: l.slice(1) });
    else if (l[0] !== '\\') rows.push({ kind: 'same', old: a++, now: b++, text: l.slice(1) });
  }
  // Where a removed line has a matching added one, mark the part that differs.
  for (const { dels, adds } of runs(rows)) for (let i = 0; i < Math.min(dels.length, adds.length); i++) {
    const x = dels[i].text, y = adds[i].text;
    let s = 0, e = 0;
    while (s < x.length && s < y.length && x[s] === y[s]) s++;
    while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
    if (s + e < Math.max(x.length, y.length) * 0.3) continue;
    dels[i].mark = [s, x.length - e]; adds[i].mark = [s, y.length - e];
  }
  return rows;
}

function runs(rows: Row[]): { dels: Row[]; adds: Row[] }[] {
  const out: { dels: Row[]; adds: Row[] }[] = [];
  for (let i = 0; i < rows.length;) {
    if (rows[i].kind !== 'del' && rows[i].kind !== 'add') { i++; continue; }
    const dels: Row[] = [], adds: Row[] = [];
    while (rows[i]?.kind === 'del') dels.push(rows[i++]);
    while (rows[i]?.kind === 'add') adds.push(rows[i++]);
    out.push({ dels, adds });
  }
  return out;
}

type Tree = { type: string; value?: string; properties?: { className?: unknown }; children?: Tree[] };
/** Text of one line with colours, split where the changed part begins and ends. */
function code(r: Row, lang: string | undefined): (Node | string)[] {
  let pos = 0;
  const [from, to] = r.mark ?? [0, 0];
  const text = (s: string): (Node | string)[] => {
    const start = pos, end = pos += s.length;
    if (from >= to || end <= from || start >= to) return [s];
    const a = Math.max(0, from - start), b = Math.min(s.length, to - start);
    return [s.slice(0, a), h('span', { class: 'w' }, s.slice(a, b)), s.slice(b)].filter((x) => x !== '');
  };
  const walk = (n: Tree): (Node | string)[] => (n.type === 'text' ? text(n.value ?? '') : n.type === 'element' ? [h('span', { class: ([] as string[]).concat(n.properties?.className as string[] ?? []).join(' ') }, ...(n.children ?? []).flatMap(walk))] : (n.children ?? []).flatMap(walk));
  if (!lang || r.text.length > 500) return text(r.text);
  try { return walk(low.highlight(lang, r.text) as unknown as Tree); } catch { pos = 0; return text(r.text); }
}

export function diffTable(file: DiffFile, split: boolean, talks: LineTalk[]): HTMLElement {
  const rows = parsePatch(file.patch ?? '');
  const lang = rows.length < 3000 ? languageOf(file.path) : undefined;
  const t = h('table', { class: `diff${split ? ' split' : ''}` });
  const body = h('tbody');
  if (split) t.append(h('colgroup', {}, h('col', { width: 46 }), h('col'), h('col', { width: 46 }), h('col')));
  const wide = split ? 4 : 4;
  const talkRows = (r?: Row) => (r ? talks.filter((x) => !x.outdated && x.line !== undefined && x.line === (x.side === 'LEFT' ? (r.kind === 'add' ? undefined : r.old) : (r.kind === 'del' ? undefined : r.now))) : [])
    .map((x) => h('tr', { class: 'thread' }, h('td', { colspan: wide }, x.resolved && h('span', { class: 'pill outline' }, 'Resolved'), ...x.comments.map((c) => talkBox(c.author, 'commented', c.at, c.url, c.body)))));
  const hunk = (r: Row) => h('tr', { class: 'hunk' }, h('td', { colspan: wide }, r.text));
  if (!split) {
    for (const r of rows) body.append(r.kind === 'hunk' ? hunk(r) : h('tr', { class: r.kind }, h('td', { class: 'no' }, String(r.old ?? '')), h('td', { class: 'no' }, String(r.now ?? '')), h('td', { class: 'sign' }, r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''), h('td', {}, ...code(r, lang))), ...talkRows(r));
  } else {
    const side = (r: Row | undefined, n?: number) => (r ? [h('td', { class: `no ${r.kind}` }, String(n ?? '')), h('td', { class: r.kind }, ...code(r, lang))] : [h('td', { class: 'no blank' }), h('td', { class: 'blank' })]);
    const pair = (a?: Row, b?: Row) => body.append(h('tr', {}, ...side(a, a?.old), ...side(b, b?.now)), ...talkRows(a), ...(a === b ? [] : talkRows(b)));
    for (let i = 0; i < rows.length;) {
      const r = rows[i];
      if (r.kind === 'hunk') { body.append(hunk(r)); i++; }
      else if (r.kind === 'same') { pair(r, r); i++; }
      else {
        const [{ dels, adds }] = runs(rows.slice(i, i + nextSame(rows, i)));
        for (let k = 0; k < Math.max(dels.length, adds.length); k++) pair(dels[k], adds[k]);
        i += dels.length + adds.length;
      }
    }
  }
  t.append(body);
  return t;
}
function nextSame(rows: Row[], i: number): number { let n = 0; while (rows[i + n] && (rows[i + n].kind === 'add' || rows[i + n].kind === 'del')) n++; return n; }
