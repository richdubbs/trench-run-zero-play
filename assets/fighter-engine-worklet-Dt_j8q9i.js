/**
 * TRENCH RUN: ZERO fighter-engine-worklet.js  (AudioWorkletGlobalScope, plain JS, fully self-contained: NO import / export)
 *
 * Registers `tr-engine` (mono): one fighter propulsion voice.
 *
 *   dual resonant turbine whine   two counter-rotating spools (non-integer ratio) with harmonics, pushed through a tracking
 *                                 resonance, pitch follows `spool` (0.2 idle .. 1) and `doppler`; G strain lifts it, slip flutters it
 *   pink-noise roar               Kellet pink noise through a band-pass whose centre and level follow throttle / speed, strained by
 *                                 bank G, plus an air-rush hiss with speed and an air-scrape band while drifting (slip)
 *   combustor sub                 low rumble + a clipped sub sine so it is audible on laptop speakers
 *   Overdrive (boost edges)       rising: ignition punch (125 -> 48 Hz drop + noise sweep), then the twin-stage supersonic crackle
 *                                 (Poisson pops through two bands + sizzle) with the whine stepping up at stage 2;
 *                                 falling: a spool-down whistle that glides to ~500 Hz and one last pop
 *   shock                         hull hit / impact: sub thump 88 -> 38 Hz + slap, dips the spool for a moment
 *
 * Engine classes 0..8 (engineClassOf: six craft, raider 6, ace 7, gunship 8) are TIMBRE FAMILIES: one voice whose voicing
 * parameters glide to the class row over ~40 ms (so a class change crossfades, never clicks).
 *
 * Rules honoured: no allocation in process(); every param smoothed in-processor; deterministic PRNG seeded from
 * processorOptions.seed; output soft-limited and NaN / Infinity guarded (a poisoned state is reset, never output); a voice whose
 * gain is 0 (and whose smoothed gain has decayed) skips all DSP and writes zeros; `sampleRate` is read per instance.
 * Names / params / ranges mirror src/audio/protocol.ts (tests/audiocore-worklets.test.ts asserts it).
 */

const TAU = 6.283185307179586;
const BLK = 32; // control block: filter coefficients and smoothing are recomputed once per block

