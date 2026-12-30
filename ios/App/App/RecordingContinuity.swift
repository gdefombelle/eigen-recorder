import Foundation

/// All transitions happen on the main queue. Only the audio clock advances
/// the timeline, so a failed rotation, a call or a pause cannot add silence.
struct RecordingContinuity {
    enum Phase { case idle, recording, retrying, interrupted, paused }
    private(set) var phase: Phase = .idle
    private(set) var chunkStartMs: Double = 0
    private(set) var elapsedMs: Double = 0

    mutating func started() { phase = .recording }

    mutating func observe(fileMs: Double) {
        guard phase == .recording, fileMs.isFinite else { return }
        // A recorder that has already stopped may report zero.
        elapsedMs = max(elapsedMs, chunkStartMs + fileMs)
    }

    mutating func closeChunk() { chunkStartMs = elapsedMs }

    mutating func recordingFailed() -> Bool {
        guard phase == .recording else { return false }
        phase = .retrying
        return true
    }

    mutating func interruptionBegan() -> Bool {
        guard phase == .recording || phase == .retrying else { return false }
        let notify = phase == .recording
        phase = .interrupted
        return notify
    }

    mutating func interruptionEnded(shouldResume: Bool) -> Bool {
        guard phase == .interrupted else { return false }
        phase = shouldResume ? .retrying : .paused
        return shouldResume
    }

    mutating func pause() {
        if phase != .idle { phase = .paused }
    }

    mutating func stop() { phase = .idle }

    mutating func recover(using start: () -> Bool) -> Bool {
        guard phase == .retrying, start() else { return false }
        started()
        return true
    }

    static func preserveStaleRecording(at url: URL) throws -> Bool {
        let files = FileManager.default
        guard files.fileExists(atPath: url.path) else { return false }
        // Excluded from the manifest, legacy scan and sharing.
        let saved = url.deletingLastPathComponent().appendingPathComponent("_interrupted-\(UUID().uuidString).m4a")
        try files.moveItem(at: url, to: saved)
        return true
    }
}
