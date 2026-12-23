// JarvisVoice 核心：本機斷句。Mac 小程式、CubeLV、平行驗收都用這一份。
// 每批 24 kHz PCM16 樣本（100 ms）送進來，判斷有沒有人聲，停頓 850 ms 就切一句。
// 轉寫伺服器不斷句（gpt-live-transcribe 不支援 server VAD，gpt-transcribe 的關掉）：本機切好一句 commit 一次，每句才有自己的起訖時間。
//
// 門檻跟著最近 3 秒的底噪走：手機麥克風安靜時會把增益拉高，底噪常常就在固定門檻上下（使用者實錄 RMS 0.011～0.035），
// 一開錄就被當成在講話、整段不斷句，真的開口時那句被標成 0:00。開始一句要比底噪大 3 倍，講話中要比底噪大 2 倍才不算停。
// 底噪＝這段時間第 10 百分位的音量；剛開錄還沒累積 1 秒時當作沒有底噪，只用固定門檻。
// 尖峰也算：短促的子音 RMS 不高、尖峰高，尖峰到門檻的 5 倍（沒有底噪時是 0.055）就算有人聲。
// peakOverNoise（選項）：還沒開口時的尖峰門檻改成「底噪的這麼多倍」（不低於 0.055）。預設照上面（底噪 × 3 × 5＝15 倍）；
// Mac 的內建麥克風在風扇聲裡底噪約 0.009，15 倍是 0.14，比人正常講話的尖峰（0.10～0.18）還高，整句聽不到，Mac 用 9 倍
// （同時量到沒人講話時的尖峰最大約底噪的 7.5 倍）。
// speech（選項，push 每批給一個）：語音模型（Mac 用 Silero VAD，bin/speech.mjs）判這批像不像人在講話。
// 開口要音量過門檻（離麥克風夠近）；開口之後，這批音量沒過門檻、模型說是人聲也算還在講：在吵的地方講到後面小聲下來
// （音量只有底噪的 1.5～3 倍）不會被當成停頓切掉。旁邊別人小聲講話（底噪的 1.1～1.8 倍）過不了開口門檻，不會切成一句。
// 模型分不出是誰在講，旁邊一直有人講話時句子會停不下來，所以模型撐著的那段要有人把關：
//   - 有 confirm（選項，Mac 用聲紋，見下面）：由它確認是不是使用者。
//   - 沒有 confirm：只在底噪量好之後才開口的那句算數。剛開麥克風、底噪還沒量好時什麼聲音都過得了固定門檻，
//     那句再讓模型撐著，旁邊一直有人講話就停不下來（Mac 12/23 剛開麥克風的那句拖成 19.7 秒）。
// confirm（選項，(fromMs, toMs) → true／false／null；TurnSplitter 的 confirmSpeech 給的是那段聲音）：
//   句子裡「確定是使用者」的最後一刻（sureEnd）＝音量過門檻的最後一批；之後 850 ms 內的聲音照舊算在這句（只看音量時句子也還沒結束）。
//   超過 850 ms 還靠模型撐著的那段先不算數（TurnSplitter 先扣著不交出去），從 sureEnd 起滿 2 秒問 confirm：
//   是使用者（true）就算數、sureEnd 往後移，接著聽；不是（false），這句到 sureEnd 為止，跟只看音量切出來的一樣，後面那段不交出去；
//   判斷不了（null，例如聲紋還沒學好）照沒有 confirm 的規則。不到 2 秒句子就自己停了（靜音 850 ms），那一小段照算：句尾小聲的幾個字要留著。
//   2 秒：Mac 12/23 店裡實錄，聲紋在 2 秒的片段上使用者 0.51～0.79（53 段）、旁人 95% 在 0.50 以下（335 段）；
//   1 秒的片段兩邊疊在一起（使用者 10% 在 0.40 以下、旁人 10% 在 0.39 以上），分不出來。
// 講話中模型說是人聲的那幾批跟音量過門檻的一樣，量底噪時最多記成底噪的 1.2 倍；沒在講話時照實記。
// 沒給（網頁、手機）就只看音量。

