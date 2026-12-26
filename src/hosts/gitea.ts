import { hostName } from '../core/hosts';
import { changeId, countLines, splitDiff } from '../core/patches';
import type { Sighting } from '../core/queue';
import { type Account, fullName, type MergeMethod, type PullRequest, type RepoName } from '../core/types';
import { type ClientOptions, HostError, ifSeen, inTurns, RestClient } from './http';
import type { ChangedFile, Check, Details, LineThread, NewPull, OpenPull, Remark, RemoteState, RepoAccess, Verdict } from './types';

// Forgejo began as a copy of Gitea and offers the same API, so both are served from here.
type GT = RestClient;
const enc = encodeURIComponent;
const slashes = (s: string) => s.split('/').map(enc).join('/');
const repository = (repo: string) => `/repos/${slashes(repo)}`;
const pull = (pr: { repo: string; number: number }) => `${repository(pr.repo)}/pulls/${pr.number}`;
/** The most that these servers put on one page. */
const PAGE = 50;

export function giteaClient(token: string, web: string, login: string, opts: ClientOptions): GT {
  return new RestClient({ kind: 'gitea', name: hostName(new URL(web).hostname), web, api: `${web}/api/v1`, authorization: `token ${token}`, gitUser: 'oauth2', token, explain }, login, opts);
}

function explain(status: number, _method: string, json: any, name: string): string {
  const text = String(json?.message ?? '');
  if (/scope/i.test(text) && status === 403) return `This ${name} token is missing a permission. PRConvoy needs read access to user, and read and write access to repository and issue.`;
  if (status === 401) return `${name} no longer accepts this token. It may have expired or been deleted, so add a new one.`;
  if (status === 404) return 'This account can\'t see that repo or pull request.';
  if (status === 405) return `${name} refused to merge${text ? `: ${text}` : '. A rule of the repo is not met.'}`;
  return text || `${name} answered with error ${status}.`;
}

export async function whoami(token: string, web: string, opts: ClientOptions): Promise<{ id: string; login: string }> {
  const u = await giteaClient(token, web, 'sign-in', opts).get('/user');
  if (!u?.id || !u.login) throw new Error(`${new URL(web).hostname} doesn't answer like a Gitea or Forgejo server.`);
  return { id: String(u.id), login: u.login };
}

async function pages(gt: GT, path: string, max: number): Promise<{ list: any[]; truncated: boolean }> {
  const list: any[] = [];
  for (let page = 1; page <= max; page++) {
    const got: any[] = await gt.get(`${path}${path.includes('?') ? '&' : '?'}limit=${PAGE}&page=${page}`) ?? [];
    list.push(...got);
    if (got.length < PAGE) return { list, truncated: false };
  }
  return { list, truncated: true };
}

const hidden = (r: any): boolean => Boolean(r.private || r.internal);

export async function repoAccess(gt: GT, repo: RepoName): Promise<RepoAccess | undefined> {
  const r = await ifSeen(gt.get(repository(fullName(repo))), undefined);
  return r && { canPush: Boolean(r.permissions?.push), isPrivate: hidden(r), defaultBranch: r.default_branch || 'main' };
}

const METHOD: [string, string, MergeMethod][] = [
  ['allow_merge_commits', 'merge', 'merge'], ['allow_squash_merge', 'squash', 'squash'], ['allow_rebase', 'rebase', 'rebase'], ['allow_rebase_explicit', 'rebase-merge', 'rebase-merge'], ['allow_fast_forward_only_merge', 'fast-forward-only', 'ff'],
];
const PASSED = new Set(['success', 'skipped', 'warning']), RUNNING = new Set(['pending', 'running']);
/** A required check may be written with stars, such as `testing / *`. */
const matches = (pattern: string, name: string) => new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name);

