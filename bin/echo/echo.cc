// 回音消除：WebRTC 的 AudioProcessing（webrtc-audio-processing 2.1）只開回音消除（AEC3），從麥克風扣掉同一時間電腦播的聲音。
// 不降噪、不自動調音量；扣下去沒有真的變小時（電腦沒在播、或電腦送出的聲音沒從喇叭出來）兩路都是麥克風原本的聲音（見 jv_echo_process），
// 聲紋、斷句不受影響。
// AEC3 自己估回音晚多少（會跟著變），不用先對得很準。
// AEC3 先用線性濾波估出麥克風裡電腦的聲音、減掉（linear output，16 kHz），再依殘留估計逐頻段壓（一般輸出）。
// 筆電喇叭邊播邊講時，電腦的聲音在麥克風裡跟人聲差不多大，壓的那一步會連人聲一起壓掉，所以轉寫只用減掉的那一路，壓過的只拿來斷句。
// 線性濾波從零開始學時，AEC3 只要減掉 3 dB 就拿它估殘留、壓得不夠；放的聲音頻譜很尖時（例如合成語音）它又常暫停學，
// 實測 Mac 喇叭第一次放這種聲音要學 10 秒，這段電腦的聲音漏進斷句那一路被當成有人在講話。所以學會的濾波器（回音路徑）存起來，
// 收音重開時讀回，一開始就扣得乾淨（實錄：第一次放聲音被當成講話 9.2 秒 → 0 秒）。
#include "echo.h"

#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "api/audio/audio_view.h"
#include "api/audio/echo_canceller3_config.h"
#include "api/audio/echo_control.h"
#include "api/scoped_refptr.h"
#include "common_audio/resampler/include/push_resampler.h"
#include "modules/audio_processing/aec3/aec3_common.h"
#include "modules/audio_processing/aec3/echo_canceller3.h"
#include "modules/audio_processing/aec3/fft_data.h"
#include "modules/audio_processing/include/audio_processing.h"

namespace {

using EchoPath = std::vector<std::vector<webrtc::FftData>>; // [分段][喇叭聲道]

constexpr int kLinearFrame = 160; // AEC3 的線性輸出固定 16 kHz，一次 10 ms
constexpr char kStateMagic[4] = {'J', 'V', 'E', '1'}; // 回音路徑檔：JVE1、分段數、每段頻點數，接著每段的實部、虛部（float）

// 讀回音路徑檔：格式對、數值正常才回傳，不然回空的（從頭學）
EchoPath ReadEchoPath(const char *path) {
  FILE *f = path ? std::fopen(path, "rb") : nullptr;
  if (!f) return {};
  char magic[4];
  uint32_t parts = 0, bins = 0;
  bool ok = std::fread(magic, 1, 4, f) == 4 && std::memcmp(magic, kStateMagic, 4) == 0 && std::fread(&parts, 4, 1, f) == 1 &&
            std::fread(&bins, 4, 1, f) == 1 && bins == webrtc::kFftLengthBy2Plus1 && parts > 0 && parts <= 64;
  EchoPath H(ok ? parts : 0, std::vector<webrtc::FftData>(1));
  for (auto &p : H) {
    ok = ok && std::fread(p[0].re.data(), sizeof(float), bins, f) == bins && std::fread(p[0].im.data(), sizeof(float), bins, f) == bins;
    for (size_t k = 0; ok && k < bins; k++) ok = std::isfinite(p[0].re[k]) && std::isfinite(p[0].im[k]);
  }
  std::fclose(f);
  return ok ? H : EchoPath{};
}

// 聽寫用的 AEC3（AudioProcessing 內建的那份不能改設定）：
// - 開「線性輸出」，送去轉寫的那一路用它。
// - 壓的那一路只拿來斷句：你開口時要快一點認出是你在講話，切到講話時的壓法（AEC3 的 dominant nearend：你的聲音比底噪大 30 倍、
//   連續 12 個 4 ms 才算 → 3 倍、連續 2 個）。影片在麥克風裡比你大聲時，照預設你開口那一秒還被當成電腦的聲音壓到斷句聽不到，
//   句子開頭被切掉（模擬影片比你大 2 dB：斷句晚 1 秒開始，少了開頭一句話；改了之後跟沒放影片一樣）；電腦單獨在播時照樣壓乾淨。
// - 讀回學會的回音路徑時不要剛開始的保守期（initial state，給從零學的濾波器用）：照樣保守的話開頭幾秒壓太重，
//   你邊看影片邊講時斷句晚開始、句首被吃（實錄：剛重開就邊看邊講，你的字平均錯 21% → 11%）。
// AudioProcessing 每次（重新）初始化都會建一個新的，created 記著現在用的那個，存回音路徑用。
class DictationAec3 : public webrtc::EchoControlFactory {
 public:
  DictationAec3(webrtc::EchoCanceller3 **created, bool restored) : created_(created), restored_(restored) {}
  std::unique_ptr<webrtc::EchoControl> Create(int rate, int render_channels, int capture_channels) override {
    webrtc::EchoCanceller3Config config;
    config.filter.export_linear_aec_output = true;
    config.suppressor.dominant_nearend_detection.snr_threshold = 3.f;
    config.suppressor.dominant_nearend_detection.trigger_threshold = 2;
    if (restored_) config.filter.initial_state_seconds = 0.f;
    auto aec3 = std::make_unique<webrtc::EchoCanceller3>(config, std::nullopt, rate, render_channels, capture_channels);
    *created_ = aec3.get();
    return aec3;
  }

