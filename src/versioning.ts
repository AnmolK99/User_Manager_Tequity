import type { VersionSrc } from './store.js';

/** The version of one field value: (version_ts, version_src, version_id). design §7 */
export interface Version {
  ts: number; // ms
  src: VersionSrc;
  id: string;
}

/**
 * Returns > 0 if a is newer than b, < 0 if older, 0 if the same version.
 * 1. Newer version_ts wins.
 * 2. On a tie, 'sf' beats 'portal'. This is arbitrary, but every worker decides the same way.
 * 3. On a tie within one source, the larger version_id (string compare) wins.
 */
export function compareVersion(a: Version, b: Version): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.src !== b.src) return a.src === 'sf' ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}
