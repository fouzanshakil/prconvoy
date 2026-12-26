import type { MergeMethod } from './types';

export const METHOD_LABEL: Record<MergeMethod, string> = { merge: 'Merge commit', squash: 'Squash and merge', rebase: 'Rebase and merge', ff: 'Fast-forward', 'squash-ff': 'Squash and fast-forward', 'rebase-merge': 'Rebase, then merge commit', 'ff-or-merge': 'Fast-forward if possible' };
export const branchesLabel = (n: number): string => `${n} pushed branch${n === 1 ? '' : 'es'}`;
