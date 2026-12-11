# SpeexDSP（回音消除）

收音小幫手扣掉電腦播出去的聲音用的回音消除（MDF）與殘留回音抑制（preprocess），取自 SpeexDSP 1.2.1
（https://github.com/xiph/speexdsp ，tag `SpeexDSP-1.2.1`，commit `1b28a0f`），BSD 授權，見 `COPYING`。

只放回音消除用得到的檔案，內容沒改：`libspeexdsp/` 的 `mdf.c`、`preprocess.c`、`filterbank.c`、`fftwrap.c`、`kiss_fft.c`、`kiss_fftr.c`
與它們引用的標頭，`include/speex/` 的 `speex_echo.h`、`speex_preprocess.h`、`speexdsp_types.h`。
`config.h`、`speex/speexdsp_config_types.h` 是自己寫的，取代 configure 產生的那兩個檔。
