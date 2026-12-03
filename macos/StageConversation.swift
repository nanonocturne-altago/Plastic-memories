import Foundation

final class StopRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct SetupFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct StageConversation: Sendable {
    let title: String
    let sessionId: String?
    let updatedAt: Double?

    var webValues: [String: Any] {
        ["title": title, "sessionId": sessionId as Any? ?? NSNull(), "updatedAt": updatedAt as Any? ?? NSNull(),
         "agentId": "dsh", "agentName": "DSH"]
    }

    private static let sessionPattern = #"^[\p{L}\p{N}_.:@/-]{1,150}$"#

    private static func entries(in directory: URL) throws -> [URL] {
        do {
            return try FileManager.default.contentsOfDirectory(at: directory,
                includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey],
                options: [.skipsHiddenFiles])
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return []
        }
    }

    static func find(_ sessionId: String) throws -> StageConversation? {
        guard sessionId.range(of: sessionPattern, options: .regularExpression) != nil else {
            throw SetupFailure(message: "请填写完整的会话 ID。")
        }
        return try readLocal().filter { $0.sessionId == sessionId }
            .max(by: { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) })
    }

    private static func readDshJournals() throws -> [StageConversation] {
        let files = FileManager.default
        let env = ProcessInfo.processInfo.environment
        let home = env["DSH_HOME"].map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? files.homeDirectoryForCurrentUser.appendingPathComponent(".dsh", isDirectory: true)
        let root = home.appendingPathComponent("sessions", isDirectory: true)
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .contentModificationDateKey]
        var records: [StageConversation] = []
        for workspace in try entries(in: root) {
            guard let properties = try? workspace.resourceValues(forKeys: keys),
                  properties.isDirectory == true, properties.isSymbolicLink != true else { continue }
            for directory in try entries(in: workspace) {
                let name = directory.lastPathComponent
                let sessionId = name.hasPrefix("session-") ? String(name.dropFirst("session-".count)) : name
                guard sessionId.range(of: sessionPattern, options: .regularExpression) != nil,
                      let properties = try? directory.resourceValues(forKeys: keys),
                      properties.isDirectory == true, properties.isSymbolicLink != true else { continue }
                var dates: [Double] = []
                for file in try entries(in: directory) {
                    guard file.lastPathComponent.range(of: #"^session(\.v[0-9]+)?\.jsonl(\.zstd)?$"#, options: .regularExpression) != nil,
                          let properties = try? file.resourceValues(forKeys: keys),
                          properties.isRegularFile == true, properties.isSymbolicLink != true,
                          let modified = properties.contentModificationDate else { continue }
                    dates.append(modified.timeIntervalSince1970 * 1000)
                }
                if let last = dates.max() {
                    records.append(StageConversation(title: "会话 · " + sessionId, sessionId: sessionId, updatedAt: last))
                }
            }
        }
        return records
    }

    private static func localDirectories() throws -> [URL] {
        let env = ProcessInfo.processInfo.environment
        let override = env["FISH_MEMORY_STAGE_DATA_DIR"].flatMap { path in
            path.isEmpty ? nil : URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
        }
        if let override, env["FISH_MEMORY_STAGE_INCLUDE_DEFAULT"] != "1" { return [override] }
        guard let appData = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw SetupFailure(message: "找不到本机应用数据目录。")
        }
        let defaultDirectory = appData.appendingPathComponent("live2d-stage-chat", isDirectory: true).standardizedFileURL
        if let override, override != defaultDirectory { return [override, defaultDirectory] }
        return [defaultDirectory]
    }

    static func readLocal() throws -> [StageConversation] {
        let stage = try localDirectories().flatMap { try read(in: $0) }
        let titles = Set(stage.compactMap(\.sessionId))
        return stage + (try readDshJournals()).filter { $0.sessionId.map { !titles.contains($0) } ?? false }
    }

    static func read(in root: URL) throws -> [StageConversation] {
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey]
        var sessions: [StageConversation] = []
        for profile in try entries(in: root) {
            guard let properties = try? profile.resourceValues(forKeys: keys),
                  properties.isDirectory == true, properties.isSymbolicLink == false else { continue }
            let conversations = profile.appendingPathComponent("conversations", isDirectory: true)
            for file in try entries(in: conversations) {
                guard file.lastPathComponent.range(of: #"^[0-9a-f-]{36}\.json$"#, options: .regularExpression) != nil,
                      let properties = try? file.resourceValues(forKeys: keys),
                      properties.isRegularFile == true, properties.isSymbolicLink == false else { continue }
                let data: Data
                do { data = try Data(contentsOf: file) }
                catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { continue }
                guard let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                      record["version"] as? Int == 1, let id = record["id"] as? String,
                      id + ".json" == file.lastPathComponent,
                      record["providerId"] == nil || record["providerId"] as? String == "deepseek-harness" else { continue }
                sessions.append(StageConversation(title: record["title"] as? String ?? "",
                    sessionId: record["sessionId"] as? String, updatedAt: record["updatedAt"] as? Double))
            }
        }
        return sessions
    }
}