interface Seen { repos: Map<string, Promise<any>>; branches: Map<string, Promise<any>>; requested: Set<string> }
const fresh = (): Seen => ({ repos: new Map(), branches: new Map(), requested: new Set() });
function once(m: Map<string, Promise<any>>, key: string, read: () => Promise<any>): Promise<any> { if (!m.has(key)) m.set(key, read()); return m.get(key)!; }

async function sight(gt: GT, account: Account, repo: string, number: number, seen: Seen): Promise<Sighting & { state: string }> {
  const at = repository(repo), id = account.id.slice(account.host.length + 1);
  const [p, r, reviews] = await Promise.all([gt.get(`${at}/pulls/${number}`), once(seen.repos, repo, () => gt.get(at)), pages(gt, `${at}/pulls/${number}/reviews`, 3)]);
  const [branch, status] = await Promise.all([
    once(seen.branches, `${repo} ${p.base.ref}`, () => ifSeen(gt.get(`${at}/branches/${slashes(p.base.ref)}`), {})),
    p.head?.sha ? ifSeen(gt.get(`${at}/commits/${p.head.sha}/status?limit=${PAGE}`), {} as any) : {} as any,
  ]);
  const state: string = status.total_count ? status.state : '';
  const checks = !state ? null : PASSED.has(state) ? 'SUCCESS' : RUNNING.has(state) ? 'PENDING' : 'FAILURE';
  // The last verdict of each person counts.
  const verdicts = new Map<number, any>();
  for (const v of reviews.list) if (v.user && !v.dismissed && (v.state === 'APPROVED' || v.state === 'REQUEST_CHANGES')) verdicts.set(v.user.id, v);
  const counted = [...verdicts.values()].filter((v) => v.official), approvals = counted.filter((v) => v.state === 'APPROVED').length;
  const required: string[] = branch.enable_status_check ? branch.status_check_contexts ?? [] : [];
  const names = new Map<string, string>((status.statuses ?? []).map((s: any) => [s.context, s.status]));
  const waiting = required.some((c) => ![...names].some(([n, s]) => matches(c, n) && PASSED.has(s)));
  const late = branch.enable_status_check && (waiting || (checks !== null && checks !== 'SUCCESS'));
  const methods = METHOD.filter(([allow]) => r[allow]).map(([, , m]) => m);
  const preferred = METHOD.find(([, style]) => style === r.default_merge_style)?.[2];
  const mine = reviews.list.filter((v) => String(v.user?.id) === id && !v.dismissed && ['APPROVED', 'REQUEST_CHANGES', 'COMMENT'].includes(v.state)).pop();
  const pr: PullRequest = {
    id: `${account.host}:pr:${p.id}`, host: account.host, repo: r.full_name, number: p.number, title: p.title, url: p.html_url, isDraft: Boolean(p.draft),
    author: { login: p.user?.login ?? 'ghost', id: p.user && `${account.host}:${p.user.id}` }, base: p.base.ref, head: p.head?.label || p.head?.ref || '', headOid: p.head?.sha ?? '',
    // The server says only yes or no here, and "no" can also mean that it hasn't finished checking.
    mergeable: p.mergeable || p.draft ? 'MERGEABLE' : 'UNKNOWN', mergeState: !p.mergeable && !p.draft ? 'UNKNOWN' : late ? 'BLOCKED' : checks && checks !== 'SUCCESS' ? 'UNSTABLE' : 'CLEAN',
    blockedReason: !p.mergeable && !p.draft ? 'conflicts with the base branch, or still being checked' : late && !(checks && checks !== 'SUCCESS') ? 'a required check has not run' : undefined,
    reviewDecision: counted.some((v) => v.state === 'REQUEST_CHANGES') ? 'CHANGES_REQUESTED' : approvals < (branch.required_approvals ?? 0) ? 'REVIEW_REQUIRED' : approvals ? 'APPROVED' : null,
    checks, updatedAt: p.updated_at, additions: p.additions ?? 0, deletions: p.deletions ?? 0, changedFiles: p.changed_files ?? 0, usesMergeQueue: false,
    methods, defaultMethod: preferred && methods.includes(preferred) ? preferred : methods[0] ?? 'merge',
  };
  return {
    pr, state: p.merged ? 'MERGED' : p.state === 'open' ? 'OPEN' : 'CLOSED',
    view: {
      account, canMerge: branch.user_can_merge ?? Boolean(r.permissions?.push), reviewedOid: mine?.commit_id || undefined,
      requested: seen.requested.has(`${repo}#${number}`.toLowerCase()) || (p.requested_reviewers ?? []).some((u: any) => String(u.id) === id),
    },
  };
}

