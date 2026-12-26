export function git(cwd: string, ...args: string[]): string;
export function makeRepo(dir: string, remote: string, branches: { name: string; from?: string; commits: string[]; pushed?: boolean }[]): void;
