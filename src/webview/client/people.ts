import { h, link } from './dom';
import { markdown } from './markdown';

export function avatar(name: string): HTMLElement {
  let n = 0;
  for (const c of name) n = (n * 31 + c.charCodeAt(0)) % 360;
  const el = h('span', { class: 'avatar', 'aria-hidden': 'true' }, name.slice(0, 1).toUpperCase());
  el.style.background = `hsl(${n} 45% 42%)`;
  return el;
}

export function ago(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  const f = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]] as const) if (s >= size) return unit === 'day' && s > 30 * 86400 ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : f.format(-Math.floor(s / size), unit);
  return 'just now';
}
export const when = (iso: string, url: string): HTMLElement => { const l = link(ago(iso), url); l.title = new Date(iso).toLocaleString(); l.classList.add('muted'); return l; };

export function talkBox(author: string, did: string, at: string, url: string, body: string, where?: string): HTMLElement {
  return h('div', { class: 'talk' }, avatar(author), h('div', { class: 'box' },
    h('div', { class: 'top' }, h('b', {}, author), ` ${did} `, where && h('code', {}, where), ' ', when(at, url)),
    h('div', { class: 'in' }, body.trim() ? markdown(body) : h('p', { class: 'muted' }, 'No description.'))));
}
