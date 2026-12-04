/**
 * Cache-aware cost model (docs/DESIGN.md §4).
 * All costs are expressed in uncached-input-token equivalents.
 */

export function estimatePostCompactTokens(n, profile) {
  if (!Number.isFinite(n) || n <= 0) return 0;
  const ratio = Number.isFinite(profile?.postCompactRatio) ? profile.postCompactRatio : 0.12;
  const floor = Number.isFinite(profile?.postCompactFloor) ? profile.postCompactFloor : 8000;
  const est = Math.round(Math.max(floor, n * ratio));
  // Post-compact tokens cannot exceed current N (if N is already near floor, cap at 0.9 * N)
  return Math.min(est, Math.round(n * 0.9));
}

/**
 * Compute one-time marginal compaction cost, per-call savings, and total net benefit B.
 *
 * Hot:  C_cmp = N * max(0, h - hs) * d + O * r + S
 * Cold: C_cmp = O * r + S
 * Delta per subsequent call: (N - S) * (1 - h * d)
 * Benefit: B = kHat * Delta - C_cmp
 */
export function computeCompactionBenefit({
  n,
  s,
  h,
  hs = 0,
  d = 0.90,
  o = 1500,
  r = 5.0,
  kHat = 8,
  isCold = false,
}) {
  const safeN = Math.max(0, Number(n) || 0);
  const safeS = Math.max(0, Math.min(safeN, Number(s) || 0));
  const safeH = Math.max(0, Math.min(1, Number(h) || 0));
  const safeHs = Math.max(0, Math.min(1, Number(hs) || 0));
  const safeD = Math.max(0, Math.min(1, Number(d) || 0));
  const safeO = Math.max(0, Number(o) || 0);
  const safeR = Math.max(0, Number(r) || 0);
  const safeK = Math.max(0, Number(kHat) || 0);

  const cKeep = safeN * (1 - safeH * safeD);
  const cAfter = safeS * (1 - safeH * safeD);
  const delta = Math.max(0, cKeep - cAfter);

  const cachePenalty = isCold ? 0 : safeN * Math.max(0, safeH - safeHs) * safeD;
  const cCmp = cachePenalty + safeO * safeR + safeS;
  const benefit = safeK * delta - cCmp;

  return {
    cKeep: Math.round(cKeep),
    cAfter: Math.round(cAfter),
    delta: Math.round(delta),
    cCmp: Math.round(cCmp),
    benefit: Math.round(benefit),
    isCold: Boolean(isCold),
  };
}

/**
 * Expected net value E of optional idle_edge warm compaction (docs/DESIGN.md §4.5).
 * G = N * hs * d - O * r - S
 * L = N * (1 - hs * d) + O * r
 * E = pc * G - (1 - pc) * L
 */
export function computeIdleEdgeExpectedValue({
  n,
  s,
  hs = 0,
  d = 0.90,
  o = 1500,
  r = 5.0,
  pc = 0.5,
}) {
  const safeN = Math.max(0, Number(n) || 0);
  const safeS = Math.max(0, Math.min(safeN, Number(s) || 0));
  const safeHs = Math.max(0, Math.min(1, Number(hs) || 0));
  const safeD = Math.max(0, Math.min(1, Number(d) || 0));
  const safeO = Math.max(0, Number(o) || 0);
  const safeR = Math.max(0, Number(r) || 0);
  const safePc = Math.max(0, Math.min(1, Number(pc) || 0));

  const gain = safeN * safeHs * safeD - safeO * safeR - safeS;
  const loss = safeN * (1 - safeHs * safeD) + safeO * safeR;
  const expected = safePc * gain - (1 - safePc) * loss;

  return {
    gain: Math.round(gain),
    loss: Math.round(loss),
    expected: Math.round(expected),
  };
}
