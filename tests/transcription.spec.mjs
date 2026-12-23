// 核心的即時轉寫（core/transcription.mjs）與斷句（core/turns.mjs）：Mac 小程式、CubeLV、平行驗收共用的那一份。
// 用假的 WebSocket，不連網路。

import assert from 'node:assert/strict';
import { test, beforeEach, afterEach } from 'node:test';

const core = await import('../core/index.mjs');

class FakeSocket {
  static all = [];
  readyState = 0;
  sent = [];
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  constructor(url, init) { this.url = url; this.init = init; FakeSocket.all.push(this); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  emit(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
  drop() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '' }); }
  audioBytes() { return this.sent.filter((e) => e.type === 'input_audio_buffer.append').reduce((sum, e) => sum + Buffer.from(e.audio, 'base64').length, 0); }
  commits() { return this.sent.filter((e) => e.type === 'input_audio_buffer.commit').length; }
}

const realWebSocket = globalThis.WebSocket;
beforeEach(() => { FakeSocket.all = []; globalThis.WebSocket = FakeSocket; });
afterEach(() => { globalThis.WebSocket = realWebSocket; });

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
// 一批 100 ms 的聲音（2400 個樣本），level 0 是沒講話
const batch = (level) => new Int16Array(2400).fill(Math.round(level * 32767));

function startSpeech(connect = async () => 'wss://transcribe', extra = {}) {
  const items = new Map();
  const activity = [];
  const errors = [];
  let sample = 0;
  const origin = Date.now();
  const session = core.createSpeechTranscription({
    connect,
    recordingStartedAt: origin,
    retryBaseMs: 10,
    onItem: (item) => items.set(item.id, item),
    onActivity: (next) => activity.push(next),
    onError: (error) => errors.push(error),
    ...extra,
  });
  // 照真實時間送：第 n 批在 origin + (n+1)×100 ms 收完；offsetMs 是收音停過的時間
  let offsetMs = 0;
  const speak = (batches, level = 0.08) => {
    for (let n = 0; n < batches; n += 1) {
      session.push(batch(level), { startSample: sample, at: origin + offsetMs + (sample + 2400) / 24 });
      sample += 2400;
    }
  };
  const stall = (ms) => { offsetMs += ms; };
  return { session, items, activity, errors, speak, stall };
}

test('斷句：0:05 與 0:25 兩段話切成兩句，時間照講的時候', () => {
  const d = new core.AudioTurnDetector();
  const turns = [];
  for (let n = 0; n < 300; n += 1) {
    const ms = n * 100;
    const speaking = (ms >= 5000 && ms < 6000) || (ms >= 25000 && ms < 26500);
    const turn = d.push(batch(speaking ? 0.08 : 0.002), ms);
    if (turn) turns.push(turn);
  }
  assert.deepEqual(turns, [{ startMs: 5000, endMs: 6000 }, { startMs: 25000, endMs: 26500 }]);
});

test('斷句：手機麥克風底噪很高時，門檻跟著底噪走，第一句的時間不會變成 0:00', () => {
  // iPhone 實錄：安靜時麥克風增益拉高，底噪 RMS 0.011～0.035 一直壓在固定門檻上，偶爾敲到螢幕；48 秒才開口。
  const d = new core.AudioTurnDetector();
  const turns = [];
  for (let n = 0; n < 700; n += 1) {
    const ms = n * 100;
    let level = [0.012, 0.014, 0.013, 0.018, 0.012, 0.022, 0.013][n % 7];
    if (n % 97 === 50) level = 0.1;
    if (ms >= 48000 && ms < 58000) level = n % 5 === 2 ? 0.03 : 0.12;
    else if (ms >= 58000) level = 0.002;
    const turn = d.push(batch(level), ms);
    if (turn) turns.push(turn);
  }
  assert.deepEqual(turns.filter((t) => t.startMs >= 1000), [{ startMs: 48000, endMs: 58000 }]);
});

test('斷句：安靜的地方尖峰夠高也算人聲（短促的子音）；截圖分界不帶走不到門檻的尾巴', () => {
  const d = new core.AudioTurnDetector();
  const spiky = () => { const s = new Int16Array(2400); s[1200] = 0.3 * 32767; return s; }; // RMS 0.006，尖峰 0.3
  d.push(spiky(), 0);
  d.push(spiky(), 100);
  assert.equal(d.speaking, true);
  assert.deepEqual(d.finish(), { startMs: 0, endMs: 200 });
  d.push(new Int16Array(1200).fill(2600), 1000);
  assert.equal(d.finish(), null);
  d.push(batch(0.08), 1050);
  d.push(batch(0.08), 1150);
  assert.deepEqual(d.finish(), { startMs: 1050, endMs: 1250 });
});

