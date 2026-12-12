// 收音小幫手的回音消除（bin/echo，WebRTC AEC3）：電腦播的聲音經過喇叭、機身進到麥克風，扣掉之後斷句用的那一路不能再被當成有人在講話；
// 扣下去沒有真的變小時（電腦沒在播、電腦的聲音沒從喇叭出來）麥克風的聲音照原樣；你邊講、電腦邊播時，送去轉寫的那一路你講的每個字都要照原樣留著。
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

// macOS 內建語音念一句，轉成 24 kHz 單聲道（say、afconvert）；合成的音節是固定的聲帶脈衝，兩個聲音的音高剛好成倍數時會互相像，
// 真人講話不會這樣，你的聲音有沒有被壓要用像真人講話的聲音量
const noSay = process.platform === 'darwin' ? false : '要 macOS 的 say';
function tts(voice, text) {
  const dir = mkdtempSync(join(tmpdir(), 'jv-echo-say-'));
  execFileSync('/usr/bin/say', ['-v', voice, '-o', join(dir, 'say.aiff'), text]);
  execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', `LEI16@${RATE}`, '-c', '1', join(dir, 'say.aiff'), join(dir, 'say.wav')]);
  const wav = readFileSync(join(dir, 'say.wav'));
  let off = 12;
  while (off < wav.length - 8) {
    const id = wav.toString('ascii', off, off + 4);
    const size = wav.readUInt32LE(off + 4);
    if (id === 'data') return fromPcm(wav.subarray(off + 8, off + 8 + size));
    off += 8 + size + (size % 2);
  }
  throw new Error(`${voice} 沒念出聲音`);
}

let runner = null;
// 跑一次 bin/echo 的回音消除（用 bin/echo/build.sh 編的同一份），回傳 { heard（送去轉寫的）, detect（斷句用的） }。
// load：開始前讀回這個回音路徑檔（讀不到就丟錯）；save：跑完把學到的回音路徑存到這個檔
function cancel(mic, played, { load, save } = {}) {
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
  execFileSync(runner, [join(dir, 'mic.raw'), join(dir, 'played.raw'), join(dir, 'heard.raw'), join(dir, 'detect.raw'),
    ...(load ? ['--load', load] : []), ...(save ? ['--save', save] : [])]);
  return { heard: fromPcm(readFileSync(join(dir, 'heard.raw'))), detect: fromPcm(readFileSync(join(dir, 'detect.raw'))) };
}

// 二階濾波（高通或低通，Q 0.707）
function biquad(x, f, type) {
  const w = (2 * Math.PI * f) / RATE;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const c = Math.cos(w);
  const [b0, b1, b2] = type === 'high' ? [(1 + c) / 2, -(1 + c), (1 + c) / 2] : [(1 - c) / 2, 1 - c, (1 - c) / 2];
  const [a0, a1, a2] = [1 + alpha, -2 * c, 1 - alpha];
  const out = new Float64Array(x.length);
  let [x1, x2, y1, y2] = [0, 0, 0, 0];
  for (let i = 0; i < x.length; i++) {
    const y = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    [x2, x1, y2, y1] = [x1, x[i], y1, y];
    out[i] = y;
  }
  return out;
}

// 扣過的聲音跟你原本的聲音放在一起比：扣過的先濾掉低頻、只到 8 kHz、晚幾毫秒，所以兩邊都只留 150 Hz～7 kHz，
// 再在 from～to 秒把扣過的對齊到原本的
function sameBand(out, ref, from, to) {
  const band = (x) => biquad(biquad(x, 150, 'high'), 7000, 'low');
  const r = band(ref);
  return { out: alignTo(band(out), r, from, to).out, ref: r };
}

