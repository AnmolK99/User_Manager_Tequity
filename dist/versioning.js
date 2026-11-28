/**
 * Returns > 0 if a is newer than b, < 0 if older, 0 if the same version.
 * 1. Newer version_ts wins.
 * 2. On a tie, 'sf' beats 'portal'. This is arbitrary, but every worker decides the same way.
 * 3. On a tie within one source, the larger version_id (string compare) wins.
 */
export function compareVersion(a, b) {
    if (a.ts !== b.ts)
        return a.ts - b.ts;
    if (a.src !== b.src)
        return a.src === 'sf' ? 1 : -1;
    if (a.id === b.id)
        return 0;
    return a.id < b.id ? -1 : 1;
}