test('TurnSplitter：開口前 0.4 秒一起送，沒講話的聲音不送', () => {
  const s = new core.TurnSplitter();
  for (let n = 0; n < 6; n += 1) assert.equal(s.push(batch(0), n * 100).audio.length, 0);
  assert.equal(s.push(batch(0.08), 600).audio.length, 0); // 還不到 180 ms，先留著
  const started = s.push(batch(0.08), 700);
  assert.equal(s.speaking, true);
  assert.equal(started.audio.length, 5); // 4 批預錄（含剛才那批）＋這批
  assert.equal(s.push(batch(0.08), 800).audio.length, 1);
  let turn = null;
  for (let n = 0; n < 9 && !turn; n += 1) turn = s.push(batch(0), 900 + n * 100).turn;
  assert.deepEqual(turn, { startMs: 600, endMs: 900 });
});

test('TurnSplitter 暫定斷句：停 0.4 秒先報一次 tentative，又開口報 resumed，停滿 0.85 秒照常切句', () => {
  const s = new core.TurnSplitter();
  for (let n = 0; n < 3; n += 1) s.push(batch(0.08), n * 100);
  assert.equal(s.speaking, true);
  const events = [];
  const feed = (level, count, at) => {
    for (let n = 0; n < count; n += 1) {
      const r = s.push(batch(level), at + n * 100);
      if (r.tentative) events.push(`tentative@${at + n * 100}`);
      if (r.resumed) events.push(`resumed@${at + n * 100}`);
      if (r.turn) events.push(`turn@${at + n * 100}`);
    }
  };
  feed(0, 5, 300); // 停 0.5 秒：第 4 批（400 ms）報 tentative
  feed(0.08, 2, 800); // 又開口
  feed(0, 9, 1000); // 停滿 0.85 秒切句，中間 400 ms 再報一次
  assert.deepEqual(events, ['tentative@600', 'resumed@800', 'tentative@1300', 'turn@1800']);
  // tentativeMs 0：不報
  const off = new core.TurnSplitter({ tentativeMs: 0 });
  for (let n = 0; n < 3; n += 1) off.push(batch(0.08), n * 100);
  for (let n = 0; n < 9; n += 1) assert.equal(off.push(batch(0), 300 + n * 100).tentative, false);
});

test('斷句：風扇聲裡（底噪約 0.009）正常講話的尖峰 0.10 預設聽不到，peakOverNoise 9 聽得到；沒人講話的尖峰（約 7.5 倍）兩種都不算', () => {
  // 一批 2400 個樣本：底噪是均勻的小雜訊（RMS 約 0.009），講話是同樣的雜訊上每 20 個樣本一個尖峰
  const noisy = (rms, peak = 0) => {
    const b = new Int16Array(2400);
    for (let i = 0; i < b.length; i += 1) b[i] = Math.round((i % 2 ? 1 : -1) * rms * 32767);
    if (peak) for (let i = 0; i < b.length; i += 20) b[i] = Math.round(peak * 32767);
    return b;
  };
  const run = (opts) => {
    const d = new core.AudioTurnDetector(opts);
    for (let n = 0; n < 30; n += 1) d.push(noisy(0.009), n * 100); // 3 秒底噪
    const ambient = [0.066, 0.066, 0.066].map((p, n) => (d.push(noisy(0.009, p), 3000 + n * 100), d.speaking));
    for (let n = 0; n < 3; n += 1) d.push(noisy(0.009), 3300 + n * 100);
    for (let n = 0; n < 3; n += 1) d.push(noisy(0.009, 0.1), 3600 + n * 100);
    return { ambient: ambient.some(Boolean), speech: d.speaking, peak: d.thresholds().peak };
  };
  const before = run();
  assert.equal(before.speech, false, `預設門檻 ${before.peak.toFixed(3)}`);
  const mac = run({ peakOverNoise: 9 });
  assert.equal(mac.ambient, false);
  assert.equal(mac.speech, true, `9 倍門檻 ${mac.peak.toFixed(3)}`);
  // 安靜的房間：尖峰門檻不低於 0.055
  assert.ok(Math.abs(new core.AudioTurnDetector({ peakOverNoise: 9 }).thresholds().peak - 0.055) < 1e-9);
});

