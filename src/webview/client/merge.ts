import type { MergeFromPanel, MergeRow, MergeToPanel } from '../protocol';
import { h, on, post, say, select, show } from './dom';

let rows: MergeRow[] = [];
let busy = false;
let order: string[] = [];
const ticked = new Set<string>();
const methods = new Map<string, string>();
const steps = new Map<string, { label: string; state: string; message?: string }>();
const send = (m: MergeFromPanel) => post(m);
const WORDS: Record<string, string> = { merging: 'Merging…', merged: 'Merged', failed: 'Stopped here', skipped: 'Skipped' };

function move(id: string, by: number): void {
  const i = order.indexOf(id), j = i + by;
  if (j < 0 || j >= order.length) return;
  [order[i], order[j]] = [order[j], order[i]];
  render();
}

function row(r: MergeRow, i: number): HTMLElement {
  const tick = h('input', { type: 'checkbox', disabled: busy || !r.seen, 'aria-label': `Merge ${r.label}`, onchange: () => { if (tick.checked) ticked.add(r.id); else ticked.delete(r.id); render(); } });
  tick.checked = ticked.has(r.id) && r.seen;
  return h('section', { class: 'card' },
    h('div', { class: 'line' }, tick, h('span', { class: 'grow' }, h('button', { class: 'link', onclick: () => send({ type: 'look', id: r.id }) }, r.label), ` ${r.title}`),
      h('button', { disabled: busy || i === 0, 'aria-label': `Move ${r.label} up`, onclick: () => move(r.id, -1) }, '↑'),
      h('button', { disabled: busy || i === order.length - 1, 'aria-label': `Move ${r.label} down`, onclick: () => move(r.id, 1) }, '↓')),
    h('div', { class: 'line' }, `Into ${r.base}`, h('span', { class: 'pill' }, `as ${r.account}`), select(`Merge method for ${r.label}`, r.methods.map((m) => ({ value: m.id, label: m.label })), methods.get(r.id) ?? r.method, (v) => methods.set(r.id, v)), h('span', { class: 'muted' }, r.note)),
    !r.seen && h('p', { class: 'note' }, 'You haven\'t looked at its latest commit yet. ', h('button', { onclick: () => send({ type: 'look', id: r.id }) }, 'Look at it')));
}

function render(): void {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const chosen = order.map((id) => byId.get(id)!).filter((r) => r.seen && ticked.has(r.id));
  const who = [...new Set(chosen.map((r) => r.account))].join(' and ');
  show(
    h('header', {}, h('h1', {}, 'Merge pull requests in order'), h('button', { disabled: busy, onclick: () => send({ type: 'refresh' }) }, 'Refresh')),
    h('p', { class: 'muted' }, 'They merge from top to bottom. If one can\'t be merged, the ones after it wait.'),
    steps.size > 0 && h('ul', { class: 'steps' }, ...[...steps.values()].map((s) => h('li', { class: s.state }, `${s.label}: ${WORDS[s.state] ?? s.state}${s.message ? `. ${s.message}` : ''}`))),
    ...order.map((id, i) => row(byId.get(id)!, i)),
    !rows.length && h('p', { class: 'muted' }, 'Nothing is ready to merge.'),
    rows.length > 0 && h('footer', {}, h('button', { class: 'primary', disabled: busy || !chosen.length, onclick: () => { steps.clear(); send({ type: 'merge', items: chosen.map((r) => ({ id: r.id, method: methods.get(r.id) ?? r.method })) }); } },
      busy ? 'Merging…' : chosen.length ? `Merge ${chosen.length} as ${who}…` : 'Tick the ones to merge')));
}

on<MergeToPanel>((m) => {
  if (m.type === 'state') { rows = m.rows; order = [...order.filter((id) => rows.some((r) => r.id === id)), ...rows.map((r) => r.id).filter((id) => !order.includes(id))]; }
  else if (m.type === 'busy') busy = m.busy;
  else {
    const label = rows.find((r) => r.id === m.id)?.label ?? steps.get(m.id)?.label ?? m.id;
    steps.set(m.id, { label, state: m.state, message: m.message });
    if (m.state === 'merged') ticked.delete(m.id);
    say(`${label}: ${WORDS[m.state] ?? m.state}`, m.state === 'failed' ? 'error' : 'info');
  }
  render();
});
