// Rapid's sound effects: a verdict stamp landing, the bar swinging, a named
// moment on the result. Synthesised with Web Audio — no files to load, nothing
// to license — and short: each is under half a second.
//
// Off when the player has muted them (remembered per browser) or prefers
// reduced motion. Browsers only let audio start after the page has had a
// click or key press; until then these quietly do nothing.

const KEY = "rapid-sfx";
let ctx: AudioContext | null = null;

export function sfxMuted(): boolean {
  try { return localStorage.getItem(KEY) === "off"; } catch { return false; }
}
export function setSfxMuted(muted: boolean): void {
  try { localStorage.setItem(KEY, muted ? "off" : "on"); } catch { /* private mode */ }
}

function audio(): AudioContext | null {
  if (typeof window === "undefined" || sfxMuted()) return null;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return null;
  try {
    ctx ??= new (window.AudioContext ?? (window as any).webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return ctx.state === "running" ? ctx : null;
  } catch { return null; }
}

// One shaped tone.
function tone(ac: AudioContext, { freq, to, start = 0, dur, type = "sine", gain = 0.18 }: {
  freq: number; to?: number; start?: number; dur: number; type?: OscillatorType; gain?: number;
}) {
  const t0 = ac.currentTime + start;
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(ac.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

// A burst of filtered noise — the "thump" of a stamp hitting paper.
function thump(ac: AudioContext, { start = 0, dur = 0.12, gain = 0.25, cutoff = 900 } = {}) {
  const t0 = ac.currentTime + start;
  const len = Math.floor(ac.sampleRate * dur);
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
  const src = ac.createBufferSource();
  src.buffer = buf;
  const f = ac.createBiquadFilter();
  f.type = "lowpass";
  f.frequency.value = cutoff;
  const g = ac.createGain();
  g.gain.value = gain;
  src.connect(f).connect(g).connect(ac.destination);
  src.start(t0);
}

export function playStamp(status: string): void {
  const ac = audio();
  if (!ac) return;
  thump(ac);
  if (status === "SUPPORTED") {
    tone(ac, { freq: 880, start: 0.05, dur: 0.18, type: "triangle", gain: 0.12 });
    tone(ac, { freq: 1320, start: 0.11, dur: 0.22, type: "triangle", gain: 0.1 });
  } else if (status === "REFUTED") {
    thump(ac, { start: 0.04, dur: 0.18, gain: 0.3, cutoff: 400 });
    tone(ac, { freq: 220, to: 110, start: 0.03, dur: 0.3, type: "sawtooth", gain: 0.08 });
  } else {
    tone(ac, { freq: 440, start: 0.05, dur: 0.16, type: "square", gain: 0.05 });
  }
}

export function playSwing(big: boolean): void {
  const ac = audio();
  if (!ac) return;
  tone(ac, { freq: big ? 180 : 260, to: big ? 900 : 700, dur: big ? 0.38 : 0.26, type: "sawtooth", gain: 0.06 });
  if (big) tone(ac, { freq: 1200, start: 0.3, dur: 0.18, type: "triangle", gain: 0.09 });
}

export function playMoment(): void {
  const ac = audio();
  if (!ac) return;
  [523, 659, 784, 1047].forEach((f, i) => tone(ac, { freq: f, start: i * 0.08, dur: 0.22, type: "triangle", gain: 0.1 }));
}