 private:
  webrtc::EchoCanceller3 **created_;
  bool restored_;
};

int16_t toS16(float v) {
  v *= 32768.f;
  return static_cast<int16_t>(v > 32767.f ? 32767.f : v < -32768.f ? -32768.f : v);
}

}  // namespace

struct JvEcho {
  rtc::scoped_refptr<webrtc::AudioProcessing> apm;
  webrtc::EchoCanceller3 *aec3 = nullptr;
  webrtc::StreamConfig stream{JV_ECHO_RATE, 1};
  int16_t played[JV_ECHO_FRAME];
  int16_t cleaned[JV_ECHO_FRAME];
  std::array<float, kLinearFrame> linear;
  webrtc::PushResampler<float> up{kLinearFrame, JV_ECHO_FRAME, 1};
  float wide[JV_ECHO_FRAME];
  // 最近 1 秒每 10 ms 麥克風那一路、減掉之後的能量（AEC3 線性濾波同一個頻段的輸入、輸出），energyAt 是下一格要寫的位置
  std::array<float, 100> captureEnergy{};
  std::array<float, 100> outputEnergy{};
  int energyAt = 0;
  bool echoOut = false; // 這 10 ms 輸出扣過的兩路（不是麥克風原本的聲音）
};

namespace {

// 換成扣過的看最近 0.2 秒：減掉之後的能量小到麥克風的一半（3 dB，AEC3 自己算濾波器學會了的標準）。電腦一出聲很快就換過去
constexpr int kStartFrames = 20;
constexpr float kStartRatio = 0.5f;
// 換回麥克風原本的看最近 1 秒：減掉之後只小不到 0.2 dB（沒東西可扣），或反而變大（扣了麥克風裡沒有的聲音）。
// 電腦講話的停頓、線性濾波重新對準的那半秒不會換來換去；扣錯的聲音能量大，那幾格一來半秒內就換回去
constexpr int kStopFrames = 100;
constexpr float kStopRatio = 0.95f;

}  // namespace

extern "C" JvEcho *jv_echo_create(const char *state_path, int *restored) {
  const EchoPath H = ReadEchoPath(state_path);
  if (restored) *restored = H.empty() ? 0 : 1;
  JvEcho *st = new JvEcho();
  st->apm = webrtc::AudioProcessingBuilder().SetEchoControlFactory(std::make_unique<DictationAec3>(&st->aec3, !H.empty())).Create();
  if (!st->apm) {
    delete st;
    return nullptr;
  }
  webrtc::AudioProcessing::Config config;
  config.echo_canceller.enabled = true;
  config.echo_canceller.mobile_mode = false;
  config.echo_canceller.export_linear_aec_output = true;
  st->apm->ApplyConfig(config);
  // 先處理 10 ms 的靜音：AudioProcessing 照收音的格式（24 kHz 單聲道）初始化、建好之後一直用的那個 AEC3，
  // 讀回的回音路徑才不會在第一次處理時跟著重新初始化被換掉
  int16_t silence[JV_ECHO_FRAME] = {0};
  st->apm->ProcessReverseStream(silence, st->stream, st->stream, silence);
  st->apm->ProcessStream(silence, st->stream, st->stream, silence);
  if (!H.empty() && st->aec3) st->aec3->SetFilter(H);
  return st;
}

