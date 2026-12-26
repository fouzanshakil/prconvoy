import { hostName } from '../core/hosts';
import { changeId, countLines, splitDiff } from '../core/patches';
import type { Sighting } from '../core/queue';
import { type Account, fullName, type MergeMethod, type PullRequest, type RepoName } from '../core/types';
import { type ClientOptions, HostError, ifSeen, inTurns, RestClient } from './http';
import type { ChangedFile, Check, Details, LineThread, NewPull, OpenPull, Remark, RemoteState, RepoAccess, Verdict } from './types';

// Bitbucket Data Center, the version companies run themselves. It shares only its name with Bitbucket Cloud: the API is another one.
type BS = RestClient;
const enc = encodeURIComponent;
const repository = (repo: string) => { const [key, slug] = repo.split('/'); return `/api/latest/projects/${enc(key)}/repos/${enc(slug)}`; };
const pull = (pr: { repo: string; number: number }) => `${repository(pr.repo)}/pull-requests/${pr.number}`;
const nameOf = (u: any): string => u?.slug ?? u?.name ?? 'unknown';
const repoOf = (r: any): string => `${r.project.key}/${r.slug}`;
const when = (ms: number | undefined): string => new Date(ms ?? 0).toISOString();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function bitbucketServerClient(token: string, web: string, login: string, opts: ClientOptions): BS {
  return new RestClient({ kind: 'bitbucket-server', name: hostName(new URL(web).hostname), web, api: `${web}/rest`, authorization: `Bearer ${token}`, token, explain }, login, opts);
}

function explain(status: number, _method: string, json: any, name: string): string {
  const text = (json?.errors ?? []).map((e: any) => e.message).filter(Boolean).join(' ');
  if (status === 401) return text && !/authenticat|log ?in|expired|token/i.test(text) ? text : `${name} did not accept this token, or it doesn't allow this. PRConvoy needs one with write access to repositories.`;
  if (status === 404) return 'This account can\'t see that repo or pull request.';
  return text || `${name} answered with error ${status}.`;
}

export async function whoami(token: string, web: string, opts: ClientOptions): Promise<{ id: string; login: string }> {
  const c = bitbucketServerClient(token, web, 'sign-in', opts), server = new URL(web).hostname;
  const res = await c.send('GET', '/api/latest/application-properties');
  const about = await res.json().catch(() => undefined) as { version?: string } | undefined;
  if (!about?.version) throw new Error(`${server} doesn't answer like a Bitbucket server.`);
  // The server names the signed-in person in this header, and leaves it out when it ignored the token.
  const name = decodeURIComponent(res.headers.get('x-ausername') ?? '');
  const user = name && (await c.get(`/api/latest/users?limit=100&filter=${enc(name)}`)).values.find((u: any) => same(u.name, name));
  if (!user) throw new Error(`${server} did not say whose token this is. Use a token of your own account, not of a project or repo.`);
  return { id: String(user.id), login: user.slug };
}

async function pages(bs: BS, path: string, max: number, limit = 100): Promise<{ list: any[]; truncated: boolean }> {
  const list: any[] = [];
  for (let i = 0, start: number | undefined = 0; i < max; i++) {
    const r: any = await bs.get(`${path}${path.includes('?') ? '&' : '?'}limit=${limit}&start=${start}`);
    list.push(...r.values ?? []);
    start = r.nextPageStart ?? undefined;
    if (r.isLastPage !== false || start === undefined) return { list, truncated: false };
  }
  return { list, truncated: true };
}

/** Whether this account may write to a repo. The server has no direct question for it, so this asks for the list it is on. */
async function canWrite(bs: BS, repo: string): Promise<boolean> {
  const [key, slug] = repo.split('/');
  const r = await ifSeen(bs.get(`/api/latest/repos?permission=REPO_WRITE&limit=1000&projectkey=${enc(key)}`), { values: [] } as any);
  return r.values.some((x: any) => same(repoOf(x), `${key}/${slug}`));
}
const hidden = (r: any): boolean => !(r.public || r.project?.public);
const defaultBranch = (bs: BS, repo: string): Promise<string> => bs.get(`${repository(repo)}/default-branch`).then((b) => b?.displayId ?? 'main', () => 'main');

