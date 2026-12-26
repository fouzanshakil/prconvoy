import { BITBUCKET } from '../core/hosts';
import { changeId, splitDiff } from '../core/patches';
import type { Sighting } from '../core/queue';
import { type Account, fullName, type MergeMethod, type PullRequest, type RepoName } from '../core/types';
import { type ClientOptions, HostError, ifSeen, inTurns, RestClient } from './http';
import type { ChangedFile, Check, Details, LineThread, NewPull, OpenPull, Remark, RemoteState, RepoAccess, Verdict } from './types';

type BB = RestClient;
const enc = encodeURIComponent;
const repository = (repo: string) => `/repositories/${repo.split('/').map(enc).join('/')}`;
const pull = (pr: { repo: string; number: number }) => `${repository(pr.repo)}/pullrequests/${pr.number}`;
/** A value inside one of Bitbucket's filters. */
const quote = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`;
const nameOf = (u: any): string => u?.nickname ?? u?.display_name ?? 'unknown';

export function bitbucketClient(email: string, token: string, login: string, opts: ClientOptions): BB {
  return new RestClient({ kind: 'bitbucket', name: 'Bitbucket', web: `https://${BITBUCKET}`, api: 'https://api.bitbucket.org/2.0', authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`, gitUser: 'x-bitbucket-api-token-auth', token, explain }, login, opts);
}

function explain(status: number, _method: string, json: any): string {
  const text = [json?.error?.message, typeof json?.error?.detail === 'string' ? json.error.detail : ''].filter(Boolean).join(' ');
  if (/scope/i.test(text)) return 'This Bitbucket token is missing a permission. Create one with every permission PRConvoy lists, and add the account again.';
  if (status === 401) return 'Bitbucket did not accept this sign-in. Check the email address, and that the token was made with scopes and has not expired.';
  if (status === 404) return 'This account can\'t see that repo or pull request.';
  return text || `Bitbucket answered with error ${status}.`;
}

export async function whoami(email: string, token: string, opts: ClientOptions): Promise<{ id: string; login: string }> {
  const u = await bitbucketClient(email, token, 'sign-in', opts).get('/user');
  return { id: u.uuid, login: u.username ?? nameOf(u) };
}

async function pages(bb: BB, path: string, max: number): Promise<{ list: any[]; truncated: boolean }> {
  const list: any[] = [];
  let next: string | undefined = path;
  for (let i = 0; next && i < max; i++) { const r: any = await bb.get(next); list.push(...r.values ?? []); next = r.next; }
  return { list, truncated: Boolean(next) };
}

/** Bitbucket has a low hourly limit, so an answer is used again for a while where a little delay does no harm. */
async function keep<T>(bb: BB, key: string, minutes: number, read: () => Promise<T>, fresh = false): Promise<T> {
  const k = bb.kept.get(key);
  if (!fresh && k && k.until > Date.now()) return k.value as T;
  const value = await read();
  if (bb.kept.size > 500) bb.kept.clear();
  bb.kept.set(key, { until: Date.now() + minutes * 60_000, value });
  return value;
}

export async function repoAccess(bb: BB, repo: RepoName): Promise<RepoAccess | undefined> {
  const r = await ifSeen(bb.get(repository(fullName(repo))), undefined);
  if (!r) return undefined;
  const mine = await ifSeen(pages(bb, `/user/workspaces/${enc(repo.owner)}/permissions/repositories?pagelen=100&q=${enc(`repository.name=${quote(r.name)}`)}`, 2), { list: [], truncated: false });
  const permission = mine.list.find((p: any) => p.repository?.full_name?.toLowerCase() === fullName(repo).toLowerCase())?.permission;
  return { canPush: permission === 'write' || permission === 'admin', isPrivate: Boolean(r.is_private), defaultBranch: r.mainbranch?.name ?? 'main' };
}

const METHOD: Record<string, MergeMethod> = { merge_commit: 'merge', squash: 'squash', fast_forward: 'ff', squash_fast_forward: 'squash-ff', rebase_fast_forward: 'rebase', rebase_merge: 'rebase-merge' };
const STRATEGY = Object.fromEntries(Object.entries(METHOD).map(([k, v]) => [v, k]));
/** Fields that Bitbucket leaves out unless asked. */
const EXTRA = ['participants', 'reviewers', 'destination.branch.merge_strategies', 'destination.branch.default_merge_strategy'];
const extra = (inside = '') => `fields=${EXTRA.map((f) => enc(`+${inside}${f}`)).join(',')}`;

