// Adapted from elm-lsp-rust benchmarks/lib/stats.mjs.
// Copyright (c) 2026 Charles-André Assus. See LICENSE.

export const DRAWS = 4000;
export const SEED = 1;
export const MIN_TASKS = 10;

export function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function quantile(sorted, p) {
  const at = (sorted.length - 1) * p;
  const below = Math.floor(at);
  const above = Math.min(below + 1, sorted.length - 1);
  return sorted[below] + (sorted[above] - sorted[below]) * (at - below);
}

export const savedPercent = (without, withIt) =>
  without === 0 ? null : (100 * (without - withIt)) / without;

export function savedInterval(tasks, { draws = DRAWS, seed = SEED } = {}) {
  if (tasks.length < MIN_TASKS) return null;
  const random = generator(seed);
  const shares = [];
  for (let draw = 0; draw < draws; draw++) {
    let [without, withIt] = [0, 0];
    for (let pick = 0; pick < tasks.length; pick++) {
      const [baseline, lsp] = tasks[Math.floor(random() * tasks.length)];
      without += baseline;
      withIt += lsp;
    }
    const share = savedPercent(without, withIt);
    if (share === null) return null;
    shares.push(share);
  }
  shares.sort((a, b) => a - b);
  return [quantile(shares, 0.025), quantile(shares, 0.975)];
}

const logFactorials = [0];
function logFactorial(n) {
  for (let next = logFactorials.length; next <= n; next++) {
    logFactorials.push(logFactorials[next - 1] + Math.log(next));
  }
  return logFactorials[n];
}

const logChoose = (n, k) => logFactorial(n) - logFactorial(k) - logFactorial(n - k);

export function signP(first, second) {
  const n = first + second;
  let tail = 0;
  for (let k = 0; k <= Math.min(first, second); k++) {
    tail += Math.exp(logChoose(n, k) - n * Math.LN2);
  }
  return Math.min(1, 2 * tail);
}

export function signTest(tasks) {
  const firstMore = tasks.filter(([first, second]) => first > second).length;
  const secondMore = tasks.filter(([first, second]) => first < second).length;
  return {
    firstMore,
    secondMore,
    tied: tasks.length - firstMore - secondMore,
    signP: tasks.length === 0 ? null : signP(firstMore, secondMore),
  };
}
