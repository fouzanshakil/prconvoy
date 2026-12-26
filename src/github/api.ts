import type { Account, MergeMethod, PullRequest, RepoName, View } from '../core/types';
import { fullName } from '../core/types';
import type { Sighting } from '../core/queue';
import { inTurns } from '../hosts/http';
import type { ChangedFile, Check, Details, NewPull, OpenPull, Remark, RemoteState, RepoAccess, Verdict } from '../hosts/types';
import { type GitHubClient, TooMuchError } from './client';

const repoPath = (r: Pick<RepoName, 'owner' | 'name'>) => `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}`;

/** What this account may do in a repo, or undefined when it can't see it. */
export async function repoAccess(gh: GitHubClient, repo: RepoName): Promise<RepoAccess | undefined> {
  try {
    const r = await gh.rest<any>('GET', repoPath(repo));
    return { canPush: Boolean(r.permissions?.push), isPrivate: Boolean(r.private), defaultBranch: r.default_branch };
  } catch (e) {
    if ((e as { status?: number }).status === 404) return undefined;
    throw e;
  }
}

const PR_FIELDS = `
  id number title url isDraft state author{login ... on User{databaseId}}
  baseRefName headRefName headRefOid mergeable mergeStateStatus reviewDecision updatedAt
  additions deletions changedFiles isMergeQueueEnabled
  viewerLatestReview{state commit{oid}}
  repository{nameWithOwner viewerPermission mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod}
  commits(last:1){nodes{commit{statusCheckRollup{state}}}}`;

function toSighting(n: any, account: Account, requested: boolean): Sighting {
  const r = n.repository;
  const methods: MergeMethod[] = [...(r.mergeCommitAllowed ? ['merge' as const] : []), ...(r.squashMergeAllowed ? ['squash' as const] : []), ...(r.rebaseMergeAllowed ? ['rebase' as const] : [])];
  const preferred = String(r.viewerDefaultMergeMethod ?? '').toLowerCase() as MergeMethod;
  const pr: PullRequest = {
    id: n.id, host: account.host, repo: r.nameWithOwner, number: n.number, title: n.title, url: n.url, isDraft: n.isDraft,
    author: { login: n.author?.login ?? 'ghost', id: n.author?.databaseId && `${account.host}:${n.author.databaseId}` }, base: n.baseRefName, head: n.headRefName, headOid: n.headRefOid,
    mergeable: n.mergeable, mergeState: n.mergeStateStatus, reviewDecision: n.reviewDecision ?? null,
    checks: n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null, updatedAt: n.updatedAt,
    additions: n.additions, deletions: n.deletions, changedFiles: n.changedFiles, usesMergeQueue: Boolean(n.isMergeQueueEnabled),
    methods, defaultMethod: methods.includes(preferred) ? preferred : methods[0] ?? 'merge',
  };
  const view: View = {
    account, requested, canMerge: ['WRITE', 'MAINTAIN', 'ADMIN'].includes(r.viewerPermission),
    reviewedOid: n.viewerLatestReview?.commit?.oid, reviewState: n.viewerLatestReview?.state,
  };
  return { pr, view };
}