// 你的聲音在 out 裡每 0.1 秒被放大／壓小多少 dB：out 投影到 ref（你原本的聲音，跟 out 同一個頻段、對齊好，見 sameBand）上。
// 被壓掉的字在這裡會掉好幾 dB；只看 ref 有聲音（比底噪大）的 0.1 秒
function keptPerWindow(out, ref, from, to) {
  const kept = [];
  for (let i = at(from); i + at(0.1) <= at(to); i += at(0.1)) {
    if (rmsOf(ref, i, i + at(0.1)) < 0.02) continue;
    let self = 0;
    for (let k = i; k < i + at(0.1); k++) self += ref[k] * ref[k];
    // 每 0.1 秒自己再對齊一次（前後 20 ms 內）：中途換回麥克風原本的聲音時，那段沒有扣過的那幾毫秒延遲
    let best = -Infinity;
    for (let lag = -at(0.02); lag <= at(0.02); lag += 2) {
      let cross = 0;
      for (let k = i; k < i + at(0.1); k++) cross += (out[k + lag] ?? 0) * ref[k];
      best = Math.max(best, cross);
    }
    kept.push(20 * Math.log10(Math.max(best / self, 1e-6)));
  }
  return kept;
}

// 每 10 ms 是扣過的（跟麥克風不一樣）還是麥克風原本的
function echoFrames(out, mic) {
  const s16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))); // 跟 toPcm 一樣換成 16-bit
  const frames = [];
  for (let i = 0; i < out.length; i += at(0.01)) {
    let differs = false;
    for (let k = i; k < Math.min(out.length, i + at(0.01)) && !differs; k++) differs = s16(out[k]) !== s16(mic[k]);
    frames.push(differs);
  }
  return frames;
}

// from 秒之後第一個跟麥克風不一樣的 10 ms（換成扣過的），晚了幾秒；一直都一樣是 Infinity
function switchedOn(out, mic, from = 0) {
  const at10 = echoFrames(out, mic).findIndex((on, f) => on && f >= Math.round(from * 100));
  return at10 < 0 ? Infinity : at10 / 100 - from;
}