const DESC = [
  { name: 'spool', defaultValue: 0.2, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
  { name: 'throttle', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
  { name: 'speed', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
  { name: 'gLoad', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
  { name: 'slip', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
  { name: 'boost', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
  { name: 'cls', defaultValue: 0, minValue: 0, maxValue: 8, automationRate: 'k-rate' },
  { name: 'doppler', defaultValue: 1, minValue: 0.5, maxValue: 2, automationRate: 'k-rate' },
  { name: 'gain', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
  { name: 'shockSeq', defaultValue: 0, minValue: 0, maxValue: 1e6, automationRate: 'k-rate' },
  { name: 'shockEnergy', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
];

// ───────────────────────────── tiny DSP kit ─────────────────────────────

const SIN_N = 4096;
const SIN_MASK = SIN_N - 1;
const SIN_T = new Float64Array(SIN_N + 1);
for (let i = 0; i <= SIN_N; i++) SIN_T[i] = Math.sin((TAU * i) / SIN_N);

/** sine of a phase in cycles (periodic, linear-interpolated table). The index is masked so a stray phase can never read out of bounds. */
function sinp(p) {
  const x = p * SIN_N;
  const i = x | 0;
  const j = i & SIN_MASK;
  const a = SIN_T[j];
  return a + (SIN_T[j + 1] - a) * (x - i);
}

/** smooth odd saturator, exactly +-1 beyond |x| >= 3 (C1) */
function sclip(x) {
  if (x >= 3) return 1;
  if (x <= -3) return -1;
  return (x * (27 + x * x)) / (27 + 9 * x * x);
}

/** xorshift32 -> [-1, 1). `st` is an Int32Array(1). */
function rnd(st) {
  let s = st[0];
  s ^= s << 13;
  s ^= s >>> 17;
  s ^= s << 5;
  st[0] = s;
  return s * 4.656612873077393e-10;
}

function mixSeed(seed) {
  let s = Math.imul((seed | 0) ^ 0x9e3779b9, 0x85ebca6b);
  s ^= s >>> 13;
  s = Math.imul(s, 0xc2b2ae35);
  s ^= s >>> 16;
  return s === 0 ? 0x1234567 : s | 0;
}

/** sanitised read of a k-rate (length 1) or a-rate (length 128) param into dst[idx]; NaN -> default, out of range -> clamped */
function readInto(dst, idx, parameters, name, def, lo, hi) {
  const a = parameters[name];
  let v = def;
  if (a !== undefined && a !== null && a.length > 0) {
    v = a[0];
    if (v !== v) v = def;
    else if (v < lo) v = lo;
    else if (v > hi) v = hi;
  }
  dst[idx] = v;
}

const coefTau = (tau, sr, n) => 1 - Math.exp(-n / (Math.max(1e-4, tau) * sr));

// Biquad pool: 7 doubles per filter [b0 b1 b2 a1 a2 z1 z2], transposed direct form II (RBJ cookbook).
function bq(c, o, x) {
  const y = c[o] * x + c[o + 5];
  c[o + 5] = c[o + 1] * x - c[o + 3] * y + c[o + 6];
  c[o + 6] = c[o + 2] * x - c[o + 4] * y;
  return y;
}
// d = [fc, q, sampleRate] (scratch Float64Array: no boxed doubles on the audio thread)
function bqLP(c, o, d) {
  const sr = d[2];
  let fc = d[0];
  if (fc > sr * 0.45) fc = sr * 0.45; else if (fc < 10) fc = 10;
  const w = (TAU * fc) / sr, cs = Math.cos(w), al = Math.sin(w) / (2 * d[1]), a0 = 1 / (1 + al);
  c[o] = (1 - cs) * 0.5 * a0; c[o + 1] = (1 - cs) * a0; c[o + 2] = c[o]; c[o + 3] = -2 * cs * a0; c[o + 4] = (1 - al) * a0;
}
function bqHP(c, o, d) {
  const sr = d[2];
  let fc = d[0];
  if (fc > sr * 0.45) fc = sr * 0.45; else if (fc < 10) fc = 10;
  const w = (TAU * fc) / sr, cs = Math.cos(w), al = Math.sin(w) / (2 * d[1]), a0 = 1 / (1 + al);
  c[o] = (1 + cs) * 0.5 * a0; c[o + 1] = -(1 + cs) * a0; c[o + 2] = c[o]; c[o + 3] = -2 * cs * a0; c[o + 4] = (1 - al) * a0;
}
/** band-pass, constant 0 dB peak gain */
function bqBP(c, o, d) {
  const sr = d[2];
  let fc = d[0];
  if (fc > sr * 0.45) fc = sr * 0.45; else if (fc < 10) fc = 10;
  const w = (TAU * fc) / sr, cs = Math.cos(w), al = Math.sin(w) / (2 * d[1]), a0 = 1 / (1 + al);
  c[o] = al * a0; c[o + 1] = 0; c[o + 2] = -al * a0; c[o + 3] = -2 * cs * a0; c[o + 4] = (1 - al) * a0;
}

// biquad slots
const B_RES = 0, B_ROAR = 7, B_ROARLP = 14, B_SCRAPE = 21, B_CRK1 = 28, B_CRK2 = 35, B_IGN = 42, B_AIR = 49, B_SLAP = 56, B_NSLOT = 63;

// ───────────────────────────── class voicings ─────────────────────────────
// per class: [f1Lo, f1Hi, ratio2, whineGain, roarGain, roarLo, roarHi, roarQ, subGain, subHz, harm, crackGain]
// Hz at spool 0 / spool 1 for the first spool; the second spool sits at f1 * ratio2 (non-integer = shimmering beat)
const NV = 12;
const VOICING = new Float64Array([
  /* 0 ARWING   balanced ion turbine   */ 620, 3900, 1.472, 1.00, 1.00, 520, 2600, 0.80, 1.00, 52, 0.70, 1.00,
  /* 1 CORSAIR  heavy twin             */ 430, 2700, 1.334, 0.92, 1.25, 380, 2100, 0.70, 1.35, 44, 0.90, 1.10,
  /* 2 KESTREL  light, fast            */ 840, 5200, 1.521, 1.05, 0.78, 700, 3300, 0.85, 0.70, 60, 0.55, 0.90,
  /* 3 AEGIS    armoured brute         */ 360, 2300, 1.251, 0.85, 1.45, 300, 1800, 0.65, 1.60, 40, 1.00, 1.15,
  /* 4 SABRE    sleek knife            */ 720, 4700, 1.498, 1.00, 0.95, 640, 3000, 0.85, 0.85, 56, 0.50, 1.35,
  /* 5 SERAPH   otherworldly, pure     */ 930, 3500, 1.500, 1.18, 0.62, 800, 2400, 0.95, 0.80, 64, 0.22, 0.75,
  /* 6 RAIDER   raspy interceptor      */ 1040, 5900, 1.414, 0.88, 0.95, 900, 3600, 0.90, 0.60, 70, 1.10, 0.95,
  /* 7 ACE      crimson, growling      */ 780, 4900, 1.618, 0.96, 1.10, 560, 2900, 0.75, 1.15, 48, 0.85, 1.50,
  /* 8 GUNSHIP  low rumbling hauler    */ 280, 1500, 1.200, 0.70, 1.60, 240, 1400, 0.60, 1.85, 36, 1.00, 0.90,
]);

// level constants (measured RMS in tests/audiocore-worklets.test.ts, then trimmed by ear: tune here)
const WHINE_G = 0.058, ROAR_G = 1.5, AIR_G = 0.3, SCRAPE_G = 0.9, SUB_G = 0.12, RUMBLE_G = 1.3;
const IGN_PUNCH = 0.42, IGN_NOISE = 0.9, CRACK_G = 3.0, SIZZLE_G = 0.1, WHISTLE_G = 0.07, SHOCK_SUB = 0.62, SHOCK_SLAP = 1.2;
const OUT_TRIM = 0.85;

// whine partial multipliers relative to f1: spool A (1, 2, 3), spool B (r2, 2*r2, r2 * 1.011); amplitudes before `harm` scaling
const WH_AMP = [1.0, 0.5, 0.22, 0.8, 0.35, 0.45];

// control values for one block (Float64Array K), written by block() and read by the stages
const K_FC0 = 0, K_FC1 = 1, K_WH = 2, K_ROAR = 3, K_AIR = 4, K_SCR = 5, K_SUB = 6, K_SUBF = 7, K_RUM = 8, K_CRKRATE = 9, K_CRKLVL = 10, K_SIZZ = 11,
  K_HARM = 12, K_R2 = 13, K_DOP = 14, K_BT = 15, K_FT = 16, K_ST = 17, K_SHAMP = 18, K_WHF0 = 19, K_GAIN = 20, K_IGN = 21, K_N = 24;
// persistent scalar state (Float64Array S): typed-array stores never box a double
const S_SPOOL = 0, S_THR = 1, S_SPD = 2, S_GL = 3, S_SLIP = 4, S_DOP = 5, S_BENV = 6, S_STAGE = 7, S_DIP = 8, S_RUM1 = 9, S_RUM2 = 10, S_SLOWN = 11,
  S_SIZZ = 12, S_SL1 = 13, S_SL2 = 14, S_SUBPH = 15, S_POP = 16, S_SHPH = 17, S_IGNPH = 18, S_WHPH = 19, S_LFO = 20, S_LFO2 = 21, S_F1P = 22,
  S_GS = 23, S_FADE = 24, S_BT = 25, S_FT = 26, S_ST = 27, S_SHAMP = 28, S_WHF0 = 29, S_N = 32;

/*
 * Architecture: process() walks the 128-frame quantum in blocks of BLK samples. Per block, block() smooths the params, derives the control values
 * and runs the STAGES, each its own small method over the shared block buffer (whine, roar, sub, crackle, ignition, whistle, shock, finish).
 * Stages are separate on purpose: V8 inlines the per-sample helpers (sinp, bq, rnd) into a caller only up to a cumulative budget, and a helper
 * left as a real call returns its double boxed (a heap allocation per sample). Small stages keep every helper inlined (tests/audiocore-worklets
 * asserts < 48 B per quantum with every layer active).
 */
class FighterEngine extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return DESC;
  }

  constructor(options) {
    super(options);
    const po = options && options.processorOptions;
    let seed = 1;
    if (po && typeof po.seed === 'number' && po.seed === po.seed && Math.abs(po.seed) < 1e15) seed = Math.floor(po.seed);
    const sr = sampleRate; // read per instance, NEVER at module scope
    this.sr = sr;
    this.isr = 1 / sr;
    this.fmax = sr * 0.45;
    this.rs = new Int32Array(1);
    this.rs[0] = mixSeed(seed);

    // smoothing coefficients per BLK samples
    this.aSpool = coefTau(0.07, sr, BLK);
    this.aThr = coefTau(0.04, sr, BLK);
    this.aSpd = coefTau(0.12, sr, BLK);
    this.aG = coefTau(0.05, sr, BLK);
    this.aSlip = coefTau(0.06, sr, BLK);
    this.aDop = coefTau(0.035, sr, BLK);
    this.aGain = coefTau(0.02, sr, BLK);
    this.aVoc = coefTau(0.04, sr, BLK); // class crossfade ~ 40 ms
    this.aBoostUp = coefTau(0.06, sr, BLK);
    this.aBoostDn = coefTau(0.5, sr, BLK);
    this.aStage = coefTau(0.22, sr, BLK);
    this.aStageDn = coefTau(0.4, sr, BLK);
    this.aDip = coefTau(0.18, sr, BLK);
    this.aRum = 1 - Math.exp((-TAU * 70) / sr);
    this.aSlow = 1 - Math.exp((-TAU * 4) / sr);
    this.aSizz = 1 - Math.exp((-TAU * 40) / sr);
    this.popDec = Math.exp(-1 / (0.0035 * sr));

    this.rd = new Float64Array(12); // sanitised params of the current quantum
    this.rd[0] = 0.2; this.rd[7] = 1; this.rd[8] = 1;
    this.dsc = new Float64Array(3); // filter design scratch [fc, q, sr]
    this.dsc[2] = sr;
    this.bq = new Float64Array(B_NSLOT);
    this.vp = new Float64Array(NV); // smoothed voicing
    this.ph = new Float64Array(6); // whine phases
    this.pk = new Float64Array(7); // pink noise state
    this.K = new Float64Array(K_N);
    this.S = new Float64Array(S_N);
    this.buf = new Float64Array(BLK);
    for (let i = 0; i < 6; i++) this.ph[i] = (mixSeed(seed + i * 7919) >>> 0) / 4294967296;

    this.asleep = true;
    this.boostOn = false;
    this.prevBoost = false;
    this.lastSeq = 0;
    this.resetState();
    this.snapVoicing(0);
    this.prime();
  }

  resetState() {
    this.bq.fill(0);
    this.pk.fill(0);
    const S = this.S, rd = this.rd;
    S.fill(0);
    S[S_SPOOL] = rd[0]; S[S_THR] = rd[1]; S[S_SPD] = rd[2]; S[S_GL] = rd[3]; S[S_SLIP] = rd[4]; S[S_DOP] = rd[7];
    S[S_F1P] = 800; S[S_BT] = 99; S[S_FT] = 99; S[S_ST] = 99; S[S_FADE] = 1; S[S_WHF0] = 3000;
    const dsc = this.dsc;
    dsc[0] = 7000; dsc[1] = 0.7; bqLP(this.bq, B_ROARLP, dsc);
    dsc[0] = 1100; dsc[1] = 0.9; bqBP(this.bq, B_CRK1, dsc);
    dsc[0] = 3300; dsc[1] = 1.2; bqBP(this.bq, B_CRK2, dsc);
    dsc[0] = 3600; dsc[1] = 0.7; bqHP(this.bq, B_AIR, dsc);
    dsc[0] = 700; dsc[1] = 0.7; bqLP(this.bq, B_SLAP, dsc);
  }

  /** a poisoned phase would stay NaN forever: phases live outside resetState, so wipe them separately */
  sanitizePhases() {
    const ph = this.ph;
    for (let i = 0; i < 6; i++) if (!(ph[i] - ph[i] === 0)) ph[i] = 0;
  }

  snapVoicing(cls) {
    const o = cls * NV;
    for (let k = 0; k < NV; k++) this.vp[k] = VOICING[o + k];
  }

  clsIndex() {
    const c = Math.round(this.rd[6]);
    return c < 0 ? 0 : c > 8 ? 8 : c;
  }

  /**
   * Runs every layer once (Overdrive ignition + crackle, drift scrape, whistle, shock, a class change) over a scratch buffer so that the JIT sees
   * type feedback for all branches before the first real quantum: a layer first used mid-session would otherwise deoptimise the hot stages.
   * Leaves the voice asleep and freshly reset.
   */
  prime() {
    const rd = this.rd, S = this.S, scratch = new Float32Array(BLK);
    rd[0] = 0.8; rd[1] = 0.8; rd[2] = 0.6; rd[3] = 0.6; rd[4] = 0.6; rd[5] = 1; rd[6] = 0; rd[7] = 1; rd[8] = 1; rd[10] = 0.6;
    S[S_GS] = 1; S[S_FADE] = 1; this.asleep = false;
    this.boostOn = true; S[S_BT] = 0; S[S_FT] = 99; S[S_ST] = 0; S[S_SHAMP] = 0.6; S[S_POP] = 1;
    for (let b = 0; b < 60; b++) {
      if (b === 30) { rd[6] = 6; this.boostOn = false; S[S_FT] = 0; S[S_WHF0] = 3000; S[S_POP] = 1; rd[4] = 0; }
      this.block(scratch, 0, BLK);
    }
    this.boostOn = false;
    this.asleep = true;
    this.prevBoost = false;
    rd[0] = 0.2; rd[1] = 0; rd[2] = 0; rd[3] = 0; rd[4] = 0; rd[5] = 0; rd[6] = 0; rd[7] = 1; rd[8] = 1; rd[10] = 0;
    this.resetState(); this.snapVoicing(0); this.sanitizePhases();
  }

  /** wake-from-silence (and NaN recovery) re-snaps every smoothed value, so a stale burst can never sound */
  wake() {
    this.resetState();
    this.snapVoicing(this.clsIndex());
    this.sanitizePhases();
    const S = this.S;
    S[S_GS] = this.rd[8];
    S[S_FADE] = 0; // 20 ms linear fade-in
    S[S_F1P] = this.vp[0];
    this.asleep = false;
  }

  process(inputs, outputs, parameters) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const o0 = out[0];
    const n = o0.length;
    if (n === 0) return true;
    const nch = out.length;
    const rd = this.rd, S = this.S;

    // ----- silent-voice fast path: gain 0 and the smoothed gain has fallen away. Nothing else is read.
    readInto(rd, 8, parameters, 'gain', 1, 0, 2);
    if (rd[8] <= 0 && S[S_GS] < 1e-4) {
      for (let c = 0; c < nch; c++) out[c].fill(0);
      this.asleep = true;
      S[S_GS] = 0;
      return true;
    }

    readInto(rd, 0, parameters, 'spool', 0.2, 0, 1);
    readInto(rd, 1, parameters, 'throttle', 0, 0, 1);
    readInto(rd, 2, parameters, 'speed', 0, 0, 1);
    readInto(rd, 3, parameters, 'gLoad', 0, 0, 1);
    readInto(rd, 4, parameters, 'slip', 0, 0, 1);
    readInto(rd, 5, parameters, 'boost', 0, 0, 1);
    readInto(rd, 6, parameters, 'cls', 0, 0, 8);
    readInto(rd, 7, parameters, 'doppler', 1, 0.5, 2);
    readInto(rd, 9, parameters, 'shockSeq', 0, 0, 1e6);
    readInto(rd, 10, parameters, 'shockEnergy', 0, 0, 1);
    const boostOn = rd[5] > 0.5;
    const seq = Math.round(rd[9]);

    if (this.asleep) {
      this.wake();
      this.lastSeq = seq; // a stale counter must not fire a thump on wake
      this.prevBoost = boostOn;
      S[S_BENV] = boostOn ? 1 : 0; // a voice woken mid-Overdrive does not replay the ignition
      S[S_STAGE] = boostOn ? 1 : 0;
    }

    // ----- discrete events: sequence counter / edges, sample-accurate to the quantum
    if (seq !== this.lastSeq) {
      this.lastSeq = seq;
      S[S_ST] = 0;
      S[S_SHAMP] = rd[10];
      const d = 0.3 * rd[10];
      if (d > S[S_DIP]) S[S_DIP] = d;
    }
    if (boostOn !== this.prevBoost) {
      this.prevBoost = boostOn;
      if (boostOn) { S[S_BT] = 0; S[S_FT] = 99; S[S_IGNPH] = 0; } else { S[S_FT] = 0; S[S_BT] = 99; S[S_WHF0] = S[S_F1P] * 1.25; S[S_WHPH] = 0; S[S_POP] = 1; }
    }
    this.boostOn = boostOn;

    let pos = 0;
    while (pos < n) {
      const m = n - pos < BLK ? n - pos : BLK;
      this.block(o0, pos, m);
      pos += m;
    }
    for (let c = 1; c < nch; c++) out[c].set(o0);
    return true;
  }

  /** one control block: smoothing, coefficients, control values, then the stages over `m` samples into o0[pos..] */
  block(o0, pos, m) {
    const rd = this.rd, S = this.S, K = this.K, bqp = this.bq, dsc = this.dsc, vp = this.vp, isr = this.isr;
    const blkSec = m * isr;

    // ----- smoothing
    S[S_SPOOL] += (rd[0] - S[S_SPOOL]) * this.aSpool;
    S[S_THR] += (rd[1] - S[S_THR]) * this.aThr;
    S[S_SPD] += (rd[2] - S[S_SPD]) * this.aSpd;
    S[S_GL] += (rd[3] - S[S_GL]) * this.aG;
    S[S_SLIP] += (rd[4] - S[S_SLIP]) * this.aSlip;
    S[S_DOP] += (rd[7] - S[S_DOP]) * this.aDop;
    S[S_GS] += (rd[8] - S[S_GS]) * this.aGain;
    const on = this.boostOn;
    S[S_BENV] += ((on ? 1 : 0) - S[S_BENV]) * (on ? this.aBoostUp : this.aBoostDn);
    const bt0 = S[S_BT], ft0 = S[S_FT], st0 = S[S_ST]; // times at the START of this block
    const stageT = on && bt0 >= 0.35 ? 1 : 0; // twin-stage: the second stage lights 0.35 s after the ignition
    S[S_STAGE] += (stageT - S[S_STAGE]) * (stageT > S[S_STAGE] ? this.aStage : this.aStageDn);
    S[S_DIP] -= S[S_DIP] * this.aDip; // spool dip recovers (tau 0.18 s)
    if (S[S_DIP] < 1e-5) S[S_DIP] = 0;
    const o = this.clsIndex() * NV;
    for (let k = 0; k < NV; k++) vp[k] += (VOICING[o + k] - vp[k]) * this.aVoc;
    if (S[S_BT] < 90) { S[S_BT] += blkSec; if (S[S_BT] > 8) S[S_BT] = 99; }
    if (S[S_FT] < 90) { S[S_FT] += blkSec; if (S[S_FT] > 8) S[S_FT] = 99; }
    if (S[S_ST] < 90) { S[S_ST] += blkSec; if (S[S_ST] > 8) S[S_ST] = 99; }
    if (S[S_FADE] < 1) { S[S_FADE] += blkSec / 0.02; if (S[S_FADE] > 1) S[S_FADE] = 1; }

    const spool = S[S_SPOOL], thr = S[S_THR], spd = S[S_SPD], gl = S[S_GL], slip = S[S_SLIP], dop = S[S_DOP], bEnv = S[S_BENV], stage = S[S_STAGE], dip = S[S_DIP];

    // ----- whine frequency target for this block (interpolated per sample inside the stage)
    const sp = Math.pow(spool < 0 ? 0 : spool, 1.15);
    let f1 = (vp[0] + (vp[1] - vp[0]) * sp) * dop * (1 + 0.05 * gl) * (1 + 0.22 * stage) * (1 - 0.1 * dip);
    f1 *= 1 - 0.035 * slip * (0.5 + 0.5 * sinp(S[S_LFO]));
    let lfo = S[S_LFO] + 7.3 * blkSec; if (lfo >= 1) lfo -= 1; S[S_LFO] = lfo;
    let lfo2 = S[S_LFO2] + 11 * blkSec; if (lfo2 >= 1) lfo2 -= 1; S[S_LFO2] = lfo2;
    K[K_FC0] = S[S_F1P];
    K[K_FC1] = f1;
    S[S_F1P] = f1;

    // ----- coefficients
    const thrust = 0.2 + 0.55 * thr + 0.25 * spd;
    const roarC = (vp[5] + (vp[6] - vp[5]) * thrust) * dop * (1 + 0.35 * gl) * (1 + 0.15 * bEnv);
    dsc[0] = roarC; dsc[1] = vp[7]; bqBP(bqp, B_ROAR, dsc);
    dsc[0] = f1 * 2; dsc[1] = 7; bqBP(bqp, B_RES, dsc); // the resonance that makes the whine "sing"
    const sinL2 = sinp(lfo2);
    if (slip > 0.004) { dsc[0] = 2300 * dop * (1 + 0.25 * sinL2); dsc[1] = 2.2; bqBP(bqp, B_SCRAPE, dsc); }
    const ign = bt0 < 0.6 ? 1 : 0;
    if (ign) {
      const sw = bt0 < 0.25 ? bt0 * 4 : 1;
      dsc[0] = 500 * Math.pow(5.6, sw) * dop; dsc[1] = 1.4; bqBP(bqp, B_IGN, dsc);
    }

    // ----- control-rate amplitudes
    K[K_WH] = WHINE_G * vp[3] * (0.25 + 0.75 * sp) * (1 + 0.18 * gl) * (1 + 0.15 * stage);
    K[K_ROAR] = ROAR_G * vp[4] * (0.05 + 0.82 * Math.pow(thr, 1.35) + 0.28 * bEnv) * (1 + 0.5 * gl) * (0.78 + 0.22 * spd) * (0.35 + 0.65 * thrust);
    K[K_AIR] = AIR_G * spd * spd * (0.6 + 0.4 * thr);
    K[K_SCR] = SCRAPE_G * slip * (0.75 + 0.25 * sinL2);
    K[K_SUB] = SUB_G * vp[8] * (0.35 + 0.65 * thr);
    K[K_SUBF] = vp[9] * (0.8 + 0.5 * spool) * (1 - 0.15 * dip);
    K[K_RUM] = RUMBLE_G * vp[8] * (0.25 + 0.75 * thr);
    K[K_CRKRATE] = (12 + 30 * thr) * bEnv * (0.35 + 0.65 * stage) * vp[11];
    K[K_CRKLVL] = CRACK_G * vp[11];
    K[K_SIZZ] = SIZZLE_G * stage * bEnv * (0.4 + 0.6 * thr);
    K[K_HARM] = vp[10];
    K[K_R2] = vp[2];
    K[K_DOP] = dop;
    K[K_BT] = bt0; K[K_FT] = ft0; K[K_ST] = st0;
    K[K_SHAMP] = S[S_SHAMP];
    K[K_WHF0] = S[S_WHF0];
    K[K_GAIN] = S[S_GS] * S[S_FADE] * OUT_TRIM;
    K[K_IGN] = ign;

    // ----- stages
    this.stageWhine(m);
    this.stageRoar(m);
    this.stageSub(m);
    if (K[K_CRKRATE] > 0 || S[S_POP] > 1e-4 || K[K_SIZZ] > 1e-4) this.stageCrackle(m);
    if (ign) this.stageIgnition(m);
    if (ft0 < 1.2) this.stageWhistle(m);
    if (st0 < 1.0) this.stageShock(m);
    else S[S_SHAMP] = 0;
    if (this.stageFinish(o0, pos, m)) {
      // poisoned state: the block was output as silence; wipe everything so the next block starts clean
      this.resetState(); this.snapVoicing(this.clsIndex()); this.sanitizePhases();
    }
  }

  /** dual-spool whine: 6 partials (spool A 1,2,3 and spool B r2, 2 r2, r2 * 1.011), each muted above fmax, plus the tracking resonance */
  stageWhine(m) {
    const K = this.K, ph = this.ph, buf = this.buf, bqp = this.bq, isr = this.isr, fmax = this.fmax;
    const df = (K[K_FC1] - K[K_FC0]) / m;
    let fc = K[K_FC0];
    const whLvl = K[K_WH], harm = K[K_HARM], r2 = K[K_R2];
    const a1 = WH_AMP[0], a2 = WH_AMP[1] * harm, a3 = WH_AMP[2] * harm, a4 = WH_AMP[3], a5 = WH_AMP[4] * harm, a6 = WH_AMP[5];
    const rm2 = r2 * 2, rm3 = r2 * 1.011;
    for (let i = 0; i < m; i++) {
      fc += df;
      let w = 0, f, inc, q;
      f = fc; inc = f * isr; q = ph[0] + (inc > 0.45 ? 0.45 : inc); if (q >= 1) q -= 1; ph[0] = q; if (f < fmax) w += a1 * sinp(q);
      f = fc * 2; inc = f * isr; q = ph[1] + (inc > 0.45 ? 0.45 : inc); if (q >= 1) q -= 1; ph[1] = q; if (f < fmax) w += a2 * sinp(q);
      f = fc * 3; inc = f * isr; q = ph[2] + (inc > 0.45 ? 0.45 : inc); if (q >= 1) q -= 1; ph[2] = q; if (f < fmax) w += a3 * sinp(q);
      f = fc * r2; inc = f * isr; q = ph[3] + (inc > 0.45 ? 0.45 : inc); if (q >= 1) q -= 1; ph[3] = q; if (f < fmax) w += a4 * sinp(q);
      f = fc * rm2; inc = f * isr; q = ph[4] + (inc > 0.45 ? 0.45 : inc); if (q >= 1) q -= 1; ph[4] = q; if (f < fmax) w += a5 * sinp(q);
      f = fc * rm3; inc = f * isr; q = ph[5] + (inc > 0.45 ? 0.45 : inc); if (q >= 1) q -= 1; ph[5] = q; if (f < fmax) w += a6 * sinp(q);
      buf[i] = whLvl * (w + 1.1 * bq(bqp, B_RES, w));
    }
  }

  /** pink-noise roar (band follows throttle / speed / G), air rush with speed, the drift air-scrape */
  stageRoar(m) {
    const K = this.K, buf = this.buf, bqp = this.bq, rs = this.rs, pk = this.pk;
    const roarLvl = K[K_ROAR], airLvl = K[K_AIR], scrLvl = K[K_SCR];
    let p0 = pk[0], p1 = pk[1], p2 = pk[2], p3 = pk[3], p4 = pk[4], p5 = pk[5], p6 = pk[6];
    for (let i = 0; i < m; i++) {
      const wn = rnd(rs);
      p0 = 0.99886 * p0 + wn * 0.0555179;
      p1 = 0.99332 * p1 + wn * 0.0750759;
      p2 = 0.969 * p2 + wn * 0.153852;
      p3 = 0.8665 * p3 + wn * 0.3104856;
      p4 = 0.55 * p4 + wn * 0.5329522;
      p5 = -0.7616 * p5 - wn * 0.016898;
      const pnk = (p0 + p1 + p2 + p3 + p4 + p5 + p6 + wn * 0.5362) * 0.11;
      p6 = wn * 0.115926;
      let y = roarLvl * bq(bqp, B_ROARLP, bq(bqp, B_ROAR, pnk));
      const an = rnd(rs);
      y += airLvl * bq(bqp, B_AIR, an) + scrLvl * 0.5 * bq(bqp, B_SCRAPE, an);
      buf[i] += y;
    }
    pk[0] = p0; pk[1] = p1; pk[2] = p2; pk[3] = p3; pk[4] = p4; pk[5] = p5; pk[6] = p6;
  }

  /** combustor rumble (two-pole low noise) + a clipped sub sine (audible on small speakers) */
  stageSub(m) {
    const K = this.K, S = this.S, buf = this.buf, rs = this.rs, isr = this.isr, aRum = this.aRum;
    const rumLvl = K[K_RUM], subLvl = K[K_SUB], subF = K[K_SUBF];
    let rum1 = S[S_RUM1], rum2 = S[S_RUM2], subPh = S[S_SUBPH];
    for (let i = 0; i < m; i++) {
      rum1 += aRum * (rnd(rs) - rum1);
      rum2 += aRum * (rum1 - rum2);
      subPh += subF * isr; if (subPh >= 1) subPh -= 1;
      buf[i] += rumLvl * rum2 + subLvl * sclip(1.7 * sinp(subPh));
    }
    S[S_RUM1] = rum1; S[S_RUM2] = rum2; S[S_SUBPH] = subPh;
  }

  /** Overdrive twin-stage crackle: Poisson pops through two bands + a sizzle bed */
  stageCrackle(m) {
    const K = this.K, S = this.S, buf = this.buf, bqp = this.bq, rs = this.rs, isr = this.isr;
    const rate = K[K_CRKRATE] * isr, lvl = K[K_CRKLVL], sizzLvl = K[K_SIZZ], popDec = this.popDec, aSlow = this.aSlow, aSizz = this.aSizz;
    let popE = S[S_POP], slowN = S[S_SLOWN], sizz = S[S_SIZZ];
    for (let i = 0; i < m; i++) {
      let y = 0;
      if (popE > 1e-4) {
        const cn = rnd(rs);
        y = popE * lvl * (0.8 * bq(bqp, B_CRK1, cn) + 0.5 * bq(bqp, B_CRK2, cn));
        popE *= popDec;
      } else if (rate > 0 && rnd(rs) * 0.5 + 0.5 < rate) {
        const u = rnd(rs) * 0.5 + 0.5;
        popE = 0.2 + 1.2 * u * u;
      }
      if (sizzLvl > 1e-4) {
        slowN += aSlow * (rnd(rs) - slowN);
        sizz += aSizz * (rnd(rs) - sizz);
        y += sizzLvl * (rnd(rs) - 0.5 * sizz) * (0.55 + 0.45 * Math.abs(slowN) * 4);
      }
      buf[i] += y;
    }
    S[S_POP] = popE; S[S_SLOWN] = slowN; S[S_SIZZ] = sizz;
  }

  /** ignition on the rising edge: 125 -> 48 Hz punch + a noise sweep */
  stageIgnition(m) {
    const K = this.K, S = this.S, buf = this.buf, bqp = this.bq, rs = this.rs, isr = this.isr;
    const bt0 = K[K_BT];
    let ignPh = S[S_IGNPH];
    for (let i = 0; i < m; i++) {
      const t = bt0 + i * isr;
      if (t >= 0.6) break;
      const fp = 48 + 77 * Math.exp(-t * (1 / 0.12));
      ignPh += fp * isr; if (ignPh >= 1) ignPh -= 1;
      let env = (1 - Math.exp(-t * (1 / 0.003))) * Math.exp(-t * (1 / 0.2));
      if (t > 0.5) env *= (0.6 - t) * 10;
      const nz = (1 - Math.exp(-t * (1 / 0.004))) * Math.exp(-t * (1 / 0.09));
      const h2 = ignPh * 2;
      buf[i] += IGN_PUNCH * env * (sinp(ignPh) + 0.3 * sinp(h2 - Math.floor(h2))) + IGN_NOISE * nz * bq(bqp, B_IGN, rnd(rs));
    }
    S[S_IGNPH] = ignPh;
  }

  /** spool-down whistle on the falling edge: glides to ~520 Hz */
  stageWhistle(m) {
    const K = this.K, S = this.S, buf = this.buf, rs = this.rs, isr = this.isr, fmax = this.fmax, dop = K[K_DOP], whF0 = K[K_WHF0];
    const ft0 = K[K_FT];
    let whPh = S[S_WHPH];
    for (let i = 0; i < m; i++) {
      const t = ft0 + i * isr;
      if (t >= 1.2) break;
      const fw = (520 + (whF0 - 520) * Math.exp(-t * (1 / 0.35))) * dop;
      whPh += (fw < fmax ? fw : fmax) * isr; if (whPh >= 1) whPh -= 1;
      const env = (1 - Math.exp(-t * (1 / 0.01))) * Math.exp(-t * (1 / 0.4));
      buf[i] += WHISTLE_G * env * (sinp(whPh) + 0.25 * rnd(rs) * env);
    }
    S[S_WHPH] = whPh;
  }

  /** hull hit / impact thump: 88 -> 38 Hz sub + a low slap */
  stageShock(m) {
    const K = this.K, S = this.S, buf = this.buf, bqp = this.bq, rs = this.rs, isr = this.isr, amp = K[K_SHAMP], st0 = K[K_ST];
    let shPh = S[S_SHPH], sl1 = S[S_SL1], sl2 = S[S_SL2];
    for (let i = 0; i < m; i++) {
      const t = st0 + i * isr;
      const fs = 38 + 50 * Math.exp(-t * (1 / 0.07));
      shPh += fs * isr; if (shPh >= 1) shPh -= 1;
      const env = (1 - Math.exp(-t * (1 / 0.003))) * Math.exp(-t * (1 / 0.16));
      const th = Math.exp(-t * (1 / 0.05)) * (1 - Math.exp(-t * (1 / 0.0008)));
      sl1 += 0.18 * (rnd(rs) - sl1);
      sl2 += 0.18 * (sl1 - sl2);
      buf[i] += amp * (SHOCK_SUB * env * sinp(shPh) + SHOCK_SLAP * th * bq(bqp, B_SLAP, sl2 * 3));
    }
    S[S_SHPH] = shPh; S[S_SL1] = sl1; S[S_SL2] = sl2;
  }

  /** gain, soft limit, NaN guard. Returns true when the block had to be silenced. */
  stageFinish(o0, pos, m) {
    const K = this.K, buf = this.buf;
    const g = K[K_GAIN];
    let bad = false;
    for (let i = 0; i < m; i++) {
      const y = sclip(buf[i] * g);
      if (y - y === 0) o0[pos + i] = y; else { o0[pos + i] = 0; bad = true; }
    }
    return bad;
  }
}

registerProcessor('tr-engine', FighterEngine);
