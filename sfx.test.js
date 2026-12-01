import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SOUND_FILES, isEnabledValue, pickSample, jitter, claimPlaySlot,
  unlockBlipSamples, MIN_REPEAT_GAP_MS, DEFAULT_ENABLED,
} from './sfx.js';
import { existsSync } from 'node:fs';

test('sound effects default to on; only an explicit off turns them off', () => {
  assert.equal(DEFAULT_ENABLED, 'on');
  assert.equal(isEnabledValue(undefined), true);
  assert.equal(isEnabledValue('on'), true);
  assert.equal(isEnabledValue('off'), false);
});

test('every category has at least one sample, and every sample file exists', () => {
  assert.deepEqual(SOUND_FILES.cardFlip, ['assets/sfx/card-flip2.wav'], 'chosen by ear');
  assert.deepEqual(SOUND_FILES.cardPlace, ['assets/sfx/card-place2.wav'], 'chosen by ear');
  for (const [category, urls] of Object.entries(SOUND_FILES)) {
    assert.ok(urls.length >= 1, category);
    for (const url of urls) assert.ok(existsSync(new URL(`./${url}`, import.meta.url)), url);
  }
  assert.deepEqual(Object.keys(SOUND_FILES).sort(), ['cardFlip', 'cardPlace', 'stackMove', 'stockDraw']);
});

test('pickSample covers both samples and never goes out of range', () => {
  const urls = ['a', 'b'];
  assert.equal(pickSample(urls, () => 0), 'a');
  assert.equal(pickSample(urls, () => 0.49), 'a');
  assert.equal(pickSample(urls, () => 0.5), 'b');
  assert.equal(pickSample(urls, () => 0.999999), 'b');
  assert.equal(pickSample(urls, () => 1), 'b'); // defensive: a random() that returns 1
  assert.equal(pickSample([], () => 0.3), null);
  assert.equal(pickSample(['only'], () => 0.99), 'only');
});

test('jitter stays within ±amount of 1', () => {
  assert.equal(jitter(0.1, () => 0), 0.9);
  assert.equal(jitter(0.1, () => 0.5), 1);
  assert.ok(Math.abs(jitter(0.1, () => 1) - 1.1) < 1e-12);
});

test('claimPlaySlot collapses same-category plays closer than the minimum gap', () => {
  const last = new Map();
  assert.equal(claimPlaySlot(last, 'cardPlace', 1000), true);
  assert.equal(claimPlaySlot(last, 'cardPlace', 1000 + MIN_REPEAT_GAP_MS - 1), false);
  assert.equal(claimPlaySlot(last, 'cardFlip', 1001), true, 'other categories are independent');
  assert.equal(claimPlaySlot(last, 'cardPlace', 1000 + MIN_REPEAT_GAP_MS), true);
});

test('Auto Finish at its fastest interval is never throttled', () => {
  const last = new Map();
  let t = 0;
  for (let i = 0; i < 20; i++, t += 115) assert.equal(claimPlaySlot(last, 'cardPlace', t), true);
});

test('unlock blip is non-silent, quiet, and starts/ends at zero (no click)', () => {
  const s = unlockBlipSamples(48000);
  assert.ok(s.length > 100);
  assert.equal(s[0], 0);
  assert.ok(Math.abs(s[s.length - 1]) < 1e-9);
  const peak = Math.max(...s.map(Math.abs));
  assert.ok(peak > 0, 'must be real, non-zero data - a zero buffer did not unlock iOS');
  assert.ok(peak <= 0.001);
});