test('斷句：一直講不停時，底噪不被自己的聲音拉高，後面小聲一點的話還在這句裡；講話中環境真的變吵，底噪會慢慢跟上、不會一直不斷句', () => {
  // Mac 10/25 實錄：一直講時底噪從 0.012 被自己的聲音拉到 0.0205，門檻跟著漲，句尾小聲的字被當成停頓，那句被切掉、轉寫結尾變「……」
  const level = (rms) => {
    const b = new Int16Array(2400);
    for (let i = 0; i < b.length; i += 1) b[i] = Math.round((i % 2 ? 1 : -1) * rms * 32767);
    return b;
  };
  const d = new core.AudioTurnDetector({ peakOverNoise: 9 });
  let t = 0;
  const feed = (rms, seconds) => {
    let turn = null;
    for (let n = 0; n < seconds * 10; n += 1, t += 100) turn = d.push(level(rms), t) ?? turn;
    return turn;
  };
  feed(0.011, 3); // 風扇聲
  assert.equal(feed(0.06, 5), null); // 一直講 5 秒
  assert.equal(d.speaking, true);
  assert.ok(d.noiseLevel() < 0.02, `底噪 ${d.noiseLevel().toFixed(4)}`);
  assert.equal(feed(0.035, 1.5), null, '句尾小聲一點的話還在這句裡'); // 原本底噪被拉到 0.06，講話中門檻 0.12，這 1.5 秒會被當成停頓切掉
  assert.equal(d.speaking, true);
  const ended = feed(0.011, 1);
  assert.ok(ended, '真的停了照常切句');
  // 講到一半環境變吵（例如開了吸塵器）：一直有聲音也不會永遠不斷句
  feed(0.011, 3);
  feed(0.06, 0.5);
  assert.equal(d.speaking, true);
  assert.ok(feed(0.08, 40), '底噪慢慢跟上，這句會切掉');
});

test('斷句：剛開麥克風、底噪還沒量好時就開始的那句，底噪照常跟著環境走，環境比固定門檻吵不會拖成一長句', () => {
  // Mac 10/25：麥克風重開後環境 RMS 0.012～0.02（遠處小聲的人聲）比固定門檻 0.011 大，一開就算開口；底噪要跟上，這句才會結束
  const level = (rms) => {
    const b = new Int16Array(2400);
    for (let i = 0; i < b.length; i += 1) b[i] = Math.round((i % 2 ? 1 : -1) * rms * 32767);
    return b;
  };
  const d = new core.AudioTurnDetector({ peakOverNoise: 9 });
  let turn = null;
  let t = 0;
  for (; t < 8000 && !turn; t += 100) turn = d.push(level(t % 300 ? 0.014 : 0.02), t);
  assert.ok(turn, '環境聲音不會一直算成同一句');
  assert.ok(turn.endMs - turn.startMs < 3000, `${turn.endMs - turn.startMs} ms`);
});

test('斷句：在吵的地方小聲一直講，語音模型說是人聲就還在同一句：音量只有底噪的 1.5～3 倍，只看音量會被當成停頓切掉、接著講的過不了開口門檻', () => {
  // Mac 內建麥克風在店裡的實錄，每 0.1 秒的 RMS × 10000：3 秒環境聲後開口，一直講 18 秒，後半段小聲；
  // SPEECH 是同一段聲音 Silero VAD（bin/speech.mjs）每批的判斷。最後 0.3 秒開始講下一句
  const RMS = [
    80, 90, 75, 79, 89, 80, 82, 64, 112, 75, 78, 93, 60, 90, 86, 107, 79, 66, 79, 81, 76, 77, 76, 99, 59, 64,
    56, 81, 80, 87, 178, 360, 404, 368, 265, 276, 340, 202, 295, 140, 203, 161, 182, 239, 128, 398, 254, 147, 271, 179, 158, 163,
    203, 296, 257, 212, 121, 257, 235, 217, 146, 193, 96, 165, 193, 217, 100, 179, 187, 184, 164, 188, 223, 186, 203, 148, 143, 114,
    175, 225, 193, 112, 88, 90, 101, 175, 156, 213, 243, 108, 98, 96, 80, 133, 202, 198, 133, 161, 202, 264, 255, 264, 167, 129,
    189, 130, 149, 151, 157, 122, 113, 204, 172, 137, 105, 163, 188, 196, 137, 104, 247, 99, 173, 215, 191, 181, 155, 163, 184, 186,
    164, 166, 126, 183, 163, 166, 171, 151, 181, 136, 152, 81, 175, 129, 203, 196, 179, 147, 172, 176, 180, 98, 95, 87, 105, 86,
    108, 97, 112, 194, 158, 208, 211, 169, 160, 165, 158, 179, 215, 229, 153, 157, 177, 163, 263, 233, 196, 131, 180, 172, 172, 156,
    202, 215, 188, 141, 144, 142, 174, 194, 100, 103, 235, 73, 173, 167, 177, 103, 155, 165, 180, 105, 179, 220, 228, 129, 169, 184,
    132, 103, 99, 85, 91, 91, 101, 79, 76, 87, 88, 62, 74, 69, 87, 77, 109, 168, 188,
  ];
  const SPEECH = [
    '000000000000000000000000000000000000111111111111111111111111111111111111111111111111111111100001111111111111111111',
    '11111111111111111111111111111111111111111100001111111111111111111111111111111111111111111111111111100000000000001',
  ].join('');
  const level = (rms) => {
    const b = new Int16Array(2400);
    for (let i = 0; i < b.length; i += 1) b[i] = Math.round((i % 2 ? 1 : -1) * rms * 32767);
    return b;
  };
  const split = (withSpeech) => {
    const d = new core.AudioTurnDetector({ peakOverNoise: 9 });
    const turns = [];
    RMS.forEach((v, n) => {
      const turn = d.push(level(v / 10000), n * 100, withSpeech ? SPEECH[n] === '1' : undefined);
      if (turn) turns.push(turn);
    });
    return { turns, quiet: d.quietSpeech };
  };
  assert.deepEqual(split(false).turns, [{ startMs: 3100, endMs: 10200 }], '只看音量：講到第 10 秒就切掉，後面 11 秒沒有句子');
  const both = split(true);
  assert.deepEqual(both.turns, [{ startMs: 3100, endMs: 21300 }], '開口到講完是同一句');
  assert.ok(both.quiet > 50, `音量沒過門檻、模型說是人聲的 ${both.quiet} 批`);
});

