import type { Account } from './types';

export type HostKind = 'github' | 'gitlab' | 'bitbucket' | 'bitbucket-server' | 'gitea' | 'azure';
export const GITHUB = 'github.com', GITLAB = 'gitlab.com', BITBUCKET = 'bitbucket.org', AZURE = 'dev.azure.com', CODEBERG = 'codeberg.org', GITEA = 'gitea.com';

interface Server { kind: HostKind; name: string; web: string }
const at = (host: string, kind: HostKind, name: string): [string, Server] => [host, { kind, name, web: `https://${host}` }];
/** Every host PRConvoy knows: the public ones, plus the servers of the accounts the person added. */
const known = new Map<string, Server>([
  at(GITHUB, 'github', 'GitHub'), at(GITLAB, 'gitlab', 'GitLab'), at(BITBUCKET, 'bitbucket', 'Bitbucket'), at(AZURE, 'azure', 'Azure DevOps'), at(CODEBERG, 'gitea', 'Codeberg'), at(GITEA, 'gitea', 'Gitea'),
]);
const PUBLIC: ReadonlySet<string> = new Set(known.keys());
export const isPublic = (host: string): boolean => PUBLIC.has(host);

/** Remembers which service runs on a server of the person's own. `web` is its address, which may end in a folder. */
export function learnServer(host: string, kind: HostKind, web: string): void { if (!isPublic(host)) known.set(host, { kind, name: host, web }); }
export const serverOf = (host: string): Server | undefined => known.get(host);

export const kindOf = (host: string): HostKind => known.get(host)?.kind ?? 'gitlab';
export const hostName = (host: string): string => known.get(host)?.name ?? host;

const EXPERIMENTAL: ReadonlySet<HostKind> = new Set(['gitlab', 'bitbucket', 'bitbucket-server', 'gitea', 'azure']);
/** Hosts whose support nobody has used with a real account yet. The person is told so where they pick one. */
export const isExperimental = (host: string, kind: HostKind = kindOf(host)): boolean => EXPERIMENTAL.has(kind) || (kind === 'github' && host !== GITHUB);

/** How a host writes the short name of a pull request: `owner/repo#1`, or `group/repo!1` on GitLab and Azure DevOps. */
export const prLabel = (host: string, repo: string, number: number): string => `${repo}${['gitlab', 'azure'].includes(kindOf(host)) ? '!' : '#'}${number}`;
export const labelOf = (pr: { host: string; repo: string; number: number }): string => prLabel(pr.host, pr.repo, pr.number);

/** The account as shown on buttons. Names the host unless it is GitHub, since one name can exist on several. */
export const who = (a: Account): string => (a.host === GITHUB ? a.login : `${a.login} on ${hostName(a.host)}`);
