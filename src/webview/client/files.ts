import type { DiffFile, LineTalk } from '../protocol';
import { diffTable } from './diff';
import { h, link } from './dom';

export interface FilesOptions {
  files: DiffFile[]; truncated: boolean; moreUrl: string; talks: LineTalk[]; split: boolean;
  viewed?: Set<string>; onViewed?: (path: string, on: boolean) => void; onOpen?: (path: string) => void; onLayout: (split: boolean) => void;
}

const LETTER: Record<string, string> = { added: 'A', removed: 'D', renamed: 'R', modified: 'M' };
const KIND: Record<string, string> = { added: 'added', removed: 'deleted', renamed: 'renamed', modified: 'modified' };

function blocks(add: number, del: number): HTMLElement {
  const n = add + del, a = n ? Math.round((add / n) * 5) : 0;
  return h('span', { class: 'blocks', 'aria-hidden': 'true' }, ...Array.from({ length: 5 }, (_, i) => h('i', { class: !n ? '' : i < a ? 'a' : 'd' })));
}

interface Dir { dirs: Map<string, Dir>; files: DiffFile[] }
function treeOf(files: DiffFile[]): Dir {
  const top: Dir = { dirs: new Map(), files: [] };
  for (const f of files) {
    let d = top;
    for (const p of f.path.split('/').slice(0, -1)) { if (!d.dirs.has(p)) d.dirs.set(p, { dirs: new Map(), files: [] }); d = d.dirs.get(p)!; }
    d.files.push(f);
  }
  return top;
}

