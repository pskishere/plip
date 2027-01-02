import AVFoundation
import MediaPlayer
import OSLog
import UIKit

@_silgen_name("plip_ios_video_background_event")
private func emitVideoBackgroundEvent(_ json: UnsafePointer<CChar>)

/// Readable from the remote-command handler, which is not on the main actor.
/// A handler has to refuse synchronously when this player is not the one on
/// the island, otherwise it swallows the audiobook's play and pause.
private final class VideoRemoteGate: @unchecked Sendable {
    let lock = NSLock()
    var nativeActive = false
}

private let videoRemoteGate = VideoRemoteGate()

/// Plays a local video's audio once the app is in the background, and publishes
/// the same Now Playing info the audiobook uses, so the lock screen and the
/// Dynamic Island show play, pause, and the 15 second skips.
@MainActor
private final class IOSVideoBackground: NSObject {
    static let shared = IOSVideoBackground()

    private let log = Logger(subsystem: "com.pskishere.plip", category: "VideoBackground")
    private let audioSession = AVAudioSession.sharedInstance()
    private var player: AVPlayer?
    private var liveStatusObserver: NSKeyValueObservation?
    private var liveTracksObserver: NSKeyValueObservation?
    private var liveSeekInFlight = false
    private var liveRetriedWithoutMimeOverride = false
    private var pendingLiveStartPosition: Double?
    private var activeHardlinkPath: String?
    private var standbyPlayer: AVPlayer?
    private var standbyPath = ""
    private var standbyStatusObserver: NSKeyValueObservation?
    private var standbyTracksObserver: NSKeyValueObservation?
    private var standbyTargetTime: Double = -1
    private var standbySeeking = false
    private var audioCategoryPrepared = false
    private var resumeAfterInterruption = false
    private var session: UInt64 = 0
    private var path = ""
    private var mime = ""
    private var position = 0.0
    private var positionUpdatedAt: TimeInterval = 0
    private var rate: Float = 1
    private var duration = 0.0
    private var title = ""
    private var author = ""
    private var subtitle = ""
    private var coverDataUrl: String?
    private var privateBook = false
    private var wantsPlayback = false
    private var nativeActive = false
    private var inBackground = false
    /// The reader has closed. Playback stays up in the foreground, and coming
    /// back to the app must not hand it back to a page that is gone.
    private var detached = false
    private var audioSessionActive = false
    private var configured = false
    private var handoff: String?
    private var artwork: MPMediaItemArtwork?
    private var artworkPath = ""
    private var artworkRevision: UInt64 = 0
    private var lastPublishedFace = ""
    private var lastPublishedRate: Float = -1
    private var lastPublishedDuration = -1.0
    private var lastPublishedElapsed = -1.0
    private var lastPublishedUptime: TimeInterval = 0
    private var clockObserver: Any?
    private weak var clockObserverPlayer: AVPlayer?
    private var endObserver: NSObjectProtocol?
    private var backgroundWatchdogTimers: [Timer] = []
    private var handoffTaskTimer: Timer?
    private var handoffTask: UIBackgroundTaskIdentifier = .invalid

    func handle(_ raw: String) {
        guard let data = raw.data(using: .utf8),
              let request = try? JSONDecoder().decode(VideoCommand.self, from: data) else { return }
        switch request.kind {
        case "arm":
            guard let requestPath = request.path, !requestPath.isEmpty else { return }
            let pathChanged = requestPath != path
            let sessionChanged = request.session != session || pathChanged
            session = request.session ?? session
            path = requestPath
            mime = request.mime ?? ""
            rate = clampedRate(request.rate)
            if let nextDuration = request.duration, nextDuration > 0 { duration = nextDuration }
            if let nextTitle = request.title, !nextTitle.isEmpty { title = nextTitle }
            author = request.author ?? ""
            subtitle = request.subtitle ?? ""
            coverDataUrl = request.coverDataUrl
            privateBook = request.privateBook ?? false
            // Re-attaching the reader to the exact file already playing natively:
            // keep audio flowing uninterrupted and push the live playhead back to
            // WebView so muted <video> snaps onto the live frame with 0ms audio gap.
            if nativeActive && !pathChanged {
                detached = false
                if let playing = request.playing, playing != wantsPlayback {
                    wantsPlayback = playing
                    applyToLivePlayer(forceSeek: false, wasPlaying: !playing)
                } else {
                    publishNowPlaying()
                }
                startClockObserver()
                emit(snapshot(active: true))
                return
            }
            if nativeActive && pathChanged {
                stopNative(keepHandoff: false, keepAudioSession: false)
            }
            position = max(0, request.position ?? position)
            positionUpdatedAt = ProcessInfo.processInfo.systemUptime
            wantsPlayback = request.playing ?? false
            detached = false
            if sessionChanged {
                removeActiveHardlink(exceptFor: requestPath)
                artwork = makeArtwork(coverDataUrl)
                artworkRevision &+= 1
                artworkPath = artwork != nil ? path : ""
                if artwork == nil { extractFallbackArtwork(for: path, mime: mime, at: position) }
            }
            if wantsPlayback, !plipAudiobookOwnsPlayback() {
                beginNativePlayback()
            } else {
                prepareStandby()
                warmSeekStandby(to: position, force: sessionChanged)
            }
        case "sync":
            guard request.session == nil || request.session == session else { return }
            let previousWantsPlayback = wantsPlayback
            let forceSeek = request.forceSeek ?? false
            if let next = request.rate { rate = clampedRate(next) }
            if let next = request.duration, next > 0 { duration = next }
            if let playing = request.playing { wantsPlayback = playing }
            if let next = request.subtitle { subtitle = next }
            if let next = request.title, !next.isEmpty { title = next }
            if let next = request.author { author = next }
            if !nativeActive || forceSeek {
                position = max(0, request.position ?? position)
                if !nativeActive { positionUpdatedAt = ProcessInfo.processInfo.systemUptime }
            } else if !previousWantsPlayback && wantsPlayback, let nextPos = request.position, nextPos >= 0 {
                // Resuming from paused state after an explicit seek while paused.
                let current = player?.currentTime().seconds
                if current == nil || !(current!.isFinite) || abs(current! - nextPos) > 0.25 {
                    position = nextPos
                }
            }
            if nativeActive {
                applyToLivePlayer(forceSeek: forceSeek, wasPlaying: previousWantsPlayback)
            } else if wantsPlayback, !path.isEmpty, !plipAudiobookOwnsPlayback() {
                beginNativePlayback()
            } else {
                prepareStandby()
                warmSeekStandby(to: position, force: forceSeek)
            }
        case "detach":
            // The reader closed. Native audio keeps playing uninterrupted in both
            // foreground and background without waiting for a lifecycle event.
            guard request.session == nil || request.session == session else { return }
            let previousWantsPlayback = wantsPlayback
            if !nativeActive {
                position = max(0, request.position ?? position)
                positionUpdatedAt = ProcessInfo.processInfo.systemUptime
            }
            if let next = request.rate { rate = clampedRate(next) }
            if let next = request.duration, next > 0 { duration = next }
            if let playing = request.playing { wantsPlayback = playing }
            if let next = request.subtitle { subtitle = next }
            if let next = request.title, !next.isEmpty { title = next }
            if let next = request.author { author = next }
            guard !path.isEmpty, !plipAudiobookOwnsPlayback() else { return }
            detached = true
            if nativeActive {
                if wantsPlayback != previousWantsPlayback {
                    applyToLivePlayer(forceSeek: false, wasPlaying: previousWantsPlayback)
                } else {
                    publishNowPlaying()
                }
            } else if wantsPlayback {
                beginNativePlayback()
            } else {
                prepareStandby()
            }
        case "disarm":
            guard request.session == nil || request.session == session else { return }
            wantsPlayback = false
            detached = false
            if nativeActive { stopNative(keepHandoff: false, keepAudioSession: false) }
            else { deactivateAudioSessionIfNeeded(notifyOthers: true) }
            audioCategoryPrepared = false
            clearStandby()
            removeActiveHardlink()
            path = ""
        default:
            break
        }
    }

