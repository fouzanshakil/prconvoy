declare function acquireVsCodeApi(): { postMessage(m: unknown): void };
const api = acquireVsCodeApi();
export const post = <T>(m: T): void => api.postMessage(m);

type Child = Node | string | undefined | false;
type Props = Record<string, unknown>;

/** Builds an element. Text always goes in as text, so nothing from a host is ever read as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'value') (el as unknown as { value: unknown }).value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  el.append(...children.filter((c): c is Node | string => c !== undefined && c !== false));
  return el;
}

/** Replaces the whole page content. */
export const show = (...children: Child[]): void => document.getElementById('app')!.replaceChildren(...children.filter((c): c is Node | string => Boolean(c)));
export const link = (text: string, url: string): HTMLElement => h('button', { class: 'link', title: url, onclick: () => post({ type: 'external', url }) }, text);
export function select(label: string, options: { value: string; label: string }[], value: string, onchange: (v: string) => void): HTMLSelectElement {
  const s = h('select', { 'aria-label': label, onchange: (e: Event) => onchange((e.target as HTMLSelectElement).value) }, ...options.map((o) => h('option', { value: o.value }, o.label)));
  s.value = value;
  return s;
}
/** Tells screen readers and sighted people the same thing. */
export function say(text: string, kind: 'info' | 'error' = 'info'): void {
  const el = document.getElementById('say')!;
  el.className = text ? kind : '';
  el.textContent = text;
}
export const on = <T>(fn: (m: T) => void): void => { window.addEventListener('message', (e) => fn(e.data as T)); post({ type: 'ready' }); };
