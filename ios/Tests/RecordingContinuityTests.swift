import Foundation

// Compile with RecordingContinuity.swift. No microphone or application required.
@main
struct RecordingContinuityTests {
    static func main() throws {
        failedRotationResumesOnce()
        thirtyFailedAttemptsFreezeTime()
        callDuringRetry()
        pauseDuringRetry()
        stopDuringRetry()
        recorderStopsUnexpectedly()
        consecutiveChunkTimes()
        try staleRecordingsArePreserved()
        print("RecordingContinuity: 8 tests passed")
    }

    private static func failedRotation() -> RecordingContinuity {
        var state = RecordingContinuity()
        precondition(state.phase == .idle)
        state.started()
        state.observe(fileMs: 5_000)
        state.closeChunk()
        precondition(state.recordingFailed())
        precondition(state.phase == .retrying)
        return state
    }

    static func failedRotationResumesOnce() {
        var state = failedRotation()
        var starts = 0
        precondition(state.recover { starts += 1; return true })
        precondition(state.phase == .recording)
        precondition(!state.recover { starts += 1; return true })
        precondition(starts == 1)
        state.observe(fileMs: 300)
        precondition(state.elapsedMs == 5_300)
    }

    static func thirtyFailedAttemptsFreezeTime() {
        var state = failedRotation()
        var starts = 0
        for second in 1...30 {
            precondition(!state.recover { starts += 1; return false })
            precondition(!state.recordingFailed())
            state.observe(fileMs: Double(second * 1_000))
            precondition(state.phase == .retrying && state.elapsedMs == 5_000)
        }
        precondition(starts == 30)
        precondition(state.recover { true })
        state.observe(fileMs: 1_000)
        precondition(state.elapsedMs == 6_000)
    }

    static func callDuringRetry() {
        var state = failedRotation()
        precondition(!state.interruptionBegan()) // Already notified by the failed rotation.
        precondition(state.phase == .interrupted)
        precondition(!state.recover { fatalError("Restarted during a call") })
        state.observe(fileMs: 800)
        precondition(state.elapsedMs == 5_000)
        precondition(state.interruptionEnded(shouldResume: true))
        precondition(state.phase == .retrying)
        precondition(!state.interruptionEnded(shouldResume: true))
        precondition(state.recover { true })
        precondition(state.interruptionBegan())
        precondition(!state.interruptionEnded(shouldResume: false))
        precondition(state.phase == .paused)
        precondition(!state.recover { fatalError("Restarted without permission") })
    }

    static func pauseDuringRetry() {
        var state = failedRotation()
        state.pause()
        precondition(state.phase == .paused)
        precondition(!state.interruptionEnded(shouldResume: true))
        precondition(!state.recover { fatalError("Restarted while paused") })
        state.observe(fileMs: 300)
        precondition(state.elapsedMs == 5_000)
        state.started()
        state.observe(fileMs: 250)
        precondition(state.phase == .recording && state.elapsedMs == 5_250)
    }

    static func stopDuringRetry() {
        var state = failedRotation()
        precondition(state.chunkStartMs == 5_000 && state.elapsedMs == 5_000)
        state.stop()
        precondition(state.phase == .idle)
        precondition(!state.recover { fatalError("Restarted after stop") })
        precondition(!state.recordingFailed())
        precondition(!state.interruptionEnded(shouldResume: true))
        precondition(state.phase == .idle)
    }

    static func recorderStopsUnexpectedly() {
        var state = RecordingContinuity()
        state.started()
        state.observe(fileMs: 1_275)
        state.observe(fileMs: 0) // The stopped recorder no longer reports its last time.
        precondition(state.recordingFailed())
        precondition(!state.recordingFailed())
        state.closeChunk()
        precondition(state.chunkStartMs == 1_275)
        precondition(state.recover { true })
        state.observe(fileMs: 25)
        precondition(state.elapsedMs == 1_300)
    }

    static func consecutiveChunkTimes() {
        var state = RecordingContinuity()
        state.started()
        var end = 0.0
        for length in [4_999.5, 5_001, 100.25, 2_500] {
            precondition(state.chunkStartMs == end)
            state.observe(fileMs: length / 2)
            state.observe(fileMs: length)
            state.observe(fileMs: length - 1)
            end += length
            precondition(state.elapsedMs == end)
            state.closeChunk()
            precondition(state.chunkStartMs == end)
        }
    }

    static func staleRecordingsArePreserved() throws {
        let files = FileManager.default
        let dir = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try files.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: dir) }
        let url = dir.appendingPathComponent("_recording.m4a")
        let absent = try RecordingContinuity.preserveStaleRecording(at: url)
        precondition(!absent)
        let samples = [Data([1, 2]), Data([3, 4])]
        for sample in samples {
            try sample.write(to: url)
            let moved = try RecordingContinuity.preserveStaleRecording(at: url)
            precondition(moved && !files.fileExists(atPath: url.path))
        }
        let copies = try files.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
        let contents = try copies.map { try Data(contentsOf: $0) }
        precondition(contents.count == samples.count && Set(contents) == Set(samples))
    }
}