test('斷句：語音模型說是人聲但音量沒過開口門檻不算開口（旁邊別人小聲講話不切成一句）；開口之後小聲下來還在同一句；底噪還沒量好就開口的那句不看語音模型', () => {
  const level = (rms) => {
    const b = new Int16Array(2400);
    for (let i = 0; i < b.length; i += 1) b[i] = Math.round((i % 2 ? 1 : -1) * rms * 32767);
    return b;
  };
  const d = new core.AudioTurnDetector({ peakOverNoise: 9 });
  let t = 0;
  const feed = (rms, seconds, speech) => {
    let turn = null;
    for (let n = 0; n < seconds * 10; n += 1, t += 100) turn = d.push(level(rms), t, speech) ?? turn;
    return turn;
  };
  feed(0.008, 3, false); // 店裡的環境聲
  assert.equal(feed(0.011, 4, true), null); // 旁邊的人小聲講話：底噪的 1.4 倍，模型說是人聲
  assert.equal(d.speaking, false);
  assert.equal(d.starting, false);
  feed(0.04, 0.5, true); // 你開口
  assert.equal(d.speaking, true);
  assert.equal(feed(0.014, 3, true), null, '講到後面小聲下來還在同一句');
  assert.equal(d.quietSpeech, 30);
  assert.ok(feed(0.008, 1, false), '真的停了照常切句');

  // 剛開麥克風、底噪還沒量好就有聲音：那句只看音量，旁邊一直有人講話（模型說是人聲）也照常結束
  const fresh = new core.AudioTurnDetector({ peakOverNoise: 9 });
  let at = 0;
  let ended = null;
  for (let n = 0; n < 60 && !ended; n += 1, at += 100) ended = fresh.push(level(0.018), at, true);
  assert.ok(ended && ended.endMs - ended.startMs < 4000, JSON.stringify(ended));
});

