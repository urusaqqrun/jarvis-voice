// 測試用：讀麥克風收到的聲音和電腦播的聲音（24 kHz 單聲道 16-bit raw），跑 bin/echo 的回音消除，寫出送去轉寫的（heard）和斷句用的（detect）
// --load <檔>：開始前讀回記下的回音路徑；--save <檔>：跑完把學到的回音路徑存起來
#include <stdio.h>
#include <string.h>

#include "echo.h"

int main(int argc, char **argv) {
  const char *load = NULL, *save = NULL;
  int n = 0;
  const char *files[4];
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--load") && i + 1 < argc) load = argv[++i];
    else if (!strcmp(argv[i], "--save") && i + 1 < argc) save = argv[++i];
    else if (n < 4) files[n++] = argv[i];
  }
  if (n != 4) {
    fprintf(stderr, "用法：echo-run <mic.raw> <played.raw> <heard.raw> <detect.raw> [--load 檔] [--save 檔]\n");
    return 2;
  }
  FILE *micFile = fopen(files[0], "rb");
  FILE *playedFile = fopen(files[1], "rb");
  FILE *heardFile = fopen(files[2], "wb");
  FILE *detectFile = fopen(files[3], "wb");
  int restored = 0;
  JvEcho *st = jv_echo_create(load, &restored);
  if (!micFile || !playedFile || !heardFile || !detectFile || !st) return 3;
  if (load && !restored) return 4;
  int16_t mic[JV_ECHO_FRAME], played[JV_ECHO_FRAME], heard[JV_ECHO_FRAME], detect[JV_ECHO_FRAME];
  while (fread(mic, 2, JV_ECHO_FRAME, micFile) == JV_ECHO_FRAME && fread(played, 2, JV_ECHO_FRAME, playedFile) == JV_ECHO_FRAME) {
    jv_echo_process(st, mic, played, heard, detect);
    fwrite(heard, 2, JV_ECHO_FRAME, heardFile);
    fwrite(detect, 2, JV_ECHO_FRAME, detectFile);
  }
  if (save && jv_echo_save(st, save) != 0) return 5;
  jv_echo_destroy(st);
  fclose(micFile);
  fclose(playedFile);
  fclose(heardFile);
  fclose(detectFile);
  return 0;
}
