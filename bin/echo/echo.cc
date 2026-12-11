// 回音消除：WebRTC 的 AudioProcessing（webrtc-audio-processing 2.1）只開回音消除（AEC3），從麥克風扣掉同一時間電腦播的聲音。
// 不降噪、不自動調音量：電腦沒在播時聲音照原樣，聲紋、斷句門檻不受影響。AEC3 自己估回音晚多少（會跟著變），不用先對得很準。
#include "echo.h"

#include <cstring>

#include "api/scoped_refptr.h"
#include "modules/audio_processing/include/audio_processing.h"

struct JvEcho {
  rtc::scoped_refptr<webrtc::AudioProcessing> apm;
  webrtc::StreamConfig stream{JV_ECHO_RATE, 1};
  int16_t played[JV_ECHO_FRAME];
};

extern "C" JvEcho *jv_echo_create(void) {
  JvEcho *st = new JvEcho();
  st->apm = webrtc::AudioProcessingBuilder().Create();
  if (!st->apm) {
    delete st;
    return nullptr;
  }
  webrtc::AudioProcessing::Config config;
  config.echo_canceller.enabled = true;
  config.echo_canceller.mobile_mode = false;
  st->apm->ApplyConfig(config);
  return st;
}

extern "C" void jv_echo_process(JvEcho *st, const int16_t *mic, const int16_t *played, int16_t *out) {
  std::memcpy(st->played, played, sizeof st->played);
  st->apm->ProcessReverseStream(st->played, st->stream, st->stream, st->played);
  std::memcpy(out, mic, sizeof st->played);
  st->apm->ProcessStream(out, st->stream, st->stream, out);
}

extern "C" void jv_echo_destroy(JvEcho *st) { delete st; }
