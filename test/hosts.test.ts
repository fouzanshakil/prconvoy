import { describe, expect, it } from 'vitest';
import { mergeBlocker } from '../src/core/queue';
import type { Account } from '../src/core/types';
import { GitHubClient } from '../src/github/client';
import { type Client, createPull, findPullRequests, merge, readCommit, readDetails, readPullRequest, readRemoteState, submitReview } from '../src/hosts';
import { azureClient, whoami as azureUser } from '../src/hosts/azure';
import { bitbucketClient, whoami as bitbucketUser } from '../src/hosts/bitbucket';
import { bitbucketServerClient, whoami as serverUser } from '../src/hosts/bitbucketServer';
import { giteaClient, whoami as giteaUser } from '../src/hosts/gitea';
import { gitlabClient, whoami as gitlabUser } from '../src/hosts/gitlab';

// Each host is played by a list of answers, written from its public API description. This catches mistakes in how
// PRConvoy reads and sends things, but it is no replacement for trying a real account.
type Answer = unknown | ((body: any, url: URL) => unknown);
interface Call { method: string; path: string; body: any; auth: string }
function play(api: string, answers: Record<string, Answer>) {
  const calls: Call[] = [];
  const fetch = (async (input: string, init: RequestInit) => {
    expect(input.startsWith(api)).toBe(true);
    const url = new URL(input), at = decodeURIComponent(url.pathname.slice(new URL(api).pathname.replace(/\/$/, '').length));
    const body = init.body ? JSON.parse(String(init.body)) : undefined, method = init.method ?? 'GET';
    calls.push({ method, path: at + decodeURIComponent(url.search), body, auth: (init.headers as Record<string, string>).authorization });
    const a = answers[`${method} ${at}`];
    if (a === undefined) return new Response('{"message":"no such thing"}', { status: 404 });
    const v = typeof a === 'function' ? a(body, url) : a;
    return v instanceof Response ? v : new Response(typeof v === 'string' ? v : JSON.stringify(v));
  }) as typeof globalThis.fetch;
  return { calls, opts: { fetch }, sent: (method: string) => calls.filter((c) => c.method === method) };
}
const HEAD = 'a'.repeat(40), BASE = 'b'.repeat(40), DIFF = 'diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n';
const FILE = { path: 'x.ts', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-old\n+new\n+more' };

/** What must hold on every host: it is found, can be read and merged, and only at the commit that was looked at. */
async function tour(c: Client, account: Account, repo: string, number: number) {
  const { sightings } = await findPullRequests(c, account, [repo]);
  expect(sightings.map((s) => [s.pr.repo, s.pr.number, s.pr.headOid, mergeBlocker(s.pr, s.view)])).toEqual([[repo, number, HEAD, undefined]]);
  const now = await readPullRequest(c, account, repo, number);
  expect([now.state, now.pr.title, now.pr.base, now.pr.head, now.view.canMerge]).toEqual(['OPEN', 'Add search', 'main', 'feat/search', true]);
  const d = await readDetails(c, now.pr);
  expect(d.files).toMatchObject([FILE]);
  expect(d.commits.map((x) => [x.oid, x.subject])).toEqual([[HEAD, 'Add search']]);
  expect(d.mergeBase).toBe(BASE);
  return { pr: now.pr, details: d };
}
const name = (host: string, owner: string, n = 'blog') => ({ host, owner, name: n });

describe('GitHub Enterprise', () => {
  it('talks to the right address on a server and on ghe.com', async () => {
    const a = play('https://git.example.com/api/v3', { 'GET /user': { id: 1 } }), b = play('https://api.corp.ghe.com', { 'GET /user': { id: 1 }, 'POST /graphql': { data: 1 } });
    await new GitHubClient('t', 'ana', a.opts, 'https://git.example.com').rest('GET', '/user');
    const c = new GitHubClient('t', 'ana', b.opts, 'https://corp.ghe.com');
    await c.rest('GET', '/user'); await c.graphql('q', {});
    expect(Object.values(c.gitEnv())).toContain('http.https://corp.ghe.com/.extraHeader');
  });
});

describe('GitLab', () => {
  const at = '/projects/team/web/blog/merge_requests/4', account: Account = { id: 'gitlab.com:7', host: 'gitlab.com', login: 'ana', source: 'token' };
  const mr = { id: 40, iid: 4, title: 'Add search', state: 'opened', draft: false, sha: HEAD, source_branch: 'feat/search', target_branch: 'main', web_url: 'https://gitlab.com/team/web/blog/-/merge_requests/4', author: { id: 9, username: 'ben' }, references: { full: 'team/web/blog!4' }, detailed_merge_status: 'mergeable', updated_at: '2026-12-25T10:00:00Z', created_at: '2026-12-25T10:00:00Z', user: { can_merge: true }, diff_refs: { base_sha: BASE, head_sha: HEAD }, changes_count: '1', source_project_id: 1 };
  const all = {
    'GET /user': { id: 7, username: 'ana' }, 'GET /merge_requests': [mr], 'GET /projects/team/web/blog/merge_requests': [mr], [`GET ${at}`]: mr, [`GET ${at}/approvals`]: { approvals_left: 0, approved_by: [] }, [`GET ${at}/reviewers`]: [{ user: { id: 7 }, state: 'unreviewed' }],
    'GET /projects/team/web/blog': { id: 1, path_with_namespace: 'team/web/blog', merge_method: 'merge', squash_option: 'default_off', default_branch: 'main', visibility: 'private' },
    [`GET ${at}/diffs`]: [{ old_path: 'x.ts', new_path: 'x.ts', diff: `${FILE.patch}\n` }], [`GET ${at}/commits`]: [{ id: HEAD, title: 'Add search', message: 'Add search', author_name: 'Ben', committed_date: '2026-12-25T10:00:00Z' }],
    [`GET ${at}/discussions`]: [{ notes: [{ id: 1, body: 'Nice', author: { username: 'ana' }, created_at: '2026-12-25T11:00:00Z', position: { new_path: 'x.ts', new_line: 2, head_sha: HEAD } }] }],
    [`POST ${at}/approve`]: {}, [`PUT ${at}/merge`]: { state: 'merged' }, 'GET /projects/1/repository/branches/feat/search': {}, 'POST /projects/team/web/blog/merge_requests': mr,
  };
  it('reads, approves and merges at the commit that was looked at', async () => {
    const p = play('https://gitlab.com/api/v4', all), c = gitlabClient('t', 'https://gitlab.com', 'ana', p.opts);
    expect(await gitlabUser('t', 'https://gitlab.com', p.opts)).toEqual({ id: '7', login: 'ana' });
    const { pr, details } = await tour(c, account, 'team/web/blog', 4);
    expect(details.threads).toMatchObject([{ path: 'x.ts', line: 2, side: 'RIGHT', outdated: false }]);
    await submitReview(c, pr, HEAD, 'APPROVE', ''); await merge(c, pr, HEAD, 'squash');
    expect(p.calls.slice(-2).map((x) => x.body)).toEqual([{ sha: HEAD }, { sha: HEAD, squash: true }]);
    const repo = name('gitlab.com', 'team/web'), s = await readRemoteState(c, repo, repo, ['feat/search', 'nope']);
    expect([[...s.pushed], s.isPrivate, s.pulls[0].headOwner]).toEqual([['feat/search'], true, 'team/web']);
    expect(await createPull(c, { base: repo, head: repo, branch: 'feat/search', into: 'main', title: 'Add search', body: '', draft: true })).toMatchObject({ number: 4 });
    expect(p.calls.at(-1)!.body.title).toBe('Draft: Add search');
  });
  it('does not claim a merge that GitLab has not finished', async () => {
    const p = play('https://gitlab.com/api/v4', { ...all, [`PUT ${at}/merge`]: { state: 'opened' } }), c = gitlabClient('t', 'https://gitlab.com', 'ana', p.opts);
    const { pr } = await readPullRequest(c, account, 'team/web/blog', 4);
    await expect(merge(c, pr, HEAD, 'merge')).rejects.toThrow(/not finished/);
  });
});

describe('Bitbucket Cloud', () => {
  const at = '/repositories/ana/blog/pullrequests/4', account: Account = { id: 'bitbucket.org:{u}', host: 'bitbucket.org', login: 'ana', source: 'token' };
  const pr = { id: 4, title: 'Add search', state: 'OPEN', draft: false, updated_on: '2026-12-25T10:00:00Z', created_on: '2026-12-25T10:00:00Z', author: { uuid: '{b}', nickname: 'ben' }, links: { html: { href: 'https://bitbucket.org/ana/blog/pull-requests/4' } }, participants: [],
    source: { branch: { name: 'feat/search' }, commit: { hash: HEAD.slice(0, 40) }, repository: { full_name: 'ana/blog' } }, destination: { branch: { name: 'main', merge_strategies: ['merge_commit', 'squash'] }, commit: { hash: BASE }, repository: { full_name: 'ana/blog', uuid: '{r}' } } };
  const checks = [{ type: 'git_mergeability_check', status: 'PASSED', blocking: false, required: true }, { type: 'current_user_permission_check', status: 'PASSED', blocking: false, required: true }];
  const all = {
    'GET /user': { uuid: '{u}', username: 'ana' }, 'GET /user/workspaces': { values: [{ workspace: { slug: 'ana' } }] }, 'GET /workspaces/ana/pullrequests/{u}': { values: [pr] }, 'GET /repositories/ana/blog/pullrequests': { values: [pr] }, [`GET ${at}`]: pr,
    [`GET ${at}/mergeability/checks`]: { values: checks }, [`GET ${at}/statuses`]: { values: [] }, [`GET ${at}/diffstat`]: { values: [{ status: 'modified', lines_added: 2, lines_removed: 1, old: { path: 'x.ts' }, new: { path: 'x.ts' } }] }, [`GET ${at}/diff`]: DIFF,
    [`GET ${at}/commits`]: { values: [{ hash: HEAD, message: 'Add search\n', date: '2026-12-25T10:00:00Z', links: { html: { href: 'https://bitbucket.org/c' } } }] }, [`GET ${at}/comments`]: { values: [] }, [`GET /repositories/ana/blog/merge-base/${HEAD}..${BASE}`]: { hash: BASE },
    [`POST ${at}/merge`]: {}, [`POST ${at}/approve`]: {},
  };
  it('reads and merges, and stops when someone pushed', async () => {
    const p = play('https://api.bitbucket.org/2.0', all), c = bitbucketClient('ana@example.com', 't', 'ana', p.opts);
    expect(await bitbucketUser('ana@example.com', 't', p.opts)).toEqual({ id: '{u}', login: 'ana' });
    const { pr: mine } = await tour(c, account, 'ana/blog', 4);
    await expect(merge(c, mine, BASE, 'squash')).rejects.toMatchObject({ status: 409 });
    expect(p.sent('POST')).toEqual([]);
    await merge(c, mine, HEAD, 'squash');
    expect(p.sent('POST')[0].body.merge_strategy).toBe('squash');
  });
  it('stays blocked when Bitbucket can\'t say whether it may be merged', async () => {
    const p = play('https://api.bitbucket.org/2.0', { ...all, [`GET ${at}/mergeability/checks`]: undefined }), c = bitbucketClient('ana@example.com', 't', 'ana', p.opts);
    const s = await readPullRequest(c, account, 'ana/blog', 4);
    expect(mergeBlocker(s.pr, s.view)).toContain('could not say');
  });
});

describe('Bitbucket Data Center', () => {
  const web = 'https://git.example.com/bitbucket', at = '/api/latest/projects/WEB/repos/blog', account: Account = { id: 'git.example.com:7', host: 'git.example.com', login: 'ana', source: 'token' };
  const repo = { id: 1, slug: 'blog', project: { key: 'WEB' } }, side = (b: string, c: string) => ({ id: `refs/heads/${b}`, displayId: b, latestCommit: c, repository: repo }), list = (...values: unknown[]) => ({ values, isLastPage: true });
  const pr = { id: 4, version: 3, title: 'Add search', state: 'OPEN', open: true, createdDate: 1, updatedDate: 2, author: { user: { id: 9, name: 'ben', slug: 'ben' } }, reviewers: [], participants: [], fromRef: side('feat/search', HEAD), toRef: side('main', BASE), links: { self: [{ href: `${web}/projects/WEB/repos/blog/pull-requests/4` }] } };
  const all = {
    'GET /api/latest/application-properties': () => new Response('{"version":"9.4.0"}', { headers: { 'x-ausername': 'ana' } }), 'GET /api/latest/users': list({ id: 7, name: 'ana', slug: 'ana' }), 'GET /api/latest/dashboard/pull-requests': list(pr), 'GET /api/latest/repos': list(repo),
    [`GET ${at}`]: repo, [`GET ${at}/default-branch`]: { displayId: 'main' }, [`GET ${at}/settings/pull-requests`]: { mergeConfig: { defaultStrategy: { id: 'no-ff' }, strategies: [{ id: 'no-ff', enabled: true }, { id: 'squash', enabled: true }, { id: 'ff-only', enabled: false }] } },
    [`GET ${at}/pull-requests`]: list(pr), [`GET ${at}/pull-requests/4`]: pr, [`GET ${at}/pull-requests/4/merge`]: { canMerge: true, conflicted: false, outcome: 'CLEAN', vetoes: [] }, [`GET /build-status/latest/commits/stats/${HEAD}`]: { successful: 1, failed: 0, inProgress: 0 },
    [`GET ${at}/pull-requests/4/changes`]: list({ path: { toString: 'x.ts' }, type: 'MODIFY', nodeType: 'FILE', contentId: 'c' }), [`GET ${at}/pull-requests/4.diff`]: DIFF.replace('--- a/x.ts\n+++ b/x.ts', '--- src://x.ts\n+++ dst://x.ts').replace('a/x.ts b/x.ts', 'src://x.ts dst://x.ts'),
    [`GET ${at}/pull-requests/4/commits`]: list({ id: HEAD, message: 'Add search', author: { name: 'ben' }, authorTimestamp: 1 }), [`GET ${at}/pull-requests/4/merge-base`]: { id: BASE },
    [`GET ${at}/pull-requests/4/activities`]: list({ action: 'COMMENTED', commentAction: 'ADDED', user: { slug: 'ana' }, createdDate: 5, comment: { id: 1, text: 'Nice', author: { slug: 'ana' }, createdDate: 5, comments: [] }, commentAnchor: { path: 'x.ts', line: 2, fileType: 'TO', orphaned: false } }),
    [`PUT ${at}/pull-requests/4/participants/ana`]: {}, [`POST ${at}/pull-requests/4/merge`]: { state: 'MERGED' }, [`GET ${at}/branches`]: list({ displayId: 'feat/search' }, { displayId: 'feat/search-2' }), [`POST ${at}/pull-requests`]: pr,
  };
  it('reads, approves and merges the version it read', async () => {
    const p = play(`${web}/rest`, all), c = bitbucketServerClient('t', web, 'ana', p.opts);
    expect(await serverUser('t', web, p.opts)).toEqual({ id: '7', login: 'ana' });
    const { pr: mine, details } = await tour(c, account, 'WEB/blog', 4);
    expect(mine.methods).toEqual(['merge', 'squash']);
    expect(details.threads).toMatchObject([{ path: 'x.ts', line: 2, side: 'RIGHT' }]);
    await submitReview(c, mine, HEAD, 'APPROVE', '');
    expect(p.sent('PUT')[0].body).toEqual({ status: 'APPROVED', lastReviewedCommit: HEAD });
    await expect(merge(c, mine, BASE, 'merge')).rejects.toMatchObject({ status: 409 });
    await merge(c, mine, HEAD, 'squash');
    expect(p.sent('POST')).toMatchObject([{ path: `${at}/pull-requests/4/merge?version=3`, body: { strategyId: 'squash' } }]);
    const r = name('git.example.com', 'WEB');
    expect([...(await readRemoteState(c, r, r, ['feat/search', 'feat'])).pushed]).toEqual(['feat/search']);
    expect(await createPull(c, { base: r, head: r, branch: 'feat/search', into: 'main', title: 'Add search', body: '', draft: false })).toMatchObject({ number: 4 });
  });
  it('is blocked by a merge check, with the reason', async () => {
    const p = play(`${web}/rest`, { ...all, [`GET ${at}/pull-requests/4/merge`]: { canMerge: false, conflicted: false, outcome: 'CLEAN', vetoes: [{ summaryMessage: 'Not all tasks are done.' }] } });
    const s = await readPullRequest(bitbucketServerClient('t', web, 'ana', p.opts), account, 'WEB/blog', 4);
    expect(mergeBlocker(s.pr, s.view)).toBe('not met: Not all tasks are done');
  });
});

describe('Gitea and Forgejo', () => {
  const at = '/repos/ana/blog', web = 'https://codeberg.org', account: Account = { id: 'codeberg.org:7', host: 'codeberg.org', login: 'ana', source: 'token' };
  const pr = { id: 40, number: 4, title: 'Add search', state: 'open', draft: false, mergeable: true, merged: false, html_url: `${web}/ana/blog/pulls/4`, user: { id: 9, login: 'ben' }, base: { ref: 'main', sha: BASE, repo: { full_name: 'ana/blog' } }, head: { ref: 'feat/search', label: 'feat/search', sha: HEAD, repo_id: 1, repo: { owner: { login: 'ana' } } }, merge_base: BASE, updated_at: '2026-12-25T10:00:00Z', created_at: '2026-12-25T10:00:00Z' };
  const all = {
    'GET /user': { id: 7, login: 'ana' }, 'GET /repos/issues/search': [{ number: 4, repository: { full_name: 'ana/blog' } }], [`GET ${at}`]: { id: 1, full_name: 'ana/blog', private: true, default_branch: 'main', allow_merge_commits: true, allow_squash_merge: true, default_merge_style: 'squash', permissions: { push: true } },
    [`GET ${at}/pulls`]: [pr], [`GET ${at}/pulls/4`]: pr, [`GET ${at}/pulls/4/reviews`]: [], [`GET ${at}/branches/main`]: { user_can_merge: true, required_approvals: 0 }, [`GET ${at}/branches/feat/search`]: {}, [`GET ${at}/commits/${HEAD}/status`]: { state: 'success', total_count: 1, statuses: [{ context: 'ci / test', status: 'success' }] },
    [`GET ${at}/pulls/4/files`]: [{ filename: 'x.ts', status: 'changed', additions: 2, deletions: 1 }], [`GET ${at}/pulls/4.diff`]: DIFF, [`GET ${at}/pulls/4/commits`]: [{ sha: HEAD, commit: { message: 'Add search', author: { name: 'ben', date: '2026-12-25T10:00:00Z' } } }], [`GET ${at}/issues/4/comments`]: [],
    [`POST ${at}/pulls/4/reviews`]: {}, [`POST ${at}/pulls`]: pr,
  };
  const c = (p: ReturnType<typeof play>) => giteaClient('t', web, 'ana', p.opts);
  it('reads, approves and merges at the commit that was looked at, in both spellings', async () => {
    for (const spelling of ['Do', 'do']) {
      let merged = false;
      const p = play(`${web}/api/v1`, { ...all, [`GET ${at}/pulls/4`]: () => ({ ...pr, merged }), [`POST ${at}/pulls/4/merge`]: (b: any) => { if (!b[spelling]) return new Response('{"message":"[Do]: Required"}', { status: 422 }); merged = true; return ''; } });
      expect(await giteaUser('t', web, p.opts)).toEqual({ id: '7', login: 'ana' });
      const { pr: mine } = await tour(c(p), account, 'ana/blog', 4);
      expect(mine.defaultMethod).toBe('squash');
      await submitReview(c(p), mine, HEAD, 'APPROVE', '');
      expect(p.sent('POST')[0].body).toEqual({ event: 'APPROVED', body: '', commit_id: HEAD });
      await merge(c(p), mine, HEAD, 'squash');
      expect(p.sent('POST').at(-1)!.body).toEqual({ [spelling]: 'squash', head_commit_id: HEAD, force_merge: false });
    }
  });
  it('waits for required checks and approvals', async () => {
    const s = async (branch: object) => { const x = await readPullRequest(c(play(`${web}/api/v1`, { ...all, [`GET ${at}/branches/main`]: { user_can_merge: true, ...branch } })), account, 'ana/blog', 4); return mergeBlocker(x.pr, x.view); };
    expect(await s({ enable_status_check: true, status_check_contexts: ['ci / *'] })).toBeUndefined();
    expect(await s({ enable_status_check: true, status_check_contexts: ['deploy'] })).toBe('a required check has not run');
    expect(await s({ required_approvals: 1 })).toBe('waiting for a required review');
  });
});

describe('Azure DevOps', () => {
  const api = 'https://dev.azure.com/contoso', at = '/Site/_apis/git/repositories/blog', account: Account = { id: 'dev.azure.com:contoso:me', host: 'dev.azure.com', login: 'contoso/ana@example.com', source: 'token' };
  const pr = { pullRequestId: 4, title: 'Add search', status: 'active', isDraft: false, creationDate: '2026-12-25T10:00:00Z', mergeStatus: 'succeeded', sourceRefName: 'refs/heads/feat/search', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: HEAD }, createdBy: { id: 'ben', displayName: 'Ben' }, reviewers: [{ id: 'me', vote: 0 }], repository: { id: 'r', name: 'blog', project: { id: 'p', name: 'Site' } } };
  const rule = (status: string, displayName = 'Build', id = 'x', settings: object = {}) => ({ status, configuration: { isBlocking: true, isEnabled: true, type: { id, displayName }, settings } });
  const all = {
    'GET /_apis/connectionData': { authenticatedUser: { id: 'me', properties: { Account: { $value: 'ana@example.com' } } } }, 'GET /_apis/git/pullrequests': { value: [pr] }, [`GET ${at}/pullrequests`]: { value: [pr] }, [`GET ${at}/pullRequests/4`]: pr, 'GET /Site/_apis/policy/evaluations': { value: [rule('approved')] },
    'GET /_apis/security/permissions/2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87/4': { value: [true] }, [`GET ${at}/pullRequests/4/iterations`]: { value: [{ id: 1, commonRefCommit: { commitId: BASE } }] }, [`GET ${at}/pullRequests/4/threads`]: { value: [] },
    [`GET ${at}/pullRequests/4/iterations/1/changes`]: { changeEntries: [{ changeType: 'edit', item: { path: '/x.ts', objectId: '2', originalObjectId: '1' } }] }, [`GET ${at}/blobs/1`]: 'old\n', [`GET ${at}/blobs/2`]: 'new\nmore\n',
    [`GET ${at}/pullRequests/4/commits`]: { value: [{ commitId: HEAD, comment: 'Add search', author: { name: 'Ben', date: '2026-12-25T10:00:00Z' } }] }, [`PUT ${at}/pullRequests/4/reviewers/me`]: {}, [`PATCH ${at}/pullRequests/4`]: { ...pr, status: 'completed' },
    [`GET ${at}/commits/${HEAD}/changes`]: { changes: [{ changeType: 'add', item: { path: '/n.ts', objectId: '2' } }, { changeType: 'edit', item: { path: '/dir', isFolder: true } }] },
  };
  const c = (p: ReturnType<typeof play>) => azureClient('t', 'contoso', account.login, p.opts, 'me');
  it('reads, works out the changes, votes and completes at the commit that was looked at', async () => {
    const p = play(api, all);
    expect(await azureUser('t', 'contoso', p.opts)).toEqual({ id: 'contoso:me', login: account.login });
    FILE.patch = '@@ -1,1 +1,2 @@\n-old\n+new\n+more';
    const { pr: mine } = await tour(c(p), account, 'contoso/Site/blog', 4);
    expect(mine.url).toBe('https://dev.azure.com/contoso/Site/_git/blog/pullrequest/4');
    expect((await readCommit(c(p), mine, HEAD)).files).toMatchObject([{ path: 'n.ts', status: 'added', additions: 2 }]);
    await submitReview(c(p), mine, HEAD, 'REQUEST_CHANGES', '');
    expect(p.sent('PUT')[0].body.vote).toBe(-5);
    await merge(c(p), mine, HEAD, 'squash');
    expect(p.sent('PATCH')[0].body).toMatchObject({ status: 'completed', lastMergeSourceCommit: { commitId: HEAD }, completionOptions: { mergeStrategy: 'squash', bypassPolicy: false, deleteSourceBranch: false } });
  });
  it('follows the rules of the repo, and stays blocked when they can\'t be read', async () => {
    const s = async (rules: Answer) => { const x = await readPullRequest(c(play(api, { ...all, 'GET /Site/_apis/policy/evaluations': rules })), account, 'contoso/Site/blog', 4); return [mergeBlocker(x.pr, x.view), x.pr.methods]; };
    expect((await s({ value: [rule('running')] }))[0]).toBe('not met: Build');
    expect((await s(undefined))[0]).toContain('could not say');
    expect(await s({ value: [rule('queued', 'Require a merge strategy', 'fa4e907d-c16b-4a4c-9dfa-4916e5d171ab', { allowSquash: true })] })).toEqual([undefined, ['squash']]);
  });
  it('says so when a token is not accepted, which Azure DevOps answers with a web page', async () => {
    const p = play(api, { 'GET /_apis/connectionData': () => new Response('<html>', { status: 203 }) });
    await expect(azureUser('t', 'contoso', p.opts)).rejects.toThrow(/did not accept this token/);
  });
});
