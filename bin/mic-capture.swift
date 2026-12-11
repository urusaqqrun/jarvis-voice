// JarvisVoice 收音小幫手：收預設麥克風，扣掉電腦正在播的聲音，轉成 24 kHz 單聲道 16-bit，原始 PCM 一直寫到 stdout（跟 ffmpeg -f s16le 一樣）。
// 取代 ffmpeg 的 avfoundation：10/25 在 Mac（M4 Max、內建麥克風）實測 ffmpeg 8.1（x86_64）、5.1（arm64）都一樣，
// 10 秒只交出 8.9 秒聲音，約一成在收音那一層就掉了（講話中間少一截、句尾變「……」，log 裡卻什麼都沒有）。
// 電腦播的聲音：macOS 14.2 起用 Core Audio 的 process tap 拿整台電腦正在播的聲音（第一次會問「錄製系統聲音」的權限），
// 放在另一個私有的 aggregate device（跟著喇叭的時鐘），兩邊照收到的時間（host time）對齊，每 10 ms 用 bin/echo 從麥克風的聲音扣掉
// （喇叭的聲音被麥克風收到，就不會被當成有人在講話）。電腦播的聲音跟麥克風各收各的：拿不到、還在等權限、喇叭換了，
// 麥克風照樣送，那段當作電腦沒聲音、什麼都不扣。電腦播完一段在 stderr 寫一行這段扣掉多少，listen.mjs 記進 log。
// 你開口時 listen.mjs 從 stdin 送 mute、這段話講完送 unmute：電腦這一秒內在播，就把其他 App 的聲音靜音（tap 的 muteBehavior），
// 你的聲音不用跟影片搶，扣的時候也不會把你的字一起壓掉；靜音那段電腦沒播出來，扣的時候當作沒聲音。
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

func defaultDevice(_ selector: AudioObjectPropertySelector) -> AudioObjectID? {
  let device = property(AudioObjectID(kAudioObjectSystemObject), selector, AudioObjectID(kAudioObjectUnknown))
  return device == kAudioObjectUnknown ? nil : device
}

// 私有的 aggregate device：main 給時鐘，taps 是要收的 process tap（跟著 main 的時鐘重新取樣）
func makeAggregate(main: String, taps: [String] = []) -> AudioObjectID? {
  var description: [String: Any] = [
    kAudioAggregateDeviceNameKey: "JarvisVoice",
    kAudioAggregateDeviceUIDKey: "com.urusa.voice-dictation.capture.\(UUID().uuidString)",
    kAudioAggregateDeviceMainSubDeviceKey: main,
    kAudioAggregateDeviceIsPrivateKey: true,
    kAudioAggregateDeviceIsStackedKey: false,
    kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: main]],
  ]
  if !taps.isEmpty {
    description[kAudioAggregateDeviceTapListKey] = taps.map { [kAudioSubTapUIDKey: $0, kAudioSubTapDriftCompensationKey: true] }
    description[kAudioAggregateDeviceTapAutoStartKey] = true
  }
  var device = AudioObjectID(kAudioObjectUnknown)
  return AudioHardwareCreateAggregateDevice(description as CFDictionary, &device) == noErr ? device : nil
}

// IO 週期交來的 buffer 混成單聲道：skip 前幾個 stream 不要（例如 aggregate 裡喇叭那個裝置自己的收音）
final class Mixer {
  private struct Part { let used: Bool; let channels: Int }
  private let parts: [Part]
  private let channels: Int
  let rate: Double