interface MergeCheck { type: string; status: string; blocking: boolean; required: boolean; reason?: string; check?: { kind?: string; name?: string } }
const checkName = (c: MergeCheck): string => c.check?.name ?? (c.check?.kind ?? c.type).replace(/_/g, ' ');

function toSighting(p: any, account: Account, merge: MergeCheck[] | undefined, builds: any[]): Sighting {
  const uuid = account.id.slice(account.host.length + 1);
  const people: any[] = p.participants ?? [];
  const me = people.find((x) => x.user?.uuid === uuid);
  const find = (type: string) => merge?.find((c) => c.type === type);
  const git = find('git_mergeability_check');
  const rules = (merge ?? []).filter((c) => /^(standard|custom)/.test(c.type));
  const blocking = rules.filter((c) => c.blocking);
  const build = builds.some((b) => b.state === 'FAILED' || b.state === 'STOPPED') ? 'FAILURE' : builds.some((b) => b.state === 'INPROGRESS') ? 'PENDING' : builds.length ? 'SUCCESS' : null;
  const conflict = git?.reason === 'conflicts';
  const unknown = git?.status === 'UNKNOWN' || git?.status === 'PENDING';
  const blocked = !merge || !git || p.queued || git.blocking || blocking.length > 0 || find('pullrequest_state_check')?.blocking;
  const reason = !merge ? 'Bitbucket could not say whether it can be merged' : p.queued ? 'already in the merge queue' : git?.reason === 'merge_impossible' ? 'Bitbucket can\'t merge these branches'
    : blocking.length ? `not met: ${blocking.map(checkName).join(', ')}` : undefined;
  const kinds = blocking.map((c) => c.check?.kind ?? '');
  const methods = ((p.destination.branch.merge_strategies ?? ['merge_commit', 'squash']) as string[]).flatMap((s) => METHOD[s] ?? []);
  const preferred = METHOD[p.destination.branch.default_merge_strategy];
  const repo: string = p.destination.repository.full_name, source: string | undefined = p.source.repository?.full_name;
  const pr: PullRequest = {
    id: `${account.host}:${p.destination.repository.uuid}:${p.id}`, host: account.host, repo, headRepo: source && source !== repo ? source : undefined, number: p.id, title: p.title, url: p.links.html.href, isDraft: Boolean(p.draft),
    author: { login: nameOf(p.author), id: p.author && `${account.host}:${p.author.uuid}` }, base: p.destination.branch.name, head: p.source.branch.name, headOid: p.source.commit?.hash ?? '',
    mergeable: conflict ? 'CONFLICTING' : unknown ? 'UNKNOWN' : 'MERGEABLE',
    mergeState: conflict ? 'DIRTY' : unknown ? 'UNKNOWN' : blocked ? 'BLOCKED' : rules.some((c) => c.status === 'FAILED') || (build && build !== 'SUCCESS') ? 'UNSTABLE' : 'CLEAN',
    blockedReason: reason,
    reviewDecision: kinds.includes('no_changes_requested') ? 'CHANGES_REQUESTED' : kinds.some((k) => /approval/.test(k)) ? 'REVIEW_REQUIRED' : people.some((x) => x.approved) ? 'APPROVED' : null,
    checks: build, updatedAt: p.updated_on, additions: 0, deletions: 0, changedFiles: 0, usesMergeQueue: Boolean(find('merge_queue_check')?.required), methods, defaultMethod: methods.includes(preferred) ? preferred : methods[0] ?? 'merge',
  };
  const asked = me?.role === 'REVIEWER' || (p.reviewers ?? []).some((r: any) => r.uuid === uuid);
  return {
    pr,
    // Bitbucket doesn't say which commit a review was for, so a finished review counts for the latest one.
    view: { account, requested: asked && !me?.state && !me?.approved, canMerge: find('current_user_permission_check')?.status === 'PASSED', reviewedOid: me?.state || me?.approved ? pr.headOid : undefined },
  };
}

