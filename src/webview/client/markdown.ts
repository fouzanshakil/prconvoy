import { h, post } from './dom';

// A small Markdown reader that builds elements directly. HTML in the text is never turned into elements.
// Anyone can write this text, so every search in it has a limit: no text may keep the panel busy for long.

const link = (text: string, url: string) => (/^https:\/\//i.test(url) ? h('button', { class: 'link', title: url, onclick: () => post({ type: 'external', url }) }, text) : text);

function inline(text: string): (Node | string)[] {
  const out: (Node | string)[] = [];
  const re = /(`{1,20})(.{1,2000}?)\1|!?\[([^\]]{0,500})\]\(([^)\s]{1,2000})(?:\s[^)]{0,500})?\)|\*\*(.{1,2000}?)\*\*|__(.{1,2000}?)__|~~(.{1,2000}?)~~|\*([^*\s][^*]{0,2000})\*|(https:\/\/[^\s<>)]+)/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    if (m[2] !== undefined) out.push(h('code', {}, m[2]));
    else if (m[4] !== undefined) out.push(link((m[3] || m[4]).replace(/`/g, ''), m[4]));
    else if (m[5] ?? m[6]) out.push(h('b', {}, ...inline(m[5] ?? m[6])));
    else if (m[7]) out.push(h('s', {}, ...inline(m[7])));
    else if (m[8]) out.push(h('em', {}, ...inline(m[8])));
    else if (m[9]) out.push(link(m[9], m[9]));
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/;

/** Drops HTML comments. One that is never closed stays. */
function withoutComments(text: string): string {
  let out = '', at = 0;
  for (let from = text.indexOf('<!--'); from >= 0; from = text.indexOf('<!--', at)) {
    const end = text.indexOf('-->', from + 4);
    if (end < 0) break;
    out += text.slice(at, from);
    at = end + 3;
  }
  return out + text.slice(at);
}

export function markdown(source: string): HTMLElement {
  const box = h('div', { class: 'md' });
  const plain = withoutComments(source).replace(/\r/g, '').replace(/^\[\/\/\]: # .*$/gm, '');
  // Tags are dropped outside code, and their text is kept.
  const lines = plain.split(/(^```[\s\S]*?^```[^\n]*$)/m).map((part) => (part.startsWith('```') ? part : part.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?[a-z][a-z0-9-]*(\s[^<>]*)?>/gi, ''))).join('').split('\n');
  for (let i = 0; i < lines.length;) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (l.startsWith('```')) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      i++;
      box.append(h('pre', {}, h('code', {}, code.join('\n'))));
    } else if (/^#{1,6}\s/.test(l)) { box.append(h(/^#{1,2}\s/.test(l) ? 'h3' : 'h4', {}, ...inline(l.replace(/^#+\s+/, '')))); i++; }
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { box.append(h('hr')); i++; }
    else if (l.includes('|') && /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test((lines[i + 1] ?? '').trim())) {
      const t = h('table', {}, h('tr', {}, ...cells(l).map((c) => h('th', {}, ...inline(c)))));
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) t.append(h('tr', {}, ...cells(lines[i]).map((c) => h('td', {}, ...inline(c)))));
      box.append(t);
    } else if (/^\s*>/.test(l)) {
      const q = h('blockquote');
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.append(...inline(lines[i].replace(/^\s*>\s?/, '')), h('br'));
      box.append(q);
    } else if (ITEM.test(l)) {
      const list = h(/^\s*\d/.test(l) ? 'ol' : 'ul');
      for (let m = ITEM.exec(lines[i] ?? ''); m; m = ITEM.exec(lines[++i] ?? '')) list.append(h('li', {}, m[2] !== undefined && (m[2] === ' ' ? '☐ ' : '☑ '), ...inline(m[3])));
      box.append(list);
    } else {
      const p = h('p');
      for (; i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s|\s*>)/.test(lines[i]) && !ITEM.test(lines[i]); i++) p.append(...(p.hasChildNodes() ? [h('br')] : []), ...inline(lines[i]));
      box.append(p);
    }
  }
  return box;
}
