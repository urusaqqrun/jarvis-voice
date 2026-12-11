// 測試用：讀麥克風收到的聲音和電腦播的聲音（24 kHz 單聲道 16-bit raw），跑 bin/echo 的回音消除，寫出扣掉之後的聲音，
// 最後印出學到的回音晚多少 ms
#include <stdio.h>

#include "echo.h"

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "用法：echo-run <mic.raw> <played.raw> <out.raw>\n");
    return 2;
  }
  FILE *micFile = fopen(argv[1], "rb");
  FILE *playedFile = fopen(argv[2], "rb");
  FILE *outFile = fopen(argv[3], "wb");
  JvEcho *st = jv_echo_create();
  if (!micFile || !playedFile || !outFile || !st) return 3;
  int16_t mic[JV_ECHO_FRAME], played[JV_ECHO_FRAME], out[JV_ECHO_FRAME];
  while (fread(mic, 2, JV_ECHO_FRAME, micFile) == JV_ECHO_FRAME && fread(played, 2, JV_ECHO_FRAME, playedFile) == JV_ECHO_FRAME) {
    jv_echo_process(st, mic, played, out);
    fwrite(out, 2, JV_ECHO_FRAME, outFile);
  }
  printf("%d\n", jv_echo_delay_ms(st));
  jv_echo_destroy(st);
  fclose(micFile);
  fclose(playedFile);
  fclose(outFile);
  return 0;
}