export async function findPullRequests(gt: GT, account: Account, linkedRepos: string[]): Promise<{ sightings: Sighting[]; truncated: boolean }> {
  const seen = fresh(), found = new Map<string, { repo: string; number: number }>();
  const searches = await inTurns(['review_requested', 'created', 'reviewed', 'assigned'], 4, (w) => gt.get<any[]>(`/repos/issues/search?type=pulls&state=open&limit=${PAGE}&${w}=true`));
  searches.forEach((list, i) => { for (const x of list ?? []) { const repo = x.repository?.full_name; if (!repo) continue; const key = `${repo}#${x.number}`.toLowerCase(); found.set(key, { repo, number: x.number }); if (i === 0) seen.requested.add(key); } });
  const linked = await inTurns(linkedRepos, 4, (r) => ifSeen(gt.get<any[]>(`${repository(r)}/pulls?state=open&sort=recentupdate&limit=${PAGE}`), [] as any[]));
  linked.forEach((list, i) => { for (const x of list ?? []) if (x) found.set(`${linkedRepos[i]}#${x.number}`.toLowerCase(), { repo: x.base?.repo?.full_name ?? linkedRepos[i], number: x.number }); });
  const all = await inTurns([...found.values()], 5, (x) => ifSeen(sight(gt, account, x.repo, x.number, seen), undefined));
  return { sightings: all.filter((s) => s !== undefined && s.state === 'OPEN').map((s) => ({ pr: s!.pr, view: s!.view })), truncated: [...searches, ...linked].some((l) => (l?.length ?? 0) >= PAGE) };
}

export const readPullRequest = (gt: GT, account: Account, repo: string, number: number): Promise<Sighting & { state: string }> => sight(gt, account, repo, number, fresh());

const STATUS: Record<string, string> = { added: 'added', deleted: 'removed', removed: 'removed', renamed: 'renamed' };
function toFile(f: any, patches: Map<string, string>, oid: string): ChangedFile {
  const status = STATUS[f.status] ?? 'modified', patch = patches.get(f.filename);
  const counted = f.additions === undefined ? countLines(patch ?? '') : { additions: f.additions, deletions: f.deletions };
  const tooLarge = patch === undefined && counted.additions + counted.deletions > 0;
  return { path: f.filename, previousPath: f.previous_filename || undefined, status, ...counted, binary: patch === undefined && !tooLarge && status !== 'renamed', tooLarge, patch, blob: changeId(status, f.filename, patch ?? oid) };
}

const REVIEW: Record<string, string> = { APPROVED: 'approved', REQUEST_CHANGES: 'requested changes', COMMENT: 'reviewed' };

