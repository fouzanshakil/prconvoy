import * as path from 'path';

const inside = (parent: string, child: string): boolean => { const r = path.relative(parent, child); return r !== '' && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r); };

/**
 * Names the project a repo belongs to: the folder of the outermost repo around it, so a repo nested in a project
 * counts as part of that project. A repo that is the whole window is not used, or everything would be one group.
 */
export function projectOf(root: string, roots: string[], windows: string[]): string {
  const outer = roots.filter((r) => inside(r, root) && !windows.includes(r)).sort((a, b) => a.length - b.length)[0] ?? root;
  const top = windows.filter((w) => inside(w, outer)).sort((a, b) => a.length - b.length)[0];
  const name = top ? path.relative(top, outer) : path.basename(outer);
  return (windows.length > 1 && top ? path.join(path.basename(top), name) : name).split(path.sep).join('/');
}
