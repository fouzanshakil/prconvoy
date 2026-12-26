import type { Sighting } from '../core/queue';
import type { Account, MergeMethod, PullRequest, RepoName } from '../core/types';

export interface RepoAccess { canPush: boolean; isPrivate: boolean; defaultBranch: string }

/** `patch` is missing when a file is binary or its change is too large to send. `blob` changes whenever the file's change does. */
export interface ChangedFile { path: string; previousPath?: string; status: string; additions: number; deletions: number; binary: boolean; /** There is text to compare, but the host doesn't send it or its size. */ tooLarge?: boolean; patch?: string; blob: string }
export interface CommitInfo { oid: string; subject: string; body: string; author: string; at: string; checks: string | null; url: string }
/** A conversation on a line of the diff. */
export interface LineThread { path: string; line?: number; side: 'LEFT' | 'RIGHT'; resolved: boolean; outdated: boolean; comments: { author: string; body: string; at: string; url: string }[] }
export interface Check { name: string; state: 'passed' | 'failed' | 'running' | 'skipped'; required: boolean; url?: string }
export interface Remark { author: string; body: string; at: string; url: string; kind: string; where?: string }
export interface Details { body: string; mergeBase: string; files: ChangedFile[]; filesTruncated: boolean; filesUrl: string; checks: Check[]; checksTruncated: boolean; commits: CommitInfo[]; commitsTruncated: boolean; threads: LineThread[]; createdAt: string; remarks: Remark[]; remarksTruncated: boolean }

export type Verdict = 'APPROVE' | 'REQUEST_CHANGES';
export interface OpenPull { number: number; url: string; head: string; headOwner: string; headOid: string; merged: boolean }
export interface RemoteState { defaultBranch: string; isPrivate: boolean; pulls: OpenPull[]; /** The branches that exist on the host. */ pushed: Set<string> }
export interface NewPull { base: RepoName; head: RepoName; branch: string; into: string; title: string; body: string; draft: boolean }

/** Everything PRConvoy needs from a host. Supporting another one means writing these functions for it, and adding it to index.ts. */
export interface HostApi<C> {
  /** What this account may do in a repo, or undefined when it can't see it. */
  repoAccess(c: C, repo: RepoName): Promise<RepoAccess | undefined>;
  /** Open pull requests that involve this account, plus every open one in the repos linked to it. */
  findPullRequests(c: C, account: Account, linkedRepos: string[]): Promise<{ sightings: Sighting[]; truncated: boolean }>;
  /** The pull request as it is right now. */
  readPullRequest(c: C, account: Account, repo: string, number: number): Promise<Sighting & { state: string }>;
  readDetails(c: C, pr: PullRequest): Promise<Details>;
  /** What one commit of a pull request changed. */
  readCommit(c: C, pr: PullRequest, oid: string): Promise<{ files: ChangedFile[]; truncated: boolean }>;
  readFile(c: C, repo: string, path: string, oid: string): Promise<Uint8Array>;
  submitReview(c: C, pr: PullRequest, oid: string, verdict: Verdict, body: string): Promise<void>;
  addComment(c: C, pr: PullRequest, body: string): Promise<void>;
  merge(c: C, pr: PullRequest, oid: string, method: MergeMethod): Promise<void>;
  /** What the host knows about these branches: which exist there, their pull requests, and the other open ones in the base repo. */
  readRemoteState(c: C, base: RepoName, head: RepoName, branches: string[]): Promise<RemoteState>;
  createPull(c: C, p: NewPull): Promise<{ number: number; url: string }>;
  readBody(c: C, repo: RepoName, number: number): Promise<string>;
  writeBody(c: C, repo: RepoName, number: number, body: string): Promise<void>;
}
