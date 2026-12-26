import type { WorkFromPanel, WorkState, WorkToPanel } from '../protocol';
import { h, link, on, post, say, select, show } from './dom';

let s: WorkState | undefined;
let step: string | undefined;
let done: { label: string; url: string; text: string } | undefined;
let failed: { text: string; helpUrl?: string } | undefined;
const form = { message: '', newBranch: '', base: '', title: '', body: '', draft: false };
let typedTitle = false, typedBody = false;
const ticks = new Map<string, boolean>();
const send = (m: WorkFromPanel) => post(m);
const LETTER: Record<string, string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };
const ticked = () => s!.files.filter((f) => ticks.get(f.path) ?? !f.risky);

function missing(): string | undefined {
  const p = s!;
  if (p.blocked) return p.blocked;
  if (p.needsBranch && !form.newBranch.trim()) return 'Name the new branch.';
  if (ticked().length && !form.message.trim()) return 'Write a commit message.';
  if (!p.existing && !form.title.trim()) return 'Give the pull request a title.';
  return undefined;
}

function footer(): HTMLElement {
  const p = s!, n = ticked().length, why = missing();
  const words = [n && `Commit ${n} file${n > 1 ? 's' : ''}`, (n || p.unpushed.length || !p.pushed) && 'push', !p.existing && 'open the pull request'].filter((x): x is string => Boolean(x));
  const label = words.length ? words.slice(0, -1).join(', ') + (words.length > 1 ? ' and ' : '') + words.at(-1) : 'Nothing to do';
  return h('footer', { id: 'footer' }, h('button', { class: 'go', disabled: Boolean(step || why || !words.length), onclick: () => { failed = undefined; send({ type: 'go', files: ticked().map((f) => f.path), message: form.message.trim(), newBranch: form.newBranch.trim(), base: form.base, title: form.title.trim(), body: form.body, draft: form.draft }); } }, step ?? `${label[0].toUpperCase()}${label.slice(1)} as ${p.account}`), why && !step && h('span', { class: 'muted' }, why));
}
const refooter = () => document.getElementById('footer')?.replaceWith(footer());

function field(kind: 'input' | 'textarea', label: string, value: string, set: (v: string) => void, rows = 5): HTMLElement {
  const el = kind === 'input' ? h('input', { type: 'text', 'aria-label': label, placeholder: label, disabled: Boolean(step) }) : h('textarea', { rows, 'aria-label': label, placeholder: label, disabled: Boolean(step) });
  el.value = value;
  el.addEventListener('input', () => { set(el.value); refooter(); });
  return el;
}

function files(p: WorkState): HTMLElement {
  const left = p.files.length - ticked().length;
  const all = h('input', { type: 'checkbox', disabled: Boolean(step), onchange: () => { for (const f of p.files) ticks.set(f.path, all.checked && !f.risky); render(); } });
  all.checked = left === 0; all.indeterminate = left > 0 && left < p.files.length;
  return h('section', { class: 'card' }, h('label', {}, all, h('b', {}, ` ${p.files.length} uncommitted file${p.files.length > 1 ? 's' : ''}`)),
    h('div', { class: 'pick' }, ...p.files.map((f) => {
      const c = h('input', { type: 'checkbox', disabled: Boolean(step), 'aria-label': `Commit ${f.path}`, onchange: () => { ticks.set(f.path, c.checked); render(); } });
      c.checked = ticks.get(f.path) ?? !f.risky;
      return h('label', {}, c, h('span', { class: `kind ${f.kind}`, title: f.kind }, LETTER[f.kind]), h('button', { class: 'link', onclick: (e: Event) => { e.preventDefault(); send({ type: 'file', path: f.path }); } }, f.from ? `${f.from} → ${f.path}` : f.path), f.risky && h('span', { class: 'error small' }, 'may hold a password or key'));
    })),
    left > 0 && h('p', { class: 'muted small' }, `${left} unticked file${left > 1 ? 's stay' : ' stays'} on this computer and won't be in the pull request.`),
    ticked().length > 0 && field('textarea', 'Commit message', form.message, (v) => {
      form.message = v;
      if (!typedTitle && !p.unpushed.length && !p.existing) { form.title = v.split('\n')[0]; const t = document.querySelector<HTMLInputElement>('[aria-label=Title]'); if (t) t.value = form.title; }
    }, 3));
}

