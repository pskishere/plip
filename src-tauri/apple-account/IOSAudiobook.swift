import AVFoundation
import MediaPlayer
import UIKit

@_silgen_name("plip_ios_audiobook_event")
private func emitAudiobookEvent(_ json: UnsafePointer<CChar>)

private typealias ChapterReply = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void

@_silgen_name("plip_ios_audiobook_chapter")
private func readAudiobookChapter(_ book: UnsafePointer<CChar>, _ index: UInt32,
                                  _ language: UnsafePointer<CChar>,
                                  _ context: UnsafeMutableRawPointer, _ reply: ChapterReply)

private typealias AudioReply = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<UInt8>?, Int) -> Void

@_silgen_name("plip_ios_audiobook_speech")
private func readSpeech(_ json: UnsafePointer<CChar>, _ context: UnsafeMutableRawPointer, _ reply: AudioReply)

private struct Chapter: Decodable {
    struct Block: Decodable {
        let type: String
        let text: String?
    }

    let index: Int
    let title: String
    let blocks: [Block]

    func sentences(pdf: Bool) -> [Sentence] {
        if pdf, blocks.count > 1, blocks.first?.type == "heading", blocks.first?.text == title,
           blocks.dropFirst().allSatisfy({ $0.type == "image" }) { return [] }

        return blocks.enumerated().flatMap { index, block -> [Sentence] in
            guard let text = block.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return [] }
            if block.type == "heading" { return [Sentence(block: index, text: text)] }
            let matches = Self.sentencePattern.matches(in: text, range: NSRange(text.startIndex..., in: text))
            let pieces = matches.isEmpty ? [text] : matches.compactMap { Range($0.range, in: text).map { String(text[$0]) } }
            var merged: [String] = []
            for piece in pieces {
                let clean = piece.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !clean.isEmpty else { continue }
                if let last = merged.last, last.utf16.count < 22, clean.utf16.count < 34 {
                    merged[merged.count - 1] = last + clean
                } else {
                    merged.append(clean)
                }
            }
            return merged.map { Sentence(block: index, text: $0) }
        }
    }

    private static let sentencePattern = try! NSRegularExpression(pattern: #"[^。！？!?；;\n]+[。！？!?；;”"’'）】》]*"#)
}

private struct Sentence {
    let block: Int
    let text: String

    var estimatedSeconds: Double {
        max(1.2, Double(max(4, text.filter { !$0.isWhitespace }.utf16.count)) / 4.4)
    }
}

private final class ChapterRead {
    let continuation: CheckedContinuation<Chapter?, Never>

    init(_ continuation: CheckedContinuation<Chapter?, Never>) {
        self.continuation = continuation
    }
}

private final class AudioRead {
    let continuation: CheckedContinuation<Data?, Never>

    init(_ continuation: CheckedContinuation<Data?, Never>) {
        self.continuation = continuation
    }
}

private func loadChapter(book: String, index: Int, language: String?) async -> Chapter? {
    guard let number = UInt32(exactly: index) else { return nil }
    return await withCheckedContinuation { continuation in
        book.withCString { id in
            (language ?? "").withCString { target in
                readAudiobookChapter(id, number, target, Unmanaged.passRetained(ChapterRead(continuation)).toOpaque()) { context, json in
                    guard let context else { return }
                    let request = Unmanaged<ChapterRead>.fromOpaque(context).takeRetainedValue()
                    let chapter = json.flatMap { try? JSONDecoder().decode(Chapter.self, from: Data(String(cString: $0).utf8)) }
                    request.continuation.resume(returning: chapter)
                }
            }
        }
    }
}

private struct AudioSource: Decodable {
    let voice: String
    let engine: String?
    let customPromptText: String?
    let translationLanguage: String?

    func audio(for text: String) async throws -> Data {
        var payload: [String: Any] = ["voice": voice, "text": text]
        if let engine, !engine.isEmpty {
            payload["engine"] = engine
        }
        if let customPromptText, !customPromptText.isEmpty {
            payload["customPromptText"] = customPromptText
        }
        let request = try JSONSerialization.data(withJSONObject: payload)
        let json = String(decoding: request, as: UTF8.self)
        let data = await withCheckedContinuation { continuation in
            json.withCString { value in
                readSpeech(value, Unmanaged.passRetained(AudioRead(continuation)).toOpaque()) { context, bytes, count in
                    guard let context else { return }
                    let read = Unmanaged<AudioRead>.fromOpaque(context).takeRetainedValue()
                    read.continuation.resume(returning: bytes.map { Data(bytes: $0, count: count) })
                }
            }
        }
        guard let data else { throw PlaybackError.audio }
        try Task.checkCancellation()
        return data
    }
}