async function sight(bb: BB, account: Account, p: any, fresh: boolean): Promise<Sighting> {
  const at = pull({ repo: p.destination.repository.full_name, number: p.id });
  const [merge, builds] = await Promise.all([
    // A failure here must never look like permission to merge, so it leaves the pull request blocked.
    keep(bb, `${at} merge ${p.updated_on}`, 4, async () => (await bb.get(`${at}/mergeability/checks`)).values as MergeCheck[], fresh).catch((e) => { if (e instanceof HostError && e.status === 429) throw e; return undefined; }),
    keep(bb, `${at} builds ${p.source.commit?.hash}`, 4, async () => (await ifSeen(pages(bb, `${at}/statuses?pagelen=100`, 1), { list: [], truncated: false })).list, fresh),
  ]);
  return toSighting(p, account, merge, builds);
}

/**
 * The person's own pull requests in every workspace, and all open ones in the linked repos. Bitbucket can't list the
 * reviews someone was asked for across repos, so those are found only in linked ones.
 */
export async function findPullRequests(bb: BB, account: Account, linkedRepos: string[]): Promise<{ sightings: Sighting[]; truncated: boolean }> {
  const uuid = account.id.slice(account.host.length + 1);
  const spaces = await keep(bb, 'workspaces', 60, async () => (await pages(bb, '/user/workspaces?pagelen=100', 3)).list.flatMap((w) => w.workspace?.slug ?? []) as string[]);
  const q = `state=OPEN&pagelen=50&${extra('values.')}`;
  const lists = await inTurns([...spaces.map((w) => `/workspaces/${enc(w)}/pullrequests/${enc(uuid)}?${q}`), ...linkedRepos.map((r) => `${repository(r)}/pullrequests?${q}`)], 4,
    (path) => ifSeen(bb.get(path), { values: [] } as any));
  const found = new Map<string, any>();
  for (const p of lists.flatMap((l) => l.values)) found.set(`${p.destination.repository.uuid}:${p.id}`, p);
  return { sightings: await inTurns([...found.values()], 4, (p) => sight(bb, account, p, false)), truncated: lists.some((l) => l.next) };
}

export async function readPullRequest(bb: BB, account: Account, repo: string, number: number): Promise<Sighting & { state: string }> {
  const p = await bb.get(`${pull({ repo, number })}?${extra()}`);
  return { ...await sight(bb, account, p, true), state: p.state === 'OPEN' || p.state === 'MERGED' ? p.state : 'CLOSED' };
}

function toFiles(stats: any[], patches: Map<string, string>, oid: string): ChangedFile[] {
  return stats.map((f) => {
    const path: string = f.new?.path ?? f.old?.path, patch = patches.get(path);
    const status = ['added', 'removed', 'renamed'].includes(f.status) ? f.status : 'modified';
    const lines = (f.lines_added ?? 0) + (f.lines_removed ?? 0);
    // Without line counts, Bitbucket left the file out of the diff, as it does for large and excluded ones.
    const tooLarge = patch === undefined && (f.lines_added === null || lines > 0);
    return { path, previousPath: status === 'renamed' ? f.old?.path : undefined, status, additions: f.lines_added ?? 0, deletions: f.lines_removed ?? 0, binary: patch === undefined && !tooLarge && status !== 'renamed', tooLarge, patch, blob: changeId(status, path, patch ?? oid) };
  });
}

const BUILD: Record<string, Check['state']> = { SUCCESSFUL: 'passed', FAILED: 'failed', STOPPED: 'failed', INPROGRESS: 'running' };
const RULE: Record<string, Check['state']> = { PASSED: 'passed', FAILED: 'failed', PENDING: 'running', SKIPPED: 'skipped', UNKNOWN: 'running' };