const NOISE_WINDOW = 30;
const NOISE_WARMUP = 10;
const NOISE_RISE_IN_TURN = 1.2;
const MIN_LEVEL = 0.011;
const PEAK_OVER_LEVEL = 5;
const START_OVER_NOISE = 3;
const CONTINUE_OVER_NOISE = 2;
const START_MS = 180;
const END_SILENCE_MS = 850;
const FINISH_MIN_MS = 100;
const CONFIRM_MS = 2000;

export class AudioTurnDetector {
  constructor({ peakOverNoise = 0, confirm = null } = {}) {
    this.peakOverNoise = peakOverNoise;
    this.confirm = confirm;
  }

  candidateStart = null;
  voicedMs = 0;
  silenceMs = 0;
  activeStart = null;
  lastVoiceEnd = 0;
  lastVoiced = false; // 最近一批有沒有人聲（算「停了多久」用）
  sureEnd = 0; // 這句確定是使用者講到哪裡（檔頭 confirm）；沒有 confirm 時跟 lastVoiceEnd 一樣
  rejected = false; // 這一批切出來的那句，後面靠語音模型撐著的那段被 confirm 判定不是使用者、沒算進去
  holdNoise = false; // 這句講話中不讓自己的聲音拉高底噪（開口時底噪已經量好才壓）
  shortBlips = 0; // 有聲音但不到 180 ms、沒算成一句的次數（給呼叫端記 log，自己歸零）
  quietSpeech = 0; // 講話中音量沒過門檻、語音模型說是人聲的批數（給呼叫端記 log，自己歸零）
  missLevel = 0; // 沒在講話時、沒算成人聲的那幾批裡最大的音量與尖峰（診斷門檻是不是太高，給呼叫端記 log，自己歸零）
  missPeak = 0;
  recentLevels = [];

  get speaking() { return this.activeStart !== null; }
  // 有聲音了但還不到 180 ms，還不知道是開口還是雜音
  get starting() { return this.activeStart === null && this.candidateStart !== null; }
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

  push(samples, startMs, speech) {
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
    const loud = level >= threshold || peak >= peakThreshold;
    const active = this.activeStart !== null;
    const voiced = loud || (speech === true && active && (this.holdNoise || this.confirm !== null));
    if (voiced && !loud) this.quietSpeech += 1;
    this.lastVoiced = voiced;
    this.rejected = false;
    // 講話中有人聲的那幾批不把底噪往上拉（最多記成底噪的 1.2 倍）：一直講、中間沒什麼停頓時，3 秒裡大多是自己的聲音，
    // 照原本算底噪會被自己的聲音拉高到 2 倍以上（Mac 10/25 實錄 0.012 → 0.0205），門檻跟著漲，小聲一點的話整段收不到、被切成碎片。
    // 講話中沒聲音的空檔、沒在講話時照原本記，環境變吵還是跟得上；講話中環境真的變吵，底噪也會每 3 秒最多漲 1.2 倍慢慢跟上。
    // 剛開麥克風、底噪還沒量好就開始的那句不壓（照原本跟著環境走）：不然遠處小聲的人聲會一直算在這句裡（Mac 10/25 麥克風重開後拖成 8 秒）
    this.recentLevels.push(this.activeStart !== null && this.holdNoise && voiced && noise > 0 ? Math.min(level, noise * NOISE_RISE_IN_TURN) : level);
    if (this.recentLevels.length > NOISE_WINDOW) this.recentLevels.shift();
    if (!voiced && this.activeStart === null) {
      if (level > this.missLevel) this.missLevel = level;
      if (peak > this.missPeak) this.missPeak = peak;
    }
    if (voiced) {
      if (this.candidateStart === null) this.candidateStart = startMs;
      this.voicedMs += durationMs;
      this.silenceMs = 0;
      const end = startMs + durationMs;
      this.lastVoiceEnd = end;
      if (!active) {
        if (this.voicedMs >= START_MS) {
          this.activeStart = this.candidateStart;
          this.holdNoise = noise > 0;
          this.sureEnd = end;
        }
        return null;
      }
      if (!this.confirm || (loud && startMs - this.sureEnd < END_SILENCE_MS)) this.sureEnd = end;
      else if (end - this.sureEnd >= CONFIRM_MS) return this.settle(end);
      return null;
    }
    if (this.activeStart === null) {
      if (this.voicedMs > 0) this.shortBlips += 1;
      this.candidateStart = null;
      this.voicedMs = 0;
      return null;
    }
    this.silenceMs += durationMs;
    if (this.silenceMs < END_SILENCE_MS) return null;
    return this.takeTurn();
  }

