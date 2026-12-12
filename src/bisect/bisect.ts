// Pure binary search — NO imports from git, checks, db, or fs layers.
// Preconditions (caller's responsibility):
//   n >= 2, isBad(0) === false (known-good), isBad(n-1) === true (known-bad).
// Returns the first index i ∈ [1, n-1] where isBad(i) === true.
// Returns -1 if n < 2 (degenerate).
export async function bisectFirstBad(
  n: number,
  isBad: (index: number) => boolean | Promise<boolean>
): Promise<number> {
  if (n < 2) return -1;
  const probed = new Set<number>();
  let lo = 1;
  let hi = n - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (probed.has(mid)) throw new Error(`bisect: duplicate probe at index ${mid}`);
    probed.add(mid);
    if (await isBad(mid)) hi = mid; // mid or earlier is the first bad
    else lo = mid + 1; // mid is good, look higher
  }
  return lo;
}
