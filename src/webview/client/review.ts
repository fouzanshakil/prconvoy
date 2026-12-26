import type { DiffFile, ReviewFromPanel, ReviewState, ReviewToPanel } from '../protocol';
import { h, link, on, post, say, select, show } from './dom';
import { filesView } from './files';
import { ago, avatar, talkBox, when } from './people';

type Tab = 'talk' | 'commits' | 'checks' | 'files';
let s: ReviewState | undefined;
let busy = false;
let tab: Tab = 'talk';
let commit: string | undefined;
let split = false;
let popped = false;
let text = '';
let method = '';
let viewed = new Set<string>();
const commits = new Map<string, { files: DiffFile[]; truncated: boolean }>();
/** Drawn diffs, kept so that switching tabs or refreshing doesn't lose the place. */
let drawn: { key: string; el: HTMLElement } | undefined;
const scrolls = new Map<string, number>();
const send = (m: ReviewFromPanel) => post(m);
const MARK: Record<string, string> = { passed: '✓', failed: '✕', running: '●', skipped: '○' };

const place = () => `${tab} ${commit ?? ''}`;
function go(to: Tab, oid?: string): void {
  scrolls.set(place(), window.scrollY);
  tab = to; commit = oid; popped = false;
  if (oid && !commits.has(oid)) send({ type: 'commit', oid });
  render();
  window.scrollTo(0, scrolls.get(place()) ?? 0);
}

function button(label: string, why: string | undefined, act: () => void, cls = ''): HTMLElement {
  return h('button', { class: cls, disabled: busy || Boolean(why), title: why, onclick: act }, label);
}

function reviewBox(p: ReviewState): HTMLElement {
  const box = h('textarea', { rows: 5, 'aria-label': 'Your comment', placeholder: 'Leave a comment', disabled: busy, oninput: () => { text = box.value; } });
  box.value = text;
  const need = (act: () => void, what: string) => () => (text.trim() ? act() : (say(`Write ${what} first.`, 'error'), box.focus()));
  return h('div', {}, box, h('div', { class: 'line' },
    button(`Approve as ${p.acting}`, p.approveBlocked, () => send({ type: 'approve', text }), 'go'),
    button(`Request changes as ${p.acting}`, p.changesBlocked, need(() => send({ type: 'changes', text }), 'what should change')),
    button(`Comment as ${p.acting}`, undefined, need(() => send({ type: 'comment', text }), 'a comment'))),
    p.approveBlocked && h('p', { class: 'muted small' }, `Approving is off: ${p.approveBlocked}`));
}

const TONE: Record<string, string> = { SUCCESS: 'passed', FAILURE: 'failed', ERROR: 'failed', PENDING: 'running', EXPECTED: 'running' };

function checkList(p: ReviewState): HTMLElement {
  if (!p.checks.length) return h('p', { class: 'muted' }, 'This commit has no checks.');
  const order = ['failed', 'running', 'passed', 'skipped'];
  return h('div', { class: 'box checks' }, ...[...p.checks].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)).map((c) => h('div', {}, h('b', { class: c.state }, MARK[c.state] ?? ''), h('span', { class: 'grow' }, c.url ? link(c.name, c.url) : c.name), c.required && h('span', { class: 'pill outline' }, 'Required'), h('span', { class: 'muted' }, c.state))));
}

function mergeBox(p: ReviewState): HTMLElement {
  const count = (x: string) => p.checks.filter((c) => c.state === x).length;
  const failed = count('failed'), running = count('running');
  return h('div', { class: 'card' },
    h('p', {}, h('b', { class: p.merged ? 'merged-t' : p.mergeBlocked ? 'running' : 'passed' }, p.status)),
    p.checks.length > 0 && h('p', {}, h('button', { class: 'link', onclick: () => go('checks') }, failed ? `${failed} check${failed > 1 ? 's' : ''} failed` : running ? `${running} check${running > 1 ? 's' : ''} still running` : 'All checks have passed')),
    p.warning && h('p', { class: 'note' }, p.warning),
    p.open && h('div', { class: 'line' },
      p.methods.length > 0 && select('Merge method', p.methods.map((m) => ({ value: m.id, label: m.label })), method || p.method, (v) => { method = v; }),
      button(`Merge into ${p.base} as ${p.acting}…`, p.mergeBlocked, () => send({ type: 'merge', method: method || p.method }), 'go')));
}

function conversation(p: ReviewState): HTMLElement {
  return h('div', {},
    talkBox(p.author, 'opened this', p.createdAt, p.url, p.body),
    ...p.remarks.map((r) => (r.body.trim() ? talkBox(r.author, r.kind, r.at, r.url, r.body, r.where)
      : h('div', { class: 'event' }, h('b', { class: r.kind === 'approved' ? 'passed' : r.kind === 'requested changes' ? 'failed' : undefined }, r.kind === 'approved' ? '✓ ' : ''), h('b', {}, r.author), ` ${r.kind} `, when(r.at, r.url)))),
    p.remarksTruncated && h('p', { class: 'note' }, 'Only the latest comments are shown. ', link('See them all in the browser', p.url)),
    mergeBox(p), p.open && h('div', { class: 'card' }, reviewBox(p)));
}