export async function repoAccess(bs: BS, repo: RepoName): Promise<RepoAccess | undefined> {
  const name = fullName(repo), r = await ifSeen(bs.get(repository(name)), undefined);
  if (!r) return undefined;
  const [canPush, branch] = await Promise.all([canWrite(bs, name), defaultBranch(bs, name)]);
  return { canPush, isPrivate: hidden(r), defaultBranch: branch };
}

const METHOD: Record<string, MergeMethod> = { 'no-ff': 'merge', squash: 'squash', ff: 'ff-or-merge', 'ff-only': 'ff', 'squash-ff-only': 'squash-ff', 'rebase-no-ff': 'rebase-merge', 'rebase-ff-only': 'rebase' };
const STRATEGY = Object.fromEntries(Object.entries(METHOD).map(([k, v]) => [v, k]));

interface RepoFacts { canMerge: boolean; methods: MergeMethod[]; defaultMethod: MergeMethod }
async function factsOf(bs: BS, repo: string): Promise<RepoFacts> {
  const [canMerge, settings] = await Promise.all([canWrite(bs, repo), ifSeen(bs.get(`${repository(repo)}/settings/pull-requests`), {} as any).catch(() => ({}) as any)]);
  const config = settings.mergeConfig, list: any[] = config?.strategies ?? [];
  const methods = list.filter((s) => s.enabled !== false).flatMap((s) => METHOD[s.id] ?? []);
  const preferred = METHOD[config?.defaultStrategy?.id];
  return { canMerge, methods: methods.length ? methods : ['merge'], defaultMethod: methods.includes(preferred) ? preferred : methods[0] ?? 'merge' };
}

interface Veto { summaryMessage?: string; detailedMessage?: string }
const vetoText = (v: Veto): string => (v.summaryMessage || v.detailedMessage || 'a merge check').replace(/\.$/, '');

function toSighting(p: any, account: Account, facts: RepoFacts, test: any, builds: any): Sighting & { state: string } {
  const id = account.id.slice(account.host.length + 1), vetoes: Veto[] = test?.vetoes ?? [];
  const reviewers: any[] = p.reviewers ?? [], me = [...reviewers, ...p.participants ?? []].find((r) => String(r.user?.id) === id);
  const build = !builds ? null : builds.failed || builds.cancelled ? 'FAILURE' : builds.inProgress ? 'PENDING' : builds.successful ? 'SUCCESS' : null;
  const conflict = test?.outcome === 'CONFLICTED' || test?.conflicted === true, unknown = test?.outcome === 'UNKNOWN';
  const repo = repoOf(p.toRef.repository), source = repoOf(p.fromRef.repository), done = me && me.status !== 'UNAPPROVED';
  const pr: PullRequest = {
    id: `${account.host}:${p.toRef.repository.id}:${p.id}`, host: account.host, repo, headRepo: source !== repo ? source : undefined, number: p.id, title: p.title, url: p.links?.self?.[0]?.href ?? '', isDraft: Boolean(p.draft),
    author: { login: nameOf(p.author?.user), id: p.author?.user && `${account.host}:${p.author.user.id}` }, base: p.toRef.displayId, head: p.fromRef.displayId, headOid: p.fromRef.latestCommit,
    mergeable: conflict ? 'CONFLICTING' : unknown ? 'UNKNOWN' : 'MERGEABLE',
    mergeState: conflict ? 'DIRTY' : unknown ? 'UNKNOWN' : !test?.canMerge ? 'BLOCKED' : build && build !== 'SUCCESS' ? 'UNSTABLE' : 'CLEAN',
    blockedReason: unknown ? undefined : !test ? `${hostName(account.host)} could not say whether it can be merged` : vetoes.length ? `not met: ${vetoes.map(vetoText).join(', ')}` : undefined,
    reviewDecision: vetoes.length && reviewers.some((r) => r.status === 'NEEDS_WORK') ? 'CHANGES_REQUESTED' : vetoes.some((v) => /approv|review/i.test(vetoText(v))) ? 'REVIEW_REQUIRED' : reviewers.some((r) => r.status === 'APPROVED') ? 'APPROVED' : null,
    checks: build, updatedAt: when(p.updatedDate), additions: 0, deletions: 0, changedFiles: 0, usesMergeQueue: false, methods: facts.methods, defaultMethod: facts.defaultMethod,
  };
  return {
    pr, state: p.state === 'OPEN' || p.state === 'MERGED' ? p.state : 'CLOSED',
    view: { account, canMerge: facts.canMerge, requested: reviewers.some((r) => String(r.user?.id) === id) && !done, reviewedOid: done ? me.lastReviewedCommit ?? pr.headOid : undefined },
  };
}

