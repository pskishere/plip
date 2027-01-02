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
    let untranslatedBlocks: [Int]?

    func sentences() -> [Sentence] {
        blocks.enumerated().flatMap { index, block -> [Sentence] in
            guard let text = block.text?.trimmingCharacters(in: Self.whitespace), !text.isEmpty,
                  Self.hasSpeakableText(text) else { return [] }
            if block.type == "heading" { return [Sentence(block: index, text: text)] }
            let source = text as NSString
            var merged: [String] = []
            var start = 0
            var lastStart = 0

            func append(through end: Int) {
                let sentence = source.substring(with: NSRange(location: start, length: end - start))
                    .trimmingCharacters(in: Self.whitespace)
                guard !sentence.isEmpty, Self.hasSpeakableText(sentence) else { return }
                if let last = merged.last, Self.narrationWeight(last) < 22, Self.narrationWeight(sentence) < 34 {
                    merged[merged.count - 1] = source.substring(with: NSRange(location: lastStart, length: end - lastStart))
                        .trimmingCharacters(in: Self.whitespace)
                } else {
                    merged.append(sentence)
                    lastStart = start
                }
            }

            let matches = Self.sentencePattern.matches(in: text, range: NSRange(location: 0, length: source.length))
            for match in matches {
                let boundary = source.substring(with: match.range)
                let end = NSMaxRange(match.range)
                if boundary.hasPrefix("."), boundary.rangeOfCharacter(from: Self.hardPunctuation) == nil {
                    if end < source.length {
                        guard let next = Unicode.Scalar(source.character(at: end)), Self.whitespace.contains(next) else { continue }
                    }
                    if !boundary.hasPrefix("..") {
                        let prefix = source.substring(with: NSRange(location: start, length: match.range.location - start)).lowercased()
                        if Self.abbreviation.firstMatch(in: prefix, range: NSRange(prefix.startIndex..., in: prefix)) != nil { continue }
                    }
                }
                append(through: boundary.rangeOfCharacter(from: Self.lineBreaks) == nil ? end : match.range.location)
                start = end
            }
            append(through: source.length)
            return merged.map { Sentence(block: index, text: $0) }
        }
    }

    // Keep the boundaries and short-sentence merge rules in sync with buildChapterSentences.
    private static let sentencePattern = try! NSRegularExpression(pattern: #"[。！？!?；;؟؛।.]+[”"’'）】》〉」』)\]}]*|[\r\n\u2028\u2029]+"#)
    private static let abbreviation = try! NSRegularExpression(pattern: #"(?:^|[^a-z0-9])(?:mr|mrs|ms|mx|dr|prof|sr|jr|rev|st|vs|fig|no|vol|inc|ltd|co|corp|dept|est|jan|feb|mar|apr|aug|sep|sept|oct|nov|dec|pp|ch|ed|eq|al|ph\.d|[a-z](?:\.[a-z])*)$"#)
    /// Keep in sync with hasSpeakableText() in src/lib/audio/narrationSegments.ts.
    private static func hasSpeakableText(_ text: String) -> Bool {
        text.rangeOfCharacter(from: .alphanumerics) != nil
    }
    /// Keep in sync with narrationWeight() in src/lib/audio/narrationSegments.ts.
    fileprivate static func wideCharCount(_ text: String) -> Int {
        text.unicodeScalars.reduce(0) { count, scalar in
            switch scalar.value {
            case 0x3040...0x30FF, 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xAC00...0xD7AF, 0xF900...0xFAFF: return count + 1
            default: return count
            }
        }
    }
    private static func narrationWeight(_ text: String) -> Int {
        text.utf16.count + wideCharCount(text)
    }
    private static let hardPunctuation = CharacterSet(charactersIn: "。！？!?；;؟؛।")
    private static let lineBreaks = CharacterSet(charactersIn: "\r\n\u{2028}\u{2029}")
    private static let whitespace: CharacterSet = {
        var characters = CharacterSet.whitespacesAndNewlines
        characters.remove(charactersIn: "\u{0085}\u{200B}")
        characters.insert(charactersIn: "\u{FEFF}")
        return characters
    }()
}

private struct Sentence {
    let block: Int
    let text: String

    var estimatedSeconds: Double {
        let nonWs = text.filter { !$0.isWhitespace }
        let wide = Chapter.wideCharCount(nonWs)
        let other = max(0, nonWs.utf16.count - wide)
        return max(1.2, Double(wide) / 4.4 + Double(other) / 14.0)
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
    let key: String?
    let voice: String
    let engine: String?
    let modelVariant: String?
    let fallbackEdgeVoice: String?
    let customPromptText: String?
    let translationLanguage: String?
    let detectedLanguage: String?
    let numSteps: Int?

    func audio(for text: String) async throws -> Data {
        try Task.checkCancellation()
        var payload: [String: Any] = ["voice": voice, "text": text]
        if let engine, !engine.isEmpty {
            payload["engine"] = engine
        }
        if let modelVariant, !modelVariant.isEmpty {
            payload["modelVariant"] = modelVariant
        }
        if let fallbackEdgeVoice, !fallbackEdgeVoice.isEmpty {
            payload["fallbackEdgeVoice"] = fallbackEdgeVoice
        }
        if let customPromptText, !customPromptText.isEmpty {
            payload["customPromptText"] = customPromptText
        }
        if let numSteps {
            payload["numSteps"] = numSteps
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
    case chapter, audio, translation(Int, Int?)
}

private struct Book: Decodable {
    let id: String
    let title: String
    let author: String
    let coverDataUrl: String?
    let totalChapters: Int
    let privateBook: Bool
}

private struct AudioRequest: Decodable {
    let kind: String
    let session: Int
    let book: Book?
    let source: AudioSource?
    let chapterIndex: Int?
    let sentenceIndex: Int?
    let blockIndex: Int?
    let sentenceText: String?
    let sentenceInBlock: Int?
    let rate: Float?
    let sentencePauseMs: Int?
    let seconds: Double?
    let timerMode: Int?
}

private struct SentenceAnchor {
    let block: Int
    let text: String?
    let ordinal: Int?

    func resolve(in sentences: [Sentence]) -> Int? {
        let positions = sentences.indices.filter { sentences[$0].block == block }
        if let ordinal, positions.indices.contains(ordinal), sentences[positions[ordinal]].text == text {
            return positions[ordinal]
        }
        if let text, let matching = positions.first(where: { sentences[$0].text == text }) {
            return matching
        }
        if let ordinal, positions.indices.contains(ordinal) { return positions[ordinal] }
        return positions.first
    }
}

private struct PlaybackPoint: Equatable {
    let chapter: Int
    let sentence: Int
}

private struct Narration {
    let chapter: Chapter
    let sentences: [Sentence]
    let starts: [Double]
    let duration: Double
    var index: Int

    var point: PlaybackPoint { PlaybackPoint(chapter: chapter.index, sentence: index) }
    var currentSentence: Sentence { sentences[index] }

    var anchor: SentenceAnchor {
        let sentence = currentSentence
        let ordinal = sentences[..<index].reversed().prefix { $0.block == sentence.block }.count
        return SentenceAnchor(block: sentence.block, text: sentence.text, ordinal: ordinal)
    }

    var hasRemainingText: Bool {
        index + 1 < sentences.count
            || chapter.untranslatedBlocks?.contains(where: { $0 > currentSentence.block }) == true
    }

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

private final class SendableAudioPlayer: @unchecked Sendable {
    let player: AVAudioPlayer

    init(_ player: AVAudioPlayer) {
        self.player = player
    }
}

private final class SendableArtwork: @unchecked Sendable {
    let artwork: MPMediaItemArtwork

    init(_ artwork: MPMediaItemArtwork) {
        self.artwork = artwork
    }
}

private struct PreparedAudio {
    let narration: Narration
    let player: AVAudioPlayer
    let generation: UInt64
    let predecessor: PlaybackPoint?
}

@MainActor
private final class IOSAudiobook: NSObject, AVAudioPlayerDelegate {
    static let shared = IOSAudiobook()
    private static let defaultRate: Float = 0.85
    private static let listeningCheckpointIntervalSeconds = 15

    private struct PublishedTickState: Equatable {
        let status: String
        let chapterIndex: Int
        let sentenceIndex: Int
        let timerMode: Int
        let sleepDisplayMinutes: Int
    }

    private let audioSession = AVAudioSession.sharedInstance()
    private var book: Book?
    private var source: AudioSource?
    private var artwork: MPMediaItemArtwork?
    private var artworkTask: Task<Void, Never>?
    private var session = 0
    private var playbackGeneration: UInt64 = 0
    private var revision = 0
    private var status = "idle"
    private var chapterIndex = 0
    private var sentenceIndex = 0
    private var narration: Narration?
    private var player: AVAudioPlayer?
    private var loadTask: Task<Void, Never>?
    private var bufferTask: Task<Void, Never>?
    private var upcoming: [PreparedAudio] = []
    private var bufferedStart: PreparedAudio?
    private var bufferedStartDeadline: Task<Void, Never>?
    private var sentencePauseTask: Task<Void, Never>?
    private var reachedEnd = false
    private var wantsPlayback = false
    private var resumeAfterInterruption = false
    private var finishedCurrentSentence = false
    private var pendingOffset = 0.0
    private var pendingAnchor: SentenceAnchor?
    private var pendingContinuation: Narration?
    private var configured = false
    private var audioSessionActive = false
    private var rate = defaultRate
    private var sentencePauseMs = 0
    private var timerMode = 0
    private var sleepSeconds: Double = 0
    private var totalListening = 0.0
    private var lastCheckpointListeningSeconds = 0
    private var lastPublishedTickState: PublishedTickState?
    private var observedPlaybackTime: TimeInterval?
    private var timer: Timer?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var feedback: (revision: Int, error: String?, notice: String?)?
    private var stoppedSnapshot: String?

    func handle(_ request: AudioRequest) {
        if request.kind == "start", let book = request.book, let source = request.source {
            guard request.session > session else { return }
            plipStopVideoBackground()
            plipYieldAudiobookRemote(false)
            stop()
            session = request.session
            revision = 0
            feedback = nil
            stoppedSnapshot = nil
            totalListening = 0
            lastCheckpointListeningSeconds = 0
            lastPublishedTickState = nil
            self.book = book
            self.source = source
            artwork = nil
            startArtworkRender(url: book.coverDataUrl, forSession: session, bookId: book.id)
            rate = max(0.5, min(request.rate ?? Self.defaultRate, 2))
            sentencePauseMs = max(0, min(request.sentencePauseMs ?? 0, 2000))
            setTimer(request.timerMode ?? 0, seconds: request.seconds)
            configureControls()
            let anchor = request.blockIndex.map {
                SentenceAnchor(block: $0, text: request.sentenceText, ordinal: request.sentenceInBlock)
            }
            load(chapter: request.chapterIndex ?? 0, sentence: request.sentenceIndex ?? 0, anchor: anchor)
            return
        }
        if request.kind == "publish", request.session == 0 || request.session == session {
            syncPlayback()
            return
        }
        if request.kind == "stop", request.session == 0 || request.session == session {
            stop()
            return
        }
        guard request.session == session else { return }
        guard book != nil else { return }
        switch request.kind {
        case "play": resume()
        case "pause": pause()
        case "stop": stop()
        case "skip": skip(request.seconds ?? 0)
        case "rate":
            accrue()
            rate = max(0.5, min(request.rate ?? rate, 2))
            player?.rate = rate
            publish()
        case "sentencePause":
            sentencePauseMs = max(0, min(request.sentencePauseMs ?? sentencePauseMs, 2000))
        case "timer":
            setTimer(request.timerMode ?? 0, seconds: request.seconds)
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
        commands.playCommand.addTarget { [weak self] _ in self?.remote { $0.resume() } ?? .commandFailed }
        commands.pauseCommand.addTarget { [weak self] _ in self?.remote { $0.pause() } ?? .commandFailed }
        commands.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.remote { $0.wantsPlayback ? $0.pause() : $0.resume() } ?? .commandFailed
        }
        commands.skipBackwardCommand.addTarget { [weak self] _ in self?.remote { $0.skip(-15) } ?? .commandFailed }
        commands.skipForwardCommand.addTarget { [weak self] _ in self?.remote { $0.skip(15) } ?? .commandFailed }
        commands.stopCommand.addTarget { [weak self] _ in self?.remote { $0.stop() } ?? .commandFailed }
        let notifications = NotificationCenter.default
        #if compiler(>=6.4)
        if #available(iOS 27.0, *) {
            notifications.addObserver(self, selector: #selector(becameInactive(_:)), name: AVAudioSession.didBecomeInactiveNotification, object: audioSession)
            notifications.addObserver(self, selector: #selector(resumptionRecommended(_:)), name: AVAudioSession.resumptionRecommendationNotification, object: audioSession)
        } else {
            notifications.addObserver(self, selector: #selector(interruption(_:)), name: AVAudioSession.interruptionNotification, object: audioSession)
        }
        #else
        notifications.addObserver(self, selector: #selector(interruption(_:)), name: AVAudioSession.interruptionNotification, object: audioSession)
        #endif
        notifications.addObserver(self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification, object: audioSession)
        notifications.addObserver(self, selector: #selector(mediaServicesReset), name: AVAudioSession.mediaServicesWereResetNotification, object: audioSession)
        notifications.addObserver(self, selector: #selector(syncPlayback(_:)), name: UIApplication.didBecomeActiveNotification, object: nil)
        notifications.addObserver(self, selector: #selector(syncPlayback(_:)), name: UIApplication.didEnterBackgroundNotification, object: nil)
        notifications.addObserver(self, selector: #selector(syncPlayback(_:)), name: UIScene.didActivateNotification, object: nil)
        notifications.addObserver(self, selector: #selector(syncPlayback(_:)), name: UIScene.didEnterBackgroundNotification, object: nil)
    }

    private nonisolated func dispatch(_ action: @escaping @MainActor @Sendable (IOSAudiobook) -> Void) -> MPRemoteCommandHandlerStatus {
        DispatchQueue.main.async {
            action(self)
        }
        return .success
    }

    /// Refuse the lock-screen command while a video owns Now Playing, and do it
    /// before returning, so the system still offers the command to the video.
    private nonisolated func remote(_ action: @escaping @MainActor @Sendable (IOSAudiobook) -> Void) -> MPRemoteCommandHandlerStatus {
        guard !audiobookRemoteYielded() else { return .commandFailed }
        return dispatch(action)
    }

    private func setRemoteCommandsEnabled(_ enabled: Bool) {
        let commands = MPRemoteCommandCenter.shared()
        [commands.playCommand, commands.pauseCommand, commands.togglePlayPauseCommand, commands.stopCommand,
         commands.skipBackwardCommand, commands.skipForwardCommand].forEach { $0.isEnabled = enabled }
    }

    @objc private nonisolated func interruption(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            _ = dispatch { $0.interruptionBegan() }
        } else if type == .ended {
            let options = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let recommended = AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume)
            _ = dispatch { $0.interruptionEnded(recommended: recommended) }
        }
    }

    #if compiler(>=6.4)
    @available(iOS 27.0, *)
    @objc private nonisolated func becameInactive(_ notification: Notification) {
        guard let context = notification.userInfo?[AVAudioSession.deactivationContextKey] as? AVAudioSession.DeactivationContext,
              context.source == .system else { return }
        _ = dispatch { $0.interruptionBegan() }
    }

    @available(iOS 27.0, *)
    @objc private nonisolated func resumptionRecommended(_ notification: Notification) {
        guard let context = notification.userInfo?[AVAudioSession.resumptionContextKey] as? AVAudioSession.ResumptionContext else { return }
        let recommended = context.recommendation == .shouldResume
        _ = dispatch { $0.interruptionEnded(recommended: recommended) }
    }
    #endif

    private func interruptionBegan() {
        guard book != nil, wantsPlayback else { return }
        pause(deactivate: false)
        resumeAfterInterruption = true
    }

    private func interruptionEnded(recommended: Bool) {
        let shouldResume = resumeAfterInterruption && recommended
        resumeAfterInterruption = false
        if shouldResume { resume() }
    }

    @objc private nonisolated func routeChanged(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        switch reason {
        case .oldDeviceUnavailable:
            _ = dispatch {
                if $0.wantsPlayback || $0.resumeAfterInterruption { $0.pause() }
            }
        default:
            break
        }
    }

    @objc private nonisolated func mediaServicesReset() {
        _ = dispatch { audiobook in
            guard audiobook.book != nil else { return }
            if let player = audiobook.player {
                audiobook.pendingOffset = max(player.currentTime, audiobook.observedPlaybackTime ?? 0)
            }
            audiobook.pause(deactivate: false)
            audiobook.stopPlayer(audiobook.player)
            audiobook.player = nil
            audiobook.clearUpcoming()
            audiobook.reachedEnd = false
        }
    }

    private func load(chapter: Int, sentence: Int, offset: Double = 0, autoplay: Bool = true,
                      anchor: SentenceAnchor? = nil, after previous: Narration? = nil) {
        guard let book, let source else { return }
        playbackGeneration &+= 1
        let generation = playbackGeneration
        let cached = anchor == nil && (previous == nil || source.translationLanguage == nil) ? narration : nil
        accrue()
        cancelPendingSentencePause()
        observedPlaybackTime = nil
        stopPlayer(player)
        player = nil
        loadTask?.cancel()
        loadTask = nil
        discardBufferedStart()
        cancelBuffer()
        clearUpcoming()
        reachedEnd = false
        feedback = nil
        finishedCurrentSentence = false
        resumeAfterInterruption = false
        pendingOffset = offset
        pendingAnchor = anchor
        pendingContinuation = previous
        wantsPlayback = autoplay
        if !autoplay {
            status = "paused"
            chapterIndex = chapter
            sentenceIndex = sentence
            if var position = narration, position.chapter.index == chapter,
               position.sentences.indices.contains(sentence) {
                position.index = sentence
                narration = position
            }
            publish()
            return
        }
        waitForAudio(chapter: chapter, sentence: sentence)
        loadTask = Task {
            do {
                let started = ProcessInfo.processInfo.systemUptime
                let next = try await prepare(book: book, source: source, chapter: chapter, sentence: sentence,
                                             generation: generation, anchor: anchor, after: previous, cached: cached)
                try Task.checkCancellation()
                guard generation == playbackGeneration else { return }
                loadTask = nil
                guard let next else {
                    finish()
                    return
                }
                next.player.currentTime = min(offset, max(0, next.player.duration - 0.05))
                let preparation = ProcessInfo.processInfo.systemUptime - started
                let playable = (next.player.duration - next.player.currentTime) / Double(rate)
                let canContinue = next.narration.hasRemainingText ||
                    (timerMode != -1 && next.narration.chapter.index + 1 < book.totalChapters)
                // Short local clips at high rates can finish before the next generation.
                // Wait briefly for the already-validated successor before starting.
                if source.engine == "local_zipvoice", canContinue,
                   playable < min(5, max(2.5, preparation + 0.4)),
                   timerMode <= 0 || sleepSeconds > playable {
                    bufferedStart = next
                    bufferedStartDeadline = Task {
                        try? await Task.sleep(nanoseconds: 3_000_000_000)
                        guard !Task.isCancelled, generation == playbackGeneration, wantsPlayback else { return }
                        do { try startBufferedClip() }
                        catch { pause(error: errorCode(error)) }
                    }
                } else {
                    try play(next)
                }
                fillBuffer()
            } catch {
                guard !Task.isCancelled else { return }
                pause(error: errorCode(error))
            }
        }
    }

    private func loadNext(after current: Narration) {
        load(chapter: current.chapter.index, sentence: current.index + 1, after: current)
    }

    private func waitForAudio(chapter: Int, sentence: Int) {
        let wasLoading = status == "loading" && chapterIndex == chapter && sentenceIndex == sentence
        chapterIndex = chapter
        sentenceIndex = sentence
        finishedCurrentSentence = false
        status = "loading"
        beginBuffering()
        if !wasLoading { publish() }
    }

    private func cancelBuffer() {
        bufferTask?.cancel()
        bufferTask = nil
    }

    private func stopPlayer(_ audio: AVAudioPlayer?) {
        guard let audio else { return }
        audio.delegate = nil
        audio.stop()
    }

    private func clearUpcoming() {
        for item in upcoming { stopPlayer(item.player) }
        upcoming.removeAll()
    }

    private func cancelPendingSentencePause() {
        sentencePauseTask?.cancel()
        sentencePauseTask = nil
    }

    private func discardBufferedStart() {
        bufferedStartDeadline?.cancel()
        bufferedStartDeadline = nil
        stopPlayer(bufferedStart?.player)
        bufferedStart = nil
    }

    private func startBufferedClip() throws {
        guard let clip = bufferedStart else { return }
        bufferedStartDeadline?.cancel()
        bufferedStartDeadline = nil
        bufferedStart = nil
        try play(clip)
    }

    private func fillBuffer() {
        guard wantsPlayback, !reachedEnd, bufferTask == nil, let book, let source,
              let tail = upcoming.last?.narration ?? bufferedStart?.narration ?? narration else { return }
        let capacity = (source.engine == "local_zipvoice" || source.engine == "live_desktop_tts") ? 3 : 2
        guard upcoming.count < capacity else { return }
        let generation = playbackGeneration
        bufferTask = Task {
            var previous = tail
            do {
                while upcoming.count < capacity {
                    let chapter = previous.chapter.index
                    let sentence = previous.index + 1
                    if timerMode == -1 && !previous.hasRemainingText {
                        try startBufferedClip()
                        break
                    }
                    let next = try await prepare(book: book, source: source, chapter: chapter, sentence: sentence,
                                                 generation: generation, after: previous, cached: previous)
                    try Task.checkCancellation()
                    guard generation == playbackGeneration, wantsPlayback else { return }
                    let predecessor = upcoming.last?.narration ?? bufferedStart?.narration ?? narration
                    guard predecessor?.point == previous.point else { break }
                    guard let next else {
                        reachedEnd = true
                        if bufferedStart != nil { try startBufferedClip() }
                        else if player == nil { finish() }
                        break
                    }
                    if timerMode == -1 && next.narration.chapter.index != chapter {
                        try startBufferedClip()
                        break
                    }
                    previous = next.narration
                    if bufferedStart != nil {
                        upcoming.append(next)
                        try startBufferedClip()
                    } else if player == nil {
                        guard status == "loading" else { break }
                        try play(next)
                    } else {
                        upcoming.append(next)
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                if bufferedStart != nil {
                    do { try startBufferedClip() }
                    catch { pause(error: errorCode(error)) }
                    bufferTask = nil
                    return
                }
                if status == "loading", let narration {
                    // Retry a failed prefetch once when this position is needed.
                    loadNext(after: narration)
                    return
                }
            }
            if !Task.isCancelled { bufferTask = nil }
        }
    }

    private func prepare(book: Book, source: AudioSource, chapter: Int, sentence: Int,
                         generation: UInt64, anchor: SentenceAnchor? = nil,
                         after previous: Narration? = nil, cached: Narration? = nil) async throws -> PreparedAudio? {
        var index = chapter
        var start = sentence
        while index < book.totalChapters {
            try Task.checkCancellation()
            var position: Narration
            let reuseChapter = cached?.chapter.index == index
            if let current = cached, reuseChapter {
                position = current
            } else {
                guard let loaded = await loadChapter(book: book.id, index: index, language: source.translationLanguage),
                      loaded.index == index else {
                    if source.translationLanguage != nil { throw PlaybackError.translation(index, anchor?.block) }
                    throw PlaybackError.chapter
                }
                position = Narration(chapter: loaded, sentences: loaded.sentences(), index: start)
            }
            if let anchor, index == chapter {
                guard let anchored = anchor.resolve(in: position.sentences) else {
                    if source.translationLanguage != nil { throw PlaybackError.translation(index, anchor.block) }
                    throw PlaybackError.chapter
                }
                start = anchored
            } else if let previous, index == previous.chapter.index, !reuseChapter {
                // Translations of preceding blocks may have arrived since this sentence played.
                let heard = previous.anchor
                if let mapped = heard.resolve(in: position.sentences) {
                    start = mapped + 1
                } else {
                    start = position.sentences.firstIndex { $0.block > heard.block } ?? position.sentences.count
                }
            }
            let nextBlock = position.sentences.indices.contains(start) ? position.sentences[start].block : Int.max
            if anchor == nil {
                let afterBlock = previous?.chapter.index == index ? previous?.currentSentence.block ?? -1 : -1
                if let missing = position.chapter.untranslatedBlocks?.first(where: { $0 > afterBlock && $0 < nextBlock }) {
                    throw PlaybackError.translation(index, missing)
                }
            }
            if position.sentences.indices.contains(start) {
                position.index = start
                try Task.checkCancellation()
                let bytes = try await source.audio(for: position.sentences[start].text)
                try Task.checkCancellation()
                try activateAudioSession()
                let prepared = try await Self.buildPreparedPlayer(data: bytes)
                try Task.checkCancellation()
                return PreparedAudio(narration: position, player: prepared.player, generation: generation, predecessor: previous?.point)
            }
            index += 1
            start = 0
        }
        return nil
    }

    /// Decode and preload `AVAudioPlayer` off `@MainActor` on a background
    /// utility task so CoreAudio buffer setup never blocks UI interactions.
    private static nonisolated func buildPreparedPlayer(data: Data) async throws -> SendableAudioPlayer {
        let worker = Task.detached(priority: .utility) { () throws -> SendableAudioPlayer in
            try Task.checkCancellation()
            let audio = try AVAudioPlayer(data: data)
            audio.enableRate = true
            try Task.checkCancellation()
            guard audio.prepareToPlay() else { throw PlaybackError.audio }
            return SendableAudioPlayer(audio)
        }
        return try await withTaskCancellationHandler {
            try await worker.value
        } onCancel: {
            worker.cancel()
        }
    }

    private func activateAudioSession() throws {
        guard !audioSessionActive else { return }
        try audioSession.setCategory(.playback, mode: .default)
        try audioSession.setActive(true)
        audioSessionActive = true
    }

    private func play(_ next: PreparedAudio) throws {
        guard next.generation == playbackGeneration, wantsPlayback,
              next.predecessor == nil || next.predecessor == narration?.point else {
            stopPlayer(next.player)
            throw PlaybackError.audio
        }
        cancelPendingSentencePause()
        if let existing = player, existing !== next.player {
            stopPlayer(existing)
            player = nil
        }
        try startAudio(next.player)
        narration = next.narration
        chapterIndex = next.narration.chapter.index
        sentenceIndex = next.narration.index
        player = next.player
        publish()
    }

    private func startAudio(_ audio: AVAudioPlayer) throws {
        audio.volume = Float(timerMode > 0 ? min(1, sleepSeconds / 8) : 1)
        try activateAudioSession()
        audio.delegate = self
        audio.rate = rate
        guard audio.play() else { throw PlaybackError.audio }
        feedback = nil
        finishedCurrentSentence = false
        pendingOffset = 0
        pendingAnchor = nil
        pendingContinuation = nil
        wantsPlayback = true
        status = "playing"
        observedPlaybackTime = audio.currentTime
        if timer == nil {
            let timer = Timer(timeInterval: 1, target: self, selector: #selector(tick), userInfo: nil, repeats: true)
            self.timer = timer
            RunLoop.main.add(timer, forMode: .common)
        }
        endBuffering()
    }

    private func accrue(until endTime: TimeInterval? = nil) {
        guard let previous = observedPlaybackTime, let player else { return }
        let current = endTime ?? player.currentTime
        // The playhead counts audible audio even when a background callback is delayed.
        guard current > previous else { return }
        let elapsed = (current - previous) / Double(rate)
        totalListening += elapsed
        if timerMode > 0 { sleepSeconds = max(0, sleepSeconds - elapsed) }
        observedPlaybackTime = current
    }

    private var currentTickState: PublishedTickState {
        let sleepRemaining = Int(ceil(sleepSeconds))
        let displayMinutes = sleepRemaining > 0 ? Int(ceil(Double(sleepRemaining) / 60.0)) : 0
        return PublishedTickState(
            status: status,
            chapterIndex: chapterIndex,
            sentenceIndex: sentenceIndex,
            timerMode: timerMode,
            sleepDisplayMinutes: displayMinutes
        )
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
        let listeningSeconds = Int(totalListening)
        let stateChanged = currentTickState != lastPublishedTickState
        let checkpointDue = listeningSeconds - lastCheckpointListeningSeconds >= Self.listeningCheckpointIntervalSeconds
        if stateChanged || checkpointDue {
            publish(updateNowPlaying: false)
        }
    }

    @objc private func syncPlayback(_ notification: Notification? = nil) {
        guard book != nil else {
            stoppedSnapshot?.withCString { emitAudiobookEvent($0) }
            return
        }
        if status == "playing" {
            accrue()
            if timerMode > 0, sleepSeconds == 0 {
                setTimer(0, seconds: nil)
                pause(notice: "sleep")
                return
            }
        }
        // The Now Playing timeline is maintained by the player. A UI lifecycle
        // change only needs to send the current state back to the WebView.
        publish(updateNowPlaying: false, checkpoint: true)
    }

    private func setTimer(_ mode: Int, seconds: Double?) {
        accrue()
        let chapterLimitChanged = (timerMode == -1) != (mode == -1)
        timerMode = mode
        sleepSeconds = mode > 0 ? max(0, seconds ?? Double(mode) * 60) : 0
        player?.volume = 1
        if mode == -1, status == "loading", player == nil,
           let previous = pendingContinuation, !previous.hasRemainingText {
            chapterIndex = previous.chapter.index
            sentenceIndex = previous.index
            finishedCurrentSentence = true
            pendingContinuation = nil
            timerMode = 0
            pause(notice: "chapter")
            return
        }
        if chapterLimitChanged, let narration, player != nil {
            cancelBuffer()
            if mode == -1 {
                for item in upcoming where item.narration.chapter.index != narration.chapter.index {
                    stopPlayer(item.player)
                }
                upcoming.removeAll { $0.narration.chapter.index != narration.chapter.index }
            }
            reachedEnd = false
            fillBuffer()
        }
    }

    private func resume() {
        guard book != nil, !wantsPlayback else { return }
        resumeAfterInterruption = false
        if finishedCurrentSentence, let narration {
            loadNext(after: narration)
        } else if let player {
            do {
                try startAudio(player)
                publish()
                fillBuffer()
                return
            }
            catch { pause(error: errorCode(error)); return }
        } else {
            load(chapter: chapterIndex, sentence: sentenceIndex, offset: pendingOffset,
                 anchor: pendingAnchor, after: pendingContinuation)
        }
    }

    private func pause(deactivate: Bool = true, error: String? = nil, notice: String? = nil) {
        accrue()
        playbackGeneration &+= 1
        cancelPendingSentencePause()
        observedPlaybackTime = nil
        wantsPlayback = false
        resumeAfterInterruption = false
        loadTask?.cancel()
        loadTask = nil
        discardBufferedStart()
        cancelBuffer()
        clearUpcoming()
        player?.pause()
        timer?.invalidate()
        timer = nil
        if deactivate && audioSessionActive { try? audioSession.setActive(false, options: .notifyOthersOnDeactivation) }
        audioSessionActive = false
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
        finishedCurrentSentence = false
        publish(notice: "finished")
    }

    func stopIfPrivate() {
        if book?.privateBook == true { stop() }
    }

    private func stop() {
        guard book != nil else { return }
        feedback = nil
        pause()
        clearUpcoming()
        reachedEnd = false
        stopPlayer(player)
        player = nil
        status = "idle"
        publish(notice: "stopped")
        book = nil
        source = nil
        narration = nil
        artworkTask?.cancel()
        artworkTask = nil
        artwork = nil
        setRemoteCommandsEnabled(false)
        plipYieldAudiobookRemote(false)
    }

    fileprivate var isActivelyPlaying: Bool { status == "playing" && book != nil }

    private func skip(_ seconds: Double) {
        guard seconds != 0, var current = narration else { return }
        accrue()
        if player == nil, current.chapter.index == chapterIndex, current.sentences.indices.contains(sentenceIndex) {
            current.index = sentenceIndex
        }
        let starts = current.starts
        let currentTime = finishedCurrentSentence ? player?.duration : player?.currentTime
        let position = starts[current.index] + (currentTime ?? pendingOffset) + seconds * Double(rate)
        let index = starts.lastIndex(where: { $0 <= position }) ?? 0
        let offset = max(0, position - starts[index])
        if index == current.index, let player, offset < player.duration {
            cancelPendingSentencePause()
            player.currentTime = offset
            if wantsPlayback { observedPlaybackTime = player.currentTime }
            finishedCurrentSentence = false
            feedback = nil
            publish()
        } else {
            current.index = index
            let anchor = source?.translationLanguage == nil ? nil : current.anchor
            load(chapter: current.chapter.index, sentence: index, offset: offset, autoplay: wantsPlayback, anchor: anchor)
        }
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully complete: Bool) {
        guard self.player === player, wantsPlayback else { return }
        if !complete { pause(error: "audio"); return }
        accrue(until: player.duration)
        observedPlaybackTime = nil
        finishedCurrentSentence = true
        if timerMode > 0, sleepSeconds == 0 {
            setTimer(0, seconds: nil)
            pause(notice: "sleep")
        } else if let narration, timerMode == -1, !narration.hasRemainingText {
            timerMode = 0
            pause(notice: "chapter")
        } else {
            stopPlayer(player)
            self.player = nil
            if let next = upcoming.first, next.predecessor == narration?.point,
               next.generation == playbackGeneration {
                upcoming.removeFirst()
                if sentencePauseMs > 0 {
                    let generation = playbackGeneration
                    let delayNs = UInt64(sentencePauseMs) * 1_000_000
                    beginBuffering()
                    sentencePauseTask = Task {
                        try? await Task.sleep(nanoseconds: delayNs)
                        guard !Task.isCancelled, generation == playbackGeneration, wantsPlayback else {
                            stopPlayer(next.player)
                            return
                        }
                        sentencePauseTask = nil
                        do {
                            try play(next)
                            fillBuffer()
                        } catch {
                            pause(error: errorCode(error))
                        }
                    }
                } else {
                    do {
                        try play(next)
                        fillBuffer()
                    } catch {
                        pause(error: errorCode(error))
                    }
                }
            } else if !upcoming.isEmpty, let narration {
                loadNext(after: narration)
            } else if reachedEnd {
                finish()
            } else if bufferTask != nil {
                pendingContinuation = narration
                waitForAudio(chapter: chapterIndex, sentence: sentenceIndex + 1)
            } else if let narration {
                loadNext(after: narration)
            }
        }
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        if self.player === player {
            pause(error: "audio")
        }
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
            if case .translation(let chapter, let block) = failure {
                if chapter != chapterIndex || pendingAnchor == nil {
                    pendingAnchor = block.map { SentenceAnchor(block: $0, text: nil, ordinal: nil) }
                    pendingContinuation = nil
                    if pendingAnchor != nil || chapter != chapterIndex { sentenceIndex = 0 }
                }
                chapterIndex = chapter
                narration = nil
                return "translation"
            }
        }
        return "audio"
    }

    private func publish(updateNowPlaying: Bool = true, checkpoint: Bool = false,
                         error: String? = nil, notice: String? = nil) {
        guard let book else { return }
        let current = narration?.chapter.index == chapterIndex ? narration : nil
        if updateNowPlaying {
            updateNowPlayingInfo()
        }
        revision += 1
        let listeningSeconds = Int(totalListening)
        if error != nil || notice != nil { feedback = (revision, error, notice) }
        var snapshot: [String: Any] = [
            "session": session, "revision": revision, "bookId": book.id, "chapterIndex": chapterIndex,
            "sentenceIndex": sentenceIndex, "status": status, "listeningSeconds": listeningSeconds,
            "timerMode": timerMode, "sleepRemainingSeconds": Int(ceil(sleepSeconds)),
        ]
        snapshot["sourceKey"] = source?.key
        snapshot["translationLanguage"] = source?.translationLanguage
        snapshot["detectedLanguage"] = source?.detectedLanguage
        if let current, current.index == sentenceIndex {
            snapshot["blockIndex"] = current.currentSentence.block
            snapshot["sentenceText"] = current.currentSentence.text
            snapshot["sentenceInBlock"] = current.anchor.ordinal
        } else if let pendingAnchor {
            snapshot["blockIndex"] = pendingAnchor.block
        }
        if checkpoint { snapshot["checkpoint"] = true }
        if let feedback {
            snapshot["feedbackRevision"] = feedback.revision
            snapshot["error"] = feedback.error
            snapshot["notice"] = feedback.notice
        }
        guard let data = try? JSONSerialization.data(withJSONObject: snapshot),
              let json = String(data: data, encoding: .utf8) else { return }
        lastPublishedTickState = currentTickState
        let flushActivity = checkpoint || status == "paused" || status == "idle"
        if flushActivity || listeningSeconds - lastCheckpointListeningSeconds >= Self.listeningCheckpointIntervalSeconds {
            lastCheckpointListeningSeconds = listeningSeconds
        }
        if notice == "stopped" { stoppedSnapshot = json }
        json.withCString { emitAudiobookEvent($0) }
    }

    private func updateNowPlayingInfo() {
        guard let book else { return }
        if status == "idle" {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        let current = narration?.chapter.index == chapterIndex ? narration : nil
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
            let elapsed = current.starts[current.index] + (finishedCurrentSentence ? player.duration : player.currentTime)
            info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = elapsed
            info[MPMediaItemPropertyPlaybackDuration] = max(current.duration, elapsed)
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func startArtworkRender(url: String?, forSession targetSession: Int, bookId targetBookId: String) {
        artworkTask?.cancel()
        artworkTask = nil
        guard let url, url.hasPrefix("data:image/"), url.utf8.count < 8_000_000 else { return }
        artworkTask = Task { [weak self] in
            let rendered = await Self.makeArtworkOffMain(url)
            guard !Task.isCancelled, let self,
                  self.session == targetSession,
                  self.book?.id == targetBookId else { return }
            self.artwork = rendered?.artwork
            if self.status != "idle" {
                self.updateNowPlayingInfo()
            }
        }
    }

    private static nonisolated func makeArtworkOffMain(_ url: String) async -> SendableArtwork? {
        let worker = Task.detached(priority: .utility) { () -> SendableArtwork? in
            guard !Task.isCancelled,
                  let comma = url.firstIndex(of: ","),
                  let data = Data(base64Encoded: String(url[url.index(after: comma)...])),
                  !Task.isCancelled,
                  let image = UIImage(data: data) else { return nil }
            let maxDimension = max(image.size.width, image.size.height)
            guard maxDimension > 0 else { return nil }
            let factor = min(1, 512 / maxDimension)
            let size = CGSize(width: image.size.width * factor, height: image.size.height * factor)
            let artwork = UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
            return SendableArtwork(MPMediaItemArtwork(boundsSize: artwork.size) { _ in artwork })
        }
        return await withTaskCancellationHandler {
            await worker.value
        } onCancel: {
            worker.cancel()
        }
    }
}

private final class AudiobookRemoteGate: @unchecked Sendable {
    let lock = NSLock()
    var yielded = false
}

private let audiobookRemoteGate = AudiobookRemoteGate()

private func audiobookRemoteYielded() -> Bool {
    audiobookRemoteGate.lock.lock()
    defer { audiobookRemoteGate.lock.unlock() }
    return audiobookRemoteGate.yielded
}

@MainActor
func plipYieldAudiobookRemote(_ yield: Bool) {
    audiobookRemoteGate.lock.lock()
    audiobookRemoteGate.yielded = yield
    audiobookRemoteGate.lock.unlock()
}

@MainActor
func plipAudiobookOwnsPlayback() -> Bool {
    IOSAudiobook.shared.isActivelyPlaying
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
