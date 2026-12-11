// JarvisVoice 收音小幫手：收預設麥克風，扣掉電腦正在播的聲音，轉成 24 kHz 單聲道 16-bit，原始 PCM 一直寫到 stdout（跟 ffmpeg -f s16le 一樣）。
// 取代 ffmpeg 的 avfoundation：10/25 在 Mac（M4 Max、內建麥克風）實測 ffmpeg 8.1（x86_64）、5.1（arm64）都一樣，
// 10 秒只交出 8.9 秒聲音，約一成在收音那一層就掉了（講話中間少一截、句尾變「……」，log 裡卻什麼都沒有）。
// 電腦播的聲音：macOS 14.2 起用 Core Audio 的 process tap 拿整台電腦正在播的聲音（第一次會問「錄製系統聲音」的權限），
// 跟麥克風放進同一個私有的 aggregate device，同一個 IO 週期一起交來、同一個時鐘，每 10 ms 用 bin/echo 從麥克風的聲音扣掉
// （喇叭的聲音被麥克風收到，就不會被當成有人在講話）。拿不到（系統太舊、建不起來）就照原樣送麥克風的聲音；
// 沒給權限時拿到的是 0，什麼都不扣。電腦播完一段在 stderr 寫一行這段扣掉多少、回音晚多少，listen.mjs 記進 log。
// 用 bin/build-mic-capture.sh 編（listen.mjs 第一次用時編到 <狀態資料夾>/bin/mic-capture）；沒有 swiftc 或開不起來就照舊用 ffmpeg。
// 麥克風裝置換了（插耳機、藍牙）、取樣率變了就結束，listen.mjs 會重開；stdout 關了（listen 不要了）也結束。
// 寫 stdout 排在另一條佇列，不在收音的 callback 裡寫：listen.mjs 卡住沒在讀（電腦很忙）時寫會卡住，卡在 callback 裡
// 就丟聲音（11/08 listen.mjs 卡 6.4 秒，16.6 秒只收到 10.2 秒）；排著等它回神一口氣讀走，聲音晚到但不會少。

import AVFoundation
import CoreAudio
import Foundation

signal(SIGPIPE, SIG_IGN)

func say(_ message: String) {
  FileHandle.standardError.write("\(message)\n".data(using: .utf8)!)
}

func fail(_ message: String, _ code: Int32) -> Never {
  say(message)
  exit(code)
}

// ---- Core Audio 屬性 ----

func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func property<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T) -> T? {
  var addr = address(selector)
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  let status = withUnsafeMutableBytes(of: &value) { AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0.baseAddress!) }
  return status == noErr ? value : nil
}

func deviceUID(_ device: AudioObjectID) -> String? {
  var addr = address(kAudioDevicePropertyDeviceUID)
  var value: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &value) == noErr, let value else { return nil }
  return value.takeRetainedValue() as String
}

// 裝置收音那邊每個 stream 的格式：IO 週期一個 stream 交一塊 buffer（不交錯的一個聲道一塊）
func inputStreams(_ device: AudioObjectID) -> [AudioStreamBasicDescription] {
  var addr = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(device, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
  var ids = [AudioStreamID](repeating: 0, count: Int(size) / MemoryLayout<AudioStreamID>.size)
  guard AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &ids) == noErr else { return [] }
  return ids.compactMap { property($0, kAudioStreamPropertyVirtualFormat, AudioStreamBasicDescription()) }
}

// ---- 轉成 24 kHz 16-bit ----

// 一次餵一塊，之後回 noDataNow（不是 endOfStream）：轉換器留著重新取樣的狀態，塊跟塊之間接得起來
final class Resampler {
  static let capacity: AVAudioFrameCount = 16384
  let input: AVAudioPCMBuffer
  private let output: AVAudioPCMBuffer
  private let converter: AVAudioConverter