  // 收音停了、截圖分界：講到一半的那句（有聲音 100 ms 以上）也切出來
  finish() {
    if (this.activeStart === null && this.candidateStart !== null && this.voicedMs >= FINISH_MIN_MS) {
      this.activeStart = this.candidateStart;
    }
    if (this.activeStart !== null) return this.takeTurn();
    // 不到門檻的尾巴也丟掉，下一句才不會沿用上一段的開始時間
    if (this.voicedMs > 0) this.shortBlips += 1;
    this.candidateStart = null;
    this.voicedMs = 0;
    this.silenceMs = 0;
    this.lastVoiceEnd = 0;
    return null;
  }

  // 靠語音模型撐著的那段滿 2 秒：問 confirm 是不是使用者。是就接著算；不是，這句到確定是使用者的最後一刻為止
  settle(end) {
    if (this.confirm(this.sureEnd, end) ?? this.holdNoise) {
      this.sureEnd = end;
      return null;
    }
    this.lastVoiceEnd = this.sureEnd;
    this.rejected = true;
    return this.takeTurn();
  }

  noiseLevel() {
    if (this.recentLevels.length < NOISE_WARMUP) return 0;
    const sorted = [...this.recentLevels].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 10)];
  }

  takeTurn() {
    const turn = { startMs: this.activeStart, endMs: this.lastVoiceEnd };
    this.candidateStart = null;
    this.voicedMs = 0;
    this.silenceMs = 0;
    this.activeStart = null;
    this.lastVoiceEnd = 0;
    this.sureEnd = 0;
    return turn;
  }
}

// 斷句加上該送出去的聲音：開口前的 0.4 秒（4 批）先留著，判定開口時一起送，句子開頭的子音才不會被切掉；
// 講話中每批照送，停頓夠久切一句。沒在講話的聲音不送。
// push／finish 回傳 { audio, turn, tentative, resumed, rejected }：audio 是這次要送出去的聲音（PCM16 的位元組），
// turn 是切出來的那句（沒有是 null）。push 的 speech 是語音模型對這批的判斷（AudioTurnDetector 的 speech），沒有就不給。
// 暫定斷句：講話中停了 tentativeMs（預設 400 ms）先報一次 tentative，呼叫端可以先把到這裡的聲音送去轉寫；
// 還沒切句又有人聲就報 resumed（先送的那份作廢），沒有就等 850 ms 照常切句，先送的那份就是這句的結果（中間只有靜音）。
// confirmSpeech（選項，(聲音的位元組陣列, 毫秒) → true／false／null）：語音模型撐著的那段是不是使用者（AudioTurnDetector 的 confirm）。
//   還沒確認的那段先扣著不交出去；開始扣的那一刻報 tentative（只看音量的話這句就到這裡，先送去轉寫不用多等）。
//   確認是使用者、或句子自己停了：扣著的一起交出去，報 resumed。不是使用者：扣著的丟掉，切出來的那句帶 rejected，先送的那份就是結果。
//   同一句裡已經確認過一段是使用者（他在小聲講話），之後再扣著就不報 tentative：多半又是他，先送的整句會白送
//   （Mac 12/23 實錄一句 28 秒確認 8 次，每次都先送的話上傳 153 秒）。
// 存起來的是傳進來那批樣本本身，呼叫端每批要給新的陣列，不能重複用同一塊。
export class TurnSplitter {
  constructor({ preRollBatches = 4, tentativeMs = 400, peakOverNoise = 0, confirmSpeech = null } = {}) {
    this.detector = new AudioTurnDetector({
      peakOverNoise,
      confirm: confirmSpeech && ((fromMs, toMs) => confirmSpeech(this.recent.filter((b) => b.startMs >= fromMs).map((b) => b.bytes), toMs - fromMs)),
    });
    this.recent = []; // 最近 3 秒的聲音，確認時交給 confirmSpeech
    this.held = []; // 還沒確認是不是使用者、先扣著的聲音
    this.confirmedTurn = false; // 這句裡已經有一段確認過是使用者
    this.preRoll = [];
    this.preRollBatches = preRollBatches;
    this.tentativeMs = tentativeMs;
    this.tentativeOpen = false; // 報過 tentative、還沒切句也還沒又開口
  }