    /// Native AVPlayer already owns audio continuously while playing, so
    /// resigning active requires no audio handoff. Only fall back if playback
    /// had not yet spun up natively.
    func applicationWillResignActive() {
        guard wantsPlayback, !path.isEmpty, !nativeActive else { return }
        guard !plipAudiobookOwnsPlayback() else { return }
        beginNativePlayback()
    }

    /// Entering background: pause the foreground WebView clock emitter (saves
    /// CPU/IPC in background) and verify playback silently without rewriting
    /// AVAudioSession or MPNowPlayingInfoCenter unless recovery is needed.
    func applicationDidEnterBackground() {
        guard !inBackground else { return }
        inBackground = true
        stopClockObserver()
        guard wantsPlayback, !path.isEmpty else { return }
        guard !plipAudiobookOwnsPlayback() else { return }
        if nativeActive {
            verifyBackgroundPlayback()
            scheduleBackgroundWatchdogs()
            return
        }
        beginNativePlayback()
        scheduleBackgroundWatchdogs()
    }

    private func cancelBackgroundWatchdogs() {
        for timer in backgroundWatchdogTimers { timer.invalidate() }
        backgroundWatchdogTimers.removeAll()
    }

    /// Verify native audio & Now Playing silently; a complete no-op when already
    /// playing cleanly so SpringBoard never re-animates the Dynamic Island.
    private func verifyBackgroundPlayback() {
        guard nativeActive, wantsPlayback, let player else { return }
        if let item = player.currentItem { disableVideoTracks(of: item) }
        let audioStalled = !liveSeekInFlight
            && pendingLiveStartPosition == nil
            && (player.rate == 0 || player.timeControlStatus != .playing)
        if audioStalled {
            try? activateAudioSession(force: true)
            player.playImmediately(atRate: rate)
        }
        if audioStalled || nowPlayingNeedsRecovery() {
            setCommandsEnabled(true)
            publishNowPlaying(force: true)
        }
    }

    private func nowPlayingNeedsRecovery() -> Bool {
        let center = MPNowPlayingInfoCenter.default()
        guard let current = center.nowPlayingInfo,
              (current[MPMediaItemPropertyTitle] as? String) == title,
              (current[MPNowPlayingInfoPropertyMediaType] as? UInt) == MPNowPlayingInfoMediaType.audio.rawValue
        else {
            return true
        }
        let expectedState: MPNowPlayingPlaybackState = wantsPlayback ? .playing : .paused
        if center.playbackState != expectedState { return true }
        let reportedRate = (current[MPNowPlayingInfoPropertyPlaybackRate] as? NSNumber)?.floatValue ?? -1
        let expectedRate: Float = wantsPlayback ? rate : 0
        return abs(reportedRate - expectedRate) > 0.01
    }

