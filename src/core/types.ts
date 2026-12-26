import { GITHUB } from './hosts';

/** An account PRConvoy may act as. `id` is the host and the host's own id for it, such as `github.com:123`, which survives a rename. */
export interface Account { id: string; host: string; login: string; source: 'editor' | 'token' }

/** On GitLab the owner can be several groups deep, such as `group/subgroup`. */
export interface RepoName { host: string; owner: string; name: string }
export const fullName = (r: RepoName): string => `${r.owner}/${r.name}`;
/** One name per repo across hosts. GitHub's stay as they were before there were other hosts, so remembered links still fit. */
export const pathKey = (host: string, repo: string): string => (host === GITHUB ? repo : `${host}/${repo}`).toLowerCase();
export const repoKey = (r: RepoName): string => pathKey(r.host, fullName(r));

/** A repo on disk whose pushes go to a host PRConvoy knows. */
export interface LocalRepo {
  /** Folder that holds .git. */
  root: string;
  /** Where branches are pushed (the remote called origin). */
  head: RepoName;
  /** Where pull requests go: the remote called upstream if there is one, else the same as `head`. */
  base: RepoName;
  headRemote: string;
  baseRemote: string;
}

export type MergeMethod = 'merge' | 'squash' | 'rebase' | 'ff' | 'squash-ff' | 'rebase-merge' | 'ff-or-merge';
export type Section = 'review' | 'ready' | 'blocked';

export interface PullRequest {
  /** The same whichever account reads it. */
  id: string;
  host: string;
  repo: string;
  /** The fork its commits live in, on hosts that don't share them with the base repo. */
  headRepo?: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  author: { login: string; id?: string };
  base: string;
  head: string;
  headOid: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  mergeState: string;
  /** Why the host blocks it, in the host's own terms. */
  blockedReason?: string;
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  checks: string | null;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  usesMergeQueue: boolean;
  methods: MergeMethod[];
  defaultMethod: MergeMethod;
}

/** What one account can see and do on a pull request. */
export interface View { account: Account; canMerge: boolean; requested: boolean; reviewedOid?: string; reviewState?: string }

export interface QueueItem {
  pr: PullRequest;
  views: View[];
  /** The account that will act, unless the person picks another. */
  acting: Account;
  section: Section;
  /** Why it is in that section, in a few words. */
  reason: string;
}
