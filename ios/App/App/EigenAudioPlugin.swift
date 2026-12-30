import Foundation
import AVFoundation
import CoreLocation
import Speech
import Capacitor

// EigenAudioPlugin — AVAudioRecorder-based (same API as Dictaphone).
// Simpler and more reliable than AVAudioEngine for multi-channel capture.
// Chunks = sequential AVAudioRecorder instances, one file per chunk.

@objc(EigenAudioPlugin)
public class EigenAudioPlugin: CAPPlugin, CAPBridgedPlugin {

    public let identifier   = "EigenAudioPlugin"
    public let jsName       = "EigenAudioPlugin"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "requestLocationPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getLocation",               returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setKeepAwake",              returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startRecording",    returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pauseRecording",    returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resumeRecording",   returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopRecording",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getElapsedMs",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getMicLevel",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listChunks",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readChunk",        returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteChunks",     returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "mergeChunks",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keychainGet",    returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keychainSet",    returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keychainRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dictationPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startDictation",      returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopDictation",       returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelDictation",     returnType: CAPPluginReturnPromise),
    ]

    // ── Location ──────────────────────────────────────────────────────────

    private lazy var locationManager: CLLocationManager = {
        let m = CLLocationManager()
        m.delegate = locationDelegate
        m.desiredAccuracy = kCLLocationAccuracyHundredMeters
        return m
    }()
    private lazy var locationDelegate = LocationDelegate()

    @objc func requestLocationPermission(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let status = self.locationManager.authorizationStatus
            if status == .notDetermined {
                self.locationDelegate.permissionCall = call
                self.locationManager.requestWhenInUseAuthorization()
                // Safety: resolve as denied after 12s if dialog never answered
                DispatchQueue.main.asyncAfter(deadline: .now() + 12) { [weak self] in
                    guard let d = self?.locationDelegate, d.permissionCall != nil else { return }
                    d.permissionCall = nil
                    call.resolve(["granted": false])
                }
            } else if status == .authorizedWhenInUse || status == .authorizedAlways {
                call.resolve(["granted": true])
            } else {
                call.resolve(["granted": false])
            }
        }
    }

    @objc func getLocation(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let status = self.locationManager.authorizationStatus
            guard status == .authorizedWhenInUse || status == .authorizedAlways else {
                call.reject("Permission: \(status.rawValue)")
                return
            }
            self.locationDelegate.locationCall = call
            self.locationManager.requestLocation()
            // Safety: reject after 10s if no location received
            DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
                guard let d = self?.locationDelegate, d.locationCall != nil else { return }
                d.locationCall = nil
                call.reject("Location timeout")
            }
        }
    }

    // ── Screen keep-awake (fallback for iOS < 16.4 where Wake Lock API is unavailable) ──

    @objc func setKeepAwake(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = enabled
        }
        call.resolve()
    }

    // ── State ──────────────────────────────────────────────────────────────

    private var recorder: AVAudioRecorder?
    private var chunkTimer: Timer?
    private var levelTimer: Timer?

    private var sessionId:    String = ""
    private var chunkIndex:   Int    = 0
    private var chunkDurMs:   Int    = 5000
    private var recordSettings: [String: Any] = [:]

    private var continuity = RecordingContinuity()

    // Only the timeline is retained. The M4A payload stays on disk until readChunk.
    private struct Chunk: Codable {
        let index: Int
        let startMs: Double
        let endMs: Double
        let mimeType: String
        let sizeBytes: Int
        let isStereo: Bool

        var metadata: [String: Any] {
            ["index": index, "startMs": startMs, "endMs": endMs,
             "mimeType": mimeType, "sizeBytes": sizeBytes, "isStereo": isStereo]
        }
    }

    private var manifest: [Chunk] = []
    private var writeFailed = false
    private var _levelL: Float = 0
    private var _levelR: Float = 0

    // ── Permission ─────────────────────────────────────────────────────────

    @objc func requestPermission(_ call: CAPPluginCall) {
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            call.resolve(["granted": granted])
        }
    }

    // ── startRecording ─────────────────────────────────────────────────────

    @objc func startRecording(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.startRecording(call) }
            return
        }
        // The timer, interruption callbacks and all recorder transitions are serialized.
        guard continuity.phase == .idle, recorder == nil, let id = call.getString("sessionId"),
              let dir = chunkDirectory(id) else {
            call.reject("Invalid session or recording already in progress"); return
        }
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let contents = try FileManager.default.contentsOfDirectory(atPath: dir.path)
            guard contents.allSatisfy({ $0 == "_recording.m4a" }) else {
                call.reject("Recording folder is already in use"); return
            }
        } catch {
            call.reject("Cannot prepare the recording folder"); return
        }
        sessionId = id
        chunkDurMs = call.getInt("chunkDurationMs") ?? 5000
        let stereo = call.getBool("stereo")         ?? true
        let sr     = Double(call.getInt("sampleRate") ?? 48_000)
        // Voice Processing I/O: hardware-level AGC + noise suppression + echo
        // cancellation, applied by the active AVAudioSession route — AVAudioRecorder
        // has no per-node equivalent to AVAudioInputNode.isVoiceProcessingEnabled
        // (that API is AVAudioEngine-only), so session mode is the only lever here.
        // Built for a single dominant voice close to the mic — offered for solo
        // Dictaphone Mode, not multi-speaker Interview capture.
        let voiceProcessing = call.getBool("voiceProcessing") ?? false

        manifest         = []
        writeFailed      = false
        chunkIndex       = 0
        continuity = RecordingContinuity()

        // 1. Configure AVAudioSession
        let session = AVAudioSession.sharedInstance()
        do {
            if voiceProcessing {
                // .voiceChat/.videoChat require .playAndRecord — a real category
                // change from plain .record, not just a mode flag. .videoChat over
                // .voiceChat: better retained fidelity for an archival voice note,
                // .voiceChat is tuned for telephony bandwidth. .defaultToSpeaker
                // keeps output on the speaker (unused here — no playback — but set
                // for correctness since .playAndRecord otherwise defaults to the
                // earpiece route on some devices).
                try session.setCategory(.playAndRecord, mode: .videoChat, options: [.allowBluetooth, .defaultToSpeaker])
            } else {
                try session.setCategory(.record, mode: .default, options: [.allowBluetooth])
            }
            try session.setActive(true)

            // Request stereo after activation (requires active route)
            if stereo && session.maximumInputNumberOfChannels >= 2 {
                try? session.setPreferredInputNumberOfChannels(2)
            }
            // Polar pattern stereo for XS+
            if stereo, #available(iOS 14.0, *) {
                try? configureStereoInput(session: session)
            }
        } catch {
            call.reject("AVAudioSession setup failed: \(error.localizedDescription)")
            return
        }

        // 2. Build recording settings — use actual granted channels
        let grantedChannels = min(session.currentRoute.inputs.first?.channels?.count ?? 1,
                                  stereo ? 2 : 1)
        // M4A AAC stereo — high quality for sharing.
        // EigenVertex backend converts to WAV 16kHz mono for Voxtral on sync path.
        // ~40KB per 5s chunk (vs 480KB for WAV stereo 48kHz).
        recordSettings = [
            AVFormatIDKey:            Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey:          sr,
            AVNumberOfChannelsKey:    grantedChannels,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
            AVEncoderBitRateKey:      128_000,
        ]

        // 3. Start first chunk
        guard startNextRecorder() else {
            call.reject("Failed to start recorder")
            return
        }

        continuity.started()
        scheduleRotation()
        levelTimer = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] _ in
            self?.updateLevels()
        }

        NotificationCenter.default.addObserver(
            self, selector: #selector(handleInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )

        call.resolve()
    }

    // ── Audio session interruption ──────────────────────────────────────────

    @objc private func handleInterruption(_ notification: Notification) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.handleInterruption(notification) }
            return
        }
        guard let info = notification.userInfo,
              let value = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: value)
        else { return }

        switch type {
        case .began:
            guard continuity.phase == .recording || continuity.phase == .retrying else { return }
            // A call also suspends retries between files, when recorder is nil.
            suspendCapture()
            if continuity.interruptionBegan() { signalInterruption() }
        case .ended:
            guard continuity.phase == .interrupted else { return }
            let options = info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let resume = AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume)
            if continuity.interruptionEnded(shouldResume: resume) {
                attemptAutoResume()
            } else {
                notifyListeners("recordingInterruptionEnded", data: ["canAutoResume": false])
            }
        @unknown default:
            break
        }
    }

    private func signalInterruption() {
        _levelL = 0; _levelR = 0
        notifyListeners("recordingInterrupted", data: ["elapsedMs": continuity.elapsedMs])
    }

    private func suspendCapture() {
        chunkTimer?.invalidate(); chunkTimer = nil
        _ = elapsedMs()
        recorder?.pause()
        _levelL = 0; _levelR = 0
    }

    // Rotation and retry share one one-shot timer, always on the main queue.
    private func scheduleRetry() {
        guard continuity.phase == .retrying else { return }
        chunkTimer?.invalidate()
        chunkTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: false) { [weak self] _ in
            self?.attemptAutoResume()
        }
    }

    private func attemptAutoResume() {
        guard continuity.phase == .retrying else { return }
        if continuity.recover(using: {
            do {
                try AVAudioSession.sharedInstance().setActive(true)
            } catch {
                return false
            }
            return recorder?.record() ?? startNextRecorder()
        }) {
            scheduleRotation()
            notifyListeners("recordingResumed", data: [:])
        } else {
            scheduleRetry()
        }
    }

    @objc func pauseRecording(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.pauseRecording(call) }
            return
        }
        suspendCapture()
        continuity.pause()
        call.resolve()
    }

    @objc func resumeRecording(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.resumeRecording(call) }
            return
        }
        guard continuity.phase != .idle, continuity.phase != .recording else { call.resolve(); return }
        // Avoid resetting voice processing on an ordinary manual resume.
        if recorder?.record() != true {
            do {
                try AVAudioSession.sharedInstance().setActive(true)
            } catch {
                call.reject("Could not reactivate the audio session.", "SESSION_REACTIVATE_FAILED", error)
                return
            }
            guard recorder?.record() ?? startNextRecorder() else {
                call.reject("The system declined to resume recording.", "RECORD_FAILED")
                return
            }
        }
        continuity.started()
        scheduleRotation()
        call.resolve()
    }

    // ── stopRecording ──────────────────────────────────────────────────────

    @objc func stopRecording(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.stopRecording(call) }
            return
        }
        chunkTimer?.invalidate(); chunkTimer = nil
        levelTimer?.invalidate(); levelTimer = nil
        NotificationCenter.default.removeObserver(self, name: AVAudioSession.interruptionNotification, object: nil)
        let duration = elapsedMs()
        continuity.stop()
        finaliseCurrentChunk(endMs: duration)

        // Switch to playback so WKWebView can play audio after recording ends.
        // Without this the .record category blocks HTML5 audio output.
        let audioSession = AVAudioSession.sharedInstance()
        try? audioSession.setCategory(.playback, mode: .default, options: [])
        try? audioSession.setActive(true)

        manifest.removeAll()
        call.resolve(["durationMs": duration, "writeFailed": writeFailed])
    }

    // ── getElapsedMs ───────────────────────────────────────────────────────

    @objc func getElapsedMs(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(["value": self.elapsedMs()]) }
    }

    // ── Stored recording ──────────────────────────────────────────────────

    // Both UUIDs and the legacy local_<time>_<suffix> ids are single path components.
    private func chunkDirectory(_ id: String) -> URL? {
        guard !id.isEmpty, id.utf8.count <= 255,
              id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        else { return nil }
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .resolvingSymlinksInPath()
        let root = docs.appendingPathComponent("EigenChunks", isDirectory: true)
        let dir = root.appendingPathComponent(id, isDirectory: true)
        guard root.resolvingSymlinksInPath().path == root.path,
              dir.resolvingSymlinksInPath().path == dir.path else { return nil }
        return dir
    }

    private func chunkFile(_ dir: URL, index: Int) -> URL {
        dir.appendingPathComponent(String(format: "chunk_%04ld.m4a", index))
    }

    private func validatedFile(_ url: URL) throws -> AVAudioFile {
        guard url.resolvingSymlinksInPath().path == url.path else { throw CocoaError(.fileReadNoPermission) }
        let file = try AVAudioFile(forReading: url)
        guard file.length > 0, file.fileFormat.sampleRate > 0 else { throw CocoaError(.fileReadCorruptFile) }
        return file
    }

    private func storedChunks(_ dir: URL) throws -> (chunks: [Chunk], writeFailed: Bool) {
        guard FileManager.default.fileExists(atPath: dir.path) else { return ([], false) }
        let url = dir.appendingPathComponent("chunks.json")
        guard url.resolvingSymlinksInPath().path == url.path else { throw CocoaError(.fileReadNoPermission) }
        var chunks: [Chunk] = []
        var failed = false
        if FileManager.default.fileExists(atPath: url.path) {
            do {
                chunks = try JSONDecoder().decode([Chunk].self, from: Data(contentsOf: url))
            } catch {
                failed = true
            }
        }
        // E1 recordings have no manifest. Also recover a finished file if the app
        // stopped between its rename and the atomic replacement of chunks.json.
        let known = Set(chunks.map(\.index))
        let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        if names.contains(where: { $0.hasPrefix("_interrupted-") }) { failed = true }
        let missing = names.compactMap { name -> Int? in
            guard name.hasPrefix("chunk_"), name.hasSuffix(".m4a"),
                  let index = Int(name.dropFirst(6).dropLast(4)), index >= 0,
                  name == chunkFile(dir, index: index).lastPathComponent,
                  !known.contains(index) else { return nil }
            return index
        }.sorted()
        for index in missing {
            do {
                let fileURL = chunkFile(dir, index: index)
                let file = try validatedFile(fileURL)
                let size = try fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                let start = chunks.last(where: { $0.index < index })?.endMs ?? 0
                let end = start + Double(file.length) * 1000 / file.fileFormat.sampleRate
                chunks.append(Chunk(index: index, startMs: start, endMs: end, mimeType: "audio/mp4",
                                    sizeBytes: size, isStereo: file.fileFormat.channelCount >= 2))
            } catch {
                // In particular, do not replay an unfinished legacy file with no MOOV atom.
                failed = true
            }
        }
        return (chunks.sorted { $0.index < $1.index }, failed)
    }

    @objc func listChunks(_ call: CAPPluginCall) {
        guard let id = call.getString("sessionId"), let dir = chunkDirectory(id) else {
            call.reject("Invalid session"); return
        }
        do {
            let result = try storedChunks(dir)
            call.resolve(["chunks": result.chunks.map(\.metadata), "writeFailed": result.writeFailed])
        } catch {
            call.reject("Cannot list recording chunks")
        }
    }

    @objc func readChunk(_ call: CAPPluginCall) {
        guard let id = call.getString("sessionId"), let dir = chunkDirectory(id),
              let index = call.getInt("index"), index >= 0 else {
            call.reject("Invalid session or chunk index"); return
        }
        do {
            let url = chunkFile(dir, index: index)
            _ = try validatedFile(url)
            let data = try Data(contentsOf: url)
            call.resolve(["base64": data.base64EncodedString()])
        } catch {
            call.reject("Cannot read recording chunk")
        }
    }

    @objc func deleteChunks(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("sessionId"), let dir = self.chunkDirectory(id) else {
                call.reject("Invalid session"); return
            }
            guard self.continuity.phase == .idle || self.sessionId.caseInsensitiveCompare(id) != .orderedSame else {
                call.reject("Cannot delete the active recording"); return
            }
            do {
                if FileManager.default.fileExists(atPath: dir.path) {
                    try FileManager.default.removeItem(at: dir)
                }
                call.resolve()
            } catch {
                call.reject("Cannot delete recording files")
            }
        }
    }

    // ── mergeChunks ───────────────────────────────────────────────────────────
    // Merges all .m4a chunks for a session into one valid M4A file using
    // AVMutableComposition + AVAssetExportSession. Returns base64-encoded result.

    @objc func mergeChunks(_ call: CAPPluginCall) {
        guard let id = call.getString("sessionId"), let dir = chunkDirectory(id) else {
            call.reject("Invalid session"); return
        }
        let files: [URL]
        do {
            // Only indexed input files, never _merged.m4a or the recorder's temporary file.
            files = try storedChunks(dir).chunks.map { chunkFile(dir, index: $0.index) }
        } catch {
            call.reject("Cannot list recording chunks"); return
        }

        guard !files.isEmpty else {
            call.reject("No chunks found for session \(sessionId)"); return
        }

        // M4A: merge via AVMutableComposition + AVAssetExportSession (proper M4A container)
        let composition = AVMutableComposition()
        guard let compTrack = composition.addMutableTrack(
            withMediaType: .audio,
            preferredTrackID: kCMPersistentTrackID_Invalid
        ) else {
            call.reject("Could not create composition track"); return
        }

        var insertAt = CMTime.zero
        for url in files {
            guard url.resolvingSymlinksInPath().path == url.path else { continue }
            let asset = AVURLAsset(url: url)
            guard let track = asset.tracks(withMediaType: .audio).first else { continue }
            let range = CMTimeRange(start: .zero, duration: asset.duration)
            do {
                try compTrack.insertTimeRange(range, of: track, at: insertAt)
                insertAt = CMTimeAdd(insertAt, asset.duration)
            } catch {
                print("[EigenAudio] Merge: skip \(url.lastPathComponent): \(error)")
            }
        }

        let outputURL = dir.appendingPathComponent("_merged.m4a")
        try? FileManager.default.removeItem(at: outputURL)

        guard let exportSession = AVAssetExportSession(
            asset: composition, presetName: AVAssetExportPresetAppleM4A
        ) else {
            call.reject("Could not create AVAssetExportSession"); return
        }
        exportSession.outputURL      = outputURL
        exportSession.outputFileType = .m4a

        exportSession.exportAsynchronously {
            switch exportSession.status {
            case .completed:
                let data = (try? Data(contentsOf: outputURL)) ?? Data()
                call.resolve([
                    "base64":    data.base64EncodedString(),
                    "mimeType":  "audio/mp4",
                    "sizeBytes": data.count,
                    "path":      outputURL.absoluteString,
                ])
            default:
                call.reject(exportSession.error?.localizedDescription ?? "Export failed")
            }
        }
    }

    @objc func getMicLevel(_ call: CAPPluginCall) {
        let avg = (_levelL + _levelR) / 2
        call.resolve([
            "value": Double(avg),
            "left":  Double(_levelL),
            "right": Double(_levelR),
        ])
    }

    // ── Private ────────────────────────────────────────────────────────────

    private func elapsedMs() -> Double {
        if let rec = recorder { continuity.observe(fileMs: rec.currentTime * 1000) }
        return continuity.elapsedMs
    }

    private func startNextRecorder() -> Bool {
        guard recorder == nil, let dir = chunkDirectory(sessionId) else { return false }
        let url = dir.appendingPathComponent("_recording.m4a")
        do {
            if try RecordingContinuity.preserveStaleRecording(at: url) { writeFailed = true }
        } catch {
            writeFailed = true
            return false
        }
        guard let rec = try? AVAudioRecorder(url: url, settings: recordSettings) else { return false }
        rec.isMeteringEnabled = true
        guard rec.prepareToRecord(), rec.record() else {
            // prepareToRecord can leave an empty container. It was never
            // recording, unlike an orphan from a previously active file.
            rec.stop()
            if FileManager.default.fileExists(atPath: url.path) {
                let unused = dir.appendingPathComponent("_unused-" + UUID().uuidString + ".m4a")
                do { try FileManager.default.moveItem(at: url, to: unused) }
                catch { writeFailed = true }
            }
            return false
        }
        recorder = rec
        return true
    }

    private func scheduleRotation() {
        chunkTimer?.invalidate()
        let remainingMs = Double(chunkDurMs) - (elapsedMs() - continuity.chunkStartMs)
        chunkTimer = Timer.scheduledTimer(withTimeInterval: max(0.01, remainingMs / 1000),
                                          repeats: false) { [weak self] _ in self?.rotateChunk() }
    }

    private func rotateChunk() {
        guard continuity.phase == .recording else { return }
        let running = recorder?.isRecording == true
        let end = elapsedMs()
        finaliseCurrentChunk(endMs: end)
        chunkIndex += 1
        continuity.closeChunk()
        if running && startNextRecorder() {
            scheduleRotation()
        } else if continuity.recordingFailed() {
            signalInterruption()
            scheduleRetry()
        }
    }

    private func finaliseCurrentChunk(endMs: Double) {
        guard let rec = recorder else { return }
        // AVAudioRecorder writes the MOOV atom only on stop. Until then, the
        // temporary file is invisible to listChunks, readChunk and mergeChunks.
        rec.stop()
        recorder = nil
        let dir = rec.url.deletingLastPathComponent()
        let url = chunkFile(dir, index: chunkIndex)
        do {
            try FileManager.default.moveItem(at: rec.url, to: url)
            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard size > 0 else { throw CocoaError(.fileReadCorruptFile) }
            manifest.append(Chunk(index: chunkIndex, startMs: continuity.chunkStartMs, endMs: endMs,
                                  mimeType: "audio/mp4", sizeBytes: size,
                                  isStereo: (recordSettings[AVNumberOfChannelsKey] as? Int ?? 1) >= 2))
            try JSONEncoder().encode(manifest).write(to: dir.appendingPathComponent("chunks.json"), options: .atomic)
            notifyListeners("chunkSaved", data: ["sessionId": sessionId, "index": chunkIndex])
        } catch {
            writeFailed = true
        }
    }

    private func updateLevels() {
        guard continuity.phase == .recording else { return }
        guard let rec = recorder, rec.isRecording else {
            // Keep whatever was recorded before the device stopped itself.
            rotateChunk()
            return
        }
        continuity.observe(fileMs: rec.currentTime * 1000)
        rec.updateMeters()
        // AVAudioRecorder returns dB: -160 (silence) to 0 (full scale)
        let dbL = rec.peakPower(forChannel: 0)
        let dbR = rec.channelAssignments != nil && rec.channelAssignments!.count > 1
                  ? rec.peakPower(forChannel: 1)
                  : dbL
        _levelL = dbToLinear(dbL)
        _levelR = dbToLinear(dbR)
    }

    private func dbToLinear(_ db: Float) -> Float {
        // Floor at -45dB (typical ambient room noise).
        // Quadratic curve: makes soft sounds small, voice clearly visible.
        // -45dB → 0,  -22dB → 0.25,  -10dB → 0.6,  0dB → 1
        guard db > -45 else { return 0 }
        let n = (db + 45.0) / 45.0  // 0..1 linear
        return n * n                 // quadratic — compresses bottom, expands top
    }

    @available(iOS 14.0, *)
    private func configureStereoInput(session: AVAudioSession) throws {
        guard let inputPort  = session.currentRoute.inputs.first,
              let dataSources = inputPort.dataSources else { return }
        for ds in dataSources {
            if ds.supportedPolarPatterns?.contains(.stereo) == true {
                try ds.setPreferredPolarPattern(.stereo)
                try inputPort.setPreferredDataSource(ds)
                try session.setPreferredInputOrientation(.portrait)
                return
            }
        }
    }

    // ── Keychain ───────────────────────────────────────────────────────────
    //
    // Direct Security-framework access, replacing capacitor-secure-storage-plugin:
    // on device, its bridge call never returned (Settings › Diagnostics reported
    // "Keychain read exceeded 5000ms"), which stalled every token refresh at its
    // very first step and left sessions dying silently after 15 minutes.
    //
    // This plugin is compiled straight into the App target — the same path the
    // audio and dictation methods already use in production — so it does not
    // depend on SPM plugin discovery.
    //
    // kSecAttrAccessibleAfterFirstUnlock matches the accessibility the previous
    // plugin used, so a background refresh still works on a locked device.

    private let keychainService = "com.eigenvertex.recorder.secure"

    private func keychainQuery(_ key: String) -> [String: Any] {
        [
            kSecClass as String:       kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: key,
        ]
    }

    @objc func keychainGet(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("key is required", "BAD_ARGS")
            return
        }
        var query = keychainQuery(key)
        query[kSecReturnData as String]  = true
        query[kSecMatchLimit as String]  = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)

        if status == errSecSuccess,
           let data = item as? Data,
           let value = String(data: data, encoding: .utf8) {
            call.resolve(["value": value])
        } else if status == errSecItemNotFound {
            // Absence is a normal result, not a failure — resolve with null so
            // callers can branch on it instead of having to catch.
            call.resolve(["value": NSNull()])
        } else {
            call.reject("Keychain read failed", "OSStatus \(status)")
        }
    }

    @objc func keychainSet(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), let value = call.getString("value") else {
            call.reject("key and value are required", "BAD_ARGS")
            return
        }
        guard let data = value.data(using: .utf8) else {
            call.reject("value is not valid UTF-8", "BAD_ARGS")
            return
        }

        // Delete-then-add: SecItemUpdate needs the item to exist, and an add
        // over an existing item returns errSecDuplicateItem.
        SecItemDelete(keychainQuery(key) as CFDictionary)

        var attrs = keychainQuery(key)
        attrs[kSecValueData as String]      = data
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock

        let status = SecItemAdd(attrs as CFDictionary, nil)
        if status == errSecSuccess {
            call.resolve(["value": true])
        } else {
            call.reject("Keychain write failed", "OSStatus \(status)")
        }
    }

    @objc func keychainRemove(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("key is required", "BAD_ARGS")
            return
        }
        let status = SecItemDelete(keychainQuery(key) as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            call.resolve(["value": true])
        } else {
            call.reject("Keychain delete failed", "OSStatus \(status)")
        }
    }

    // ── Dictation (SFSpeechRecognizer) ─────────────────────────────────────
    //
    // Speech-to-text for text composers. Deliberately refuses to run while a
    // capture is in flight so it can never disturb a recording, and restores
    // the audio session category on teardown.
    //
    // Streams to JS via events rather than the promise:
    //   dictationResult { text, isFinal } · dictationLevel { level } · dictationError { kind, message }

    private var speechRecognizer:   SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask:    SFSpeechRecognitionTask?
    private var dictationEngine:    AVAudioEngine?
    private var dictationText:      String = ""

    private func authLabel(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
        switch status {
        case .authorized:    return "granted"
        case .denied:        return "denied"
        case .restricted:    return "restricted"
        case .notDetermined: return "prompt"
        @unknown default:    return "denied"
        }
    }

    /// Request speech + microphone authorization together and report each one,
    /// so the UI can tell "never asked" apart from "denied in Settings".
    @objc func dictationPermission(_ call: CAPPluginCall) {
        SFSpeechRecognizer.requestAuthorization { speechStatus in
            AVAudioSession.sharedInstance().requestRecordPermission { micGranted in
                call.resolve([
                    "granted":    speechStatus == .authorized && micGranted,
                    "speech":     self.authLabel(speechStatus),
                    "microphone": micGranted ? "granted" : "denied",
                ])
            }
        }
    }

    @objc func startDictation(_ call: CAPPluginCall) {
        // Never interfere with an active capture.
        if continuity.phase != .idle {
            call.reject("A recording is in progress.", "RECORDING_ACTIVE")
            return
        }

        let localeId = call.getString("locale") ?? "en-US"

        SFSpeechRecognizer.requestAuthorization { speechStatus in
            guard speechStatus == .authorized else {
                DispatchQueue.main.async {
                    call.reject("Speech recognition not authorized.", self.authLabel(speechStatus).uppercased())
                }
                return
            }
            AVAudioSession.sharedInstance().requestRecordPermission { micGranted in
                guard micGranted else {
                    DispatchQueue.main.async { call.reject("Microphone not authorized.", "DENIED") }
                    return
                }
                DispatchQueue.main.async { self.beginDictation(call, localeId: localeId) }
            }
        }
    }

    private func beginDictation(_ call: CAPPluginCall, localeId: String) {
        teardownDictation()
        dictationText = ""

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)),
              recognizer.isAvailable else {
            call.reject("Speech recognition unavailable for \(localeId).", "UNAVAILABLE")
            return
        }
        speechRecognizer = recognizer

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        // On-device keeps audio off Apple's servers when the locale supports it.
        if #available(iOS 13.0, *), recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
        }
        recognitionRequest = request

        let engine = AVAudioEngine()
        dictationEngine = engine

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            call.reject("Could not start audio session: \(error.localizedDescription)", "AUDIO_SESSION")
            teardownDictation()
            return
        }

        let input  = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.recognitionRequest?.append(buffer)
            self?.emitLevel(from: buffer)
        }

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self = self else { return }
            if let result = result {
                self.dictationText = result.bestTranscription.formattedString
                self.notifyListeners("dictationResult", data: [
                    "text":    self.dictationText,
                    "isFinal": result.isFinal,
                ])
            }
            if error != nil || result?.isFinal == true {
                // A cancelled task reports an error too — only surface real failures.
                if error != nil && self.recognitionTask != nil && result == nil {
                    self.notifyListeners("dictationError", data: [
                        "kind":    "failed",
                        "message": "Dictation failed. Please try again.",
                    ])
                }
                self.teardownDictation()
            }
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            call.reject("Could not start microphone: \(error.localizedDescription)", "AUDIO_ENGINE")
            teardownDictation()
            return
        }
        call.resolve(["started": true])
    }

    /// Mono peak amplitude 0..1, matching the web meter's math.
    private func emitLevel(from buffer: AVAudioPCMBuffer) {
        guard let channel = buffer.floatChannelData?[0] else { return }
        let count = Int(buffer.frameLength)
        var peak: Float = 0
        for i in 0..<count {
            let v = abs(channel[i])
            if v > peak { peak = v }
        }
        // ×4 boost so quiet speech is still visible, same as AudioRecorder.
        let level = min(1.0, peak * 4)
        notifyListeners("dictationLevel", data: ["level": level])
    }

    @objc func stopDictation(_ call: CAPPluginCall) {
        let text = dictationText
        teardownDictation()
        call.resolve(["text": text])
    }

    @objc func cancelDictation(_ call: CAPPluginCall) {
        dictationText = ""
        teardownDictation()
        call.resolve()
    }

    private func teardownDictation() {
        if let engine = dictationEngine {
            if engine.isRunning { engine.stop() }
            engine.inputNode.removeTap(onBus: 0)
        }
        dictationEngine = nil

        recognitionRequest?.endAudio()
        recognitionRequest = nil

        let task = recognitionTask
        recognitionTask = nil
        task?.cancel()

        speechRecognizer = nil
        notifyListeners("dictationLevel", data: ["level": 0])

        // Hand the audio session back so a later capture starts from a clean state.
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

// CLLocationManager delegate — handles permission + location callbacks
class LocationDelegate: NSObject, CLLocationManagerDelegate {
    var permissionCall: CAPPluginCall?
    var locationCall:   CAPPluginCall?

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard let call = permissionCall else { return }
        permissionCall = nil
        let granted = manager.authorizationStatus == .authorizedWhenInUse
                   || manager.authorizationStatus == .authorizedAlways
        call.resolve(["granted": granted])
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let call = locationCall, let loc = locations.first else { return }
        locationCall = nil
        call.resolve([
            "latitude":  loc.coordinate.latitude,
            "longitude": loc.coordinate.longitude,
            "accuracy":  loc.horizontalAccuracy,
            "timestamp": loc.timestamp.timeIntervalSince1970 * 1000,
        ])
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        guard let call = locationCall else { return }
        locationCall = nil
        call.reject(error.localizedDescription)
    }
}
