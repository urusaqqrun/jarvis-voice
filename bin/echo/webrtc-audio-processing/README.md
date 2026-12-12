# WebRTC AudioProcessing（回音消除 AEC3）

收音小幫手扣掉電腦播出去的聲音用的回音消除，取自 webrtc-audio-processing 2.1
（https://freedesktop.org/software/pulseaudio/webrtc-audio-processing/webrtc-audio-processing-2.1.tar.xz ，
SHA-256 `ae9302824b2038d394f10213cab05312c564a038434269f11dbf68f511f9f9fe`），BSD 授權，見 `COPYING`、`webrtc/LICENSE`、`webrtc/PATENTS`
與各 third_party 目錄的授權檔。它用到的 abseil 在 `../abseil`：abseil-cpp 20240722.0
（https://github.com/abseil/abseil-cpp/releases/download/20240722.0/abseil-cpp-20240722.0.tar.gz ，
SHA-256 `f50e5ac311a81382da7fa75b97310e4b9006474f9560ac46f54a9967f07d4ae3`），Apache 2.0，見 `../abseil/LICENSE`。

改了兩處，都在 AEC3：
- 拿出、放回線性濾波器係數的介面（`EchoCanceller3`、`BlockProcessor`、`EchoRemover`、`Subtractor` 的 `GetFilter`／`SetFilter`，
  用 `AdaptiveFirFilter` 原本就有的同名函式），收音小幫手把學會的回音路徑存起來、重開時直接用。
- 拿出麥克風那一路和線性濾波輸出的能量（`EchoCanceller3`、`BlockProcessor`、`EchoRemover` 的 `TakeLinearEnergies`，
  `EchoRemoverImpl::ProcessCapture` 每格累加），收音小幫手看減掉之後有沒有真的變小，才用扣過的聲音。

兩處怎麼用見 `../echo.cc`。其他內容沒改，只放用得到的檔案：連結 AudioProcessing 實際用到的原始碼（照官方 meson 建置連結出來的那些，另加 arm64 的 NEON 版），
`webrtc/` 底下全部的標頭檔，abseil 用到的 8 個原始碼與那幾個目錄的標頭檔。要編哪些檔在 `../sources.txt`，怎麼編在 `../build.sh`。