test('斷句：語音模型撐著的那段要確認是使用者（confirmSpeech）：是就整段算；不是就停在講完的地方，交出去的聲音跟只看音量切的一樣；不到 2 秒自己停的照算', () => {
  const level = (rms) => {
    const b = new Int16Array(2400);
    for (let i = 0; i < b.length; i += 1) b[i] = Math.round((i % 2 ? 1 : -1) * rms * 32767);
    return b;
  };
  // script：[音量, 秒數, 語音模型的判斷]；answer(第幾次問) 是 confirmSpeech 的回答，沒給就不帶 confirmSpeech
  const run = (script, answer) => {
    const asked = [];
    const sp = new core.TurnSplitter({
      peakOverNoise: 9,
      confirmSpeech: answer && ((chunks, ms) => {
        asked.push({ ms, audioMs: chunks.reduce((s, b) => s + b.length, 0) / 48 });
        return answer(asked.length);
      }),
    });
    const events = [];
    const turns = [];
    let sentMs = 0;
    let t = 0;
    for (const [rms, seconds, speech] of script) {
      for (let n = 0; n < seconds * 10; n += 1, t += 100) {
        const r = sp.push(level(rms), t, speech);
        sentMs += r.audio.reduce((s, b) => s + b.length, 0) / 48;
        if (r.tentative) events.push(`先送@${t}`);
        if (r.resumed) events.push(`作廢@${t}`);
        if (r.turn) {
          turns.push({ ...r.turn, sentMs, rejected: r.rejected });
          sentMs = 0;
        }
      }
    }
    return { sp, asked, events, turns, leftMs: sentMs };
  };
  // 店裡 3 秒環境聲 → 你大聲講 1 秒 → 小聲 5 秒（音量是底噪的 1.75 倍，過不了講話中的門檻，語音模型說是人聲）→ 停
  const quietTalk = [[0.008, 3, false], [0.04, 1, true], [0.014, 5, true], [0.008, 1.5, false]];
  const loudOnly = run(quietTalk.map(([rms, seconds]) => [rms, seconds, undefined]));
  assert.deepEqual(loudOnly.turns, [{ startMs: 3000, endMs: 4000, sentMs: 2200, rejected: false }], '只看音量：小聲的那 5 秒收不到');

  // 確認是你：整段一句，扣著的聲音確認後一起交出去，一批都沒少
  const mine = run(quietTalk, () => true);
  assert.deepEqual(mine.turns, [{ startMs: 3000, endMs: 9000, sentMs: 7200, rejected: false }]);
  assert.deepEqual(mine.asked, [{ ms: 2000, audioMs: 2000 }, { ms: 2000, audioMs: 2000 }], '從確定是你的最後一刻起每滿 2 秒問一次，給的是那 2 秒的聲音');
  // 只看音量的話這句在 4.9 秒就結束：那一刻先送去轉寫；確認是你就作廢、接著聽。這句確認過是你在小聲講，後面再扣著就不先送了
  assert.deepEqual(mine.events, ['先送@4900', '作廢@5900']);

  // 不是你（旁邊的人接著講）：這句停在你講完的地方，交出去的聲音跟只看音量切的一模一樣，先送的那份就是結果（不作廢）
  const other = run(quietTalk, () => false);
  assert.deepEqual(other.turns, [{ startMs: 3000, endMs: 4000, sentMs: 2200, rejected: true }]);
  assert.deepEqual(other.events, ['先送@4900']);
  assert.equal(other.asked.length, 1, '句子結束後旁人繼續講不會再開口、不再問');
  assert.equal(other.leftMs, 0, '旁人的聲音沒有交出去');
  assert.equal(other.sp.held.length, 0);
  assert.equal(other.sp.speaking, false);

  // 你先小聲講了 2 秒（確認是你），旁邊的人才接著講：停在確認過的地方
  const then = run(quietTalk, (n) => n === 1);
  assert.deepEqual(then.turns, [{ startMs: 3000, endMs: 6000, sentMs: 4200, rejected: true }]);

  // 句尾小聲的 1.5 秒，不到 2 秒句子就自己停了：照算，不問
  const tail = run([[0.008, 3, false], [0.04, 1, true], [0.014, 1.5, true], [0.008, 1.5, false]], () => false);
  assert.deepEqual(tail.turns, [{ startMs: 3000, endMs: 5500, sentMs: 3700, rejected: false }]);
  assert.equal(tail.asked.length, 0);
  assert.deepEqual(tail.events, ['先送@4900', '作廢@6300'], '先送的那份少了句尾，作廢重送整句');

  // 剛開麥克風就開口（底噪還沒量好）：確認是你，小聲的部分一樣算；判斷不了（聲紋還沒學好）就照沒有 confirm 的規則，那句只看音量
  const fresh = [[0.03, 0.5, true], [0.014, 4, true], [0.004, 1.5, false]];
  assert.deepEqual(run(fresh, () => true).turns.map((x) => [x.startMs, x.endMs]), [[0, 4500]]);
  const unknown = run(fresh, () => null).turns;
  assert.deepEqual(unknown.map((x) => [x.startMs, x.endMs, x.rejected]), [[0, 1000, true]]);
  assert.deepEqual(run(fresh).turns.map((x) => [x.startMs, x.endMs]), [[0, 1000]], '沒有 confirm：同一句');
});

test('斷句：有聲音但還不到 180 ms 時是 starting（還不知道是開口還是雜音）', () => {
  const d = new core.AudioTurnDetector();
  d.push(new Int16Array(2400), 0);
  assert.equal(d.starting, false);
  d.push(batch(0.08), 100);
  assert.equal(d.starting, true);
  d.push(batch(0.08), 200);
  assert.equal(d.speaking, true);
  assert.equal(d.starting, false);
});

test('雙發：誰先成功用誰、其他的取消；一份失敗用另一份；全部失敗丟第一份的錯', async () => {
  const aborted = [];
  const call = (plan) => ({ signal, n }) => new Promise((resolve, reject) => {
    const [ms, value, fail] = plan[n];
    const timer = setTimeout(() => (fail ? reject(new Error(value)) : resolve(value)), ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); aborted.push(n); reject(new Error('aborted')); });
  });
  let n = 0;
  const wrap = (fn) => (args) => fn({ ...args, n: n++ });
  assert.equal(await core.hedge(wrap(call([[200, '慢'], [10, '快']])), 2)({}), '快');
  assert.deepEqual(aborted, [0]);
  n = 0;
  assert.equal(await core.hedge(wrap(call([[5, 'boom', true], [30, '另一份']])), 2)({}), '另一份');
  n = 0;
  await assert.rejects(core.hedge(wrap(call([[5, '第一份壞了', true], [10, '第二份也壞了', true]])), 2)({}), /第一份壞了/);
  const plain = async () => 'x';
  assert.equal(core.hedge(plain, 1), plain);
});

