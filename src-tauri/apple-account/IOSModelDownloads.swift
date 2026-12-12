import Foundation
import ObjectiveC.runtime
import UIKit

@_silgen_name("plip_ios_model_download_progress")
private func reportModelProgress(_ request: UInt64, _ received: UInt64, _ total: UInt64)

@_silgen_name("plip_ios_model_download_finished")
private func reportModelFinished(_ request: UInt64, _ error: UnsafePointer<CChar>?)

private typealias BackgroundCompletion = @convention(block) () -> Void

private final class ModelDownloads: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    static let shared = ModelDownloads()
    static var identifier: String {
        (Bundle.main.bundleIdentifier ?? "com.pskishere.plip") + ".model-downloads"
    }

    // URLSession delegate messages and calls from Rust share one serial queue.
    private let queue = DispatchQueue(label: "plip.model-downloads")
    private let home = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true).resolvingSymlinksInPath()
    private var jobs: [String: Job] = [:]
    private var finishEvents: [BackgroundCompletion] = []
    private var deliveredEvents = false
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: Self.identifier)
        config.sessionSendsLaunchEvents = true
        config.isDiscretionary = false
        let delegates = OperationQueue()
        delegates.maxConcurrentOperationCount = 1
        delegates.underlyingQueue = queue
        return URLSession(configuration: config, delegate: self, delegateQueue: delegates)
    }()

    private struct Job {
        let url: URL
        var requests: [UInt64]
        var taskID: Int?
        var lastProgress: UInt64 = 0
        var received: UInt64 = 0
        var total: UInt64 = 0
    }

    private struct TaskTarget: Codable {
        let relativePath: String
        let source: URL
    }

    private struct ResumeRecord: Codable {
        let source: URL
        let data: Data
    }

    func download(_ address: String, to path: String, request: UInt64) {
        queue.async {
            guard let url = URL(string: address), url.scheme == "https", url.host != nil,
                  let relative = self.relativePath(for: path),
                  let destination = self.destination(for: relative) else {
                self.finish(request, error: "后台下载的地址或保存位置无效")
                return
            }
            if self.completed(destination) {
                self.finish(request)
                return
            }
            if var existing = self.jobs[relative] {
                guard existing.url == url else {
                    self.finish(request, error: "此模型已有一个后台下载任务")
                    return
                }
                existing.requests.append(request)
                self.jobs[relative] = existing
                reportModelProgress(request, existing.received, existing.total)
                return
            }
            self.jobs[relative] = Job(url: url, requests: [request])
            self.session.getAllTasks { tasks in
                self.queue.async {
                    self.connect(relative, destination: destination, existing: tasks)
                }
            }
        }
    }

    private func connect(_ relative: String, destination: URL, existing: [URLSessionTask]) {
        guard var job = jobs[relative] else { return }
        if completed(destination) {
            finishJob(relative)
            return
        }
        let matches = existing.compactMap { task -> URLSessionDownloadTask? in
            guard target(for: task)?.relativePath == relative,
                  task.state != .completed, task.state != .canceling else { return nil }
            return task as? URLSessionDownloadTask
        }
        let previous = matches.first { target(for: $0)?.source == job.url }
        for task in matches where task.taskIdentifier != previous?.taskIdentifier {
            task.cancel()
        }
        let task = previous ?? makeTask(source: job.url, destination: destination)
        if previous == nil {
            let target = TaskTarget(relativePath: relative, source: job.url)
            guard let data = try? JSONEncoder().encode(target) else {
                task.cancel()
                finishJob(relative, error: "无法记录后台模型下载")
                return
            }
            task.taskDescription = String(decoding: data, as: UTF8.self)
        }
        job.taskID = task.taskIdentifier
        jobs[relative] = job
        publish(task, received: task.countOfBytesReceived, total: task.countOfBytesExpectedToReceive)
        if task.state == .suspended { task.resume() }
    }

    private func target(for task: URLSessionTask) -> TaskTarget? {
        guard let description = task.taskDescription else { return nil }
        if let target = try? JSONDecoder().decode(TaskTarget.self, from: Data(description.utf8)) {
            return target
        }
        // Restore transfers started before the source URL became part of the task description.
        guard let source = task.originalRequest?.url else { return nil }
        return TaskTarget(relativePath: description, source: source)
    }

    private func makeTask(source: URL, destination: URL) -> URLSessionDownloadTask {
        let resumePath = destination.appendingPathExtension("resume")
        let record = (try? Data(contentsOf: resumePath)).flatMap {
            try? PropertyListDecoder().decode(ResumeRecord.self, from: $0)
        }
        // Consume the resume data once. If the OS can no longer use it, a subsequent retry starts fresh.
        try? FileManager.default.removeItem(at: resumePath)
        if let record, record.source == source, !record.data.isEmpty {
            return session.downloadTask(withResumeData: record.data)
        }
        return session.downloadTask(with: source)
    }

    private func resolvedDownloadFile(_ url: URL) -> URL {
        // A new file has no canonical path yet, but its staging directory already exists.
        let directory = url.deletingLastPathComponent().resolvingSymlinksInPath()
        return directory.appendingPathComponent(url.lastPathComponent, isDirectory: false)
            .resolvingSymlinksInPath()
    }

    private func relativePath(for path: String) -> String? {
        let resolved = resolvedDownloadFile(URL(fileURLWithPath: path)).path
        let prefix = home.path + "/"
        guard resolved.hasPrefix(prefix) else { return nil }
        return String(resolved.dropFirst(prefix.count))
    }

    private func destination(for relative: String) -> URL? {
        let parts = relative.split(separator: "/", omittingEmptySubsequences: false)
        guard !parts.isEmpty, parts.allSatisfy({ !$0.isEmpty && $0 != ".." && $0 != "." }) else { return nil }
        let url = resolvedDownloadFile(home.appendingPathComponent(relative, isDirectory: false))
        guard url.path.hasPrefix(home.path + "/") else { return nil }
        return url
    }

    private func completed(_ destination: URL) -> Bool {
        let values = try? destination.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        return values?.isRegularFile == true && (values?.fileSize ?? 0) > 0
    }

    private func finish(_ request: UInt64, error: String? = nil) {
        if let error {
            error.withCString { reportModelFinished(request, $0) }
        } else {
            reportModelFinished(request, nil)
        }
    }

    private func finishJob(_ relative: String, error: String? = nil) {
        guard let job = jobs.removeValue(forKey: relative) else { return }
        for request in job.requests { finish(request, error: error) }
    }

    private func matchesJob(_ task: URLSessionTask, _ target: TaskTarget) -> Bool {
        guard let job = jobs[target.relativePath] else { return true }
        return target.source == job.url
            && (job.taskID == nil || job.taskID == task.taskIdentifier)
    }

    private func publish(_ task: URLSessionDownloadTask, received: Int64, total: Int64) {
        guard let (relative, current) = jobs.first(where: { $0.value.taskID == task.taskIdentifier }) else { return }
        var job = current
        let now = DispatchTime.now().uptimeNanoseconds
        guard now - job.lastProgress >= 250_000_000 || (total > 0 && received == total) else { return }
        job.lastProgress = now
        job.received = UInt64(max(received, 0))
        job.total = UInt64(max(total, 0))
        jobs[relative] = job
        for request in job.requests {
            reportModelProgress(request, job.received, job.total)
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                    totalBytesExpectedToWrite: Int64) {
        publish(downloadTask, received: totalBytesWritten, total: totalBytesExpectedToWrite)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didResumeAtOffset fileOffset: Int64, expectedTotalBytes: Int64) {
        publish(downloadTask, received: fileOffset, total: expectedTotalBytes)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        guard let target = target(for: downloadTask), matchesJob(downloadTask, target),
              let destination = destination(for: target.relativePath) else { return }
        let relative = target.relativePath
        guard let response = downloadTask.response as? HTTPURLResponse else {
            finishJob(relative, error: "模型下载没有收到有效的服务器响应")
            return
        }
        guard (200...299).contains(response.statusCode) else {
            finishJob(relative, error: "模型下载失败 (HTTP \(response.statusCode))")
            return
        }
        do {
            if !completed(destination) {
                if let size = try? destination.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                   size.isRegularFile == true && size.fileSize == 0 {
                    try FileManager.default.removeItem(at: destination)
                }
                // The system deletes its temporary file when this callback returns.
                try FileManager.default.moveItem(at: location, to: destination)
            }
            try? FileManager.default.removeItem(at: destination.appendingPathExtension("resume"))
        } catch {
            finishJob(relative, error: "无法保存下载的模型: \(error.localizedDescription)")
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let target = target(for: task), matchesJob(task, target),
              let destination = destination(for: target.relativePath) else { return }
        let relative = target.relativePath
        if let error {
            let failure = error as NSError
            if let data = failure.userInfo[NSURLSessionDownloadTaskResumeData] as? Data, !data.isEmpty {
                let record = ResumeRecord(source: target.source, data: data)
                if let encoded = try? PropertyListEncoder().encode(record) {
                    try? encoded.write(to: destination.appendingPathExtension("resume"), options: .atomic)
                }
            }
            finishJob(relative, error: "模型下载失败: \(error.localizedDescription)")
        } else if completed(destination) {
            finishJob(relative)
        } else {
            finishJob(relative, error: "模型下载未生成有效文件")
        }
    }

    func reconnect(_ completion: @escaping BackgroundCompletion) {
        queue.async {
            if self.deliveredEvents {
                self.deliveredEvents = false
                DispatchQueue.main.async { completion() }
            } else {
                self.finishEvents.append(completion)
                _ = self.session
            }
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let handlers = finishEvents
        finishEvents.removeAll()
        deliveredEvents = handlers.isEmpty
        DispatchQueue.main.async { handlers.forEach { $0() } }
    }
}

private enum ModelInstallActivity {
    // Accessed only on the main queue, including UIKit's expiration callbacks.
    static var tasks: [UInt64: UIBackgroundTaskIdentifier] = [:]

    static func finish(_ request: UInt64) {
        if let task = tasks.removeValue(forKey: request) {
            UIApplication.shared.endBackgroundTask(task)
        }
    }
}

@_cdecl("plip_ios_model_install_begin")
func beginModelInstallation(_ request: UInt64) {
    DispatchQueue.main.async {
        let task = UIApplication.shared.beginBackgroundTask(withName: "Install offline model") {
            ModelInstallActivity.finish(request)
        }
        if task != .invalid {
            ModelInstallActivity.tasks[request] = task
        }
    }
}

@_cdecl("plip_ios_model_install_end")
func endModelInstallation(_ request: UInt64) {
    DispatchQueue.main.async { ModelInstallActivity.finish(request) }
}

@_cdecl("plip_ios_model_download")
func startModelDownload(_ url: UnsafePointer<CChar>, _ path: UnsafePointer<CChar>, _ request: UInt64) {
    ModelDownloads.shared.download(String(cString: url), to: String(cString: path), request: request)
}

@_cdecl("plip_ios_install_model_download_delegate")
func installModelDownloadDelegate() -> Bool {
    // Tao creates AppDelegate when Tauri builds the event loop. Add the callback
    // before UIApplicationMain installs it and UIKit caches optional selectors.
    guard let delegate = NSClassFromString("AppDelegate") else { return false }
    let selector = NSSelectorFromString("application:handleEventsForBackgroundURLSession:completionHandler:")
    guard class_getInstanceMethod(delegate, selector) == nil else { return false }
    let method: @convention(block) (AnyObject, UIApplication, NSString, @escaping BackgroundCompletion) -> Void = {
        _, _, identifier, completion in
        guard identifier as String == ModelDownloads.identifier else {
            completion()
            return
        }
        ModelDownloads.shared.reconnect(completion)
    }
    let implementation = imp_implementationWithBlock(method)
    if class_addMethod(delegate, selector, implementation, "v@:@@@?") { return true }
    imp_removeBlock(implementation)
    return false
}
