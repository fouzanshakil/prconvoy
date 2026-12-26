import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findRepoRoots, readRepo } from '../src/core/git';
import type { Account, MergeMethod } from '../src/core/types';
import { findPullRequests, readPullRequest } from '../src/github/api';
import { GitHubClient } from '../src/github/client';
import { mergeInOrder } from '../src/services/merger';
import { linkAll, openAll, type OpenedPull, readyBranches } from '../src/services/opener';
import { type FakeGitHub, startFakeGitHub, TOKENS } from './fake-github.cjs';
import { git, makeRepo } from './repos.cjs';

const ana: Account = { id: 'github.com:101', host: 'github.com', login: 'ana', source: 'token' };
const studio: Account = { id: 'github.com:102', host: 'github.com', login: 'ana-studio', source: 'token' };
let gh: FakeGitHub;
let dir: string;
const clientFor = async (a: Account) => new GitHubClient(TOKENS[a.login], a.login, { baseUrl: gh.url });

beforeEach(async () => { gh = await startFakeGitHub(); dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'prconvoy-'))); });
afterEach(() => gh.close());

async function twoRepos() {
  makeRepo(path.join(dir, 'blog'), 'https://github.com/ana/blog.git', [{ name: 'feat/search', commits: ['Add search'] }]);
  makeRepo(path.join(dir, 'work', 'shop'), 'git@github.com:ana-studio/shop.git', [{ name: 'feat/search', commits: ['Search API', 'Search tests'] }, { name: 'not-pushed', commits: ['Later'], pushed: false }]);
  gh.repos['ana/blog'].branches.push('feat/search');
  gh.repos['ana-studio/shop'].branches.push('feat/search');
  const { roots } = await findRepoRoots([dir], 3);
  const [blog, shop] = await Promise.all(roots.map((r) => readRepo(r)));
  return { blog: blog!, shop: shop! };
}

