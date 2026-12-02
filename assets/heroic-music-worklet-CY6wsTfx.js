/**
 * TRENCH RUN: ZERO heroic score: AudioWorklet processor "tr-music" (stereo out, no inputs).
 * Plain JS, fully self-contained (no import / export), loaded with audioWorklet.addModule(). Params mirror
 * HEROIC_MUSIC_PARAMS in src/audio/HeroicMusicSynth.ts (all k-rate); processorOptions {seed}.
 * Ported from the STORMWAKE "sw-music" engine (proven sequencer, voice pool pattern and master chain), with new
 * material, new voices and a beat-quantised state path.
 *
 * CLOCK. 138 BPM (x1.08 = 149.04 BPM in the escape layer), 4/4, 16 steps per bar, sequenced on a 32nd-note "tick"
 * grid (32 ticks per bar; even ticks = 16th steps, odd ticks = 32nd rolls). Tick n of bar b fires at frame
 * round(barBase + n * tickLen); barBase is a float64 bar-line position, so there is no drift and every note starts on
 * its exact sample frame (nothing depends on the main thread). The escape tempo change lands ONLY on a bar line.
 *
 * FORM. 16-bar loop in C minor (8-bar loop in Eb major for the victory fanfare), one chord per bar with a few
 * half-bar changes; every layer reads the same chord table so any layer combination is consonant:
 *   bar   1    2     3     4      5    6     7    8   |  9    10    11   12        13    14        15   16
 *         Cm7  Abmj7 Ebmj7 Bbadd9 Cm7  Abmj7 Fm7  G7  |  Abmj7 Bbadd9 Cm7 Ebmj7|Bb  Abmj7 Fm7|G7   Cm7  G7
 * Bars 1-8 state the theme (C5..D6), bars 9-16 lift it an octave and soar (C6..G6) before the dominant turn-around.
 * A counter-melody (strings), a staccato string ostinato and a fanfare (victory) read the same chords.
 *
 * LAYERS (cumulative stems mixed by state):
 *   L1 hangar     (state 1) slow sweeping orbital pads (filter LFO), sub drone on the bar root, a soft military snare pulse
 *                 (quarter-note taps, ghost 16ths, a crescendo roll every 4th bar), sparse orbital bell pings, a gentle
 *                 down-sweep every 4 bars. No kick groove.
 *   L2 dogfight   (state 2) the driving main theme: FM brass lead + 8th-note bass arpeggio + 16th-note FM arpeggios,
 *                 kick / snare / hats + taiko hits and choir swells; the L1 pads stay underneath at 0.4.
 *   L3 trench     (state 3) + urgent staccato string-synth ostinato (16ths), soaring counter-melody, fuller choir, bells,
 *                 taiko fills every 4th bar.
 *   L4 escape     (state 4) + double-time percussion (8th-note kicks, a snare on every beat, 16th hats with 32nd rolls),
 *                 blazing siren brass (a pitch LFO sweeping the chord's third) and brass chord hits; tempo x1.08.
 *   victory       (state 5) Eb major fanfare: brass FM lead over choir + pads + soft arps + bells + brass hits + taiko, plagal
 *                 (Ab -> Eb) ending bars.
 * Stem gains change ONLY on a transition (sample-accurate): a stem that was silent snaps on (its voices were killed when it
 * faded out, so nothing is revealed mid-note); an audible one changes with a ~40 ms equal-power ramp and a stem's voices
 * are killed once its fade-out has finished. Stepping up plays a riser through the last beat of the previous bar (bar-quantised
 * path only) and a crash; stepping down plays a soft down-sweep tail. `off` fades the master over exactly one bar (or to the
 * next bar line from a beat), then the sequencer stops and resets (the next start is bar 0, tick 0).
 *
 * STATE REQUESTS. `state` is read once per render quantum. The latest request wins at the next BAR line (rapid flapping is
 * safe). When `urgent` is set with a new request, it lands at the next BEAT instead (layers only: the tempo change of the escape
 * layer still waits for the next bar line, so the clock never jumps mid-bar). `pulseSeq` (a rising counter) + `pulseSec`
 * hold the intensity layer up: while a pulse is active and the request is `dogfight`, the effective state is `trench`
 * (entered on the next beat, released on the next bar line after the pulse expires). From idle the music starts on the
 * quantum that first asks for a state.
 *
 * MIX. stems -> sidechain duck (every kick / taiko) -> sum + dotted-8th ping-pong delay + reverb -> master trim x level ->
 * DC block -> glue saturator (|x| < 0.8) -> safety limiter (|x| <= 0.95 guaranteed). A non-finite sample resets all DSP state
 * (NaN guard). Loudness is trimmed per state.
 *
 * VOICES (preallocated): kick 2, taiko 3, snare 3, hat 3, crash 1, sweep 1, drone + bass 2, strings 2, pads 3, choir 3, brass hits 2,
 * lead 1, counter 1, siren 1, FM 8. No allocation in process(). Deterministic: no Math.random; the noise of every percussive voice
 * is seeded from (processorOptions.seed (default 1), trigger frame, stem, kind), so it does not depend on voice allocation or on
 * which other layers are playing.
 *
 * Dev hook: port message { mask } sets stemMask (audition console solo / mute). Test hooks (plain properties, inert in the browser): bar (bars completed), activeState, tempoMul, layerMask, transitions
 * (getter: chronological [{frame, bar, tick, from, to, beat}], ring of 128), transitionCount, stemMask (bit per stem: debug solo),
 * stemGain, voicesActive, voicesMax, peakMix (max |output of the glue saturator|), nanResets, frame, maxGainStep, stolen[0],
 * pulseUntil (frame at which the current pulse ends).
 */

const TWO_PI = 6.283185307179586;
const HALF_PI = 1.5707963267948966;
const QUARTER_PI = 0.7853981633974483;
const BASE_BPM = 138;
const ESCAPE_LIFT = 1.08;
const TICKS_PER_BAR = 32;

const ST_OFF = 0, ST_HANGAR = 1, ST_DOGFIGHT = 2, ST_TRENCH = 3, ST_ESCAPE = 4, ST_VICTORY = 5;
const RANK = [0, 1, 2, 3, 4, 5];
const MASK = [0, 1, 3, 7, 15, 16];

const N_STEMS = 17;
const S_DRUM = 0, S_SNARE = 1, S_PERC = 2, S_DRONE = 3, S_BASS = 4, S_STRING = 5, S_PAD = 6, S_LEAD = 7, S_ARP = 8, S_BELL = 9,
  S_HAT2 = 10, S_BRASS = 11, S_FX = 12, S_TAIKO = 13, S_COUNTER = 14, S_CHOIR = 15, S_SIREN = 16;

// static mix balance per stem, sends and sidechain depth (tuned by measurement, see docs/reports/music.md)
const MIXG = [0.307, 0.201, 0.26, 0.129, 0.32, 0.226, 0.215, 0.158, 0.167, 0.079, 1.332, 0.159, 1.027, 0.158, 0.081, 0.135, 0.088];
const REV_SEND = [0.03, 0.2, 0.18, 0, 0, 0.08, 0.26, 0.16, 0.1, 0.34, 0.02, 0.16, 0.2, 0.2, 0.22, 0.34, 0.12];
const DLY_SEND = [0, 0.03, 0, 0, 0, 0.06, 0, 0.22, 0.42, 0.4, 0, 0.08, 0, 0, 0.1, 0, 0];
const DUCK_AMT = [0, 0, 0, 0.5, 0.42, 0.2, 0.5, 0.1, 0.14, 0.04, 0, 0.2, 0, 0, 0.15, 0.35, 0.1];

// per-state stem targets (gain domain, 1 = nominal)
const STEM_T = new Float32Array(6 * N_STEMS);
function setT(state, stem, v) { STEM_T[state * N_STEMS + stem] = v; }
setT(ST_HANGAR, S_PERC, 1); setT(ST_HANGAR, S_DRONE, 1); setT(ST_HANGAR, S_PAD, 1); setT(ST_HANGAR, S_BELL, 0.8); setT(ST_HANGAR, S_FX, 1);
for (let s = ST_DOGFIGHT; s <= ST_ESCAPE; s++) {
  setT(s, S_DRUM, 1); setT(s, S_SNARE, 1); setT(s, S_BASS, 1); setT(s, S_PAD, 0.4); setT(s, S_LEAD, 1); setT(s, S_ARP, 1);
  setT(s, S_TAIKO, 1); setT(s, S_FX, 1); setT(s, S_BELL, 0.5);
}
setT(ST_DOGFIGHT, S_CHOIR, 0.45);
for (let s = ST_TRENCH; s <= ST_ESCAPE; s++) { setT(s, S_STRING, 1); setT(s, S_COUNTER, 1); setT(s, S_BELL, 1); }
setT(ST_TRENCH, S_CHOIR, 0.8); setT(ST_ESCAPE, S_CHOIR, 1);
setT(ST_ESCAPE, S_HAT2, 1); setT(ST_ESCAPE, S_BRASS, 1); setT(ST_ESCAPE, S_SIREN, 1);
setT(ST_VICTORY, S_DRONE, 0.8); setT(ST_VICTORY, S_PAD, 1.3); setT(ST_VICTORY, S_CHOIR, 1.1); setT(ST_VICTORY, S_ARP, 0.8);
setT(ST_VICTORY, S_BELL, 1.1); setT(ST_VICTORY, S_BRASS, 1); setT(ST_VICTORY, S_LEAD, 1); setT(ST_VICTORY, S_TAIKO, 1); setT(ST_VICTORY, S_FX, 1);
// loudness compensation per state (layers add up, so denser states are trimmed)
const STATE_TRIM = [1, 1.23, 1.07, 0.96, 0.86, 0.96];

// ---------------------------------------------------------------------------------------------------
// shared tables / tiny helpers
// ---------------------------------------------------------------------------------------------------
const SIN = new Float32Array(4098);
for (let i = 0; i < 4098; i++) SIN[i] = Math.sin((i / 4096) * TWO_PI);
/** table sine, p in [0,1) */
function sinT(p) {
  const x = p * 4096;
  const i = x | 0;
  const a = SIN[i];
  return a + (SIN[i + 1] - a) * (x - i);
}
/** soft saturator, odd, bounded to +-1 */
function sc(x) {
  return x > 3 ? 1 : x < -3 ? -1 : (x * (27 + x * x)) / (27 + 9 * x * x);
}
const MIDI_HZ = new Float64Array(160);
for (let i = 0; i < 160; i++) MIDI_HZ[i] = 440 * Math.pow(2, (i - 69) / 12);
function mix32(x) {
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) | 0;
}
const NOISE_SCALE = 4.656612873077393e-10; // 1 / 2^31
function mod12(x) { return ((x % 12) + 12) % 12; }

// ---------------------------------------------------------------------------------------------------
// musical material
// ---------------------------------------------------------------------------------------------------
/** 16-step pattern string -> velocities 0..1 ('.' = rest, digit = velocity/9; spaces ignored) */
function pat(str) {
  const a = new Float32Array(16);
  let k = 0;
  for (let i = 0; i < str.length && k < 16; i++) {
    const ch = str.charCodeAt(i);
    if (ch === 32) continue;
    a[k++] = ch === 46 ? 0 : (ch - 48) / 9;
  }
  return a;
}
/** bass pattern string -> semitone offsets above the chord root (-99 = rest; 100 / 101 = the chord's own 7th / 3rd) */
function bpat(str) {
  const a = new Int8Array(16).fill(-99);
  let k = 0;
  for (let i = 0; i < str.length && k < 16; i++) {
    const c = str[i];
    if (c === ' ') continue;
    a[k++] = c === '0' ? 0 : c === 'o' ? 12 : c === '5' ? 7 : c === 'v' ? 100 : c === 't' ? 101 : -99;
  }
  return a;
}

// drums. One variant index per bar of the 16-bar loop picks kick + snare (+ hats): busier turn-arounds at bars 4, 8, 12, 16.
const DRUM_BAR = [0, 1, 0, 3, 0, 1, 0, 3, 0, 1, 2, 0, 1, 2, 0, 3];
const KICKS = [pat('9... ..6. 9.5. ....'), pat('9... ..6. 9... ..7.'), pat('9..5 ..6. 9... 5.7.'), pat('9... 6.6. 9... 9.9.')];
const SNARES = [pat('.... 9... .... 9...'), pat('.... 9..2 .2.. 9..2'), pat('.... 9... ..2. 9.2.'), pat('.... 9... .... 9.57')];
const HATS = [pat('7.4. 6.4. 7.4. 6.4.'), pat('7.43 6.4. 7.43 6.43')];
const OPENH = [pat('.... .... .... ..8.'), pat('.... ..6. .... ..8.'), pat('.... .... .... ....')];
const BAR_OPEN = [0, 1, 0, 2, 0, 1, 0, 2, 0, 1, 0, 2, 0, 1, 0, 2];
// L4 double-time: 8th-note kicks, a snare on every beat, 16ths between the 8th hats
const KICKS_E = [pat('9.6. 9.6. 9.6. 9.6.'), pat('9.6. 9.6. 9.6. 9.79')];
const SNARES_E = [pat('7.2. 9.2. 7.2. 9.2.'), pat('7.2. 9.2. 8.5. 9.57')];
const HATS2 = pat('.3.5 .3.5 .3.5 .3.5');
// taiko (thundering percussion): hits per level, fills on the last beat of every 4th bar
const TK_L2 = [pat('9... .... 6... ....'), pat('9... .... 6... ..5.')];
const TK_L3 = [pat('9..6 .... 8... 6.5.'), pat('9... ..6. 8..6 ..5.')];
const TK_L4 = pat('9..7 ..6. 9..7 ..6.');
const TK_FILL = pat('.... .... .... 5779');
const TK_VIC = [pat('9... .... 7... ..6.'), pat('9... .... 7... ....')];
const TK_VIC_ROLL = pat('.... .... 3456 7899');
// L1 military snare pulse (soft) with a crescendo roll every 4th bar
const MIL = [pat('6.2. 4.2. 6.2. 4.2.'), pat('6.2. 4.2. 6.2. 4.22'), pat('6.2. 4.2. 6.2. 4.2.'), pat('6.2. 4.2. 6.2. 3579')];
const HANG_BELL = [pat('7... .... .... ....'), pat('.... .... ..5. ....')];
// basses (8th-note arpeggios; the escape layer pulses 16th octaves)
const BASS_A = [bpat('0.5. o.5. 0.5. o.v.'), bpat('00.5 0.o5 00.5 0.ov')];
const BASS_E = [bpat('0o0o 5o5o 0o0o 5ovo'), bpat('0o0o 5o5o 0o5o vo5o')];
// string ostinato: chord-tone index per 16th step (0..3 = chord tone + 0 octaves, 4 = root + 12, 5 = fifth + 12, -1 = rest)
const OST = [
  [0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 4, 5, 4],
  [0, 0, 4, 0, 5, 0, 4, 0, 0, 0, 4, 0, 5, 4, 5, 4],
];
// stabs / brass
const BRASS = [pat('9..7 ..6. 8... 7.6.'), pat('9..7 ..6. ..8. 7.6.')];
const BRASS_V = [pat('9... .... ..7. 6..8'), pat('9... .... 8... ....')];
// arps (index into chord tones, 4 per octave)
const ARP_SEQ = [
  [0, 1, 2, 3, 4, 3, 2, 1, 0, 1, 2, 3, 4, 5, 4, 3],
  [0, 2, 1, 3, 2, 4, 3, 5, 4, 3, 2, 3, 2, 1, 2, 0],
];
const ARP_RES = [0, 1, 2, 3, 4, 3, 2, 1];
const BELL_A = pat('8... .... .5.. ....');
const BELL_B = pat('8... ..5. .... ..5.');