  get speaking() { return this.detector.speaking; }
  get currentStartMs() { return this.detector.currentStartMs; }
  // 交出去的聲音裡，這句講到哪裡（有扣著的就到確定是使用者的最後一刻）
  get heardEndMs() { return this.held.length ? this.detector.sureEnd : this.detector.lastVoiceEnd; }

  push(samples, startMs, speech) {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    const wasSpeaking = this.detector.speaking;
    if (this.detector.confirm) {
      this.recent.push({ startMs, bytes });
      while (this.recent[0].startMs < startMs - CONFIRM_MS - END_SILENCE_MS) this.recent.shift();
    }
    const turn = this.detector.push(samples, startMs, speech);
    const { rejected } = this.detector;
    const wasHolding = this.held.length > 0;
    let audio = [];
    if (rejected) {
      this.preRoll = [...this.held, bytes].slice(-this.preRollBatches);
      this.held = [];
    } else if (wasSpeaking) {
      const unsure = !turn && startMs - this.detector.sureEnd >= END_SILENCE_MS && (wasHolding || this.detector.lastVoiced);
      if (unsure) this.held.push(bytes);
      else {
        audio = [...this.held, bytes];
        this.held = [];
      }
    } else if (this.detector.speaking) {
      audio = [...this.preRoll, bytes];
      this.preRoll = [];
    } else {
      this.preRoll.push(bytes);
      if (this.preRoll.length > this.preRollBatches) this.preRoll.shift();
    }
    const holding = this.held.length > 0;
    let tentative = false;
    let resumed = false;
    if (turn) {
      resumed = this.tentativeOpen && wasHolding && !rejected;
      this.tentativeOpen = false;
      this.confirmedTurn = false;
    } else if (wasHolding && !holding) this.confirmedTurn = true;
    if (!turn && this.detector.speaking && this.tentativeMs > 0) {
      if (holding) {
        if (!this.tentativeOpen && !this.confirmedTurn) {
          this.tentativeOpen = true;
          tentative = true;
        }
      } else if (this.tentativeOpen && (wasHolding || this.detector.lastVoiced)) {
        this.tentativeOpen = false;
        resumed = true;
      } else if (!this.tentativeOpen && this.detector.silenceMs >= this.tentativeMs) {
        this.tentativeOpen = true;
        tentative = true;
      }
    }
    return { audio, turn, tentative, resumed, rejected };
  }

  finish() {
    const turn = this.detector.finish();
    const audio = turn ? [...this.held, ...this.preRoll] : [];
    const resumed = !!turn && this.tentativeOpen && this.held.length > 0;
    this.held = [];
    this.preRoll = [];
    this.tentativeOpen = false;
    this.confirmedTurn = false;
    return { audio, turn, tentative: false, resumed, rejected: false };
  }
}