  init?(device: AudioObjectID, skip: Int) {
    let streams = inputStreams(device)
    guard streams.count > skip,
          streams.allSatisfy({ $0.mFormatID == kAudioFormatLinearPCM && $0.mFormatFlags & kAudioFormatFlagIsFloat != 0 && $0.mBitsPerChannel == 32 }) else { return nil }
    var parts: [Part] = []
    for (index, stream) in streams.enumerated() {
      let used = index >= skip
      if stream.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0 {
        parts += Array(repeating: Part(used: used, channels: 1), count: Int(stream.mChannelsPerFrame))
      } else {
        parts.append(Part(used: used, channels: Int(stream.mChannelsPerFrame)))
      }
    }
    self.parts = parts
    channels = parts.filter(\.used).reduce(0) { $0 + $1.channels }
    rate = property(device, kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? streams[skip].mSampleRate
  }

  var channelCount: Int { channels }

  // 混好的單聲道寫進 into，回傳幾個 frame（格式不對回 0）
  func mix(_ buffers: UnsafeMutableAudioBufferListPointer, into: UnsafeMutablePointer<Float>, capacity: Int) -> Int {
    guard buffers.count == parts.count, let first = parts.firstIndex(where: \.used) else { return 0 }
    let frames = Int(buffers[first].mDataByteSize) / 4 / parts[first].channels
    if frames == 0 || frames > capacity { return 0 }
    into.update(repeating: 0, count: frames)
    let weight = 1 / Float(channels)
    for (part, buffer) in zip(parts, buffers) where part.used {
      guard let data = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
      for f in 0..<min(frames, Int(buffer.mDataByteSize) / 4 / part.channels) {
        for c in 0..<part.channels { into[f] += data[f * part.channels + c] * weight }
      }
    }
    return frames
  }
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

  var samples: UnsafeMutablePointer<Float> { input.floatChannelData![0] }

  // input 前 count 個樣本轉好接到 fifo 後面，回傳接了幾個
  @discardableResult
  func convert(_ count: Int, into fifo: inout [Int16]) -> Int {
    input.frameLength = AVAudioFrameCount(count)
    var fed = false
    var error: NSError?
    converter.convert(to: output, error: &error) { _, status in
      if fed { status.pointee = .noDataNow; return nil }
      fed = true
      status.pointee = .haveData
      return self.input
    }
    if error != nil || output.frameLength == 0 { return 0 }
    fifo.append(contentsOf: UnsafeBufferPointer(start: output.int16ChannelData![0], count: Int(output.frameLength)))
    return Int(output.frameLength)
  }
}

// 這個 IO 週期第一個樣本收到的時間（ns）
func nanos(_ time: UnsafePointer<AudioTimeStamp>) -> Double? {
  time.pointee.mFlags.contains(.hostTimeValid) ? Double(AudioConvertHostTimeToNanos(time.pointee.mHostTime)) : nil
}

// ---- 電腦播完一段就記一行：播多久、麥克風收到多大、扣掉後剩多大（跟電腦沒在播時的底噪比）----
// 用每 0.1 秒音量的中位數：電腦在播時你剛好講話、房間有大聲的聲音，不會把這段拉高

final class EchoReport {
  private var samples = 0
  private var window = (mic: 0.0, played: 0.0, out: 0.0) // 這 0.1 秒的平方和
  private var playing: [(mic: Double, out: Double)] = [] // 這段電腦在播的時候，每 0.1 秒的音量
  private var stoppedFor = 0 // 電腦停了幾個 0.1 秒
  private var floors: [Double] = [] // 電腦沒在播時，最近 100 個 0.1 秒扣掉後的音量（取第 10 百分位當底噪）

