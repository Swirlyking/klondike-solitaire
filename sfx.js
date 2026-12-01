// Sound effects - four card sounds (stock draw, card placed, stack moved,
// tableau card flipped face-up), on by default, with an On/Off row in
// Settings (see 'soundEffects' in script.js's PREFERENCE_SECTIONS).
//
// Gameplay never depends on audio. Every export here is fire-and-forget:
// nothing throws, nothing returns a promise the caller waits on, and a
// sound that isn't ready yet (context still locked, sample still
// decoding, fetch failed) is simply skipped rather than queued.
//
// Hard-won iOS notes - these are why this module sat dormant from August
// to December 2026, and the unlock below is built directly on them:
// - iOS Safari's AudioContext.resume() can hang forever (never resolves,
//   never rejects) when triggered from pointerdown/touchstart, even though
//   the event reports isTrusted: true - it needs to be triggered from
//   pointerup/touchend/click (gesture *completion*, not gesture *start*)
//   to reliably work. Desktop Safari (mouse pointerdown) never had this
//   problem; only real iOS devices (confirmed on both iPad and iPhone) did.
//   NOTE: Mike's Mahjong kicks resume() off on pointerdown and is reported
//   to work - see mike-games-system SYSTEM.md §08. The two findings
//   conflict; this module deliberately follows Solitaire's own on-device
//   finding until one of them is re-tested side by side.
// - resume() alone was still not reliable even on pointerup - synchronously
//   creating and starting an actual AudioBufferSourceNode in the same
//   gesture was the extra step that made it stick. A truly silent
//   (zero-amplitude) buffer for that unlock source was NOT reliable either;
//   a tiny, smoothly-shaped, very-low-amplitude sine arch (non-zero real
//   sample data, shaped to start/end at zero so there's no click) worked.
// - Confirmed NOT the cause, if this regresses again: insecure origin/HTTP
//   vs HTTPS (tested both, identical failure), the debugger being attached,
//   Lockdown Mode, and device-wide audio being broken (other Safari media
//   played fine throughout).
// - Safari also has a non-standard 'interrupted' state (phone call, Siri,
//   another app taking the audio session) alongside 'suspended' - both are
//   treated as "locked, try again on the next gesture" (borrowed from
//   Mahjong). The gesture listeners stay installed for the whole session
//   for exactly this reason: an interruption can re-lock the context at
//   any time, and the very next tap quietly unlocks it again.
// - navigator.audioSession.type = 'ambient' (Safari 16.4+) makes these
//   sounds obey the ring/silent switch and mix with the player's own music
//   or podcast instead of pausing it - the right behavior for small UI
//   sounds. Browsers without navigator.audioSession just skip it.

import { getPreference, setPreference } from './preferences.js';

export const ENABLED_KEY = 'soundEffects';
export const DEFAULT_ENABLED = 'on';

// One or more samples per category - playSound picks one at random each
// time, so a category with two doesn't repeat identically. cardFlip and
// cardPlace use only their "2" sample (Mike's pick by ear, 2026-12-01);
// the rate/gain jitter below still keeps repeats from sounding mechanical.
// card-flip.wav, card-place.wav and card-slide.wav are unused.
export const SOUND_FILES = {
  cardFlip: ['assets/sfx/card-flip2.wav'],
  cardPlace: ['assets/sfx/card-place2.wav'],
  stackMove: ['assets/sfx/stack-move.wav', 'assets/sfx/stack-move2.wav'],
  stockDraw: ['assets/sfx/stock-draw.wav', 'assets/sfx/stock-draw2.wav'],
};
const ALL_URLS = Object.values(SOUND_FILES).flat();

// Deliberately subtle - enough that repetition doesn't read as mechanical,
// never enough to notice as the sound actually pitch-shifting or changing
// volume.
const RATE_JITTER = 0.025; // playback rate: ±2.5%
const GAIN_JITTER = 0.045; // volume: ±4.5%

// Overall level, so the samples sit underneath the game rather than on top
// of it. The single knob to turn if they feel too loud/quiet on-device.
export const MASTER_GAIN = 0.7;

// Two plays of the same category closer together than this collapse into
// one. Normal play never gets near it (Auto Finish's fastest interval is
// 115ms); it only catches genuinely simultaneous triggers - a King cascade
// step landing on top of the previous one, a double-fired handler - which
// would otherwise stack into a single, louder, phasey hit.
export const MIN_REPEAT_GAP_MS = 45;

// ---------- pure helpers (unit-tested in sfx.test.js) ----------

export function isEnabledValue(stored) {
  return stored !== 'off'; // anything but an explicit 'off' (incl. never set) means on
}

export function pickSample(urls, random = Math.random) {
  if (!urls || !urls.length) return null;
  return urls[Math.min(urls.length - 1, Math.floor(random() * urls.length))];
}

export function jitter(amount, random = Math.random) {
  return 1 + (random() * 2 - 1) * amount;
}

// lastPlayed: category -> timestamp (ms). Returns true (and records `now`)
// if this play should go ahead; false if it's within MIN_REPEAT_GAP_MS of
// the previous play of the same category.
export function claimPlaySlot(lastPlayed, category, now, minGap = MIN_REPEAT_GAP_MS) {
  const last = lastPlayed.get(category);
  if (last !== undefined && now - last < minGap) return false;
  lastPlayed.set(category, now);
  return true;
}

