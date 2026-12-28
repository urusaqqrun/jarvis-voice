// JarvisVoice 核心：本機斷句。Mac 小程式、CubeLV、平行沙盒都用這一份。
// 每批 24 kHz PCM16 樣本（100 ms）送進來，判斷有沒有人聲，停頓 850 ms 就切一句。
// 轉寫伺服器不斷句（gpt-live-transcribe 不支援 server VAD，gpt-transcribe 的關掉）：本機切好一句 commit 一次，每句才有自己的起訖時間。
//
// 門檻跟著最近 3 秒的底噪走：手機麥克風安靜時會把增益拉高，底噪常常就在固定門檻上下（使用者實錄 RMS 0.011～0.035），
// 一開錄就被當成在講話、整段不斷句，真的開口時那句被標成 0:00。開始一句要比底噪大 3 倍，講話中要比底噪大 2 倍才不算停。
// 底噪＝這段時間第 10 百分位的音量。聽過沒人講話時的聲音（還沒開口、沒到開口門檻的一批）就量得到；一開錄就一直有聲音、
// 分不出是人聲還是環境時，聽滿 1 秒才把聽到的當底噪，之前當作沒有底噪，只用固定門檻。
// 尖峰也算：短促的子音 RMS 不高、尖峰高，尖峰到門檻的 5 倍（沒有底噪時是 0.055）就算有人聲。
// 開口要聲音撐得住 120 ms：每 10 ms 一格，跟這一聲自己最大的那格比，掉不到 20 dB（十分之一）的算還撐著，從第一格到最後一格。
// 敲桌子、放杯子、點滑鼠一下就掉下去（使用者實錄敲桌子 80 ms），講話的母音撐得住（對、好、嗯這種一個字，正常音量約 180～280 ms，小聲約 100～200 ms）。
// 不能照批數算：80 ms 剛好跨在兩批中間時，兩批都過門檻。也不能只看過不過門檻：敲得大聲時尾音也過門檻，越大聲越長。
// 沒有人講話的聲音送去轉寫，模型會把提示裡的字當成講的話回來。只看最近 300 ms：碰一大聲之後接著講話，不會因為比那一聲小就一直不算。
// peakOverNoise（選項）：還沒開口時的尖峰門檻改成「底噪的這麼多倍」（不低於 0.055）。預設照上面（底噪 × 3 × 5＝15 倍）；
// Mac 的內建麥克風在風扇聲裡底噪約 0.009，15 倍是 0.14，比人正常講話的尖峰（0.10～0.18）還高，整句聽不到，Mac 用 9 倍
// （同時量到沒人講話時的尖峰最大約底噪的 7.5 倍）。

const NOISE_WINDOW = 30;
const NOISE_WARMUP = 10;
const NOISE_RISE_IN_TURN = 1.2;
const MIN_LEVEL = 0.011;
const PEAK_OVER_LEVEL = 5;
const START_OVER_NOISE = 3;
const CONTINUE_OVER_NOISE = 2;
const FRAME = 240; // 10 ms
const START_MS = 120;
const HOLD_RATIO = 0.1; // 掉不到 20 dB
const HOLD_WINDOW_MS = 300;
const END_SILENCE_MS = 850;
const FINISH_MIN_MS = 100;

// 一批裡過門檻的那幾格（整批的 RMS 過門檻，就一定有一格過）
function loudFrames(samples, startMs, level, peak) {
  const frames = [];
  for (let start = 0; start < samples.length; start += FRAME) {
    const end = Math.min(start + FRAME, samples.length);
    let sum = 0;
    let top = 0;
    for (let i = start; i < end; i += 1) {
      const value = Math.abs(samples[i]) / 32768;
      sum += value * value;
      if (value > top) top = value;
    }
    const rms = Math.sqrt(sum / (end - start));
    if (rms >= level || top >= peak) frames.push({ from: startMs + start / 24, to: startMs + end / 24, level: rms });
  }
  return frames;
}

export class AudioTurnDetector {
  constructor({ peakOverNoise = 0 } = {}) {
    this.peakOverNoise = peakOverNoise;
  }