// chords: [pitch class, intervals]
const Q_M7 = [0, 3, 7, 10], Q_MAJ7 = [0, 4, 7, 11], Q_D7 = [0, 4, 7, 10], Q_ADD9 = [0, 4, 7, 14];
const X_CM = [0, Q_M7], X_AB = [8, Q_MAJ7], X_EB = [3, Q_MAJ7], X_BB = [10, Q_ADD9], X_FM = [5, Q_M7], X_G7 = [7, Q_D7];
// an entry is one chord for the whole bar or [first half, second half]
const PROG_MAIN = [X_CM, X_AB, X_EB, X_BB, X_CM, X_AB, X_FM, X_G7, X_AB, X_BB, X_CM, [X_EB, X_BB], X_AB, [X_FM, X_G7], X_CM, X_G7];
const PROG_VIC = [[3, Q_ADD9], [10, Q_ADD9], [0, Q_M7], [8, Q_MAJ7], [3, Q_ADD9], [10, Q_ADD9], [8, Q_MAJ7], [3, Q_ADD9]];
/** half-bar chord table: index (bar * 2 + half) -> 4 tones (MIDI, root in 52..63) and a bass root (34..45); chg = a new chord starts here */
function buildProg(prog) {
  const nb = prog.length;
  const tones = new Int16Array(nb * 8), roots = new Int16Array(nb * 2), thirds = new Int8Array(nb * 2), chg = new Uint8Array(nb * 2);
  for (let b = 0; b < nb; b++) {
    const e = prog[b];
    const single = typeof e[0] === 'number';
    const first = single ? e : e[0], second = single ? e : e[1];
    for (let h = 0; h < 2; h++) {
      const c = h === 0 ? first : second;
      const pc = c[0], q = c[1];
      const r = 52 + mod12(pc - 52);
      const ci = b * 2 + h;
      for (let k = 0; k < 4; k++) tones[ci * 4 + k] = r + q[k];
      roots[ci] = 34 + mod12(pc - 34);
      thirds[ci] = q[1];
    }
    chg[b * 2] = 1; chg[b * 2 + 1] = first === second ? 0 : 1;
  }
  return { tones, roots, thirds, chg };
}
const CH_MAIN = buildProg(PROG_MAIN), CH_VIC = buildProg(PROG_VIC);

// lead melody (16 bars): flattened [step, midi, lenSteps, ...] per bar
const LEAD = [
  [0, 72, 6, 6, 75, 2, 8, 79, 6, 14, 77, 1, 15, 79, 1],           // Cm7   C Eb G(held) F G
  [0, 80, 6, 6, 79, 2, 8, 75, 4, 12, 72, 4],                       // Abmaj7  Ab G Eb C
  [0, 79, 4, 4, 82, 4, 8, 86, 6, 14, 84, 2],                       // Ebmaj7  G Bb D C
  [0, 82, 6, 6, 79, 2, 8, 77, 4, 12, 74, 2, 14, 77, 2],           // Bbadd9  Bb G F D F
  [0, 84, 6, 6, 82, 2, 8, 79, 6, 14, 75, 2],                       // Cm7     C6 Bb G Eb
  [0, 80, 4, 4, 84, 4, 8, 87, 6, 14, 84, 2],                       // Abmaj7  Ab C Eb C
  [0, 84, 4, 4, 80, 4, 8, 77, 4, 12, 80, 2, 14, 84, 2],           // Fm7     C Ab F Ab C
  [0, 79, 4, 4, 83, 4, 8, 86, 6, 14, 84, 2],                       // G7      G B D C
  [0, 84, 8, 8, 87, 6, 14, 84, 2],                                 // Abmaj7  (B section, an octave up)
  [0, 86, 8, 8, 89, 6, 14, 86, 2],                                 // Bbadd9
  [0, 87, 6, 6, 84, 2, 8, 79, 8],                                  // Cm7
  [0, 82, 4, 4, 86, 4, 8, 89, 4, 12, 86, 4],                       // Ebmaj7 | Bbadd9
  [0, 87, 4, 4, 84, 4, 8, 80, 4, 12, 84, 4],                       // Abmaj7
  [0, 87, 6, 6, 84, 2, 8, 83, 4, 12, 86, 4],                       // Fm7 | G7
  [0, 84, 6, 6, 87, 2, 8, 91, 6, 14, 89, 2],                       // Cm7
  [0, 86, 4, 4, 83, 4, 8, 79, 4, 12, 74, 2, 14, 71, 2],           // G7  (falls into the loop's C5)
];
// victory fanfare (Eb major, 8 bars)
const LEAD_V = [
  [0, 70, 2, 2, 75, 2, 4, 79, 2, 6, 82, 6, 12, 82, 4],            // Eb     ta-ta-ta TAA
  [0, 86, 6, 6, 84, 2, 8, 82, 4, 12, 77, 4],                       // Bb
  [0, 79, 4, 4, 84, 4, 8, 87, 6, 14, 86, 2],                       // Cm7
  [0, 84, 6, 6, 82, 2, 8, 80, 8],                                  // Ab
  [0, 82, 2, 2, 87, 2, 4, 91, 4, 8, 91, 8],                        // Eb
  [0, 89, 4, 4, 86, 4, 8, 89, 4, 12, 86, 4],                       // Bb
  [0, 87, 6, 6, 84, 2, 8, 80, 8],                                  // Ab
  [0, 87, 12],                                                     // Eb (home)
];
// counter-melody (strings, L3+)
const COUNTER = [
  [0, 67, 8, 8, 70, 4, 12, 72, 4],
  [0, 68, 8, 8, 72, 4, 12, 75, 4],
  [0, 75, 4, 4, 70, 4, 8, 67, 4, 12, 70, 4],
  [0, 74, 8, 8, 70, 4, 12, 72, 4],
  [0, 67, 4, 4, 70, 4, 8, 75, 4, 12, 79, 4],
  [0, 75, 8, 8, 72, 4, 12, 68, 4],
  [0, 65, 4, 4, 68, 4, 8, 72, 4, 12, 75, 4],
  [0, 71, 4, 4, 74, 4, 8, 77, 4, 12, 72, 4],
  [0, 75, 8, 8, 79, 4, 12, 80, 4],
  [0, 77, 8, 8, 82, 6, 14, 79, 2],
  [0, 82, 6, 6, 79, 2, 8, 75, 8],
  [0, 75, 8, 8, 77, 8],
  [0, 80, 4, 4, 79, 4, 8, 75, 4, 12, 72, 4],
  [0, 80, 8, 8, 79, 4, 12, 77, 4],
  [0, 79, 6, 6, 82, 2, 8, 84, 6, 14, 82, 2],
  [0, 79, 4, 4, 77, 4, 8, 74, 4, 12, 71, 4],
];

// ---------------------------------------------------------------------------------------------------
// voice records (preallocated; all fields initialised so shapes never change)
// ---------------------------------------------------------------------------------------------------
class Kick { constructor() { this.on = false; this.stem = 0; this.ph = 0; this.f = 0; this.fEnd = 0; this.fMul = 0; this.a = 0; this.aMul = 0; this.atk = 0; this.cl = 0; this.clMul = 0; this.nz = 0; this.lp = 0; this.vel = 0; this.drv = 1; this.lvl = 0; this.rs = 1; this.kill = 0.002; } }
class Snare { constructor() { this.on = false; this.stem = 0; this.p1 = 0; this.p2 = 0; this.pe = 0; this.ba = 0; this.na = 0; this.bMul = 0; this.nMul = 0; this.atk = 0; this.lp = 0; this.lp2 = 0; this.vel = 0; this.lvl = 0; this.rs = 1; } }
class Hat { constructor() { this.on = false; this.stem = 0; this.a = 0; this.aMul = 0; this.atk = 0; this.lp1 = 0; this.lp2 = 0; this.gl = 0; this.gr = 0; this.vel = 0; this.open = false; this.lvl = 0; this.rs = 1; } }
class Crash { constructor() { this.on = false; this.a = 0; this.atk = 0; this.l1 = 0; this.r1 = 0; this.l2 = 0; this.r2 = 0; this.vel = 0; this.lvl = 0; this.rl = 1; this.rr = 1; } }
class Sweep { constructor() { this.on = false; this.mode = 0; this.cut = 0; this.cutMul = 1; this.a = 0; this.atk = 0; this.rem = 0; this.tot = 1; this.c1L = 0; this.c2L = 0; this.c1R = 0; this.c2R = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0; this.vel = 0; this.lvl = 0; this.k = 1; this.rl = 1; this.rr = 1; } }
class Bass {
  constructor(stem) {
    this.on = false; this.stem = stem; this.ph1 = 0; this.ph2 = 0; this.f = 0; this.ft = 0; this.e = 0; this.rel = true; this.gate = 0;
    this.fe = 0; this.c1 = 0; this.c2 = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0; this.vel = 0; this.lvl = 0;
    this.drive = 3; this.cBase = 150; this.cPeak = 900; this.feMul = 0.999; this.k = 0.7; this.subG = 0.5;
  }
  /** zero every state variable (NaN recovery / stop) */
  reset() { this.on = false; this.ph1 = 0; this.ph2 = 0; this.f = 0; this.ft = 0; this.e = 0; this.rel = true; this.fe = 0; this.c1 = 0; this.c2 = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0; }
}
class SV {
  constructor() {
    this.on = false; this.stem = 0; this.nOsc = 0;
    this.ph = new Float64Array(10); this.inc = new Float64Array(10); this.baseInc = new Float64Array(10);
    this.gL = new Float32Array(10); this.gR = new Float32Array(10);
    this.e = 0; this.stage = 2; this.gate = 0; this.atkInc = 0; this.sus = 0; this.dMul = 0; this.rMul = 0;
    this.fe = 0; this.feMul = 0; this.cBase = 0; this.cPeak = 0; this.k = 1;
    this.c1L = 0; this.c2L = 0; this.c1R = 0; this.c2R = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0;
    this.lfo = 0; this.lfoInc = 0; this.lfoDepth = 0; this.drift = 0; this.lvl = 0;
    // choir formant bank (3 band-passes per channel, TPT state variable filters)
    this.fs = new Float64Array(12); this.vib = 0; this.vibInc = 0; this.vibDepth = 0;
  }
}
/** FM brass lead (monophonic, legato glide, delayed vibrato, onset "blat") */
class Brass {
  constructor() {
    this.on = false; this.cA = 0; this.mA = 0; this.cB = 0; this.mB = 0; this.f = 0; this.ft = 0; this.e = 0; this.rel = true; this.gate = 0;
    this.vib = 0; this.vibAmt = 0; this.blat = 0; this.lp = 0; this.vel = 1; this.lvl = 0;
  }
  reset() { this.on = false; this.cA = 0; this.mA = 0; this.cB = 0; this.mB = 0; this.f = 0; this.ft = 0; this.e = 0; this.rel = true; this.vib = 0; this.vibAmt = 0; this.blat = 0; this.lp = 0; }
}
/** string-ensemble counter-melody (monophonic, 3 band-limited saws, stereo, swell) */
class Strg {
  constructor() {
    this.on = false; this.p1 = 0; this.p2 = 0; this.p3 = 0; this.f = 0; this.ft = 0; this.e = 0; this.rel = true; this.gate = 0;
    this.vib = 0; this.vibAmt = 0; this.fe = 0; this.c1L = 0; this.c2L = 0; this.c1R = 0; this.c2R = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0;
    this.vel = 1; this.lvl = 0;
  }
  reset() { this.on = false; this.p1 = 0; this.p2 = 0; this.p3 = 0; this.f = 0; this.ft = 0; this.e = 0; this.rel = true; this.vib = 0; this.vibAmt = 0; this.fe = 0; this.c1L = 0; this.c2L = 0; this.c1R = 0; this.c2R = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0; }
}
/** siren brass: a pitch LFO sweeps the chord's third up and back every two beats */
class Siren {
  constructor() {
    this.on = false; this.p1 = 0; this.p2 = 0; this.lfo = 0; this.lfoInc = 0; this.f0 = 0; this.depth = 3; this.e = 0; this.rel = true; this.gate = 0;
    this.c1 = 0; this.c2 = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0; this.vel = 1; this.lvl = 0;
  }
  reset() { this.on = false; this.p1 = 0; this.p2 = 0; this.lfo = 0; this.e = 0; this.rel = true; this.c1 = 0; this.c2 = 0; this.cc = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0; }
}
class FM {
  constructor() {
    this.on = false; this.stem = 0; this.cph = 0; this.mph = 0; this.cInc = 0; this.mInc = 0; this.idx = 0; this.idxEnd = 0; this.idxMul = 0;
    this.a = 0; this.aMul = 0; this.atk = 0; this.gl = 0; this.gr = 0; this.vel = 0; this.lvl = 0; this.kill = 0.004;
  }
}

/** free voice, else the quietest one (a steal); `stolen[0]` counts steals of a voice still above -20 dB of its peak (an audible mid-note cut) for the tests */
function pickVoice(pool, stolen) {
  let best = pool[0];
  for (let i = 0; i < pool.length; i++) {
    const v = pool[i];
    if (!v.on) return v;
    if (v.lvl < best.lvl) best = v;
  }
  if (best.lvl > 0.1) stolen[0]++;
  return best;
}