/** GitHub's "Files changed": a file tree beside every diff, drawn as each one scrolls into view. */
export function filesView(o: FilesOptions): HTMLElement {
  const cards = new Map<string, HTMLElement>();
  const treeButtons = new Map<string, HTMLElement>();
  const draw = new Map<Element, () => void>();
  const watcher = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { draw.get(e.target)?.(); draw.delete(e.target); watcher.unobserve(e.target); } }, { rootMargin: '800px' });
  const progress = h('span', { class: 'muted' });
  const count = () => { if (o.viewed) progress.textContent = `${o.files.filter((f) => o.viewed!.has(f.path)).length} of ${o.files.length} viewed`; };

  for (const f of o.files) {
    const lines = f.additions + f.deletions;
    const body = h('div', { class: 'body' });
    const card = h('section', { class: 'file', 'aria-label': f.path });
    const opener = o.onOpen && !f.binary ? h('button', { onclick: () => o.onOpen!(f.path) }, 'Open in the editor') : undefined;
    const fill = () => body.replaceChildren(diffTable(f, o.split, o.talks.filter((t) => t.path === f.path)));
    if (f.patch === undefined) body.append(h('div', { class: 'none muted' }, h('p', {}, f.binary ? 'This file is binary, so there is no text to compare.' : f.status === 'renamed' && !lines && !f.tooLarge ? 'Renamed without changes.' : 'This change is too large to show here.'), !f.binary && (lines > 0 || f.tooLarge) && (o.onOpen ? h('button', { onclick: () => o.onOpen!(f.path) }, 'Open in the editor') : link('See it in the browser', o.moreUrl))));
    else if (lines > 600) body.append(h('div', { class: 'none' }, h('p', { class: 'muted' }, 'Large changes are folded at first.'), h('button', { onclick: fill }, `Show ${lines} changed lines`)));
    else { body.style.minHeight = `${Math.min(lines + 6, 60) * 19}px`; draw.set(card, () => { body.style.minHeight = ''; fill(); }); watcher.observe(card); }

    const fold = h('button', { class: 'quiet', 'aria-label': `Fold ${f.path}`, onclick: () => shut(!card.classList.contains('shut')) }, '▾');
    const shut = (on: boolean) => { card.classList.toggle('shut', on); fold.textContent = on ? '▸' : '▾'; fold.setAttribute('aria-expanded', String(!on)); };
    const tick = h('input', { type: 'checkbox', onchange: () => { mark(tick.checked); o.onViewed?.(f.path, tick.checked); shut(tick.checked); if (tick.checked && card.getBoundingClientRect().top < 0) card.scrollIntoView(); } });
    const mark = (on: boolean) => { if (on) o.viewed!.add(f.path); else o.viewed!.delete(f.path); treeButtons.get(f.path)?.classList.toggle('seen', on); count(); };
    if (o.viewed?.has(f.path)) { tick.checked = true; shut(true); }
    card.append(h('div', { class: 'top' }, fold, h('span', { class: 'grow path' }, f.from ? `${f.from} → ${f.path}` : f.path),
      ...(f.tooLarge && !lines ? [] : [h('span', { class: 'plus' }, `+${f.additions}`), h('span', { class: 'minus' }, `−${f.deletions}`), blocks(f.additions, f.deletions)]), opener,
      o.viewed && h('label', {}, tick, ' Viewed')), body);
    cards.set(f.path, card);
  }

  const list = (d: Dir): HTMLElement => h('ul', {},
    ...[...d.dirs].map(([name, sub]) => {
      let label = name;
      while (!sub.files.length && sub.dirs.size === 1) { const [[n, s]] = sub.dirs; label += `/${n}`; sub = s; }
      const inner = list(sub), arrow = h('span', {}, '▾');
      return h('li', {}, h('button', { onclick: () => { inner.hidden = !inner.hidden; arrow.textContent = inner.hidden ? '▸' : '▾'; } }, arrow, h('span', { class: 'name muted', title: label }, label)), inner);
    }),
    ...d.files.map((f) => {
      const b = h('button', { class: o.viewed?.has(f.path) ? 'seen' : undefined, title: f.path, onclick: () => cards.get(f.path)!.scrollIntoView() }, h('span', { class: `kind ${KIND[f.status] ?? 'modified'}`, title: f.status }, LETTER[f.status] ?? 'M'), h('span', { class: 'name' }, f.path.split('/').pop()!));
      treeButtons.set(f.path, b);
      return h('li', {}, b);
    }));
  const holder = h('div', {}, list(treeOf(o.files)));
  const filter = h('input', { type: 'text', placeholder: 'Filter files', 'aria-label': 'Filter files', oninput: () => {
    const hit = o.files.filter((f) => f.path.toLowerCase().includes(filter.value.trim().toLowerCase()));
    treeButtons.clear(); holder.replaceChildren(list(treeOf(hit)));
    for (const f of o.files) cards.get(f.path)!.hidden = !hit.includes(f);
  } });
  count();
  const grid = h('div', { class: 'files' }, h('nav', { class: 'tree', 'aria-label': 'Changed files' }, h('div', { class: 'line' }, filter), holder), h('div', {}, ...cards.values(), o.truncated && h('p', { class: 'note' }, 'There are more files than PRConvoy lists. ', link('See them all in the browser', o.moreUrl))));
  const add = o.files.reduce((n, f) => n + f.additions, 0), del = o.files.reduce((n, f) => n + f.deletions, 0);
  return h('div', {},
    h('div', { class: 'line' }, h('button', { class: 'quiet', onclick: () => grid.classList.toggle('solo') }, '☰ Files'), h('span', { class: 'grow' }, `${o.files.length} changed file${o.files.length === 1 ? '' : 's'} `, h('span', { class: 'plus' }, `+${add}`), ' ', h('span', { class: 'minus' }, `−${del}`)), progress,
      h('button', { 'aria-pressed': String(!o.split), class: o.split ? '' : 'primary', onclick: () => o.split && o.onLayout(false) }, 'Unified'), h('button', { 'aria-pressed': String(o.split), class: o.split ? 'primary' : '', onclick: () => !o.split && o.onLayout(true) }, 'Split')),
    grid);
}
