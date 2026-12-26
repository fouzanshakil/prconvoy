import type { Commit } from './git';

/** A title and description from the commits: one commit speaks for itself, several become a list under the branch name. */
export function suggestText(branch: string, commits: Commit[] | undefined): { title: string; body: string } {
  if (commits?.length === 1) return { title: commits[0].subject, body: withoutTrailers(commits[0].body) };
  const words = (branch.split('/').pop() ?? branch).replace(/[-_]+/g, ' ').trim();
  const title = words ? words[0].toUpperCase() + words.slice(1) : branch;
  return { title, body: (commits ?? []).map((c) => `- ${c.subject}`).join('\n') };
}

function withoutTrailers(body: string): string {
  return body.replace(/(?:\n|^)(?:(?:Signed-off-by|Co-authored-by): .*(?:\n|$))+$/i, '').trim();
}

const START = '<!-- prconvoy:related -->', END = '<!-- /prconvoy:related -->';
// Bitbucket shows HTML comments as text. A link definition that nothing uses stays out of sight there.
const BB_START = '[//]: # (prconvoy:related)', BB_END = '[//]: # (/prconvoy:related)';

export interface Opened { repo: string; url: string; isPrivate: boolean }

/** The other pull requests to name in this one. A public pull request never names a private repo. */
export function relatedTo(self: Opened, all: Opened[]): { shown: Opened[]; hidden: number } {
  const others = all.filter((o) => o.url !== self.url);
  const shown = others.filter((o) => self.isPrivate || !o.isPrivate);
  return { shown, hidden: others.length - shown.length };
}

/** Puts the related list at the end of a description, replacing the one PRConvoy wrote before. */
export function withRelated(body: string, related: Opened[], bitbucket = false): string {
  const [start, stop] = bitbucket ? [BB_START, BB_END] : [START, END];
  const at = body.indexOf(start), end = body.indexOf(stop);
  const rest = (at >= 0 && end > at ? body.slice(0, at) + body.slice(end + stop.length) : body).trimEnd();
  if (!related.length) return rest;
  return `${rest}${rest ? '\n\n' : ''}${start}\n${bitbucket ? '\n' : ''}**Related pull requests**\n${bitbucket ? '\n' : ''}${related.map((r) => `- ${r.url}`).join('\n')}\n${bitbucket ? '\n' : ''}${stop}`;
}
