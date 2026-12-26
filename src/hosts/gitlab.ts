import { hostName } from '../core/hosts';
import { changeId, countLines } from '../core/patches';
import type { Sighting } from '../core/queue';
import { type Account, fullName, type MergeMethod, type PullRequest, type RepoName } from '../core/types';
import { type ClientOptions, HostError, ifSeen, inTurns, RestClient } from './http';
import type { ChangedFile, Check, Details, LineThread, NewPull, OpenPull, Remark, RemoteState, RepoAccess, Verdict } from './types';

type GL = RestClient;
const enc = encodeURIComponent;
const project = (repo: string) => `/projects/${enc(repo)}`;
const mr = (pr: { repo: string; number: number }) => `${project(pr.repo)}/merge_requests/${pr.number}`;

/** `web` is the server's own address, such as https://gitlab.com. */
export function gitlabClient(token: string, web: string, login: string, opts: ClientOptions): GL {
  return new RestClient({ kind: 'gitlab', name: hostName(new URL(web).hostname), web, api: `${web}/api/v4`, authorization: `Bearer ${token}`, gitUser: 'oauth2', token, explain }, login, opts);
}

function explain(status: number, method: string, json: any, name: string): string {
  const m = json?.error_description ?? json?.message ?? json?.error;
  const text = typeof m === 'string' ? m : Array.isArray(m) ? m.join(' ') : m ? Object.entries(m).map(([k, v]) => `${k} ${([] as unknown[]).concat(v).join(', ')}`).join('. ') : '';
  if (/insufficient_scope|higher privileges/i.test(`${json?.error} ${text}`)) return `This ${name} token is missing a permission. PRConvoy needs one with the "api" scope.`;
  // GitLab also answers 401 when a signed-in account isn't allowed to approve or merge.
  if (status === 401) return method === 'GET' ? `${name} no longer accepts this token. It may have expired, so add a new one.` : `${name} did not allow this. The account may not have the right to do it, or the token has expired.`;
  if (status === 404) return 'This account can\'t see that repo or pull request.';
  if (status === 405) return `${name} says it can't be merged right now.`;
  return text || `${name} answered with error ${status}.`;
}

export async function whoami(token: string, web: string, opts: ClientOptions): Promise<{ id: string; login: string }> {
  const u = await gitlabClient(token, web, 'sign-in', opts).get('/user');
  if (!u?.id || !u.username) throw new Error(`${new URL(web).hostname} doesn't answer like a GitLab server.`);
  return { id: String(u.id), login: u.username };
}

