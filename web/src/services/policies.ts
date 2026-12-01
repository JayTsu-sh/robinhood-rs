import { request } from '@umijs/max';
import type { PolicyDefinition } from '@/domain/tieringPolicy';
import type { LatestRun } from './executions';
import type { PolicyPreview } from './policyPreview';
import { listFilesystems } from './tiering';

export interface PolicyRevision {
  id: number;
  revision: number;
  idExact: string;
  revisionExact: string;
  definition: PolicyDefinition;
  resourceBindings: PolicyPreview['resourceBindings'] | null;
  modifiedBy: string | null;
  latestRun?: LatestRun;
  nextRun?: string | null;
}

export interface ResourceRevision {
  name: string;
  revision: number;
  definition?: { spec: Record<string, unknown> };
}

const readOptions = { timeout: 15_000, skipErrorHandler: true };

export const policyDetailsPath = (id: number | string, revision?: number | string) =>
  revision === undefined ? `/policies/${encodeURIComponent(id)}` :
    `/policies/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revision)}`;

export const policyEditPath = (id: number | string) => `${policyDetailsPath(id)}/edit`;

export function getPolicy(id: number | string, signal: AbortSignal, revision?: number | string, includeLatestRun = false) {
  return request<PolicyRevision>(`/api${policyDetailsPath(id, revision)}`, {
    ...readOptions, signal, params: includeLatestRun && revision === undefined ? { includeLatestRun: true } : undefined,
  });
}

export async function getPolicyDefinition(id: number | string, revision: number | string, signal: AbortSignal) {
  const response = await fetch(`/api${policyDetailsPath(id, revision)}/definition`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(readOptions.timeout)]),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** 授权策略是可选资源：部署后端未开放读取路由（404/405）或网络失败时的回退引用。 */
export const fallbackAuthorizationPolicies: ResourceRevision[] = [{ name: 'builtin-preview', revision: 1 }];

export async function loadWizardResources(signal: AbortSignal) {
  const list = (path: string) => request<ResourceRevision[]>(`/api/${path}`, { ...readOptions, signal });
  // 审批策略字段已从向导隐藏（载荷仍保留 governance.approvalPolicyRef），
  // 因此不再拉取 /api/approval-policies：部署后端未开放该读取路由时会 405。
  const [filesystems, profile, authorization] = await Promise.all([
    listFilesystems(signal),
    list('execution-profiles'),
    // 授权策略列表读取失败只降级该项：向导照常打开，默认引用与新建载荷保持一致。
    list('authorization-policies').then(
      (rows) => ({ rows, degraded: false }),
      (error) => {
        if (signal.aborted) throw error;
        return { rows: fallbackAuthorizationPolicies, degraded: true };
      },
    ),
  ]);
  return {
    filesystems, profile,
    authorization: authorization.rows,
    authorizationDegraded: authorization.degraded,
  };
}

export type WizardResources = Awaited<ReturnType<typeof loadWizardResources>>;

export interface SavedRevision { id: string | number; revision: string | number }

export function writerTransportAllowed() {
  const { protocol, hostname } = window.location;
  return protocol === 'https:' || (protocol === 'http:' &&
    (hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)));
}

export function policyWriteHeaders(base?: SavedRevision, token?: string) {
  if (token && !writerTransportAllowed()) {
    throw new Error('请通过本机回环地址或 HTTPS 连接后提交策略写入请求。');
  }
  const headers: Record<string, string> = {};
  if (base) headers['If-Match'] = `"${base.revision}"`;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export function savePolicy(document: object, base?: SavedRevision, token?: string) {
  return request<Pick<PolicyRevision, 'idExact' | 'revisionExact'>>(base ? `/api${policyDetailsPath(base.id)}` : '/api/policies', {
    method: base ? 'PUT' : 'POST', data: document, headers: policyWriteHeaders(base, token), timeout: 60_000,
    skipErrorHandler: true,
  });
}

export function setPolicyEnabled(base: SavedRevision, enabled: boolean, token?: string, signal?: AbortSignal) {
  return request<Pick<PolicyRevision, 'idExact' | 'revisionExact'>>(`/api${policyDetailsPath(base.id)}`, {
    method: 'PATCH', data: { enabled }, headers: policyWriteHeaders(base, token), signal, timeout: 60_000,
    skipErrorHandler: true,
  });
}

export function deletePolicy(base: SavedRevision, token?: string, signal?: AbortSignal) {
  return request<void>(`/api${policyDetailsPath(base.id)}`, {
    method: 'DELETE', headers: policyWriteHeaders(base, token), signal, timeout: 60_000, skipErrorHandler: true,
  });
}

export function requestPolicyRun(base: SavedRevision, token?: string, signal?: AbortSignal) {
  return request<{ runIdExact: string }>(`/api${policyDetailsPath(base.id)}/run`, {
    method: 'POST', headers: policyWriteHeaders(base, token), signal, timeout: 60_000, skipErrorHandler: true,
  });
}

export function writeError(error: unknown) {
  return (error as {
    response?: { status?: number; data?: {
      currentRevisionExact?: string; activeRunIdExact?: string; existingRunIdExact?: string; field?: string;
    } };
  } | undefined)?.response;
}