/** Open pull requests that involve this account, plus every open one in the repos linked to it. */
export async function findPullRequests(gh: GitHubClient, account: Account, linkedRepos: string[]): Promise<{ sightings: Sighting[]; truncated: boolean }> {
  const open = 'is:pr is:open archived:false sort:updated-desc';
  const searches = [`${open} review-requested:@me`, `${open} author:@me`, `${open} reviewed-by:@me`, `${open} assignee:@me`];
  // GitHub limits the length of a search, so linked repos go in small groups.
  for (let i = 0; i < linkedRepos.length; i += 5) searches.push(`${open} ${linkedRepos.slice(i, i + 5).map((r) => `repo:${r}`).join(' ')}`);
  // The searches ask only for ids, since the full details of many pull requests at once are more than GitHub allows.
  const results = await Promise.all(searches.map((q) => gh.graphql<any>('query($q:String!){search(type:ISSUE,first:50,query:$q){issueCount nodes{... on PullRequest{id}}}}', { q })));
  const idsOf = (r: any): string[] => (r.search?.nodes ?? []).flatMap((n: any) => n?.id ?? []);
  const requested = new Set(idsOf(results[0]));
  const ids = [...new Set(results.flatMap(idsOf))];
  const batches = Array.from({ length: Math.ceil(ids.length / 10) }, (_, i) => ids.slice(i * 10, i * 10 + 10));
  const nodes = (await inTurns(batches, 4, (b) => readNodes(gh, b))).flat();
  return {
    // The search can lag behind a merge, so closed ones are dropped here.
    sightings: nodes.filter((n) => n?.repository && n.state === 'OPEN').map((n) => toSighting(n, account, requested.has(n.id))),
    truncated: results.some((r) => r.search?.issueCount > 50),
  };
}

/** Full details of these pull requests, in smaller and smaller groups if GitHub says it is too much. */
async function readNodes(gh: GitHubClient, ids: string[]): Promise<any[]> {
  try { return (await gh.graphql<any>(`query($ids:[ID!]!){nodes(ids:$ids){... on PullRequest{${PR_FIELDS}}}}`, { ids })).nodes; }
  catch (e) {
    if (!(e instanceof TooMuchError) || ids.length === 1) throw e;
    const half = Math.ceil(ids.length / 2);
    return [...await readNodes(gh, ids.slice(0, half)), ...await readNodes(gh, ids.slice(half))];
  }
}

const split = (repo: string) => { const [owner, name] = repo.split('/'); return { owner, name }; };

