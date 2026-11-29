/**
 * Chrome's tab audio stutters when a video plays faster than 1×: every few seconds it emits a run of exact
 * digital silence (both channels 0.0) and then carries on from where it stopped. Nothing is lost, the song is
 * only pushed later, so cutting those runs out restores it. Real music almost never holds exact zeros on both
 * channels mid-song, and only runs of at least `minRun` samples are cut.
 * @returns {{ left: Float32Array, right: Float32Array, removed: number, runs: number }}
 */
export function dropDigitalGaps(left, right, minRun = 256) {
  const n = left.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  let o = 0, removed = 0, runs = 0;
  let i = 0;
  while (i < n) {
    if (left[i] === 0 && right[i] === 0) {
      let j = i;
      while (j < n && left[j] === 0 && right[j] === 0) j++;
      if (j - i >= minRun) {
        removed += j - i;
        runs++;
      } else {
        outL.set(left.subarray(i, j), o);
        outR.set(right.subarray(i, j), o);
        o += j - i;
      }
      i = j;
    } else {
      outL[o] = left[i];
      outR[o] = right[i];
      o++;
      i++;
    }
  }
  return { left: outL.slice(0, o), right: outR.slice(0, o), removed, runs };
}
