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

export function filesystemDisplayNames(
  filesystems: { id: string; mount?: { source: string } | null }[],
  registrations?: ResourceRegistration[],
): Record<string, string> {
  const byId = new Map(registrations?.map((item) => [item.id, item]));
  const ids = new Set<string>([
    ...filesystems.map((item) => item.id),
    ...(registrations?.map((item) => item.id) ?? []),
  ]);
  const mountById = new Map(filesystems.map((item) => [item.id, item.mount?.source]));
  // Compare visible and accessible labels without rewriting the registered display names.
  const labelKey = (value: string) => value.trim().replace(/\s+/g, ' ');
  const duplicateKeys = (values: Iterable<string>) => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const value of values) {
      const key = labelKey(value);
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
    return duplicates;
  };
  const entries = [...ids].map((id) => {
    const registration = byId.get(id);
    const source = mountById.get(id) || registration?.source;
    const base = registration?.name || source?.match(/:\/([^/]+)/)?.[1] || id;
    const cluster = registration?.cluster?.name;
    return { id, base, cluster };
  });
  const duplicateBases = duplicateKeys(entries.map(({ base }) => base));
  const qualified = entries.map((entry) => {
    if (!duplicateBases.has(labelKey(entry.base))) return { ...entry, label: entry.base };
    return {
      ...entry,
      label: entry.cluster ? `${entry.cluster} / ${entry.base}` : `${entry.base} (#${entry.id})`,
    };
  });
  const labels = new Map<string, string>(qualified.map(({ id, label }) => [id, label]));
  for (;;) {
    const duplicates = duplicateKeys(labels.values());
    if (!duplicates.size) break;
    for (const [id, label] of labels) {
      if (duplicates.has(labelKey(label))) labels.set(id, `${label} [ID:${id}]`);
    }
  }
  return Object.fromEntries(labels);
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