    private func scheduleBackgroundWatchdogs() {
        cancelBackgroundWatchdogs()
        let timer = Timer(timeInterval: 0.5, repeats: false) { _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    IOSVideoBackground.shared.verifyBackgroundPlayback()
                }
            }
        }
        backgroundWatchdogTimers.append(timer)
        RunLoop.main.add(timer, forMode: .common)
    }

    /// Returning to foreground: keep native AVPlayer streaming seamlessly
    /// (zero audio interruption) and immediately push the live playhead so the
    /// muted WebView <video> snaps its visual frame into sync.
    func applicationDidBecomeActive() {
        inBackground = false
        cancelBackgroundWatchdogs()
        guard nativeActive else { return }
        startClockObserver()
        if nowPlayingNeedsRecovery() { publishNowPlaying(force: true) }
        emit(snapshot(active: true))
    }

    /// Return the current native playhead without tearing down continuous native
    /// audio playback.
    func takeover() -> String {
        detached = false
        self.handoff = nil
        guard nativeActive else { return #"{"active":false}"# }
        startClockObserver()
        return snapshot(active: true)
    }

    /// Where the native player is, without stopping it. The in-app bar polls this.
    func status() -> String {
        if path.isEmpty && !nativeActive { return #"{"active":false}"# }
        if !nativeActive && !detached { return #"{"active":false}"# }
        return snapshot(active: true)
    }

    func stopBecauseAudiobookStarted() {
        wantsPlayback = false
        detached = false
        let wasActive = nativeActive
        if nativeActive { stopNative(keepHandoff: false, keepAudioSession: true) }
        else { audioSessionActive = false }
        audioCategoryPrepared = false
        clearStandby()
        removeActiveHardlink()
        path = ""
        if wasActive { emit(snapshot(active: false)) }
    }

    private func beginHandoffTask() {
        endHandoffTask()
        handoffTask = UIApplication.shared.beginBackgroundTask(withName: "plip.video.handoff") {
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    IOSVideoBackground.shared.endHandoffTask()
                }
            }
        }
    }

    /// Keep the background assertion alive briefly after playImmediately() so
    /// iOS never suspends the app before CoreAudio renders the first audio buffer.
    private func scheduleEndHandoffTask() {
        handoffTaskTimer?.invalidate()
        let timer = Timer(timeInterval: 4.0, repeats: false) { _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    IOSVideoBackground.shared.endHandoffTask()
                }
            }
        }
        handoffTaskTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func endHandoffTask() {
        handoffTaskTimer?.invalidate()
        handoffTaskTimer = nil
        guard handoffTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(handoffTask)
        handoffTask = .invalid
    }

    private func deactivateAudioSessionIfNeeded(notifyOthers: Bool) {
        guard audioSessionActive else { return }
        audioSessionActive = false
        if notifyOthers {
            try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
        } else {
            try? audioSession.setActive(false)
        }
    }

    nonisolated private static func mediaExtension(for mime: String) -> String {
        switch mime.lowercased() {
        case "video/quicktime": return "mov"
        case "audio/mpeg": return "mp3"
        case "audio/wav": return "wav"
        case "audio/aac": return "aac"
        case "audio/mp4": return "m4a"
        default: return "mp4"
        }
    }

    /// Same-directory APFS hardlink (same inode, same sandbox directory, zero
    /// extra disk bytes) giving `.bin` archive files a real media extension so
    /// iOS AVURLAsset + mediaserverd open them natively across all iOS versions
    /// without cross-directory symlinks or undocumented MIME keys.
    nonisolated private static func sameDirHardlinkURL(for filePath: String, mime fileMime: String) -> URL? {
        let original = URL(fileURLWithPath: filePath)
        guard original.pathExtension.lowercased() == "bin" else { return nil }
        let stem = original.deletingPathExtension().lastPathComponent
        guard !stem.isEmpty else { return nil }
        let ext = mediaExtension(for: fileMime)
        let dir = original.deletingLastPathComponent()
        let link = dir.appendingPathComponent(".plip-bg-\(stem).\(ext)")
        let fm = FileManager.default
        if fm.fileExists(atPath: link.path) {
            if let origAttrs = try? fm.attributesOfItem(atPath: original.path),
               let linkAttrs = try? fm.attributesOfItem(atPath: link.path),
               let origInode = origAttrs[.systemFileNumber] as? NSNumber,
               let linkInode = linkAttrs[.systemFileNumber] as? NSNumber,
               origInode == linkInode {
                return link
            }
            try? fm.removeItem(at: link)
        }
        do {
            try fm.linkItem(at: original, to: link)
            return link
        } catch {
            return nil
        }
    }

    private func removeActiveHardlink(exceptFor nextFilePath: String? = nil) {
        let keepStem = nextFilePath.flatMap { path -> String? in
            let url = URL(fileURLWithPath: path)
            return url.pathExtension.lowercased() == "bin" ? url.deletingPathExtension().lastPathComponent : nil
        }
        let fm = FileManager.default
        if let active = activeHardlinkPath {
            let activeName = URL(fileURLWithPath: active).lastPathComponent
            if keepStem == nil || !activeName.hasPrefix(".plip-bg-\(keepStem!).") {
                try? fm.removeItem(atPath: active)
                activeHardlinkPath = nil
            }
        }
        let referencePath = nextFilePath ?? (path.isEmpty ? nil : path)
        guard let referencePath else { return }
        let dir = URL(fileURLWithPath: referencePath).deletingLastPathComponent()
        guard let entries = try? fm.contentsOfDirectory(atPath: dir.path) else { return }
        for name in entries where name.hasPrefix(".plip-bg-") {
            if let keepStem, name.hasPrefix(".plip-bg-\(keepStem).") { continue }
            try? fm.removeItem(at: dir.appendingPathComponent(name))
        }
    }

    nonisolated private static func assetURLAndOptions(
        for filePath: String,
        mime fileMime: String,
        useMimeOverride: Bool = true
    ) -> (URL, [String: Any], String?) {
        let concreteMime = (fileMime.isEmpty || fileMime == "application/octet-stream") ? nil : fileMime
        let effectiveMime = concreteMime ?? "video/mp4"
        if let hardlink = sameDirHardlinkURL(for: filePath, mime: effectiveMime) {
            var options: [String: Any] = [:]
            if useMimeOverride, let concreteMime {
                if #available(iOS 17.0, *) {
                    options[AVURLAssetOverrideMIMETypeKey] = concreteMime
                }
            }
            return (hardlink, options, hardlink.path)
        }
        var options: [String: Any] = [:]
        if useMimeOverride {
            if #available(iOS 17.0, *) {
                options[AVURLAssetOverrideMIMETypeKey] = effectiveMime
            } else {
                options["AVURLAssetOutOfBandMIMETypeKey"] = effectiveMime
            }
        }
        return (URL(fileURLWithPath: filePath), options, nil)
    }

    private func buildAudioOnlyPlayer(
        for filePath: String,
        mime fileMime: String,
        useMimeOverride: Bool = true
    ) -> (AVPlayer, AVPlayerItem)? {
        guard FileManager.default.fileExists(atPath: filePath) else { return nil }
        let (url, options, hardlinkPath) = Self.assetURLAndOptions(
            for: filePath,
            mime: fileMime,
            useMimeOverride: useMimeOverride
        )
        if let hardlinkPath { activeHardlinkPath = hardlinkPath }
        let asset = AVURLAsset(url: url, options: options)
        let item = AVPlayerItem(asset: asset)
        item.audioTimePitchAlgorithm = .timeDomain
        item.preferredForwardBufferDuration = 6.0
        let created = AVPlayer(playerItem: item)
        created.automaticallyWaitsToMinimizeStalling = false
        created.preventsDisplaySleepDuringVideoPlayback = false
        created.allowsExternalPlayback = false
        disableVideoTracks(of: item)
        return (created, item)
    }

    private func disableVideoTracks(of item: AVPlayerItem) {
        for track in item.tracks where track.assetTrack?.mediaType == .video {
            track.isEnabled = false
        }
    }

    private func disableActiveVideoTracks() {
        if let item = standbyPlayer?.currentItem { disableVideoTracks(of: item) }
        if let item = player?.currentItem { disableVideoTracks(of: item) }
    }

    private func standbyBecameReady() {
        disableActiveVideoTracks()
        if !nativeActive, wantsPlayback {
            warmSeekStandby(to: projectedPosition(), force: true)
        }
    }

    /// Keep the paused standby player pre-positioned near the live playhead so
    /// its forward audio buffer stays hot in RAM across background handoff.
    private func warmSeekStandby(to targetSeconds: Double, force: Bool = false) {
        guard !nativeActive,
              let standby = standbyPlayer,
              let item = standby.currentItem,
              item.status == .readyToPlay else { return }
        let upper = duration > 0 ? duration : targetSeconds
        let clamped = min(max(0, targetSeconds), max(upper, 0))
        if !force {
            if standbySeeking { return }
            if standbyTargetTime >= 0,
               clamped >= standbyTargetTime - 0.5,
               clamped <= standbyTargetTime + 2.5 {
                return
            }
        }
        standbySeeking = true
        standbyTargetTime = clamped
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        let tolerance = CMTime(seconds: force ? 0.15 : 0.35, preferredTimescale: 600)
        standby.seek(to: target, toleranceBefore: tolerance, toleranceAfter: tolerance) { [weak standby] _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let shared = IOSVideoBackground.shared
                    if shared.standbyPlayer === standby {
                        shared.standbySeeking = false
                    }
                }
            }
        }
    }

    /// Pre-load the container and disable video tracks while the WebView is still
    /// playing, so background handoff only needs an audio-only seek instead of a
    /// cold asset load plus GOP keyframe decode.
    private func prepareStandby() {
        guard !nativeActive, !path.isEmpty else { return }
        if standbyPath == path, standbyPlayer != nil { return }
        clearStandby()
        guard let (created, item) = buildAudioOnlyPlayer(for: path, mime: mime) else { return }
        standbyPath = path
        standbyPlayer = created
        standbyStatusObserver = item.observe(\.status, options: [.initial, .new]) { [weak created] observed, _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let shared = IOSVideoBackground.shared
                    guard let created, shared.standbyPlayer === created else { return }
                    if observed.status == .readyToPlay {
                        shared.standbyBecameReady()
                    } else if observed.status == .failed {
                        shared.log.error("Standby item failed: \(String(describing: observed.error), privacy: .public)")
                        shared.clearStandby()
                    }
                }
            }
        }
        standbyTracksObserver = item.observe(\.tracks, options: [.initial, .new]) { _, _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    IOSVideoBackground.shared.disableActiveVideoTracks()
                }
            }
        }
    }

    private func clearStandby() {
        standbyStatusObserver?.invalidate()
        standbyStatusObserver = nil
        standbyTracksObserver?.invalidate()
        standbyTracksObserver = nil
        standbyTargetTime = -1
        standbySeeking = false
        standbyPlayer?.pause()
        standbyPlayer?.replaceCurrentItem(with: nil)
        standbyPlayer = nil
        standbyPath = ""
    }

    /// Advance the last reported foreground playhead by the elapsed monotonic
    /// time since `arm`/`sync`, so OS background handoff lands on the live word
    /// instead of replaying up to a second of audio.
    private func projectedPosition() -> Double {
        guard wantsPlayback, positionUpdatedAt > 0 else { return position }
        let elapsed = max(0, ProcessInfo.processInfo.systemUptime - positionUpdatedAt)
        let advanced = position + min(1.5, elapsed) * Double(rate)
        if duration > 0 { return min(duration, advanced) }
        return advanced
    }

    private func startClockObserver() {
        stopClockObserver()
        guard nativeActive, !inBackground, let player else { return }
        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        clockObserverPlayer = player
        clockObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { _ in
            MainActor.assumeIsolated {
                let shared = IOSVideoBackground.shared
                guard shared.nativeActive, !shared.inBackground, shared.wantsPlayback, !shared.liveSeekInFlight else { return }
                shared.emit(shared.snapshot(active: true))
            }
        }
    }

    private func stopClockObserver() {
        if let token = clockObserver, let observedPlayer = clockObserverPlayer {
            observedPlayer.removeTimeObserver(token)
        }
        clockObserver = nil
        clockObserverPlayer = nil
    }

    private func startLivePlayback(on player: AVPlayer) {
        liveSeekInFlight = false
        pendingLiveStartPosition = nil
        guard nativeActive, self.player === player else {
            endHandoffTask()
            return
        }
        if let currentItem = player.currentItem { disableVideoTracks(of: currentItem) }
        player.playImmediately(atRate: wantsPlayback ? rate : 0)
        publishNowPlaying()
        startClockObserver()
        emit(snapshot(active: true))
        scheduleEndHandoffTask()
    }

    private func seekAndStartLive(_ player: AVPlayer, to targetSeconds: Double) {
        if targetSeconds <= 0.05 {
            startLivePlayback(on: player)
            return
        }
        liveSeekInFlight = true
        pendingLiveStartPosition = nil
        let target = CMTime(seconds: targetSeconds, preferredTimescale: 600)
        let tolerance = CMTime(seconds: 0.15, preferredTimescale: 600)
        player.seek(to: target, toleranceBefore: tolerance, toleranceAfter: tolerance) { [weak self, weak player] _ in
            let finish: @MainActor () -> Void = {
                guard let self, let player else { return }
                self.startLivePlayback(on: player)
            }
            if Thread.isMainThread {
                MainActor.assumeIsolated { finish() }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { finish() }
                }
            }
        }
    }

    private func beginNativePlayback(retryWithoutMimeOverride: Bool = false) {
        let player: AVPlayer
        let item: AVPlayerItem
        let wasWarmed: Bool
        let wasSeeking: Bool
        if !retryWithoutMimeOverride,
           standbyPath == path,
           let warmed = standbyPlayer,
           let warmedItem = warmed.currentItem,
           warmedItem.status != .failed {
            player = warmed
            item = warmedItem
            wasWarmed = true
            wasSeeking = standbySeeking
            standbyStatusObserver?.invalidate()
            standbyStatusObserver = nil
            standbyTracksObserver?.invalidate()
            standbyTracksObserver = nil
            standbyPlayer = nil
            standbyPath = ""
            standbyTargetTime = -1
            standbySeeking = false
            disableVideoTracks(of: item)
        } else {
            wasWarmed = false
            wasSeeking = false
            clearStandby()
            guard let built = buildAudioOnlyPlayer(
                for: path,
                mime: mime,
                useMimeOverride: !retryWithoutMimeOverride
            ) else {
                log.error("Could not build native player for path")
                return
            }
            player = built.0
            item = built.1
        }
        liveRetriedWithoutMimeOverride = retryWithoutMimeOverride
        pendingLiveStartPosition = nil
        let startPosition = projectedPosition()
        position = startPosition
        self.player = player
        liveStatusObserver?.invalidate()
        liveTracksObserver?.invalidate()
        liveTracksObserver = item.observe(\.tracks, options: [.initial, .new]) { _, _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    IOSVideoBackground.shared.disableActiveVideoTracks()
                }
            }
        }
        liveStatusObserver = item.observe(\.status, options: [.initial, .new]) { [weak player] observed, _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let shared = IOSVideoBackground.shared
                    guard let player, shared.nativeActive, shared.player === player else { return }
                    if observed.status == .readyToPlay {
                        shared.disableVideoTracks(of: observed)
                        if let pending = shared.pendingLiveStartPosition {
                            shared.seekAndStartLive(player, to: pending)
                        } else if shared.wantsPlayback && !shared.liveSeekInFlight && player.rate == 0 {
                            player.playImmediately(atRate: shared.rate)
                            shared.publishNowPlaying()
                        }
                    } else if observed.status == .failed {
                        shared.log.error("Live item failed (noMimeRetry=\(shared.liveRetriedWithoutMimeOverride)): \(String(describing: observed.error), privacy: .public)")
                        if !shared.liveRetriedWithoutMimeOverride, shared.wantsPlayback, !shared.path.isEmpty {
                            shared.player?.pause()
                            shared.player?.replaceCurrentItem(with: nil)
                            shared.player = nil
                            shared.liveStatusObserver?.invalidate()
                            shared.liveStatusObserver = nil
                            shared.liveTracksObserver?.invalidate()
                            shared.liveTracksObserver = nil
                            shared.liveSeekInFlight = false
                            shared.pendingLiveStartPosition = nil
                            shared.beginNativePlayback(retryWithoutMimeOverride: true)
                        } else {
                            shared.emit(shared.snapshot(active: false, unsupported: true))
                            shared.stopNative(keepHandoff: false, keepAudioSession: false)
                        }
                    }
                }
            }
        }
        setNativeActive(true)
        plipYieldAudiobookRemote(true)
        configureControls()
        setCommandsEnabled(true)
        observeEnd(of: item)
        beginHandoffTask()
        do {
            try activateAudioSession(force: true)
        } catch {
            log.error("activateAudioSession failed: \(String(describing: error), privacy: .public)")
            audioSessionActive = false
            audioCategoryPrepared = false
            do {
                try activateAudioSession(force: true)
            } catch {
                log.error("activateAudioSession retry failed: \(String(describing: error), privacy: .public)")
                stopNative(keepHandoff: false, keepAudioSession: false)
                return
            }
        }
        let current = player.currentTime().seconds
        let alreadyAligned = wasWarmed
            && item.status == .readyToPlay
            && !wasSeeking
            && current.isFinite
            && abs(current - startPosition) <= 0.35
        if item.status == .readyToPlay {
            if startPosition <= 0.05 || alreadyAligned {
                startLivePlayback(on: player)
            } else {
                seekAndStartLive(player, to: startPosition)
            }
        } else if startPosition <= 0.05 {
            startLivePlayback(on: player)
        } else {
            // Defer seeking until .readyToPlay so AVPlayer never drops the seek on
            // an .unknown item; publish Now Playing immediately so the system card
            // stays attached while the item finishes opening.
            liveSeekInFlight = true
            pendingLiveStartPosition = startPosition
            publishNowPlaying()
        }
    }

    private func applyToLivePlayer(forceSeek: Bool = false, wasPlaying: Bool = false) {
        guard let player else { return }
        let current = player.currentTime().seconds
        let seekThreshold = forceSeek ? 0.05 : 0.25
        let shouldSeek = (forceSeek || (!wasPlaying && wantsPlayback))
            && (!current.isFinite || abs(current - position) > seekThreshold)
        if shouldSeek {
            liveSeekInFlight = true
            let target = CMTime(seconds: position, preferredTimescale: 600)
            let tolerance = CMTime(seconds: forceSeek ? 0.05 : 0.15, preferredTimescale: 600)
            player.seek(to: target, toleranceBefore: tolerance, toleranceAfter: tolerance) { [weak self, weak player] _ in
                let finish: @MainActor () -> Void = {
                    guard let self, let player, self.nativeActive, self.player === player else { return }
                    self.liveSeekInFlight = false
                    if self.wantsPlayback {
                        try? self.activateAudioSession(force: false)
                        player.playImmediately(atRate: self.rate)
                    } else {
                        player.pause()
                    }
                    self.publishNowPlaying(force: true)
                    self.emit(self.snapshot(active: true))
                }
                if Thread.isMainThread {
                    MainActor.assumeIsolated { finish() }
                } else {
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated { finish() }
                    }
                }
            }
            return
        }
        if wantsPlayback {
            if !wasPlaying || player.rate == 0 || player.timeControlStatus != .playing {
                try? activateAudioSession(force: !audioSessionActive)
                player.playImmediately(atRate: rate)
            } else if abs(player.rate - rate) > 0.01 {
                player.rate = rate
            }
        } else {
            player.pause()
        }
        publishNowPlaying()
        emit(snapshot(active: true))
    }

    private func observeEnd(of item: AVPlayerItem) {
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
        ) { [weak self] _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.wantsPlayback = false
                    self.position = self.duration > 0 ? self.duration : self.position
                    self.player?.pause()
                    self.publishNowPlaying(force: true)
                    self.emit(self.snapshot(active: true, ended: true))
                }
            }
        }
    }

    private func configureControls() {
        guard !configured else { return }
        configured = true
        UIApplication.shared.beginReceivingRemoteControlEvents()
        let commands = MPRemoteCommandCenter.shared()
        commands.skipBackwardCommand.preferredIntervals = [15]
        commands.skipForwardCommand.preferredIntervals = [15]
        commands.playCommand.addTarget { [weak self] _ in self?.remote { $0.resume() } ?? .commandFailed }
        commands.pauseCommand.addTarget { [weak self] _ in self?.remote { $0.pauseNativeKeepSession() } ?? .commandFailed }
        commands.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.remote { $0.wantsPlayback ? $0.pauseNativeKeepSession() : $0.resume() } ?? .commandFailed
        }
        commands.skipBackwardCommand.addTarget { [weak self] _ in self?.remote { $0.skip(-15) } ?? .commandFailed }
        commands.skipForwardCommand.addTarget { [weak self] _ in self?.remote { $0.skip(15) } ?? .commandFailed }
        commands.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            return self?.remote { $0.seek(event.positionTime) } ?? .commandFailed
        }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(willResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(willResignActive), name: UIScene.willDeactivateNotification, object: nil)
        center.addObserver(self, selector: #selector(enteredBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(enteredBackground), name: UIScene.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(becameActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(becameActive), name: UIScene.didActivateNotification, object: nil)
        center.addObserver(self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification, object: audioSession)
        center.addObserver(self, selector: #selector(mediaServicesReset), name: AVAudioSession.mediaServicesWereResetNotification, object: audioSession)
        #if compiler(>=6.4)
        if #available(iOS 27.0, *) {
            center.addObserver(self, selector: #selector(becameInactive(_:)), name: AVAudioSession.didBecomeInactiveNotification, object: audioSession)
            center.addObserver(self, selector: #selector(resumptionRecommended(_:)), name: AVAudioSession.resumptionRecommendationNotification, object: audioSession)
        } else {
            center.addObserver(self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification, object: audioSession)
        }
        #else
        center.addObserver(self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification, object: audioSession)
        #endif
    }

    #if compiler(>=6.4)
    @available(iOS 27.0, *)
    @objc private nonisolated func becameInactive(_ notification: Notification) {
        guard let context = notification.userInfo?[AVAudioSession.deactivationContextKey] as? AVAudioSession.DeactivationContext,
              context.source == .system else { return }
        DispatchQueue.main.async {
            let player = IOSVideoBackground.shared
            guard player.nativeActive else { return }
            let wasPlaying = player.wantsPlayback
            player.pauseNativeKeepSession()
            player.resumeAfterInterruption = wasPlaying
        }
    }

    @available(iOS 27.0, *)
    @objc private nonisolated func resumptionRecommended(_ notification: Notification) {
        guard let context = notification.userInfo?[AVAudioSession.resumptionContextKey] as? AVAudioSession.ResumptionContext,
              context.recommendation == .shouldResume else { return }
        DispatchQueue.main.async {
            let player = IOSVideoBackground.shared
            guard player.nativeActive, player.resumeAfterInterruption else { return }
            player.resumeAfterInterruption = false
            player.resume()
        }
    }
    #endif

    private func installLifecycleIfNeeded() {
        // Observers are installed with the remote commands, but a playback that
        // never reaches the background still has to hear the transition. Arming
        // installs them once, even before the player exists.
        configureControls()
    }

    @objc private nonisolated func willResignActive() {
        if Thread.isMainThread {
            MainActor.assumeIsolated { IOSVideoBackground.shared.applicationWillResignActive() }
        } else {
            DispatchQueue.main.async { IOSVideoBackground.shared.applicationWillResignActive() }
        }
    }

    @objc private nonisolated func enteredBackground() {
        if Thread.isMainThread {
            MainActor.assumeIsolated { IOSVideoBackground.shared.applicationDidEnterBackground() }
        } else {
            DispatchQueue.main.async { IOSVideoBackground.shared.applicationDidEnterBackground() }
        }
    }

    @objc private nonisolated func becameActive() {
        DispatchQueue.main.async { IOSVideoBackground.shared.applicationDidBecomeActive() }
    }

    @objc private nonisolated func routeChanged(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
              reason == .oldDeviceUnavailable else { return }
        DispatchQueue.main.async {
            let player = IOSVideoBackground.shared
            guard player.nativeActive, player.wantsPlayback else { return }
            player.pauseNativeKeepSession()
        }
    }

    @objc private nonisolated func mediaServicesReset() {
        DispatchQueue.main.async {
            let player = IOSVideoBackground.shared
            player.audioSessionActive = false
            player.audioCategoryPrepared = false
            player.clearStandby()
            guard player.nativeActive else { return }
            player.pauseNativeKeepSession()
            player.stopNative(keepHandoff: false, keepAudioSession: false)
        }
    }

    @objc private nonisolated func interrupted(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            if let reasonRaw = notification.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt,
               let reason = AVAudioSession.InterruptionReason(rawValue: reasonRaw),
               reason == .appWasSuspended {
                return
            }
        }
        let shouldResume = AVAudioSession.InterruptionOptions(rawValue:
            notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        ).contains(.shouldResume)
        DispatchQueue.main.async {
            let player = IOSVideoBackground.shared
            guard player.nativeActive else { return }
            if type == .began {
                let wasPlaying = player.wantsPlayback
                player.pauseNativeKeepSession()
                player.resumeAfterInterruption = wasPlaying
            } else if type == .ended {
                let resumeNow = player.resumeAfterInterruption && shouldResume
                player.resumeAfterInterruption = false
                if resumeNow { player.resume() }
            }
        }
    }

    private nonisolated func remote(_ action: @escaping @MainActor @Sendable (IOSVideoBackground) -> Void) -> MPRemoteCommandHandlerStatus {
        videoRemoteGate.lock.lock()
        let active = videoRemoteGate.nativeActive
        videoRemoteGate.lock.unlock()
        guard active else { return .commandFailed }
        DispatchQueue.main.async { action(self) }
        return .success
    }

    private func setNativeActive(_ active: Bool) {
        nativeActive = active
        videoRemoteGate.lock.lock()
        videoRemoteGate.nativeActive = active
        videoRemoteGate.lock.unlock()
    }

    private func setCommandsEnabled(_ enabled: Bool) {
        let commands = MPRemoteCommandCenter.shared()
        for command in [commands.playCommand, commands.pauseCommand, commands.togglePlayPauseCommand,
                        commands.skipBackwardCommand, commands.skipForwardCommand] {
            if command.isEnabled != enabled { command.isEnabled = enabled }
        }
    }

    private func resume() {
        guard nativeActive else { return }
        resumeAfterInterruption = false
        wantsPlayback = true
        try? activateAudioSession(force: true)
        player?.playImmediately(atRate: rate)
        publishNowPlaying(force: true)
        emit(snapshot(active: true))
    }

    private func pauseNativeKeepSession() {
        guard nativeActive else { return }
        resumeAfterInterruption = false
        if let current = player?.currentTime().seconds, current.isFinite { position = current }
        wantsPlayback = false
        player?.pause()
        publishNowPlaying(force: true)
        emit(snapshot(active: true))
    }

    private func seek(_ time: Double) {
        guard nativeActive else { return }
        let upper = duration > 0 ? duration : time
        position = min(max(0, time), max(upper, 0))
        liveSeekInFlight = true
        let target = CMTime(seconds: position, preferredTimescale: 600)
        let tolerance = CMTime(seconds: 0.1, preferredTimescale: 600)
        player?.seek(to: target, toleranceBefore: tolerance, toleranceAfter: tolerance) { [weak self] _ in
            let finish: @MainActor () -> Void = {
                guard let self, self.nativeActive else { return }
                self.liveSeekInFlight = false
                self.publishNowPlaying(force: true)
                self.emit(self.snapshot(active: true))
            }
            if Thread.isMainThread {
                MainActor.assumeIsolated { finish() }
            } else {
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { finish() }
                }
            }
        }
        publishNowPlaying(force: true)
        emit(snapshot(active: true))
    }

    private func skip(_ delta: Double) {
        let current = player?.currentTime().seconds
        let base = (current?.isFinite == true ? current! : position)
        seek(base + delta)
    }

    private func stopNative(keepHandoff: Bool, keepAudioSession: Bool = false) {
        if let current = player?.currentTime().seconds, current.isFinite { position = current }
        inBackground = false
        stopClockObserver()
        cancelBackgroundWatchdogs()
        resumeAfterInterruption = false
        endHandoffTask()
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
        liveStatusObserver?.invalidate()
        liveStatusObserver = nil
        liveTracksObserver?.invalidate()
        liveTracksObserver = nil
        liveSeekInFlight = false
        pendingLiveStartPosition = nil
        lastPublishedFace = ""
        lastPublishedRate = -1
        lastPublishedDuration = -1
        lastPublishedElapsed = -1
        lastPublishedUptime = 0
        standbyStatusObserver?.invalidate()
        standbyStatusObserver = nil
        standbyTracksObserver?.invalidate()
        standbyTracksObserver = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        setNativeActive(false)
        if !keepAudioSession {
            deactivateAudioSessionIfNeeded(notifyOthers: !keepHandoff && !wantsPlayback)
        }
        plipYieldAudiobookRemote(false)
        if !plipAudiobookOwnsPlayback() {
            setCommandsEnabled(false)
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            MPRemoteCommandCenter.shared().changePlaybackPositionCommand.isEnabled = false
        }
        if !keepHandoff {
            handoff = nil
            if !detached { clearStandby() }
        } else if !path.isEmpty {
            prepareStandby()
        }
    }

    private func publishNowPlaying(force: Bool = false) {
        guard nativeActive else { return }
        if !liveSeekInFlight && pendingLiveStartPosition == nil {
            let elapsed = player?.currentTime().seconds
            if let elapsed, elapsed.isFinite { position = elapsed }
        }
        let itemDuration = player?.currentItem?.duration.seconds
        if let itemDuration, itemDuration.isFinite, itemDuration > 0 { duration = itemDuration }
        let artist = subtitle.isEmpty ? author : subtitle
        let effectiveRate: Float = wantsPlayback ? rate : 0
        let face = "\(title)\0\(artist)\0\(author)\0\(privateBook ? 1 : 0)\0\(artworkRevision)"
        let now = ProcessInfo.processInfo.systemUptime
        let center = MPNowPlayingInfoCenter.default()
        if !force,
           !lastPublishedFace.isEmpty,
           center.nowPlayingInfo != nil,
           face == lastPublishedFace,
           abs(effectiveRate - lastPublishedRate) < 0.001,
           abs(duration - lastPublishedDuration) < 0.5 {
            let predicted = lastPublishedElapsed + max(0, now - lastPublishedUptime) * Double(lastPublishedRate)
            if abs(position - predicted) < 0.75 {
                let expectedState: MPNowPlayingPlaybackState = wantsPlayback ? .playing : .paused
                if center.playbackState != expectedState { center.playbackState = expectedState }
                return
            }
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: artist,
            MPMediaItemPropertyAlbumTitle: author,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyPlaybackRate: effectiveRate,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: rate,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
        ]
        if duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = duration }
        if #available(iOS 18, *), privateBook { info[MPNowPlayingInfoPropertyExcludeFromSuggestions] = true }
        if let artwork { info[MPMediaItemPropertyArtwork] = artwork }
        center.nowPlayingInfo = info
        let expectedState: MPNowPlayingPlaybackState = wantsPlayback ? .playing : .paused
        if center.playbackState != expectedState { center.playbackState = expectedState }
        let positionCommand = MPRemoteCommandCenter.shared().changePlaybackPositionCommand
        if !positionCommand.isEnabled { positionCommand.isEnabled = true }
        lastPublishedFace = face
        lastPublishedRate = effectiveRate
        lastPublishedDuration = duration
        lastPublishedElapsed = position
        lastPublishedUptime = now
    }

    private func snapshot(active: Bool, ended: Bool = false, unsupported: Bool = false) -> String {
        let elapsed = (!liveSeekInFlight && pendingLiveStartPosition == nil) ? player?.currentTime().seconds : nil
        let time = (elapsed?.isFinite == true ? elapsed! : position)
        var payload: [String: Any] = [
            "active": active,
            "playing": wantsPlayback,
            "time": time.isFinite ? time : 0,
            "rate": rate,
            "duration": duration.isFinite ? duration : 0,
        ]
        if ended { payload["ended"] = true }
        if unsupported { payload["unsupported"] = true }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return #"{"active":false}"# }
        return json
    }

    private func emit(_ json: String) {
        json.withCString { emitVideoBackgroundEvent($0) }
    }

    private func prepareAudioCategoryIfNeeded() {
        guard !audioCategoryPrepared, !plipAudiobookOwnsPlayback() else { return }
        if audioSession.category != .playback || audioSession.mode != .default {
            try? audioSession.setCategory(.playback, mode: .default)
        }
        audioCategoryPrepared = true
    }

    private func activateAudioSession(force: Bool = false) throws {
        if force || !audioSessionActive {
            if force || !audioCategoryPrepared || audioSession.category != .playback || audioSession.mode != .default {
                try audioSession.setCategory(.playback, mode: .default)
                audioCategoryPrepared = true
            }
            try audioSession.setActive(true)
            audioSessionActive = true
        }
    }

    private func clampedRate(_ value: Double?) -> Float {
        let rate = Float(value ?? Double(self.rate))
        if !rate.isFinite || rate <= 0 { return 1 }
        return min(2.5, max(0.5, rate))
    }

    private func makeArtwork(_ url: String?) -> MPMediaItemArtwork? {
        guard let url, url.hasPrefix("data:image/"), url.utf8.count < 2_000_000,
              let comma = url.firstIndex(of: ","),
              let data = Data(base64Encoded: String(url[url.index(after: comma)...])),
              let image = UIImage(data: data) else { return nil }
        return makeArtwork(from: image)
    }

    private func makeArtwork(from image: UIImage) -> MPMediaItemArtwork? {
        let maxDimension = max(image.size.width, image.size.height)
        guard maxDimension > 0 else { return nil }
        let factor = min(1, 512 / maxDimension)
        let size = CGSize(width: image.size.width * factor, height: image.size.height * factor)
        let rendered = UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        return MPMediaItemArtwork(boundsSize: rendered.size) { _ in rendered }
    }

    /// Extract a still frame directly from the local video file so the Lock Screen
    /// and Dynamic Island show real artwork even when WebView canvas capture is tainted.
    private func extractFallbackArtwork(for filePath: String, mime fileMime: String, at seconds: Double) {
        guard !filePath.isEmpty, artworkPath != filePath else { return }
        artworkPath = filePath
        let targetSeconds = max(0, seconds)
        DispatchQueue.global(qos: .utility).async {
            guard FileManager.default.fileExists(atPath: filePath) else { return }
            let (url, options, _) = IOSVideoBackground.assetURLAndOptions(for: filePath, mime: fileMime)
            let asset = AVURLAsset(url: url, options: options)
            let generator = AVAssetImageGenerator(asset: asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: 512, height: 512)
            let time = CMTime(seconds: targetSeconds > 0.3 ? targetSeconds : 1.0, preferredTimescale: 600)
            guard let cgImage = (try? generator.copyCGImage(at: time, actualTime: nil))
                ?? (try? generator.copyCGImage(at: .zero, actualTime: nil)) else { return }
            let uiImage = UIImage(cgImage: cgImage)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let shared = IOSVideoBackground.shared
                    guard shared.path == filePath, shared.artwork == nil else { return }
                    shared.artwork = shared.makeArtwork(from: uiImage)
                    shared.artworkRevision &+= 1
                    if shared.nativeActive { shared.publishNowPlaying() }
                }
            }
        }
    }

    /// Lifecycle observers have to exist before the first background transition,
    /// which can happen after `arm` and before `beginNativePlayback`.
    func ensureWatchingLifecycle() {
        installLifecycleIfNeeded()
    }
}

