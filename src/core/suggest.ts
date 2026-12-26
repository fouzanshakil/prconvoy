import type { Account, RepoName } from './types';

export interface Reach { account: Account; canPush: boolean }

/** The account to suggest for a repo: one that can push wins, and among those the repo's own owner. */
export function suggestAccount(repo: RepoName, reaches: Reach[]): Account | undefined {
  const owner = repo.owner.toLowerCase();
  const score = (r: Reach) => Number(r.canPush) * 2 + Number(r.account.login.toLowerCase() === owner);
  return [...reaches].sort((a, b) => score(b) - score(a))[0]?.account;
}
