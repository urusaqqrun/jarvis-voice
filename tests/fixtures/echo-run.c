// 測試用：讀麥克風收到的聲音和電腦播的聲音（24 kHz 單聲道 16-bit raw），跑 bin/echo 的回音消除，寫出送去轉寫的（heard）和斷句用的（detect）
#include <stdio.h>

#include "echo.h"

int main(int argc, char **argv) {
  if (argc != 5) {
    fprintf(stderr, "用法：echo-run <mic.raw> <played.raw> <heard.raw> <detect.raw>\n");
    return 2;
  }
  FILE *micFile = fopen(argv[1], "rb");
  FILE *playedFile = fopen(argv[2], "rb");
  FILE *heardFile = fopen(argv[3], "wb");
  FILE *detectFile = fopen(argv[4], "wb");
  JvEcho *st = jv_echo_create();
  if (!micFile || !playedFile || !heardFile || !detectFile || !st) return 3;
  int16_t mic[JV_ECHO_FRAME], played[JV_ECHO_FRAME], heard[JV_ECHO_FRAME], detect[JV_ECHO_FRAME];
  while (fread(mic, 2, JV_ECHO_FRAME, micFile) == JV_ECHO_FRAME && fread(played, 2, JV_ECHO_FRAME, playedFile) == JV_ECHO_FRAME) {
    jv_echo_process(st, mic, played, heard, detect);
    fwrite(heard, 2, JV_ECHO_FRAME, heardFile);
    fwrite(detect, 2, JV_ECHO_FRAME, detectFile);
  }
  jv_echo_destroy(st);
  fclose(micFile);
  fclose(playedFile);
  fclose(heardFile);
  fclose(detectFile);
  return 0;
}