private enum PlaybackError: Error {
    case chapter, audio, translation(Int)
}

private struct Book: Decodable {
    let id: String
    let title: String
    let author: String
    let coverDataUrl: String?
    let totalChapters: Int
    let pdf: Bool
    let privateBook: Bool
}

private struct AudioRequest: Decodable {
    let kind: String
    let session: Int
    let book: Book?
    let source: AudioSource?
    let chapterIndex: Int?
    let sentenceIndex: Int?
    let rate: Float?
    let seconds: Double?
    let timerMode: Int?
}

private struct Narration {
    let chapter: Chapter
    let sentences: [Sentence]
    let starts: [Double]
    let duration: Double
    var index: Int

    init(chapter: Chapter, sentences: [Sentence], index: Int) {
        self.chapter = chapter
        self.sentences = sentences
        self.index = index
        var elapsed = 0.0
        starts = sentences.map { sentence in
            defer { elapsed += sentence.estimatedSeconds }
            return elapsed
        }
        duration = elapsed
    }
}

private struct PreparedAudio {
    let narration: Narration
    let data: Data
}

@MainActor
private final class IOSAudiobook: NSObject, AVAudioPlayerDelegate {
    static let shared = IOSAudiobook()

    private let audioSession = AVAudioSession.sharedInstance()
    private var book: Book?
    private var source: AudioSource?
    private var artwork: MPMediaItemArtwork?
    private var session = 0
    private var revision = 0
    private var status = "idle"
    private var chapterIndex = 0
    private var sentenceIndex = 0
    private var narration: Narration?
    private var player: AVAudioPlayer?
    private var loadTask: Task<Void, Never>?
    private var prefetch: Task<PreparedAudio?, Error>?
    private var wantsPlayback = false
    private var resumeAfterInterruption = false
    private var configured = false
    private var rate: Float = 1
    private var timerMode = 0
    private var sleepSeconds: Double = 0
    private var totalListening = 0.0
    private var activeSince: TimeInterval?
    private var timer: Timer?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    func handle(_ request: AudioRequest) {
        if request.kind == "start", let book = request.book, let source = request.source {
            guard request.session > session else { return }
            stop()
            session = request.session
            revision = 0
            totalListening = 0
            self.book = book
            self.source = source
            artwork = makeArtwork(book.coverDataUrl)
            rate = max(0.5, min(request.rate ?? 1, 2))
            setTimer(request.timerMode ?? 0, seconds: request.seconds)
            configureControls()
            load(chapter: request.chapterIndex ?? 0, sentence: request.sentenceIndex ?? 0)
            return
        }
        guard request.session == session, book != nil else { return }
        switch request.kind {
        case "play": resume()
        case "pause": pause()
        case "stop": stop()
        case "skip": skip(request.seconds ?? 0)
        case "rate":
            rate = max(0.5, min(request.rate ?? 1, 2))
            if let player {
                let needsTimeStretch = abs(rate - 1) > 0.01
                if needsTimeStretch && !player.enableRate {
                    let offset = player.currentTime
                    load(chapter: chapterIndex, sentence: sentenceIndex, offset: offset)
                    return
                }
                if player.enableRate {
                    player.rate = rate
                }
            }
            publish()
        case "timer":
            setTimer(request.timerMode ?? 0, seconds: request.seconds)
            publish()
        case "publish":
            accrue()
            publish()
        default: break
        }
    }

