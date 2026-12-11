// 收音小幫手的回音消除（bin/echo，SpeexDSP）：電腦播的聲音經過喇叭、機身進到麥克風，扣掉之後不能再被斷句當成有人在講話；
// 電腦沒在播時麥克風的聲音照原樣；你邊講、電腦邊播時，你講的要留著。
// 聲音用合成的：像人講話的音節（聲帶脈衝過三個共振峰），加上一條模擬筆電喇叭到麥克風的回音路徑（延遲、反射、喇叭失真、底噪）。
// 要有 C 編譯器（cc），沒有就跳過。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AudioTurnDetector } from '../core/turns.mjs';

const RATE = 24000;
const ROOT = join(import.meta.dirname, '..');
const CC = process.env.CC || 'cc';
const skip = (() => {
  try { execFileSync(CC, ['--version'], { stdio: 'ignore' }); return false; } catch { return '沒有 C 編譯器'; }
})();

// 可重現的亂數
function random(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

const rmsOf = (x, from = 0, to = x.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / Math.max(1, to - from));
};
const scale = (x, rms) => {
  const now = rmsOf(x) || 1;
  return x.map((v) => (v * rms) / now);
};
const add = (...xs) => xs[0].map((_, i) => xs.reduce((sum, x) => sum + (x[i] ?? 0), 0));
const at = (seconds) => Math.round(seconds * RATE);
const db = (a, b) => 20 * Math.log10(a / b);

// 像人講話的聲音：一個一個音節（聲帶脈衝過三個共振峰），音節之間停一下，偶爾一段氣音。
// 脈衝用一正一負（沒有直流，跟麥克風錄到的一樣）
function speech(seconds, { seed, f0 = 120, rms = 0.06 }) {
  const rand = random(seed);
  const out = new Float64Array(at(seconds));
  let i = 0;
  while (i < out.length) {
    const len = at(0.12 + rand() * 0.2);
    const gap = at(0.03 + rand() * 0.15);
    const formants = [300 + rand() * 500, 900 + rand() * 1300, 2400 + rand() * 600];
    const pitch = f0 * (0.85 + rand() * 0.3);
    const breathy = rand() < 0.2;
    const memory = formants.map(() => [0, 0]);
    let phase = 0;
    let pulse = 0;
    for (let k = 0; k < len && i + k < out.length; k++) {
      let source = 0;
      if (breathy) source = (rand() * 2 - 1) * 0.3;
      else {
        phase += pitch / RATE;
        source = -pulse;
        pulse = 0;
        if (phase >= 1) { phase -= 1; source += 1; pulse = 1; }
      }
      let y = 0;
      formants.forEach((f, j) => {
        const r = Math.exp((-Math.PI * 100) / RATE);
        const v = source + 2 * r * Math.cos((2 * Math.PI * f) / RATE) * memory[j][0] - r * r * memory[j][1];
        memory[j][1] = memory[j][0];
        memory[j][0] = v;
        y += v / (j + 1);
      });
      out[i + k] = y * Math.sqrt(Math.sin((Math.PI * k) / len));
    }
    i += len + gap;
  }
  return scale(out, rms);
}

function noise(seconds, { seed, rms }) {
  const rand = random(seed);
  return scale(Float64Array.from({ length: at(seconds) }, () => rand() * 2 - 1), rms);
}

// 筆電喇叭到麥克風：喇叭大聲時輕微失真，晚 delayMs 到，直達聲加上 0.15 秒內慢慢變小的反射
function throughSpeaker(played, { delayMs = 30, rms = 0.04, seed = 7 }) {
  const rand = random(seed);
  const delay = at(delayMs / 1000);
  const reflections = [[delay, 1]];
  for (let k = 0; k < 300; k++) {
    const d = Math.floor(rand() * at(0.15));
    reflections.push([delay + d, (rand() * 2 - 1) * 0.4 * Math.exp(-d / at(0.03))]);
  }
  const loud = played.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  const driven = played.map((v) => Math.tanh(v / loud) * loud);
  const out = new Float64Array(played.length);
  for (const [d, g] of reflections) for (let i = d; i < out.length; i++) out[i] += g * driven[i - d];
  return scale(out, rms);
}

