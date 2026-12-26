import { withoutEmails } from '../src/core/words';
import { describe, expect, it } from 'vitest';
import { relatedTo, suggestText, withRelated } from '../src/core/compose';
import { approveBlocker, buildQueue, mergeBlocker, type Sighting } from '../src/core/queue';
import { learnServer } from '../src/core/hosts';
import { hostedRepo, parseRemote } from '../src/core/remote';
import { suggestAccount } from '../src/core/suggest';
import type { Account, PullRequest } from '../src/core/types';
import { explain, GitHubClient } from '../src/github/client';
import { Memory } from '../src/services/memory';

const ana: Account = { id: 'github.com:101', host: 'github.com', login: 'ana', source: 'editor' };
const studio: Account = { id: 'github.com:102', host: 'github.com', login: 'ana-studio', source: 'editor' };
const own = new Set(['github.com:ana', 'github.com:ana-studio']);
const pull = (p: Partial<PullRequest> = {}): PullRequest => ({
  id: 'x', host: 'github.com', repo: 'ana/blog', number: 1, title: 't', url: 'https://github.com/ana/blog/pull/1', isDraft: false, author: { login: 'sam' }, base: 'main', head: 'b', headOid: 'aaa',
  mergeable: 'MERGEABLE', mergeState: 'CLEAN', reviewDecision: null, checks: 'SUCCESS', updatedAt: '2026-12-25T00:00:00Z', additions: 1, deletions: 0, changedFiles: 1, usesMergeQueue: false, methods: ['merge'], defaultMethod: 'merge', ...p,
});
const saw = (account: Account, p: Partial<PullRequest> = {}, v: Partial<Sighting['view']> = {}): Sighting => ({ pr: pull(p), view: { account, canMerge: true, requested: false, ...v } });

describe('remote addresses', () => {
  it('reads the usual forms', () => {
    for (const u of ['https://github.com/ana/blog.git', 'https://ana@github.com/ana/blog', 'git@github.com:ana/blog.git', 'ssh://git@github.com:22/ana/blog.git']) expect(parseRemote(u)?.repo).toEqual({ host: 'github.com', owner: 'ana', name: 'blog' });
  });
  it('refuses paths, options and other shapes', () => {
    for (const u of ['/srv/git/blog.git', 'C:\\work\\blog', 'git@-oProxyCommand=x:ana/blog', 'https://github.com/ana', 'https://github.com/ana/../blog', '']) expect(parseRemote(u)).toBeUndefined();
  });
  it('follows an ssh alias to github.com and nowhere else', async () => {
    const hosts: Record<string, string> = { 'github-work': 'github.com', gl: 'gitlab.com' };
    const look = async (h: string) => hosts[h];
    expect(await hostedRepo('git@github-work:ana/blog.git', look)).toEqual({ host: 'github.com', owner: 'ana', name: 'blog' });
    expect(await hostedRepo('ssh://git@ssh.github.com:443/ana/blog.git', look)).toEqual({ host: 'github.com', owner: 'ana', name: 'blog' });
    expect(await hostedRepo('git@gl:ana/team/blog.git', look)).toEqual({ host: 'gitlab.com', owner: 'ana/team', name: 'blog' });
    expect(await hostedRepo('https://github.com/ana/team/blog', look)).toBeUndefined();
    expect(await hostedRepo('https://git.example.com/ana/blog', look)).toBeUndefined();
    learnServer('git.example.com', 'bitbucket-server', 'https://git.example.com/bitbucket');
    expect(await hostedRepo('https://git.example.com/bitbucket/scm/ANA/blog.git', look)).toEqual({ host: 'git.example.com', owner: 'ANA', name: 'blog' });
    for (const u of ['https://ana@dev.azure.com/ana/My%20Site/_git/blog', 'git@ssh.dev.azure.com:v3/ana/My%20Site/blog', 'https://ana.visualstudio.com/DefaultCollection/My%20Site/_git/blog']) expect(await hostedRepo(u, look)).toEqual({ host: 'dev.azure.com', owner: 'ana/My Site', name: 'blog' });
    expect(await hostedRepo('https://github-work/ana/blog', look)).toBeUndefined();
    expect(await hostedRepo('https://github.com.evil.example/ana/blog', look)).toBeUndefined();
  });
});

