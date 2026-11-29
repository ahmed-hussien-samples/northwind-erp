// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
let token = localStorage.getItem('token') || '';
let onUnauthorized: () => void = () => {};
export const setToken = (t: string) => { token = t; t ? localStorage.setItem('token', t) : localStorage.removeItem('token'); };
export const getToken = () => token;
export const setUnauthorizedHandler = (f: () => void) => { onUnauthorized = f; };

export async function api<T = Row>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/login') { onUnauthorized(); throw new Error(j.error || 'Unauthorized'); }
  if (!r.ok) throw new Error(j.error || 'Error');
  return j as T;
}
