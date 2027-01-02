import Darwin
import Foundation
#if canImport(llama)
import llama
import os
import UIKit
#endif

@_cdecl("plip_ios_local_mt_supported")
func plipIOSLocalMTSupported() -> Bool {
#if canImport(llama)
    return true
#else
    return false
#endif
}

@_cdecl("plip_ios_local_mt_translate")
func plipIOSLocalMTTranslate(
    _ modelPath: UnsafePointer<CChar>?,
    _ prompt: UnsafePointer<CChar>?,
    _ errorMessage: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?
) -> UnsafeMutablePointer<CChar>? {
    errorMessage?.pointee = nil
#if canImport(llama)
    if let modelPath, let modelPath = String(validatingUTF8: modelPath),
       let prompt, let prompt = String(validatingUTF8: prompt) {
        do {
            let result = try IOSLocalMT.shared.translate(modelPath: modelPath, prompt: prompt)
            if let copy = strdup(result) { return copy }
            errorMessage?.pointee = strdup("memory")
        } catch let error as IOSLocalMT.Failure {
            errorMessage?.pointee = strdup(error.rawValue)
        } catch {
            errorMessage?.pointee = strdup("inference")
        }
        return nil
    }
#endif
    errorMessage?.pointee = strdup("unsupported")
    return nil
}

@_cdecl("plip_ios_local_mt_free_string")
func plipIOSLocalMTFree(_ pointer: UnsafeMutablePointer<CChar>?) {
    free(pointer)
}

@_cdecl("plip_ios_local_mt_interrupt")
func plipIOSLocalMTInterrupt() {
#if canImport(llama)
    IOSLocalMT.shared.interrupt()
#endif
}

@_cdecl("plip_ios_local_mt_shutdown")
func plipIOSLocalMTShutdown() {
#if canImport(llama)
    IOSLocalMT.shared.shutdown()
#endif
}

