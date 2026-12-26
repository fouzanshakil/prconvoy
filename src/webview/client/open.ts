import type { OpenFromPanel, OpenResult, OpenRow, OpenState, OpenToPanel } from '../protocol';
import { h, link, on, post, say, select, show } from './dom';

interface Edit { ticked: boolean; base: string; title: string; body: string; draft: boolean; typed: boolean }
let state: OpenState | undefined;
let busy = false;
let related = true;
let notes: string[] = [];
const edits = new Map<string, Edit>();
const results = new Map<string, OpenResult>();
/** Rows that were opened stay on screen, though they are no longer ready branches. */
const done = new Map<string, OpenRow>();
const send = (m: OpenFromPanel) => post(m);

function editOf(r: OpenRow): Edit {
  let e = edits.get(r.id);
  if (!e) edits.set(r.id, e = { ticked: r.current, base: r.base, title: r.title, body: r.body, draft: state!.draft, typed: false });
  if (!r.bases.some((b) => b.name === e.base)) e.base = r.base;
  return e;
}

const chosen = () => state!.rows.filter((r) => !results.get(r.id)?.ok && editOf(r).ticked);

function footer(): HTMLElement {
  const rows = chosen();
  const who = [...new Set(rows.map((r) => r.account))].join(' and ');
  const retry = rows.length > 0 && rows.every((r) => results.get(r.id)?.ok === false);
  const untitled = rows.some((r) => !editOf(r).title.trim());
  const n = rows.length;
  return h('footer', { id: 'footer' },
    h('label', {}, checkbox(related, (v) => { related = v; }), ' Add links between them'),
    h('button', { class: 'primary', disabled: busy || !n || untitled, onclick: open }, busy ? 'Opening…' : n ? `${retry ? 'Retry' : 'Open'} ${n} pull request${n > 1 ? 's' : ''} as ${who}` : 'Tick a branch to open it'),
    untitled && h('span', { class: 'muted' }, 'Every ticked branch needs a title.'));
}
const refreshFooter = () => document.getElementById('footer')?.replaceWith(footer());

function checkbox(checked: boolean, set: (v: boolean) => void, label?: string): HTMLInputElement {
  const c = h('input', { type: 'checkbox', disabled: busy, 'aria-label': label, onchange: () => { set(c.checked); refreshFooter(); } });
  c.checked = checked;
  return c;
}

function open(): void {
  const items = chosen().map((r) => { const e = editOf(r); return { id: r.id, base: e.base, title: e.title.trim(), body: e.body, draft: e.draft }; });
  if (items.length) send({ type: 'open', related, items });
}

function row(r: OpenRow): HTMLElement {
  const res = results.get(r.id);
  const heading = h('span', {}, h('b', {}, r.branch), ` in ${r.repo}`, h('span', { class: 'pill' }, `as ${r.account}`), r.current && h('span', { class: 'muted' }, ' checked out'));
  if (res?.ok) return h('section', { class: 'card ok' }, heading, h('p', {}, 'Opened ', link(res.label ?? 'pull request', res.url!)));
  const e = editOf(r);
  const title = h('input', { type: 'text', value: e.title, disabled: busy, 'aria-label': `Title for ${r.branch}`, oninput: () => { e.title = title.value; e.typed = true; refreshFooter(); } });
  const body = h('textarea', { rows: 4, disabled: busy, 'aria-label': `Description for ${r.branch}`, oninput: () => { e.body = body.value; e.typed = true; } });
  body.value = e.body;
  const base = select(`Base branch for ${r.branch}`, r.bases.map((b) => ({ value: b.name, label: b.note ? `${b.name} (${b.note})` : b.name })), e.base, (v) => { e.base = v; send({ type: 'base', id: r.id, base: v }); });
  base.disabled = busy;
  return h('section', { class: `card${e.ticked ? '' : ' off'}` },
    h('label', { class: 'head' }, checkbox(e.ticked, (v) => { e.ticked = v; render(); }), ' ', heading),
    h('div', { class: 'muted small' }, r.folder),
    e.ticked && h('div', { class: 'fields' },
      h('div', { class: 'line' }, 'Into ', base, h('label', {}, checkbox(e.draft, (v) => { e.draft = v; }), ' Draft')),
      title, body),
    res && h('p', { class: 'error', role: 'alert' }, `Not opened: ${res.error} `, res.helpUrl && link('Fix this on GitHub', res.helpUrl)));
}

function render(): void {
  if (!state) return;
  const s = state;
  const rows = [...done.values(), ...s.rows.filter((r) => !done.has(r.id))];
  const y = window.scrollY;
  show(
    h('header', {}, h('h1', {}, 'Open pull requests together'), h('button', { onclick: () => send({ type: 'refresh' }), disabled: busy || s.loading }, s.loading ? 'Looking…' : 'Refresh')),
    ...s.problems.map((p) => h('p', { class: 'error' }, p)),
    ...notes.map((n) => h('p', { class: 'note' }, n)),
    s.noAccounts && h('p', {}, 'Add an account first. ', h('button', { onclick: () => send({ type: 'addAccount' }) }, 'Add an account')),
    !s.noAccounts && s.unlinked.length > 0 && h('section', { class: 'card' }, h('p', {}, 'Choose which account these repos belong to:'),
      ...s.unlinked.map((u) => h('div', { class: 'line' }, u.repo, h('button', { onclick: () => send({ type: 'link', root: u.root }) }, 'Choose account')))),
    ...rows.map(row),
    !rows.length && !s.loading && !s.noAccounts && h('p', { class: 'muted' }, 'No pushed branch is waiting for a pull request. Push a branch, then refresh.'),
    rows.some((r) => !done.has(r.id)) && footer());
  window.scrollTo(0, y);
}

on<OpenToPanel>((m) => {
  if (m.type === 'state') state = m;
  else if (m.type === 'busy') { busy = m.busy; if (busy) { say('Opening…'); notes = []; } }
  else if (m.type === 'suggest') { const e = edits.get(m.id); if (e && !e.typed && e.base === m.base) { e.title = m.title; e.body = m.body; } }
  else if (m.type === 'results') {
    for (const r of m.results) { results.set(r.id, r); const from = state?.rows.find((x) => x.id === r.id); if (r.ok && from) done.set(r.id, from); }
    notes = m.notes;
    const bad = m.results.filter((r) => !r.ok).length;
    say(bad ? `${m.results.length - bad} opened, ${bad} failed. Fix and retry only the ones that failed.` : `${m.results.length} opened.`, bad ? 'error' : 'info');
  }
  render();
});
