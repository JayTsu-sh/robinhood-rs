import { request } from '@umijs/max';
import { policyWriteHeaders } from './policies';
import type { FilesystemResource } from './tiering';

export interface LustreCluster {
  id: string;
  name: string;
}

export interface ResourceRegistration {
  id: string;
  name: string;
  cluster?: LustreCluster | null;
  owner: 'deployment' | 'external' | 'daemon';
  path: string;
  source: string;
  options: string[];
  autoMount: boolean;
  desiredMounted: boolean;
  mounted?: boolean;
  lastMountError?: string;
  removePending?: boolean;
}

interface ResourceManagement {
  canCreateMount: boolean;
  resources: ResourceRegistration[];
  availableMounts: { path: string; source: string }[];
}

export type PolicyFilesystem = FilesystemResource & { registration?: ResourceRegistration };

/** Select labels must also be distinct after the browser collapses whitespace. */
export function distinctNames(entries: { id: string; name: string }[]): Record<string, string> {
  const names = new Map(entries.map(({ id, name }) => [id, name]));
  for (;;) {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    const key = (name: string) => name.trim().replace(/\s+/g, ' ');
    for (const name of names.values()) {
      if (seen.has(key(name))) duplicates.add(key(name));
      seen.add(key(name));
    }
    if (!duplicates.size) return Object.fromEntries(names);
    for (const [id, name] of names) {
      if (duplicates.has(key(name))) names.set(id, `${name} [ID:${id}]`);
    }
  }
}

export function policyFilesystemNames(registrations: ResourceRegistration[]) {
  return distinctNames(registrations.map(({ id, name, cluster }) => ({
    id, name: `${cluster?.name ?? '未归属'} / ${name || id}`,
  })));
}

export function policyFilesystemLabel(names: Record<string, string> | undefined, id: string) {
  if (!names) return `集群信息暂不可用 / ${id}`;
  return Object.hasOwn(names, id) ? names[id] : `未注册 / ${id}`;
}

export function withLiveMountStatus(resource: FilesystemResource, registration?: ResourceRegistration): FilesystemResource {
  if (registration?.mounted === undefined || registration.path !== resource.mountPath) return resource;
  const mountStatus = registration.mounted ? 'mounted' : 'unmounted';
  if (mountStatus === resource.mountStatus) return resource;
  // Mount info can confirm the mount even when the collection attempt timed out.
  if (registration.mounted && resource.mountStatus === 'unknown') return { ...resource, mountStatus };

  const reason = registration.mounted ? 'collection_pending' : 'not_a_lustre_mount';
  return {
    ...resource,
    mountStatus,
    collectionStatus: registration.mounted ? 'pending' : 'unavailable',
    observedAt: null,
    mount: null,
    capacity: { status: 'missing', attemptedAt: null, sample: null, reason: null },
    pools: null,
    ostIndices: null,
    osts: null,
    mdtNames: null,
    mdts: null,
    mdtReason: null,
    tieringAvailable: false,
    reason,
  };
}

const endpoint = '/api/filesystems/management';

export function listResourceManagement(signal: AbortSignal) {
  return request<ResourceManagement>(endpoint, { signal, timeout: 15_000, skipErrorHandler: true });
}

export interface ResourceRemovalCheck {
  reasons: string[];
  hasAssociatedPolicies: boolean;
}

export function checkResourceRemoval(id: string, signal: AbortSignal) {
  return request<ResourceRemovalCheck>(`${endpoint}/${encodeURIComponent(id)}`, {
    signal, timeout: 15_000, skipErrorHandler: true,
  });
}

export function writeResource(
  path: string, data: object, signal: AbortSignal, token?: string,
) {
  return request<ResourceRegistration | undefined>(endpoint + path, {
    method: 'POST', data, signal, headers: policyWriteHeaders(undefined, token),
    timeout: 75_000, skipErrorHandler: true,
  });
}