const toPcm = (x) => Buffer.from(Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))).buffer);
const fromPcm = (buf) => Float64Array.from(new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2), (v) => v / 32767);

// 扣掉之後的聲音比麥克風晚一點（殘留回音抑制要一個 10 ms 的窗）：在 from～to 秒找出晚多少、對齊回來
function alignTo(out, ref, from, to) {
  let best = 0;
  let bestScore = -Infinity;
  for (let lag = 0; lag <= 960; lag += 1) {
    let score = 0;
    for (let i = at(from); i < at(to); i++) score += ref[i] * (out[i + lag] ?? 0);
    if (score > bestScore) { bestScore = score; best = lag; }
  }
  return { lag: best, out: out.map((_, i) => out[i + best] ?? 0) };
}

let runner = null;
// 跑一次 bin/echo 的回音消除（用 bin/echo/build.sh 編的同一份）；delayMs 是它學到的回音晚多少
let delayMs = -1;
function cancel(mic, played) {
  if (!runner) {
    const dir = mkdtempSync(join(tmpdir(), 'jv-echo-'));
    execFileSync(join(ROOT, 'bin', 'echo', 'build.sh'), [join(dir, 'echo.a')], { env: { ...process.env, CC } });
    runner = join(dir, 'echo-run');
    execFileSync(CC, ['-O2', `-I${join(ROOT, 'bin', 'echo')}`, join(ROOT, 'tests', 'fixtures', 'echo-run.c'), join(dir, 'echo.a'), '-lm', '-o', runner]);
  }
  const dir = mkdtempSync(join(tmpdir(), 'jv-echo-run-'));
  writeFileSync(join(dir, 'mic.raw'), toPcm(mic));
  writeFileSync(join(dir, 'played.raw'), toPcm(played));
  delayMs = Number(execFileSync(runner, [join(dir, 'mic.raw'), join(dir, 'played.raw'), join(dir, 'out.raw')], { encoding: 'utf8' }));
  return fromPcm(readFileSync(join(dir, 'out.raw')));
}

// 用 Mac 的斷句（尖峰門檻底噪 9 倍）切切看，回傳每句的起訖秒數
function turnsOf(x) {
  const detector = new AudioTurnDetector({ peakOverNoise: 9 });
  const pcm = new Int16Array(toPcm(x).buffer);
  const turns = [];
  for (let i = 0; i + 2400 <= pcm.length; i += 2400) {
    const turn = detector.push(pcm.slice(i, i + 2400), (i / RATE) * 1000);
    if (turn) turns.push(turn);
  }
  const last = detector.finish();
  if (last) turns.push(last);
  return turns.map((t) => [t.startMs / 1000, t.endMs / 1000]);
}

