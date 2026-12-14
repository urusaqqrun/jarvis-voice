// Mac 小程式聽有沒有人在講話：sherpa-onnx 跑 Silero VAD，每批麥克風聲音判一次像不像人在講話，交給斷句（core/turns.mjs 的 speech：開口之後還在講）。
// 看的是聲音像不像人聲，不看大小聲：小聲講話的音量跟店裡的環境聲差不多時也聽得出來，杯盤碰撞這種很大聲但不是人聲的不算。
// 模型沒裝（install.sh、第一次打開的設定畫面會下載）就不給，斷句只看音量。

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const SPEECH_MODEL = 'silero_vad_v5.onnx';

export function createSpeechDetector({ model, log = () => {} }) {
  if (!existsSync(model)) {
    log(`沒有語音偵測模型（${model}，重跑 install.sh 會下載），只看音量判斷有沒有人在講話`);
    return null;
  }
  let sherpa = null;
  let vad = null;
  let resampler = null;
  try {
    sherpa = require('sherpa-onnx-node');
    // 門檻 0.5、前後 0.1 秒：講話中字跟字之間的空檔不算停，判斷的反應跟斷句每批 0.1 秒差不多快
    vad = new sherpa.Vad({ sileroVad: { model, threshold: 0.5, minSilenceDuration: 0.1, minSpeechDuration: 0.1, windowSize: 512 }, sampleRate: 16000, numThreads: 1, debug: 0 }, 60);
    resampler = new sherpa.LinearResampler(24000, 16000);
  } catch (err) {
    log(`語音偵測模型載不起來，只看音量判斷有沒有人在講話：${err.message}`);
    return null;
  }
  return {
    // samples：一批 24 kHz PCM16（Int16Array）。回傳這批結束時是不是有人在講話
    push(samples) {
      vad.acceptWaveform(resampler.resample(Float32Array.from(samples, (x) => x / 32768), false));
      while (!vad.isEmpty()) vad.pop(); // 只要「現在有沒有人在講話」，切好的段落用不到
      return vad.isDetected();
    },
    // 麥克風重開：上一段的聲音不接到下一段
    reset() {
      vad.reset();
      resampler.reset();
    },
  };
}
