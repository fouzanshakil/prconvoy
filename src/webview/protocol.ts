// Messages between the extension and its panels. The panels only ever send ids and typed text;
// the extension looks everything else up in its own state.

export interface OpenRow {
  id: string; repo: string; folder: string; branch: string; account: string; current: boolean;
  bases: { name: string; note?: string }[]; base: string; title: string; body: string;
}
export interface OpenResult { id: string; ok: boolean; url?: string; label?: string; error?: string; helpUrl?: string }
export interface OpenState { type: 'state'; loading: boolean; rows: OpenRow[]; unlinked: { root: string; repo: string }[]; draft: boolean; problems: string[]; noAccounts: boolean }
export type OpenToPanel = OpenState | { type: 'suggest'; id: string; base: string; title: string; body: string } | { type: 'results'; results: OpenResult[]; notes: string[] } | { type: 'busy'; busy: boolean };
export type OpenFromPanel =
  | { type: 'ready' } | { type: 'refresh' } | { type: 'addAccount' } | { type: 'link'; root: string } | { type: 'external'; url: string }
  | { type: 'base'; id: string; base: string }
  | { type: 'open'; related: boolean; items: { id: string; base: string; title: string; body: string; draft: boolean }[] };

export interface DiffFile { path: string; from?: string; status: string; additions: number; deletions: number; binary: boolean; tooLarge?: boolean; patch?: string }
export interface LineTalk { path: string; line?: number; side: string; resolved: boolean; outdated: boolean; comments: { author: string; body: string; at: string; url: string }[] }
export interface CommitRow { oid: string; subject: string; body: string; author: string; at: string; checks: string | null; url: string }

export interface ReviewState {
  type: 'state'; label: string; title: string; author: string; base: string; head: string; commit: string; url: string; status: string; isDraft: boolean; open: boolean; merged: boolean; createdAt: string;
  acting: string; accounts: { id: string; login: string }[]; actingId: string;
  approveBlocked?: string; changesBlocked?: string; mergeBlocked?: string; warning?: string;
  methods: { id: string; label: string }[]; method: string;
  body: string;
  files: DiffFile[]; filesTruncated: boolean; filesUrl: string; viewed: string[]; threads: LineTalk[];
  commits: CommitRow[]; commitsTruncated: boolean;
  checks: { name: string; state: string; required: boolean; url?: string }[]; checksTruncated: boolean;
  remarks: { author: string; body: string; at: string; url: string; kind: string; where?: string }[]; remarksTruncated: boolean;
}
export type ReviewToPanel = ReviewState | { type: 'busy'; busy: boolean } | { type: 'sent'; text: string } | { type: 'error'; text: string } | { type: 'commit'; oid: string; files: DiffFile[]; truncated: boolean };
export type ReviewFromPanel =
  | { type: 'ready' } | { type: 'refresh' } | { type: 'acting'; id: string } | { type: 'file'; path: string } | { type: 'external'; url: string }
  | { type: 'commit'; oid: string } | { type: 'viewed'; path: string; on: boolean }
  | { type: 'approve' | 'changes' | 'comment'; text: string } | { type: 'merge'; method: string };

export interface WorkState {
  type: 'state'; repo: string; folder: string; account: string; isPrivate: boolean;
  branch?: string; /** On the default branch or none, so a new branch is needed. */ needsBranch: boolean; branchIdea: string;
  files: { path: string; from?: string; kind: string; risky: boolean }[]; unpushed: string[]; blocked?: string; pushed: boolean;
  bases: { name: string; note?: string }[]; base: string; title: string; body: string; draft: boolean;
  existing?: { label: string; url: string };
}
export type WorkToPanel = WorkState | { type: 'suggest'; base: string; title: string; body: string } | { type: 'busy'; step?: string } | { type: 'error'; text: string; helpUrl?: string } | { type: 'done'; label: string; url: string; text: string };
export type WorkFromPanel =
  | { type: 'ready' } | { type: 'refresh' } | { type: 'file'; path: string } | { type: 'external'; url: string } | { type: 'view' } | { type: 'base'; base: string }
  | { type: 'go'; files: string[]; message: string; newBranch: string; base: string; title: string; body: string; draft: boolean };

export interface MergeRow { id: string; label: string; title: string; account: string; base: string; note: string; seen: boolean; methods: { id: string; label: string }[]; method: string }
export type MergeToPanel = { type: 'state'; rows: MergeRow[] } | { type: 'busy'; busy: boolean } | { type: 'step'; id: string; state: string; message?: string };
export type MergeFromPanel = { type: 'ready' } | { type: 'refresh' } | { type: 'look'; id: string } | { type: 'merge'; items: { id: string; method: string }[] };