// 回音消除一直在跑，兩路給扣過的還是麥克風原本的聲音，看扣下去有沒有真的變小（AEC3 線性濾波同一個頻段的輸入、輸出能量）：
// 最近 0.2 秒小到一半以下才換成扣過的，最近 1 秒小不到 0.2 dB 就換回麥克風原本的聲音、一個樣本都不改。電腦沒在播時減掉的是 0，輸出跟輸入一樣大；
// 電腦送出的聲音沒從喇叭出來（靜音、戴耳機、音量轉小）時照學到的回音路徑去扣，等於把電腦的聲音反過來加進去，輸出比輸入大
// （實錄重放：你的一句話錯字 29% → 89%，蓋過去的是電腦那段聲音）。
// 扣過的聲音就算沒東西可扣也不一樣（AudioProcessing 先濾掉低頻、只到 8 kHz、晚幾毫秒），實測使用者講話的聲音少一半
// （RMS 0.0195 → 0.0099），30 句裡 21 句斷句切法變了、6 句聲紋變成不像（整句不轉寫）。換的那 10 ms 淡入淡出，不會喀一聲
extern "C" void jv_echo_process(JvEcho *st, const int16_t *mic, const int16_t *played, int16_t *heard, int16_t *detect) {
  std::memcpy(st->played, played, sizeof st->played);
  st->apm->ProcessReverseStream(st->played, st->stream, st->stream, st->played);
  std::memcpy(st->cleaned, mic, sizeof st->cleaned);
  st->apm->ProcessStream(st->cleaned, st->stream, st->stream, st->cleaned);
  st->apm->GetLinearAecOutput(rtc::ArrayView<std::array<float, kLinearFrame>>(&st->linear, 1));
  st->up.Resample(webrtc::MonoView<const float>(st->linear.data(), kLinearFrame), webrtc::MonoView<float>(st->wide, JV_ECHO_FRAME));
  float captured = 0.f, output = 0.f;
  if (st->aec3) st->aec3->TakeLinearEnergies(&captured, &output);
  const int size = static_cast<int>(st->captureEnergy.size());
  st->captureEnergy[st->energyAt] = captured;
  st->outputEnergy[st->energyAt] = output;
  st->energyAt = (st->energyAt + 1) % size;
  const bool wasEcho = st->echoOut;
  const int frames = wasEcho ? kStopFrames : kStartFrames;
  float capturedSum = 0.f, outputSum = 0.f;
  for (int k = 1; k <= frames; k++) {
    capturedSum += st->captureEnergy[(st->energyAt - k + size) % size];
    outputSum += st->outputEnergy[(st->energyAt - k + size) % size];
  }
  st->echoOut = outputSum < (wasEcho ? kStopRatio : kStartRatio) * capturedSum;
  for (int i = 0; i < JV_ECHO_FRAME; i++) {
    const float toEcho = wasEcho == st->echoOut ? (st->echoOut ? 1.f : 0.f)
                                                 : (st->echoOut ? (i + 1.f) / JV_ECHO_FRAME : 1.f - (i + 1.f) / JV_ECHO_FRAME);
    const float h = st->wide[i] * 32768.f, d = st->cleaned[i];
    heard[i] = toEcho == 0.f ? mic[i] : toS16((mic[i] + (h - mic[i]) * toEcho) / 32768.f);
    detect[i] = toEcho == 0.f ? mic[i] : toS16((mic[i] + (d - mic[i]) * toEcho) / 32768.f);
  }
}

extern "C" int jv_echo_save(JvEcho *st, const char *path) {
  if (!st->aec3) return -1;
  const EchoPath &H = st->aec3->GetFilter();
  const uint32_t parts = static_cast<uint32_t>(H.size());
  const uint32_t bins = webrtc::kFftLengthBy2Plus1;
  const std::string tmp = std::string(path) + ".tmp";
  FILE *f = std::fopen(tmp.c_str(), "wb");
  if (!f) return -1;
  bool ok = std::fwrite(kStateMagic, 1, 4, f) == 4 && std::fwrite(&parts, 4, 1, f) == 1 && std::fwrite(&bins, 4, 1, f) == 1;
  for (const auto &p : H) {
    ok = ok && std::fwrite(p[0].re.data(), sizeof(float), bins, f) == bins && std::fwrite(p[0].im.data(), sizeof(float), bins, f) == bins;
  }
  ok = std::fclose(f) == 0 && ok;
  if (!ok || std::rename(tmp.c_str(), path) != 0) {
    std::remove(tmp.c_str());
    return -1;
  }
  return 0;
}

extern "C" void jv_echo_destroy(JvEcho *st) { delete st; }