test('雙發：沒有 AbortSignal.any（iOS 17.4 以前的 WebView）也照樣跑，外面取消時兩份都取消', async () => {
  const any = AbortSignal.any;
  AbortSignal.any = undefined;
  try {
    const aborted = [];
    let n = 0;
    const call = ({ signal }) => {
      const i = n++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(`第 ${i} 份`), i === 0 ? 50 : 10);
        signal.addEventListener('abort', () => { clearTimeout(timer); aborted.push(i); reject(new Error('aborted')); });
      });
    };
    assert.equal(await core.hedge(call, 2)({ signal: new AbortController().signal }), '第 1 份');
    assert.deepEqual(aborted, [0]);
    aborted.length = 0;
    n = 0;
    const outer = new AbortController();
    const pending = core.hedge(call, 2)({ signal: outer.signal });
    outer.abort();
    await assert.rejects(pending, /aborted/);
    assert.deepEqual(aborted.sort(), [0, 1]);
  } finally {
    AbortSignal.any = any;
  }
});

test('即時轉寫：連線斷在一句話中間，重連後把還沒轉的聲音補送，舊連線的半句收掉不重複', async () => {
  let urls = 0;
  const { session, items, errors, speak } = startSpeech(async () => `wss://transcribe/${++urls}`);
  await tick();
  const first = FakeSocket.all[0];
  first.open();
  speak(5);
  await tick(300);
  const sentBeforeDrop = first.audioBytes();
  assert.ok(sentBeforeDrop > 0);
  first.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'old', delta: '這裡的' });
  first.drop();
  await tick(40);
  const second = FakeSocket.all[1];
  assert.equal(second.url, 'wss://transcribe/2');
  second.open();
  assert.equal(second.audioBytes(), sentBeforeDrop);
  assert.deepEqual({ text: items.get('old').text, final: items.get('old').final }, { text: '', final: true });

  const boundary = session.checkpoint();
  await tick();
  assert.equal(second.commits(), 1);
  second.emit({ type: 'input_audio_buffer.committed', item_id: 'new' });
  second.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'new', transcript: '這裡的標題太長了' });
  assert.ok(await boundary > 0);
  assert.equal(items.get('new').text, '這裡的標題太長了');
  assert.deepEqual(errors, []);
  session.close();
});

test('即時轉寫：送出 commit 後連線斷了、字沒回來，重連時那句再送一次', async () => {
  const { session, items, errors, speak } = startSpeech();
  await tick();
  FakeSocket.all[0].open();
  speak(5);
  const boundary = session.checkpoint();
  await tick();
  assert.equal(FakeSocket.all[0].commits(), 1);
  FakeSocket.all[0].drop();
  await tick(40);
  const second = FakeSocket.all[1];
  second.open();
  assert.equal(second.commits(), 1);
  second.emit({ type: 'input_audio_buffer.committed', item_id: 'again' });
  second.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'again', transcript: '確認按鈕的位置不對' });
  assert.ok(await boundary > 0);
  assert.equal(items.get('again').text, '確認按鈕的位置不對');
  assert.deepEqual(errors, []);
  session.close();
});

test('即時轉寫：空的 commit、一句轉不出來，都照常往下轉', async () => {
  const { session, errors, speak } = startSpeech();
  await tick();
  const socket = FakeSocket.all[0];
  socket.open();
  speak(5);
  const first = session.checkpoint();
  await tick();
  socket.emit({ type: 'error', error: { code: 'input_audio_buffer_commit_empty', message: 'buffer too small' } });
  assert.ok(await first > 0);
  speak(5);
  const second = session.checkpoint();
  await tick();
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'bad' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'bad', error: { message: 'could not transcribe' } });
  assert.ok(await second > 0);
  assert.equal(FakeSocket.all.length, 1);
  assert.deepEqual(errors, []);
  session.close();
});

test('即時轉寫：收音停過 20 秒，之後那句的時間照真的講的時候，不會被算早', async () => {
  const { session, items, speak, stall } = startSpeech();
  await tick();
  const socket = FakeSocket.all[0];
  socket.open();
  speak(3, 0);
  stall(20_000);
  speak(5);
  const boundary = session.checkpoint();
  await tick();
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'late' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'late', transcript: '這個按鈕按了沒反應' });
  assert.ok(await boundary > 20_000);
  assert.ok(items.get('late').startMs >= 19_800);
  session.close();
});

test('即時轉寫：講話中是 hearing，句子送出還沒回字是 recognizing，都拿到是 idle', async () => {
  const { session, activity, speak } = startSpeech();
  await tick();
  const socket = FakeSocket.all[0];
  socket.open();
  speak(1, 0);
  assert.deepEqual(activity, []);
  speak(3);
  assert.deepEqual(activity, ['hearing']);
  speak(9, 0); // 停頓 0.9 秒斷句：送出這句，在等字
  assert.equal(socket.commits(), 1);
  assert.deepEqual(activity, ['hearing', 'recognizing']);
  speak(3); // 上一句還在辨識時又開口：先顯示收到聲音
  assert.equal(activity.at(-1), 'hearing');
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'one' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'one', transcript: '第一句' });
  assert.equal(activity.at(-1), 'hearing');
  const done = session.finish();
  await tick();
  assert.equal(activity.at(-1), 'recognizing');
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'two' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'two', transcript: '第二句' });
  // 中文句子接起來不多空格
  assert.equal(await done, '第一句第二句');
  assert.equal(activity.at(-1), 'idle');
});

