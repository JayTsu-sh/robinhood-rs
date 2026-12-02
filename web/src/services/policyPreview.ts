import { request } from '@umijs/max';

export interface DirectoryScopeSummary {
  excludedByReason: Record<string, number>;
  deferredByReason: Record<string, number>;
}

export interface ReadHeatPreview {
  clients: string[];
  decay: { periodSeconds: number; percentage: number } | null;
  maxAgeSeconds: number | null;
  deferredByReason: Record<string, number>;
}

export interface PolicyPreview {
  revision: number | null;
  candidateCount: number;
  estimatedBytes: number;
  estimatedBytesExact?: string;
  resourceBindings: { kind: string; name: string; revision: number }[];
  directoryScope?: DirectoryScopeSummary;
  readHeat?: ReadHeatPreview;
  sampleFiles?: { fid: string; paths: string[]; rule: string | null; outcome: string; heatReason?: string }[];
}

export function previewPolicyDocument(document: object, signal: AbortSignal) {
  return request<PolicyPreview>('/api/policies/preview', {
    method: 'POST', data: document, signal, timeout: 60_000, skipErrorHandler: true,
  });
}