@_cdecl("plip_ios_local_mt_exclude_from_backup")
func plipIOSLocalMTExcludeFromBackup(_ path: UnsafePointer<CChar>?) -> Bool {
    guard let path, let path = String(validatingUTF8: path) else { return false }
    var url = URL(fileURLWithPath: path, isDirectory: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    do {
        try url.setResourceValues(values)
        return true
    } catch {
        return false
    }
}

#if canImport(llama)
private final class IOSLocalMT {
    enum Failure: String, Error {
        case memory, model, context, template, prompt, inference, incomplete, interrupted
    }

    static let shared = IOSLocalMT()
    private static let initializeBackend: Void = llama_backend_init()

    private let queue = DispatchQueue(label: "com.pskishere.plip.local-mt", qos: .userInitiated)
    private let interruptionLock = NSLock()
    private var shutdownVersion = 0
    private var interruptVersion = 0
    private var session: Session?
    private var idleRelease: DispatchWorkItem?
    private var observers: [NSObjectProtocol] = []
    private var registeredExit = false

    private init() {
        let notifications = NotificationCenter.default
        observers = [UIApplication.didReceiveMemoryWarningNotification, UIApplication.didEnterBackgroundNotification].map { name in
            notifications.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                self?.releaseUnderPressure()
            }
        }
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    private func currentShutdownVersion() -> Int {
        interruptionLock.lock()
        defer { interruptionLock.unlock() }
        return shutdownVersion
    }

    private func currentInterruptVersion() -> Int {
        interruptionLock.lock()
        defer { interruptionLock.unlock() }
        return interruptVersion
    }

    func interrupt() {
        interruptionLock.lock()
        interruptVersion &+= 1
        interruptionLock.unlock()
    }

    private func signalShutdown() {
        interruptionLock.lock()
        shutdownVersion &+= 1
        interruptVersion &+= 1
        interruptionLock.unlock()
    }

    private func scheduleIdleRelease() {
        idleRelease?.cancel()
        let release = DispatchWorkItem { [weak self] in self?.releaseSession() }
        idleRelease = release
        queue.asyncAfter(deadline: .now() + 45, execute: release)
    }

    private func releaseSession() {
        idleRelease?.cancel()
        idleRelease = nil
        session = nil
    }

    private func releaseUnderPressure() {
        signalShutdown()
        queue.async { self.releaseSession() }
    }

    func shutdown() {
        signalShutdown()
        queue.sync { releaseSession() }
    }

    func translate(modelPath: String, prompt: String) throws -> String {
        let entryShutdown = currentShutdownVersion()
        return try queue.sync {
            guard self.currentShutdownVersion() == entryShutdown else { throw Failure.interrupted }
            // Reset per-request interruption baseline when this non-cancelled request takes the queue.
            let runInterrupt = self.currentInterruptVersion()
            let interrupted = {
                self.currentInterruptVersion() != runInterrupt
                    || self.currentShutdownVersion() != entryShutdown
            }
            idleRelease?.cancel()
            idleRelease = nil
            if session?.modelPath != modelPath {
                session = nil
                // Metal initialization belongs on the translation path, never in shutdown.
                _ = Self.initializeBackend
                guard !interrupted() else { throw Failure.interrupted }
                session = try Session(modelPath: modelPath)
                if !registeredExit {
                    registeredExit = atexit(plipIOSLocalMTShutdown) == 0
                }
            }
            guard let session else { throw Failure.model }
            do {
                guard !interrupted() else { throw Failure.interrupted }
                let response = try session.translate(prompt, interrupted: interrupted)
                scheduleIdleRelease()
                return response
            } catch let error as Failure where error == .interrupted || error == .incomplete {
                // Keep the loaded 1.35 GB session warm across transient cancellations or output limits.
                scheduleIdleRelease()
                throw error
            } catch {
                releaseSession()
                throw error
            }
        }
    }

    private final class Session {
        let modelPath: String
        private let model: OpaquePointer
        private let context: OpaquePointer
        private let vocab: OpaquePointer
        private let batch: OpaquePointer
        private var cachedPromptTokens: [llama_token] = []

        init(modelPath: String) throws {
            self.modelPath = modelPath
#if !targetEnvironment(simulator)
            guard let size = try FileManager.default.attributesOfItem(atPath: modelPath)[.size] as? NSNumber else {
                throw Failure.model
            }
            let memory = os_proc_available_memory()
            guard memory > size.intValue + 384 * 1024 * 1024 else { throw Failure.memory }
#endif

            var modelParams = llama_model_default_params()
            modelParams.load_mode = LLAMA_LOAD_MODE_MMAP
#if targetEnvironment(simulator)
            modelParams.n_gpu_layers = 0
#else
            modelParams.n_gpu_layers = 99
#endif
            guard let model = llama_model_load_from_file(modelPath, modelParams) else { throw Failure.model }
            guard let vocab = llama_model_get_vocab(model) else {
                llama_model_free(model)
                throw Failure.model
            }

            let threads = Int32(max(1, min(4, ProcessInfo.processInfo.activeProcessorCount - 2)))
            var contextParams = llama_context_default_params()
            contextParams.n_ctx = 4096
            contextParams.n_batch = 256
            contextParams.n_ubatch = 128
            contextParams.n_threads = threads
            contextParams.n_threads_batch = threads
            contextParams.no_perf = true
            guard let context = llama_init_from_model(model, contextParams) else {
                llama_model_free(model)
                throw Failure.context
            }
            guard let batch = llama_batch_ext_init(context) else {
                llama_free(context)
                llama_model_free(model)
                throw Failure.context
            }
            self.model = model
            self.vocab = vocab
            self.context = context
            self.batch = batch
        }

        deinit {
            llama_batch_ext_free(batch)
            llama_free(context)
            llama_model_free(model)
        }

        private func promptTokens(_ prompt: String) throws -> [llama_token] {
            guard let template = llama_model_chat_template(model, nil) else { throw Failure.template }
            let capacity = Int32(llama_n_ctx(context))
            return try "user".withCString { role in
                try prompt.withCString { content in
                    var message = llama_chat_message(role: role, content: content)
                    var formatted = [CChar](repeating: 0, count: prompt.utf8.count + 256)
                    let length = llama_chat_apply_template(template, &message, 1, true, &formatted, Int32(formatted.count))
                    guard length > 0, length <= formatted.count else { throw Failure.template }
                    var tokens = [llama_token](repeating: 0, count: Int(capacity))
                    let count = llama_tokenize(vocab, &formatted, length, &tokens, capacity, true, true)
                    guard count > 0, count < capacity else { throw Failure.prompt }
                    return Array(tokens.prefix(Int(count)))
                }
            }
        }

        private func addToken(_ token: llama_token, at position: Int, output: Bool) throws {
            let index = llama_batch_ext_add_token(batch, 0, token)
            var position = llama_pos(position)
            guard index >= 0,
                  llama_batch_ext_set_pos(batch, index, &position),
                  llama_batch_ext_set_output_logits(batch, index, output) else {
                throw Failure.inference
            }
        }

        private static func sourceTextCharCount(_ prompt: String) -> Int {
            if let separator = prompt.range(of: "\n\n") {
                return prompt[separator.upperBound...].count
            }
            return prompt.count
        }

        private func decode() throws {
            guard llama_process(context, LLAMA_PROCESS_TYPE_DECODE, batch) == 0 else {
                cachedPromptTokens.removeAll(keepingCapacity: true)
                throw Failure.inference
            }
        }

        private func decodeText(_ output: [llama_token]) throws -> String {
            var bytes = [CChar](repeating: 0, count: output.count * 4 + 1)
            var length = llama_detokenize(vocab, output, Int32(output.count), &bytes, Int32(bytes.count), true, false)
            if length < 0 {
                bytes = [CChar](repeating: 0, count: Int(-length))
                length = llama_detokenize(vocab, output, Int32(output.count), &bytes, Int32(bytes.count), true, false)
            }
            guard length > 0 else { throw Failure.incomplete }
            let text = String(decoding: bytes.prefix(Int(length)).map(UInt8.init(bitPattern:)), as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { throw Failure.incomplete }
            return text
        }

        func translate(_ prompt: String, interrupted: () -> Bool) throws -> String {
            let tokens = try promptTokens(prompt)
#if !targetEnvironment(simulator)
            guard os_proc_available_memory() > 96 * 1024 * 1024 else { throw Failure.memory }
#endif
            guard let mem = llama_get_memory(context) else { throw Failure.context }

            var commonPrefixLen = 0
            // Keep at least the final prompt token to prefill so output logits are computed.
            let maxPrefix = min(cachedPromptTokens.count, max(0, tokens.count - 1))
            while commonPrefixLen < maxPrefix && cachedPromptTokens[commonPrefixLen] == tokens[commonPrefixLen] {
                commonPrefixLen += 1
            }
            if commonPrefixLen > 0 {
                let posMin = llama_memory_seq_pos_min(mem, 0)
                let posMax = llama_memory_seq_pos_max(mem, 0)
                if posMin != 0
                    || posMax < llama_pos(commonPrefixLen - 1)
                    || !llama_memory_seq_rm(mem, 0, llama_pos(commonPrefixLen), -1) {
                    llama_memory_clear(mem, false)
                    commonPrefixLen = 0
                }
            } else {
                llama_memory_clear(mem, false)
            }
            cachedPromptTokens.removeAll(keepingCapacity: true)

            let promptBatch = Int(llama_n_batch(context))
            var prefilled = commonPrefixLen
            for start in stride(from: commonPrefixLen, to: tokens.count, by: promptBatch) {
                guard !interrupted() else {
                    cachedPromptTokens = Array(tokens.prefix(prefilled))
                    throw Failure.interrupted
                }
                let end = min(start + promptBatch, tokens.count)
                llama_batch_ext_clear(batch)
                for position in start..<end {
                    try addToken(tokens[position], at: position, output: position == tokens.count - 1)
                }
                try decode()
                prefilled = end
            }
            cachedPromptTokens = tokens

            guard let sampler = llama_sampler_chain_init(llama_sampler_chain_default_params()) else { throw Failure.context }
            defer { llama_sampler_free(sampler) }
            llama_sampler_chain_add(sampler, llama_sampler_init_penalties(llama_vocab_n_tokens(vocab), 64, 1.05, 0, 0))
            llama_sampler_chain_add(sampler, llama_sampler_init_top_k(20))
            llama_sampler_chain_add(sampler, llama_sampler_init_top_p(0.6, 1))
            llama_sampler_chain_add(sampler, llama_sampler_init_temp(0.4))
            llama_sampler_chain_add(sampler, llama_sampler_init_dist(LLAMA_DEFAULT_SEED))

            let inputChars = Self.sourceTextCharCount(prompt)
            let outputLimit = max(512, min(2048, inputChars * 4))
            let limit = min(outputLimit, Int(llama_n_ctx(context)) - tokens.count)
            guard limit > 0 else { throw Failure.incomplete }
            var output: [llama_token] = []
            for index in 0..<limit {
                guard !interrupted() else { throw Failure.interrupted }
                let token = llama_sampler_sample(sampler, context, -1)
                if llama_vocab_is_eog(vocab, token) { return try decodeText(output) }
                guard token >= 0 else { throw Failure.inference }
                output.append(token)
                llama_batch_ext_clear(batch)
                try addToken(token, at: tokens.count + index, output: true)
                try decode()
            }
            throw Failure.incomplete
        }
    }
}
#endif