  init(rate: Double) {
    let from = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)!
    let to = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(JV_ECHO_RATE), channels: 1, interleaved: true)!
    guard let converter = AVAudioConverter(from: from, to: to) else { fail("轉不了麥克風的格式：\(rate) Hz", 3) }
    self.converter = converter
    input = AVAudioPCMBuffer(pcmFormat: from, frameCapacity: Resampler.capacity)!
    output = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: AVAudioFrameCount(Double(Resampler.capacity) * Double(JV_ECHO_RATE) / rate) + 64)!
  }

  // input 前 count 個樣本轉好接到 fifo 後面
  func convert(_ count: Int, into fifo: inout [Int16]) {
    input.frameLength = AVAudioFrameCount(count)
    var fed = false
    var error: NSError?
    converter.convert(to: output, error: &error) { _, status in
      if fed { status.pointee = .noDataNow; return nil }
      fed = true
      status.pointee = .haveData
      return self.input
    }
    if error != nil || output.frameLength == 0 { return }
    fifo.append(contentsOf: UnsafeBufferPointer(start: output.int16ChannelData![0], count: Int(output.frameLength)))
  }
}

// ---- 電腦播完一段就記一行：播多久、麥克風收到多大、扣掉後剩多大（跟電腦沒在播時的底噪比）、回音晚多少 ----

final class EchoReport {
  private var samples = 0
  private var window = (mic: 0.0, played: 0.0, out: 0.0) // 這 0.1 秒的平方和
  private var playing = (windows: 0, mic: 0.0, out: 0.0) // 這段電腦在播的時候：幾個 0.1 秒、平方和
  private var stoppedFor = 0 // 電腦停了幾個 0.1 秒
  private var floors: [Double] = [] // 電腦沒在播時，最近 100 個 0.1 秒扣掉後的音量（取第 10 百分位當底噪）

  func add(mic: UnsafePointer<Int16>, played: UnsafePointer<Int16>, out: UnsafePointer<Int16>, count: Int, delayMs: () -> Int32) {
    for i in 0..<count {
      let m = Double(mic[i]) / 32768
      let p = Double(played[i]) / 32768
      let o = Double(out[i]) / 32768
      window.mic += m * m
      window.played += p * p
      window.out += o * o
    }
    samples += count
    let size = Int(JV_ECHO_RATE) / 10
    if samples < size { return }
    if (window.played / Double(samples)).squareRoot() >= 0.003 {
      playing = (playing.windows + 1, playing.mic + window.mic, playing.out + window.out)
      stoppedFor = 0
    } else {
      floors.append((window.out / Double(samples)).squareRoot())
      if floors.count > 100 { floors.removeFirst() }
      if playing.windows > 0 {
        stoppedFor += 1
        // 停了 2 秒算這段播完
        if stoppedFor >= 20 {
          let total = Double(playing.windows * size)
          let floor = floors.sorted()[floors.count / 10]
          say(String(format: "電腦播了 %.1f 秒：麥克風收到 RMS %.4f，扣掉後 %.4f（電腦沒在播時 %.4f），回音晚 %d ms",
                     Double(playing.windows) / 10, (playing.mic / total).squareRoot(), (playing.out / total).squareRoot(), floor, delayMs()))
          playing = (0, 0, 0)
          stoppedFor = 0
        }
      }
    }
    samples = 0
    window = (0, 0, 0)
  }
}

// ---- 收音裝置：麥克風（＋電腦播的聲音）----

let system = AudioObjectID(kAudioObjectSystemObject)
guard let mic = property(system, kAudioHardwarePropertyDefaultInputDevice, AudioObjectID(kAudioObjectUnknown)),
      mic != kAudioObjectUnknown, let micUID = deviceUID(mic) else { fail("麥克風開不起來（沒有輸入裝置）", 2) }
let micStreamCount = inputStreams(mic).count
if micStreamCount == 0 { fail("麥克風開不起來（這個裝置不能收音）", 2) }