export async function readDetails(bb: BB, pr: PullRequest): Promise<Details> {
  const at = pull(pr);
  const [p, stats, diff, commits, talk, builds, rules] = await Promise.all([
    bb.get(`${at}?${extra()}`), pages(bb, `${at}/diffstat?pagelen=500`, 2), bb.text(`${at}/diff`), pages(bb, `${at}/commits?pagelen=100`, 1), pages(bb, `${at}/comments?pagelen=100&sort=-created_on`, 3),
    pages(bb, `${at}/statuses?pagelen=100`, 1), bb.get(`${at}/mergeability/checks`).then((r) => r.values as MergeCheck[], () => []),
  ]);
  const base: string = p.destination.commit.hash;
  const range = `${pr.headRepo ? `${pr.headRepo}:` : ''}${pr.headOid}..${base}`;
  const mergeBase: string = await bb.get(`${repository(pr.repo)}/merge-base/${enc(range)}`).then((c) => c.hash, () => base);
  const remarks: Remark[] = [], threads: LineThread[] = [];
  const byId = new Map<number, any>(talk.list.map((c) => [c.id, c]));
  const rootOf = (c: any): any => { let r = c; for (let i = 0; r.parent && byId.has(r.parent.id) && i < 100; i++) r = byId.get(r.parent.id); return r; };
  const threadOf = new Map<number, LineThread>();
  for (const c of [...talk.list].reverse()) {
    if (c.deleted || c.pending) continue;
    const root = rootOf(c), at2 = root.inline ?? c.inline;
    const said = { author: nameOf(c.user), body: c.content?.raw ?? '', at: c.created_on, url: c.links.html.href };
    if (!at2) { remarks.push({ ...said, kind: 'commented' }); continue; }
    const line = at2.to ?? at2.from ?? undefined;
    let t = threadOf.get(root.id);
    if (!t) { t = { path: at2.path, line, side: at2.to ? 'RIGHT' : 'LEFT', resolved: Boolean(root.resolution), outdated: Boolean(at2.outdated), comments: [] }; threadOf.set(root.id, t); threads.push(t); }
    t.comments.push(said);
    remarks.push({ ...said, kind: `commented on a line${t.resolved ? ' (resolved)' : t.outdated ? ' (outdated)' : ''}`, where: line ? `${at2.path}:${line}` : at2.path });
  }
  for (const x of p.participants ?? []) if (x.state && x.participated_on) remarks.push({ author: nameOf(x.user), body: '', at: x.participated_on, url: pr.url, kind: x.state === 'approved' ? 'approved' : 'requested changes' });
  return {
    body: p.description ?? p.summary?.raw ?? '', createdAt: p.created_on, mergeBase, files: toFiles(stats.list, splitDiff(diff), pr.headOid), filesTruncated: stats.truncated, filesUrl: `${pr.url}/diff`,
    commits: commits.list.map((c) => { const [subject, ...rest] = String(c.message ?? '').split('\n'); return { oid: c.hash, subject, body: rest.join('\n').trim(), author: c.author?.user ? nameOf(c.author.user) : String(c.author?.raw ?? 'unknown').replace(/\s*<.*$/, ''), at: c.date, checks: null, url: c.links.html.href }; }).reverse(),
    commitsTruncated: commits.truncated,
    checks: [...builds.list.map((b): Check => ({ name: b.name || b.key, state: BUILD[b.state] ?? 'running', required: false, url: b.url })), ...rules.filter((c) => /^(standard|custom_pre)/.test(c.type)).map((c): Check => ({ name: `Rule: ${checkName(c)}`, state: RULE[c.status] ?? 'running', required: c.required }))],
    checksTruncated: builds.truncated, threads, remarks: remarks.sort((a, b) => a.at.localeCompare(b.at)), remarksTruncated: talk.truncated,
  };
}

export async function readCommit(bb: BB, pr: PullRequest, oid: string): Promise<{ files: ChangedFile[]; truncated: boolean }> {
  const at = repository(pr.headRepo ?? pr.repo);
  const [stats, diff] = await Promise.all([pages(bb, `${at}/diffstat/${enc(oid)}?pagelen=500`, 2), bb.text(`${at}/diff/${enc(oid)}`)]);
  return { files: toFiles(stats.list, splitDiff(diff), oid), truncated: stats.truncated };
}
export const readFile = (bb: BB, repo: string, path: string, oid: string): Promise<Uint8Array> => bb.bytes(`${repository(repo)}/src/${enc(oid)}/${path.split('/').map(enc).join('/')}`);

