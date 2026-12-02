/**
 * TRENCH RUN: ZERO master limiter (ported from STORMWAKE): stereo-linked look-ahead brick-wall limiter (AudioWorklet, self-contained).
 *
 * Guarantee: |output| <= `ceiling` for ANY input (including NaN/Infinity, which are treated as 0).
 * Method: per-sample required gain g[n] = min(1, ceiling / max(|L|,|R|)). A sliding minimum over the
 * last LOOKAHEAD+1 samples, then an instant-attack / exponential-release stage, then a boxcar mean
 * over LOOKAHEAD+1 samples gives a gain that is <= g at the delayed sample it is applied to, with a
 * smooth ramp (no hard-knee distortion). Output is delayed by LOOKAHEAD samples (3 ms). A final clamp
 * makes the bound unconditional against float rounding.
 *
 * Params (k-rate): ceiling (0.97), release seconds (0.12). Mirrors LIMITER_PARAMS in protocol.ts.
 */
class TrLimiter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'ceiling', defaultValue: 0.97, minValue: 0.1, maxValue: 1, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 0.12, minValue: 0.01, maxValue: 2, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    const sr = sampleRate;
    this.N = Math.max(8, Math.round(0.003 * sr)) + 1; // window length (lookahead + 1)
    this.dl = new Float32Array(this.N);
    this.dr = new Float32Array(this.N);
    this.w = 0; // write index into delay lines
    // monotonic deque for the sliding minimum of the required gain
    this.dqVal = new Float32Array(this.N + 1);
    this.dqIdx = new Float64Array(this.N + 1);
    this.dqHead = 0;
    this.dqTail = 0; // elements are [head, tail) modulo size
    this.dqSize = this.N + 1;
    this.n = 0; // absolute sample counter
    this.s = 1; // release-stage state
    this.box = new Float64Array(this.N).fill(1);
    this.boxSum = this.N;
    this.boxIdx = 0;
  }

  process(inputs, outputs, parameters) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const oL = out[0];
    const oR = out.length > 1 ? out[1] : null;
    const inp = inputs[0];
    const inL = inp && inp.length > 0 ? inp[0] : null;
    const inR = inp && inp.length > 1 ? inp[1] : inL;
    const len = oL.length;
    const cp = parameters.ceiling;
    const rp = parameters.release;
    let ceiling = cp.length ? cp[0] : 0.97;
    if (!(ceiling > 0.05)) ceiling = 0.05;
    if (ceiling > 1) ceiling = 1;
    let rel = rp.length ? rp[0] : 0.12;
    if (!(rel > 0.005)) rel = 0.005;
    const relA = 1 - Math.exp(-1 / (rel * sampleRate));
    const N = this.N;
    const dqSize = this.dqSize;
    const invN = 1 / N;

    for (let i = 0; i < len; i++) {
      let l = inL ? inL[i] : 0;
      let r = inR ? inR[i] : 0;
      if (!(l - l === 0)) l = 0; // NaN / Infinity guard (x - x is NaN for both)
      if (!(r - r === 0)) r = 0;

      // required gain for this input sample
      const a = Math.abs(l), b = Math.abs(r);
      const pk = a > b ? a : b;
      const g = pk > ceiling ? ceiling / pk : 1;

      // write to delay line and update the sliding minimum (window = last N samples)
      const w = this.w;
      this.dl[w] = l;
      this.dr[w] = r;
      const n = this.n;
      while (this.dqTail !== this.dqHead) {
        const last = (this.dqTail - 1 + dqSize) % dqSize;
        if (this.dqVal[last] >= g) this.dqTail = last; else break;
      }
      this.dqVal[this.dqTail] = g;
      this.dqIdx[this.dqTail] = n;
      this.dqTail = (this.dqTail + 1) % dqSize;
      while (this.dqIdx[this.dqHead] <= n - N) this.dqHead = (this.dqHead + 1) % dqSize;
      const m = this.dqVal[this.dqHead];

      // instant attack, exponential release
      let s = this.s + (1 - this.s) * relA;
      if (m < s) s = m;
      this.s = s;

      // boxcar mean of s over the same window
      const old = this.box[this.boxIdx];
      this.box[this.boxIdx] = s;
      this.boxIdx = this.boxIdx + 1 === N ? 0 : this.boxIdx + 1;
      this.boxSum += s - old;
      let gain = this.boxSum * invN;
      if (gain > 1) gain = 1;

      // delayed sample (oldest in the ring == written N-1 samples ago... use the slot we will overwrite next)
      const rd = w + 1 === N ? 0 : w + 1;
      let yl = this.dl[rd] * gain;
      let yr = this.dr[rd] * gain;
      if (yl > ceiling) yl = ceiling; else if (yl < -ceiling) yl = -ceiling;
      if (yr > ceiling) yr = ceiling; else if (yr < -ceiling) yr = -ceiling;
      oL[i] = yl;
      if (oR) oR[i] = yr;

      this.w = rd;
      this.n = n + 1;
    }
    // keep the running sum honest against drift
    if ((this.n & 0xfffff) < len) {
      let sum = 0;
      for (let k = 0; k < N; k++) sum += this.box[k];
      this.boxSum = sum;
    }
    return true;
  }
}

registerProcessor('tr-limiter', TrLimiter);