function commitList(p: ReviewState): HTMLElement {
  const days = new Map<string, ReviewState['commits']>();
  for (const c of p.commits) { const d = new Date(c.at).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }); days.set(d, [...days.get(d) ?? [], c]); }
  return h('div', {}, p.commitsTruncated && h('p', { class: 'note' }, 'Only the latest 100 commits are shown.'),
    ...[...days].flatMap(([d, cs]) => [h('h2', { class: 'muted' }, `Commits on ${d}`), h('div', { class: 'box' }, ...cs.map((c) => h('div', { class: 'commit' }, avatar(c.author),
      h('div', { class: 'grow' }, h('button', { class: 'link', onclick: () => go('commits', c.oid) }, h('b', {}, c.subject)), h('div', { class: 'muted small' }, `${c.author} committed ${ago(c.at)}`)),
      Boolean(c.checks) && h('b', { class: TONE[c.checks!], title: 'Checks' }, MARK[TONE[c.checks!]] ?? ''), h('button', { class: 'mono', title: 'See what this commit changed', onclick: () => go('commits', c.oid) }, c.oid.slice(0, 7)))))]));
}

function diffs(key: string, make: () => HTMLElement): HTMLElement {
  if (drawn?.key !== key) drawn = { key, el: make() };
  return drawn.el;
}
const layout = (v: boolean) => { split = v; render(); };

function oneCommit(p: ReviewState, oid: string): HTMLElement {
  const i = p.commits.findIndex((c) => c.oid === oid), c = p.commits[i];
  if (!c) return h('p', { class: 'note' }, 'This commit is no longer part of the pull request. ', h('button', { onclick: () => go('commits') }, 'All commits'));
  const got = commits.get(oid), older = p.commits[i - 1], newer = p.commits[i + 1];
  return h('div', {},
    h('div', { class: 'line' }, h('button', { onclick: () => go('commits') }, '← All commits'), h('span', { class: 'grow' }), h('button', { disabled: !older, onclick: () => go('commits', older.oid) }, 'Previous'), h('span', { class: 'muted' }, `${i + 1} of ${p.commits.length}`), h('button', { disabled: !newer, onclick: () => go('commits', newer.oid) }, 'Next')),
    h('div', { class: 'card' }, h('b', {}, c.subject), c.body && h('p', {}, ...c.body.split('\n').flatMap((l) => [l, h('br')])), h('div', { class: 'line muted' }, avatar(c.author), `${c.author} committed ${ago(c.at)}`, link(c.oid.slice(0, 7), c.url))),
    got ? diffs(`${oid} ${split}`, () => filesView({ ...got, moreUrl: c.url, talks: [], split, onLayout: layout })) : h('p', { class: 'muted' }, 'Loading this commit…'));
}

function render(): void {
  if (!s) return;
  const p = s, y = window.scrollY;
  const tabs: [Tab, string, number | undefined][] = [['talk', 'Conversation', p.remarks.length], ['commits', 'Commits', p.commits.length], ['checks', 'Checks', p.checks.length], ['files', 'Files changed', p.files.length]];
  const unchecked = p.checks.some((c) => c.state === 'failed');
  show(
    h('header', {}, h('h1', { class: 'grow' }, `${p.title} `, h('span', { class: 'muted' }, p.label.slice(p.label.search(/[#!]\d+$/)))), h('button', { onclick: () => send({ type: 'refresh' }), disabled: busy }, busy ? 'Working…' : 'Refresh'), h('button', { onclick: () => send({ type: 'external', url: p.url }) }, 'Browser ↗')),
    h('div', { class: 'line' }, h('span', { class: `state${p.merged ? ' merged' : !p.open ? ' closed' : p.isDraft ? ' draft' : ''}` }, p.merged ? 'Merged' : !p.open ? 'Closed' : p.isDraft ? 'Draft' : 'Open'),
      h('span', {}, h('b', {}, p.author), ` wants to merge ${p.commits.length}${p.commitsTruncated ? '+' : ''} commit${p.commits.length === 1 ? '' : 's'} into `, h('span', { class: 'ref mono' }, p.base), ' from ', h('span', { class: 'ref mono' }, p.head)), h('span', { class: 'muted' }, p.label.replace(/[#!]\d+$/, ''))),
    h('div', { class: 'bar' }, ...tabs.map(([id, name, n]) => h('button', { class: 'tab', role: 'tab', 'aria-selected': String(tab === id), onclick: () => go(id) }, name, h('span', { class: `pill${id === 'checks' && unchecked ? ' failed outline' : ' outline'}` }, String(n)))),
      h('div', { class: 'right' }, h('span', { class: 'muted' }, 'Acting as '), p.accounts.length > 1 ? select('Acting account', p.accounts.map((a) => ({ value: a.id, label: a.login })), p.actingId, (v) => send({ type: 'acting', id: v })) : h('b', {}, p.acting),
        p.open && h('button', { class: 'go', 'aria-expanded': String(popped), onclick: () => { popped = !popped; render(); } }, 'Review ▾'), popped && p.open && h('div', { class: 'card pop' }, h('b', {}, 'Finish your review'), reviewBox(p)))),
    tab === 'talk' ? conversation(p) : tab === 'commits' ? (commit ? oneCommit(p, commit) : commitList(p)) : tab === 'checks' ? checkList(p)
      : diffs(`${p.commit} ${split} ${p.threads.length}`, () => filesView({ files: p.files, truncated: p.filesTruncated, moreUrl: p.filesUrl, talks: p.threads, split, viewed, onViewed: (path, isOn) => send({ type: 'viewed', path, on: isOn }), onOpen: (path) => send({ type: 'file', path }), onLayout: layout })));
  window.scrollTo(0, y);
}

on<ReviewToPanel>((m) => {
  if (m.type === 'state') { s = m; viewed = new Set(m.viewed); }
  else if (m.type === 'busy') busy = m.busy;
  else if (m.type === 'commit') commits.set(m.oid, m);
  else if (m.type === 'sent') { text = ''; popped = false; say(m.text); setTimeout(() => say(''), 6000); }
  else say(m.text, 'error');
  render();
});
