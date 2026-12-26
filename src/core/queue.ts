import { BITBUCKET, hostName, kindOf } from './hosts';
import { type Account, pathKey, type PullRequest, type QueueItem, type Section, type View } from './types';

/** Ids of the person's own accounts, and `host:login` of every one the editor lists, including ones PRConvoy may not use. In lower case. */
export type OwnAccounts = ReadonlySet<string>;

export const isOwn = (pr: PullRequest, own: OwnAccounts): boolean => Boolean(pr.author.id && own.has(pr.author.id.toLowerCase()))
  // Bitbucket's names are not unique, so there only the id counts.
  || (pr.host !== BITBUCKET && own.has(`${pr.host}:${pr.author.login}`.toLowerCase()));

export const wrote = (pr: PullRequest, a: Account): boolean => pr.author.id === a.id || (a.host === pr.host && pr.host !== BITBUCKET && pr.author.login.toLowerCase() === a.login.toLowerCase());

/** Why merging is not possible now, or undefined when it is. Never weighs whether the account has the power to skip a rule. */
export function mergeBlocker(pr: PullRequest, view: View | undefined): string | undefined {
  if (pr.isDraft) return 'draft';
  if (pr.mergeable === 'CONFLICTING' || pr.mergeState === 'DIRTY') return 'conflicts with the base branch';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes requested';
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return 'waiting for a required review';
  if (pr.mergeable === 'UNKNOWN' || pr.mergeState === 'UNKNOWN') return pr.blockedReason ?? `${hostName(pr.host)} is still checking it`;
  if (pr.mergeState === 'BEHIND') return 'behind the base branch';
  // Only these three mean every rule of the repo is met. UNSTABLE is a failing or running check that isn't required.
  if (!['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(pr.mergeState)) {
    if (pr.blockedReason) return pr.blockedReason;
    if (pr.checks === 'FAILURE' || pr.checks === 'ERROR') return 'checks failing';
    if (pr.checks === 'PENDING' || pr.checks === 'EXPECTED') return 'checks running';
    return 'blocked by the repo\'s rules';
  }
  if (pr.usesMergeQueue) return kindOf(pr.host) === 'gitlab' ? 'this repo merges through a merge train' : `this repo merges through ${hostName(pr.host)}'s merge queue`;
  if (!view?.canMerge) return 'your account can\'t merge here';
  if (!pr.methods.length) return 'the repo allows no merge method';
  return undefined;
}

/** Why this account may not approve, or undefined when it may. */
export function approveBlocker(pr: PullRequest, acting: Account, own: OwnAccounts): string | undefined {
  if (wrote(pr, acting)) return 'You wrote this pull request.';
  if (isOwn(pr, own)) return `${pr.author.login} is also one of your accounts, so this would be approving your own work.`;
  return undefined;
}

export function classify(pr: PullRequest, views: View[], acting: Account, linked: boolean, own: OwnAccounts): { section: Section; reason: string } {
  const mine = isOwn(pr, own);
  const view = views.find((v) => v.account.id === acting.id);
  if (!mine && !pr.isDraft) {
    const requested = views.find((v) => v.requested);
    const reviewed = views.filter((v) => v.reviewedOid);
    if (requested) return { section: 'review', reason: `review requested from ${requested.account.login}` };
    if (reviewed.length && reviewed.every((v) => v.reviewedOid !== pr.headOid)) return { section: 'review', reason: 'changed since your review' };
    if (linked && !reviewed.length && pr.reviewDecision === 'REVIEW_REQUIRED') return { section: 'review', reason: 'needs a review' };
  }
  const blocker = mergeBlocker(pr, view);
  if (blocker) return { section: 'blocked', reason: blocker };
  return { section: 'ready', reason: pr.mergeState === 'UNSTABLE' ? 'a check that isn\'t required has not passed' : pr.reviewDecision === 'APPROVED' ? 'approved' : 'no review required' };
}

export interface Sighting { pr: PullRequest; view: View }

/** Folds what each account saw into one list, with each pull request once. */
export function buildQueue(sightings: Sighting[], linkOf: (repo: string) => string | undefined, own: OwnAccounts, picked: ReadonlyMap<string, string> = new Map()): QueueItem[] {
  const byId = new Map<string, { pr: PullRequest; views: View[] }>();
  for (const { pr, view } of sightings) {
    const e = byId.get(pr.id);
    if (!e) { byId.set(pr.id, { pr, views: [{ ...view }] }); continue; }
    const same = e.views.find((v) => v.account.id === view.account.id);
    if (same) same.requested ||= view.requested; else e.views.push({ ...view });
  }
  const items = [...byId.values()].map(({ pr, views }): QueueItem => {
    const link = linkOf(pathKey(pr.host, pr.repo));
    const find = (id?: string) => views.find((v) => v.account.id === id);
    const acting = (find(picked.get(pr.id)) ?? find(link) ?? views.find((v) => v.requested) ?? views.find((v) => v.canMerge) ?? views[0]).account;
    return { pr, views, acting, ...classify(pr, views, acting, link !== undefined, own) };
  });
  return items.sort((a, b) => b.pr.updatedAt.localeCompare(a.pr.updatedAt));
}
