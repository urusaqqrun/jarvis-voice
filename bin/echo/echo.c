// 回音消除：SpeexDSP 的 MDF 先用電腦播的聲音估出麥克風裡的回音扣掉，preprocess 再把扣不乾淨的殘留壓下去。
// preprocess 只拿來壓殘留回音：不降噪（noise suppress 0 dB）、不自動調音量、不去殘響，電腦沒在播時聲音照原樣，聲紋、斷句門檻不受影響。
#include "echo.h"

#include <stdlib.h>

#include "speex/speex_echo.h"
#include "speex/speex_preprocess.h"

struct JvEcho {
  SpeexEchoState *echo;
  SpeexPreprocessState *pre;
};

JvEcho *jv_echo_create(void) {
  JvEcho *st = calloc(1, sizeof *st);
  if (!st) return NULL;
  st->echo = speex_echo_state_init(JV_ECHO_FRAME, JV_ECHO_RATE * JV_ECHO_TAIL_MS / 1000);
  st->pre = speex_preprocess_state_init(JV_ECHO_FRAME, JV_ECHO_RATE);
  if (!st->echo || !st->pre) {
    jv_echo_destroy(st);
    return NULL;
  }
  spx_int32_t rate = JV_ECHO_RATE;
  spx_int32_t on = 1;
  spx_int32_t off = 0;
  spx_int32_t noSuppress = 0;
  speex_echo_ctl(st->echo, SPEEX_ECHO_SET_SAMPLING_RATE, &rate);
  speex_preprocess_ctl(st->pre, SPEEX_PREPROCESS_SET_DENOISE, &on);
  speex_preprocess_ctl(st->pre, SPEEX_PREPROCESS_SET_NOISE_SUPPRESS, &noSuppress);
  speex_preprocess_ctl(st->pre, SPEEX_PREPROCESS_SET_AGC, &off);
  speex_preprocess_ctl(st->pre, SPEEX_PREPROCESS_SET_DEREVERB, &off);
  speex_preprocess_ctl(st->pre, SPEEX_PREPROCESS_SET_VAD, &off);
  speex_preprocess_ctl(st->pre, SPEEX_PREPROCESS_SET_ECHO_STATE, st->echo);
  return st;
}

void jv_echo_process(JvEcho *st, const int16_t *mic, const int16_t *played, int16_t *out) {
  speex_echo_cancellation(st->echo, mic, played, out);
  speex_preprocess_run(st->pre, out);
}

int jv_echo_delay_ms(JvEcho *st) {
  spx_int32_t size = 0;
  speex_echo_ctl(st->echo, SPEEX_ECHO_GET_IMPULSE_RESPONSE_SIZE, &size);
  spx_int32_t *response = size > 0 ? malloc(size * sizeof *response) : NULL;
  if (!response) return -1;
  speex_echo_ctl(st->echo, SPEEX_ECHO_GET_IMPULSE_RESPONSE, response);
  int peak = 0;
  for (int i = 1; i < size; i++) {
    if (labs((long)response[i]) > labs((long)response[peak])) peak = i;
  }
  free(response);
  return peak * 1000 / JV_ECHO_RATE;
}

void jv_echo_destroy(JvEcho *st) {
  if (!st) return;
  if (st->pre) speex_preprocess_state_destroy(st->pre);
  if (st->echo) speex_echo_state_destroy(st->echo);
  free(st);
}
