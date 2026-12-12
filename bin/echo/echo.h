// JarvisVoice 收音小幫手的回音消除：從麥克風收到的聲音扣掉同一時間電腦播出去的聲音（WebRTC AEC3，見 echo.cc）。
// 聲音是 24 kHz 單聲道 16-bit（跟送去轉寫的一樣），一次 10 ms。played 是電腦這 10 ms 播出去的聲音，跟 mic 同一個時間點；
// 電腦播的聲音比麥克風收到它早到，晚多少（實測 10～150 ms 都行）由回音消除自己估、跟著變。
// 一次給兩路（扣下去沒有真的變小時，例如電腦沒在播、電腦的聲音沒從喇叭出來，兩路都是麥克風原本的聲音，一個樣本都不改）：
// heard  送去轉寫：麥克風減掉估出來的電腦聲音（線性濾波），你的聲音照原樣，電腦的聲音剩一點；頻寬到 8 kHz。
// detect 斷句用：再把殘留的電腦聲音壓掉，電腦單獨播時接近底噪，不會被當成有人在講話；你跟電腦同時有聲音時你的聲音也會被壓一些，所以不送轉寫。
#ifndef JV_ECHO_H
#define JV_ECHO_H

#include <stdint.h>

#define JV_ECHO_RATE 24000
#define JV_ECHO_FRAME 240

#ifdef __cplusplus
extern "C" {
#endif

typedef struct JvEcho JvEcho;

// 學會的回音路徑（聲音從喇叭到麥克風怎麼走：AEC3 的線性濾波器係數，約 7 KB，不含任何聲音）存在檔裡，一組麥克風＋喇叭一個檔。
// state_path 是這組的檔（NULL、還沒有、讀不了都從頭學）；restored 寫回有沒有讀到（可以是 NULL）。
// 從頭學時，放的聲音頻譜很尖（例如合成語音）要學好幾秒，這段電腦的聲音會漏進斷句那一路；讀到就從學會的狀態開始
JvEcho *jv_echo_create(const char *state_path, int *restored);
void jv_echo_process(JvEcho *st, const int16_t *mic, const int16_t *played, int16_t *heard, int16_t *detect);
// 學到的回音路徑存到 path（先寫暫存檔再換名）。成功回 0。跟 jv_echo_process 在同一條執行緒呼叫
int jv_echo_save(JvEcho *st, const char *path);
void jv_echo_destroy(JvEcho *st);

#ifdef __cplusplus
}
#endif

#endif
