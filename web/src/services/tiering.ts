import { request } from '@umijs/max';

import { policyPoolPair, readEditablePolicy, type DirectoryScope } from '@/domain/tieringPolicy';
import type { LatestRun } from './executions';
import type { PolicyRevision } from './policies';

export interface TieringPolicy {
  id: string;
  revision: string;
  name: string;
  enabled: boolean;
  mode: 'preview' | 'enforced';
  editable: boolean;
  filesystem: string;
  sourcePool: string;
  targetPool: string;
  trigger?: string;
  directoryScope?: DirectoryScope;
  minResidence?: string;
  latestRun?: LatestRun;
}

export interface PoolResource {
  name: string;
  ostIndices: number[] | null;
  eligible: boolean;
  reason: string | null;
  capacity?: Capacity;
}

export interface Capacity {
  status: 'collected' | 'partial' | 'missing' | 'error';
  attemptedAt: number | null;
  sample: {
    observedAt: number;
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usedRatio: number;
  } | null;
  reason: string | null;
}

export interface OstResource {
  index: number;
  capacity: Capacity;
}

export interface MdtResource {
  name: string;
  inodes: Omit<Capacity, 'sample'> & {
    sample: {
      observedAt: number;
      totalInodes: number;
      usedInodes: number;
      availableInodes: number;
      usedRatio: number;
    } | null;
  };
}

export interface FilesystemResource {
  id: string;
  mountPath: string;
  mountStatus: 'mounted' | 'abnormal';
  collectionStatus: 'pending' | 'collected' | 'partial' | 'unavailable' | 'error';
  observedAt: number | null;
  /** Last complete successful collection, never the latest failed attempt. */
  dataUpdatedAt?: number | null;
  mount: { source: string; readOnly: boolean } | null;
  capacity: Capacity;
  pools: PoolResource[] | null;
  ostIndices?: number[] | null;
  osts?: OstResource[] | null;
  mdtNames?: string[] | null;
  mdts?: MdtResource[] | null;
  mdtReason?: string | null;
  tieringAvailable: boolean;
  readHeatConfigured?: boolean;
  reason: string | null;
}

function toTieringPolicy({ idExact, revisionExact, definition, latestRun }: PolicyRevision): TieringPolicy[] {
  const pair = policyPoolPair(definition);
  if (!pair) return [];
  return [{
    id: idExact, revision: revisionExact, ...pair, name: definition.metadata.name,
    enabled: definition.spec.enabled ?? true,
    mode: definition.spec.execution?.activation?.mode ?? 'preview',
    editable: readEditablePolicy(definition) !== null,
    filesystem: definition.spec.target.filesystem, directoryScope: definition.spec.target.directoryScope,
    trigger: definition.spec.trigger?.type, latestRun,
  }];
}

export async function listTieringPolicies(signal: AbortSignal, {
  includeLatestRun = false, configuredOnly = true,
}: { includeLatestRun?: boolean; configuredOnly?: boolean } = {}) {
  const rows = await request<PolicyRevision[]>('/api/policies', {
    params: includeLatestRun ? { configuredOnly, includeLatestRun } : { configuredOnly },
    signal,
    timeout: 15000,
    skipErrorHandler: true,
  });
  return rows.flatMap(toTieringPolicy);
}

export function listFilesystems(signal: AbortSignal) {
  return request<FilesystemResource[]>('/api/filesystems', { signal, timeout: 15000, skipErrorHandler: true });
}

export async function getFilesystem(id: string, signal: AbortSignal) {
  try {
    return await request<FilesystemResource>('/api/filesystems/detail', {
      params: { filesystem: id }, signal, timeout: 15000, skipErrorHandler: true,
    });
  } catch (error: unknown) {
    if ((error as { response?: { status?: number } } | null)?.response?.status === 404) return null;
    throw error;
  }
}

export function filesystemDetailsPath(id: string, health?: string | null) {
  const params = new URLSearchParams({ filesystem: id });
  if (health) params.set('health', health);
  return `/resources/detail?${params}`;
}