test('即時轉寫：句子接起來時中文直接接，英文與中文交界空一格', async () => {
  const transcripts = [];
  const { session, speak } = startSpeech(async () => 'wss://transcribe', { onTranscript: (t) => transcripts.push(t) });
  await tick();
  const socket = FakeSocket.all[0];
  socket.open();
  for (const [id, text] of [['a', '帶筆電。'], ['b', '這個問題是 deploy'], ['c', '之後才出現的']]) {
    speak(5);
    const boundary = session.checkpoint();
    await tick();
    socket.emit({ type: 'input_audio_buffer.committed', item_id: id });
    socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text });
    await boundary;
  }
  assert.equal(transcripts.at(-1), '帶筆電。這個問題是 deploy 之後才出現的');
  session.close();
});

test('即時轉寫：連不上就重試，連續失敗才放棄，而且只報一次', async () => {
  let calls = 0;
  const { errors, session } = startSpeech(async () => { calls += 1; throw new Error('offline'); });
  await tick(10 + 20 + 40 + 80 + 100);
  assert.equal(calls, 1 + core.MAX_RECONNECTS);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'offline');
  session.close();
});

test('即時轉寫：key 錯這種重試也沒用的錯，直接放棄', async () => {
  let calls = 0;
  const { errors, session } = startSpeech(async () => { calls += 1; throw core.permanentError('沒有 key'); });
  await tick(50);
  assert.equal(calls, 1);
  assert.equal(errors[0].message, '沒有 key');
  session.close();
});

test('即時轉寫（Mac 小程式）：有聲音才連線；帶 header 與 session 設定；一句一句交出字；安靜夠久先關、再開口再連', async () => {
  const finals = [];
  const t = core.createTranscriber({
    connect: async () => ({ url: 'wss://openai', headers: { Authorization: 'Bearer sk-test' }, sessionUpdate: { type: 'session.update' } }),
    lazy: true,
    onFinal: (text) => finals.push(text),
  });
  await tick();
  assert.equal(FakeSocket.all.length, 0);
  t.append(new Uint8Array(4800));
  t.commit({ startMs: 0, endMs: 100 });
  await tick();
  const socket = FakeSocket.all[0];
  assert.deepEqual(socket.init, { headers: { Authorization: 'Bearer sk-test' } });
  socket.open();
  assert.equal(socket.sent[0].type, 'session.update');
  assert.equal(socket.audioBytes(), 4800);
  assert.equal(socket.commits(), 1);
  assert.equal(t.busy(), true);
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'a' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: '你好，世界' });
  assert.deepEqual(finals, ['你好，世界']);
  assert.equal(t.busy(), false);
  t.idle({ active: true, quietForMs: 120_000 });
  assert.equal(socket.readyState, 1); // 還在收音的 app：不關
  t.idle({ active: false, quietForMs: 120_000 });
  assert.equal(socket.readyState, 3);
  t.append(new Uint8Array(4800));
  t.flush();
  await tick();
  assert.equal(FakeSocket.all.length, 2);
  t.close();
});

// 提早轉寫（earlyTranscribe）：講 1 秒、停 0.5 秒、再講 0.5 秒、停 1 秒。不提早是一句；停 0.4 秒就先 commit
const pauseThenResume = (speak) => { speak(10); speak(5, 0); speak(5); speak(10, 0); };
const sentAudio = (socket) => socket.sent.filter((e) => e.type === 'input_audio_buffer.append' || e.type === 'input_audio_buffer.commit');

test('提早轉寫預設關：停 0.5 秒不切，整段一句', async () => {
  const { session, speak } = startSpeech();
  await tick();
  const socket = FakeSocket.all[0];
  socket.open();
  pauseThenResume(speak);
  assert.equal(socket.commits(), 1);
  session.close();
});

test('提早轉寫 split：停 0.4 秒先 commit，又開口的是新的一句；聲音不重送，句尾的靜音不送', async () => {
  const off = startSpeech();
  await tick();
  FakeSocket.all[0].open();
  pauseThenResume(off.speak);
  await tick(260);
  const baseline = FakeSocket.all[0].audioBytes();
  off.session.close();

  FakeSocket.all = [];
  const transcripts = [];
  const { session, items, speak } = startSpeech(async () => 'wss://transcribe', { earlyTranscribe: 'split', onTranscript: (t) => transcripts.push(t) });
  await tick();
  const socket = FakeSocket.all[0];
  socket.open();
  speak(10);
  speak(4, 0);
  assert.equal(socket.commits(), 1); // 停 0.4 秒：先 commit
  speak(1, 0);
  speak(5);
  speak(10, 0);
  await tick(260);
  assert.equal(socket.commits(), 2); // 又開口那段在它自己停 0.4 秒時 commit，0.85 秒斷句時不再 commit
  // 少送的是第二段停 0.4 秒以後的靜音（5 批，含斷句那批）；第一段後面的停頓跟著第二段送
  assert.equal(socket.audioBytes(), baseline - 5 * 4800);
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'a' });
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'b' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: '我覺得可以，' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'b', transcript: '但是預算要再算。' });
  assert.equal(await session.finish(), '我覺得可以，但是預算要再算。');
  assert.ok(items.get('b').startMs > items.get('a').startMs + 1000); // 第二段的時間從又開口算
});