@MainActor
func plipStopVideoBackground() {
    IOSVideoBackground.shared.stopBecauseAudiobookStarted()
}

private struct VideoCommand: Decodable {
    let kind: String
    let session: UInt64?
    let path: String?
    let mime: String?
    let position: Double?
    let rate: Double?
    let duration: Double?
    let title: String?
    let author: String?
    let subtitle: String?
    let coverDataUrl: String?
    let privateBook: Bool?
    let playing: Bool?
    let forceSeek: Bool?
}

@_cdecl("plip_ios_video_background_command")
public func plipIOSVideoBackgroundCommand(_ json: UnsafePointer<CChar>) {
    let text = String(cString: json)
    DispatchQueue.main.async {
        IOSVideoBackground.shared.ensureWatchingLifecycle()
        IOSVideoBackground.shared.handle(text)
    }
}

@_cdecl("plip_ios_video_background_takeover")
public func plipIOSVideoBackgroundTakeover() -> UnsafeMutablePointer<CChar>? {
    let read = { MainActor.assumeIsolated { IOSVideoBackground.shared.takeover() } }
    let json = Thread.isMainThread ? read() : DispatchQueue.main.sync(execute: read)
    return strdup(json)
}

@_cdecl("plip_ios_video_background_status")
public func plipIOSVideoBackgroundStatus() -> UnsafeMutablePointer<CChar>? {
    let read = { MainActor.assumeIsolated { IOSVideoBackground.shared.status() } }
    let json = Thread.isMainThread ? read() : DispatchQueue.main.sync(execute: read)
    return strdup(json)
}