describe('queue', () => {
  it('shows a pull request once, though two accounts see it', () => {
    const q = buildQueue([saw(ana), saw(studio, {}, { requested: true })], () => undefined, own);
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ section: 'review', acting: { login: 'ana-studio' } });
  });
  it('acts as the linked account, unless the person picked another', () => {
    const s = [saw(ana), saw(studio)];
    expect(buildQueue(s, () => studio.id, own)[0].acting.login).toBe('ana-studio');
    expect(buildQueue(s, () => studio.id, own, new Map([['x', ana.id]]))[0].acting.login).toBe('ana');
  });
  it('sorts into the three groups', () => {
    const one = (p: Partial<PullRequest>, v = {}, linked: string | undefined = ana.id) => buildQueue([saw(ana, p, v)], () => linked, own)[0];
    expect(one({}).section).toBe('ready');
    expect(one({ reviewDecision: 'REVIEW_REQUIRED', mergeState: 'BLOCKED' }).section).toBe('review');
    expect(one({ reviewDecision: 'REVIEW_REQUIRED', mergeState: 'BLOCKED', author: { login: 'ana' } })).toMatchObject({ section: 'blocked', reason: 'waiting for a required review' });
    expect(one({ reviewDecision: 'APPROVED' }, { reviewedOid: 'old' })).toMatchObject({ section: 'review', reason: 'changed since your review' });
    expect(one({ reviewDecision: 'APPROVED' }, { reviewedOid: 'aaa' }).section).toBe('ready');
    expect(one({ isDraft: true }, { requested: true }).section).toBe('blocked');
    expect(one({}, { canMerge: false }).section).toBe('blocked');
  });
  it('never treats a blocked pull request as mergeable, even for an admin', () => {
    const v = saw(ana).view;
    for (const p of [{ mergeState: 'BLOCKED' }, { mergeState: 'BEHIND' }, { mergeState: 'DIRTY' }, { mergeState: 'UNKNOWN' }, { mergeState: 'SOMETHING_NEW' }, { reviewDecision: 'REVIEW_REQUIRED' as const }, { reviewDecision: 'CHANGES_REQUESTED' as const }, { usesMergeQueue: true }]) expect(mergeBlocker(pull(p), v)).toBeTruthy();
    expect(mergeBlocker(pull({ mergeState: 'UNSTABLE' }), v)).toBeUndefined();
  });
  it('blocks approving anything one of your own accounts wrote', () => {
    expect(approveBlocker(pull({ author: { login: 'Ana' } }), studio, own)).toMatch(/also one of your accounts/);
    expect(approveBlocker(pull({ author: { login: 'ana' } }), ana, own)).toMatch(/You wrote/);
    expect(approveBlocker(pull(), ana, own)).toBeUndefined();
  });
});

describe('suggestions and links', () => {
  it('suggests an account that can push, then the owner', () => {
    const repo = { host: 'github.com', owner: 'ana-studio', name: 'shop' };
    expect(suggestAccount(repo, [{ account: studio, canPush: false }, { account: ana, canPush: true }])?.login).toBe('ana');
    expect(suggestAccount(repo, [{ account: ana, canPush: true }, { account: studio, canPush: true }])?.login).toBe('ana-studio');
  });
  it('writes a title from one commit or from the branch', () => {
    expect(suggestText('x', [{ subject: 'Fix it', body: 'Because.\n\nCo-authored-by: A <a@b.c>' }])).toEqual({ title: 'Fix it', body: 'Because.' });
    expect(suggestText('feat/new-cart', [{ subject: 'A', body: '' }, { subject: 'B', body: '' }])).toEqual({ title: 'New cart', body: '- A\n- B' });
  });
  it('replaces its own list and leaves the rest alone', () => {
    const o = (n: number, isPrivate = false) => ({ repo: 'a/b', url: `https://github.com/a/b/pull/${n}`, isPrivate });
    const once = withRelated('Hello', [o(2)]);
    expect(withRelated(once, [o(3)])).toBe(withRelated('Hello', [o(3)]));
    expect(withRelated(once, [])).toBe('Hello');
    expect(relatedTo(o(1), [o(1), o(2), o(3, true)])).toEqual({ shown: [o(2)], hidden: 1 });
    expect(relatedTo(o(3, true), [o(1), o(3, true)]).shown).toHaveLength(1);
  });
});

describe('errors from GitHub', () => {
  it('names the company that must approve the sign-in', () => {
    expect(explain(403, 'Although you appear to have the correct authorization credentials, the `acme` organization has enabled OAuth App access restrictions', new Headers())).toContain('company acme must approve');
  });
  it('never puts the token in an error or the log', async () => {
    const log: string[] = [];
    const gh = new GitHubClient('secret-token', 'ana', { log: (l) => log.push(l), fetch: async () => new Response('{"message":"Bad credentials"}', { status: 401 }) });
    const e = await gh.rest('GET', '/user?x=1').catch((x) => x) as Error;
    expect(e.message).toMatch(/Sign in to the account again/);
    expect(JSON.stringify([log, e, gh, String(e.stack)])).not.toContain('secret-token');
  });
});

describe('the log', () => {
  it('leaves out email addresses, and keeps the rest', () => {
    expect(withoutEmails('contoso/ana.b@example.com on Azure DevOps GET /Site/_apis/git 200')).toBe('contoso/(email) on Azure DevOps GET /Site/_apis/git 200');
    expect(withoutEmails('ana on GitLab GET /projects/a%2Fb 200')).toBe('ana on GitLab GET /projects/a%2Fb 200');
  });
});

describe('what is remembered', () => {
  it('survives late news from the editor that brings back an older state', async () => {
    let all: Record<string, unknown> = {};
    const state = { keys: () => Object.keys(all), get: (k: string, d?: unknown) => all[k] ?? d, update: async (k: string, v: unknown) => { all = { ...all, [k]: v }; } };
    const memory = new Memory(state as never), repo = { host: 'github.com', owner: 'ana', name: 'blog' };
    await memory.setSeen(pull({ id: 'a' }), 'one');
    const old = all;
    await memory.setSeen(pull({ id: 'b' }), 'two');
    await memory.setLink(repo, { id: 'github.com:1', login: 'ana' });
    all = old;
    expect([memory.seen(pull({ id: 'a' })), memory.seen(pull({ id: 'b' })), memory.link('ana/blog')?.login]).toEqual(['one', 'two', 'ana']);
    await memory.setLastBase(repo, 'main');
    // What another window would now read from the editor.
    const other = new Memory(state as never);
    expect([other.seen(pull({ id: 'b' })), other.link('ana/blog')?.login, other.lastBase(repo)]).toEqual(['two', 'ana', 'main']);
    await memory.setLink(repo, undefined);
    expect(memory.link('ana/blog')).toBeUndefined();
  });
});