describe('opening together', () => {
  it('opens each under its own account, links them, and keeps private names out of public ones', async () => {
    const { blog, shop } = await twoRepos();
    const ready = [...await readyBranches(await clientFor(ana), blog, ana, undefined), ...await readyBranches(await clientFor(studio), shop, studio, undefined)];
    expect(ready.map((r) => [r.branch, r.account.login, r.base, r.title])).toEqual([['feat/search', 'ana', 'main', 'Add search'], ['feat/search', 'ana-studio', 'main', 'Search']]);
    const out = await openAll(ready.map((r) => ({ ready: r, base: r.base, title: r.title, body: r.body, draft: false })), clientFor);
    expect(out.every((o) => o.ok)).toBe(true);
    const notes = await linkAll(out.flatMap((o) => (o.ok ? o.opened : [])), clientFor);
    const [a, b] = ['ana/blog', 'ana-studio/shop'].map((r) => gh.pulls.find((p) => p.repo === r)!);
    expect([a.author, b.author]).toEqual(['ana', 'ana-studio']);
    expect(b.body).toContain('https://github.com/ana/blog/pull/1');
    expect(a.body).not.toContain('shop');
    expect(notes).toEqual(['ana/blog#1 is public, so it doesn\'t mention the private one.']);
    expect(await readyBranches(await clientFor(ana), blog, ana, undefined)).toEqual([]);
  });

  it('keeps the ones that worked when one fails', async () => {
    const { blog, shop } = await twoRepos();
    const ready = [...await readyBranches(await clientFor(ana), blog, ana, undefined), ...await readyBranches(await clientFor(studio), shop, studio, undefined)];
    const wrong = { ...ready[1], account: ana };
    const out = await openAll([ready[0], wrong].map((r) => ({ ready: r, base: 'main', title: 'T', body: '', draft: true })), clientFor);
    expect(out.map((o) => o.ok)).toEqual([true, false]);
    expect((out[1] as { error: string }).error).toMatch(/can't see/);
    expect(gh.pulls).toHaveLength(1);
    expect(gh.pulls[0].draft).toBe(true);
  });

  it('offers the branch of an open pull request as a base, and skips branches that were merged', async () => {
    const root = path.join(dir, 'blog');
    makeRepo(root, 'https://github.com/ana/blog.git', [{ name: 'one', commits: ['One'] }, { name: 'two', from: 'one', commits: ['Two'] }, { name: 'old', commits: ['Old'] }]);
    gh.repos['ana/blog'].branches.push('one', 'two', 'old');
    gh.addPull({ repo: 'ana/blog', head: 'one', author: 'ana' });
    gh.addPull({ repo: 'ana/blog', head: 'old', author: 'ana', state: 'MERGED', oid: git(root, 'rev-parse', 'old') });
    const ready = await readyBranches(await clientFor(ana), (await readRepo(root))!, ana, 'one');
    expect(ready.map((r) => r.branch)).toEqual(['two']);
    expect(ready[0].bases.slice(0, 2)).toEqual([{ name: 'main', note: 'default' }, { name: 'one', note: 'open pull request #1' }]);
    expect(ready[0]).toMatchObject({ base: 'one', title: 'Two' });
  });

  it('sends pull requests to upstream when origin is a fork', async () => {
    const root = path.join(dir, 'fork');
    makeRepo(root, 'https://github.com/ana/blog.git', []);
    git(root, 'remote', 'add', 'upstream', 'https://github.com/sam/blog.git');
    expect(await readRepo(root)).toMatchObject({ head: { owner: 'ana' }, base: { owner: 'sam' }, baseRemote: 'upstream' });
  });
});

describe('merging in order', () => {
  async function steps() {
    gh.addPull({ repo: 'ana/blog' });
    gh.addPull({ repo: 'ana-studio/shop' });
    return Promise.all(([[ana, 'ana/blog'], [studio, 'ana-studio/shop']] as const).map(async ([account, repo]) => {
      const { pr } = await readPullRequest(await clientFor(account), account, repo, 1);
      return { pr, account, oid: pr.headOid, method: 'squash' as MergeMethod };
    }));
  }
  const run = async (s: Awaited<ReturnType<typeof steps>>) => (await mergeInOrder(s, clientFor, () => {}, 1)).map((o) => o.state);
  const merges = () => gh.calls.filter((c) => c.method === 'PUT').map((c) => `${c.login} ${c.path}`);

  it('merges each from its own account, in the order given', async () => {
    const s = await steps();
    expect(await run([s[1], s[0]])).toEqual(['merged', 'merged']);
    expect(merges()).toEqual(['ana-studio /repos/ana-studio/shop/pulls/1/merge', 'ana /repos/ana/blog/pulls/1/merge']);
  });
  it('stops at a late push, and leaves the rest alone', async () => {
    const s = await steps();
    gh.pulls[0].oid = 'f'.repeat(40);
    expect(await run(s)).toEqual(['failed', 'skipped']);
    expect(merges()).toEqual([]);
  });
  it('stops when the first merge moves the second one', async () => {
    const s = await steps();
    gh.onMerge = () => { gh.pulls[1].oid = 'f'.repeat(40); };
    expect(await run(s)).toEqual(['merged', 'failed']);
  });
  it('stops when the base branch changed after the confirmation, or a rule now blocks it', async () => {
    const s = await steps();
    gh.pulls[0].base = 'release';
    expect(await run([s[0]])).toEqual(['failed']);
    gh.pulls[1].mergeState = 'BLOCKED';
    expect(await run([s[1]])).toEqual(['failed']);
    expect(merges()).toEqual([]);
  });
});

describe('reading the queue', () => {
  it('asks for less when GitHub says it is too much, and still gets every pull request once', async () => {
    gh.maxNodes = 3;
    for (let i = 0; i < 12; i++) gh.addPull({ repo: 'ana/blog', requested: i < 2 ? ['ana'] : [] });
    const { sightings } = await findPullRequests(await clientFor(ana), ana, ['ana/blog']);
    expect(sightings).toHaveLength(12);
    expect(sightings.filter((s) => s.view.requested).map((s) => s.pr.number).sort()).toEqual([1, 2]);
  });
});

describe('finding repos', () => {
  const repoAt = (...p: string[]) => { const d = path.join(dir, ...p); mkdirSync(path.join(d, '.git'), { recursive: true }); return d; };
  const folder = (...p: string[]) => { const d = path.join(dir, ...p); mkdirSync(d, { recursive: true }); return d; };

  it('goes 8 levels deep, into dot-folders, and not into downloaded code', async () => {
    const top = repoAt('win'), ai = repoAt('win', 'app', '.ai'), deep = repoAt('win', '1', '2', '3', '4', '5', '6', '7', '8');
    repoAt('win', '1', '2', '3', '4', '5', '6', '7', '8', '9');
    repoAt('win', 'app', 'node_modules', 'dep');
    repoAt('win', '.cache', 'dep');
    expect((await findRepoRoots([top], 8)).roots.sort()).toEqual([top, ai, deep].sort());
  });
  it('follows links to repos outside the window, and to a folder inside such a repo', async () => {
    const win = folder('win', 'app'), shared = repoAt('shared'), other = repoAt('other');
    folder('other', 'rules');
    symlinkSync(shared, path.join(win, '.ai'));
    symlinkSync(path.join(other, 'rules'), path.join(win, '.rules'));
    expect((await findRepoRoots([path.join(dir, 'win')], 8)).roots.sort()).toEqual([other, shared].sort());
  });
  it('lists a repo once however it is reached, and survives loops and broken links', async () => {
    const win = folder('win'), ai = repoAt('win', 'x', '.ai');
    symlinkSync(ai, path.join(win, 'ai-link'));
    symlinkSync(win, path.join(win, 'x', 'loop'));
    symlinkSync(dir, path.join(win, 'up'));
    symlinkSync(path.join(dir, 'gone'), path.join(win, 'broken'));
    repoAt('neighbour');
    expect(await findRepoRoots([win, win], 8)).toEqual({ roots: [ai], truncated: false });
  });
  it('stops when there are too many folders', async () => {
    for (let i = 0; i < 40; i++) folder('win', `f${i}`);
    expect((await findRepoRoots([path.join(dir, 'win')], 8, { folders: 20 })).truncated).toBe(true);
  });
});