  func add(mic: UnsafePointer<Int16>, played: UnsafePointer<Int16>, out: UnsafePointer<Int16>, count: Int) {
    for i in 0..<count {
      let m = Double(mic[i]) / 32768
      let p = Double(played[i]) / 32768
      let o = Double(out[i]) / 32768
      window.mic += m * m
      window.played += p * p
      window.out += o * o
    }
    samples += count
    if samples < Int(JV_ECHO_RATE) / 10 { return }
    let n = Double(samples)
    if (window.played / n).squareRoot() >= 0.003 {
      playing.append(((window.mic / n).squareRoot(), (window.out / n).squareRoot()))
      stoppedFor = 0
    } else {
      floors.append((window.out / n).squareRoot())
      if floors.count > 100 { floors.removeFirst() }
      if !playing.isEmpty {
        stoppedFor += 1
        // 停了 2 秒算這段播完
        if stoppedFor >= 20 {
          let median = { (values: [Double]) in values.sorted()[values.count / 2] }
          say(String(format: "電腦播了 %.1f 秒：麥克風收到 RMS %.4f，扣掉後 %.4f（中位數；電腦沒在播時 %.4f）",
                     Double(playing.count) / 10, median(playing.map(\.mic)), median(playing.map(\.out)), floors.sorted()[floors.count / 10]))
          playing.removeAll()
          stoppedFor = 0
        }
      }
    }
    samples = 0
    window = (0, 0, 0)
  }
}

// ---- 麥克風 ----

guard let mic = defaultDevice(kAudioHardwarePropertyDefaultInputDevice), let micUID = deviceUID(mic), !inputStreams(mic).isEmpty else {
  fail("麥克風開不起來（沒有輸入裝置）", 2)
}
let micDevice = makeAggregate(main: micUID) ?? kAudioObjectUnknown
if micDevice == kAudioObjectUnknown { fail("麥克風開不起來（建不起收音裝置）", 3) }
guard let micMixer = Mixer(device: micDevice, skip: 0) else { fail("麥克風開不起來（收音格式不是 32-bit 浮點）", 3) }
let micResampler = Resampler(rate: micMixer.rate)

// 兩邊的 IO 都排在這條佇列：一次只跑一邊，共用的東西不用上鎖
let io = DispatchQueue(label: "jarvis-voice.mic-capture.io")
let samplesPerNano = Double(JV_ECHO_RATE) / 1e9

// ---- 電腦播的聲音（macOS 14.2 起）：自己一個裝置，喇叭換了就換一個 ----

var tap = AudioObjectID(kAudioObjectUnknown)
var tapUID: String?
var tapDescription: AnyObject? // CATapDescription（macOS 14.2 起），靜音時改它的 muteBehavior
var withoutTap = "要 macOS 14.2 以上"
if #available(macOS 14.2, *) {
  let description = CATapDescription(monoGlobalTapButExcludeProcesses: [])
  description.uuid = UUID()
  description.name = "JarvisVoice"
  description.isPrivate = true
  description.muteBehavior = .unmuted
  let status = AudioHardwareCreateProcessTap(description, &tap)
  if status == noErr {
    tapUID = description.uuid.uuidString
    tapDescription = description
  } else { withoutTap = "拿不到電腦播的聲音（\(status)）" }
}

var playedDevice = AudioObjectID(kAudioObjectUnknown)
var playedProc: AudioDeviceIOProcID?
var played: [Int16] = [] // 最近收到的電腦聲音（24 kHz），played[0] 是第 playedStart 個樣本
var playedStart = 0
var playedAnchor: (index: Int, nanos: Double)? // 第 index 個樣本是什麼時候收到的
var playedHeard = false
var playedMuted = false // 其他 App 的聲音現在是靜音的
var playedLoudAt = 0.0 // 電腦最後一次真的播出聲音的時間（ns）

