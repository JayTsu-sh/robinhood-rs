// Router and fetch boundary for the isolated real-component browser fixture.
export { Link, useNavigate, useSearchParams } from 'react-router-dom';

export async function request<T>(path: string, options: { params?: Record<string, unknown>; signal?: AbortSignal } = {}): Promise<T> {
  const url = new URL(path, window.location.origin);
  for (const [key, value] of Object.entries(options.params ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { signal: options.signal });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { response: { status: response.status, data } });
  return data as T;
}
