// JarvisVoice 收音小幫手的回音消除：從麥克風收到的聲音扣掉同一時間電腦播出去的聲音。
// 聲音是 24 kHz 單聲道 16-bit（跟送去轉寫的一樣），一次 10 ms。played 是電腦這 10 ms 播出去的聲音，跟 mic 同一個時間點
// （電腦播的聲音比麥克風收到它早到；晚多少由回音消除自己學，最多 JV_ECHO_TAIL_MS）。
#ifndef JV_ECHO_H
#define JV_ECHO_H

#include <stdint.h>

#define JV_ECHO_RATE 24000
#define JV_ECHO_FRAME 240
#define JV_ECHO_TAIL_MS 200

typedef struct JvEcho JvEcho;

JvEcho *jv_echo_create(void);
void jv_echo_process(JvEcho *st, const int16_t *mic, const int16_t *played, int16_t *out);
void jv_echo_destroy(JvEcho *st);
// 電腦播的聲音晚多少 ms 到麥克風（學到的回音路徑最大的那一格）；電腦播了一陣子、學會之後才準
int jv_echo_delay_ms(JvEcho *st);

#endif
