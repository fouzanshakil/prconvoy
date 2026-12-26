export interface FakePull { number: number; repo: string; title: string; body: string; author: string; base: string; head: string; oid: string; state: string; draft: boolean; requested: string[]; reviewDecision: string | null; mergeState: string; mergeable: string; reviews: { login: string; state: string; oid: string }[]; comments: { login: string; body: string }[] }
export interface FakeGitHub {
  url: string; calls: { login: string; method: string; path: string; body: any }[]; pulls: FakePull[];
  repos: Record<string, { private: boolean; access: Record<string, string>; branches: string[] }>;
  onMerge?: (p: FakePull) => void; failCreate: Set<string>; maxNodes: number;
  addPull(p: Partial<FakePull> & { repo: string }): FakePull;
  close(): Promise<void>;
}
export function startFakeGitHub(): Promise<FakeGitHub>;
export const TOKENS: Record<string, string>;