async function sight(bs: BS, account: Account, p: any, facts: Promise<RepoFacts>): Promise<Sighting & { state: string }> {
  const at = pull({ repo: repoOf(p.toRef.repository), number: p.id });
  const [f, test, builds] = await Promise.all([
    // If this can't be read, the pull request counts as blocked.
    facts, p.state === 'OPEN' ? bs.get(`${at}/merge`).catch(() => undefined) : undefined, bs.get(`/build-status/latest/commits/stats/${p.fromRef.latestCommit}`).catch(() => undefined),
  ]);
  return toSighting(p, account, f, test, builds);
}

export async function findPullRequests(bs: BS, account: Account, linkedRepos: string[]): Promise<{ sightings: Sighting[]; truncated: boolean }> {
  const lists = await inTurns(['/api/latest/dashboard/pull-requests?state=OPEN', ...linkedRepos.map((r) => `${repository(r)}/pull-requests?state=OPEN`)], 4, (path) => ifSeen(pages(bs, path, 1, 50), { list: [], truncated: false }));
  const found = new Map<string, any>();
  for (const p of lists.flatMap((l) => l.list)) found.set(`${p.toRef.repository.id}:${p.id}`, p);
  const facts = new Map<string, Promise<RepoFacts>>();
  const of = (repo: string) => { if (!facts.has(repo)) facts.set(repo, factsOf(bs, repo)); return facts.get(repo)!; };
  const all = await inTurns([...found.values()], 5, (p) => sight(bs, account, p, of(repoOf(p.toRef.repository))));
  return { sightings: all.map(({ pr, view }) => ({ pr, view })), truncated: lists.some((l) => l.truncated) };
}

export async function readPullRequest(bs: BS, account: Account, repo: string, number: number): Promise<Sighting & { state: string }> {
  return sight(bs, account, await bs.get(pull({ repo, number })), factsOf(bs, repo));
}

const TYPE: Record<string, string> = { ADD: 'added', COPY: 'added', DELETE: 'removed', MOVE: 'renamed' };
function toFiles(changes: any[], patches: Map<string, string>): ChangedFile[] {
  return changes.filter((c) => c.nodeType !== 'DIRECTORY').map((c) => {
    const path: string = c.path.toString, patch = patches.get(path), status = TYPE[c.type] ?? 'modified';
    return { path, previousPath: status === 'renamed' ? c.srcPath?.toString : undefined, status, ...countLines(patch ?? ''), binary: patch === undefined && status !== 'renamed', patch, blob: changeId(status, path, c.contentId ?? patch ?? '') };
  });
}

const BUILD: Record<string, Check['state']> = { SUCCESSFUL: 'passed', FAILED: 'failed', CANCELLED: 'failed', INPROGRESS: 'running', UNKNOWN: 'running' };