test('提早轉寫 resend：又開口時先送的那份作廢、整句從頭重送，字跟不提早一樣只有一句', async () => {
  const transcripts = [];
  const logs = [];
  const { session, items, speak } = startSpeech(async () => 'wss://transcribe', { earlyTranscribe: 'resend', onTranscript: (t) => transcripts.push(t), log: (m) => logs.push(m) });
  await tick();
  const socket = FakeSocket.all[0];
  socket.open();
  speak(10);
  speak(4, 0);
  assert.equal(socket.commits(), 1);
  const firstPiece = socket.audioBytes();
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'early' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'early', delta: '我覺得可以' });
  speak(1, 0);
  speak(5); // 又開口：作廢、重送
  assert.ok(logs.some((m) => /early commit discarded, resent/.test(m)));
  // 作廢那句的字不算進全文，但畫面上先留著，等重送那句有字才換掉
  assert.equal(transcripts.at(-1), '我覺得可以');
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'early', transcript: '我覺得可以。' });
  assert.equal(transcripts.at(-1), '我覺得可以。');
  assert.equal(items.get('early').text, '');
  speak(10, 0);
  await tick(260);
  assert.equal(socket.commits(), 2);
  // 兩次 commit 之間送的是整句從頭：先送過的 14 批（10 批講話＋停 4 批）再送一次，加上第 5 批停頓、又開口的 5 批、停 0.4 秒的 4 批
  const ops = sentAudio(socket);
  const lastCommit = ops.findLastIndex((e) => e.type === 'input_audio_buffer.commit');
  const firstCommit = ops.findIndex((e) => e.type === 'input_audio_buffer.commit');
  const resent = ops.slice(firstCommit + 1, lastCommit).reduce((sum, e) => sum + Buffer.from(e.audio, 'base64').length, 0);
  assert.equal(resent, firstPiece + (1 + 5 + 4) * 4800);
  socket.emit({ type: 'input_audio_buffer.committed', item_id: 'whole' });
  socket.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'whole', delta: '我覺得可以，' });
  assert.equal(transcripts.at(-1), '我覺得可以，'); // 重送那句一出字，作廢那句就不顯示
  socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'whole', transcript: '我覺得可以，但是預算要再算。' });
  assert.equal(transcripts.at(-1), '我覺得可以，但是預算要再算。');
  assert.equal(await session.finish(), '我覺得可以，但是預算要再算。');
});

test('提早轉寫：停 0.4 秒先送後就按停止，不再 commit，直接等先送的那份', async () => {
  for (const mode of ['split', 'resend']) {
    FakeSocket.all = [];
    const { session, speak } = startSpeech(async () => 'wss://transcribe', { earlyTranscribe: mode });
    await tick();
    const socket = FakeSocket.all[0];
    socket.open();
    speak(10);
    speak(6, 0);
    const done = session.finish();
    await tick();
    assert.equal(socket.commits(), 1, mode);
    socket.emit({ type: 'input_audio_buffer.committed', item_id: 'x' });
    socket.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'x', transcript: '好' });
    assert.equal(await done, '好', mode);
  }
});

test('提早轉寫 resend：作廢的句子 commit 還沒確認就作廢，回來的字也不算；斷線重連不會把它算回來', async () => {
  const { session, speak } = startSpeech(async () => 'wss://transcribe', { earlyTranscribe: 'resend' });
  await tick();
  const first = FakeSocket.all[0];
  first.open();
  speak(10);
  speak(4, 0);
  speak(3); // 先送的那份還沒 committed 就又開口
  speak(10, 0);
  await tick(260);
  assert.equal(first.commits(), 2);
  first.drop();
  await tick(20);
  const second = FakeSocket.all[1];
  second.open();
  await tick();
  // 重連後照原順序補送：作廢那句的 commit 也在裡面
  assert.equal(second.commits(), 2);
  second.emit({ type: 'input_audio_buffer.committed', item_id: 'dropped' });
  second.emit({ type: 'input_audio_buffer.committed', item_id: 'kept' });
  second.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'dropped', transcript: '我覺得' });
  second.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'kept', transcript: '我覺得可以' });
  assert.equal(await session.finish(), '我覺得可以');
});