// 建（或重建）收電腦聲音的裝置：時鐘跟著現在的喇叭。在 control 這條佇列做：停舊裝置要等它的 IO 跑完，不能卡在 io 上
let control = DispatchQueue(label: "jarvis-voice.mic-capture.control")
func startPlayed() {
  if let playedProc {
    AudioDeviceStop(playedDevice, playedProc)
    AudioDeviceDestroyIOProcID(playedDevice, playedProc)
  }
  if playedDevice != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(playedDevice) }
  playedProc = nil
  playedDevice = kAudioObjectUnknown
  io.sync {
    played.removeAll()
    playedStart = 0
    playedAnchor = nil
  }
  guard let tapUID, let speaker = defaultDevice(kAudioHardwarePropertyDefaultOutputDevice), let speakerUID = deviceUID(speaker),
        let device = makeAggregate(main: speakerUID, taps: [tapUID]) else {
    say("沒有扣電腦播的聲音：電腦播的聲音收不進來")
    return
  }
  playedDevice = device
  guard let mixer = Mixer(device: device, skip: inputStreams(speaker).count) else {
    say("沒有扣電腦播的聲音：電腦播的聲音格式不對")
    return
  }
  let resampler = Resampler(rate: mixer.rate)
  var proc: AudioDeviceIOProcID?
  let status = AudioDeviceCreateIOProcIDWithBlock(&proc, device, io) { _, input, inputTime, _, _ in
    let frames = mixer.mix(UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input)), into: resampler.samples, capacity: Int(Resampler.capacity))
    guard frames > 0, let at = nanos(inputTime) else { return }
    playedAnchor = (playedStart + played.count, at)
    let added = resampler.convert(frames, into: &played)
    if playedMuted {
      played.replaceSubrange((played.count - added)..., with: repeatElement(0, count: added))
    } else if played.suffix(added).contains(where: { abs(Int($0)) >= 33 }) {
      playedLoudAt = at
    }
    // 留最近 2～3 秒
    if played.count > 3 * Int(JV_ECHO_RATE) {
      let extra = played.count - 2 * Int(JV_ECHO_RATE)
      played.removeFirst(extra)
      playedStart += extra
    }
    if !playedHeard {
      playedHeard = true
      say("扣掉電腦播的聲音：開（\(Int(mixer.rate)) Hz）")
    }
  }
  guard status == noErr, let proc else {
    say("沒有扣電腦播的聲音：電腦播的聲音收不進來（\(status)）")
    return
  }
  playedProc = proc
  let started = AudioDeviceStart(device, proc)
  if started != noErr { say("沒有扣電腦播的聲音：電腦播的聲音收不進來（\(started)）") }
}

// 其他 App 的聲音靜音／恢復：只有電腦這一秒內真的在播才靜音
func mutePlayback(_ on: Bool) {
  guard #available(macOS 14.2, *), let description = tapDescription as? CATapDescription else { return }
  let now = Double(AudioConvertHostTimeToNanos(AudioGetCurrentHostTime()))
  let apply = io.sync { on ? !playedMuted && now - playedLoudAt < 1e9 : playedMuted }
  guard apply else { return }
  description.muteBehavior = on ? .muted : .unmuted
  var addr = address(kAudioTapPropertyDescription)
  var value = description
  let status = withUnsafeMutablePointer(to: &value) {
    AudioObjectSetPropertyData(tap, &addr, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), $0)
  }
  if status != noErr {
    say("其他 App 的聲音\(on ? "靜音" : "恢復")失敗（\(status)）")
    return
  }
  io.sync { playedMuted = on }
  say(on ? "你在講話：其他 App 的聲音先靜音" : "其他 App 的聲音恢復")
}

// 麥克風收到 time（ns）那一刻，電腦播的聲音在 played 的第幾個樣本；電腦的聲音停了（半秒沒有新的）是 nil
func playedIndex(at time: Double) -> Int? {
  guard let anchor = playedAnchor, time - anchor.nanos < 5e8 else { return nil }
  return anchor.index + Int(((time - anchor.nanos) * samplesPerNano).rounded())
}

// 從 played 第 first 個樣本起取一段，還沒收到、早就丟掉的地方當作沒聲音
func playedFrom(_ first: Int?, into frame: inout [Int16]) {
  for i in 0..<frame.count {
    let index = (first ?? Int.min / 2) + i - playedStart
    frame[i] = index >= 0 && index < played.count ? played[index] : 0
  }
}

// 結束時拆掉借來的裝置與 tap（被強制砍掉時系統也會收，但拆乾淨比較保險）；listen.mjs 停收音時送 SIGTERM，照正常結束走這裡
atexit {
  if micDevice != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(micDevice) }
  if playedDevice != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(playedDevice) }
  if #available(macOS 14.2, *), tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
}

// ---- 每 10 ms 扣一次，滿 0.1 秒寫出去 ----

let frame = Int(JV_ECHO_FRAME)
let echo = tapUID != nil ? jv_echo_create() : nil
let report = EchoReport()
var micFifo: [Int16] = []
var micEnd = 0 // 到現在收到幾個麥克風樣本（24 kHz）
var micAnchor: (index: Int, nanos: Double)?
var pending: [Int16] = []
var reference = [Int16](repeating: 0, count: frame)
var cleaned = [Int16](repeating: 0, count: frame)
let out = FileHandle.standardOutput
let writer = DispatchQueue(label: "jarvis-voice.mic-capture.write")

