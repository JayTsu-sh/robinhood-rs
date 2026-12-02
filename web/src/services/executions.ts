import { request } from '@umijs/max';
import type { DirectoryScopeSummary } from './policyPreview';
import { policyWriteHeaders } from './policies';

export interface LatestRun {
  id: string;
  revision: string;
  state: string;
  startedAt: string | null;
  reason?: string | null;
  hasPendingOperations?: boolean;
}

export interface RunHistory {
  idExact: string;
  revisionExact: string;
  policyIdExact: string;
  state: string;
  startedAt: string | null;
  finishedAt?: string | null;
  policyName: string | null;
  activationMode: string | null;
  policyMode: string | null;
  isPoolMigration?: boolean;
  reason: string | null;
  candidateCount: number | null;
  estimatedBytesExact: string | null;
  triggerSource: 'scheduled' | 'manual';
  createdAt: string;
  operationResults?: OperationResults;
  hasPendingOperations?: boolean;
}

export interface RunDetail extends RunHistory {
  hasPendingOperations: boolean;
  directoryScope?: DirectoryScopeSummary;
}

export interface OperationResults {
  matchedCount: number;
  pendingCount: number;
  completedLogicalBytes: string;
  byState: Record<string, number>;
}

export interface OperationSummary extends OperationResults {
  byReason: { reason: string | null; count: number; byState: Record<string, number> }[];
}

export interface FileOperation {
  idExact: string;
  filesystem: string;
  fid: string;
  action: string;
  sizeExact: string;
  state: string;
  reason: string | null;
  attempted: boolean;
  attemptCount?: number | null;
  paths?: string[] | null;
  acceptedAt: string | null;
  finishedAt: string | null;
  lastCheckedAt: string | null;
  migrationPlan?: { sourcePool: string; targetPool: string; stripeCount: number; stripeSize: number };
  completionEvidence: Record<string, unknown> | null;
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

export const runGroupLabels = {
  running: '处理中的运行', paused: '已暂停', ended: '已结束的运行', exceptions: '有失败、跳过或待确认',
};
export type RunGroup = keyof typeof runGroupLabels;
export function parseRunGroup(value: string | null): RunGroup | undefined {
  return value && Object.prototype.hasOwnProperty.call(runGroupLabels, value) ? value as RunGroup : undefined;
}

export interface RunFilters {
  group?: RunGroup;
  policyId?: string;
  policyName?: string;
  runId?: string;
  state?: string;
  activationMode?: string;
}

export interface OperationFilters {
  state?: string;
  reason?: string;
  fid?: string;
  path?: string;
  exceptionsOnly?: true;
}

const readOptions = { timeout: 15_000, skipErrorHandler: true };

/** 逐页跳过无匹配的数据，避免只过滤当前游标页而漏查。 */
export async function listRuns(filters: RunFilters, beforeId: string | undefined, signal: AbortSignal) {
  const { group, policyName, ...serverFilters } = filters;
  const query = policyName?.trim().toLocaleLowerCase();
  const revision = query?.match(/^(?:修订\s*|v)?(\d+)$/)?.[1];
  let cursor = beforeId;
  const visited = new Set<string>();
  while (true) {
    const page = await request<CursorPage<RunHistory>>('/api/runs', {
      ...readOptions, params: { ...serverFilters, policyName: revision ? undefined : policyName, beforeId: cursor }, signal,
    });
    const items = page.items.filter((row) => {
      if (revision && !(row.policyName?.toLocaleLowerCase().includes(query!) || row.revisionExact === revision)) return false;
      if (group === 'running' && row.state !== 'running') return false;
      if (group === 'paused' && row.state !== 'paused') return false;
      if (group === 'ended' && ['queued', 'running', 'paused'].includes(row.state)) return false;
      if (group === 'exceptions' && !['failed', 'unknown', 'deferred'].some(state => (row.operationResults?.byState[state] ?? 0) > 0)) return false;
      return true;
    });
    if (items.length || page.nextCursor === null) return { ...page, items };
    if (visited.has(page.nextCursor) || page.nextCursor === cursor) throw new Error('执行记录分页游标未前进，请刷新后重试');
    visited.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export function getRun(id: string, signal: AbortSignal) {
  return request<RunDetail>(`/api/runs/${encodeURIComponent(id)}`, { ...readOptions, signal });
}

export interface RunStatistics {
  total: number;
  queued: number;
  running: number;
  paused: number;
  ended: number;
  exceptionRuns: number;
  completedObjects: number;
  failedObjects: number;
  completedLastDay: number;
  completedLogicalBytes: string;
}

export function getRunStatistics(signal: AbortSignal, policyId?: string) {
  return request<RunStatistics>('/api/runs/summary', { ...readOptions, params: { policyId }, signal });
}

interface RunTelemetry {
  controls: { action: string; occurredAtMillis: number }[];
  completions: { minute: number; logicalBytes: string }[];
}

export function getRunTelemetry(id: string, signal: AbortSignal) {
  return request<RunTelemetry>(`/api/runs/${encodeURIComponent(id)}/telemetry`, { ...readOptions, signal });
}

export type RunControl = 'pause' | 'resume' | 'cancel';

export function controlRun(id: string, action: RunControl, signal: AbortSignal, token?: string) {
  return request(`/api/runs/${encodeURIComponent(id)}/control`, {
    method: 'POST', data: { action }, headers: policyWriteHeaders(undefined, token),
    timeout: 60_000, signal, skipErrorHandler: true,
  });
}

export function listOperations(id: string, filters: OperationFilters, afterId: string | undefined, signal: AbortSignal) {
  return request<CursorPage<FileOperation>>(`/api/runs/${encodeURIComponent(id)}/operations`, {
    ...readOptions, params: { ...filters, afterId }, signal,
  });
}

export function summarizeOperations(id: string, filters: OperationFilters, signal: AbortSignal) {
  return request<OperationSummary>(`/api/runs/${encodeURIComponent(id)}/operations/summary`, {
    ...readOptions, params: filters, signal,
  });
}

export function runReportUrl(id: string, { state, reason, fid, path: filePath, exceptionsOnly }: OperationFilters) {
  const params = new URLSearchParams();
  if (state) params.set('state', state);
  if (reason) params.set('reason', reason);
  if (fid) params.set('fid', fid);
  if (filePath) params.set('path', filePath);
  const path = `/api/runs/${encodeURIComponent(id)}/reports/${exceptionsOnly ? 'exceptions' : 'run'}`;
  return params.size ? `${path}?${params}` : path;
}

export function operationStateFilterKey(exceptionsOnly?: true) {
  return exceptionsOnly ? 'exceptionState' : 'operationState';
}

export function operationFilters(params: URLSearchParams, exceptionsOnly?: true): OperationFilters {
  return {
    fid: params.get('fid') ?? undefined,
    path: params.get('path') ?? undefined,
    reason: params.get('reason') ?? undefined,
    state: params.get(operationStateFilterKey(exceptionsOnly)) ?? undefined,
    exceptionsOnly,
  };
}

export const runDetailsPath = (id: string) => `/runs/${id}`;

export function runHistoryPath(policyId: string) {
  return `/runs?${new URLSearchParams({ policyId: String(policyId) })}`;
}

export function executionFilters(params: URLSearchParams, values: Record<string, string | undefined>) {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(values)) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return next;
}