  candidateStart = null;
  sound = []; // 還沒開口時，最近 300 ms 過門檻的那幾格：{ from, to, level }
  silenceMs = 0;
  activeStart = null;
  lastVoiceEnd = 0;
  lastVoiced = false; // 最近一批有沒有人聲（算「停了多久」用）
  heardQuiet = false; // 聽過沒人講話時的聲音：底噪量得到了
  shortBlips = 0; // 有聲音但不到 120 ms、沒算成一句的次數（給呼叫端記 log，自己歸零）
  missLevel = 0; // 沒在講話時、沒算成人聲的那幾批裡最大的音量與尖峰（診斷門檻是不是太高，給呼叫端記 log，自己歸零）
  missPeak = 0;
  recentLevels = [];

  get speaking() { return this.activeStart !== null; }
  // 有聲音了但還不到 120 ms，還不知道是開口還是雜音
  get starting() { return this.activeStart === null && this.candidateStart !== null; }
  // 這一聲撐了多久
  get soundMs() {
    const top = Math.max(0, ...this.sound.map((frame) => frame.level));
    const held = this.sound.filter((frame) => frame.level >= top * HOLD_RATIO);
    return held.length ? held.at(-1).to - held[0].from : 0;
  }
  // 正在講的這句從哪裡開始；沒在講是 null
  get currentStartMs() { return this.activeStart; }

  // 現在的底噪和開口門檻（RMS 與尖峰），給呼叫端記 log
  thresholds() {
    const noise = this.noiseLevel();
    const level = Math.max(MIN_LEVEL, noise * START_OVER_NOISE);
    return { noise, level, peak: this.startPeak(noise, level) };
  }

  // 還沒開口時，尖峰要多高才算有人聲
  startPeak(noise, level) {
    return this.peakOverNoise ? Math.max(MIN_LEVEL * PEAK_OVER_LEVEL, noise * this.peakOverNoise) : level * PEAK_OVER_LEVEL;
  }

  push(samples, startMs) {
    if (!samples.length) return null;
    const durationMs = samples.length / 24;
    let sum = 0;
    let peak = 0;
    for (const sample of samples) {
      const value = Math.abs(sample) / 32768;
      sum += value * value;
      if (value > peak) peak = value;
    }
    const level = Math.sqrt(sum / samples.length);
    const noise = this.noiseLevel();
    const threshold = Math.max(MIN_LEVEL, noise * (this.activeStart === null ? START_OVER_NOISE : CONTINUE_OVER_NOISE));
    const peakThreshold = this.activeStart === null ? this.startPeak(noise, threshold) : threshold * PEAK_OVER_LEVEL;
    const voiced = level >= threshold || peak >= peakThreshold;
    this.lastVoiced = voiced;
    // 講話中有人聲的那幾批不把底噪往上拉（最多記成底噪的 1.2 倍）：一直講、中間沒什麼停頓時，3 秒裡大多是自己的聲音，
    // 不壓的話底噪會被自己的聲音拉到講話的音量，門檻跟著漲，小聲一點的話被當成停頓切掉，接著講的過不了開口門檻、整段沒送去轉寫。
    // 底噪量得到就壓，每一句都一樣（開麥克風後馬上開口的那句也是）。講話中沒聲音的空檔、沒在講話時照實記，環境變吵還是跟得上；
    // 講話中環境真的變吵，底噪也會每 3 秒最多漲 1.2 倍慢慢跟上。一開就一直有聲音、底噪還量不到時照實記，聽滿 1 秒的環境聲就是底噪
    this.recentLevels.push(this.activeStart !== null && voiced && noise > 0 ? Math.min(level, noise * NOISE_RISE_IN_TURN) : level);
    if (this.recentLevels.length > NOISE_WINDOW) this.recentLevels.shift();
    if (!voiced && this.activeStart === null) {
      this.heardQuiet = true;
      if (level > this.missLevel) this.missLevel = level;
      if (peak > this.missPeak) this.missPeak = peak;
    }
    if (voiced) {
      this.silenceMs = 0;
      this.lastVoiceEnd = startMs + durationMs;
      if (this.activeStart !== null) return null;
      if (this.candidateStart === null) this.candidateStart = startMs;
      this.sound = [...this.sound, ...loudFrames(samples, startMs, threshold, peakThreshold)].filter((frame) => frame.from >= startMs + durationMs - HOLD_WINDOW_MS);
      if (this.soundMs >= START_MS) this.activeStart = this.candidateStart;
      return null;
    }
    if (this.activeStart === null) {
      this.dropCandidate();
      return null;
    }
    this.silenceMs += durationMs;
    if (this.silenceMs < END_SILENCE_MS) return null;
    return this.takeTurn();
  }