export async function readDetails(gt: GT, pr: PullRequest): Promise<Details> {
  const at = pull(pr);
  const [p, files, diff, commits, comments, reviews, status, branch] = await Promise.all([
    gt.get(at), pages(gt, `${at}/files`, 10), gt.text(`${at}.diff`), pages(gt, `${at}/commits?files=false&verification=false`, 3), gt.get<any[]>(`${repository(pr.repo)}/issues/${pr.number}/comments`), pages(gt, `${at}/reviews`, 3),
    ifSeen(gt.get(`${repository(pr.repo)}/commits/${pr.headOid}/status?limit=${PAGE}`), {} as any), ifSeen(gt.get(`${repository(pr.repo)}/branches/${slashes(pr.base)}`), {} as any),
  ]);
  const sent = reviews.list.filter((r) => REVIEW[r.state]);
  const lines: any[][] = await inTurns(sent.filter((r) => r.comments_count > 0).slice(-40), 5, async (r) => (await ifSeen(gt.get<any[]>(`${at}/reviews/${r.id}/comments`), [] as any[])).map((c) => ({ ...c, stale: r.stale })));
  const remarks: Remark[] = [
    ...(comments ?? []).map((c) => ({ author: c.user?.login ?? 'ghost', body: c.body ?? '', at: c.created_at, url: c.html_url, kind: 'commented' })),
    ...sent.filter((r) => r.body || r.state !== 'COMMENT').map((r) => ({ author: r.user?.login ?? r.team?.name ?? 'ghost', body: r.body ?? '', at: r.submitted_at, url: r.html_url, kind: REVIEW[r.state] + (r.dismissed ? ' (dismissed)' : '') })),
  ];
  const threads = new Map<string, LineThread>();
  for (const c of lines.flat().sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const line: number | undefined = c.position || c.original_position || undefined, side = c.position ? 'RIGHT' : 'LEFT';
    const said = { author: c.user?.login ?? 'ghost', body: c.body ?? '', at: c.created_at, url: c.html_url }, key = `${c.path} ${side} ${line}`;
    const t: LineThread = threads.get(key) ?? { path: c.path, line, side, resolved: false, outdated: Boolean(c.stale), comments: [] };
    t.resolved ||= Boolean(c.resolver); t.comments.push(said); threads.set(key, t);
    remarks.push({ ...said, kind: `commented on a line${c.resolver ? ' (resolved)' : c.stale ? ' (outdated)' : ''}`, where: line ? `${c.path}:${line}` : c.path });
  }
  const patches = splitDiff(diff), required: string[] = branch.enable_status_check ? branch.status_check_contexts ?? [] : [];
  return {
    body: p.body ?? '', createdAt: p.created_at, mergeBase: p.merge_base || p.base.sha, files: files.list.map((f) => toFile(f, patches, pr.headOid)), filesTruncated: files.truncated, filesUrl: `${pr.url}/files`,
    commits: commits.list.map((c) => { const [subject, ...rest] = String(c.commit?.message ?? '').split('\n'); return { oid: c.sha, subject, body: rest.join('\n').trim(), author: c.author?.login ?? c.commit?.author?.name ?? 'unknown', at: c.commit?.author?.date ?? c.created, checks: null, url: c.html_url }; }).reverse(),
    commitsTruncated: commits.truncated, threads: [...threads.values()],
    checks: (status.statuses ?? []).map((s: any): Check => ({ name: s.context, state: s.status === 'skipped' ? 'skipped' : PASSED.has(s.status) ? 'passed' : RUNNING.has(s.status) ? 'running' : 'failed', required: required.some((c) => matches(c, s.context)), url: /^https?:/.test(s.target_url ?? '') ? s.target_url : undefined })),
    checksTruncated: (status.total_count ?? 0) > PAGE, remarks: remarks.sort((a, b) => a.at.localeCompare(b.at)), remarksTruncated: reviews.truncated,
  };
}

export async function readCommit(gt: GT, pr: PullRequest, oid: string): Promise<{ files: ChangedFile[]; truncated: boolean }> {
  const at = `${repository(pr.repo)}/git/commits/${enc(oid)}`;
  const [c, diff] = await Promise.all([gt.get(`${at}?files=true&stat=false&verification=false`), gt.text(`${at}.diff`)]);
  const patches = splitDiff(diff);
  return { files: (c.files ?? []).map((f: any) => toFile(f, patches, oid)), truncated: false };
}
export const readFile = (gt: GT, repo: string, path: string, oid: string): Promise<Uint8Array> => gt.bytes(`${repository(repo)}/raw/${slashes(path)}?ref=${enc(oid)}`);