/** Bitbucket reviews the pull request as it stands, not a commit. The caller checks right before that nobody pushed. */
export async function submitReview(bb: BB, pr: PullRequest, _oid: string, verdict: Verdict, body: string): Promise<void> {
  await bb.json('POST', `${pull(pr)}/${verdict === 'APPROVE' ? 'approve' : 'request-changes'}`);
  if (body) await addComment(bb, pr, body).catch((e) => { throw new Error(`${verdict === 'APPROVE' ? 'Approved' : 'Changes requested'}, but your comment was not sent. ${(e as Error).message}`); });
}
export async function addComment(bb: BB, pr: PullRequest, body: string): Promise<void> { await bb.json('POST', `${pull(pr)}/comments`, { content: { raw: body } }); }

/** Bitbucket can't be told which commit to merge, so the head is read once more right before. A push in that last moment would still be merged. */
export async function merge(bb: BB, pr: PullRequest, oid: string, method: MergeMethod): Promise<void> {
  const now = await bb.get(pull(pr));
  if (now.source.commit?.hash !== oid) throw new HostError('Someone pushed in the meantime.', 409);
  const res = await bb.send('POST', `${pull(pr)}/merge`, { type: 'pullrequest_merge_parameters', merge_strategy: STRATEGY[method] })
    // Here a 409 is about conflicts or a rule, and must not read as "someone pushed".
    .catch((e) => { throw e instanceof HostError && e.status === 409 ? new Error(`Not merged: ${e.message}`) : e; });
  if (res.status !== 202) return;
  // A slow merge goes on in the background, and Bitbucket says where to ask about it.
  const task = res.headers.get('location');
  for (let i = 0; task && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    if ((await bb.get(task))?.task_status === 'SUCCESS') return;
  }
  throw new Error('Bitbucket accepted the merge but has not finished it yet. Refresh in a moment.');
}

export async function readRemoteState(bb: BB, base: RepoName, head: RepoName, branches: string[]): Promise<RemoteState> {
  const from = fullName(head).toLowerCase(), list = `${repository(fullName(base))}/pullrequests`;
  const b = await bb.get(repository(fullName(base))).catch((e) => { throw e instanceof HostError && e.status === 404 ? new Error(`This account can't see ${fullName(base)}.`) : e; });
  const any = (names: string[], field: string) => names.map((x) => `${field}=${quote(x)}`).join(' OR ');
  const [recent, own, exist] = await Promise.all([
    bb.get(`${list}?state=OPEN&pagelen=50`),
    branches.length ? pages(bb, `${list}?state=OPEN&state=MERGED&pagelen=50&sort=-created_on&q=${enc(`(${any(branches, 'source.branch.name')}) AND (state="OPEN" OR state="MERGED")`)}`, 2) : { list: [] },
    branches.length ? pages(bb, `${repository(fullName(head))}/refs/branches?pagelen=100&q=${enc(any(branches, 'name'))}`, 1) : { list: [] },
  ]);
  const pulls = new Map<number, OpenPull>([...recent.values, ...own.list].map((p: any) => [p.id, { number: p.id, url: p.links.html.href, head: p.source.branch.name, headOwner: p.source.repository?.full_name?.toLowerCase() === from ? head.owner : '', headOid: p.source.commit?.hash ?? '', merged: p.state === 'MERGED' }]));
  const there = new Set(exist.list.map((x: any) => x.name));
  return { defaultBranch: b.mainbranch?.name ?? 'main', isPrivate: Boolean(b.is_private), pulls: [...pulls.values()], pushed: new Set(branches.filter((x) => there.has(x))) };
}

export async function createPull(bb: BB, p: NewPull): Promise<{ number: number; url: string }> {
  const r = await bb.json('POST', `${repository(fullName(p.base))}/pullrequests`, {
    title: p.title, description: p.body, draft: p.draft, source: { branch: { name: p.branch }, repository: { full_name: fullName(p.head) } }, destination: { branch: { name: p.into } },
  });
  return { number: r.id, url: r.links.html.href };
}
export const readBody = async (bb: BB, repo: RepoName, number: number): Promise<string> => (await bb.get(pull({ repo: fullName(repo), number }))).description ?? '';
/** Sends the title and reviewers along, so that an update of the text can't drop them. */
export async function writeBody(bb: BB, repo: RepoName, number: number, body: string): Promise<void> {
  const at = pull({ repo: fullName(repo), number }), p = await bb.get(at);
  await bb.json('PUT', at, { title: p.title, description: body, reviewers: (p.reviewers ?? []).map((r: any) => ({ uuid: r.uuid })) });
}
