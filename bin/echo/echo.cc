// 回音消除：WebRTC 的 AudioProcessing（webrtc-audio-processing 2.1）只開回音消除（AEC3），從麥克風扣掉同一時間電腦播的聲音。
// 不降噪、不自動調音量：電腦沒在播時聲音照原樣，聲紋、斷句門檻不受影響。AEC3 自己估回音晚多少（會跟著變），不用先對得很準。
// AEC3 先用線性濾波估出麥克風裡電腦的聲音、減掉（linear output，16 kHz），再依殘留估計逐頻段壓（一般輸出）。
// 筆電喇叭邊播邊講時，電腦的聲音在麥克風裡跟人聲差不多大，壓的那一步會連人聲一起壓掉，所以轉寫只用減掉的那一路，壓過的只拿來斷句。
#include "echo.h"

#include <array>
#include <cstring>
#include <memory>
#include <optional>

#include "api/audio/audio_view.h"
#include "api/audio/echo_canceller3_config.h"
#include "api/audio/echo_control.h"
#include "api/scoped_refptr.h"
#include "common_audio/resampler/include/push_resampler.h"
#include "modules/audio_processing/aec3/echo_canceller3.h"
#include "modules/audio_processing/include/audio_processing.h"

namespace {

constexpr int kLinearFrame = 160; // AEC3 的線性輸出固定 16 kHz，一次 10 ms

// 聽寫用的 AEC3（AudioProcessing 內建的那份不能改設定）：
// - 開「線性輸出」，送去轉寫的那一路用它。
// - 壓的那一路只拿來斷句：你開口時要快一點認出是你在講話，切到講話時的壓法（AEC3 的 dominant nearend：你的聲音比底噪大 30 倍、
//   連續 12 個 4 ms 才算 → 3 倍、連續 2 個）。影片在麥克風裡比你大聲時，照預設你開口那一秒還被當成電腦的聲音壓到斷句聽不到，
//   句子開頭被切掉（模擬影片比你大 2 dB：斷句晚 1 秒開始，少了開頭一句話；改了之後跟沒放影片一樣）；電腦單獨在播時照樣壓乾淨。
class DictationAec3 : public webrtc::EchoControlFactory {
 public:
  std::unique_ptr<webrtc::EchoControl> Create(int rate, int render_channels, int capture_channels) override {
    webrtc::EchoCanceller3Config config;
    config.filter.export_linear_aec_output = true;
    config.suppressor.dominant_nearend_detection.snr_threshold = 3.f;
    config.suppressor.dominant_nearend_detection.trigger_threshold = 2;
    return std::make_unique<webrtc::EchoCanceller3>(config, std::nullopt, rate, render_channels, capture_channels);
  }
};

int16_t toS16(float v) {
  v *= 32768.f;
  return static_cast<int16_t>(v > 32767.f ? 32767.f : v < -32768.f ? -32768.f : v);
}

}  // namespace

struct JvEcho {
  rtc::scoped_refptr<webrtc::AudioProcessing> apm;
  webrtc::StreamConfig stream{JV_ECHO_RATE, 1};
  int16_t played[JV_ECHO_FRAME];
  std::array<float, kLinearFrame> linear;
  webrtc::PushResampler<float> up{kLinearFrame, JV_ECHO_FRAME, 1};
  float wide[JV_ECHO_FRAME];
};

extern "C" JvEcho *jv_echo_create(void) {
  JvEcho *st = new JvEcho();
  st->apm = webrtc::AudioProcessingBuilder().SetEchoControlFactory(std::make_unique<DictationAec3>()).Create();
  if (!st->apm) {
    delete st;
    return nullptr;
  }
  webrtc::AudioProcessing::Config config;
  config.echo_canceller.enabled = true;
  config.echo_canceller.mobile_mode = false;
  config.echo_canceller.export_linear_aec_output = true;
  st->apm->ApplyConfig(config);
  return st;
}

extern "C" void jv_echo_process(JvEcho *st, const int16_t *mic, const int16_t *played, int16_t *heard, int16_t *detect) {
  std::memcpy(st->played, played, sizeof st->played);
  st->apm->ProcessReverseStream(st->played, st->stream, st->stream, st->played);
  std::memcpy(detect, mic, sizeof st->played);
  st->apm->ProcessStream(detect, st->stream, st->stream, detect);
  st->apm->GetLinearAecOutput(rtc::ArrayView<std::array<float, kLinearFrame>>(&st->linear, 1));
  st->up.Resample(webrtc::MonoView<const float>(st->linear.data(), kLinearFrame), webrtc::MonoView<float>(st->wide, JV_ECHO_FRAME));
  for (int i = 0; i < JV_ECHO_FRAME; i++) heard[i] = toS16(st->wide[i]);
}

extern "C" void jv_echo_destroy(JvEcho *st) { delete st; }