// The unlock "blip" - a ~20ms sine arch at very low amplitude: non-zero
// real sample data (a zero buffer did NOT reliably unlock iOS - see notes
// above), shaped by a half-sine envelope so it starts and ends at exactly
// zero and can't click.
export function unlockBlipSamples(sampleRate, durationS = 0.02, freq = 440, amplitude = 0.001) {
  const n = Math.max(2, Math.round(sampleRate * durationS));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const envelope = Math.sin(Math.PI * i / (n - 1));
    out[i] = amplitude * envelope * Math.sin(2 * Math.PI * freq * i / sampleRate);
  }
  return out;
}

// ---------- preference ----------

export function isSoundEffectsEnabled() {
  return isEnabledValue(getPreference(ENABLED_KEY, DEFAULT_ENABLED));
}

export function setSoundEffectsEnabled(enabled) {
  setPreference(ENABLED_KEY, enabled ? 'on' : 'off');
}

// ---------- audio plumbing ----------

let audioCtx = null;
let initialized = false;
const rawData = new Map(); // url -> Promise<ArrayBuffer|null>, fetched before any context exists
const buffers = new Map(); // url -> decoded AudioBuffer
const decoding = new Set(); // urls with a decode in flight, so one is never started twice
const lastPlayed = new Map();
let lastUnlockAttemptAt = -Infinity;

// resume() is async, so the very action that unlocks the context (the
// session's first stock tap, say) asks to play while the state still reads
// 'suspended'. A source started in that state is held and plays the moment
// the resume lands (Mahjong relies on the same behavior), so it's allowed -
// but only right after a real unlock attempt. If iOS's resume() hangs
// instead, nothing is left queued to burst out all at once later.
export const UNLOCK_GRACE_MS = 400;

function isLocked(ctx) {
  return ctx.state === 'suspended' || ctx.state === 'interrupted';
}

function getContext() {
  if (audioCtx) return audioCtx;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor();
  } catch {
    audioCtx = null;
  }
  return audioCtx;
}

function fetchAll() {
  for (const url of ALL_URLS) {
    if (rawData.has(url)) continue;
    rawData.set(url, fetch(url)
      .then(res => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null)); // a failed fetch just means this one sample never plays
  }
}

function decodeAll(ctx) {
  fetchAll();
  for (const url of ALL_URLS) {
    if (buffers.has(url) || decoding.has(url)) continue;
    decoding.add(url);
    rawData.get(url)
      .then(data => (data ? ctx.decodeAudioData(data) : null))
      .then(buf => { if (buf) buffers.set(url, buf); })
      .catch(() => {})
      .finally(() => { decoding.delete(url); });
  }
}

function playUnlockBlip(ctx) {
  try {
    const samples = unlockBlipSamples(ctx.sampleRate);
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.getChannelData(0).set(samples);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start();
  } catch {
    // Unlock is best-effort; the next gesture tries again.
  }
}

// Runs synchronously inside every pointerup/touchend/click/keydown (capture
// phase, so before any game handler). Cheap no-op once the context is
// running; while it's locked, resume() + a real source started in the same
// gesture is what iOS needs to count it (see notes above).
function onGestureEnd() {
  if (!isSoundEffectsEnabled()) return;
  const ctx = getContext();
  if (!ctx) return;
  if (isLocked(ctx)) {
    lastUnlockAttemptAt = performance.now();
    try { ctx.resume().catch(() => {}); } catch { /* ignore */ }
    playUnlockBlip(ctx);
  }
  decodeAll(ctx);
}

function setAmbientSession() {
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'ambient';
  } catch {
    // Unsupported value/browser - fine, sounds just use the default session.
  }
}

// Called once by script.js after the first board is on screen - sound is
// never part of the critical first frame (SYSTEM.md §01).
export function initSoundEffects() {
  if (initialized) return;
  initialized = true;
  try {
    setAmbientSession();
    for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
      document.addEventListener(type, onGestureEnd, { capture: true, passive: true });
    }
    // The context is created now (it starts locked - that's fine; Mahjong
    // does the same at boot) purely so decoding can finish before the
    // player's first tap. Decoding only at unlock time made the first
    // action of every session silent, since its sample wasn't ready yet.
    if (isSoundEffectsEnabled()) {
      const ctx = getContext();
      if (ctx) decodeAll(ctx);
    }
  } catch {
    // Audio setup failing must never affect the game.
  }
}

// For the Settings row: called from the On button's own click handler, so
// switching sound on unlocks in that same gesture rather than waiting for
// the next tap (the capture-phase listener above already ran while the
// preference was still 'off').
export function onSoundEffectsTurnedOn() {
  try { onGestureEnd(); } catch { /* ignore */ }
}

// Fire-and-forget. delayMs schedules the sound on the audio clock (used to
// land a "place" sound when the card's glide arrives, not when it leaves).
export function playSound(category, { delayMs = 0, gain = 1 } = {}) {
  try {
    if (!isSoundEffectsEnabled()) return;
    const ctx = audioCtx;
    if (!ctx) return;
    if (ctx.state !== 'running'
      && !(isLocked(ctx) && performance.now() - lastUnlockAttemptAt < UNLOCK_GRACE_MS)) return;
    const urls = SOUND_FILES[category];
    if (!urls) return;
    const buffer = buffers.get(pickSample(urls));
    if (!buffer) return; // still decoding, or failed to load - skip this one play
    if (!claimPlaySlot(lastPlayed, category, performance.now() + delayMs)) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = jitter(RATE_JITTER);
    const gainNode = ctx.createGain();
    gainNode.gain.value = MASTER_GAIN * gain * jitter(GAIN_JITTER);
    source.connect(gainNode).connect(ctx.destination);
    source.start(ctx.currentTime + Math.max(0, delayMs) / 1000);
  } catch {
    // Audio failure must never interfere with gameplay.
  }
}