// ---------------------------------------------------------------------------------------------------
// the processor
// ---------------------------------------------------------------------------------------------------
class TrMusic extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'state', defaultValue: 0, minValue: 0, maxValue: 5, automationRate: 'k-rate' },
      { name: 'level', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'urgent', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'pulseSeq', defaultValue: 0, minValue: 0, maxValue: 1000000, automationRate: 'k-rate' },
      { name: 'pulseSec', defaultValue: 0, minValue: 0, maxValue: 30, automationRate: 'k-rate' },
      { name: 'space', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  constructor(options) {
    super(options);
    const po = options && options.processorOptions;
    let seed = 1;
    if (po && typeof po.seed === 'number' && po.seed === po.seed && Math.abs(po.seed) < 1e15) seed = Math.floor(po.seed) | 0;
    const sr = sampleRate;
    this.seed = seed;
    this.sr = sr;
    this.isr = 1 / sr;
    this.maxCut = sr * 0.45;
    const tc = (tau) => Math.exp(-1 / (tau * sr)); // per-sample decay for a time constant

    // ---- timeline / state machine
    this.frame = 0;
    this.running = false;
    this.starting = false;
    this.stopping = false;
    this.bar = 0; this.tick = 0; this.barAdv = 0;
    this.barBase = 0; this.nextTickFrame = 0;
    this.tickLen1 = (sr * 60) / (BASE_BPM * 8);
    this.tickLen = this.tickLen1;
    this.tempoMul = 1; this.tempoTarget = 1;
    this.patBar = 0; this.patChord = CH_MAIN; this.patCi = 0;
    this.activeState = 0; this.patState = 0; this.requested = 0; this.layerMask = 0;
    this.urgentPending = false; this.prevReq = 0; this.prevUrg = false; this.paramsInit = false;
    this.lastPulseSeq = 0; this.pulseUntil = 0;
    this.fadeLen = 1; this.fadePos = 0; this.fadeGain = 1;
    this.stemMask = 0xffff;
    this.leadBright = 1;
    // transition ring
    this._trCap = 128; this._trCount = 0;
    this._trFrame = new Float64Array(128); this._trBar = new Int32Array(128); this._trTick = new Int16Array(128);
    this._trFrom = new Int8Array(128); this._trTo = new Int8Array(128); this._trBeat = new Int8Array(128);
    // diagnostics
    this.voicesActive = 0; this.voicesMax = 0; this.peakMix = 0; this.nanResets = 0;
    this.stolen = new Int32Array(1); this.maxGainStep = 0; this.lastG = new Float32Array(N_STEMS);

    // ---- PRNG streams (xorshift32, int32): one per voice (so killing / re-allocating a voice never changes the
    // noise of another one) plus one for the saw start phases
    this.rsSV = mix32(seed + 0x8000) || 1;
    let seq = 0;
    const rseed = () => mix32(seed + 0x1000 * ++seq) || 1;

    // ---- stems: buses and gains
    this.busL = []; this.busR = [];
    for (let s = 0; s < N_STEMS; s++) { this.busL.push(new Float32Array(128)); this.busR.push(new Float32Array(128)); }
    this.busUsed = new Uint8Array(N_STEMS);
    this.gCur = new Float32Array(N_STEMS); this.gTgt = new Float32Array(N_STEMS); this.gFrom = new Float32Array(N_STEMS);
    this.rampActive = false; this.rampPos = 0; this.rampLen = Math.max(64, Math.round(0.04 * sr));
    this.rampC = new Float32Array(128); this.rampS = new Float32Array(128);
    this.mixL = new Float32Array(128); this.mixR = new Float32Array(128);
    this.rvIn = new Float32Array(128); this.rvL = new Float32Array(128); this.rvR = new Float32Array(128);
    this.dlL = new Float32Array(128); this.dlR = new Float32Array(128);
    this.duckBuf = new Float32Array(128);
    this.duckE = 0; this.duckUp = false; this.duckTgt = 0;
    this.duckAtkInc = 1 / Math.max(8, 0.0015 * sr); this.duckRel = tc(0.13);
    this.trim = STATE_TRIM[1]; this.trimT = this.trim; this.trimK = 1 - tc(0.04);
    this.lv = 1; this.lvInit = false; this.lvK = 1 - tc(0.015);
    this.spaceT = 1; this.space = 1; this.spK = 1 - tc(0.03); this.rvActive = true;
    this.dcR = 1 - (TWO_PI * 12) / sr; this.dcXL = 0; this.dcYL = 0; this.dcXR = 0; this.dcYR = 0;

    // ---- voice pools
    this.kicks = [new Kick(), new Kick()];
    this.taikos = [new Kick(), new Kick(), new Kick(), new Kick(), new Kick()]; // 5: the escape fills overlap long tails (3 stole 54 audible hits per minute)
    this.snares = [new Snare(), new Snare(), new Snare()];
    this.hats = [new Hat(), new Hat(), new Hat()];
    this.crash = new Crash();
    this.sweep = new Sweep();
    for (const v of this.kicks) v.rs = rseed();
    for (const v of this.taikos) v.rs = rseed();
    for (const v of this.snares) v.rs = rseed();
    for (const v of this.hats) v.rs = rseed();
    this.crash.rl = rseed(); this.crash.rr = rseed(); this.sweep.rl = rseed(); this.sweep.rr = rseed();
    this.drone = new Bass(S_DRONE); this.bass = new Bass(S_BASS);
    this.drone.drive = 1.3; this.drone.cBase = 85; this.drone.cPeak = 160; this.drone.feMul = tc(0.4); this.drone.k = 0.9; this.drone.subG = 0.85;
    this.bass.drive = 4.2; this.bass.cBase = 190; this.bass.cPeak = 1700; this.bass.feMul = tc(0.085); this.bass.k = 0.55; this.bass.subG = 0.5;
    this.strings = [new SV(), new SV()];
    this.pads = [new SV(), new SV(), new SV()];
    this.choirs = [new SV(), new SV(), new SV()];
    this.brass = [new SV(), new SV()];
    this.lead = new Brass();
    this.counter = new Strg();
    this.siren = new Siren();
    this.fms = [new FM(), new FM(), new FM(), new FM(), new FM(), new FM(), new FM(), new FM(), new FM(), new FM()];
    this.coefA1 = 0; this.coefA2 = 0; this.coefA3 = 0;
    this.kAtkInc = 1 / (0.0007 * sr);

    // ---- delay (dotted 8th, cross-fed ping-pong) and reverb (2 allpass diffusers -> 4-line FDN) buffers
    let dsz = 1;
    while (dsz < sr * 0.9) dsz <<= 1;
    this.dlSize = dsz; this.dlMask = dsz - 1;
    this.dlBufL = new Float32Array(dsz); this.dlBufR = new Float32Array(dsz);
    this.dlW = 0; this.dlCur = 6 * this.tickLen; this.dlTgt = this.dlCur; this.dlFbL = 0; this.dlFbR = 0;
    const rs = sr / 44100;
    const lens = [1087, 1283, 1481, 1667], aps = [142, 107];
    let total = 0;
    this.rvLen = new Int32Array(4); this.rvOff = new Int32Array(4); this.rvIdx = new Int32Array(4);
    this.rvG = new Float64Array(4); this.rvLp = new Float64Array(4);
    for (let i = 0; i < 4; i++) {
      this.rvLen[i] = Math.round(lens[i] * rs); this.rvOff[i] = total; total += this.rvLen[i];
      this.rvG[i] = Math.pow(10, (-3 * this.rvLen[i]) / (sr * 2.2)); // RT60 ~ 2.2 s
    }
    this.apLen = new Int32Array(2); this.apOff = new Int32Array(2); this.apIdx = new Int32Array(2);
    for (let i = 0; i < 2; i++) { this.apLen[i] = Math.round(aps[i] * rs); this.apOff[i] = total; total += this.apLen[i]; }
    this.rvBuf = new Float32Array(total);
    this.rvDamp = 1 - Math.exp((-TWO_PI * 5200) / sr);
    initDerived(this);

    this.disposed = false;
    // port: teardown ('dispose': process() then returns false so the processor can be collected) and the audition console's stem solo ({ mask }: bit per stem).
    // Nothing musical ever travels over the port (triggers are params, so offline renders stay deterministic).
    if (this.port) {
      this.port.onmessage = (ev) => {
        const d = ev && ev.data;
        if (d === 'dispose') this.disposed = true;
        else if (d && typeof d.mask === 'number' && d.mask === d.mask) this.stemMask = d.mask | 0;
      };
    }
  }

  // ===============================================================================================
  // test hooks
  // ===============================================================================================
  get transitions() {
    const cnt = this._trCount, cap = this._trCap, n = cnt < cap ? cnt : cap;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const j = (cnt - n + i) % cap;
      out[i] = { frame: this._trFrame[j], bar: this._trBar[j], tick: this._trTick[j], from: this._trFrom[j], to: this._trTo[j], beat: this._trBeat[j] === 1 };
    }
    return out;
  }
  get transitionCount() { return this._trCount; }
  get stemGain() { return this.gCur; }

  // ===============================================================================================
  // state machine
  // ===============================================================================================
  killAll() {
    this.kicks[0].on = this.kicks[1].on = false;
    for (let i = 3; i < 5; i++) this.taikos[i].on = false;
    for (let i = 0; i < 3; i++) { this.taikos[i].on = false; this.snares[i].on = false; this.hats[i].on = false; this.choirs[i].on = false; }
    this.crash.on = false; this.sweep.on = false;
    this.drone.reset(); this.bass.reset(); this.lead.reset(); this.counter.reset(); this.siren.reset();
    for (let i = 0; i < 2; i++) { this.strings[i].on = false; this.brass[i].on = false; }
    for (let i = 0; i < 3; i++) this.pads[i].on = false;
    for (let i = 0; i < 10; i++) this.fms[i].on = false;
  }

  killStem(s) {
    for (let i = 3; i < 5; i++) if (this.taikos[i].stem === s) this.taikos[i].on = false;
    for (let i = 0; i < 3; i++) {
      if (this.taikos[i].stem === s) this.taikos[i].on = false;
      if (this.pads[i].stem === s) this.pads[i].on = false;
      if (this.hats[i].stem === s) this.hats[i].on = false;
      if (this.snares[i].stem === s) this.snares[i].on = false;
      if (this.choirs[i].stem === s) this.choirs[i].on = false;
    }
    for (let i = 0; i < 2; i++) {
      if (this.kicks[i].stem === s) this.kicks[i].on = false;
      if (this.strings[i].stem === s) this.strings[i].on = false;
      if (this.brass[i].stem === s) this.brass[i].on = false;
    }
    for (let i = 0; i < 10; i++) if (this.fms[i].stem === s) this.fms[i].on = false;
    if (s === S_DRONE) this.drone.on = false;
    if (s === S_BASS) this.bass.on = false;
    if (s === S_LEAD) this.lead.on = false;
    if (s === S_COUNTER) this.counter.on = false;
    if (s === S_SIREN) this.siren.on = false;
  }

  /** zero every filter / delay / envelope state (used on stop and as NaN recovery) */
  resetDsp() {
    this.killAll();
    this.dlBufL.fill(0); this.dlBufR.fill(0); this.rvBuf.fill(0); this.rvLp.fill(0);
    this.rvIdx.fill(0); this.apIdx.fill(0);
    this.dlFbL = 0; this.dlFbR = 0; this.dcXL = 0; this.dcYL = 0; this.dcXR = 0; this.dcYR = 0;
    this.duckE = 0; this.duckUp = false;
    for (let s = 0; s < N_STEMS; s++) { this.busL[s].fill(0); this.busR[s].fill(0); }
  }

  logTransition(from, to, beat) {
    const j = this._trCount % this._trCap;
    this._trFrame[j] = this.frame; this._trBar[j] = this.bar; this._trTick[j] = this.tick; this._trFrom[j] = from; this._trTo[j] = to; this._trBeat[j] = beat;
    this._trCount++;
  }

  stemTarget(s, t, snap) {
    const cur = this.gCur[s];
    if (snap || (cur === 0 && this.gTgt[s] === 0)) { this.gCur[s] = t; this.gTgt[s] = t; this.gFrom[s] = t; return; }
    this.gFrom[s] = cur; this.gTgt[s] = t;
  }

  /** apply `to` now. `snap`: from silence, no ramps / accents. `beat`: beat-quantised path (no tempo change, no riser). */
  applyState(to, snap, beat) {
    const from = this.activeState;
    this.logTransition(from, to, beat ? 1 : 0);
    this.activeState = to; this.patState = to; this.layerMask = MASK[to];
    this.tempoTarget = to === ST_ESCAPE ? ESCAPE_LIFT : 1; // takes effect on the next bar line (applyTempo)
    this.trimT = STATE_TRIM[to];
    this.urgentPending = false;
    // finish any ramp still running so gFrom reads the true current gains
    if (this.rampActive) this.finishRamp();
    for (let s = 0; s < N_STEMS; s++) { this.stemTarget(s, STEM_T[to * N_STEMS + s], snap); this.lastG[s] = this.gFrom[s]; }
    if (snap) { this.trim = this.trimT; this.rampActive = false; }
    else { this.rampActive = true; this.rampPos = 0; }
    if (!snap && from !== ST_OFF) {
      if (to === ST_VICTORY) { this.trigCrash(1); this.trigTaiko(1, 0); }
      else if (RANK[to] > RANK[from]) { this.trigCrash(beat ? 0.85 : 1); if (beat) this.trigTaiko(0.9, 0); }
      else this.trigSweep(1, Math.round(1.1 * this.sr));
    }
  }

  /** the escape layer's tempo lift (and the return to 138) happens only here, on a bar line */
  applyTempo() {
    if (this.tempoMul !== this.tempoTarget) {
      this.tempoMul = this.tempoTarget;
      this.tickLen = this.tickLen1 / this.tempoMul;
      this.dlTgt = 6 * this.tickLen;
    }
  }

  finishRamp() {
    for (let s = 0; s < N_STEMS; s++) {
      this.gCur[s] = this.gTgt[s]; this.gFrom[s] = this.gTgt[s];
      if (this.gTgt[s] === 0) this.killStem(s);
    }
    this.rampActive = false;
  }

  startSequencer() {
    this.resetDsp();
    this.running = true; this.starting = true; this.stopping = false;
    this.bar = 0; this.tick = 0; this.barAdv = 0; this.barBase = this.frame; this.nextTickFrame = this.frame;
    this.tempoMul = 1; this.tempoTarget = 1; this.tickLen = this.tickLen1; this.dlTgt = 6 * this.tickLen; this.dlCur = this.dlTgt;
    this.fadeGain = 1; this.fadePos = 0;
    this.gCur.fill(0); this.gTgt.fill(0); this.gFrom.fill(0);
    this.activeState = 0; this.patState = 0; this.layerMask = 0;
    this.duckE = 0; this.duckUp = false; this.rampActive = false; this.urgentPending = false;
  }

  stopSequencer() {
    this.resetDsp();
    this.running = false; this.starting = false; this.stopping = false;
    this.bar = 0; this.tick = 0; this.barAdv = 0;
    this.gCur.fill(0); this.gTgt.fill(0); this.gFrom.fill(0);
    this.activeState = 0; this.patState = 0; this.layerMask = 0; this.tempoMul = 1; this.tempoTarget = 1; this.tickLen = this.tickLen1;
    this.rampActive = false; this.fadeGain = 1; this.urgentPending = false;
  }

  /** the state the music should be in: the request, raised to the trench layer while a pulse is held over the dogfight layer */
  effState() {
    const r = this.requested;
    return r === ST_DOGFIGHT && this.frame < this.pulseUntil ? ST_TRENCH : r;
  }

  beginStop(fadeFrames) {
    this.logTransition(this.activeState, 0, fadeFrames < this.tickLen * TICKS_PER_BAR * 0.99 ? 1 : 0);
    this.activeState = 0; this.layerMask = 0; this.stopping = true; this.urgentPending = false;
    this.fadeLen = Math.max(1, Math.round(fadeFrames)); this.fadePos = 0;
  }

  barBoundary() {
    const req = this.effState();
    if (this.starting) { this.starting = false; this.applyState(req, true, false); this.applyTempo(); return; }
    if (this.stopping) {
      this.stopSequencer();
      if (req !== 0) {
        this.startSequencer();
        this.starting = false;
        this.applyState(req, true, false);
        this.applyTempo();
      }
      return;
    }
    if (req !== this.activeState) {
      if (req === 0) this.beginStop(TICKS_PER_BAR * this.tickLen);
      else this.applyState(req, false, false);
    }
    if (this.effState() === this.activeState) this.urgentPending = false;
    this.applyTempo();
  }

  /** beats 2..4 of a bar: the urgent path (and the pulse's entry into the trench layer) lands here */
  beatBoundary() {
    if (this.starting || this.stopping) return;
    const eff = this.effState();
    if (eff === this.activeState) { this.urgentPending = false; return; } // an urgent flag armed with nothing to change is stale
    const pulse = eff === ST_TRENCH && this.requested === ST_DOGFIGHT;
    if (!this.urgentPending && !pulse) return;
    if (eff === 0) {
      const toBar = this.barBase + TICKS_PER_BAR * this.tickLen - this.frame;
      this.beginStop(toBar > 0 ? toBar : TICKS_PER_BAR * this.tickLen);
    } else this.applyState(eff, false, true);
  }

  // ===============================================================================================
  // sequencer events
  // ===============================================================================================
  onTick() {
    const t = this.tick;
    if (t === 0) {
      this.bar += this.barAdv; this.barAdv = 0; // `bar` counts bars completed, advancing exactly on the bar line
      this.barBoundary();
      if (!this.running) return;
    } else if ((t & 7) === 0) {
      this.beatBoundary();
    }
    if ((t & 1) === 0) this.onStep(t >> 1); else this.onSub(t >> 1);
    let nt = t + 1;
    if (nt === TICKS_PER_BAR) { nt = 0; this.barAdv = 1; this.barBase += TICKS_PER_BAR * this.tickLen; }
    this.tick = nt;
    this.nextTickFrame = Math.round(this.barBase + nt * this.tickLen);
  }

  onStep(s) {
    const st = this.patState;
    if (st === ST_OFF) return;
    const vic = st === ST_VICTORY;
    const bi = vic ? this.bar & 7 : this.bar & 15;
    const ch = vic ? CH_VIC : CH_MAIN;
    const ci = (bi << 1) | (s >> 3);
    const stepLen = 2 * this.tickLen;
    this.patBar = bi; this.patChord = ch; this.patCi = ci;
    // riser through the last beat of a bar if a (bar-quantised) step up is pending
    if (s === 12 && !this.stopping) {
      const rq = this.effState();
      if (rq !== st && rq !== 0 && RANK[rq] > RANK[st]) {
        const end = Math.round(this.barBase + TICKS_PER_BAR * this.tickLen);
        this.trigSweep(0, end - this.frame);
      }
    }
    if (st === ST_HANGAR) {
      if (s === 0) {
        this.trigDrone(ch, bi, stepLen);
        if ((bi & 3) === 0) this.trigSweep(1, Math.round(2.6 * this.sr));
      }
      const mv = MIL[bi & 3][s];
      if (mv > 0) this.trigSnare(S_PERC, mv, mv < 0.4);
      if (s === 0 || s === 8) { if (ch.chg[ci]) this.trigPad(ch, ci, stepLen, true); }
      const hb = HANG_BELL[bi & 1][s];
      if (hb > 0) this.trigBell(S_BELL, ch.tones[ci * 4 + (bi & 1 ? 1 : 2)] + 24, hb, (bi & 1) ? 0.45 : -0.45, 1.6);
    } else if (vic) {
      if (s === 0) this.trigDrone(ch, bi, stepLen);
      if (s === 0 || s === 8) { if (ch.chg[ci]) { this.trigPad(ch, ci, stepLen, false); this.trigChoir(ch, ci, stepLen); } }
      const tk = bi === 7 ? TK_VIC_ROLL[s] : TK_VIC[bi & 1][s];
      if (tk > 0) this.trigTaiko(tk, bi === 7 ? (s < 12 ? 1 : 0) : 0);
      if ((s & 1) === 0) {
        const idx = ARP_RES[s >> 1];
        this.trigPluck(S_ARP, ch.tones[ci * 4 + (idx & 3)] + 12 * (idx >> 2) + 12, 0.5, s & 2 ? 0.4 : -0.4);
      }
      const bv = (bi & 1) ? BELL_B[s] : BELL_A[s];
      if (bv > 0) this.trigBell(S_BELL, ch.tones[ci * 4 + (s === 0 ? 2 : 1)] + 12, bv * 0.8, s === 0 ? -0.3 : 0.3, 0.4);
      const bh = BRASS_V[bi & 1][s];
      if (bh > 0) this.brassHit(ch, ci, bh, stepLen, BRASS_V[bi & 1], s);
      this.leadSeq(LEAD_V[bi], s, stepLen);
    } else {
      // dogfight / trench / escape
      const esc = st === ST_ESCAPE;
      this.drums(s, bi, esc);
      this.bassSeq(this.bass, (esc ? BASS_E : BASS_A)[bi & 1], s, ch.roots[ci], stepLen, S_BASS);
      if (s === 0 || s === 8) {
        if (ch.chg[ci]) { this.trigPad(ch, ci, stepLen, false); this.trigChoir(ch, ci, stepLen); }
        if (esc && ch.chg[ci]) this.trigSiren(ch, ci, stepLen);
      }
      this.taikoSeq(s, bi, st);
      this.leadSeq(LEAD[bi], s, stepLen);
      const seq = ARP_SEQ[bi & 1];
      const idx = seq[s];
      this.trigPluck(S_ARP, ch.tones[ci * 4 + (idx & 3)] + 12 + 12 * (idx >> 2), (s % 3 === 0) ? 0.95 : 0.55, (s & 1) ? 0.45 : -0.45);
      const bv = (bi & 1) ? BELL_B[s] : BELL_A[s];
      if (bv > 0) this.trigBell(S_BELL, ch.tones[ci * 4 + (s === 0 ? 2 : 3)] + 12, bv, (s & 2) ? 0.5 : -0.5, 0.4);
      if (st >= ST_TRENCH) {
        this.counterSeq(s, bi, stepLen);
        this.ostinato(ch, ci, bi, s, stepLen);
      }
      if (esc) {
        const h2 = HATS2[s];
        if (h2 > 0) this.trigHat(S_HAT2, h2, false, (s & 2) ? 0.3 : -0.3);
        const bh = BRASS[bi & 1][s];
        if (bh > 0) this.brassHit(ch, ci, bh, stepLen, BRASS[bi & 1], s);
      }
    }
  }

  /** odd ticks (32nd positions): hat / snare rolls in the escape layer, on fill bars */
  onSub(s) {
    if (this.patState === ST_ESCAPE && s >= 12 && (this.bar & 3) === 3) {
      this.trigHat(S_HAT2, 0.3 + 0.1 * (s - 12), false, (s & 1) ? 0.35 : -0.35);
      if (s >= 14) this.trigSnare(S_SNARE, 0.35, true);
    }
  }

  drums(s, bi, esc) {
    const v = DRUM_BAR[bi];
    if (esc) {
      const kv = KICKS_E[v === 3 ? 1 : 0][s];
      if (kv > 0) this.trigKick(S_DRUM, kv);
      const sv = SNARES_E[v === 3 ? 1 : 0][s];
      if (sv > 0) this.trigSnare(S_SNARE, sv, sv < 0.4);
    } else {
      const kv = KICKS[v][s];
      if (kv > 0) this.trigKick(S_DRUM, kv);
      const sv = SNARES[v][s];
      if (sv > 0) this.trigSnare(S_SNARE, sv, sv < 0.4);
    }
    const hv = HATS[v === 1 || v === 3 ? 1 : 0][s];
    if (hv > 0) this.trigHat(S_DRUM, hv, false, (s & 2) ? 0.22 : -0.22);
    const ov = OPENH[BAR_OPEN[bi]][s];
    if (ov > 0) this.trigHat(S_DRUM, ov, true, 0.18);
  }

  taikoSeq(s, bi, st) {
    const fillBar = st === ST_DOGFIGHT ? (bi & 7) === 7 : (bi & 3) === 3;
    if (fillBar && s >= 12) {
      const v = TK_FILL[s];
      if (v > 0) this.trigTaiko(v, s === 12 || s === 13 ? 2 : s === 14 ? 1 : 0);
      return;
    }
    const tv = st === ST_DOGFIGHT ? TK_L2[bi & 1][s] : st === ST_TRENCH ? TK_L3[bi & 1][s] : TK_L4[s];
    if (tv > 0) this.trigTaiko(tv, (s & 7) === 0 ? 0 : 1);
  }

  bassSeq(v, pattern, s, root, stepLen, stem) {
    let off = pattern[s];
    if (off === -99) return;
    if (off >= 100) { const tn = this.patChord.tones, b = this.patCi * 4; off = off === 100 ? tn[b + 3] - tn[b] : tn[b + 1] - tn[b]; if (off > 11) off -= 12; }
    let len = 1;
    while (len < 4 && s + len < 16 && pattern[s + len] === -99) len++;
    if (this.gTgt[stem] <= 0) return;
    const vel = (s & 3) === 0 ? 1 : off === 12 ? 0.6 : 0.52;
    this.trigBass(v, root + off, vel, len * stepLen * 0.92);
  }

  leadSeq(notes, s, stepLen) {
    for (let i = 0; i < notes.length; i += 3) {
      if (notes[i] === s) { this.trigLead(notes[i + 1], notes[i + 2] * stepLen * 0.95); return; }
    }
  }

  counterSeq(s, bi, stepLen) {
    const notes = COUNTER[bi];
    for (let i = 0; i < notes.length; i += 3) {
      if (notes[i] === s) { this.trigCounter(notes[i + 1], notes[i + 2] * stepLen * 0.97); return; }
    }
  }

  ostinato(ch, ci, bi, s, stepLen) {
    const idx = OST[(bi >> 1) & 1][s];
    if (idx < 0 || this.gTgt[S_STRING] <= 0) return;
    const b = ci * 4, t = ch.tones;
    const m = idx < 4 ? t[b + idx] : idx === 4 ? t[b] + 12 : t[b + 2] + 12;
    const vel = (s & 3) === 0 ? 1 : (s & 1) === 0 ? 0.7 : 0.5;
    this.trigString(m, vel, stepLen);
  }

  // ===============================================================================================
  // voice triggers
  // ===============================================================================================
  /** noise seed for a voice, a pure function of (seed, frame, stem, kind): independent of voice allocation, so killing or re-using voices never changes the noise of another note */
  noiseSeed(stem, kind) {
    return mix32(this.seed + Math.imul(this.frame | 0, 0x9e3779b1) + Math.imul(stem + 1, 0x632be5ab) + kind * 0x3c6ef372) || 1;
  }

  duckKick(vel) {
    this.duckTgt = vel > 1 ? 1 : vel; this.duckUp = true;
  }

  trigKick(stem, vel) {
    if (this.gTgt[stem] <= 0) return;
    const v = pickVoice(this.kicks, this.stolen);
    v.on = true; v.stem = stem; v.ph = 0; v.f = 150 + 40 * vel; v.fEnd = 46; v.fMul = this.kFMul; v.a = 1; v.aMul = this.kAMul; v.atk = 0; v.cl = 1; v.clMul = this.kClMul;
    v.nz = 0.22; v.lp = 0; v.vel = vel; v.drv = 1.8; v.lvl = 1; v.kill = 0.002; v.rs = this.noiseSeed(stem, 1);
    this.duckKick(vel);
  }

  /** taiko / tom: a low membrane thump with a skin slap. cls 0 low, 1 mid, 2 high */
  trigTaiko(vel, cls) {
    if (this.gTgt[S_TAIKO] <= 0) return;
    const v = pickVoice(this.taikos, this.stolen);
    v.on = true; v.stem = S_TAIKO; v.ph = 0;
    v.f = cls === 0 ? 118 : cls === 1 ? 150 : 190; v.fEnd = cls === 0 ? 52 : cls === 1 ? 66 : 86;
    v.fMul = this.tkFMul; v.a = 1; v.aMul = cls === 0 ? this.tkAMul0 : cls === 1 ? this.tkAMul1 : this.tkAMul2; v.atk = 0;
    v.cl = 1; v.clMul = this.tkClMul; v.nz = 0.55; v.lp = 0; v.vel = vel; v.drv = 1.25; v.lvl = 1; v.kill = 0.012; v.rs = this.noiseSeed(S_TAIKO, 11 + cls);
    this.duckKick(vel * 0.45);
  }

  trigSnare(stem, vel, ghost) {
    if (this.gTgt[stem] <= 0) return;
    const v = pickVoice(this.snares, this.stolen), sr = this.sr;
    v.on = true; v.stem = stem; v.p1 = 0; v.p2 = 0; v.pe = 1; v.ba = ghost ? 0.5 : 1; v.na = 1; v.atk = 0; v.lp = 0; v.lp2 = 0;
    v.bMul = Math.exp(-1 / ((ghost ? 0.03 : 0.045) * sr));
    v.nMul = Math.exp(-1 / ((ghost ? 0.032 : 0.085) * sr));
    v.vel = vel; v.lvl = 1; v.rs = this.noiseSeed(stem, 2);
  }

  trigHat(stem, vel, open, pan) {
    if (this.gTgt[stem] <= 0) return;
    if (!open) { // a closed hat chokes the open ones
      for (let i = 0; i < 3; i++) { const h = this.hats[i]; if (h.on && h.open) h.aMul = Math.exp(-1 / (0.006 * this.sr)); }
    }
    const v = pickVoice(this.hats, this.stolen), sr = this.sr;
    v.on = true; v.stem = stem; v.a = 1; v.atk = 0; v.lp1 = 0; v.lp2 = 0; v.open = open; v.vel = vel; v.lvl = 1; v.rs = this.noiseSeed(stem, open ? 4 : 3);
    v.aMul = Math.exp(-1 / ((open ? 0.13 : 0.018) * sr));
    const p = (pan + 1) * QUARTER_PI;
    v.gl = Math.cos(p); v.gr = Math.sin(p);
  }

  trigCrash(vel) {
    const v = this.crash;
    v.on = true; v.a = 1; v.atk = 0; v.l1 = 0; v.r1 = 0; v.l2 = 0; v.r2 = 0; v.vel = vel; v.lvl = 1; v.rl = this.noiseSeed(S_FX, 5); v.rr = this.noiseSeed(S_FX, 6);
  }

  /** mode 0: riser (length `rem` frames, ends exactly at its last frame); mode 1: down-sweep tail */
  trigSweep(mode, rem) {
    if (rem < 64) return;
    const v = this.sweep;
    v.rl = this.noiseSeed(S_FX, 7 + mode); v.rr = this.noiseSeed(S_FX, 9 + mode);
    v.on = true; v.mode = mode; v.rem = rem; v.tot = rem; v.c1L = 0; v.c2L = 0; v.c1R = 0; v.c2R = 0; v.cc = 0; v.atk = 0; v.a = 1; v.vel = 1; v.lvl = 1;
    if (mode === 0) { v.cut = 380; v.cutMul = Math.pow(9500 / 380, 16 / rem); } else { v.cut = 6500; v.cutMul = Math.pow(240 / 6500, 16 / rem); }
    v.k = mode === 0 ? 0.55 : 0.8;
  }

  trigBass(v, midi, vel, gateSamples) {
    const ft = MIDI_HZ[midi | 0];
    if (!v.on) v.e = 0;
    if (!v.on || v.e < 0.02) v.f = ft;
    v.on = true; v.ft = ft; v.vel = vel; v.gate = gateSamples; v.rel = false; v.fe = 1; v.lvl = 1;
  }

  /** hangar / victory sub drone: the bar's root, held for the whole bar */
  trigDrone(ch, bi, stepLen) {
    if (this.gTgt[S_DRONE] <= 0) return;
    this.trigBass(this.drone, ch.roots[bi * 2], 0.9, stepLen * 15.6);
  }

  trigLead(midi, gateSamples) {
    const v = this.lead;
    if (this.gTgt[S_LEAD] <= 0) return;
    const ft = MIDI_HZ[midi | 0];
    if (!v.on) v.e = 0;
    if (!v.on || v.e < 0.05) { v.f = ft; v.vibAmt = 0; v.blat = 1; } else v.blat = v.blat > 0.3 ? v.blat : 0.3;
    v.on = true; v.ft = ft; v.gate = gateSamples; v.rel = false; v.vel = 1; v.lvl = 1;
  }

  trigCounter(midi, gateSamples) {
    const v = this.counter;
    if (this.gTgt[S_COUNTER] <= 0) return;
    const ft = MIDI_HZ[midi | 0];
    if (!v.on) v.e = 0;
    if (!v.on || v.e < 0.05) { v.f = ft; v.vibAmt = 0; v.fe = 0; }
    v.on = true; v.ft = ft; v.gate = gateSamples; v.rel = false; v.vel = 1; v.lvl = 1;
  }

  trigPluck(stem, midi, vel, pan) {
    if (this.gTgt[stem] <= 0) return;
    const v = pickVoice(this.fms, this.stolen), sr = this.sr;
    const f = MIDI_HZ[midi | 0];
    v.on = true; v.stem = stem; v.cph = 0; v.mph = 0; v.cInc = f / sr; v.mInc = f / sr;
    v.idx = 2.4 / TWO_PI; v.idxEnd = 0.35 / TWO_PI; v.idxMul = Math.exp(-1 / (0.06 * sr));
    v.a = 1; v.aMul = Math.exp(-1 / (0.1 * sr)); v.atk = 0; v.vel = vel; v.lvl = 1; v.kill = 0.03;
    const p = (pan + 1) * QUARTER_PI;
    v.gl = Math.cos(p); v.gr = Math.sin(p);
  }

  /** FM bell; `tail` scales the ring time (1.6 = long orbital ping) */
  trigBell(stem, midi, vel, pan, tail) {
    if (this.gTgt[stem] <= 0) return;
    const v = pickVoice(this.fms, this.stolen), sr = this.sr;
    const f = MIDI_HZ[midi | 0];
    v.on = true; v.stem = stem; v.cph = 0; v.mph = 0; v.cInc = f / sr; v.mInc = (f * 3) / sr;
    v.idx = 3.6 / TWO_PI; v.idxEnd = 0.8 / TWO_PI; v.idxMul = Math.exp(-1 / (0.5 * tail * sr));
    v.a = 1; v.aMul = Math.exp(-1 / (0.4 * tail * sr)); v.atk = 0; v.vel = vel; v.lvl = 1; v.kill = 0.03;
    const p = (pan + 1) * QUARTER_PI;
    v.gl = Math.cos(p); v.gr = Math.sin(p);
  }

  /** prepare a detuned-saw chord voice from this.tmpNotes[0..nn): 2 detuned saws per note, panned apart */
  startSV(v, stem, nn, det, spread, gain, atkS, sus, decT, relT, gateS, cBase, cPeak, feT, q, lfoHz, lfoDepth, drift) {
    const sr = this.sr;
    const notes = this.tmpNotes;
    const nOsc = nn * 2;
    v.on = true; v.stem = stem; v.nOsc = nOsc;
    const g = gain / Math.sqrt(nOsc);
    let rs = this.rsSV;
    for (let k = 0; k < nn; k++) {
      const f = MIDI_HZ[notes[k] | 0];
      for (let j = 0; j < 2; j++) {
        const idx = k * 2 + j;
        const cents = (j === 0 ? -det : det) * (1 + 0.12 * k);
        v.baseInc[idx] = (f * Math.pow(2, cents / 1200)) / sr;
        v.inc[idx] = v.baseInc[idx];
        rs ^= rs << 13; rs ^= rs >>> 17; rs ^= rs << 5;
        v.ph[idx] = (rs >>> 0) / 4294967296;
        let pos = j === 0 ? -spread : spread;
        if (k & 1) pos = -pos;
        const a = (pos + 1) * QUARTER_PI;
        v.gL[idx] = Math.cos(a) * g; v.gR[idx] = Math.sin(a) * g;
      }
    }
    this.rsSV = rs;
    v.e = 0; v.stage = 0; v.gate = Math.max(1, Math.round(gateS * sr)); v.atkInc = 1 / Math.max(2, atkS * sr);
    v.sus = sus; v.dMul = Math.exp(-1 / (decT * sr)); v.rMul = Math.exp(-1 / (relT * sr));
    v.fe = 1; v.feMul = Math.exp(-1 / (feT * sr)); v.cBase = cBase; v.cPeak = cPeak; v.k = 1 / q;
    v.c1L = 0; v.c2L = 0; v.c1R = 0; v.c2R = 0; v.cc = 0;
    v.lfo = 0; v.lfoInc = lfoHz / sr; v.lfoDepth = lfoDepth; v.drift = drift; v.lvl = 1;
  }

  /** gate length (s) of a pad / choir / siren note started at half-bar `ci`: until the next chord change (or the loop end) */
  holdSteps(ch, ci) {
    const n = ch.chg.length;
    let len = 8;
    if (!ch.chg[(ci + 1) % n] && (ci & 1) === 0) len = 16;
    return len;
  }

  trigPad(ch, ci, stepLen, hangar) {
    if (this.gTgt[S_PAD] <= 0) return;
    const v = pickVoice(this.pads, this.stolen), n = this.tmpNotes;
    const t = ch.tones, b = ci * 4;
    n[0] = t[b] - 12; n[1] = t[b + 2]; n[2] = t[b + 3]; n[3] = t[b + 1] + 12;
    const gate = stepLen * this.holdSteps(ch, ci) * this.isr;
    if (hangar) this.startSV(v, S_PAD, 4, 9, 0.85, 1, 0.9, 1, 1, 0.9, gate, 420, 3200, 1.6, 1.25, 0.09, 0.55, 0.0016);
    else this.startSV(v, S_PAD, 4, 7, 0.8, 1, 0.16, 1, 1, 0.16, gate, 650, 2700, 1.1, 1.0, 0.17, 0.28, 0.0012);
  }

  /** "ah" choir swell: detuned saws through a 3-band formant bank (see renderChoir) */
  trigChoir(ch, ci, stepLen) {
    if (this.gTgt[S_CHOIR] <= 0) return;
    const v = pickVoice(this.choirs, this.stolen), n = this.tmpNotes;
    const t = ch.tones, b = ci * 4;
    n[0] = t[b]; n[1] = t[b + 2]; n[2] = t[b + 1] + 12; // root, fifth, tenth: open and stable under the melody
    const gate = stepLen * this.holdSteps(ch, ci) * this.isr;
    this.startSV(v, S_CHOIR, 3, 8, 0.7, 1, 0.55, 1, 1, 0.7, gate, 0, 0, 1, 1, 0, 0, 0);
    v.fs.fill(0); v.vib = 0; v.vibInc = 5.1 / this.sr; v.vibDepth = 0.0035;
  }

  /** staccato string-synth ostinato note */
  trigString(midi, vel, stepLen) {
    const v = pickVoice(this.strings, this.stolen), n = this.tmpNotes;
    n[0] = midi; n[1] = midi + 12;
    this.startSV(v, S_STRING, 2, 9, 0.5, vel, 0.004, 0, 0.07, 0.03, stepLen * 0.56 * this.isr, 700, 3400, 0.05, 1.2, 0, 0, 0);
  }

  /** brass chord hit; the held length follows the pattern's rests */
  brassHit(ch, ci, vel, stepLen, pattern, s) {
    if (this.gTgt[S_BRASS] <= 0) return;
    let len = 1;
    while (len < 4 && pattern[(s + len) & 15] === 0 && s + len < 16) len++;
    const v = pickVoice(this.brass, this.stolen), n = this.tmpNotes;
    const t = ch.tones, b = ci * 4;
    n[0] = t[b] - 12; n[1] = t[b]; n[2] = t[b + 2];
    this.startSV(v, S_BRASS, 3, 13, 0.4, vel, 0.014, 0.55, 0.14, 0.035, len * stepLen * 0.95 * this.isr, 900, 4800, 0.2, 1.3, 0, 0, 0);
  }

  trigSiren(ch, ci, stepLen) {
    if (this.gTgt[S_SIREN] <= 0) return;
    const v = this.siren;
    const lo = ch.roots[ci] + 36; // 3 octaves above the bass root
    const holdSteps = this.holdSteps(ch, ci);
    if (!v.on) { v.e = 0; v.c1 = 0; v.c2 = 0; v.cc = 0; }
    v.on = true; v.f0 = MIDI_HZ[lo | 0]; v.depth = ch.thirds[ci];
    v.lfo = 0; v.lfoInc = 1 / (stepLen * 8); // one sweep cycle per 2 beats = 8 steps (stepLen is in samples)
    v.rel = false; v.gate = Math.round(stepLen * holdSteps * 0.98); v.vel = 1; v.lvl = 1;
  }

  // ===============================================================================================
  // rendering (voice-major, into per-stem buses)
  // ===============================================================================================
  setCoef(cut, k) {
    if (cut > this.maxCut) cut = this.maxCut;
    if (cut < 20) cut = 20;
    const g = Math.tan(Math.PI * cut * this.isr);
    const a1 = 1 / (1 + g * (g + k));
    this.coefA1 = a1; this.coefA2 = g * a1; this.coefA3 = g * g * a1;
  }

  renderKick(v, n) {
    const L = this.busL[v.stem], R = this.busR[v.stem];
    const isr = this.isr, fEnd = v.fEnd, fMul = v.fMul, aMul = v.aMul, clMul = v.clMul, atkInc = this.kAtkInc;
    const vel = v.vel, drv = v.drv, nz = v.nz;
    let ph = v.ph, f = v.f, a = v.a, atk = v.atk, cl = v.cl, rs = v.rs, lp = v.lp;
    for (let i = 0; i < n; i++) {
      f = fEnd + (f - fEnd) * fMul;
      ph += f * isr; if (ph >= 1) ph -= 1;
      rs ^= rs << 13; rs ^= rs >>> 17; rs ^= rs << 5;
      lp += 0.3 * (rs * NOISE_SCALE - lp);
      cl *= clMul;
      atk += atkInc; if (atk > 1) atk = 1;
      const y = sc(sinT(ph) * a * drv) * 0.92 + lp * cl * nz;
      const o = y * atk * vel;
      L[i] += o; R[i] += o;
      a *= aMul;
    }
    v.ph = ph; v.f = f; v.a = a; v.atk = atk; v.cl = cl; v.rs = rs; v.lp = lp; v.lvl = a;
    if (a < v.kill) v.on = false;
  }

  renderSnare(v, n) {
    const L = this.busL[v.stem], R = this.busR[v.stem];
    const isr = this.isr, bMul = v.bMul, nMul = v.nMul, vel = v.vel;
    const kHp = this.kSnHp, kLp = this.kSnLp, atkInc = this.kHatAtk;
    let p1 = v.p1, p2 = v.p2, pe = v.pe, ba = v.ba, na = v.na, atk = v.atk, lp = v.lp, lp2 = v.lp2, rs = v.rs;
    const peMul = this.snPeMul;
    for (let i = 0; i < n; i++) {
      pe *= peMul;
      p1 += 182 * (1 + 0.55 * pe) * isr; if (p1 >= 1) p1 -= 1;
      p2 += 331 * (1 + 0.35 * pe) * isr; if (p2 >= 1) p2 -= 1;
      rs ^= rs << 13; rs ^= rs >>> 17; rs ^= rs << 5;
      const w = rs * NOISE_SCALE;
      lp += kHp * (w - lp);
      lp2 += kLp * ((w - lp) - lp2);
      atk += atkInc; if (atk > 1) atk = 1;
      const body = (sinT(p1) * 0.7 + sinT(p2) * 0.3) * ba;
      const y = (body * 0.75 + lp2 * na * 1.9) * atk * vel;
      L[i] += y; R[i] += y;
      ba *= bMul; na *= nMul;
    }
    v.p1 = p1; v.p2 = p2; v.pe = pe; v.ba = ba; v.na = na; v.atk = atk; v.lp = lp; v.lp2 = lp2; v.rs = rs;
    v.lvl = na > ba ? na : ba;
    if (na < 0.003 && ba < 0.003) v.on = false;
  }

  renderHat(v, n) {
    const L = this.busL[v.stem], R = this.busR[v.stem];
    const k1 = this.kHat1, k2 = this.kHat2, aMul = v.aMul, atkInc = this.kHatAtk, gl = v.gl * v.vel, gr = v.gr * v.vel;
    let a = v.a, atk = v.atk, lp1 = v.lp1, lp2 = v.lp2, rs = v.rs;
    for (let i = 0; i < n; i++) {
      rs ^= rs << 13; rs ^= rs >>> 17; rs ^= rs << 5;
      const w = rs * NOISE_SCALE;
      lp1 += k1 * (w - lp1);
      const h1 = w - lp1;
      lp2 += k2 * (h1 - lp2);
      const h2 = h1 - lp2;
      atk += atkInc; if (atk > 1) atk = 1;
      const y = h2 * a * atk * 1.7;
      L[i] += y * gl; R[i] += y * gr;
      a *= aMul;
    }
    v.a = a; v.atk = atk; v.lp1 = lp1; v.lp2 = lp2; v.rs = rs; v.lvl = a;
    if (a < 0.003) v.on = false;
  }

  renderCrash(v, n) {
    const L = this.busL[S_FX], R = this.busR[S_FX];
    const k1 = this.kCrash1, k2 = this.kCrash2, aMul = this.crAMul, atkInc = this.kCrAtk, vel = v.vel;
    let a = v.a, atk = v.atk, l1 = v.l1, r1 = v.r1, l2 = v.l2, r2 = v.r2, rl = v.rl, rr = v.rr;
    for (let i = 0; i < n; i++) {
      rl ^= rl << 13; rl ^= rl >>> 17; rl ^= rl << 5;
      rr ^= rr << 13; rr ^= rr >>> 17; rr ^= rr << 5;
      const wl = rl * NOISE_SCALE, wr = rr * NOISE_SCALE;
      l1 += k1 * (wl - l1); r1 += k1 * (wr - r1);
      const hl = wl - l1, hr = wr - r1;
      l2 += k2 * (hl - l2); r2 += k2 * (hr - r2);
      atk += atkInc; if (atk > 1) atk = 1;
      const g = a * atk * vel * 0.9;
      L[i] += (hl - l2 * 0.5) * g; R[i] += (hr - r2 * 0.5) * g;
      a *= aMul;
    }
    v.a = a; v.atk = atk; v.l1 = l1; v.r1 = r1; v.l2 = l2; v.r2 = r2; v.rl = rl; v.rr = rr; v.lvl = a;
    if (a < 0.002) v.on = false;
  }

  renderSweep(v, n) {
    const L = this.busL[S_FX], R = this.busR[S_FX];
    const mode = v.mode, k = v.k, tot = v.tot, fadeN = Math.max(8, 0.003 * this.sr);
    let c1L = v.c1L, c2L = v.c2L, c1R = v.c1R, c2R = v.c2R, rem = v.rem, cc = v.cc, a1 = v.a1, a2 = v.a2, a3 = v.a3, cut = v.cut;
    let a = v.a, atk = v.atk, rl = v.rl, rr = v.rr;
    const cutMul = v.cutMul, aMul = this.swAMul, atkInc = this.kSwAtk;
    for (let i = 0; i < n; i++) {
      if (cc === 0) {
        cc = 16; cut *= cutMul;
        this.setCoef(cut, k); a1 = this.coefA1; a2 = this.coefA2; a3 = this.coefA3;
      }
      cc--;
      rl ^= rl << 13; rl ^= rl >>> 17; rl ^= rl << 5;
      rr ^= rr << 13; rr ^= rr >>> 17; rr ^= rr << 5;
      const xl = rl * NOISE_SCALE, xr = rr * NOISE_SCALE;
      let v3 = xl - c2L, v1 = a1 * c1L + a2 * v3, v2 = c2L + a2 * c1L + a3 * v3;
      c1L = 2 * v1 - c1L; c2L = 2 * v2 - c2L;
      const oL = mode === 0 ? v1 * k : v2;
      v3 = xr - c2R; const w1 = a1 * c1R + a2 * v3, w2 = c2R + a2 * c1R + a3 * v3;
      c1R = 2 * w1 - c1R; c2R = 2 * w2 - c2R;
      const oR = mode === 0 ? w1 * k : w2;
      let g;
      if (mode === 0) {
        const prog = 1 - rem / tot;
        g = prog * prog * 1.0 * (rem < fadeN ? rem / fadeN : 1);
      } else {
        atk += atkInc; if (atk > 1) atk = 1;
        g = a * atk * 0.4;
        a *= aMul;
      }
      L[i] += oL * g; R[i] += oR * g;
      rem--;
      if (rem <= 0) { v.on = false; break; }
    }
    v.c1L = c1L; v.c2L = c2L; v.c1R = c1R; v.c2R = c2R; v.rem = rem; v.cc = cc; v.a1 = a1; v.a2 = a2; v.a3 = a3; v.cut = cut; v.a = a; v.atk = atk;
    v.rl = rl; v.rr = rr; v.lvl = 1;
  }

  renderBass(v, n) {
    const L = this.busL[v.stem], R = this.busR[v.stem];
    const isr = this.isr, drive = v.drive, subG = v.subG, k = v.k, feMul = v.feMul, cBase = v.cBase, cPeak = v.cPeak, vel = v.vel;
    const atkInc = this.bsAtkInc, relMul = this.bsRelMul, glide = this.bsGlide;
    let ph1 = v.ph1, ph2 = v.ph2, f = v.f, e = v.e, rel = v.rel, gate = v.gate, fe = v.fe, c1 = v.c1, c2 = v.c2;
    let cc = v.cc, a1 = v.a1, a2 = v.a2, a3 = v.a3;
    const ft = v.ft;
    for (let i = 0; i < n; i++) {
      if (cc === 0) {
        cc = 16;
        this.setCoef(cBase + cPeak * fe, k);
        a1 = this.coefA1; a2 = this.coefA2; a3 = this.coefA3;
      }
      cc--;
      f += (ft - f) * glide;
      const inc = f * isr;
      ph1 += inc; if (ph1 >= 1) ph1 -= 1;
      ph2 += inc * 1.0065; if (ph2 >= 1) ph2 -= 1;
      const x = (2 * ph1 - 1) * 0.55 + (2 * ph2 - 1) * 0.35;
      const v3 = x - c2, v1 = a1 * c1 + a2 * v3, v2 = c2 + a2 * c1 + a3 * v3;
      c1 = 2 * v1 - c1; c2 = 2 * v2 - c2;
      const dist = sc(v2 * drive) * 0.62;
      const sub = sinT(ph1) * subG;
      if (!rel) {
        e += (vel - e) * atkInc; // one-pole toward the note velocity: smooth even when a note retriggers a sounding one
        if (--gate <= 0) rel = true;
      } else e *= relMul;
      fe *= feMul;
      const o = (dist + sub) * e;
      L[i] += o; R[i] += o;
    }
    v.ph1 = ph1; v.ph2 = ph2; v.f = f; v.e = e; v.rel = rel; v.gate = gate; v.fe = fe; v.c1 = c1; v.c2 = c2;
    v.cc = cc; v.a1 = a1; v.a2 = a2; v.a3 = a3; v.lvl = e;
    if (rel && e < 0.0005) v.on = false;
  }

  renderSV(v, n) {
    const L = this.busL[v.stem], R = this.busR[v.stem];
    const tmpL = this.svTmpL, tmpR = this.svTmpR;
    const nOsc = v.nOsc, ph = v.ph, inc = v.inc, gL = v.gL, gR = v.gR, baseInc = v.baseInc;
    const k = v.k, cBase = v.cBase, cPeak = v.cPeak, feMul = v.feMul, atkInc = v.atkInc, sus = v.sus, dMul = v.dMul, rMul = v.rMul;
    const lfoInc = v.lfoInc * 16, lfoDepth = v.lfoDepth, drift = v.drift;
    let e = v.e, stage = v.stage, gate = v.gate, fe = v.fe, cc = v.cc, a1 = v.a1, a2 = v.a2, a3 = v.a3, lfo = v.lfo;
    let c1L = v.c1L, c2L = v.c2L, c1R = v.c1R, c2R = v.c2R;
    let alive = true, done = 0;
    while (done < n && alive) {
      if (cc === 0) {
        cc = 16;
        lfo += lfoInc; if (lfo >= 1) lfo -= 1;
        let cut = cBase + (cPeak - cBase) * fe;
        if (lfoDepth !== 0) cut *= 1 + lfoDepth * sinT(lfo);
        this.setCoef(cut, k); a1 = this.coefA1; a2 = this.coefA2; a3 = this.coefA3;
        if (drift !== 0) {
          for (let j = 0; j < nOsc; j++) {
            let q = lfo * 3 + j * 0.173; q -= Math.floor(q);
            inc[j] = baseInc[j] * (1 + drift * sinT(q));
          }
        }
      }
      const m = cc < n - done ? cc : n - done;
      for (let t = 0; t < m; t++) { tmpL[t] = 0; tmpR[t] = 0; }
      for (let j = 0; j < nOsc; j += 2) { // oscillators come in detuned pairs: two per pass halves the bus traffic
        let p = ph[j], q = ph[j + 1];
        const ip = inc[j], iq = inc[j + 1], gl = gL[j], gr = gR[j], hl = gL[j + 1], hr = gR[j + 1];
        for (let t = 0; t < m; t++) {
          p += ip; if (p >= 1) p -= 1;
          q += iq; if (q >= 1) q -= 1;
          const s = 2 * p - 1, u = 2 * q - 1;
          tmpL[t] += s * gl + u * hl; tmpR[t] += s * gr + u * hr;
        }
        ph[j] = p; ph[j + 1] = q;
      }
      for (let t = 0; t < m; t++) {
        let v3 = tmpL[t] - c2L; const v1 = a1 * c1L + a2 * v3, v2 = c2L + a2 * c1L + a3 * v3;
        c1L = 2 * v1 - c1L; c2L = 2 * v2 - c2L;
        v3 = tmpR[t] - c2R; const w1 = a1 * c1R + a2 * v3, w2 = c2R + a2 * c1R + a3 * v3;
        c1R = 2 * w1 - c1R; c2R = 2 * w2 - c2R;
        if (stage === 0) { e += atkInc; if (e >= 1) { e = 1; stage = 1; } }
        else if (stage === 1) e = sus + (e - sus) * dMul;
        else e *= rMul;
        if (stage < 2 && --gate <= 0) stage = 2;
        fe *= feMul;
        const i = done + t;
        L[i] += v2 * e; R[i] += w2 * e;
        if (e < 0.003 && stage !== 0) { alive = false; break; }
      }
      cc -= m; done += m;
    }
    v.e = e; v.stage = stage; v.gate = gate; v.fe = fe; v.cc = cc; v.a1 = a1; v.a2 = a2; v.a3 = a3; v.lfo = lfo;
    v.c1L = c1L; v.c2L = c2L; v.c1R = c1R; v.c2R = c2R; v.lvl = e;
    if (!alive) v.on = false;
  }

  /** choir: detuned saws (as renderSV) -> two parallel formant band-passes ("ah": ~700 / 1150 Hz) + a little body, vibrato after the swell */
  renderChoir(v, n) {
    const L = this.busL[v.stem], R = this.busR[v.stem];
    const tmpL = this.svTmpL, tmpR = this.svTmpR;
    const nOsc = v.nOsc, ph = v.ph, inc = v.inc, gL = v.gL, gR = v.gR, baseInc = v.baseInc;
    const atkInc = v.atkInc, sus = v.sus, dMul = v.dMul, rMul = v.rMul, fs = v.fs;
    const fa1 = this.fmA1, fa2 = this.fmA2, fa3 = this.fmA3, fk = this.fmK, fw = this.fmW;
    const vibInc = v.vibInc * 16, vibDepth = v.vibDepth;
    let e = v.e, stage = v.stage, gate = v.gate, cc = v.cc, lfo = v.lfo, vib = v.vib;
    let alive = true, done = 0;
    while (done < n && alive) {
      if (cc === 0) {
        cc = 16;
        vib += vibInc; if (vib >= 1) vib -= 1;
        const vm = 1 + vibDepth * e * e * sinT(vib);
        for (let j = 0; j < nOsc; j++) {
          let q = lfo + j * 0.173; q -= Math.floor(q);
          inc[j] = baseInc[j] * vm * (1 + 0.0009 * sinT(q));
        }
        lfo += 0.0007; if (lfo >= 1) lfo -= 1;
      }
      const m = cc < n - done ? cc : n - done;
      for (let t = 0; t < m; t++) { tmpL[t] = 0; tmpR[t] = 0; }
      for (let j = 0; j < nOsc; j += 2) { // oscillators come in detuned pairs: two per pass halves the bus traffic
        let p = ph[j], q = ph[j + 1];
        const ip = inc[j], iq = inc[j + 1], gl = gL[j], gr = gR[j], hl = gL[j + 1], hr = gR[j + 1];
        for (let t = 0; t < m; t++) {
          p += ip; if (p >= 1) p -= 1;
          q += iq; if (q >= 1) q -= 1;
          const s = 2 * p - 1, u = 2 * q - 1;
          tmpL[t] += s * gl + u * hl; tmpR[t] += s * gr + u * hr;
        }
        ph[j] = p; ph[j + 1] = q;
      }
      for (let t = 0; t < m; t++) {
        let yl = 0, yr = 0;
        const xl = tmpL[t], xr = tmpR[t];
        for (let b = 0; b < 2; b++) {
          const o = b * 2;
          let c1 = fs[o], c2 = fs[o + 1];
          let v3 = xl - c2; const v1 = fa1[b] * c1 + fa2[b] * v3, v2 = c2 + fa2[b] * c1 + fa3[b] * v3;
          fs[o] = 2 * v1 - c1; fs[o + 1] = 2 * v2 - c2;
          yl += v1 * fk[b] * fw[b];
          c1 = fs[6 + o]; c2 = fs[7 + o];
          v3 = xr - c2; const w1 = fa1[b] * c1 + fa2[b] * v3, w2 = c2 + fa2[b] * c1 + fa3[b] * v3;
          fs[6 + o] = 2 * w1 - c1; fs[7 + o] = 2 * w2 - c2;
          yr += w1 * fk[b] * fw[b];
        }
        if (stage === 0) { e += atkInc; if (e >= 1) { e = 1; stage = 1; } }
        else if (stage === 1) e = sus + (e - sus) * dMul;
        else e *= rMul;
        if (stage < 2 && --gate <= 0) stage = 2;
        const i = done + t;
        L[i] += (yl + xl * 0.06) * e; R[i] += (yr + xr * 0.06) * e;
        if (e < 0.003 && stage !== 0) { alive = false; break; }
      }
      cc -= m; done += m;
    }
    v.e = e; v.stage = stage; v.gate = gate; v.cc = cc; v.lfo = lfo; v.vib = vib; v.lvl = e;
    if (!alive) v.on = false;
  }

  /** FM brass lead: two 1:1 FM pairs (slightly detuned), index follows the amplitude plus an onset "blat", delayed vibrato, legato glide */
  renderLead(v, n) {
    const L = this.busL[S_LEAD], R = this.busR[S_LEAD];
    const isr = this.isr, glide = this.ldGlide, atkK = this.ldAtkK, relMul = this.ldRelMul, vibInc = this.ldVibInc, vibK = this.ldVibK;
    const blatMul = this.ldBlatMul, lpK = this.ldLpK, bright = this.leadBright;
    let cA = v.cA, mA = v.mA, cB = v.cB, mB = v.mB, f = v.f, e = v.e, rel = v.rel, gate = v.gate, vib = v.vib, vibAmt = v.vibAmt, blat = v.blat, lp = v.lp;
    const ft = v.ft, vel = v.vel;
    for (let i = 0; i < n; i++) {
      f += (ft - f) * glide;
      vib += vibInc; if (vib >= 1) vib -= 1;
      vibAmt += (1 - vibAmt) * vibK;
      const fa = f * (1 + 0.0058 * vibAmt * sinT(vib)) * isr;
      const fb = fa * 1.0031;
      mA += fa; if (mA >= 1) mA -= 1;
      cA += fa; if (cA >= 1) cA -= 1;
      mB += fb; if (mB >= 1) mB -= 1;
      cB += fb; if (cB >= 1) cB -= 1;
      if (!rel) {
        e += (1 - e) * atkK;
        if (--gate <= 0) rel = true;
      } else e *= relMul;
      blat *= blatMul;
      const idx = (0.14 + 0.25 * e * e + 0.19 * blat) * bright;
      let pA = cA + idx * sinT(mA); if (pA < 0) pA += 1; else if (pA >= 1) pA -= 1;
      let pB = cB + idx * sinT(mB); if (pB < 0) pB += 1; else if (pB >= 1) pB -= 1;
      const y = (sinT(pA) + sinT(pB)) * 0.5;
      lp += lpK * (y - lp);
      const o = sc(lp * 1.7) * 0.66 * e * vel;
      L[i] += o; R[i] += o;
    }
    v.cA = cA; v.mA = mA; v.cB = cB; v.mB = mB; v.f = f; v.e = e; v.rel = rel; v.gate = gate; v.vib = vib; v.vibAmt = vibAmt; v.blat = blat; v.lp = lp; v.lvl = e;
    if (rel && e < 0.0005) v.on = false;
  }

  /** counter-melody: 3 band-limited saws (stereo ensemble) through a swelling low-pass */
  renderCounter(v, n) {
    const L = this.busL[S_COUNTER], R = this.busR[S_COUNTER];
    const isr = this.isr, glide = this.ctGlide, atkInc = this.ctAtkInc, relMul = this.ctRelMul, vibInc = this.ctVibInc, vibK = this.ctVibK, feK = this.ctFeK;
    let p1 = v.p1, p2 = v.p2, p3 = v.p3, f = v.f, e = v.e, rel = v.rel, gate = v.gate, vib = v.vib, vibAmt = v.vibAmt, fe = v.fe;
    let c1L = v.c1L, c2L = v.c2L, c1R = v.c1R, c2R = v.c2R, cc = v.cc, a1 = v.a1, a2 = v.a2, a3 = v.a3;
    const ft = v.ft, vel = v.vel;
    for (let i = 0; i < n; i++) {
      if (cc === 0) {
        cc = 16;
        this.setCoef(1000 + 2300 * fe * e, 0.85); a1 = this.coefA1; a2 = this.coefA2; a3 = this.coefA3;
      }
      cc--;
      f += (ft - f) * glide;
      vib += vibInc; if (vib >= 1) vib -= 1;
      vibAmt += (1 - vibAmt) * vibK;
      const fm = f * (1 + 0.0042 * vibAmt * sinT(vib)) * isr;
      const f1 = fm * 0.9962, f2 = fm, f3 = fm * 1.0041;
      p1 += f1; if (p1 >= 1) p1 -= 1;
      p2 += f2; if (p2 >= 1) p2 -= 1;
      p3 += f3; if (p3 >= 1) p3 -= 1;
      let s1 = 2 * p1 - 1;
      if (p1 < f1) { const t = p1 / f1; s1 -= t + t - t * t - 1; } else if (p1 > 1 - f1) { const t = (p1 - 1) / f1; s1 -= t * t + t + t + 1; }
      let s2 = 2 * p2 - 1;
      if (p2 < f2) { const t = p2 / f2; s2 -= t + t - t * t - 1; } else if (p2 > 1 - f2) { const t = (p2 - 1) / f2; s2 -= t * t + t + t + 1; }
      let s3 = 2 * p3 - 1;
      if (p3 < f3) { const t = p3 / f3; s3 -= t + t - t * t - 1; } else if (p3 > 1 - f3) { const t = (p3 - 1) / f3; s3 -= t * t + t + t + 1; }
      const xl = s1 * 0.6 + s2 * 0.4 + s3 * 0.15, xr = s3 * 0.6 + s2 * 0.4 + s1 * 0.15;
      let v3 = xl - c2L; const v1 = a1 * c1L + a2 * v3, v2 = c2L + a2 * c1L + a3 * v3;
      c1L = 2 * v1 - c1L; c2L = 2 * v2 - c2L;
      v3 = xr - c2R; const w1 = a1 * c1R + a2 * v3, w2 = c2R + a2 * c1R + a3 * v3;
      c1R = 2 * w1 - c1R; c2R = 2 * w2 - c2R;
      if (!rel) {
        e += atkInc; if (e > 1) e = 1;
        if (--gate <= 0) rel = true;
      } else e *= relMul;
      fe += (1 - fe) * feK;
      const g = e * vel;
      L[i] += v2 * g; R[i] += w2 * g;
    }
    v.p1 = p1; v.p2 = p2; v.p3 = p3; v.f = f; v.e = e; v.rel = rel; v.gate = gate; v.vib = vib; v.vibAmt = vibAmt; v.fe = fe;
    v.c1L = c1L; v.c2L = c2L; v.c1R = c1R; v.c2R = c2R; v.cc = cc; v.a1 = a1; v.a2 = a2; v.a3 = a3; v.lvl = e;
    if (rel && e < 0.0005) v.on = false;
  }

  /** siren brass: saw + square pair, pitch swept by a raised-cosine LFO over `depth` semitones, cutoff follows the sweep */
  renderSiren(v, n) {
    const L = this.busL[S_SIREN], R = this.busR[S_SIREN];
    const isr = this.isr, tab = this.sirenTab, lfoInc = v.lfoInc, f0 = v.f0, depth = v.depth, atkK = this.srAtkK, relMul = this.srRelMul, vel = v.vel;
    let p1 = v.p1, p2 = v.p2, lfo = v.lfo, e = v.e, rel = v.rel, gate = v.gate, c1 = v.c1, c2 = v.c2, cc = v.cc, a1 = v.a1, a2 = v.a2, a3 = v.a3;
    for (let i = 0; i < n; i++) {
      lfo += lfoInc; if (lfo >= 1) lfo -= 1;
      let q = lfo + 0.75; if (q >= 1) q -= 1;
      const sw = 0.5 + 0.5 * sinT(q);
      if (cc === 0) {
        cc = 16;
        this.setCoef(1700 + 2900 * sw, 0.8); a1 = this.coefA1; a2 = this.coefA2; a3 = this.coefA3;
      }
      cc--;
      const x = sw * depth * 42.6666667; // 256 table steps per 6 semitones
      const xi = x | 0;
      const ratio = tab[xi] + (tab[xi + 1] - tab[xi]) * (x - xi);
      const inc = f0 * ratio * isr;
      p1 += inc; if (p1 >= 1) p1 -= 1;
      p2 += inc * 1.006; if (p2 >= 1) p2 -= 1;
      const x0 = (2 * p1 - 1) * 0.5 + (2 * p2 - 1) * 0.35 + (p1 < 0.5 ? 0.14 : -0.14);
      const v3 = x0 - c2, v1 = a1 * c1 + a2 * v3, v2 = c2 + a2 * c1 + a3 * v3;
      c1 = 2 * v1 - c1; c2 = 2 * v2 - c2;
      if (!rel) {
        e += (1 - e) * atkK;
        if (--gate <= 0) rel = true;
      } else e *= relMul;
      const o = sc(v2 * 2.1) * 0.62 * e * vel;
      L[i] += o; R[i] += o;
    }
    v.p1 = p1; v.p2 = p2; v.lfo = lfo; v.e = e; v.rel = rel; v.gate = gate; v.c1 = c1; v.c2 = c2; v.cc = cc; v.a1 = a1; v.a2 = a2; v.a3 = a3; v.lvl = e;
    if (rel && e < 0.0005) v.on = false;
  }

  renderFM(v, n) {
    const L = this.busL[v.stem], R = this.busR[v.stem];
    const cInc = v.cInc, mInc = v.mInc, idxEnd = v.idxEnd, idxMul = v.idxMul, aMul = v.aMul, atkInc = this.kFmAtk, gl = v.gl * v.vel, gr = v.gr * v.vel;
    let cph = v.cph, mph = v.mph, idx = v.idx, a = v.a, atk = v.atk;
    for (let i = 0; i < n; i++) {
      mph += mInc; if (mph >= 1) mph -= 1;
      let p = cph + idx * sinT(mph); // |idx| < 0.6 cycles, so one conditional wrap is enough
      if (p < 0) p += 1; else if (p >= 1) p -= 1;
      cph += cInc; if (cph >= 1) cph -= 1;
      atk += atkInc; if (atk > 1) atk = 1;
      const y = sinT(p) * a * atk;
      L[i] += y * gl; R[i] += y * gr;
      idx = idxEnd + (idx - idxEnd) * idxMul;
      a *= aMul;
    }
    v.cph = cph; v.mph = mph; v.idx = idx; v.a = a; v.atk = atk; v.lvl = a;
    if (a < v.kill) v.on = false;
  }

  renderVoices(n) {
    const used = this.busUsed;
    let nv = 0;
    for (let i = 3; i < 5; i++) { const k = this.taikos[i]; if (k.on) { this.renderKick(k, n); used[k.stem] = 1; nv++; } }
    for (let i = 0; i < 3; i++) {
      const k = this.taikos[i]; if (k.on) { this.renderKick(k, n); used[k.stem] = 1; nv++; }
      const p = this.pads[i]; if (p.on) { this.renderSV(p, n); used[p.stem] = 1; nv++; }
      const h = this.hats[i]; if (h.on) { this.renderHat(h, n); used[h.stem] = 1; nv++; }
      const s = this.snares[i]; if (s.on) { this.renderSnare(s, n); used[s.stem] = 1; nv++; }
      const c = this.choirs[i]; if (c.on) { this.renderChoir(c, n); used[c.stem] = 1; nv++; }
    }
    for (let i = 0; i < 2; i++) {
      const k = this.kicks[i]; if (k.on) { this.renderKick(k, n); used[k.stem] = 1; nv++; }
      const a = this.strings[i]; if (a.on) { this.renderSV(a, n); used[a.stem] = 1; nv++; }
      const b = this.brass[i]; if (b.on) { this.renderSV(b, n); used[b.stem] = 1; nv++; }
    }
    for (let i = 0; i < 10; i++) { const f = this.fms[i]; if (f.on) { this.renderFM(f, n); used[f.stem] = 1; nv++; } }
    if (this.drone.on) { this.renderBass(this.drone, n); used[S_DRONE] = 1; nv++; }
    if (this.bass.on) { this.renderBass(this.bass, n); used[S_BASS] = 1; nv++; }
    if (this.lead.on) { this.renderLead(this.lead, n); used[S_LEAD] = 1; nv++; }
    if (this.counter.on) { this.renderCounter(this.counter, n); used[S_COUNTER] = 1; nv++; }
    if (this.siren.on) { this.renderSiren(this.siren, n); used[S_SIREN] = 1; nv++; }
    if (this.crash.on) { this.renderCrash(this.crash, n); used[S_FX] = 1; nv++; }
    if (this.sweep.on) { this.renderSweep(this.sweep, n); used[S_FX] = 1; nv++; }
    this.voicesActive = nv;
    if (nv > this.voicesMax) this.voicesMax = nv;
  }

  // ===============================================================================================
  // effects
  // ===============================================================================================
  fxDelay(n) {
    const bl = this.dlBufL, br = this.dlBufR, mask = this.dlMask, size = this.dlSize;
    const inL = this.dlL, inR = this.dlR, oL = this.mixL, oR = this.mixR;
    let w = this.dlW, cur = this.dlCur, fbL = this.dlFbL, fbR = this.dlFbR;
    const tgt = this.dlTgt, slew = this.dlSlew, fb = 0.4, wet = 0.62, lpk = this.dlLpK;
    for (let i = 0; i < n; i++) {
      cur += (tgt - cur) * slew;
      let rp = w - cur; if (rp < 0) rp += size;
      const ip = rp | 0, fr = rp - ip;
      const i0 = ip & mask, i1 = (ip + 1) & mask;
      const wl = bl[i0] + (bl[i1] - bl[i0]) * fr;
      const wr = br[i0] + (br[i1] - br[i0]) * fr;
      fbL += lpk * (wl - fbL); fbR += lpk * (wr - fbR);
      bl[w] = inL[i] + fbR * fb;
      br[w] = inR[i] + fbL * fb;
      w = (w + 1) & mask;
      oL[i] += wl * wet; oR[i] += wr * wet;
    }
    this.dlW = w; this.dlCur = cur; this.dlFbL = fbL; this.dlFbR = fbR;
  }

  /** writes (not adds) the wet signal into rvL / rvR */
  fxReverb(n) {
    const buf = this.rvBuf, inp = this.rvIn, oL = this.rvL, oR = this.rvR;
    const len = this.rvLen, off = this.rvOff, idx = this.rvIdx, g = this.rvG, lp = this.rvLp, kd = this.rvDamp;
    const apLen = this.apLen, apOff = this.apOff, apIdx = this.apIdx;
    const o0 = off[0], o1 = off[1], o2 = off[2], o3 = off[3], l0 = len[0], l1 = len[1], l2 = len[2], l3 = len[3];
    const g0 = g[0], g1 = g[1], g2 = g[2], g3 = g[3];
    let i0 = idx[0], i1 = idx[1], i2 = idx[2], i3 = idx[3], p0 = lp[0], p1 = lp[1], p2 = lp[2], p3 = lp[3];
    let ia = apIdx[0], ib = apIdx[1];
    const aOff = apOff[0], bOff = apOff[1], aLen = apLen[0], bLen = apLen[1];
    for (let i = 0; i < n; i++) {
      // diffusion
      let x = inp[i];
      let bv = buf[aOff + ia]; let y = bv - 0.6 * x; buf[aOff + ia] = x + 0.6 * bv; x = y;
      if (++ia >= aLen) ia = 0;
      bv = buf[bOff + ib]; y = bv - 0.6 * x; buf[bOff + ib] = x + 0.6 * bv; x = y;
      if (++ib >= bLen) ib = 0;
      const r0 = buf[o0 + i0], r1 = buf[o1 + i1], r2 = buf[o2 + i2], r3 = buf[o3 + i3];
      const sum = (r0 + r1 + r2 + r3) * 0.5;
      p0 += kd * (g0 * (r0 - sum) - p0);
      p1 += kd * (g1 * (r1 - sum) - p1);
      p2 += kd * (g2 * (r2 - sum) - p2);
      p3 += kd * (g3 * (r3 - sum) - p3);
      // the input enters ONE line (x2 keeps the power of feeding all four): the L (+ - + -) and R (+ + - -) read-outs then both see it with the same sign
      // and weight, so a centred source gives a balanced wet signal (STORMWAKE fed all four with + - + -, which is exactly the L pattern: L was 2-3 dB louder)
      buf[o0 + i0] = p0 + 2 * x; buf[o1 + i1] = p1; buf[o2 + i2] = p2; buf[o3 + i3] = p3;
      if (++i0 >= l0) i0 = 0; if (++i1 >= l1) i1 = 0; if (++i2 >= l2) i2 = 0; if (++i3 >= l3) i3 = 0;
      oL[i] = (r0 - r1 + r2 - r3) * 0.5; oR[i] = (r0 + r1 - r2 - r3) * 0.5;
    }
    idx[0] = i0; idx[1] = i1; idx[2] = i2; idx[3] = i3; lp[0] = p0; lp[1] = p1; lp[2] = p2; lp[3] = p3;
    apIdx[0] = ia; apIdx[1] = ib;
  }

  // ===============================================================================================
  // block render: voices -> stems -> fx -> master
  // ===============================================================================================
  renderBlock(oL, oR, off, n) {
    const mono = oL === oR; // a 1-channel output gets the stereo sum
    const mixL = this.mixL, mixR = this.mixR;
    mixL.fill(0, 0, n); mixR.fill(0, 0, n); this.rvIn.fill(0, 0, n); this.dlL.fill(0, 0, n); this.dlR.fill(0, 0, n);
    this.busUsed.fill(0);
    this.renderVoices(n);

    // sidechain duck envelope (kick triggers land on block starts)
    const duck = this.duckBuf;
    let de = this.duckE, up = this.duckUp;
    const dTgt = this.duckTgt, dInc = this.duckAtkInc, dRel = this.duckRel;
    for (let i = 0; i < n; i++) {
      if (up) { de += dInc; if (de >= dTgt) { de = dTgt; up = false; } } else de *= dRel;
      duck[i] = de;
    }
    this.duckE = de; this.duckUp = up;

    // ramp curves (equal power) for this block
    const ramping = this.rampActive;
    if (ramping) {
      const rc = this.rampC, rsn = this.rampS, len = this.rampLen, pos = this.rampPos;
      for (let i = 0; i < n; i++) {
        const t = (pos + i) / len;
        if (t >= 1) { rc[i] = 0; rsn[i] = 1; } else { const a = t * HALF_PI; rc[i] = Math.cos(a); rsn[i] = Math.sin(a); }
      }
    }

    const dlOn = this.dlL, dlOnR = this.dlR, rv = this.rvIn;
    for (let s = 0; s < N_STEMS; s++) {
      const tgt = this.gTgt[s], from = this.gFrom[s];
      if (!this.busUsed[s]) continue;
      const bl = this.busL[s], br = this.busR[s];
      if (!((this.stemMask >> s) & 1)) { bl.fill(0, 0, n); br.fill(0, 0, n); continue; }
      const mg = MIXG[s], duckAmt = DUCK_AMT[s], rev = REV_SEND[s], dly = DLY_SEND[s];
      const stemRamp = ramping && from !== tgt;
      const f2 = from * from, t2 = tgt * tgt;
      let lg = this.lastG[s], mgs = this.maxGainStep;
      for (let i = 0; i < n; i++) {
        let g;
        if (stemRamp) {
          const c = this.rampC[i], sn = this.rampS[i];
          g = Math.sqrt(f2 * c * c + t2 * sn * sn);
          const dg = g - lg; if (dg > mgs) mgs = dg; else if (-dg > mgs) mgs = -dg;
          lg = g;
        } else g = tgt;
        g *= mg;
        if (duckAmt > 0) g *= 1 - duckAmt * duck[i];
        const l = bl[i] * g, r = br[i] * g;
        mixL[i] += l; mixR[i] += r;
        if (rev > 0) rv[i] += (l + r) * rev;
        if (dly > 0) { dlOn[i] += l * dly; dlOnR[i] += r * dly; }
        bl[i] = 0; br[i] = 0;
      }
      this.lastG[s] = stemRamp ? lg : tgt; this.maxGainStep = mgs;
    }

    if (ramping) { // publish the current (mid-ramp) gains
      const c = this.rampC[n - 1], sn = this.rampS[n - 1];
      for (let s = 0; s < N_STEMS; s++) {
        const f = this.gFrom[s], t = this.gTgt[s];
        if (f !== t) { this.gCur[s] = Math.sqrt(f * f * c * c + t * t * sn * sn); this.lastG[s] = this.gCur[s]; }
      }
    }

    this.fxDelay(n);
    // reverb: skipped (and its tail cleared once) while `space` is 0
    const spT = this.spaceT;
    let sp = this.space;
    if (spT <= 0 && sp < 1e-4) {
      if (this.rvActive) { this.rvActive = false; this.rvBuf.fill(0); this.rvLp.fill(0); this.rvIdx.fill(0); this.apIdx.fill(0); }
    } else {
      this.rvActive = true;
      this.fxReverb(n);
    }
    const rvActive = this.rvActive, rvL = this.rvL, rvR = this.rvR, spK = this.spK;

    // master
    const trimK = this.trimK, lvK = this.lvK, lvT = this.levelTarget;
    let trim = this.trim, lv = this.lv, fg = this.fadeGain;
    const trimT = this.trimT, dcR = this.dcR;
    let dxL = this.dcXL, dyL = this.dcYL, dxR = this.dcXR, dyR = this.dcYR;
    let bad = false, pk = this.peakMix;
    const stopping = this.stopping;
    let fadePos = this.fadePos;
    const fadeLen = this.fadeLen;
    for (let i = 0; i < n; i++) {
      trim += (trimT - trim) * trimK;
      lv += (lvT - lv) * lvK;
      sp += (spT - sp) * spK;
      if (stopping) { fg = Math.cos((Math.min(1, fadePos / fadeLen)) * HALF_PI); fadePos++; }
      const m = trim * lv;
      let sl = mixL[i], sr2 = mixR[i];
      if (rvActive) { sl += rvL[i] * sp; sr2 += rvR[i] * sp; }
      const xl = sl * m, xr = sr2 * m;
      const yl0 = xl - dxL + dcR * dyL; dxL = xl; dyL = yl0;
      const yr0 = xr - dxR + dcR * dyR; dxR = xr; dyR = yr0;
      // glue saturator: linear below 0.5, asymptote 0.8
      let al = yl0 < 0 ? -yl0 : yl0, ar = yr0 < 0 ? -yr0 : yr0;
      let yl = yl0, yr = yr0;
      if (al > 0.5) { const t = (al - 0.5) * (1 / 0.3); const o = 0.5 + 0.3 * (t / (1 + t)); yl = yl0 < 0 ? -o : o; }
      if (ar > 0.5) { const t = (ar - 0.5) * (1 / 0.3); const o = 0.5 + 0.3 * (t / (1 + t)); yr = yr0 < 0 ? -o : o; }
      // safety limiter: linear below 0.8, asymptote 0.949
      al = yl < 0 ? -yl : yl; ar = yr < 0 ? -yr : yr;
      if (al > 0.8) { const t = (al - 0.8) * (1 / 0.149); const o = 0.8 + 0.149 * (t / (1 + t)); yl = yl < 0 ? -o : o; }
      if (ar > 0.8) { const t = (ar - 0.8) * (1 / 0.149); const o = 0.8 + 0.149 * (t / (1 + t)); yr = yr < 0 ? -o : o; }
      yl *= fg; yr *= fg;
      if (yl - yl !== 0 || yr - yr !== 0) { bad = true; yl = 0; yr = 0; }
      if (al > pk && al < 1e9) pk = al;
      if (ar > pk && ar < 1e9) pk = ar;
      if (mono) oL[off + i] = 0.5 * (yl + yr); else { oL[off + i] = yl; oR[off + i] = yr; }
    }
    this.trim = trim; this.lv = lv; this.space = sp; this.fadeGain = fg; this.fadePos = fadePos;
    this.dcXL = dxL; this.dcYL = dyL; this.dcXR = dxR; this.dcYR = dyR;
    if (pk > this.peakMix) this.peakMix = pk;

    // finish the ramp
    if (ramping) {
      this.rampPos += n;
      if (this.rampPos >= this.rampLen) this.finishRamp();
    }
    if (bad) { this.nanResets++; this.resetDsp(); }
  }

  // ===============================================================================================
  /** one k-rate param, sanitised: NaN -> `def`, clamped to [lo, hi] */
  static readParam(parameters, name, def, lo, hi) {
    const a = parameters[name];
    if (a === undefined || a === null || a.length === 0) return def;
    const v = a[0];
    return v !== v ? def : v < lo ? lo : v > hi ? hi : v;
  }

  process(inputs, outputs, parameters) {
    if (this.disposed) return false;
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const oL = out[0], oR = out.length > 1 ? out[1] : out[0];
    const N = oL.length;
    // params
    const R = TrMusic.readParam;
    let req = R(parameters, 'state', this.requested, 0, 5);
    req = Math.round(req);
    const urg = R(parameters, 'urgent', 0, 0, 1) >= 0.5;
    this.requested = req;
    const lvl = R(parameters, 'level', 1, 0, 1);
    this.levelTarget = lvl;
    this.spaceT = R(parameters, 'space', 1, 0, 1);
    const pSeq = Math.round(R(parameters, 'pulseSeq', 0, 0, 1000000));
    if (!this.paramsInit) {
      this.paramsInit = true; this.lv = lvl; this.lvInit = true; this.lastPulseSeq = pSeq; this.prevReq = req; this.prevUrg = urg; this.space = this.spaceT;
      this.urgentPending = urg && req !== 0;
    } else {
      if (pSeq !== this.lastPulseSeq) {
        this.lastPulseSeq = pSeq;
        const sec = R(parameters, 'pulseSec', 0, 0, 30);
        if (sec > 0) {
          const until = this.frame + sec * this.sr;
          if (until > this.pulseUntil) this.pulseUntil = until;
        }
      }
      if (req !== this.prevReq) this.urgentPending = urg;
      else if (urg && !this.prevUrg) this.urgentPending = true;
      else if (!urg && this.prevUrg) this.urgentPending = false;
      this.prevReq = req; this.prevUrg = urg;
    }
    if (!this.running && this.effState() !== 0) this.startSequencer();

    let i = 0;
    while (i < N) {
      while (this.running && this.nextTickFrame <= this.frame) this.onTick();
      if (!this.running) {
        for (let j = i; j < N; j++) { oL[j] = 0; if (oR !== oL) oR[j] = 0; }
        this.frame += N - i;
        break;
      }
      let n = N - i;
      const toTick = this.nextTickFrame - this.frame;
      if (toTick < n) n = toTick;
      if (n > 128) n = 128;
      this.renderBlock(oL, oR, i, n);
      i += n; this.frame += n;
    }
    for (let c = 2; c < out.length; c++) out[c].fill(0);
    return true;
  }
}

