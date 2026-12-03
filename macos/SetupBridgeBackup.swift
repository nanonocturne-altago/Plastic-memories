import AppKit
import CryptoKit
import UniformTypeIdentifiers

private struct VerifiedBackup {
    let directory: URL
    let file: URL
    let sha256: String
    let name: String
}

extension SetupApp {
    private func fetchBackup(_ payload: [String: Any]) async throws -> VerifiedBackup {
        let category = payload["category"] as? String ?? "all"
        let titles = ["service": "服务配置", "dsh": "DSH 配置", "memory": "记忆数据库", "archive": "冷档", "vectors": "向量快照"]
        guard category == "all" || titles[category] != nil else { throw SetupFailure(message: "备份类别无效。") }
        let installed = payload["useInstalled"] as? Bool == true ? try readInstalledDsh() : nil
        guard let config = installed ?? payload["dshConfig"] as? [String: Any], config["sessionIds"] is [Any] else {
            throw SetupFailure(message: "请填写正在运行的 Plastic memories 服务地址和令牌。")
        }
        var body: [String: Any] = ["category": category]
        if category == "all" || category == "dsh" { body["dshConfig"] = config }
        let request = try memoryRequest(config, path: "/v1/backup", body: body)
        let downloaded: URL
        let response: URLResponse
        do { (downloaded, response) = try await backupSession.download(for: request) }
        catch { throw SetupFailure(message: "无法连接记忆服务。请确认服务已启动，并核对地址和令牌。") }
        defer { try? FileManager.default.removeItem(at: downloaded) }
        guard let http = response as? HTTPURLResponse else {
            throw SetupFailure(message: "记忆服务没有返回备份。")
        }
        if !(200..<300).contains(http.statusCode) {
            if let size = try? downloaded.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 65_536,
               let data = try? Data(contentsOf: downloaded),
               let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let message = body["error"] as? String {
                throw SetupFailure(message: message)
            }
            throw SetupFailure(message: "记忆服务未能生成备份。请确认运行的是新版服务。")
        }
        guard (http.value(forHTTPHeaderField: "X-Fish-Backup-Category") ?? "all") == category else {
            throw SetupFailure(message: "请更新记忆服务后再按类别备份。")
        }
        guard http.mimeType == "application/zip",
              let expected = http.value(forHTTPHeaderField: "X-Fish-Backup-Sha256"),
              expected.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              let rawDimensions = http.value(forHTTPHeaderField: "X-Fish-Backup-Dimensions"),
              let dimensions = Int(rawDimensions), (1...65536).contains(dimensions) else {
            throw SetupFailure(message: "备份校验信息缺失。请更新记忆服务。")
        }
        let files = FileManager.default
        let directory = files.temporaryDirectory.appendingPathComponent("fish-memory-\(UUID().uuidString)", isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let file = directory.appendingPathComponent("backup.zip")
        do {
            try files.moveItem(at: downloaded, to: file)
            let digest = try await Task.detached(priority: .utility) { try Self.digest(of: file) }.value
            guard digest == expected else { throw SetupFailure(message: "收到的备份文件校验失败。") }
            let date = DateFormatter()
            date.locale = Locale(identifier: "en_US_POSIX")
            date.calendar = Calendar(identifier: .gregorian)
            date.timeZone = .current
            date.dateFormat = "yyyy.MM.dd"
            let title = titles[category] ?? "记忆备份-\(dimensions)-"
            return VerifiedBackup(directory: directory, file: file, sha256: digest,
                                  name: "\(title)[\(date.string(from: Date()))].zip")
        } catch {
            try? files.removeItem(at: directory)
            throw error
        }
    }

    func saveBackup(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard !backupActive else { reply(nil, "已有备份正在生成，请稍后重试。"); return }
        backupActive = true
        Task {
            do {
                let backup = try await fetchBackup(payload)
                save(defaultName: backup.name, zip: true, write: { destination in
                    try Self.writeArchive(backup.file, sha256: backup.sha256, to: destination)
                }) { result, error in
                    try? FileManager.default.removeItem(at: backup.directory)
                    self.backupActive = false
                    reply(result, error)
                }
            } catch {
                backupActive = false
                reply(nil, (error as? SetupFailure)?.message ?? "无法准备可保存的备份文件。")
            }
        }
    }

    func chooseQueryLexicon(reply: @escaping (Any?, String?) -> Void) {
        guard let window, window.attachedSheet == nil else { reply(nil, "请先关闭当前对话框。"); return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let url = panel.url else { reply(["cancelled": true], nil); return }
            do {
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                let data = try handle.read(upToCount: 65_537) ?? Data()
                guard data.count <= 65_536, let text = String(data: data, encoding: .utf8) else {
                    reply(nil, "查询词表 $：需要不超过 64 KiB 的 UTF-8 JSON。")
                    return
                }
                reply(["text": text], nil)
            } catch { reply(nil, "无法读取所选词表文件。") }
        }
    }

    func chooseSaveLocation(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let file = payload["name"] as? String, configurationFiles.contains(file),
              let content = payload["content"] as? String, !content.isEmpty, content.utf8.count <= 65_536 else {
            reply(nil, "无法打开配置保存窗口。")
            return
        }
        save(defaultName: file, write: { try Self.writeConfiguration(Data(content.utf8), to: $0) }, reply: reply)
    }

    private func restoreLocation(in window: NSWindow, directory: Bool) async -> URL? {
        let panel = NSOpenPanel()
        panel.canChooseFiles = !directory
        panel.canChooseDirectories = directory
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = directory
        if directory {
            panel.title = "选择恢复目标文件夹"
            panel.message = "Plastic memories 会在这里创建一个新目录，存放恢复的文件。"
            panel.prompt = "恢复到此处"
        } else {
            panel.title = "选择 Plastic memories 备份 ZIP"
            panel.allowedContentTypes = [.zip]
            panel.prompt = "继续"
        }
        return await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { result in
                continuation.resume(returning: result == .OK ? panel.url : nil)
            }
        }
    }