var tap = AudioObjectID(kAudioObjectUnknown)
var tapUID: String?
var withoutTap = "要 macOS 14.2 以上"
if #available(macOS 14.2, *) {
  let description = CATapDescription(monoGlobalTapButExcludeProcesses: [])
  description.uuid = UUID()
  description.name = "JarvisVoice"
  description.isPrivate = true
  description.muteBehavior = .unmuted
  let status = AudioHardwareCreateProcessTap(description, &tap)
  if status == noErr { tapUID = description.uuid.uuidString } else { withoutTap = "拿不到電腦播的聲音（\(status)）" }
}

func makeDevice(tap tapUID: String?) -> AudioObjectID? {
  var description: [String: Any] = [
    kAudioAggregateDeviceNameKey: "JarvisVoice",
    kAudioAggregateDeviceUIDKey: "com.urusa.voice-dictation.capture.\(UUID().uuidString)",
    kAudioAggregateDeviceMainSubDeviceKey: micUID,
    kAudioAggregateDeviceIsPrivateKey: true,
    kAudioAggregateDeviceIsStackedKey: false,
    kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: micUID]],
  ]
  if let tapUID {
    // 電腦播的聲音跟著麥克風的時鐘走
    description[kAudioAggregateDeviceTapListKey] = [[kAudioSubTapUIDKey: tapUID, kAudioSubTapDriftCompensationKey: true]]
    description[kAudioAggregateDeviceTapAutoStartKey] = true
  }
  var device = AudioObjectID(kAudioObjectUnknown)
  return AudioHardwareCreateAggregateDevice(description as CFDictionary, &device) == noErr ? device : nil
}

var device = AudioObjectID(kAudioObjectUnknown)
if let tapUID, let made = makeDevice(tap: tapUID) {
  device = made
} else {
  if tapUID != nil {
    withoutTap = "電腦播的聲音放不進收音裝置"
    tapUID = nil
  }
  guard let made = makeDevice(tap: nil) else { fail("麥克風開不起來（建不起收音裝置）", 3) }
  device = made
}
// 結束時拆掉（私有的裝置、tap 這支程式被砍掉時系統也會收）
atexit {
  if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device) }
  if #available(macOS 14.2, *), tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
}