  // 收音停了、截圖分界：講到一半的那句（有聲音 100 ms 以上）也切出來
  finish() {
    if (this.activeStart === null && this.candidateStart !== null && this.soundMs >= FINISH_MIN_MS) {
      this.activeStart = this.candidateStart;
    }
    if (this.activeStart !== null) return this.takeTurn();
    // 不到門檻的尾巴也丟掉，下一句才不會沿用上一段的開始時間
    this.dropCandidate();
    this.silenceMs = 0;
    this.lastVoiceEnd = 0;
    return null;
  }

  // 沒算成一句的聲音（雜音）
  dropCandidate() {
    if (this.candidateStart !== null) this.shortBlips += 1;
    this.candidateStart = null;
    this.sound = [];
  }

  // 底噪量不到（還沒聽過沒人講話時的聲音、也還不到 1 秒）是 0，只用固定門檻
  noiseLevel() {
    if (!this.heardQuiet && this.recentLevels.length < NOISE_WARMUP) return 0;
    const sorted = [...this.recentLevels].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 10)];
  }

  takeTurn() {
    const turn = { startMs: this.activeStart, endMs: this.lastVoiceEnd };
    this.candidateStart = null;
    this.sound = [];
    this.silenceMs = 0;
    this.activeStart = null;
    this.lastVoiceEnd = 0;
    return turn;
  }
}

// 斷句加上該送出去的聲音：開口前的 0.4 秒（4 批）先留著，判定開口時一起送，句子開頭的子音才不會被切掉；
// 講話中每批照送，停頓夠久切一句。沒在講話的聲音不送。
// push／finish 回傳 { audio, turn, tentative, resumed }：audio 是這次要送出去的聲音（PCM16 的位元組，0～5 批），
// turn 是切出來的那句（沒有是 null）。
// 暫定斷句：講話中停了 tentativeMs（預設 400 ms）先報一次 tentative，呼叫端可以先把到這裡的聲音送去轉寫；
// 還沒切句又有人聲就報 resumed（先送的那份作廢），沒有就等 850 ms 照常切句，先送的那份就是這句的結果（中間只有靜音）。
// 存起來的是傳進來那批樣本本身，呼叫端每批要給新的陣列，不能重複用同一塊。
export class TurnSplitter {
  constructor({ preRollBatches = 4, tentativeMs = 400, peakOverNoise = 0 } = {}) {
    this.detector = new AudioTurnDetector({ peakOverNoise });
    this.preRoll = [];
    this.preRollBatches = preRollBatches;
    this.tentativeMs = tentativeMs;
    this.tentativeOpen = false; // 報過 tentative、還沒切句也還沒又開口
  }

  get speaking() { return this.detector.speaking; }
  get currentStartMs() { return this.detector.currentStartMs; }

  push(samples, startMs) {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    const wasSpeaking = this.detector.speaking;
    const turn = this.detector.push(samples, startMs);
    let audio = [];
    if (wasSpeaking) {
      audio = [bytes];
    } else if (this.detector.speaking) {
      audio = [...this.preRoll, bytes];
      this.preRoll = [];
    } else {
      this.preRoll.push(bytes);
      if (this.preRoll.length > this.preRollBatches) this.preRoll.shift();
    }
    let tentative = false;
    let resumed = false;
    if (turn) this.tentativeOpen = false;
    else if (this.detector.speaking && this.tentativeMs > 0) {
      if (this.tentativeOpen && this.detector.lastVoiced) {
        this.tentativeOpen = false;
        resumed = true;
      } else if (!this.tentativeOpen && this.detector.silenceMs >= this.tentativeMs) {
        this.tentativeOpen = true;
        tentative = true;
      }
    }
    return { audio, turn, tentative, resumed };
  }

  finish() {
    const turn = this.detector.finish();
    const audio = turn ? this.preRoll : [];
    this.preRoll = [];
    this.tentativeOpen = false;
    return { audio, turn, tentative: false, resumed: false };
  }
}