    private func configureControls() {
        setRemoteCommandsEnabled(true)
        guard !configured else { return }
        configured = true
        let commands = MPRemoteCommandCenter.shared()
        commands.skipBackwardCommand.preferredIntervals = [15]
        commands.skipForwardCommand.preferredIntervals = [15]
        commands.playCommand.addTarget { [weak self] _ in self?.dispatch { $0.resume() } ?? .commandFailed }
        commands.pauseCommand.addTarget { [weak self] _ in self?.dispatch { $0.pause() } ?? .commandFailed }
        commands.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.dispatch { $0.wantsPlayback ? $0.pause() : $0.resume() } ?? .commandFailed
        }
        commands.skipBackwardCommand.addTarget { [weak self] _ in self?.dispatch { $0.skip(-15) } ?? .commandFailed }
        commands.skipForwardCommand.addTarget { [weak self] _ in self?.dispatch { $0.skip(15) } ?? .commandFailed }
        commands.stopCommand.addTarget { [weak self] _ in self?.dispatch { $0.stop() } ?? .commandFailed }
        NotificationCenter.default.addObserver(self, selector: #selector(interruption(_:)), name: AVAudioSession.interruptionNotification, object: audioSession)
        NotificationCenter.default.addObserver(self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification, object: audioSession)
    }

    private nonisolated func dispatch(_ action: @escaping (IOSAudiobook) -> Void) -> MPRemoteCommandHandlerStatus {
        DispatchQueue.main.async { action(self) }
        return .success
    }

    private func setRemoteCommandsEnabled(_ enabled: Bool) {
        let commands = MPRemoteCommandCenter.shared()
        [commands.playCommand, commands.pauseCommand, commands.togglePlayPauseCommand, commands.stopCommand,
         commands.skipBackwardCommand, commands.skipForwardCommand].forEach { $0.isEnabled = enabled }
    }