/** The pull request as it is right now. */
export async function readPullRequest(gh: GitHubClient, account: Account, repo: string, number: number): Promise<Sighting & { state: string }> {
  const d = await gh.graphql<any>(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${PR_FIELDS}}}}`, { owner: split(repo).owner, name: split(repo).name, number });
  const n = d.repository?.pullRequest;
  if (!n) throw new Error('This account can\'t see that pull request any more.');
  return { ...toSighting(n, account, false), state: n.state };
}

export async function readDetails(gh: GitHubClient, pr: PullRequest): Promise<Details> {
  const repo = split(pr.repo);
  const pages = Math.min(5, Math.max(1, Math.ceil(pr.changedFiles / 100)));
  const [d, compare, ...files] = await Promise.all([
    gh.graphql<any>(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
      body baseRefOid createdAt
      history:commits(last:100){totalCount nodes{commit{oid messageHeadline messageBody committedDate url author{name user{login}} statusCheckRollup{state}}}}
      comments(last:50){totalCount nodes{author{login} body createdAt url}}
      reviews(last:50){totalCount nodes{author{login} state body submittedAt url}}
      reviewThreads(last:50){totalCount nodes{path line diffSide isResolved isOutdated comments(first:20){nodes{author{login} body createdAt url}}}}
      commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){totalCount nodes{__typename
        ... on CheckRun{name status conclusion detailsUrl isRequired(pullRequestNumber:$number)}
        ... on StatusContext{context state targetUrl isRequired(pullRequestNumber:$number)}}}}}}}
    }}}`, { owner: repo.owner, name: repo.name, number: pr.number }),
    gh.rest<any>('GET', `${repoPath(repo)}/compare/${encodeURIComponent(pr.base)}...${pr.headOid}?per_page=1&page=2`),
    ...Array.from({ length: pages }, (_, i) => gh.rest<any[]>('GET', `${repoPath(repo)}/pulls/${pr.number}/files?per_page=100&page=${i + 1}`)),
  ]);
  const p = d.repository.pullRequest;
  const contexts = p.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
  const remarks: Remark[] = [
    ...p.comments.nodes.map((c: any) => ({ author: c.author?.login ?? 'ghost', body: c.body, at: c.createdAt, url: c.url, kind: 'commented' })),
    ...p.reviews.nodes.filter((r: any) => r.state !== 'PENDING' && (r.body || r.state !== 'COMMENTED'))
      .map((r: any) => ({ author: r.author?.login ?? 'ghost', body: r.body, at: r.submittedAt, url: r.url, kind: REVIEW_WORDS[r.state] ?? 'reviewed' })),
    ...p.reviewThreads.nodes.flatMap((t: any) => t.comments.nodes.map((c: any) => ({
      author: c.author?.login ?? 'ghost', body: c.body, at: c.createdAt, url: c.url, kind: `commented on a line${t.isResolved ? ' (resolved)' : t.isOutdated ? ' (outdated)' : ''}`, where: t.line ? `${t.path}:${t.line}` : t.path,
    }))),
  ];
  const list = files.flat();
  return {
    body: p.body ?? '', mergeBase: compare.merge_base_commit.sha,
    files: list.map(toFile), createdAt: p.createdAt,
    commits: p.history.nodes.map(({ commit: c }: any) => ({ oid: c.oid, subject: c.messageHeadline, body: c.messageBody, author: c.author?.user?.login ?? c.author?.name ?? 'unknown', at: c.committedDate, checks: c.statusCheckRollup?.state ?? null, url: c.url })),
    commitsTruncated: p.history.totalCount > 100,
    threads: p.reviewThreads.nodes.map((t: any) => ({ path: t.path, line: t.line ?? undefined, side: t.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT', resolved: t.isResolved, outdated: t.isOutdated, comments: t.comments.nodes.map((c: any) => ({ author: c.author?.login ?? 'ghost', body: c.body, at: c.createdAt, url: c.url })) })),
    filesTruncated: pr.changedFiles > list.length, filesUrl: `${pr.url}/files`,
    checks: (contexts?.nodes ?? []).map(toCheck), checksTruncated: (contexts?.totalCount ?? 0) > 100,
    remarks: remarks.sort((a, b) => a.at.localeCompare(b.at)),
    remarksTruncated: [p.comments, p.reviews, p.reviewThreads].some((c) => c.totalCount > 50),
  };
}

const toFile = (f: any): ChangedFile => ({ path: f.filename, previousPath: f.previous_filename, status: f.status, additions: f.additions, deletions: f.deletions, binary: f.patch === undefined && f.changes === 0 && f.status !== 'renamed', patch: f.patch, blob: f.sha ?? '' });

/** What one commit changed. */
export async function readCommit(gh: GitHubClient, pr: PullRequest, oid: string): Promise<{ files: ChangedFile[]; truncated: boolean }> {
  const files: ChangedFile[] = [];
  for (let page = 1; page <= 5; page++) {
    const c = await gh.rest<any>('GET', `${repoPath(split(pr.repo))}/commits/${oid}?per_page=100&page=${page}`);
    files.push(...(c.files ?? []).map(toFile));
    if ((c.files ?? []).length < 100) return { files, truncated: false };
  }
  return { files, truncated: true };
}

const REVIEW_WORDS: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'reviewed', DISMISSED: 'reviewed (dismissed)' };

function toCheck(c: any): Check {
  if (c.__typename === 'StatusContext') return { name: c.context, required: c.isRequired, url: c.targetUrl ?? undefined, state: c.state === 'SUCCESS' ? 'passed' : c.state === 'PENDING' || c.state === 'EXPECTED' ? 'running' : 'failed' };
  const state = c.status !== 'COMPLETED' ? 'running' : c.conclusion === 'SUCCESS' ? 'passed' : c.conclusion === 'NEUTRAL' || c.conclusion === 'SKIPPED' ? 'skipped' : 'failed';
  return { name: c.name, required: c.isRequired, url: c.detailsUrl ?? undefined, state };
}

export function readFile(gh: GitHubClient, repo: string, path: string, oid: string): Promise<Uint8Array> {
  return gh.raw(`${repoPath(split(repo))}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(oid)}`);
}

export async function submitReview(gh: GitHubClient, pr: PullRequest, oid: string, event: Verdict, body: string): Promise<void> {
  await gh.rest('POST', `${repoPath(split(pr.repo))}/pulls/${pr.number}/reviews`, { commit_id: oid, event, ...(body ? { body } : {}) });
}
export async function addComment(gh: GitHubClient, pr: PullRequest, body: string): Promise<void> {
  await gh.rest('POST', `${repoPath(split(pr.repo))}/issues/${pr.number}/comments`, { body });
}
/** Merges exactly `oid`: GitHub refuses if the branch has moved on. */
export async function merge(gh: GitHubClient, pr: PullRequest, oid: string, method: MergeMethod): Promise<void> {
  await gh.rest('PUT', `${repoPath(split(pr.repo))}/pulls/${pr.number}/merge`, { sha: oid, merge_method: method });
}

/** What GitHub knows about these branches: which exist there, their pull requests, and the other open ones in the base repo. */
export async function readRemoteState(gh: GitHubClient, base: RepoName, head: RepoName, branches: string[]): Promise<RemoteState> {
  const vars: Record<string, unknown> = { bo: base.owner, bn: base.name, ho: head.owner, hn: head.name };
  branches.forEach((b, i) => { vars[`r${i}`] = `refs/heads/${b}`; vars[`h${i}`] = b; });
  const decl = branches.map((_, i) => `,$r${i}:String!,$h${i}:String!`).join('');
  const d = await gh.graphql<any>(`query($bo:String!,$bn:String!,$ho:String!,$hn:String!${decl}){
    base:repository(owner:$bo,name:$bn){isPrivate defaultBranchRef{name}
      recent:pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number url state headRefName headRefOid headRepositoryOwner{login}}}
      ${branches.map((_, i) => `p${i}:pullRequests(states:[OPEN,MERGED],headRefName:$h${i},first:20,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number url state headRefName headRefOid headRepositoryOwner{login}}}`).join('\n')}}
    head:repository(owner:$ho,name:$hn){id ${branches.map((_, i) => `b${i}:ref(qualifiedName:$r${i}){name}`).join(' ')}}
  }`, vars);
  if (!d.base || !d.head) throw new Error(`This account can't see ${fullName(d.base ? head : base)}.`);
  const nodes = [...d.base.recent.nodes, ...branches.flatMap((_, i) => d.base[`p${i}`].nodes)];
  const pulls = new Map<number, OpenPull>(nodes.map((n: any) => [n.number, { number: n.number, url: n.url, head: n.headRefName, headOwner: n.headRepositoryOwner?.login ?? '', headOid: n.headRefOid, merged: n.state === 'MERGED' }]));
  return { defaultBranch: d.base.defaultBranchRef?.name ?? 'main', isPrivate: d.base.isPrivate, pulls: [...pulls.values()], pushed: new Set(branches.filter((_, i) => d.head[`b${i}`])) };
}

export async function createPull(gh: GitHubClient, p: NewPull): Promise<{ number: number; url: string }> {
  const fork = fullName(p.base).toLowerCase() !== fullName(p.head).toLowerCase();
  const r = await gh.rest<any>('POST', `${repoPath(p.base)}/pulls`, {
    title: p.title, body: p.body, draft: p.draft, base: p.into, head: fork ? `${p.head.owner}:${p.branch}` : p.branch, ...(fork ? { head_repo: p.head.name } : {}),
  });
  return { number: r.number, url: r.html_url };
}
export async function readBody(gh: GitHubClient, repo: RepoName, number: number): Promise<string> {
  return (await gh.rest<any>('GET', `${repoPath(repo)}/pulls/${number}`)).body ?? '';
}
export async function writeBody(gh: GitHubClient, repo: RepoName, number: number, body: string): Promise<void> {
  await gh.rest('PATCH', `${repoPath(repo)}/pulls/${number}`, { body });
}
