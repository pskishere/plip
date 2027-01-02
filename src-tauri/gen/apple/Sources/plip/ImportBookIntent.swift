import AppIntents
import Foundation

@_silgen_name("plip_ios_import_supported")
private func supportedBookName(_ name: UnsafePointer<CChar>) -> Bool

@_silgen_name("plip_ios_import_available")
private func importAvailable(_ failed: Bool)

private enum ImportInbox {
    static let queue = DispatchQueue(label: "com.pskishere.plip.import")
    static var documentInbox: URL? {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Inbox", isDirectory: true).resolvingSymlinksInPath()
    }

    struct StagedFile {
        let pending: URL
        let ready: URL

        func publish() throws {
            try FileManager.default.moveItem(at: pending, to: ready)
        }

        func discardPending() {
            try? FileManager.default.removeItem(at: pending)
        }
    }

    static func stage(name: String, from url: URL?, openAfterImport: Bool = false, data: () -> Data) throws -> StagedFile {
        let filename = (name as NSString).lastPathComponent
        guard !filename.isEmpty, filename == name, filename.withCString(supportedBookName) else {
            throw ImportError.unsupported
        }
        let manager = FileManager.default
        guard let bundleID = Bundle.main.bundleIdentifier else { throw ImportError.unavailable }
        let inbox = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent(bundleID, isDirectory: true)
            .appendingPathComponent("ImportInbox", isDirectory: true)
        let token = UUID().uuidString
        let pending = inbox.appendingPathComponent(".\(token)", isDirectory: true)
        let ready = inbox.appendingPathComponent(token, isDirectory: true)
        try manager.createDirectory(at: pending, withIntermediateDirectories: true)
        var copied = false
        defer { if !copied { try? manager.removeItem(at: pending) } }
        let target = pending.appendingPathComponent(filename)
        if let url {
            guard url.isFileURL else { throw ImportError.unavailable }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            var error: NSError?
            var result: Result<Void, Error> = .failure(ImportError.unavailable)
            NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &error) { source in
                result = Result {
                    let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                    guard values.isRegularFile == true, values.isSymbolicLink != true else { throw ImportError.unavailable }
                    try manager.copyItem(at: source, to: target)
                }
            }
            if let error { throw error }
            try result.get()
        } else {
            try data().write(to: target)
        }
        if openAfterImport {
            try Data().write(to: pending.appendingPathComponent(".open"))
        }
        copied = true
        return StagedFile(pending: pending, ready: ready)
    }

    static func openDocument(_ url: URL) throws {
        let isSystemCopy = url.deletingLastPathComponent().resolvingSymlinksInPath().path == documentInbox?.path
        let manager = FileManager.default
        // A launch-time scan and a URL event can refer to the same system copy.
        if isSystemCopy && !manager.fileExists(atPath: url.path) { return }
        let file = try stage(name: url.lastPathComponent, from: url, openAfterImport: true, data: { Data() })
        defer { file.discardPending() }
        try file.publish()
        if isSystemCopy { try? manager.removeItem(at: url) }
        importAvailable(false)
    }
}

private enum ImportError: LocalizedError {
    case unsupported, unavailable

    var errorDescription: String? {
        switch self {
        case .unsupported: return NSLocalizedString("This book format is not supported.", comment: "")
        case .unavailable: return NSLocalizedString("The selected file could not be opened.", comment: "")
        }
    }
}

@_cdecl("plip_ios_stage_open_document")
func stageOpenDocument(_ value: UnsafeRawPointer) {
    let url = Unmanaged<NSURL>.fromOpaque(value).takeUnretainedValue() as URL
    guard url.isFileURL else { return }
    let scoped = url.startAccessingSecurityScopedResource()
    ImportInbox.queue.async {
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            try ImportInbox.openDocument(url)
        } catch {
            importAvailable(true)
        }
    }
}

@_cdecl("plip_ios_scan_document_inbox")
func scanDocumentInbox() {
    ImportInbox.queue.async {
        guard let inbox = ImportInbox.documentInbox,
              let files = try? FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil)
        else { return }
        for url in files where url.lastPathComponent.withCString(supportedBookName) {
            do {
                try ImportInbox.openDocument(url)
            } catch {
                importAvailable(true)
            }
        }
    }
}

@available(iOS 16.0, *)
struct ImportBookIntent: AppIntent {
    static let title: LocalizedStringResource = "Import Books into Plip"
    static let description = IntentDescription("Add ebook or PDF files to your Plip bookshelf.")
    static let openAppWhenRun = true

    @Parameter(title: "Book Files")
    var files: [IntentFile]

    static var parameterSummary: some ParameterSummary {
        Summary("Import \(\.$files) into Plip")
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard !files.isEmpty else { throw ImportError.unavailable }
        var staged = [ImportInbox.StagedFile]()
        defer { staged.forEach { $0.discardPending() } }
        for file in files {
            staged.append(try ImportInbox.stage(name: file.filename, from: file.fileURL, data: { file.data }))
        }
        do {
            try staged.forEach { try $0.publish() }
        } catch {
            // A published file may already be in use by the main app.
            importAvailable(false)
            throw error
        }
        importAvailable(false)
        return .result(dialog: "Plip will add the selected files to your bookshelf.")
    }
}

@available(iOS 16.0, *)
struct PlipImportShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: ImportBookIntent(),
            phrases: ["Import books into \(.applicationName)"],
            shortTitle: "Import Books",
            systemImageName: "book"
        )
    }
}