    @objc private func interruption(_ notification: Notification) {
        guard book != nil, let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            let wasPlaying = wantsPlayback
            pause(deactivate: false)
            resumeAfterInterruption = wasPlaying
        } else {
            let options = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let shouldResume = resumeAfterInterruption && AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume)
            resumeAfterInterruption = false
            if shouldResume { resume() }
        }
    }

    @objc private func routeChanged(_ notification: Notification) {
        guard wantsPlayback, let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable else { return }
        pause()
    }

    private func load(chapter: Int, sentence: Int, prepared: Task<PreparedAudio?, Error>? = nil, offset: Double = 0) {
        guard let book, let source else { return }
        accrue()
        activeSince = nil
        player?.stop()
        player = nil
        loadTask?.cancel()
        if prepared == nil { prefetch?.cancel() }
        prefetch = nil
        wantsPlayback = true
        chapterIndex = chapter
        sentenceIndex = sentence
        status = "loading"
        beginBuffering()
        publish()
        loadTask = Task {
            do {
                let next: PreparedAudio?
                if let prepared {
                    // A transient prefetch failure gets one foreground retry.
                    do { next = try await prepared.value }
                    catch {
                        try Task.checkCancellation()
                        next = try await prepare(book: book, source: source, chapter: chapter, sentence: sentence)
                    }
                } else {
                    next = try await prepare(book: book, source: source, chapter: chapter, sentence: sentence)
                }
                try Task.checkCancellation()
                guard let next else {
                    finish()
                    return
                }
                let audio = try AVAudioPlayer(data: next.data)
                audio.delegate = self
                if abs(rate - 1) > 0.01 {
                    audio.enableRate = true
                    audio.rate = rate
                }
                audio.currentTime = min(offset, max(0, audio.duration - 0.05))
                narration = next.narration
                chapterIndex = next.narration.chapter.index
                sentenceIndex = next.narration.index
                player = audio
                loadTask = nil
                try startAudio(audio)
                prefetch = Task { try await self.prepare(book: book, source: source, chapter: next.narration.chapter.index,
                                                         sentence: next.narration.index + 1, cached: next.narration) }
            } catch is CancellationError {
                prepared?.cancel()
            } catch {
                guard !Task.isCancelled else { return }
                loadTask = nil
                pause(error: errorCode(error))
            }
        }
    }

    private func prepare(book: Book, source: AudioSource, chapter: Int, sentence: Int,
                         cached: Narration? = nil) async throws -> PreparedAudio? {
        var index = chapter
        var start = sentence
        while index < book.totalChapters {
            try Task.checkCancellation()
            var position: Narration
            if let current = cached ?? narration, current.chapter.index == index {
                position = current
                position.index = start
            } else {
                guard let loaded = await loadChapter(book: book.id, index: index, language: source.translationLanguage) else {
                    if source.translationLanguage != nil { throw PlaybackError.translation(index) }
                    throw PlaybackError.chapter
                }
                position = Narration(chapter: loaded, sentences: loaded.sentences(pdf: book.pdf), index: start)
                if source.translationLanguage != nil && position.sentences.isEmpty { throw PlaybackError.translation(index) }
            }
            if position.sentences.indices.contains(start) {
                try Task.checkCancellation()
                let bytes = try await source.audio(for: position.sentences[start].text)
                return PreparedAudio(narration: position, data: bytes)
            }
            index += 1
            start = 0
        }
        return nil
    }

    private func startAudio(_ audio: AVAudioPlayer) throws {
        try audioSession.setCategory(.playback, mode: .default)
        try audioSession.setActive(true)
        audio.volume = Float(timerMode > 0 ? min(1, sleepSeconds / 8) : 1)
        guard audio.play() else { throw PlaybackError.audio }
        wantsPlayback = true
        status = "playing"
        activeSince = ProcessInfo.processInfo.systemUptime
        if timer == nil {
            let timer = Timer(timeInterval: 1, target: self, selector: #selector(tick), userInfo: nil, repeats: true)
            self.timer = timer
            RunLoop.main.add(timer, forMode: .common)
        }
        endBuffering()
        publish()
    }

    private func accrue() {
        guard let start = activeSince else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let elapsed = max(0, now - start)
        totalListening += elapsed
        if timerMode > 0 { sleepSeconds = max(0, sleepSeconds - elapsed) }
        activeSince = now
    }

    @objc private func tick() {
        accrue()
        if timerMode > 0 {
            if sleepSeconds == 0 {
                setTimer(0, seconds: nil)
                pause(notice: "sleep")
                return
            }
            player?.volume = Float(min(1, sleepSeconds / 8))
        }
        publish(updateNowPlaying: false)
    }

    private func setTimer(_ mode: Int, seconds: Double?) {
        accrue()
        timerMode = mode
        sleepSeconds = mode > 0 ? max(0, seconds ?? Double(mode) * 60) : 0
        player?.volume = 1
    }

    private func resume() {
        guard book != nil, !wantsPlayback else { return }
        resumeAfterInterruption = false
        if let player, player.currentTime < player.duration - 0.05 {
            do { try startAudio(player); return }
            catch { pause(error: errorCode(error)); return }
        }
        load(chapter: chapterIndex, sentence: sentenceIndex)
    }

    private func pause(deactivate: Bool = true, error: String? = nil, notice: String? = nil) {
        accrue()
        activeSince = nil
        wantsPlayback = false
        resumeAfterInterruption = false
        loadTask?.cancel()
        loadTask = nil
        player?.pause()
        timer?.invalidate()
        timer = nil
        if deactivate { try? audioSession.setActive(false, options: .notifyOthersOnDeactivation) }
        endBuffering()
        status = "paused"
        publish(error: error, notice: notice)
    }

    private func finish() {
        pause()
        if let narration {
            chapterIndex = narration.chapter.index
            sentenceIndex = narration.index
        }
        status = "idle"
        publish(notice: "finished")
    }

    func stopIfPrivate() {
        if book?.privateBook == true { stop() }
    }

    private func stop() {
        guard book != nil else { return }
        pause()
        prefetch?.cancel()
        prefetch = nil
        player?.stop()
        player = nil
        status = "idle"
        publish(notice: "stopped")
        book = nil
        source = nil
        narration = nil
        artwork = nil
        setRemoteCommandsEnabled(false)
    }

    private func skip(_ seconds: Double) {
        guard seconds != 0, let current = narration else { return }
        accrue()
        let starts = current.starts
        let position = starts[current.index] + (player?.currentTime ?? 0) + seconds * Double(rate)
        let index = starts.lastIndex(where: { $0 <= position }) ?? 0
        let offset = max(0, position - starts[index])
        if index == current.index, let player, offset < player.duration {
            player.currentTime = offset
            publish()
        } else {
            load(chapter: current.chapter.index, sentence: index, offset: offset)
        }
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully complete: Bool) {
        guard self.player === player, wantsPlayback else { return }
        if !complete { pause(error: "audio"); return }
        accrue()
        activeSince = nil
        if timerMode > 0, sleepSeconds == 0 {
            setTimer(0, seconds: nil)
            pause(notice: "sleep")
        } else if let narration, timerMode == -1, sentenceIndex + 1 >= narration.sentences.count {
            setTimer(0, seconds: nil)
            pause(notice: "chapter")
        } else {
            load(chapter: chapterIndex, sentence: sentenceIndex + 1, prepared: prefetch)
        }
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        if self.player === player { pause(error: "audio") }
    }

    private func beginBuffering() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Prepare audiobook audio") { [weak self] in
            self?.pause(error: "audio")
        }
    }

    private func endBuffering() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    private func errorCode(_ error: Error) -> String {
        if let failure = error as? PlaybackError {
            if case .chapter = failure { return "chapter" }
            if case .translation(let chapter) = failure {
                chapterIndex = chapter
                sentenceIndex = 0
                narration = nil
                return "translation"
            }
        }
        return "audio"
    }

    private func publish(updateNowPlaying: Bool = true, error: String? = nil, notice: String? = nil) {
        guard let book else { return }
        let current = narration?.chapter.index == chapterIndex ? narration : nil
        if updateNowPlaying {
            if status == "idle" {
                MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            } else {
                var info: [String: Any] = [
                    MPMediaItemPropertyTitle: book.title,
                    MPMediaItemPropertyArtist: book.privateBook ? "" : current?.chapter.title ?? book.author,
                    MPMediaItemPropertyAlbumTitle: book.author,
                    MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
                    MPNowPlayingInfoPropertyPlaybackRate: status == "playing" ? rate : 0,
                    MPNowPlayingInfoPropertyDefaultPlaybackRate: rate,
                ]
                if #available(iOS 18, *), book.privateBook { info[MPNowPlayingInfoPropertyExcludeFromSuggestions] = true }
                if let artwork { info[MPMediaItemPropertyArtwork] = artwork }
                if let current, let player {
                    let elapsed = current.starts[current.index] + player.currentTime
                    info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = elapsed
                    info[MPMediaItemPropertyPlaybackDuration] = max(current.duration, elapsed)
                }
                MPNowPlayingInfoCenter.default().nowPlayingInfo = info
            }
        }
        revision += 1
        var snapshot: [String: Any] = [
            "session": session, "revision": revision, "bookId": book.id, "chapterIndex": chapterIndex,
            "sentenceIndex": sentenceIndex, "status": status, "listeningSeconds": Int(totalListening),
            "timerMode": timerMode, "sleepRemainingSeconds": Int(ceil(sleepSeconds)),
        ]
        if let current, current.index == sentenceIndex { snapshot["blockIndex"] = current.sentences[current.index].block }
        if let error { snapshot["error"] = error }
        if let notice { snapshot["notice"] = notice }
        guard let data = try? JSONSerialization.data(withJSONObject: snapshot),
              let json = String(data: data, encoding: .utf8) else { return }
        json.withCString { emitAudiobookEvent($0) }
    }

    private func makeArtwork(_ url: String?) -> MPMediaItemArtwork? {
        guard let url, url.hasPrefix("data:image/"), url.utf8.count < 8_000_000, let comma = url.firstIndex(of: ","),
              let data = Data(base64Encoded: String(url[url.index(after: comma)...])), let image = UIImage(data: data) else { return nil }
        let maxDimension = max(image.size.width, image.size.height)
        guard maxDimension > 0 else { return nil }
        let factor = min(1, 512 / maxDimension)
        let size = CGSize(width: image.size.width * factor, height: image.size.height * factor)
        let artwork = UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        return MPMediaItemArtwork(boundsSize: artwork.size) { _ in artwork }
    }
}

@MainActor
func stopPrivateAudiobook() {
    IOSAudiobook.shared.stopIfPrivate()
}

@_cdecl("plip_ios_audiobook_command")
public func plipIOSAudiobookCommand(_ json: UnsafePointer<CChar>) {
    let data = Data(String(cString: json).utf8)
    guard let request = try? JSONDecoder().decode(AudioRequest.self, from: data) else { return }
    DispatchQueue.main.async { IOSAudiobook.shared.handle(request) }
}