export async function readDetails(bs: BS, pr: PullRequest): Promise<Details> {
  const at = pull(pr);
  const [p, changes, diff, commits, talk, builds, test] = await Promise.all([
    bs.get(at), pages(bs, `${at}/changes?withComments=false`, 3, 500), bs.text(`${at}.diff`), pages(bs, `${at}/commits`, 1), pages(bs, `${at}/activities`, 5),
    pages(bs, `/build-status/latest/commits/${pr.headOid}`, 1).catch(() => ({ list: [] as any[], truncated: false })), bs.get(`${at}/merge`).catch(() => undefined),
  ]);
  const mergeBase: string = await bs.get(`${at}/merge-base`).then((c) => c.id, () => p.toRef.latestCommit);
  const remarks: Remark[] = [], threads: LineThread[] = [];
  const flat = (c: any): any[] => [c, ...(c.comments ?? []).flatMap(flat)];
  for (const a of talk.list) {
    if (a.action === 'APPROVED' || a.action === 'REVIEWED') { remarks.push({ author: nameOf(a.user), body: '', at: when(a.createdDate), url: pr.url, kind: a.action === 'APPROVED' ? 'approved' : 'requested changes' }); continue; }
    if (a.action !== 'COMMENTED' || a.commentAction !== 'ADDED' || !a.comment) continue;
    const said = flat(a.comment).filter((c) => !c.pending).map((c) => ({ author: nameOf(c.author), body: c.text ?? '', at: when(c.createdDate), url: `${pr.url}/overview?commentId=${c.id}` })).sort((x, y) => x.at.localeCompare(y.at));
    const where = a.commentAnchor;
    if (!where) { remarks.push(...said.map((s) => ({ ...s, kind: 'commented' }))); continue; }
    const resolved = Boolean(a.comment.threadResolved || a.comment.state === 'RESOLVED'), outdated = Boolean(where.orphaned), line: number | undefined = where.line ?? undefined;
    threads.push({ path: where.path, line, side: where.fileType === 'FROM' ? 'LEFT' : 'RIGHT', resolved, outdated, comments: said });
    remarks.push(...said.map((s) => ({ ...s, kind: `commented on a line${resolved ? ' (resolved)' : outdated ? ' (outdated)' : ''}`, where: line ? `${where.path}:${line}` : where.path })));
  }
  return {
    body: p.description ?? '', createdAt: when(p.createdDate), mergeBase, files: toFiles(changes.list, splitDiff(diff)), filesTruncated: changes.truncated, filesUrl: `${pr.url}/diff`,
    commits: commits.list.map((c) => { const [subject, ...rest] = String(c.message ?? '').split('\n'); return { oid: c.id, subject, body: rest.join('\n').trim(), author: c.author?.name ?? 'unknown', at: when(c.authorTimestamp), checks: null, url: `${pr.url}/commits/${c.id}` }; }).reverse(),
    commitsTruncated: commits.truncated,
    checks: [...builds.list.map((b: any): Check => ({ name: b.name || b.key, state: BUILD[b.state] ?? 'running', required: false, url: b.url })), ...(test?.vetoes ?? []).map((v: Veto): Check => ({ name: `Rule: ${vetoText(v)}`, state: 'failed', required: true }))],
    checksTruncated: builds.truncated, threads, remarks: remarks.sort((x, y) => x.at.localeCompare(y.at)), remarksTruncated: talk.truncated,
  };
}

export async function readCommit(bs: BS, pr: PullRequest, oid: string): Promise<{ files: ChangedFile[]; truncated: boolean }> {
  const at = repository(pr.headRepo ?? pr.repo);
  const [changes, diff] = await Promise.all([pages(bs, `${at}/commits/${enc(oid)}/changes?withComments=false`, 3, 500), bs.text(`${at}/diff?until=${enc(oid)}`)]);
  return { files: toFiles(changes.list, splitDiff(diff)), truncated: changes.truncated };
}
export const readFile = (bs: BS, repo: string, path: string, oid: string): Promise<Uint8Array> => bs.bytes(`${repository(repo)}/raw/${path.split('/').map(enc).join('/')}?at=${enc(oid)}`);