    func restoreBackup(reply: @escaping (Any?, String?) -> Void) {
        guard !backupActive, let window, window.attachedSheet == nil else {
            reply(nil, "请先结束当前的备份或恢复操作。")
            return
        }
        backupActive = true
        Task {
            defer { backupActive = false }
            guard let archive = await restoreLocation(in: window, directory: false),
                  let parent = await restoreLocation(in: window, directory: true) else {
                reply(["cancelled": true], nil)
                return
            }
            do { reply(try await deployment.restoreBackup(archive, into: parent, project: consoleDirectory()), nil) }
            catch { reply(nil, (error as? DeploymentFailure)?.message ?? "未能恢复备份。") }
        }
    }

    func save(defaultName: String, zip: Bool = false, title: String? = nil, write: @escaping @Sendable (URL) throws -> Void,
                      reply: @escaping (Any?, String?) -> Void) {
        guard let window, window.attachedSheet == nil else {
            reply(nil, "请先结束当前的保存操作。")
            return
        }
        let panel = NSSavePanel()
        panel.title = title ?? (zip ? "保存记忆备份" : "保存配置")
        panel.prompt = "保存"
        panel.nameFieldStringValue = defaultName
        if zip { panel.allowedContentTypes = [.zip] }
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let destination = panel.url else {
                reply(["cancelled": true], nil)
                return
            }
            Task {
                do {
                    try await Task.detached(priority: .utility) { try write(destination) }.value
                    reply(["name": destination.lastPathComponent], nil)
                } catch {
                    reply(nil, (error as? SetupFailure)?.message ?? "无法保存文件。请检查目标文件夹的写入权限。")
                }
            }
        }
    }

    nonisolated private static func digest(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var sha256 = SHA256()
        while let data = try handle.read(upToCount: 1024 * 1024), !data.isEmpty { sha256.update(data: data) }
        return sha256.finalize().map { String(format: "%02x", $0) }.joined()
    }

    nonisolated private static func writeArchive(_ source: URL, sha256: String, to destination: URL) throws {
        let temporary = destination.deletingLastPathComponent().appendingPathComponent(".fish-memory-\(UUID().uuidString)")
        let files = FileManager.default
        defer { try? files.removeItem(at: temporary) }
        try files.copyItem(at: source, to: temporary)
        try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: temporary.path)
        guard try digest(of: temporary) == sha256 else { throw SetupFailure(message: "保存的备份未通过校验。") }
        guard rename(temporary.path, destination.path) == 0 else { throw SetupFailure(message: "备份写入失败。") }
    }

    nonisolated static func writeConfiguration(_ data: Data, to destination: URL) throws {
        let temporary = destination.deletingLastPathComponent().appendingPathComponent(".fish-memory-\(UUID().uuidString)")
        let fileManager = FileManager.default
        defer { try? fileManager.removeItem(at: temporary) }
        guard fileManager.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]),
              rename(temporary.path, destination.path) == 0 else {
            throw SetupFailure(message: "配置写入失败。")
        }
    }
}
