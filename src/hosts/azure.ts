import { AZURE } from '../core/hosts';
import { changeId, comparePatch, countLines } from '../core/patches';
import type { Sighting } from '../core/queue';
import { type Account, fullName, type MergeMethod, type PullRequest, type RepoName } from '../core/types';
import { type ClientOptions, HostError, ifSeen, inTurns, RestClient } from './http';
import type { ChangedFile, Check, Details, LineThread, NewPull, OpenPull, Remark, RemoteState, RepoAccess, Verdict } from './types';

// A repo here is `organization/project/repo`. A token belongs to one organization, so each account does too.
type AZ = RestClient;
const enc = encodeURIComponent;
const WEB = `https://${AZURE}`;
/** Adds the version of the API that a call is written for. */
const v = (path: string, version = '7.1') => `${path}${path.includes('?') ? '&' : '?'}api-version=${version}`;
const orgOf = (az: AZ): string => az.login.split('/')[0];
const branchOf = (ref: string | undefined): string => (ref ?? '').replace(/^refs\/heads\//, '');
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function repository(az: AZ, repo: string): string {
  const [org, project, name] = repo.split('/');
  if (!same(org, orgOf(az))) throw new HostError('This account can\'t see that repo or pull request.', 404);
  return `/${enc(project)}/_apis/git/repositories/${enc(name)}`;
}
const pull = (az: AZ, pr: { repo: string; number: number }) => `${repository(az, pr.repo)}/pullRequests/${pr.number}`;

export function azureClient(token: string, org: string, login: string, opts: ClientOptions, me?: string): AZ {
  return new RestClient({ kind: 'azure', name: 'Azure DevOps', web: WEB, api: `${WEB}/${enc(org)}`, authorization: `Basic ${Buffer.from(`:${token}`).toString('base64')}`, gitUser: 'pat', token, explain, me }, login, opts);
}

function explain(status: number, _method: string, json: any): string {
  const text = String(json?.message ?? '');
  if (status === 401) return 'Azure DevOps did not accept this token. It may have expired, belong to another organization, or lack the "Code (Read & write)" permission.';
  if (status === 404) return 'This account can\'t see that repo or pull request.';
  return text || `Azure DevOps answered with error ${status}.`;
}

/** The login is written as `organization/person`, because the same person is someone else in every organization. */
export async function whoami(token: string, org: string, opts: ClientOptions): Promise<{ id: string; login: string }> {
  const r = await azureClient(token, org, `${org}/sign-in`, opts).get('/_apis/connectionData')
    .catch((e) => { throw e instanceof HostError && e.status === 404 ? new Error(`Azure DevOps has no organization called ${org}, or the token is not for it.`) : e; });
  const u = r?.authenticatedUser;
  if (!u?.id || /^anonymous$/i.test(u.providerDisplayName ?? '')) throw new Error(explain(401, 'GET', {}));
  return { id: `${org.toLowerCase()}:${u.id}`, login: `${org}/${u.properties?.Account?.$value ?? u.providerDisplayName}` };
}

const access = (az: AZ, r: any): Promise<boolean> =>
  // 4 is the right to contribute. If the token may not ask, assume yes: Azure DevOps itself still refuses what isn't allowed.
  az.get(v(`/_apis/security/permissions/2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87/4?tokens=${enc(`repoV2/${r.project.id}/${r.id}`)}`)).then((x) => x?.value?.[0] !== false, () => true);
const hidden = (r: any): boolean => r.project?.visibility !== 'public';

export async function repoAccess(az: AZ, repo: RepoName): Promise<RepoAccess | undefined> {
  const r = await ifSeen((async () => az.get(v(repository(az, fullName(repo)))))(), undefined);
  return r && { canPush: await access(az, r), isPrivate: hidden(r), defaultBranch: branchOf(r.defaultBranch) || 'main' };
}

const STRATEGY: Partial<Record<MergeMethod, string>> = { merge: 'noFastForward', squash: 'squash', rebase: 'rebase', 'rebase-merge': 'rebaseMerge' };
const MERGE_RULE = 'fa4e907d-c16b-4a4c-9dfa-4916e5d171ab';
interface Rule { status: string; configuration: { isBlocking: boolean; isEnabled: boolean; type: { id: string; displayName: string }; settings?: any } }
const ruleName = (r: Rule): string => r.configuration.settings?.displayName || r.configuration.settings?.statusName || r.configuration.type.displayName;
const rulesOf = async (az: AZ, p: any): Promise<Rule[]> =>
  ((await az.get(v(`/${enc(p.repository.project.name)}/_apis/policy/evaluations?artifactId=${enc(`vstfs:///CodeReview/CodeReviewId/${p.repository.project.id}/${p.pullRequestId}`)}`, '7.1-preview.1'))).value as Rule[]).filter((r) => r.configuration?.isEnabled && r.status !== 'notApplicable');
/** The merge strategy rule only limits the choice of method, so it is not something to wait for. */
const pending = (rules: Rule[]) => rules.filter((r) => r.configuration.isBlocking && r.status !== 'approved' && r.configuration.type.id !== MERGE_RULE);

function toSighting(az: AZ, p: any, account: Account, rules: Rule[] | undefined, canMerge: boolean): Sighting & { state: string } {
  const org = orgOf(az), r = p.repository, me = az.me, repo = `${org}/${r.project.name}/${r.name}`;
  const idOf = (u: any) => u && `${account.host}:${org.toLowerCase()}:${u.id}`;
  const open = pending(rules ?? []), builds = (rules ?? []).filter((x) => /build|status/i.test(x.configuration.type.displayName));
  const checks = builds.some((b) => b.status === 'rejected' || b.status === 'broken') ? 'FAILURE' : builds.some((b) => b.status !== 'approved') ? 'PENDING' : builds.length ? 'SUCCESS' : null;
  const limit = rules?.find((x) => x.configuration.type.id === MERGE_RULE && x.configuration.isBlocking)?.configuration.settings;
  const methods = (['merge', 'squash', 'rebase', 'rebase-merge'] as const).filter((m) => !limit || { merge: limit.allowNoFastForward, squash: limit.allowSquash, rebase: limit.allowRebase, 'rebase-merge': limit.allowRebaseMerge }[m]);
  const people: any[] = p.reviewers ?? [], mine = people.find((x) => x.id === me);
  const conflict = p.mergeStatus === 'conflicts', settling = p.mergeStatus === 'queued' || p.mergeStatus === 'notSet' || !p.mergeStatus;
  const fork = p.forkSource?.repository, headOid: string = p.lastMergeSourceCommit?.commitId ?? '';
  const pr: PullRequest = {
    id: `${account.host}:${r.id}:${p.pullRequestId}`, host: account.host, repo, headRepo: fork ? `${org}/${fork.project?.name ?? r.project.name}/${fork.name}` : undefined, number: p.pullRequestId, title: p.title,
    url: `${WEB}/${[org, r.project.name, '_git', r.name, 'pullrequest', String(p.pullRequestId)].map(enc).join('/')}`, isDraft: Boolean(p.isDraft),
    author: { login: p.createdBy?.displayName ?? 'unknown', id: idOf(p.createdBy) }, base: branchOf(p.targetRefName), head: branchOf(p.sourceRefName), headOid,
    mergeable: conflict ? 'CONFLICTING' : settling ? 'UNKNOWN' : 'MERGEABLE',
    mergeState: conflict ? 'DIRTY' : settling ? 'UNKNOWN' : p.mergeStatus !== 'succeeded' || !rules || open.length || !headOid ? 'BLOCKED' : checks && checks !== 'SUCCESS' ? 'UNSTABLE' : 'CLEAN',
    blockedReason: settling ? undefined : !rules ? 'Azure DevOps could not say whether every rule is met' : open.length ? `not met: ${open.map(ruleName).join(', ')}` : p.mergeStatus !== 'succeeded' ? p.mergeFailureMessage || 'Azure DevOps can\'t merge it' : undefined,
    reviewDecision: people.some((x) => x.vote < 0) ? 'CHANGES_REQUESTED' : open.some((x) => /reviewer/i.test(x.configuration.type.displayName)) ? 'REVIEW_REQUIRED' : people.some((x) => x.vote > 0) ? 'APPROVED' : null,
    checks, updatedAt: p.lastMergeSourceCommit?.committer?.date ?? p.creationDate, additions: 0, deletions: 0, changedFiles: 0, usesMergeQueue: false, methods, defaultMethod: methods[0] ?? 'merge',
  };
  return {
    pr, state: p.status === 'active' ? 'OPEN' : p.status === 'completed' ? 'MERGED' : 'CLOSED',
    // Azure DevOps doesn't say which commit a vote was for, so a vote counts for the latest one.
    view: { account, canMerge, requested: Boolean(mine && !mine.vote && !mine.hasDeclined), reviewedOid: mine?.vote ? headOid : undefined },
  };
}
const sight = async (az: AZ, account: Account, p: any, may: Promise<boolean>) => {
  const [rules, canMerge] = await Promise.all([rulesOf(az, p).catch(() => undefined), may]);
  return toSighting(az, p, account, rules, canMerge);
};

export async function findPullRequests(az: AZ, account: Account, linkedRepos: string[]): Promise<{ sightings: Sighting[]; truncated: boolean }> {
  const q = 'searchCriteria.status=active&$top=50';
  const lists = await inTurns([
    ...['creatorId', 'reviewerId'].map((w) => `/_apis/git/pullrequests?${q}&searchCriteria.${w}=${enc(az.me ?? '')}`), ...linkedRepos.map((r) => `${repository(az, r)}/pullrequests?${q}`),
  ], 4, async (path) => (await ifSeen(az.get(v(path)), { value: [] } as any)).value as any[]);
  const found = new Map<number, any>();
  for (const p of lists.flat()) found.set(p.pullRequestId, p);
  const may = new Map<string, Promise<boolean>>();
  const all = await inTurns([...found.values()], 5, (p) => { if (!may.has(p.repository.id)) may.set(p.repository.id, access(az, p.repository)); return sight(az, account, p, may.get(p.repository.id)!); });
  return { sightings: all.map(({ pr, view }) => ({ pr, view })), truncated: lists.some((l) => l.length >= 50) };
}

export async function readPullRequest(az: AZ, account: Account, repo: string, number: number): Promise<Sighting & { state: string }> {
  const p = await az.get(v(pull(az, { repo, number })));
  return sight(az, account, p, access(az, p.repository));
}

/** The API sends no diffs, only the files before and after, so the comparison happens here. These limits keep a huge pull request quick. */
const MOST_FILES = 150, MOST_BYTES = 1_000_000;

interface Entry { path: string; from?: string; status: string; before?: string; after?: string }
function toEntry(c: any): Entry | undefined {
  const kinds = String(c.changeType).split(/,\s*/), item = c.item ?? {};
  if (!item.path || item.isFolder || item.gitObjectType === 'tree' || kinds.includes('sourceRename')) return undefined;
  const status = kinds.includes('add') ? 'added' : kinds.includes('delete') ? 'removed' : kinds.includes('rename') ? 'renamed' : 'modified';
  const path = String(item.path).replace(/^\//, ''), from = (c.originalPath ?? c.sourceServerItem)?.replace(/^\//, '');
  return { path, from: status === 'renamed' ? from : undefined, status, before: status === 'added' ? undefined : item.originalObjectId ?? (status === 'removed' ? item.objectId : undefined), after: status === 'removed' ? undefined : item.objectId };
}

async function compare(az: AZ, at: string, e: Entry): Promise<ChangedFile> {
  const file = { path: e.path, previousPath: e.from, status: e.status, additions: 0, deletions: 0, binary: false, blob: changeId(e.status, e.path, e.before ?? '', e.after ?? '') };
  if (e.before === e.after) return file;
  // Without the version before, a comparison would show the whole file as new.
  if (e.status !== 'added' && !e.before) return { ...file, tooLarge: true };
  const read = async (id: string | undefined) => (id ? Buffer.from(await az.bytes(v(`${at}/blobs/${id}?$format=octetstream`))) : Buffer.alloc(0));
  try {
    const [a, b] = await Promise.all([read(e.before), read(e.after)]);
    if ([a, b].some((x) => x.subarray(0, 8000).includes(0))) return { ...file, binary: true };
    if (a.length + b.length > MOST_BYTES) return { ...file, tooLarge: true };
    const patch = comparePatch(a.toString('utf8'), b.toString('utf8'));
    return { ...file, patch, ...countLines(patch ?? '') };
  } catch (err) { if (err instanceof HostError && err.status === 429) throw err; return { ...file, tooLarge: true }; }
}
async function compareAll(az: AZ, at: string, changes: any[]): Promise<ChangedFile[]> {
  const entries = changes.flatMap((c) => toEntry(c) ?? []);
  return [...await inTurns(entries.slice(0, MOST_FILES), 8, (e) => compare(az, at, e)), ...entries.slice(MOST_FILES).map((e): ChangedFile => ({ path: e.path, previousPath: e.from, status: e.status, additions: 0, deletions: 0, binary: false, tooLarge: true, blob: changeId(e.path, e.after ?? '') }))];
}

const STATUS: Record<string, Check['state']> = { succeeded: 'passed', failed: 'failed', error: 'failed', notApplicable: 'skipped' };
const RULE: Record<string, Check['state']> = { approved: 'passed', rejected: 'failed', broken: 'failed' };
const VOTE: Record<string, string> = { 10: 'approved', 5: 'approved', '-5': 'requested changes', '-10': 'requested changes' };

export async function readDetails(az: AZ, pr: PullRequest): Promise<Details> {
  const at = pull(az, pr), repo = repository(az, pr.repo);
  const [p, rounds, talk, commits, statuses] = await Promise.all([az.get(v(at)), az.get(v(`${at}/iterations`)), az.get(v(`${at}/threads`)), az.get(v(`${at}/commits?$top=100`)), ifSeen(az.get(v(`${at}/statuses`)), { value: [] } as any)]);
  const last = rounds.value[rounds.value.length - 1];
  const [changes, rules] = await Promise.all([last ? az.get(v(`${at}/iterations/${last.id}/changes?$top=2000&$compareTo=0`)) : { changeEntries: [] }, rulesOf(az, p).catch(() => [] as Rule[])]);
  const files = await compareAll(az, repo, changes.changeEntries ?? []);
  const remarks: Remark[] = [], threads: LineThread[] = [];
  for (const t of talk.value) {
    if (t.isDeleted) continue;
    const url = `${pr.url}?discussionId=${t.id}`;
    const vote = VOTE[t.properties?.CodeReviewVoteResult?.$value];
    if (vote) { const c = t.comments?.[0]; remarks.push({ author: c?.author?.displayName ?? 'unknown', body: '', at: t.publishedDate, url: pr.url, kind: vote }); continue; }
    const said = (t.comments ?? []).filter((c: any) => c.commentType !== 'system' && !c.isDeleted && c.content).map((c: any) => ({ author: c.author?.displayName ?? 'unknown', body: c.content, at: c.publishedDate, url }));
    if (!said.length) continue;
    const where = t.threadContext;
    if (!where?.filePath) { remarks.push(...said.map((s: any) => ({ ...s, kind: 'commented' }))); continue; }
    const path = String(where.filePath).replace(/^\//, ''), right = where.rightFileEnd ?? where.rightFileStart, line: number | undefined = (right ?? where.leftFileEnd ?? where.leftFileStart)?.line;
    const resolved = ['fixed', 'closed', 'wontFix', 'byDesign'].includes(t.status), outdated = (t.pullRequestThreadContext?.iterationContext?.secondComparingIteration ?? last?.id) < last?.id;
    threads.push({ path, line, side: right ? 'RIGHT' : 'LEFT', resolved, outdated, comments: said });
    remarks.push(...said.map((s: any) => ({ ...s, kind: `commented on a line${resolved ? ' (resolved)' : outdated ? ' (outdated)' : ''}`, where: line ? `${path}:${line}` : path })));
  }
  const latest = new Map<string, any>();
  for (const s of [...statuses.value].sort((a, b) => a.id - b.id)) latest.set([s.context?.genre, s.context?.name].filter(Boolean).join('/'), s);
  const web = pr.url.replace(/\/pullrequest\/\d+$/, '');
  return {
    body: p.description ?? '', createdAt: p.creationDate, mergeBase: last?.commonRefCommit?.commitId ?? p.lastMergeTargetCommit?.commitId ?? pr.base, files, filesTruncated: Boolean(changes.nextSkip), filesUrl: `${pr.url}?_a=files`,
    commits: commits.value.map((c: any) => { const [subject, ...rest] = String(c.comment ?? '').split('\n'); return { oid: c.commitId, subject, body: rest.join('\n').trim(), author: c.author?.name ?? 'unknown', at: c.author?.date, checks: null, url: `${web}/commit/${c.commitId}` }; }).reverse(),
    commitsTruncated: commits.value.length >= 100,
    checks: [...[...latest].map(([name, s]): Check => ({ name, state: STATUS[s.state] ?? 'running', required: false, url: s.targetUrl || undefined })), ...rules.map((r): Check => ({ name: `Rule: ${ruleName(r)}`, state: RULE[r.status] ?? 'running', required: r.configuration.isBlocking }))],
    checksTruncated: false, threads, remarks: remarks.sort((a, b) => a.at.localeCompare(b.at)), remarksTruncated: false,
  };
}

export async function readCommit(az: AZ, pr: PullRequest, oid: string): Promise<{ files: ChangedFile[]; truncated: boolean }> {
  const repo = repository(az, pr.headRepo ?? pr.repo), { changes = [] } = await az.get(v(`${repo}/commits/${enc(oid)}/changes?top=500`));
  return { files: await compareAll(az, repo, changes), truncated: changes.length >= 500 };
}
export const readFile = async (az: AZ, repo: string, path: string, oid: string): Promise<Uint8Array> =>
  az.bytes(v(`${repository(az, repo)}/items?path=${enc(`/${path}`)}&versionDescriptor.versionType=commit&versionDescriptor.version=${enc(oid)}&$format=octetStream`));

/** Votes on the pull request as it stands, not on a commit. The caller checks right before that nobody pushed. */
export async function submitReview(az: AZ, pr: PullRequest, _oid: string, verdict: Verdict, body: string): Promise<void> {
  // 10 is "approved" and -5 is "waiting for the author", which is what Azure DevOps has for requesting changes.
  await az.json('PUT', v(`${pull(az, pr)}/reviewers/${enc(az.me ?? '')}`), { id: az.me, vote: verdict === 'APPROVE' ? 10 : -5 });
  if (body) await addComment(az, pr, body).catch((e) => { throw new Error(`${verdict === 'APPROVE' ? 'Approved' : 'Changes requested'}, but your comment was not sent. ${(e as Error).message}`); });
}
export async function addComment(az: AZ, pr: PullRequest, body: string): Promise<void> {
  await az.json('POST', v(`${pull(az, pr)}/threads`), { comments: [{ parentCommentId: 0, content: body, commentType: 'text' }], status: 'active' });
}

/** Completes exactly `oid`: Azure DevOps refuses if the branch has moved on. Never asks it to skip a rule. */
export async function merge(az: AZ, pr: PullRequest, oid: string, method: MergeMethod): Promise<void> {
  const at = v(pull(az, pr));
  let p = await az.json('PATCH', at, { status: 'completed', lastMergeSourceCommit: { commitId: oid }, completionOptions: { mergeStrategy: STRATEGY[method], bypassPolicy: false, deleteSourceBranch: false, transitionWorkItems: false } })
    .catch(async (e) => {
      if (!(e instanceof HostError) || e.status !== 409) throw e;
      if ((await az.get(at)).lastMergeSourceCommit?.commitId !== oid) throw e;
      throw new Error(`Not merged: ${e.message}`);
    });
  // The merge itself happens in the background.
  for (let i = 0; i < 20 && p.status !== 'completed'; i++) {
    if (['conflicts', 'rejectedByPolicy', 'failure'].includes(p.mergeStatus)) throw new Error(`Not merged: ${p.mergeFailureMessage || (p.mergeStatus === 'conflicts' ? 'it conflicts with the base branch.' : 'a rule of the repo is not met.')}`);
    await new Promise((r) => setTimeout(r, 1500));
    p = await az.get(at);
  }
  if (p.status !== 'completed') throw new Error('Azure DevOps accepted the merge but has not finished it yet. Refresh in a moment.');
}

export async function readRemoteState(az: AZ, base: RepoName, head: RepoName, branches: string[]): Promise<RemoteState> {
  const read = (r: RepoName) => az.get(v(repository(az, fullName(r)))).catch((e) => { throw e instanceof HostError && e.status === 404 ? new Error(`This account can't see ${fullName(r)}.`) : e; });
  const fork = !same(fullName(base), fullName(head));
  const [b, h] = await Promise.all([read(base), fork ? read(head) : undefined]);
  const at = repository(az, fullName(base)), headId = (h ?? b).id;
  const [recent, own, exist] = await Promise.all([
    az.get(v(`${at}/pullrequests?searchCriteria.status=active&$top=50`)),
    inTurns(branches, 5, async (x) => (await az.get(v(`${at}/pullrequests?searchCriteria.status=all&$top=20&searchCriteria.sourceRefName=${enc(`refs/heads/${x}`)}`))).value as any[]),
    inTurns(branches, 5, async (x) => (await az.get(v(`${repository(az, fullName(head))}/refs?filter=${enc(`heads/${x}`)}`))).value.some((r: any) => r.name === `refs/heads/${x}`)),
  ]);
  const pulls = new Map<number, OpenPull>([...recent.value, ...own.flat()].filter((p: any) => p.status === 'active' || p.status === 'completed').map((p: any) => [p.pullRequestId, {
    number: p.pullRequestId, url: `${WEB}/${[...base.owner.split('/'), '_git', base.name, 'pullrequest', String(p.pullRequestId)].map(enc).join('/')}`, head: branchOf(p.sourceRefName),
    headOwner: (p.forkSource?.repository?.id ?? b.id) === headId ? head.owner : '', headOid: p.lastMergeSourceCommit?.commitId ?? '', merged: p.status === 'completed',
  }]));
  return { defaultBranch: branchOf(b.defaultBranch) || 'main', isPrivate: hidden(b), pulls: [...pulls.values()], pushed: new Set(branches.filter((_, i) => exist[i])) };
}

const LONGEST = 4000;
const fits = (body: string) => { if (body.length > LONGEST) throw new Error(`Azure DevOps allows ${LONGEST} characters in a description, and this one has ${body.length}.`); return body; };
export async function createPull(az: AZ, p: NewPull): Promise<{ number: number; url: string }> {
  const fork = !same(fullName(p.base), fullName(p.head)) ? await az.get(v(repository(az, fullName(p.head)))) : undefined;
  const r = await az.json('POST', v(`${repository(az, fullName(p.base))}/pullrequests`), {
    title: p.title, description: fits(p.body), isDraft: p.draft, sourceRefName: `refs/heads/${p.branch}`, targetRefName: `refs/heads/${p.into}`, ...(fork ? { forkSource: { repository: { id: fork.id } } } : {}),
  });
  return { number: r.pullRequestId, url: `${WEB}/${[...p.base.owner.split('/'), '_git', p.base.name, 'pullrequest', String(r.pullRequestId)].map(enc).join('/')}` };
}
export const readBody = async (az: AZ, repo: RepoName, number: number): Promise<string> => (await az.get(v(pull(az, { repo: fullName(repo), number })))).description ?? '';
export async function writeBody(az: AZ, repo: RepoName, number: number, body: string): Promise<void> { await az.json('PATCH', v(pull(az, { repo: fullName(repo), number })), { description: fits(body) }); }