/** Reads page after page, up to `max` pages of 100. */
async function pages(gl: GL, path: string, max: number): Promise<{ list: any[]; truncated: boolean }> {
  const list: any[] = [];
  for (let page = 1; page <= max; page++) {
    const res = await gl.send('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    list.push(...await res.json() as any[]);
    if (!res.headers.get('x-next-page')) return { list, truncated: false };
  }
  return { list, truncated: true };
}

export async function repoAccess(gl: GL, repo: RepoName): Promise<RepoAccess | undefined> {
  const p = await ifSeen(gl.get(project(fullName(repo))), undefined);
  if (!p) return undefined;
  const level = Math.max(p.permissions?.project_access?.access_level ?? 0, p.permissions?.group_access?.access_level ?? 0);
  return { canPush: level >= 30, isPrivate: p.visibility !== 'public', defaultBranch: p.default_branch ?? 'main' };
}

const PIPELINE: Record<string, string> = { success: 'SUCCESS', failed: 'FAILURE', canceled: 'FAILURE', skipped: '', manual: '' };
const STATE: Record<string, string> = { opened: 'OPEN', locked: 'OPEN', merged: 'MERGED', closed: 'CLOSED' };
const SETTLING = new Set(['unchecked', 'checking', 'preparing', 'approvals_syncing']);
const REASON: Record<string, string> = {
  ci_must_pass: 'checks must pass first', ci_still_running: 'checks running', discussions_not_resolved: 'unresolved conversations', merge_request_blocked: 'blocked by another pull request',
  status_checks_must_pass: 'outside checks must pass first', security_policy_violations: 'a security policy is not met', security_policy_pipeline_check: 'a security policy needs passing checks',
  jira_association_missing: 'it must mention a Jira issue', locked_paths: 'it changes locked files', locked_lfs_files: 'it changes locked files', merge_time: 'it may not be merged until later',
  title_regex: 'its title doesn\'t follow the repo\'s rule', commits_status: 'its branch is missing or has no commits',
};

/** The project settings decide how a merge request may be merged. */
function methodsOf(p: any, m: any): { methods: MergeMethod[]; defaultMethod: MergeMethod } {
  const ff = p.merge_method === 'ff';
  const plain: MergeMethod = ff ? 'ff' : 'merge', squash: MergeMethod = ff ? 'squash-ff' : 'squash';
  if (p.squash_option === 'always') return { methods: [squash], defaultMethod: squash };
  if (p.squash_option === 'never') return { methods: [plain], defaultMethod: plain };
  return { methods: [plain, squash], defaultMethod: m.squash ? squash : plain };
}

async function sight(gl: GL, account: Account, repo: string, number: number, projects = new Map<string, Promise<any>>()): Promise<Sighting & { state: string }> {
  if (!projects.has(repo)) projects.set(repo, gl.get(project(repo)));
  const at = mr({ repo, number });
  const [p, m, approvals, reviewers] = await Promise.all([projects.get(repo)!, gl.get(at), ifSeen(gl.get(`${at}/approvals`), {} as any), ifSeen(gl.get<any[]>(`${at}/reviewers`), [] as any[])]);
  const status: string = m.detailed_merge_status ?? '';
  const pipeline: string | undefined = m.head_pipeline?.status;
  const checks = pipeline ? PIPELINE[pipeline] ?? 'PENDING' : '';
  const settling = SETTLING.has(status) || m.state === 'locked';
  const pr: PullRequest = {
    id: `${account.host}:mr:${m.id}`, host: account.host, repo: p.path_with_namespace, number: m.iid, title: m.title, url: m.web_url, isDraft: Boolean(m.draft),
    author: { login: m.author?.username ?? 'ghost', id: m.author && `${account.host}:${m.author.id}` }, base: m.target_branch, head: m.source_branch, headOid: m.sha ?? '',
    mergeable: status === 'conflict' ? 'CONFLICTING' : settling ? 'UNKNOWN' : 'MERGEABLE',
    mergeState: status === 'conflict' ? 'DIRTY' : settling ? 'UNKNOWN' : status === 'need_rebase' ? 'BEHIND' : status !== 'mergeable' ? 'BLOCKED' : checks && checks !== 'SUCCESS' ? 'UNSTABLE' : 'CLEAN',
    blockedReason: REASON[status],
    reviewDecision: status === 'requested_changes' ? 'CHANGES_REQUESTED' : status === 'not_approved' || approvals.approvals_left > 0 ? 'REVIEW_REQUIRED' : approvals.approved_by?.length ? 'APPROVED' : null,
    checks: checks || null, updatedAt: m.updated_at, additions: 0, deletions: 0, changedFiles: parseInt(m.changes_count ?? '0', 10) || 0,
    usesMergeQueue: Boolean(p.merge_trains_enabled), ...methodsOf(p, m),
  };
  const mine = `${account.host}:`;
  const review = reviewers.find((r) => mine + r.user?.id === account.id)?.state as string | undefined;
  const approved = (approvals.approved_by ?? []).some((a: any) => mine + a.user?.id === account.id);
  const done = approved || ['approved', 'reviewed', 'requested_changes'].includes(review ?? '');
  return {
    pr, state: STATE[m.state] ?? 'CLOSED',
    // GitLab doesn't say which commit a review was for, so a finished review counts for the latest one.
    view: { account, canMerge: Boolean(m.user?.can_merge), requested: review !== undefined && !done, reviewedOid: done ? pr.headOid : undefined },
  };
}

export async function findPullRequests(gl: GL, account: Account, linkedRepos: string[]): Promise<{ sightings: Sighting[]; truncated: boolean }> {
  const q = 'state=opened&order_by=updated_at&per_page=50';
  const everywhere = [`scope=all&reviewer_id=${account.id.slice(account.host.length + 1)}`, 'scope=created_by_me', 'scope=assigned_to_me'].map((s) => `/merge_requests?${q}&non_archived=true&${s}`);
  const lists = await inTurns([...everywhere, ...linkedRepos.map((r) => `${project(r)}/merge_requests?${q}`)], 4, (path) => ifSeen(gl.get<any[]>(path), [] as any[]));
  const found = new Map<string, { repo: string; number: number }>();
  for (const m of lists.flat()) found.set(String(m.id), { repo: String(m.references.full).replace(/!\d+$/, ''), number: m.iid });
  const projects = new Map<string, Promise<any>>();
  const all = await inTurns([...found.values()], 6, (m) => ifSeen(sight(gl, account, m.repo, m.number, projects), undefined));
  return { sightings: all.filter((s) => s !== undefined && s.state === 'OPEN').map((s) => ({ pr: s!.pr, view: s!.view })), truncated: lists.some((l) => l.length >= 50) };
}

export const readPullRequest = (gl: GL, account: Account, repo: string, number: number): Promise<Sighting & { state: string }> => sight(gl, account, repo, number);

function toFile(f: any): ChangedFile {
  const text = String(f.diff ?? '');
  const patch = /^@@ /m.test(text) ? text.replace(/\n$/, '') : undefined;
  const status = f.new_file ? 'added' : f.deleted_file ? 'removed' : f.renamed_file ? 'renamed' : 'modified';
  const large = Boolean(f.too_large || f.collapsed);
  return {
    path: f.new_path, previousPath: f.renamed_file ? f.old_path : undefined, status, ...countLines(patch ?? ''),
    binary: patch === undefined && !large && status !== 'renamed', tooLarge: patch === undefined && large, patch, blob: changeId(status, f.new_path, text),
  };
}

const JOB: Record<string, Check['state']> = { success: 'passed', failed: 'failed', canceled: 'failed', skipped: 'skipped', manual: 'skipped' };

export async function readDetails(gl: GL, pr: PullRequest): Promise<Details> {
  const at = mr(pr);
  const [m, p, diffs, commits, talks] = await Promise.all([gl.get(at), gl.get(project(pr.repo)), pages(gl, `${at}/diffs`, 5), pages(gl, `${at}/commits`, 1), pages(gl, `${at}/discussions`, 10)]);
  const pipe = m.head_pipeline;
  let jobs = { list: [] as any[], truncated: false };
  if (pipe) {
    const none = { list: [] as any[], truncated: false };
    jobs = await ifSeen(pages(gl, `/projects/${pipe.project_id}/pipelines/${pipe.id}/jobs`, 1), none);
    // Checks reported by an outside service have no jobs.
    if (!jobs.list.length) jobs = await ifSeen(pages(gl, `/projects/${pipe.project_id}/repository/commits/${pipe.sha}/statuses`, 1), none);
  }
  const remarks: Remark[] = [], threads: LineThread[] = [];
  for (const d of talks.list) {
    const notes = d.notes.filter((n: any) => !n.system);
    const url = (n: any) => `${pr.url}#note_${n.id}`;
    const say = (n: any) => ({ author: n.author?.username ?? 'ghost', body: String(n.body ?? ''), at: n.created_at, url: url(n) });
    for (const n of d.notes) if (n.system && /^(approved this merge request|requested changes)/i.test(n.body)) remarks.push({ ...say(n), body: '', kind: /^approved/i.test(n.body) ? 'approved' : 'requested changes' });
    const pos = notes[0]?.position;
    if (!pos) { remarks.push(...notes.map((n: any) => ({ ...say(n), kind: 'commented' }))); continue; }
    const line = pos.new_line ?? pos.old_line ?? undefined, path = pos.new_path ?? pos.old_path;
    const resolved = Boolean(notes[0].resolved), outdated = pos.head_sha !== m.diff_refs?.head_sha;
    threads.push({ path, line, side: pos.new_line ? 'RIGHT' : 'LEFT', resolved, outdated, comments: notes.map(say) });
    remarks.push(...notes.map((n: any) => ({ ...say(n), kind: `commented on a line${resolved ? ' (resolved)' : outdated ? ' (outdated)' : ''}`, where: line ? `${path}:${line}` : path })));
  }
  return {
    body: m.description ?? '', createdAt: m.created_at, mergeBase: m.diff_refs?.base_sha ?? pr.base,
    files: diffs.list.map(toFile), filesTruncated: diffs.truncated || /\+$/.test(m.changes_count ?? ''), filesUrl: `${pr.url}/diffs`,
    commits: commits.list.map((c) => ({ oid: c.id, subject: c.title, body: String(c.message ?? '').split('\n').slice(1).join('\n').trim(), author: c.author_name, at: c.committed_date, checks: null, url: c.web_url })).reverse(), commitsTruncated: commits.truncated,
    checks: jobs.list.map((j) => ({ name: j.name, state: JOB[j.status] ?? 'running', required: Boolean(p.only_allow_merge_if_pipeline_succeeds) && !j.allow_failure, url: j.web_url ?? j.target_url ?? undefined })), checksTruncated: jobs.truncated,
    threads, remarks: remarks.sort((a, b) => a.at.localeCompare(b.at)), remarksTruncated: talks.truncated,
  };
}

export async function readCommit(gl: GL, pr: PullRequest, oid: string): Promise<{ files: ChangedFile[]; truncated: boolean }> {
  const { list, truncated } = await pages(gl, `${project(pr.repo)}/repository/commits/${enc(oid)}/diff`, 5);
  return { files: list.map(toFile), truncated };
}
export const readFile = (gl: GL, repo: string, path: string, oid: string): Promise<Uint8Array> => gl.bytes(`${project(repo)}/repository/files/${enc(path)}/raw?ref=${enc(oid)}`);

/** Approves exactly `oid`: GitLab refuses if the branch has moved on. */
export async function submitReview(gl: GL, pr: PullRequest, oid: string, verdict: Verdict, body: string): Promise<void> {
  if (verdict === 'APPROVE') await gl.json('POST', `${mr(pr)}/approve`, { sha: oid });
  else {
    // Requesting changes exists only in GitLab's GraphQL API, which sits beside the REST one.
    const r = await gl.graphql<any>('mutation($p:ID!,$i:String!){mergeRequestRequestChanges(input:{projectPath:$p,iid:$i}){errors}}', { p: pr.repo, i: String(pr.number) });
    const errors: string[] = r.mergeRequestRequestChanges?.errors ?? ['GitLab did not allow this.'];
    if (errors.length) throw new Error(errors.join(' '));
  }
  if (body) await addComment(gl, pr, body).catch((e) => { throw new Error(`${verdict === 'APPROVE' ? 'Approved' : 'Changes requested'}, but your comment was not sent. ${(e as Error).message}`); });
}
export async function addComment(gl: GL, pr: PullRequest, body: string): Promise<void> { await gl.json('POST', `${mr(pr)}/notes`, { body }); }

/** Merges exactly `oid`: GitLab refuses if the branch has moved on. */
export async function merge(gl: GL, pr: PullRequest, oid: string, method: MergeMethod): Promise<void> {
  const r = await gl.json('PUT', `${mr(pr)}/merge`, { sha: oid, squash: method.startsWith('squash') });
  if (r?.state !== 'merged') throw new Error(r?.merge_error ? `Not merged: ${r.merge_error}` : 'GitLab accepted the merge but has not finished it yet. Refresh in a moment.');
}

export async function readRemoteState(gl: GL, base: RepoName, head: RepoName, branches: string[]): Promise<RemoteState> {
  const read = (r: RepoName) => gl.get(project(fullName(r))).catch((e) => { throw e instanceof HostError && e.status === 404 ? new Error(`This account can't see ${fullName(r)}.`) : e; });
  const same = fullName(base).toLowerCase() === fullName(head).toLowerCase();
  const [b, h] = await Promise.all([read(base), same ? undefined : read(head)]);
  const headId = (h ?? b).id, list = `${project(fullName(base))}/merge_requests`;
  const [recent, perBranch, exist] = await Promise.all([
    gl.get<any[]>(`${list}?state=opened&order_by=updated_at&per_page=50`),
    inTurns(branches, 5, (x) => gl.get<any[]>(`${list}?state=all&source_branch=${enc(x)}&per_page=20`)),
    inTurns(branches, 5, async (x) => Boolean(await ifSeen(gl.get(`/projects/${headId}/repository/branches/${enc(x)}`), undefined))),
  ]);
  const pulls = new Map<number, OpenPull>([...recent, ...perBranch.flat()].filter((m) => ['opened', 'locked', 'merged'].includes(m.state))
    .map((m) => [m.iid, { number: m.iid, url: m.web_url, head: m.source_branch, headOwner: m.source_project_id === headId ? head.owner : '', headOid: m.sha ?? '', merged: m.state === 'merged' }]));
  return { defaultBranch: b.default_branch ?? 'main', isPrivate: b.visibility !== 'public', pulls: [...pulls.values()], pushed: new Set(branches.filter((_, i) => exist[i])) };
}

export async function createPull(gl: GL, p: NewPull): Promise<{ number: number; url: string }> {
  const fork = fullName(p.base).toLowerCase() !== fullName(p.head).toLowerCase();
  const target = fork ? (await gl.get(project(fullName(p.base)))).id : undefined;
  const m = await gl.json('POST', `${project(fullName(p.head))}/merge_requests`, {
    source_branch: p.branch, target_branch: p.into, title: p.draft && !/^draft:/i.test(p.title) ? `Draft: ${p.title}` : p.title, description: p.body, ...(fork ? { target_project_id: target } : {}),
  });
  return { number: m.iid, url: m.web_url };
}
export const readBody = async (gl: GL, repo: RepoName, number: number): Promise<string> => (await gl.get(mr({ repo: fullName(repo), number }))).description ?? '';
export async function writeBody(gl: GL, repo: RepoName, number: number, body: string): Promise<void> { await gl.json('PUT', mr({ repo: fullName(repo), number }), { description: body }); }

