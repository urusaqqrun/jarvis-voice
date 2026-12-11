// 收音小幫手的回音消除（bin/echo，WebRTC AEC3）：電腦播的聲音經過喇叭、機身進到麥克風，扣掉之後不能再被斷句當成有人在講話；
// 電腦沒在播時麥克風的聲音照原樣；你邊講、電腦邊播時，你講的要留著。
// 聲音用合成的：像人講話的音節（聲帶脈衝過三個共振峰），加上一條模擬筆電喇叭到麥克風的回音路徑（延遲、反射、喇叭失真、底噪）。
// 要有 C、C++ 編譯器（cc、c++），沒有就跳過；第一次要編 WebRTC，約一兩分鐘。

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
const CXX = process.env.CXX || 'c++';
const skip = (() => {
  try {
    execFileSync(CC, ['--version'], { stdio: 'ignore' });
    execFileSync(CXX, ['--version'], { stdio: 'ignore' });
    return false;
  } catch { return '沒有 C／C++ 編譯器'; }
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
// 跑一次 bin/echo 的回音消除（用 bin/echo/build.sh 編的同一份）
function cancel(mic, played) {
  if (!runner) {
    const dir = mkdtempSync(join(tmpdir(), 'jv-echo-'));
    execFileSync(join(ROOT, 'bin', 'echo', 'build.sh'), [join(dir, 'echo.a')], { env: { ...process.env, CC, CXX } });
    runner = join(dir, 'echo-run');
    execFileSync(CC, ['-O2', `-I${join(ROOT, 'bin', 'echo')}`, '-c', join(ROOT, 'tests', 'fixtures', 'echo-run.c'), '-o', join(dir, 'echo-run.o')]);
    // macOS 上 WebRTC 的 log 用到 CoreFoundation
    const frameworks = process.platform === 'darwin' ? ['-framework', 'CoreFoundation'] : [];
    execFileSync(CXX, [join(dir, 'echo-run.o'), join(dir, 'echo.a'), '-lpthread', '-lm', ...frameworks, '-o', runner]);
  }
  const dir = mkdtempSync(join(tmpdir(), 'jv-echo-run-'));
  writeFileSync(join(dir, 'mic.raw'), toPcm(mic));
  writeFileSync(join(dir, 'played.raw'), toPcm(played));
  execFileSync(runner, [join(dir, 'mic.raw'), join(dir, 'played.raw'), join(dir, 'out.raw')]);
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

test('回音消除：電腦在播、你沒講話，回音晚 10～150 ms 都扣得掉（第 1 秒就少 10 dB、之後 30 dB 以上），只剩房間底噪那麼小，斷句不當成有人在講話', { skip }, (t) => {
  const played = speech(12, { seed: 1, f0: 110, rms: 0.15 });
  for (const delayMs of [10, 30, 150]) {
    const echo = throughSpeaker(played, { delayMs });
    // 安靜的房間：回音扣掉多少
    const quiet = cancel(add(echo, noise(12, { seed: 2, rms: 0.0005 })), played);
    const first = db(rmsOf(echo, 0, at(1)), rmsOf(quiet, 0, at(1)));
    const later = db(rmsOf(echo, at(3)), rmsOf(quiet, at(3)));
    // 一般的房間（底噪 0.004）：扣掉之後剩多少、斷句有沒有句子
    const room = noise(12, { seed: 2, rms: 0.004 });
    const mic = add(echo, room);
    const out = cancel(mic, played);
    t.diagnostic(`回音晚 ${delayMs} ms：安靜房間第 1 秒少 ${first.toFixed(1)} dB、第 3 秒起少 ${later.toFixed(1)} dB；`
      + `一般房間：麥克風 RMS ${rmsOf(mic, at(3)).toFixed(4)}，扣掉後 ${rmsOf(out, at(3)).toFixed(4)}（底噪 ${rmsOf(room).toFixed(4)}）；句子 ${JSON.stringify(turnsOf(out))}`);
    assert.ok(turnsOf(mic).length > 0, '沒扣之前斷句會當成有人在講話');
    assert.ok(first >= 10 && later >= 30, `回音晚 ${delayMs} ms：第 1 秒少 ${first.toFixed(1)} dB、第 3 秒起少 ${later.toFixed(1)} dB`);
    assert.ok(rmsOf(out, at(3)) <= rmsOf(room) * 1.5, `扣掉後 ${rmsOf(out, at(3)).toFixed(4)}`);
    assert.deepEqual(turnsOf(out), [], `回音晚 ${delayMs} ms：扣掉之後沒有句子`);
  }
});

test('回音消除：電腦沒在播，麥克風的聲音照原樣（各頻段、每 0.1 秒有聲音的地方音量都差不到 1 dB）', { skip }, (t) => {
  const near = add(speech(8, { seed: 3, f0: 180, rms: 0.06 }), noise(8, { seed: 4, rms: 0.004 }));
  const { lag, out } = alignTo(cancel(near, new Float64Array(near.length)), near, 1, 3);
  const diff = bands(out, at(1), at(7)).map((v, i) => v - bands(near, at(1), at(7))[i]);
  // 一開口就照原樣：每 0.1 秒有聲音（比底噪大）的地方都比一次，從第一批開始
  const windows = [];
  for (let i = 0; i + at(0.1) <= at(7); i += at(0.1)) {
    if (rmsOf(near, i, i + at(0.1)) >= 0.02) windows.push(db(rmsOf(out, i, i + at(0.1)), rmsOf(near, i, i + at(0.1))));
  }
  const worst = Math.max(...windows.map(Math.abs));
  t.diagnostic(`晚 ${lag} 個樣本；各頻段差 ${diff.map((d) => d.toFixed(2)).join(' ')} dB；有聲音的 ${windows.length} 個 0.1 秒最多差 ${worst.toFixed(2)} dB`);
  assert.ok(diff.every((d) => Math.abs(d) < 1), diff.join(' '));
  assert.ok(windows.length >= 10 && worst < 1, `${windows.length} 個 0.1 秒，最多差 ${worst.toFixed(2)} dB`);
});

// 邊看邊講：你講的那幾秒，有電腦的聲音和沒有電腦的聲音各跑一次回音消除，兩次的差就是電腦的聲音留下的（沒扣掉的、
// 連你的聲音一起被壓掉的都算）
function leftByPlayback(near, heard, reference, noiseSeed) {
  const room = noise(near.length / RATE, { seed: noiseSeed, rms: 0.004 });
  const withPlayback = cancel(add(heard, near, room), reference);
  const alone = cancel(add(near, room), new Float64Array(near.length));
  return { withPlayback, left: withPlayback.map((v, i) => v - alone[i]) };
}

test('回音消除：電腦一直在播、你中間講了 4 秒，開口 0.25 秒後把電腦的聲音靜音（扣的時候當作沒聲音），你的聲音比電腦留下的大 20 dB 以上，電腦單獨播的地方沒有句子', { skip }, (t) => {
  const played = speech(14, { seed: 5, f0: 100, rms: 0.15 });
  const near = new Float64Array(at(14));
  near.set(speech(4, { seed: 6, f0: 200, rms: 0.06 }), at(7));
  const echo = throughSpeaker(played, {});
  // 收音小幫手的靜音：開口 0.25 秒後到講完 0.3 秒後，電腦沒播出來（喇叭到麥克風晚 30 ms），扣的時候電腦的聲音當作 0
  const [from, to] = [at(7.25), at(11.3)];
  const heard = echo.map((v, i) => (i >= from + at(0.03) && i < to + at(0.03) ? 0 : v));
  const reference = played.map((v, i) => (i >= from && i < to ? 0 : v));
  const muted = leftByPlayback(near, heard, reference, 8);
  const unmuted = leftByPlayback(near, echo, played, 8);
  const clarity = (left) => db(rmsOf(near, at(7.3), at(11)), rmsOf(left, at(7.3), at(11)));
  const turns = turnsOf(muted.withPlayback);
  t.diagnostic(`你講話那段，你的聲音比電腦留下的大：靜音 ${clarity(muted.left).toFixed(1)} dB、沒靜音 ${clarity(unmuted.left).toFixed(1)} dB；句子 ${JSON.stringify(turns)}`);
  assert.ok(clarity(muted.left) >= 20, `靜音時你的聲音比電腦留下的大 ${clarity(muted.left).toFixed(1)} dB`);
  assert.ok(turns.length >= 1 && turns.every(([start, end]) => start >= 6.5 && end <= 11.6), JSON.stringify(turns));
});