/** The review is filed under `oid`. The caller checks right before that nobody pushed. */
export async function submitReview(gt: GT, pr: PullRequest, oid: string, verdict: Verdict, body: string): Promise<void> {
  await gt.json('POST', `${pull(pr)}/reviews`, { event: verdict === 'APPROVE' ? 'APPROVED' : 'REQUEST_CHANGES', body, commit_id: oid });
}
export async function addComment(gt: GT, pr: PullRequest, body: string): Promise<void> { await gt.json('POST', `${repository(pr.repo)}/issues/${pr.number}/comments`, { body }); }

/** Merges exactly `oid`: the server refuses if the branch has moved on. Never asks it to skip a rule. */
export async function merge(gt: GT, pr: PullRequest, oid: string, method: MergeMethod): Promise<void> {
  const style = METHOD.find(([, , m]) => m === method)?.[1] ?? 'merge';
  const send = (field: string) => gt.json('POST', `${pull(pr)}/merge`, { [field]: style, head_commit_id: oid, force_merge: false });
  try {
    // Newer Gitea versions write this field in lower case. A 422 means the request was not understood, so nothing happened yet.
    await send('Do').catch((e) => { if (e instanceof HostError && e.status === 422) return send('do'); throw e; });
  } catch (e) {
    // A 409 can be a push in the meantime, or a conflict. Only the first may read as "someone pushed".
    if (e instanceof HostError && e.status === 409 && !/head|out of date/i.test(e.message)) throw new Error(`Not merged: ${e.message}`);
    throw e;
  }
  if (!(await gt.get(pull(pr))).merged) throw new Error(`${hostName(pr.host)} accepted the merge but has not finished it yet. Refresh in a moment.`);
}

export async function readRemoteState(gt: GT, base: RepoName, head: RepoName, branches: string[]): Promise<RemoteState> {
  const at = repository(fullName(base));
  const b = await gt.get(at).catch((e) => { throw e instanceof HostError && e.status === 404 ? new Error(`This account can't see ${fullName(base)}.`) : e; });
  const [open, all, exist] = await Promise.all([
    gt.get<any[]>(`${at}/pulls?state=open&sort=recentupdate&limit=${PAGE}`), pages(gt, `${at}/pulls?state=all&sort=recentupdate`, 3),
    inTurns(branches, 5, async (x) => Boolean(await ifSeen(gt.get(`${repository(fullName(head))}/branches/${slashes(x)}`), undefined))),
  ]);
  const pulls = new Map<number, OpenPull>([...open ?? [], ...all.list].filter((p) => p && (p.state === 'open' || p.merged))
    .map((p) => [p.number, { number: p.number, url: p.html_url, head: p.head?.label || p.head?.ref || '', headOwner: p.head?.repo?.owner?.login ?? (p.head?.repo_id === b.id ? base.owner : ''), headOid: p.head?.sha ?? '', merged: Boolean(p.merged) }]));
  return { defaultBranch: b.default_branch || 'main', isPrivate: hidden(b), pulls: [...pulls.values()], pushed: new Set(branches.filter((_, i) => exist[i])) };
}

export async function createPull(gt: GT, p: NewPull): Promise<{ number: number; url: string }> {
  const fork = fullName(p.base).toLowerCase() !== fullName(p.head).toLowerCase();
  const r = await gt.json('POST', `${repository(fullName(p.base))}/pulls`, { base: p.into, head: fork ? `${p.head.owner}:${p.branch}` : p.branch, title: p.draft && !/^(wip:|\[wip\])/i.test(p.title) ? `WIP: ${p.title}` : p.title, body: p.body });
  return { number: r.number, url: r.html_url };
}
export const readBody = async (gt: GT, repo: RepoName, number: number): Promise<string> => (await gt.get(pull({ repo: fullName(repo), number }))).body ?? '';
export async function writeBody(gt: GT, repo: RepoName, number: number, body: string): Promise<void> { await gt.json('PATCH', pull({ repo: fullName(repo), number }), { body }); }