/** The verdict is filed under `oid`. The caller checks right before that nobody pushed. */
export async function submitReview(bs: BS, pr: PullRequest, oid: string, verdict: Verdict, body: string): Promise<void> {
  await bs.json('PUT', `${pull(pr)}/participants/${enc(bs.login)}`, { status: verdict === 'APPROVE' ? 'APPROVED' : 'NEEDS_WORK', lastReviewedCommit: oid });
  if (body) await addComment(bs, pr, body).catch((e) => { throw new Error(`${verdict === 'APPROVE' ? 'Approved' : 'Changes requested'}, but your comment was not sent. ${(e as Error).message}`); });
}
export async function addComment(bs: BS, pr: PullRequest, body: string): Promise<void> { await bs.json('POST', `${pull(pr)}/comments`, { text: body }); }

/** The server locks a merge to a version of the pull request rather than to a commit, so the commit is read together with the version right before. */
export async function merge(bs: BS, pr: PullRequest, oid: string, method: MergeMethod): Promise<void> {
  const now = await bs.get(pull(pr));
  if (now.fromRef.latestCommit !== oid) throw new HostError('Someone pushed in the meantime.', 409);
  const r = await bs.json('POST', `${pull(pr)}/merge?version=${now.version}`, { version: now.version, strategyId: STRATEGY[method], autoMerge: false })
    // Here a 409 can also be a conflict or a merge check, and must not read as "someone pushed".
    .catch((e) => { throw e instanceof HostError && e.status === 409 ? new Error(`Not merged: ${e.message}`) : e; });
  if (r?.state !== 'MERGED') throw new Error(`${hostName(pr.host)} accepted the merge but has not finished it yet. Refresh in a moment.`);
}

export async function readRemoteState(bs: BS, base: RepoName, head: RepoName, branches: string[]): Promise<RemoteState> {
  const to = fullName(base), from = fullName(head);
  const b = await bs.get(repository(to)).catch((e) => { throw e instanceof HostError && e.status === 404 ? new Error(`This account can't see ${to}.`) : e; });
  const [branch, recent, own, exist] = await Promise.all([
    defaultBranch(bs, to), pages(bs, `${repository(to)}/pull-requests?state=OPEN`, 1),
    inTurns(branches, 5, (x) => pages(bs, `${repository(from)}/pull-requests?state=ALL&direction=OUTGOING&at=${enc(`refs/heads/${x}`)}`, 1, 25)),
    inTurns(branches, 5, async (x) => (await pages(bs, `${repository(from)}/branches?filterText=${enc(x)}`, 2)).list.some((r) => r.displayId === x)),
  ]);
  const pulls = new Map<number, OpenPull>([...recent.list, ...own.flatMap((o) => o.list)].filter((p) => p.state !== 'DECLINED' && same(repoOf(p.toRef.repository), to))
    .map((p) => [p.id, { number: p.id, url: p.links?.self?.[0]?.href ?? '', head: p.fromRef.displayId, headOwner: same(repoOf(p.fromRef.repository), from) ? head.owner : '', headOid: p.fromRef.latestCommit, merged: p.state === 'MERGED' }]));
  return { defaultBranch: branch, isPrivate: hidden(b), pulls: [...pulls.values()], pushed: new Set(branches.filter((_, i) => exist[i])) };
}

const ref = (r: RepoName, branch: string) => ({ id: `refs/heads/${branch}`, repository: { slug: r.name, project: { key: r.owner } } });
export async function createPull(bs: BS, p: NewPull): Promise<{ number: number; url: string }> {
  const r = await bs.json('POST', `${repository(fullName(p.base))}/pull-requests`, { title: p.title, description: p.body, draft: p.draft, fromRef: ref(p.head, p.branch), toRef: ref(p.base, p.into) });
  return { number: r.id, url: r.links.self[0].href };
}
export const readBody = async (bs: BS, repo: RepoName, number: number): Promise<string> => (await bs.get(pull({ repo: fullName(repo), number }))).description ?? '';
/** Sends the title and reviewers along, because the server drops what an update leaves out. */
export async function writeBody(bs: BS, repo: RepoName, number: number, body: string): Promise<void> {
  const at = pull({ repo: fullName(repo), number }), p = await bs.get(at);
  await bs.json('PUT', at, { version: p.version, title: p.title, description: body, draft: p.draft, reviewers: (p.reviewers ?? []).map((r: any) => ({ user: { name: r.user.name } })) });
}
