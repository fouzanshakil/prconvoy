import type { MergeMethod } from './types';

export const METHOD_LABEL: Record<MergeMethod, string> = { merge: 'Merge commit', squash: 'Squash and merge', rebase: 'Rebase and merge', ff: 'Fast-forward', 'squash-ff': 'Squash and fast-forward', 'rebase-merge': 'Rebase, then merge commit', 'ff-or-merge': 'Fast-forward if possible' };
/** For the log, which people share when they report a problem. Some hosts use an email address as the account name. */
export const withoutEmails = (line: string): string => line.replace(/[^\s/:@]{1,64}@[^\s/:@]{1,255}/g, '(email)');
export const branchesLabel = (n: number): string => `${n} pushed branch${n === 1 ? '' : 'es'}`;
