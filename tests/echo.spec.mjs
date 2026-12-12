// 收音小幫手的回音消除（bin/echo，WebRTC AEC3）：電腦播的聲音經過喇叭、機身進到麥克風，扣掉之後斷句用的那一路不能再被當成有人在講話；
// 電腦沒在播時麥克風的聲音照原樣；你邊講、電腦邊播時，送去轉寫的那一路你講的每個字都要照原樣留著。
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

// 你的聲音在 out 裡每 0.1 秒被放大／壓小多少 dB：out 投影到 alone（同一段你的聲音走同一條處理、只是電腦的聲音沒進麥克風，延遲、濾波都一樣）上。
// 被壓掉的字在這裡會掉好幾 dB；只看 alone 有聲音（比底噪大）的 0.1 秒
function keptPerWindow(out, alone, from, to) {
  const kept = [];
  for (let i = at(from); i + at(0.1) <= at(to); i += at(0.1)) {
    if (rmsOf(alone, i, i + at(0.1)) < 0.02) continue;
    let cross = 0;
    let self = 0;
    for (let k = i; k < i + at(0.1); k++) { cross += out[k] * alone[k]; self += alone[k] * alone[k]; }
    kept.push(20 * Math.log10(Math.max(cross / self, 1e-6)));
  }
  return kept;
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

test('回音消除：電腦在播、你沒講話，回音晚 10～150 ms 都扣得掉：斷句用的那一路第 1 秒就少 10 dB、之後 30 dB 以上，只剩房間底噪那麼小，斷句不當成有人在講話', { skip }, (t) => {
  const played = speech(12, { seed: 1, f0: 110, rms: 0.15 });
  for (const delayMs of [10, 30, 150]) {
    const echo = throughSpeaker(played, { delayMs });
    // 安靜的房間：回音扣掉多少
    const quiet = cancel(add(echo, noise(12, { seed: 2, rms: 0.0005 })), played);
    const first = db(rmsOf(echo, 0, at(1)), rmsOf(quiet.detect, 0, at(1)));
    const later = db(rmsOf(echo, at(3)), rmsOf(quiet.detect, at(3)));
    const linear = db(rmsOf(echo, at(3)), rmsOf(quiet.heard, at(3)));
    // 一般的房間（底噪 0.004）：扣掉之後剩多少、斷句有沒有句子
    const room = noise(12, { seed: 2, rms: 0.004 });
    const mic = add(echo, room);
    const { detect } = cancel(mic, played);
    t.diagnostic(`回音晚 ${delayMs} ms：安靜房間斷句用的第 1 秒少 ${first.toFixed(1)} dB、第 3 秒起少 ${later.toFixed(1)} dB，送去轉寫的第 3 秒起少 ${linear.toFixed(1)} dB；`
      + `一般房間：麥克風 RMS ${rmsOf(mic, at(3)).toFixed(4)}，斷句用的剩 ${rmsOf(detect, at(3)).toFixed(4)}（底噪 ${rmsOf(room).toFixed(4)}）；句子 ${JSON.stringify(turnsOf(detect))}`);
    assert.ok(turnsOf(mic).length > 0, '沒扣之前斷句會當成有人在講話');
    assert.ok(first >= 10 && later >= 30, `回音晚 ${delayMs} ms：第 1 秒少 ${first.toFixed(1)} dB、第 3 秒起少 ${later.toFixed(1)} dB`);
    assert.ok(linear >= 8, `送去轉寫的少 ${linear.toFixed(1)} dB`);
    assert.ok(rmsOf(detect, at(3)) <= rmsOf(room) * 1.5, `扣掉後 ${rmsOf(detect, at(3)).toFixed(4)}`);
    assert.deepEqual(turnsOf(detect), [], `回音晚 ${delayMs} ms：扣掉之後沒有句子`);
  }
});

test('回音消除：電腦沒在播，兩路都是麥克風原本的聲音，一個樣本都不差（回音消除照樣在背景跑）；電腦開始播就換成扣過的，停了 1 秒才換回來', { skip }, (t) => {
  const near = add(speech(8, { seed: 3, f0: 180, rms: 0.06 }), noise(8, { seed: 4, rms: 0.004 }));
  const quiet = cancel(near, new Float64Array(near.length));
  assert.ok(toPcm(quiet.heard).equals(toPcm(near)), '送去轉寫的跟麥克風原本的一樣');
  assert.ok(toPcm(quiet.detect).equals(toPcm(near)), '斷句用的跟麥克風原本的一樣');
  // 中間 3～5 秒電腦播了一段：播的時候（和停了之後 1 秒內）是扣過的，之後又是麥克風原本的
  const played = new Float64Array(at(8));
  played.set(speech(2, { seed: 12, f0: 120, rms: 0.15 }), at(3));
  const mic = add(near, throughSpeaker(played, {}));
  const both = cancel(mic, played);
  const same = (x, from, to) => toPcm(x.slice(at(from), at(to))).equals(toPcm(mic.slice(at(from), at(to))));
  t.diagnostic(`沒播：原樣 ${same(both.heard, 0, 3)}；播的時候原樣 ${same(both.heard, 3.1, 5)}；停了 1 秒後原樣 ${same(both.heard, 6.1, 8)}`);
  assert.ok(same(both.heard, 0, 3) && same(both.detect, 0, 3), '電腦開始播之前是原本的');
  assert.ok(!same(both.heard, 3.1, 5) && !same(both.detect, 3.1, 5), '播的時候是扣過的');
  assert.ok(same(both.heard, 6.1, 8) && same(both.detect, 6.1, 8), '停了 1 秒之後又是原本的');
});

test('回音消除：電腦一直在播（影片的人在講話）、你中間講了一句，影片跟你差不多大、比你大聲都一樣：送去轉寫的你的聲音沒有一個 0.1 秒被壓掉（被吃掉的字會掉 6 dB 以上，平均差不到 1 dB）、比電腦的聲音多大 5 dB 以上；斷句從你開口就開始（晚不到 0.3 秒）、只切出你講的那段', { skip: skip || noSay }, (t) => {
  const video = tts('Reed (中文（台灣）)', '歡迎回到我們的頻道，今天要跟大家介紹三個在家就能做的小實驗，準備的東西都很簡單，只要一個玻璃杯、一些鹽巴，還有一顆雞蛋，我們先從第一個開始。');
  const said = tts('Flo (中文（台灣）)', '幫我把明天下午的會議改到四點，順便通知小陳帶投影機。');
  const played = new Float64Array(at(16));
  played.set(scale(video, 0.15).subarray(0, played.length));
  const end = Math.min(16, 7 + said.length / RATE);
  const room = noise(16, { seed: 8, rms: 0.004 });
  const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  for (const [name, voice, loud] of [['影片跟你差不多大', 0.06, 0.04], ['影片比你大聲', 0.035, 0.05]]) {
    const near = new Float64Array(at(16));
    near.set(scale(said, voice).subarray(0, at(16) - at(7)), at(7));
    const echo = throughSpeaker(played, { rms: loud });
    const both = cancel(add(echo, near, room), played);
    // 對照：電腦照樣在播、但聲音沒進麥克風（像戴耳機），你的聲音走同一條處理（電腦沒在播時兩路是麥克風原本的聲音，不能拿來比）
    const alone = cancel(add(near, room), played);
    const left = both.heard.map((v, i) => v - alone.heard[i]); // 你講話那段扣掉之後，除了你的聲音還剩什麼（電腦的聲音）
    const before = db(rmsOf(near, at(7), at(end)), rmsOf(echo, at(7), at(end)));
    const clarity = db(rmsOf(alone.heard, at(7), at(end)), rmsOf(left, at(7), at(end)));
    const kept = keptPerWindow(both.heard, alone.heard, 7, end);
    const pressed = keptPerWindow(both.detect, alone.detect, 7, end);
    const turns = turnsOf(both.detect);
    t.diagnostic(`${name}（${(end - 7).toFixed(1)} 秒）：你的聲音比電腦的聲音大 ${before.toFixed(1)} dB → ${clarity.toFixed(1)} dB；`
      + `送去轉寫的你的聲音每 0.1 秒平均 ${mean(kept).toFixed(1)} dB、最多少 ${(-Math.min(...kept)).toFixed(1)} dB；`
      + `斷句用的平均 ${mean(pressed).toFixed(1)} dB、最多被壓 ${(-Math.min(...pressed)).toFixed(1)} dB（所以不送轉寫）；句子 ${JSON.stringify(turns)}`);
    assert.ok(clarity >= before + 5, `${name}：你的聲音比電腦的聲音大 ${clarity.toFixed(1)} dB`);
    assert.ok(kept.length >= 10 && kept.every((d) => d > -6) && Math.abs(mean(kept)) < 1, `${name}：${kept.map((d) => d.toFixed(1)).join(' ')}`);
    assert.ok(turns.length >= 1 && turns[0][0] <= 7.3 && turns.every(([start, stop]) => start >= 6.5 && stop <= end + 1), `${name}：${JSON.stringify(turns)}`);
  }
});

test('回音消除：學會的回音路徑存起來，收音重開讀回，一開始就比從頭學扣得多（第 1 秒 8 dB 以上）、斷句沒有句子；讀回後你邊看邊講，聲音照原樣、從開口就斷句；壞掉的檔不讀', { skip: skip || noSay }, (t) => {
  const video = tts('Reed (中文（台灣）)', '歡迎回到我們的頻道，今天要跟大家介紹三個在家就能做的小實驗，準備的東西都很簡單，只要一個玻璃杯、一些鹽巴，還有一顆雞蛋，我們先從第一個開始。');
  const said = scale(tts('Flo (中文（台灣）)', '幫我把明天下午的會議改到四點，順便通知小陳帶投影機。'), 0.035);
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
  const firstSec = (out) => db(rmsOf(echo, at(2), at(3)), rmsOf(out, at(2), at(3)));
  // 讀回後邊看邊講：影片開始 3 秒後開口
  const near = new Float64Array(at(14));
  near.set(said.subarray(0, at(14) - at(5)), at(5));
  const end = Math.min(14, 5 + said.length / RATE);
  const roomTalk = noise(14, { seed: 11, rms: 0.004 });
  const both = cancel(add(echo, near, roomTalk), next, { load: file });
  const alone = cancel(add(near, roomTalk), next, { load: file });
  const kept = keptPerWindow(both.heard, alone.heard, 5, end);
  const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const talkTurns = turnsOf(both.detect);
  t.diagnostic(`影片開始第 1 秒送去轉寫的扣掉：從頭學 ${firstSec(fresh.heard).toFixed(1)} dB、讀回 ${firstSec(restored.heard).toFixed(1)} dB；`
    + `只放影片時斷句切出：從頭學 ${JSON.stringify(turnsOf(fresh.detect))}、讀回 ${JSON.stringify(turnsOf(restored.detect))}；`
    + `讀回後邊看邊講：你的聲音每 0.1 秒平均 ${mean(kept).toFixed(1)} dB、最多少 ${(-Math.min(...kept)).toFixed(1)} dB，句子 ${JSON.stringify(talkTurns)}`);
  assert.ok(firstSec(restored.heard) >= 8, `讀回後第 1 秒扣掉 ${firstSec(restored.heard).toFixed(1)} dB`);
  assert.ok(firstSec(restored.heard) >= firstSec(fresh.heard) + 3, '讀回要比從頭學扣得多');
  assert.deepEqual(turnsOf(restored.detect), [], '讀回後只放影片，斷句沒有句子');
  assert.ok(kept.length >= 10 && kept.every((d) => d > -6) && Math.abs(mean(kept)) < 1, kept.map((d) => d.toFixed(1)).join(' '));
  assert.ok(talkTurns.length >= 1 && talkTurns[0][0] <= 5.3 && talkTurns.every(([start, stop]) => start >= 4.8 && stop <= end + 1), JSON.stringify(talkTurns));
  // 壞掉的檔（被截斷、不是這個格式）不讀，照舊從頭學
  writeFileSync(file, Buffer.from('JVE1not-a-real-echo-path'));
  assert.throws(() => cancel(mic, next, { load: file }), /status 4|exit code 4|Command failed/);
});