// 扣過的、原本的換來換去的時間點（秒，「開」換成扣過的、「關」換回原本的），看有沒有在不該換的時候換
function switches(out, mic) {
  return echoFrames(out, mic).flatMap((on, f, all) => (on !== (all[f - 1] ?? false) ? [`${(f / 100).toFixed(2)}${on ? '開' : '關'}`] : [])).join(' ');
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

test('回音消除：電腦在播、你沒講話，回音晚 10～150 ms 都扣得掉：扣下去真的變小就換成扣過的（電腦出聲後 1 秒內），之後用扣過的時候斷句用的那一路少 30 dB 以上、只剩房間底噪那麼小，換回原本的（線性濾波暫時沒扣到）不到 5% 的時間；斷句不當成有人在講話', { skip }, (t) => {
  const played = speech(12, { seed: 1, f0: 110, rms: 0.15 });
  for (const delayMs of [10, 30, 150]) {
    const echo = throughSpeaker(played, { delayMs });
    // 安靜的房間：多久換成扣過的、回音扣掉多少
    const quietMic = add(echo, noise(12, { seed: 2, rms: 0.0005 }));
    const quiet = cancel(quietMic, played);
    const on = switchedOn(quiet.detect, quietMic);
    // 3 秒以後：用扣過的那幾格扣掉多少，換回原本的佔多少時間
    const steady = echoFrames(quiet.detect, quietMic).slice(300);
    const offShare = steady.filter((used) => !used).length / steady.length;
    const removed = (out) => {
      let before = 0;
      let after = 0;
      steady.forEach((used, f) => {
        if (!used) return;
        for (let i = at(3 + f / 100); i < at(3 + (f + 1) / 100); i++) { before += echo[i] * echo[i]; after += out[i] * out[i]; }
      });
      return 10 * Math.log10(before / after);
    };
    const later = removed(quiet.detect);
    const linear = removed(quiet.heard);
    // 一般的房間（底噪 0.004）：扣掉之後剩多少、斷句有沒有句子
    const room = noise(12, { seed: 2, rms: 0.004 });
    const mic = add(echo, room);
    const { detect } = cancel(mic, played);
    t.diagnostic(`回音晚 ${delayMs} ms：安靜房間電腦出聲後 ${on.toFixed(2)} 秒換成扣過的，第 3 秒起換回原本的 ${(100 * offShare).toFixed(1)}% 時間，用扣過的時候斷句用的少 ${later.toFixed(1)} dB、送去轉寫的少 ${linear.toFixed(1)} dB（換：${switches(quiet.detect, quietMic)}）；`
      + `一般房間：麥克風 RMS ${rmsOf(mic, at(3)).toFixed(4)}，斷句用的剩 ${rmsOf(detect, at(3)).toFixed(4)}（底噪 ${rmsOf(room).toFixed(4)}）；句子 ${JSON.stringify(turnsOf(detect))}`);
    assert.ok(turnsOf(mic).length > 0, '沒扣之前斷句會當成有人在講話');
    assert.ok(on <= 1 && offShare <= 0.05 && later >= 30, `回音晚 ${delayMs} ms：${on.toFixed(2)} 秒換成扣過的、換回原本的 ${(100 * offShare).toFixed(1)}%、少 ${later.toFixed(1)} dB`);
    assert.ok(linear >= 8, `送去轉寫的少 ${linear.toFixed(1)} dB`);
    assert.ok(rmsOf(detect, at(3)) <= rmsOf(room) * 1.5, `扣掉後 ${rmsOf(detect, at(3)).toFixed(4)}`);
    assert.deepEqual(turnsOf(detect), [], `回音晚 ${delayMs} ms：扣掉之後沒有句子`);
  }
});

test('回音消除：電腦沒在播，兩路都是麥克風原本的聲音，一個樣本都不差（回音消除照樣在背景跑）；電腦開始播、扣下去真的變小就換成扣過的，停了、沒東西可扣就換回來', { skip }, (t) => {
  const near = add(speech(8, { seed: 3, f0: 180, rms: 0.06 }), noise(8, { seed: 4, rms: 0.004 }));
  const quiet = cancel(near, new Float64Array(near.length));
  assert.ok(toPcm(quiet.heard).equals(toPcm(near)), '送去轉寫的跟麥克風原本的一樣');
  assert.ok(toPcm(quiet.detect).equals(toPcm(near)), '斷句用的跟麥克風原本的一樣');
  // 中間 3～5 秒電腦播了一段：播的時候（扣下去真的變小之後）是扣過的，停了、沒東西可扣又是麥克風原本的
  const played = new Float64Array(at(8));
  played.set(speech(2, { seed: 12, f0: 120, rms: 0.15 }), at(3));
  const mic = add(near, throughSpeaker(played, {}));
  const both = cancel(mic, played);
  const same = (x, from, to) => toPcm(x.slice(at(from), at(to))).equals(toPcm(mic.slice(at(from), at(to))));
  t.diagnostic(`沒播：原樣 ${same(both.heard, 0, 3)}；播的時候原樣 ${same(both.heard, 3.1, 5)}；停了之後原樣 ${same(both.heard, 6.1, 8)}`);
  assert.ok(same(both.heard, 0, 3) && same(both.detect, 0, 3), '電腦開始播之前是原本的');
  assert.ok(!same(both.heard, 3.1, 5) && !same(both.detect, 3.1, 5), '播的時候是扣過的');
  assert.ok(same(both.heard, 6.1, 8) && same(both.detect, 6.1, 8), '停了之後又是原本的');
});

test('回音消除：電腦一直在播（影片的人在講話）、你中間講了一句，影片跟你差不多大、比你大聲都一樣：送去轉寫的你的聲音沒有一個 0.1 秒被壓掉（被吃掉的字會掉 6 dB 以上，平均差不到 1 dB）、比電腦的聲音多大 5 dB 以上；斷句從你開口就開始（晚不到 0.3 秒）；電腦剛出聲、還沒扣乾淨那一下被當成講話不到 0.5 秒', { skip: skip || noSay }, (t) => {
  const video = tts('Reed (中文（台灣）)', '歡迎回到我們的頻道，今天要跟大家介紹三個在家就能做的小實驗，準備的東西都很簡單，只要一個玻璃杯、一些鹽巴，還有一顆雞蛋，我們先從第一個開始。');
  // 你講的那句：你的聲音有沒有被壓、比電腦的聲音大多少，用像真人講話的聲音（兩個合成語音音高剛好成倍數時會互相像，見 tts）；
  // 斷句用合成語音（一個字一個字講，像真的在講話）
  const said = speech(5.5, { seed: 21, f0: 210 });
  const saidWords = tts('Flo (中文（台灣）)', '幫我把明天下午的會議改到四點，順便通知小陳帶投影機。');
  const played = new Float64Array(at(16));
  played.set(scale(video, 0.15).subarray(0, played.length));
  const end = Math.min(16, 7 + said.length / RATE);
  const endWords = Math.min(16, 7 + saidWords.length / RATE);
  const room = noise(16, { seed: 8, rms: 0.004 });
  const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  for (const [name, voice, loud] of [['影片跟你差不多大', 0.06, 0.04], ['影片比你大聲', 0.035, 0.05]]) {
    const near = new Float64Array(at(16));
    near.set(scale(said, voice).subarray(0, at(16) - at(7)), at(7));
    const echo = throughSpeaker(played, { rms: loud });
    const mic = add(echo, near, room);
    const both = cancel(mic, played);
    // 對照：你原本的聲音（加上房間底噪），跟扣過的放在同一個頻段、對齊好
    const { out, ref } = sameBand(both.heard, add(near, room), 7, end);
    const left = out.map((v, i) => v - ref[i]); // 你講話那段扣掉之後，除了你的聲音還剩什麼（電腦的聲音）
    const before = db(rmsOf(near, at(7), at(end)), rmsOf(echo, at(7), at(end)));
    const clarity = db(rmsOf(ref, at(7), at(end)), rmsOf(left, at(7), at(end)));
    const kept = keptPerWindow(out, ref, 7, end);
    const nearWords = new Float64Array(at(16));
    nearWords.set(scale(saidWords, voice).subarray(0, at(16) - at(7)), at(7));
    const turns = turnsOf(cancel(add(echo, nearWords, room), played).detect);
    const talk = turns.filter(([start]) => start >= 6.5);
    const leak = turns.filter(([start]) => start < 6.5).reduce((sum, [start, stop]) => sum + stop - start, 0);
    t.diagnostic(`${name}（${(end - 7).toFixed(1)} 秒）：你的聲音比電腦的聲音大 ${before.toFixed(1)} dB → ${clarity.toFixed(1)} dB；`
      + `送去轉寫的你的聲音每 0.1 秒平均 ${mean(kept).toFixed(1)} dB、最多少 ${(-Math.min(...kept)).toFixed(1)} dB；句子 ${JSON.stringify(turns)}；換：${switches(both.heard, mic)}`);
    assert.ok(clarity >= before + 5, `${name}：你的聲音比電腦的聲音大 ${clarity.toFixed(1)} dB`);
    assert.ok(kept.length >= 10 && kept.every((d) => d > -6) && Math.abs(mean(kept)) < 1, `${name}：${kept.map((d) => d.toFixed(1)).join(' ')}`);
    assert.ok(talk.length >= 1 && talk[0][0] <= 7.3 && talk.every(([, stop]) => stop <= endWords + 1), `${name}：${JSON.stringify(turns)}`);
    assert.ok(leak <= 0.5, `${name}：電腦剛出聲被當成講話 ${leak.toFixed(1)} 秒`);
  }
});

test('回音消除：學會的回音路徑存起來，收音重開讀回，影片一開始就比從頭學早換成扣過的（半秒內）、只放影片被當成講話不到 0.3 秒；讀回後你邊看邊講，聲音照原樣、從開口就斷句；壞掉的檔不讀', { skip: skip || noSay }, (t) => {
  const video = tts('Reed (中文（台灣）)', '歡迎回到我們的頻道，今天要跟大家介紹三個在家就能做的小實驗，準備的東西都很簡單，只要一個玻璃杯、一些鹽巴，還有一顆雞蛋，我們先從第一個開始。');
  // 你講的那句：聲音有沒有被壓用像真人講話的聲音（兩個合成語音音高剛好成倍數時會互相像，見 tts）；斷句用合成語音
  const said = speech(4, { seed: 21, f0: 210, rms: 0.035 }); // 影片在第 9 秒多停，你的話在那之前講完
  const saidWords = scale(tts('Flo (中文（台灣）)', '幫我把明天下午的會議改到四點，順便通知小陳帶投影機。'), 0.035);
  const dir = mkdtempSync(join(tmpdir(), 'jv-echo-state-'));
  const file = join(dir, 'echo.bin');
  // 上次：放了 16 秒影片，學會、存起來
  const played = new Float64Array(at(16));
  played.set(scale(video, 0.15).subarray(0, played.length));
  const room = noise(16, { seed: 9, rms: 0.004 });
  cancel(add(throughSpeaker(played, { rms: 0.05 }), room), played, { save: file });
  // 這次：收音重開，安靜 2 秒後放同一支影片的後半段（沒聽過的內容）
  const next = new Float64Array(at(14));
  next.set(scale(video, 0.15).subarray(at(6), at(6) + at(12)), at(2));
  const echo = throughSpeaker(next, { rms: 0.05 });
  const mic = add(echo, noise(14, { seed: 10, rms: 0.004 }));
  const fresh = cancel(mic, next);
  const restored = cancel(mic, next, { load: file });
  const onFresh = switchedOn(fresh.heard, mic, 2);
  const onRestored = switchedOn(restored.heard, mic, 2);
  const seconds = (turns) => turns.reduce((sum, [start, stop]) => sum + stop - start, 0);
  // 讀回後邊看邊講：影片開始 3 秒後開口
  const near = new Float64Array(at(14));
  near.set(said.subarray(0, at(14) - at(5)), at(5));
  const end = Math.min(14, 5 + said.length / RATE);
  const roomTalk = noise(14, { seed: 11, rms: 0.004 });
  const talkMic = add(echo, near, roomTalk);
  const both = cancel(talkMic, next, { load: file });
  const { out, ref } = sameBand(both.heard, add(near, roomTalk), 5, end);
  const kept = keptPerWindow(out, ref, 5, end);
  const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const nearWords = new Float64Array(at(14));
  nearWords.set(saidWords.subarray(0, at(14) - at(5)), at(5));
  const endWords = Math.min(14, 5 + saidWords.length / RATE);
  const talkTurns = turnsOf(cancel(add(echo, nearWords, roomTalk), next, { load: file }).detect);
  const talk = talkTurns.filter(([start]) => start >= 4.8);
  t.diagnostic(`影片開始後換成扣過的：從頭學 ${onFresh.toFixed(2)} 秒、讀回 ${onRestored.toFixed(2)} 秒；`
    + `只放影片時斷句切出：從頭學 ${JSON.stringify(turnsOf(fresh.detect))}、讀回 ${JSON.stringify(turnsOf(restored.detect))}；`
    + `讀回後邊看邊講：你的聲音每 0.1 秒平均 ${mean(kept).toFixed(1)} dB、最多少 ${(-Math.min(...kept)).toFixed(1)} dB，句子 ${JSON.stringify(talkTurns)}；換：${switches(both.heard, talkMic)}`);
  assert.ok(onRestored <= 0.5 && onRestored < onFresh, `影片開始後換成扣過的：讀回 ${onRestored.toFixed(2)} 秒、從頭學 ${onFresh.toFixed(2)} 秒`);
  assert.ok(seconds(turnsOf(restored.detect)) <= 0.3, `讀回後只放影片，斷句切出 ${JSON.stringify(turnsOf(restored.detect))}`);
  assert.ok(kept.length >= 10 && kept.every((d) => d > -6) && Math.abs(mean(kept)) < 1, kept.map((d) => d.toFixed(1)).join(' '));
  assert.ok(talk.length >= 1 && talk[0][0] <= 5.3 && talk.every(([, stop]) => stop <= endWords + 1), JSON.stringify(talkTurns));
  assert.ok(seconds(talkTurns.filter(([start]) => start < 4.8)) <= 0.3, JSON.stringify(talkTurns));
  // 壞掉的檔（被截斷、不是這個格式）不讀，照舊從頭學
  writeFileSync(file, Buffer.from('JVE1not-a-real-echo-path'));
  assert.throws(() => cancel(mic, next, { load: file }), /status 4|exit code 4|Command failed/);
});

test('回音消除：電腦在送聲音、喇叭沒出聲（靜音、戴耳機），就算讀回學會的回音路徑也不扣：兩路都跟麥克風一模一樣，電腦的聲音不會反過來加進你講的話；音量轉小時扣出來每 0.1 秒都不比麥克風大', { skip: skip || noSay }, (t) => {
  const video = tts('Reed (中文（台灣）)', '歡迎回到我們的頻道，今天要跟大家介紹三個在家就能做的小實驗，準備的東西都很簡單，只要一個玻璃杯、一些鹽巴，還有一顆雞蛋，我們先從第一個開始。');
  // 你講的那句用像真人講話的聲音（兩個合成語音音高剛好成倍數時會互相像，見 tts）
  const said = speech(5, { seed: 22, f0: 210, rms: 0.035 });
  const dir = mkdtempSync(join(tmpdir(), 'jv-echo-state-'));
  const file = join(dir, 'echo.bin');
  // 喇叭有出聲時學會、存起來
  const played = new Float64Array(at(16));
  played.set(scale(video, 0.15).subarray(0, played.length));
  cancel(add(throughSpeaker(played, { rms: 0.05 }), noise(16, { seed: 12, rms: 0.004 })), played, { save: file });
  // 這次影片照樣在播、喇叭沒出聲，你 3 秒開口
  const near = new Float64Array(at(16));
  near.set(said.subarray(0, at(13)), at(3));
  const room = noise(16, { seed: 13, rms: 0.004 });
  const mic = add(near, room);
  for (const [name, load] of [['讀回學會的回音路徑', file], ['從頭學', undefined]]) {
    const out = cancel(mic, played, { load });
    assert.ok(toPcm(out.heard).equals(toPcm(mic)), `${name}：送去轉寫的跟麥克風一樣（換：${switches(out.heard, mic)}）`);
    assert.ok(toPcm(out.detect).equals(toPcm(mic)), `${name}：斷句用的跟麥克風一樣`);
  }
  // 音量轉到 1/4：麥克風裡的回音只剩學會時的 1/4，讀回的回音路徑大了 4 倍
  const quarter = add(near, throughSpeaker(played, { rms: 0.0125 }), room);
  const turned = cancel(quarter, played, { load: file });
  const louder = [];
  for (let i = 0; i + at(0.1) <= quarter.length; i += at(0.1)) louder.push(db(rmsOf(turned.heard, i, i + at(0.1)) + 1e-9, rmsOf(quarter, i, i + at(0.1)) + 1e-9));
  t.diagnostic(`音量轉到 1/4：扣出來比麥克風最多大 ${Math.max(...louder).toFixed(1)} dB；影片開始後 ${switchedOn(turned.heard, quarter).toFixed(2)} 秒換成扣過的`);
  assert.ok(Math.max(...louder) <= 1, `扣出來比麥克風大 ${Math.max(...louder).toFixed(1)} dB`);
});