// 收音裝置交來的 buffer：前面是麥克風的 stream，電腦播的聲音在後面；都是 32-bit 浮點
let streams = inputStreams(device)
guard streams.count >= micStreamCount,
      streams.allSatisfy({ $0.mFormatID == kAudioFormatLinearPCM && $0.mFormatFlags & kAudioFormatFlagIsFloat != 0 && $0.mBitsPerChannel == 32 }) else {
  fail("麥克風開不起來（收音格式不是 32-bit 浮點）", 3)
}
let hasTap = tapUID != nil && streams.count > micStreamCount
struct Part { let played: Bool; let channels: Int }
var parts: [Part] = []
for (index, stream) in streams.enumerated() {
  let played = index >= micStreamCount
  if stream.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0 {
    parts += Array(repeating: Part(played: played, channels: 1), count: Int(stream.mChannelsPerFrame))
  } else {
    parts.append(Part(played: played, channels: Int(stream.mChannelsPerFrame)))
  }
}
let micChannels = parts.filter { !$0.played }.reduce(0) { $0 + $1.channels }
let playedChannels = parts.filter { $0.played }.reduce(0) { $0 + $1.channels }
// 收音裝置一個 IO 週期所有 stream 都是同一個取樣率（電腦播的聲音照麥克風的時鐘重新取樣過）
let rate = property(device, kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? streams[0].mSampleRate
let micResampler = Resampler(rate: rate)
let playedResampler = hasTap ? Resampler(rate: rate) : nil

// ---- 每 10 ms 扣一次，滿 0.1 秒寫出去 ----

let frame = Int(JV_ECHO_FRAME)
let echo = hasTap ? jv_echo_create() : nil
let report = EchoReport()
var micFifo: [Int16] = []
var playedFifo: [Int16] = []
var pending: [Int16] = []
var cleaned = [Int16](repeating: 0, count: frame)
let out = FileHandle.standardOutput
let writer = DispatchQueue(label: "jarvis-voice.mic-capture.write")

func take(_ buffers: UnsafeMutableAudioBufferListPointer) {
  guard buffers.count == parts.count else { return }
  let frames = Int(buffers[0].mDataByteSize) / 4 / parts[0].channels
  if frames == 0 || frames > Int(Resampler.capacity) { return }
  // 各自混成單聲道
  let micMono = micResampler.input.floatChannelData![0]
  let playedMono = playedResampler?.input.floatChannelData![0]
  micMono.update(repeating: 0, count: frames)
  playedMono?.update(repeating: 0, count: frames)
  for (part, buffer) in zip(parts, buffers) {
    guard let data = buffer.mData?.assumingMemoryBound(to: Float.self), let into = part.played ? playedMono : micMono else { continue }
    let weight = 1 / Float(part.played ? playedChannels : micChannels)
    for f in 0..<min(frames, Int(buffer.mDataByteSize) / 4 / part.channels) {
      for c in 0..<part.channels { into[f] += data[f * part.channels + c] * weight }
    }
  }
  micResampler.convert(frames, into: &micFifo)
  playedResampler?.convert(frames, into: &playedFifo)
  while micFifo.count >= frame {
    if let echo {
      if playedFifo.count < frame {
        // 電腦的聲音照理跟麥克風一起到；等不到 80 ms 就當它這段沒聲音，不讓麥克風的聲音積著
        if micFifo.count < 8 * frame { break }
        playedFifo += [Int16](repeating: 0, count: frame - playedFifo.count)
      }
      micFifo.withUnsafeBufferPointer { mic in
        playedFifo.withUnsafeBufferPointer { played in
          cleaned.withUnsafeMutableBufferPointer { result in
            jv_echo_process(echo, mic.baseAddress, played.baseAddress, result.baseAddress)
            report.add(mic: mic.baseAddress!, played: played.baseAddress!, out: result.baseAddress!, count: frame) { jv_echo_delay_ms(echo) }
          }
        }
      }
      playedFifo.removeFirst(frame)
      pending += cleaned
    } else {
      pending += micFifo[0..<frame]
    }
    micFifo.removeFirst(frame)
  }
  if playedFifo.count > micFifo.count + 8 * frame { playedFifo.removeFirst(playedFifo.count - micFifo.count) }
  if pending.count >= Int(JV_ECHO_RATE) / 10 {
    let data = pending.withUnsafeBufferPointer { Data(buffer: $0) }
    pending.removeAll(keepingCapacity: true)
    writer.async {
      do { try out.write(contentsOf: data) } catch { exit(0) }
    }
  }
}

var proc: AudioDeviceIOProcID?
let io = DispatchQueue(label: "jarvis-voice.mic-capture.io")
var status = AudioDeviceCreateIOProcIDWithBlock(&proc, device, io) { _, input, _, _, _ in
  take(UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input)))
}
if status != noErr || proc == nil { fail("麥克風開不起來（\(status)）", 4) }
status = AudioDeviceStart(device, proc)
if status != noErr { fail("麥克風開不起來（\(status)）", 4) }
say(hasTap
  ? "扣掉電腦播的聲音：開（\(Int(rate)) Hz，麥克風 \(micChannels) 聲道）"
  : "沒有扣電腦播的聲音：\(withoutTap)（\(Int(rate)) Hz，麥克風 \(micChannels) 聲道）")

func restartOnChange(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) {
  var addr = address(selector)
  AudioObjectAddPropertyListenerBlock(object, &addr, nil) { _, _ in fail("麥克風裝置換了，重開", 0) }
}
restartOnChange(system, kAudioHardwarePropertyDefaultInputDevice)
restartOnChange(mic, kAudioDevicePropertyDeviceIsAlive)
restartOnChange(device, kAudioDevicePropertyNominalSampleRate)

dispatchMain()
