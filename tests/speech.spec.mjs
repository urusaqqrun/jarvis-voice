// 聽有沒有人在講話（bin/speech.mjs，sherpa-onnx 跑 Silero VAD）接上斷句（core/turns.mjs）：macOS 的語音念一段話疊在環境聲上，
// 開口正常音量、講到後面小聲下來，音量過不了斷句的門檻，語音偵測聽得出還在講，整段是一句；整段都很小聲（像旁邊別人講話）不算開口。
// 要有語音偵測模型（install.sh 會裝到 ~/.voice-dictation/models/vad）和 say，沒有就跳過。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SPEECH_MODEL, createSpeechDetector } from '../bin/speech.mjs';
import { AudioTurnDetector } from '../core/turns.mjs';

const MODEL = join(homedir(), '.voice-dictation', 'models', 'vad', SPEECH_MODEL);
const skip = (process.platform !== 'darwin' && '要 macOS 的 say') || (!existsSync(MODEL) && '沒裝語音偵測模型（install.sh）');
const RATE = 24000;
const BATCH = 2400;

// macOS 內建語音念一句，轉成 24 kHz 單聲道 PCM16
function say(text) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-speech-'));
  execFileSync('/usr/bin/say', ['-v', 'Meijia', '-o', join(dir, 'say.aiff'), text]);
  execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', `LEI16@${RATE}`, '-c', '1', join(dir, 'say.aiff'), join(dir, 'say.wav')]);
  const b = readFileSync(join(dir, 'say.wav'));
  let off = 12;
  while (off < b.length - 8) {
    const id = b.toString('ascii', off, off + 4);
    const n = b.readUInt32LE(off + 4);
    if (id === 'data') return Float32Array.from(new Int16Array(b.buffer.slice(b.byteOffset + off + 8, b.byteOffset + off + 8 + n)), (x) => x / 32768);
    off += 8 + n + (n % 2);
  }
  throw new Error('say 沒產生聲音');
}

// 店裡的環境聲：固定種子的白噪音，RMS 0.008
function noise(seconds, seed = 7) {
  let x = seed;
  return Float32Array.from({ length: Math.round(seconds * RATE) }, () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return (x / 2147483648 - 0.5) * 0.008 * Math.sqrt(12);
  });
}

const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);

test('語音偵測：沒裝模型就不給，斷句只看音量', () => {
  const lines = [];
  assert.equal(createSpeechDetector({ model: join(tmpdir(), 'no-such-model.onnx'), log: (m) => lines.push(m) }), null);
  assert.match(lines[0], /沒有語音偵測模型/);
});

test('語音偵測：開口正常音量、講到後面小聲下來（人聲只有環境聲的 1.2～1.5 倍），只看音量講到一半就切掉、後面不成句；加上語音偵測整段是一句。整段都很小聲（像旁邊別人講話）照樣不算開口；只有環境聲、麥克風重開後都不算人聲', { skip }, () => {
  const voice = say('這封信讓我想起了我的初衷，我一開始想做的，就是讓一個人也可以經營一家複雜的公司，這樣的一個系統。');
  const unit = 0.008 / rms(voice); // 人聲的平均音量跟環境聲一樣大是 1 倍
  const before = 3;
  const after = 2;
  // gainAt(秒)：念到第幾秒時人聲是環境聲的幾倍
  const mix = (gainAt) => {
    const total = noise(before + voice.length / RATE + after);
    voice.forEach((v, i) => { total[before * RATE + i] += v * unit * gainAt(i / RATE); });
    return Int16Array.from(total, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));
  };
  const run = (pcm, detector) => {
    const d = new AudioTurnDetector({ peakOverNoise: 9 });
    const turns = [];
    const flags = [];
    for (let k = 0; k + BATCH <= pcm.length; k += BATCH) {
      const samples = pcm.slice(k, k + BATCH);
      const speech = detector?.push(samples);
      flags.push(speech);
      const turn = d.push(samples, k / 24, speech);
      if (turn) turns.push(turn);
    }
    return { turns, flags };
  };
  const voiceMs = [before * 1000, (before + voice.length / RATE) * 1000];
  const covered = (turns) => turns.reduce((n, t) => n + Math.max(0, Math.min(t.endMs, voiceMs[1]) - Math.max(t.startMs, voiceMs[0])), 0) / (voiceMs[1] - voiceMs[0]);

  for (const soft of [1.5, 1.2]) {
    const fading = mix((sec) => (sec < 1.5 ? 5 : soft));
    const energy = run(fading, null);
    assert.ok(covered(energy.turns) < 0.5, `只看音量（後面 ${soft} 倍），講話有 ${(covered(energy.turns) * 100).toFixed(0)}% 在句子裡`);
    const both = run(fading, createSpeechDetector({ model: MODEL }));
    assert.equal(both.turns.length, 1, JSON.stringify(both.turns));
    assert.ok(covered(both.turns) > 0.95, `加上語音偵測（後面 ${soft} 倍），講話有 ${(covered(both.turns) * 100).toFixed(0)}% 在句子裡`);
    assert.ok(both.flags.slice(0, before * 10).every((f) => !f), '開口前的環境聲不算人聲');
    assert.ok(both.flags.slice(-10).every((f) => !f), '講完 1 秒後的環境聲不算人聲');
  }

  assert.deepEqual(run(mix(() => 1.5), createSpeechDetector({ model: MODEL })).turns, [], '整段都只有環境聲的 1.5 倍：不算開口');

  const detector = createSpeechDetector({ model: MODEL });
  run(mix((sec) => (sec < 1.5 ? 5 : 1.5)), detector);
  detector.reset();
  const quiet = noise(2, 11);
  const flags = [];
  for (let k = 0; k + BATCH <= quiet.length; k += BATCH) flags.push(detector.push(Int16Array.from(quiet.subarray(k, k + BATCH), (v) => Math.round(v * 32767))));
  assert.ok(flags.every((f) => !f), '麥克風重開後只有環境聲不算人聲');
});