/** sample-rate dependent coefficients (called from the constructor; `sampleRate` is read per instance, never at module scope) */
function initDerived(self) {
  const sr = self.sr;
  const tc = (tau) => Math.exp(-1 / (tau * sr));
  const lpk = (f) => 1 - Math.exp((-TWO_PI * f) / sr);
  self.kHat1 = lpk(6800); self.kHat2 = lpk(4200); self.kHatAtk = 1 / (0.0003 * sr);
  self.kSnHp = lpk(1100); self.kSnLp = lpk(8500); self.snPeMul = tc(0.012);
  self.kFMul = tc(0.022); self.kAMul = tc(0.085); self.kClMul = tc(0.0012);
  self.tkFMul = tc(0.05); self.tkAMul0 = tc(0.32); self.tkAMul1 = tc(0.22); self.tkAMul2 = tc(0.14); self.tkClMul = tc(0.006);
  self.kCrash1 = lpk(3000); self.kCrash2 = lpk(7500); self.crAMul = tc(0.62); self.kCrAtk = 1 / (0.002 * sr);
  self.swAMul = tc(0.42); self.kSwAtk = 1 / (0.015 * sr);
  self.bsAtkInc = 1 - tc(0.0011); self.bsRelMul = tc(0.012); self.bsGlide = 1 - tc(0.006);
  // FM brass lead
  self.ldGlide = 1 - tc(0.03); self.ldAtkK = 1 - tc(0.014); self.ldRelMul = tc(0.07); self.ldVibInc = 5.4 / sr; self.ldVibK = 1 - tc(0.32);
  self.ldBlatMul = tc(0.085); self.ldLpK = lpk(6200);
  // counter-melody strings
  self.ctGlide = 1 - tc(0.04); self.ctAtkInc = 1 / (0.05 * sr); self.ctRelMul = tc(0.16); self.ctVibInc = 5.0 / sr; self.ctVibK = 1 - tc(0.5); self.ctFeK = 1 - tc(0.2);
  // siren
  self.srAtkK = 1 - tc(0.03); self.srRelMul = tc(0.08);
  self.sirenTab = new Float32Array(258);
  for (let i = 0; i < 258; i++) self.sirenTab[i] = Math.pow(2, (i * 6) / 256 / 12);
  // choir formant bank ("ah"): centre frequencies, Q and weights
  const ff = [700, 1150, 2600], fq = [5.5, 7, 9]; // only the first two bands are rendered (CPU); the third is kept for tuning
  self.fmA1 = new Float64Array(3); self.fmA2 = new Float64Array(3); self.fmA3 = new Float64Array(3); self.fmK = new Float64Array(3);
  self.fmW = new Float64Array([1.0, 0.8, 0.35]);
  for (let b = 0; b < 3; b++) {
    const g = Math.tan(Math.PI * Math.min(ff[b], sr * 0.45) / sr), k = 1 / fq[b];
    const a1 = 1 / (1 + g * (g + k));
    self.fmA1[b] = a1; self.fmA2[b] = g * a1; self.fmA3[b] = g * g * a1; self.fmK[b] = k;
  }
  self.kFmAtk = 1 / (0.0006 * sr);
  self.dlSlew = 1 - tc(0.12); self.dlLpK = lpk(3600);
  self.tmpNotes = new Int16Array(4);
  self.svTmpL = new Float64Array(16); self.svTmpR = new Float64Array(16);
  self.levelTarget = 1;
}

try { registerProcessor('tr-music', TrMusic); } catch (e) { /* already registered by an earlier addModule of this file: harmless */ }
