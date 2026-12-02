import type { TieringPolicy } from '@/services/tiering';
import type { DirectoryScope } from './tieringPolicy';

type MigrationPolicy = Pick<TieringPolicy, 'filesystem' | 'sourcePool' | 'targetPool' | 'enabled' |
  'mode' | 'trigger' | 'minResidence' | 'directoryScope'> & { id?: string };

function automaticallyMigrates(policy: MigrationPolicy) {
  return policy.enabled && policy.mode === 'enforced' &&
    (policy.trigger === 'periodic' || policy.trigger === 'pool_usage');
}

function covers(scope: DirectoryScope | undefined, root: string): boolean {
  if (!scope) return true;
  const contains = (parent: string, child: string) => parent === '/' || child === parent || child.startsWith(`${parent}/`);
  const scopeRoot = scopePath(scope.root);
  if (!contains(scopeRoot, root)) return false;
  if (scope.recursive === false && scopeRoot !== root) return false;
  return !scope.excludedSubtrees?.some((excluded) => contains(scopePath(excluded), root));
}

const scopePath = (path: string) => `/${path.split('/').filter(Boolean).join('/')}`;

/** Warnings are conservative about filters beyond the saved directory scope. */
export function migrationRisks(current: MigrationPolicy, policies: readonly TieringPolicy[]) {
  if (!automaticallyMigrates(current)) return [];
  return policies.filter((other) => {
    if (other.id === current.id || current.filesystem !== other.filesystem || !automaticallyMigrates(other) ||
      current.sourcePool !== other.targetPool || current.targetPool !== other.sourcePool ||
      (current.minResidence && other.minResidence)) return false;
    const root = scopePath(current.directoryScope?.root ?? '/');
    const otherRoot = scopePath(other.directoryScope?.root ?? '/');
    const sharedRoot = root.length >= otherRoot.length ? root : otherRoot;
    return covers(current.directoryScope, sharedRoot) && covers(other.directoryScope, sharedRoot);
  }).map((other) => ({ policy: other, currentMissing: !current.minResidence, otherMissing: !other.minResidence }));
}

export type MigrationRisk = ReturnType<typeof migrationRisks>[number];