function render(): void {
  if (!s) return;
  const p = s, y = window.scrollY;
  if (done) {
    show(h('header', {}, h('h1', {}, done.text)), h('section', { class: 'card ok' }, h('p', {}, link(done.label, done.url)), h('div', { class: 'line' }, h('button', { class: 'go', onclick: () => send({ type: 'view' }) }, 'View it here'), h('button', { onclick: () => { done = undefined; send({ type: 'refresh' }); } }, 'Back to my changes'))));
    return;
  }
  const draft = h('input', { type: 'checkbox', disabled: Boolean(step), onchange: () => { form.draft = draft.checked; } });
  draft.checked = form.draft;
  const base = select('Base branch', p.bases.map((b) => ({ value: b.name, label: b.note ? `${b.name} (${b.note})` : b.name })), form.base, (v) => { form.base = v; send({ type: 'base', base: v }); });
  base.disabled = Boolean(step);
  show(
    h('header', {}, h('h1', {}, 'Create a pull request'), h('button', { disabled: Boolean(step), onclick: () => send({ type: 'refresh' }) }, 'Refresh')),
    h('div', { class: 'line' }, h('b', {}, p.repo), h('span', { class: 'pill outline' }, p.isPrivate ? 'Private' : 'Public'), h('span', { class: 'pill' }, `as ${p.account}`), h('span', { class: 'muted small' }, p.folder)),
    p.blocked && h('p', { class: 'note' }, p.blocked),
    failed && h('p', { class: 'note error', role: 'alert' }, failed.text, ' ', failed.helpUrl && link('Fix this on GitHub', failed.helpUrl)),
    h('section', { class: 'card' }, h('div', { class: 'line' }, !p.existing && h('span', {}, 'Into '), !p.existing && base, !p.existing && ' from ', h('span', { class: 'ref mono' }, p.needsBranch ? form.newBranch || 'a new branch' : p.branch!)),
      p.existing && h('p', {}, 'This branch already has a pull request, ', link(p.existing.label, p.existing.url), '. Your commits will be added to it.'),
      p.needsBranch && h('div', { class: 'fields' }, h('p', { class: 'muted' }, p.branch ? `You are on ${p.branch}, so your work moves to a new branch first.` : 'No branch is checked out, so your work goes on a new one.'), field('input', 'New branch name', form.newBranch, (v) => { form.newBranch = v; }))),
    p.files.length ? files(p) : h('p', { class: 'muted' }, 'Everything is committed.'),
    p.unpushed.length > 0 && h('section', { class: 'card' }, h('b', {}, `${p.unpushed.length}${p.unpushed.length === 50 ? '+' : ''} commit${p.unpushed.length > 1 ? 's' : ''} to push`), h('ul', {}, ...p.unpushed.slice(0, 10).map((c) => h('li', {}, c))), p.unpushed.length > 10 && h('p', { class: 'muted' }, `and ${p.unpushed.length - 10} more`)),
    !p.existing && h('section', { class: 'card fields' }, h('b', {}, 'Pull request'), field('input', 'Title', form.title, (v) => { form.title = v; typedTitle = true; }), field('textarea', 'Description', form.body, (v) => { form.body = v; typedBody = true; }, 7), h('label', {}, draft, ' Open as a draft')),
    footer());
  window.scrollTo(0, y);
}

on<WorkToPanel>((m) => {
  if (m.type === 'state') {
    const first = !s;
    s = m;
    if (first) form.draft = m.draft;
    if (!form.newBranch && m.needsBranch) form.newBranch = m.branchIdea;
    if (!m.bases.some((b) => b.name === form.base)) form.base = m.base;
    if (!typedTitle && m.title) form.title = m.title;
    if (!typedBody && m.body) form.body = m.body;
  } else if (m.type === 'suggest') { if (m.base === form.base) { if (!typedTitle && m.title) form.title = m.title; if (!typedBody) form.body = m.body; } }
  else if (m.type === 'busy') { step = m.step; say(''); }
  else if (m.type === 'error') { failed = m; if (!s) say(m.text, 'error'); }
  else { done = m; Object.assign(form, { message: '', newBranch: '', title: '', body: '' }); typedTitle = typedBody = false; ticks.clear(); }
  render();
});