func takeMic(_ buffers: UnsafeMutableAudioBufferListPointer, at time: Double?) {
  let frames = micMixer.mix(buffers, into: micResampler.samples, capacity: Int(Resampler.capacity))
  if frames == 0 { return }
  if let time { micAnchor = (micEnd, time) }
  micEnd += micResampler.convert(frames, into: &micFifo)
  while micFifo.count >= frame {
    if let echo {
      let index = micEnd - micFifo.count
      let first = micAnchor.flatMap { playedIndex(at: $0.nanos + Double(index - $0.index) / samplesPerNano) }
      // 電腦播的聲音比麥克風晚一點送到：這 10 ms 對應的還沒收到就等下一批（最多積 0.2 秒，等不到當作電腦沒聲音）
      if let first, first + frame > playedStart + played.count, micFifo.count < 20 * frame { break }
      playedFrom(first, into: &reference)
      micFifo.withUnsafeBufferPointer { mic in
        reference.withUnsafeBufferPointer { played in
          cleaned.withUnsafeMutableBufferPointer { result in
            jv_echo_process(echo, mic.baseAddress, played.baseAddress, result.baseAddress)
            report.add(mic: mic.baseAddress!, played: played.baseAddress!, out: result.baseAddress!, count: frame)
          }
        }
      }
      pending += cleaned
    } else {
      pending += micFifo[0..<frame]
    }
    micFifo.removeFirst(frame)
  }
  if pending.count >= Int(JV_ECHO_RATE) / 10 {
    let data = pending.withUnsafeBufferPointer { Data(buffer: $0) }
    pending.removeAll(keepingCapacity: true)
    writer.async {
      do { try out.write(contentsOf: data) } catch { exit(0) }
    }
  }
}

var micProc: AudioDeviceIOProcID?
var status = AudioDeviceCreateIOProcIDWithBlock(&micProc, micDevice, io) { _, input, inputTime, _, _ in
  takeMic(UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input)), at: nanos(inputTime))
}
if status != noErr || micProc == nil { fail("麥克風開不起來（\(status)）", 4) }
status = AudioDeviceStart(micDevice, micProc)
if status != noErr { fail("麥克風開不起來（\(status)）", 4) }
say("收音：\(Int(micMixer.rate)) Hz，麥克風 \(micMixer.channelCount) 聲道")

// 麥克風先開好再接電腦播的聲音：等權限、建不起來都不影響收音
if tapUID != nil { control.async { startPlayed() } } else { say("沒有扣電腦播的聲音：\(withoutTap)") }

func listen(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ action: @escaping () -> Void) {
  var addr = address(selector)
  AudioObjectAddPropertyListenerBlock(object, &addr, nil) { _, _ in action() }
}
let system = AudioObjectID(kAudioObjectSystemObject)
listen(system, kAudioHardwarePropertyDefaultInputDevice) { fail("麥克風裝置換了，重開", 0) }
listen(mic, kAudioDevicePropertyDeviceIsAlive) { fail("麥克風裝置換了，重開", 0) }
listen(micDevice, kAudioDevicePropertyNominalSampleRate) { fail("麥克風裝置換了，重開", 0) }
if tapUID != nil { listen(system, kAudioHardwarePropertyDefaultOutputDevice) { control.async { startPlayed() } } }

// listen.mjs 從 stdin 送 mute／unmute
FileHandle.standardInput.readabilityHandler = { handle in
  let data = handle.availableData
  if data.isEmpty {
    handle.readabilityHandler = nil
    return
  }
  for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
    if line == "mute" { control.async { mutePlayback(true) } }
    if line == "unmute" { control.async { mutePlayback(false) } }
  }
}

signal(SIGTERM, SIG_IGN)
let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: control)
terminate.setEventHandler { exit(0) }
terminate.resume()

dispatchMain()
