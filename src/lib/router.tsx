import { useEffect, useState } from 'react';

export const PAGES = ['overview', 'chats', 'digests', 'search', 'sync', 'data', 'settings'] as const;
export type Page = (typeof PAGES)[number];
export type Route = { page: Page; params: Record<string, string> };

function parse(): Route {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const [path, query = ''] = raw.split('?');
  const page = (PAGES as readonly string[]).includes(path) ? (path as Page) : 'overview';
  const params: Record<string, string> = {};
  new URLSearchParams(query).forEach((v, k) => {
    params[k] = v;
  });
  return { page, params };
}

export function navigate(page: Page, params?: Record<string, string>) {
  const q = params && Object.keys(params).length ? '?' + new URLSearchParams(params).toString() : '';
  const next = `#/${page}${q}`;
  if (window.location.hash === next) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    window.location.hash = next;
  }
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