// 各頻段（125 Hz～4 kHz 每個八度）的音量，dB
function bands(x, from, to) {
  return [125, 250, 500, 1000, 2000, 4000].map((f) => {
    const w = (2 * Math.PI * f) / RATE;
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
    const [b0, b2, a0, a1, a2] = [alpha, -alpha, 1 + alpha, -2 * Math.cos(w), 1 - alpha];
    let [x1, x2, y1, y2, sum] = [0, 0, 0, 0, 0];
    for (let i = 0; i < to; i++) {
      const y = (b0 * x[i] + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      [x2, x1, y2, y1] = [x1, x[i], y1, y];
      if (i >= from) sum += y * y;
    }
    return 10 * Math.log10(sum / (to - from) + 1e-20);
  });
}

// 句子的起訖差不到一批（0.1 秒）就算一樣
const sameTurns = (a, b) => a.length === b.length && a.every(([s, e], i) => Math.abs(s - b[i][0]) <= 0.1 && Math.abs(e - b[i][1]) <= 0.1);

test('回音消除：電腦在播、你沒講話，學會回音晚多少，扣掉之後只剩房間底噪那麼小，斷句不再當成有人在講話', { skip }, (t) => {
  const played = speech(12, { seed: 1, f0: 110, rms: 0.15 });
  const echo = throughSpeaker(played, {});
  // 安靜的房間：回音扣掉多少
  const quiet = cancel(add(echo, noise(12, { seed: 2, rms: 0.0005 })), played);
  const erle = db(rmsOf(echo, at(3)), rmsOf(quiet, at(3)));
  const learned = delayMs;
  // 一般的房間（底噪 0.004）：扣掉之後剩多少、斷句有沒有句子
  const room = noise(12, { seed: 2, rms: 0.004 });
  const mic = add(echo, room);
  const out = cancel(mic, played);
  t.diagnostic(`安靜房間：學到回音晚 ${learned} ms，第 3 秒起少 ${erle.toFixed(1)} dB（第 1 秒少 ${db(rmsOf(echo, 0, at(1)), rmsOf(quiet, 0, at(1))).toFixed(1)} dB）；`
    + `一般房間：麥克風 RMS ${rmsOf(mic, at(3)).toFixed(4)}，扣掉後 ${rmsOf(out, at(3)).toFixed(4)}（底噪 ${rmsOf(room).toFixed(4)}）；句子 ${JSON.stringify(turnsOf(out))}`);
  assert.ok(turnsOf(mic).length > 0, '沒扣之前斷句會當成有人在講話');
  assert.ok(erle >= 25, `少 ${erle.toFixed(1)} dB`);
  assert.ok(Math.abs(learned - 30) <= 2, `學到回音晚 ${learned} ms（實際 30 ms）`);
  assert.ok(rmsOf(out, at(3)) <= rmsOf(room) * 1.5, `扣掉後 ${rmsOf(out, at(3)).toFixed(4)}`);
  assert.deepEqual(turnsOf(out).filter(([start]) => start >= 1), [], '扣掉之後 1 秒起沒有句子');
});

test('回音消除：電腦沒在播，麥克風的聲音照原樣（各頻段音量差不到 1 dB，句子一樣）', { skip }, (t) => {
  const near = add(speech(8, { seed: 3, f0: 180, rms: 0.06 }), noise(8, { seed: 4, rms: 0.004 }));
  const { lag, out } = alignTo(cancel(near, new Float64Array(near.length)), near, 1, 3);
  const diff = bands(out, at(1), at(7)).map((v, i) => v - bands(near, at(1), at(7))[i]);
  t.diagnostic(`晚 ${lag} 個樣本；各頻段差 ${diff.map((d) => d.toFixed(2)).join(' ')} dB`);
  assert.ok(diff.every((d) => Math.abs(d) < 1), diff.join(' '));
  assert.ok(sameTurns(turnsOf(out), turnsOf(near)), `${JSON.stringify(turnsOf(out))} ${JSON.stringify(turnsOf(near))}`);
});

test('回音消除：電腦一直在播、你中間講了 4 秒，你講的留著、電腦的聲音壓下去，電腦單獨播的地方沒有句子', { skip }, (t) => {
  const played = speech(14, { seed: 5, f0: 100, rms: 0.15 });
  const near = new Float64Array(at(14));
  near.set(speech(4, { seed: 6, f0: 200, rms: 0.06 }), at(7));
  const echo = throughSpeaker(played, {});
  const mic = add(echo, near, noise(14, { seed: 8, rms: 0.004 }));
  const { lag, out } = alignTo(cancel(mic, played), near, 7, 11);
  const left = out.map((v, i) => v - near[i]); // 你講話那段扣掉之後，除了你的聲音還剩什麼（電腦的聲音、底噪）
  const echoDown = db(rmsOf(echo, at(7), at(11)), rmsOf(left, at(7), at(11)));
  const clarity = db(rmsOf(near, at(7), at(11)), rmsOf(left, at(7), at(11)));
  const before = db(rmsOf(near, at(7), at(11)), rmsOf(echo, at(7), at(11)));
  const turns = turnsOf(out).filter(([start]) => start >= 1);
  t.diagnostic(`晚 ${lag} 個樣本；你講話那段：你的聲音比其他聲音大 ${before.toFixed(1)} dB → ${clarity.toFixed(1)} dB（電腦的聲音少 ${echoDown.toFixed(1)} dB）；句子 ${JSON.stringify(turns)}`);
  assert.ok(clarity >= before + 10, `你的聲音比其他聲音大 ${clarity.toFixed(1)} dB`);
  assert.ok(turns.length >= 1 && turns.every(([start, end]) => start >= 6.5 && end <= 11.6), JSON.stringify(turns));
});
