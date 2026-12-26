import { AZURE, BITBUCKET, GITHUB, GITLAB, serverOf } from './hosts';
import type { RepoName } from './types';

export interface ParsedRemote { ssh: boolean; repo: RepoName }

const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PART = /^~?[A-Za-z0-9._-]+$/;
/** Azure DevOps allows spaces and most letters in names. */
const AZURE_PART = /^[^\u0000-\u001f\\/:*?"<>|]+$/;
const isAzure = (host: string) => /^(ssh\.)?dev\.azure\.com$|\.visualstudio\.com$/i.test(host);
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** Reads a git remote address: https, ssh://, or the short `git@host:owner/repo` form. Some hosts put repos in groups inside groups. Returns undefined for anything else. */
export function parseRemote(url: string): ParsedRemote | undefined {
  const s = url.trim();
  let host: string, path: string, ssh: boolean;
  const full = /^(https?|ssh|git):\/\/(?:[^@/]*@)?([^:/]+)(?::\d+)?\/(.+)$/i.exec(s);
  if (full) { ssh = full[1].toLowerCase() === 'ssh'; host = full[2]; path = full[3]; }
  else {
    const short = /^(?:[^@/:]+@)?([^:/]+):(?!\/\/)(.+)$/.exec(s);
    if (!short) return undefined;
    ssh = true; host = short[1]; path = short[2];
  }
  const azure = isAzure(host), part = azure ? AZURE_PART : PART;
  const parts = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/').map((p) => (azure ? decode(p) : p));
  // A one-letter host is a Windows drive (C:\repo), not an ssh host.
  if (parts.length < 2 || !parts.every((p) => part.test(p) && p !== '.' && p !== '..') || !HOST.test(host) || host.length === 1) return undefined;
  return { ssh, repo: { host: host.toLowerCase(), owner: parts.slice(0, -1).join('/'), name: parts[parts.length - 1] } };
}

const ALSO: Record<string, string> = {
  'www.github.com': GITHUB, 'ssh.github.com': GITHUB, 'www.gitlab.com': GITLAB, 'altssh.gitlab.com': GITLAB, 'www.bitbucket.org': BITBUCKET, 'altssh.bitbucket.org': BITBUCKET,
  'ssh.dev.azure.com': AZURE, 'vs-ssh.visualstudio.com': AZURE,
};
/** The host PRConvoy knows a repo by, if it knows it. */
function known(h: string | undefined): string | undefined {
  const host = h?.toLowerCase();
  if (!host) return undefined;
  const at = ALSO[host] ?? (isAzure(host) ? AZURE : host);
  return serverOf(at) && at;
}

/** The part of an address after the host, turned into owner and name the way each kind of host writes them. */
function onHost(host: string, r: ParsedRemote): RepoName | undefined {
  const { kind, web } = serverOf(host)!;
  let parts = [...r.repo.owner.split('/'), r.repo.name];
  if (kind === 'azure') {
    if (r.ssh) return parts.length === 4 && /^v\d$/.test(parts[0]) ? { host, owner: `${parts[1]}/${parts[2]}`, name: parts[3] } : undefined;
    // The older address has the organization in front: contoso.visualstudio.com/project/_git/repo.
    const old = /^([^.]+)\.visualstudio\.com$/.exec(r.repo.host)?.[1];
    if (old) parts = [old, ...parts.filter((p, i) => i > 0 || !/^DefaultCollection$/i.test(p))];
    const git = parts.indexOf('_git');
    if (git < 1 || git > 2 || parts.length !== git + 2) return undefined;
    // A project and its first repo often share a name, which is then written once.
    return { host, owner: `${parts[0]}/${git === 2 ? parts[1] : parts[2]}`, name: parts[git + 1] };
  }
  if (!r.ssh) {
    const folder = new URL(web).pathname.split('/').filter(Boolean);
    if (kind === 'bitbucket-server') folder.push('scm');
    if (!folder.every((f, i) => parts[i]?.toLowerCase() === f.toLowerCase())) return undefined;
    parts = parts.slice(folder.length);
  }
  if (parts.length < 2 || (kind !== 'gitlab' && parts.length > 2)) return undefined;
  return { host, owner: parts.slice(0, -1).join('/'), name: parts[parts.length - 1] };
}

/**
 * The repo behind a remote address, if it is on a host PRConvoy knows (see hosts.ts). People with two accounts often
 * clone through an ssh alias (`git@github-work:owner/repo`), so an unknown ssh host is looked up with `sshHost` first.
 */
export async function hostedRepo(url: string, sshHost: (alias: string) => Promise<string | undefined>): Promise<RepoName | undefined> {
  const r = parseRemote(url);
  if (!r) return undefined;
  const host = known(r.repo.host) ?? (r.ssh ? known(await sshHost(r.repo.host)) : undefined);
  return host ? onHost(host, r) : undefined;
}
