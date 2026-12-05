import Foundation
import Darwin

struct DeploymentFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

@MainActor
final class ServiceDeployment {
    private let files = FileManager.default
    private let session: URLSession
    private let logDirectory: URL

    init(session: URLSession, logDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Logs/FishBuddyMemory")) {
        self.session = session
        self.logDirectory = logDirectory
    }

    static var usesTestLauncher: Bool { ProcessInfo.processInfo.environment["FISH_MEMORY_MANAGED_DSH"] == "1" }

    private func stoppedFile(in directory: URL) -> URL { directory.appendingPathComponent(".fish-memory-stopped") }

    func stoppedPort(in directory: URL) -> Int? {
        guard let text = try? String(contentsOf: stoppedFile(in: directory), encoding: .utf8) else { return nil }
        return Int(text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private func markStopped(port: Int, in directory: URL) throws {
        try Data("\(port)\n".utf8).write(to: stoppedFile(in: directory), options: .atomic)
    }

    private func clearStoppedMarker(in directory: URL) throws {
        do { try files.removeItem(at: stoppedFile(in: directory)) }
        catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {}
    }

    private func deploymentLock(in directory: URL) throws -> Int32 {
        let path = directory.appendingPathComponent(".fish-memory-launch.lock").path
        let lock = Darwin.open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw DeploymentFailure(message: "无法写入部署目录。") }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            Darwin.close(lock)
            throw DeploymentFailure(message: "该部署正在启动或关闭。")
        }
        return lock
    }

    static func isProject(_ directory: URL) -> Bool {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("package.json")),
              let package = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              package["name"] as? String == "fish-buddy-memory" else { return false }
        return FileManager.default.fileExists(atPath: directory.appendingPathComponent("src/server.mjs").path)
    }

    private func readConfig(_ path: URL) throws -> String? {
        do { return try String(contentsOf: path, encoding: .utf8) }
        catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            return nil
        }
    }

    private func setting(_ key: String, in document: String) -> String? {
        guard let expression = try? NSRegularExpression(pattern: #"(?m)^[ \t]*(?:export[ \t]+)?"# + key
            + #"[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^#\r\n]*))[ \t]*(?:#.*)?$"#),
              let match = expression.matches(in: document, range: NSRange(document.startIndex..., in: document)).last else {
            return nil
        }
        for capture in 1...3 {
            if let range = Range(match.range(at: capture), in: document) {
                return String(document[range]).trimmingCharacters(in: .whitespaces)
            }
        }
        return nil
    }

    func savedSettings(in directory: URL) throws -> [String: String] {
        let content = try readConfig(directory.appendingPathComponent("fish-memory.env"))
            ?? readConfig(directory.appendingPathComponent(".env")) ?? ""
        let keys = ["FISH_MEMORY_TOKEN", "FISH_MEMORY_PORT", "FISH_MEMORY_COMPANION", "FISH_MEMORY_POOLS", "FISH_MEMORY_DATA_DIR",
                    "FISH_MEMORY_QDRANT_URL", "FISH_MEMORY_QDRANT_KEY", "FISH_MEMORY_EMBED_URL", "FISH_MEMORY_EMBED_KEY", "FISH_MEMORY_EMBED_MODEL", "FISH_MEMORY_EMBED_DIM", "FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES",
                    "FISH_MEMORY_RERANK_URL", "FISH_MEMORY_RERANK_KEY"]
        return Dictionary(uniqueKeysWithValues: keys.compactMap { key in setting(key, in: content).map { (key, $0) } })
    }

    private func tokenLine(_ token: String) throws -> String {
        if !token.contains("'") { return "FISH_MEMORY_TOKEN='\(token)'" }
        if !token.contains(where: { "\"$\\".contains($0) }) { return "FISH_MEMORY_TOKEN=\"\(token)\"" }
        throw DeploymentFailure(message: "现有令牌无法安全写入配置文件，请在「服务与存储 → 部署」核对。")
    }

    func latestLog() -> URL? {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey, .creationDateKey]
        let entries = try? files.contentsOfDirectory(at: logDirectory, includingPropertiesForKeys: Array(keys),
                                                     options: [.skipsHiddenFiles])
        return entries?.compactMap { url -> (url: URL, date: Date)? in
            guard url.lastPathComponent.hasPrefix("startup-"), url.pathExtension == "log",
                  let info = try? url.resourceValues(forKeys: keys),
                  info.isRegularFile == true, info.isSymbolicLink != true else { return nil }
            return (url, info.creationDate ?? .distantPast)
        }.max { $0.date < $1.date }?.url
    }

    private func makeLog() throws -> FileHandle {
        try files.createDirectory(at: logDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let url = logDirectory.appendingPathComponent("startup-\(UUID().uuidString).log")
        let descriptor = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard descriptor >= 0 else { throw DeploymentFailure(message: "无法创建启动日志。") }
        return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    }

    private var environment: [String: String] {
        var result = ProcessInfo.processInfo.environment.filter {
            !$0.key.hasPrefix("FISH_MEMORY_") && !$0.key.hasPrefix("COMPOSE_")
        }
        let standard = ["/opt/homebrew/bin", "/usr/local/bin",
                        files.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin").path, "/usr/bin", "/bin"]
        result["PATH"] = ([result["PATH"] ?? ""] + standard).joined(separator: ":")
        return result
    }

    private func executable(_ name: String, path: String) -> URL? {
        path.split(separator: ":").lazy.map {
            URL(fileURLWithPath: String($0), isDirectory: true).appendingPathComponent(name)
        }.first { files.isExecutableFile(atPath: $0.path) }
    }

    private func spawn(_ executable: URL, _ arguments: [String], in directory: URL,
                       environment: [String: String], output: FileHandle, errors: FileHandle? = nil) throws -> Process {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        process.currentDirectoryURL = directory
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = errors ?? output
        try process.run()
        return process
    }

    private func capture(_ program: URL, _ arguments: [String], in directory: URL,
                         environment: [String: String], log: FileHandle, error: String) async throws -> String {
        let pipe = Pipe()
        let command = try spawn(program, arguments, in: directory, environment: environment,
                                output: pipe.fileHandleForWriting, errors: log)
        try pipe.fileHandleForWriting.close()
        try await wait(command, seconds: 15, error: error)
        return String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func wait(_ process: Process, seconds: Double, error: String) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(seconds))
        while process.isRunning {
            if clock.now >= deadline {
                process.terminate()
                throw DeploymentFailure(message: error)
            }
            try await Task.sleep(for: .milliseconds(160))
        }
        guard process.terminationStatus == 0 else { throw DeploymentFailure(message: error) }
    }

    func restoreBackup(_ archive: URL, into parent: URL, project: URL) async throws -> [String: Any] {
        let env = environment
        guard let node = executable("node", path: env["PATH"] ?? "") else {
            throw DeploymentFailure(message: "恢复备份需要安装 Node.js 24 或更新版本。")
        }
        guard files.fileExists(atPath: project.appendingPathComponent("scripts/restore-backup.mjs").path) else {
            throw DeploymentFailure(message: "未找到恢复程序。请从 Plastic memories 项目目录打开控制台。")
        }
        let pipe = Pipe()
        let command = try spawn(node, ["scripts/restore-backup.mjs", archive.path, parent.path], in: project,
                                environment: env, output: pipe.fileHandleForWriting, errors: .nullDevice)
        try pipe.fileHandleForWriting.close()
        do { try await wait(command, seconds: 3600, error: "未能运行恢复程序。请检查 Node.js 和项目依赖。") }
        catch { if command.isRunning { throw error } }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        guard let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw DeploymentFailure(message: "未能运行恢复程序。请检查 Node.js 和项目依赖。")
        }
        if let error = result["error"] as? String { throw DeploymentFailure(message: error) }
        guard command.terminationStatus == 0, result["directory"] is String else {
            throw DeploymentFailure(message: "未能完成备份恢复。")
        }
        return result
    }

    private func portAvailable(_ port: Int) -> Bool {
        let descriptor = socket(AF_INET, SOCK_STREAM, 0)
        guard descriptor >= 0 else { return false }
        defer { Darwin.close(descriptor) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = UInt16(port).bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var reuse: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
    }

    private func responding(_ port: Int, token: String) async -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(port)/v1/status") else { return false }
        var request = URLRequest(url: url, timeoutInterval: 1)
        guard let (challenge, unauthorized) = try? await session.data(for: request),
              (unauthorized as? HTTPURLResponse)?.statusCode == 401,
              let error = (try? JSONSerialization.jsonObject(with: challenge)) as? [String: String],
              error["error"] == "需要记忆服务令牌" else { return false }
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        guard let (data, response) = try? await session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
        return result["companion"] is String && result["vector"] is [String: Any]
    }

    private func localDocker(in directory: URL, environment env: [String: String], log: FileHandle) async throws -> URL {
        guard let docker = executable("docker", path: env["PATH"] ?? "/usr/bin:/bin") else {
            throw DeploymentFailure(message: "找不到 Docker。请启动已安装的 Docker，或使用本机 Node.js。")
        }
        let context = try await capture(docker, ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
            in: directory, environment: env, log: log, error: "无法读取 Docker 的连接设置。")
        let host = env["DOCKER_CONTEXT"]?.isEmpty == false ? context : env["DOCKER_HOST"] ?? context
        guard host.hasPrefix("unix://") else { throw DeploymentFailure(message: "请选择 Docker 的本机环境。") }
        return docker
    }

    private func listener(on port: Int, in directory: URL, log: FileHandle) async -> Int32? {
        let lsof = URL(fileURLWithPath: "/usr/sbin/lsof")
        guard let output = try? await capture(lsof, ["-nP", "-t", "-iTCP:\(port)", "-sTCP:LISTEN"],
                    in: directory, environment: environment, log: log, error: "无法读取端口的监听进程。") else { return nil }
        let processes = Set(output.split(whereSeparator: \.isNewline).compactMap { Int32($0) })
        return processes.count == 1 ? processes.first : nil
    }

    private func nodeIdentity(_ pid: Int32, in directory: URL, log: FileHandle) async -> String? {
        let ps = URL(fileURLWithPath: "/bin/ps"), lsof = URL(fileURLWithPath: "/usr/sbin/lsof")
        let process = ["-ww", "-p", String(pid)]
        guard let command = try? await capture(ps, process + ["-o", "lstart=", "-o", "command="],
                    in: directory, environment: environment, log: log, error: "无法读取 Node.js 进程。"),
              command.hasSuffix(" src/server.mjs") || command.hasSuffix(" " + directory.appendingPathComponent("src/server.mjs").path),
              let executable = try? await capture(ps, process + ["-o", "comm="],
                    in: directory, environment: environment, log: log, error: "无法确认 Node.js 进程。"),
              URL(fileURLWithPath: executable).lastPathComponent == "node",
              let output = try? await capture(lsof, ["-nP", "-a", "-p", String(pid), "-d", "cwd", "-Fn"],
                    in: directory, environment: environment, log: log, error: "无法确认 Node.js 项目目录。"),
              let cwd = output.split(whereSeparator: \.isNewline).first(where: { $0.hasPrefix("n") }),
              URL(fileURLWithPath: String(cwd.dropFirst())).resolvingSymlinksInPath().path == directory.resolvingSymlinksInPath().path else { return nil }
        return command
    }

    func stop(in directory: URL) async throws -> [String: Any] {
        let lock = try deploymentLock(in: directory)
        defer { Darwin.close(lock) }
        return try await stopLocked(in: directory)
    }

    private func stopLocked(in directory: URL) async throws -> [String: Any] {
        let settings = try savedSettings(in: directory)
        guard let port = Int(settings["FISH_MEMORY_PORT"] ?? "8787"), (1...65535).contains(port) else {
            throw DeploymentFailure(message: "已保存的记忆服务端口无效。")
        }
        let alreadyStopped = portAvailable(port)
        let log = try makeLog()
        defer { try? log.close() }
        var stoppedNode: Int32?
        if Self.usesTestLauncher {
            try markStopped(port: port, in: directory)
            let process = try spawn(URL(fileURLWithPath: "/bin/sh"), ["launch/start-services.sh", "stop"],
                in: directory, environment: environment, output: log)
            try await wait(process, seconds: 30, error: "无法关闭测试版记忆服务，请查看日志。")
        } else if !alreadyStopped {
            guard let token = settings["FISH_MEMORY_TOKEN"], await responding(port, token: token) else {
                throw DeploymentFailure(message: "无法确认该端口是本项目的记忆服务。请核对部署目录和令牌。")
            }
            if let pid = await listener(on: port, in: directory, log: log), pid > 1,
               let identity = await nodeIdentity(pid, in: directory, log: log) {
                guard await listener(on: port, in: directory, log: log) == pid,
                      await nodeIdentity(pid, in: directory, log: log) == identity,
                      Darwin.kill(pid, SIGTERM) == 0 else { throw DeploymentFailure(message: "记忆服务进程已变化，请刷新后重试。") }
                stoppedNode = pid
            } else {
                try await stopCompose(in: directory, port: port, log: log)
            }
        }
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(25))
        while !portAvailable(port) || stoppedNode.map({ Darwin.kill($0, 0) == 0 }) == true {
            guard clock.now < deadline else { throw DeploymentFailure(message: "记忆服务尚未停止，请查看日志。") }
            try await Task.sleep(for: .milliseconds(200))
        }
        try markStopped(port: port, in: directory)
        return ["port": port, "alreadyStopped": alreadyStopped]
    }

    private func stopCompose(in directory: URL, port: Int, log: FileHandle) async throws {
        let env = environment
        guard files.fileExists(atPath: directory.appendingPathComponent("compose.yaml").path),
              executable("docker", path: env["PATH"] ?? "") != nil else {
            throw DeploymentFailure(message: "无法确认该监听进程属于本项目的 Node.js 或 Docker Compose 部署。")
        }
        let docker = try await localDocker(in: directory, environment: env, log: log)
        let envFile = files.fileExists(atPath: directory.appendingPathComponent("fish-memory.env").path) ? "fish-memory.env" : ".env"
        let compose = ["compose", "--file", "compose.yaml", "--env-file", envFile]
        let address = try await capture(docker, compose + ["port", "memory", "8787"], in: directory,
            environment: env, log: log, error: "该项目没有可关闭的 Docker Compose 记忆服务。")
        guard address == "127.0.0.1:\(port)" else { throw DeploymentFailure(message: "Docker Compose 的记忆服务端口与已保存配置不一致。") }
        let process = try spawn(docker, compose + ["stop", "memory"], in: directory, environment: env, output: log)
        try await wait(process, seconds: 35, error: "无法关闭 Docker Compose 记忆服务，请查看日志。")
    }

    func start(in directory: URL, mode: String, config: String, port: Int, expectedToken: String? = nil,
               progress: @MainActor (String) -> Void, save: (Data, URL) throws -> Void) async throws -> [String: Any] {
        let lock = try deploymentLock(in: directory)
        defer { Darwin.close(lock) }
        return try await startLocked(in: directory, mode: mode, config: config, port: port, expectedToken: expectedToken, progress: progress, save: save)
    }

    func restartEmbedding(in directory: URL, mode: String, embedding: [String: Any], serviceUrl: String, token: String,
                          progress: @MainActor (String) -> Void, save: (Data, URL) throws -> Void) async throws -> [String: Any] {
        let lock = try deploymentLock(in: directory)
        defer { Darwin.close(lock) }
        let destination = directory.appendingPathComponent("fish-memory.env")
        let previous = try readConfig(destination)
        let base = try previous ?? readConfig(directory.appendingPathComponent(".env")) ?? ""
        let port = Int(setting("FISH_MEMORY_PORT", in: base) ?? "8787") ?? 0
        guard (1...65535).contains(port), let savedToken = setting("FISH_MEMORY_TOKEN", in: base), !savedToken.isEmpty else {
            throw DeploymentFailure(message: "所选部署缺少有效的记忆服务端口或令牌。请在「服务与存储」保存并启动。")
        }
        guard let target = URLComponents(string: serviceUrl), target.scheme?.lowercased() == "http",
              ["127.0.0.1", "localhost", "[::1]", "::1"].contains(target.host?.lowercased()),
              (target.port ?? 80) == port, target.user == nil, target.password == nil, target.query == nil,
              target.fragment == nil, ["","/"].contains(target.path) else {
            throw DeploymentFailure(message: "重建目标与所选部署的本机端口 \(port) 不一致。请在「服务与存储」重新选择部署，再核对重建目标。")
        }
        guard savedToken == token else {
            throw DeploymentFailure(message: "所选部署的服务令牌已变化。请重新打开控制台以载入部署配置，然后重试。")
        }
        guard let raw = embedding["url"] as? String, var url = URLComponents(string: raw),
              ["http","https"].contains(url.scheme), url.host?.isEmpty == false, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, let model = embedding["model"] as? String, !model.isEmpty,
              let key = embedding["key"] as? String, let sha = embedding["sha256"] as? String,
              (sha.isEmpty || sha.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil),
              let dim = embedding["dimensions"] as? Int, (1...65536).contains(dim) else {
            throw DeploymentFailure(message: "嵌入配置无效，请重新测试模型。")
        }
        func settingLine(_ name: String, _ value: String) throws -> String {
            guard value.rangeOfCharacter(from: .controlCharacters) == nil else { throw DeploymentFailure(message: "嵌入字段含有控制字符。") }
            if !value.contains("'") { return name + "='" + value + "'" }
            if !value.contains(where: { "\"$`\\\\".contains($0) }) { return name + "=\"" + value + "\"" }
            throw DeploymentFailure(message: "无法写入嵌入字段，请使用简短的模型别名。")
        }
        // Validate every user-provided value before interrupting the running service.
        let rebuildId = UUID().uuidString
        let fields = try ["FISH_MEMORY_EMBED_MODEL": model, "FISH_MEMORY_EMBED_KEY": key,
                          "FISH_MEMORY_EMBED_DIM": String(dim), "FISH_MEMORY_EMBED_GGUF_SHA256": sha,
                          "FISH_MEMORY_EMBED_REBUILD_ID": rebuildId].sorted { $0.key < $1.key }
            .map { try settingLine($0.key, $0.value) }
        _ = try settingLine("FISH_MEMORY_EMBED_URL", raw)
        let oldPortAvailable = portAvailable(port)
        var actualMode = Self.usesTestLauncher ? "node" : mode
        if !oldPortAvailable && !Self.usesTestLauncher {
            let log = try makeLog()
            defer { try? log.close() }
            if let pid = await listener(on: port, in: directory, log: log), await nodeIdentity(pid, in: directory, log: log) != nil {
                actualMode = "node"
            } else { actualMode = "compose" }
        }
        if actualMode == "node" && (setting("FISH_MEMORY_QDRANT_URL", in: base) ?? "").isEmpty {
            throw DeploymentFailure(message: "请先为当前部署配置专用 Qdrant 地址。")
        }
        if actualMode == "compose", ["localhost","127.0.0.1","[::1]"].contains(url.host) { url.host = "host.docker.internal" }
        let urlLine = try settingLine("FISH_MEMORY_EMBED_URL", url.string ?? raw)
        let names = ["URL","KEY","MODEL","DIM","GGUF_SHA256","REBUILD_ID"].map { "FISH_MEMORY_EMBED_" + $0 }.joined(separator: "|")
        let cleaned = base.replacingOccurrences(of: "(?m)^[ \\t]*(?:export[ \\t]+)?(?:" + names + ")[ \\t]*=[^\\r\\n]*(?:\\r?\\n|$)", with: "", options: .regularExpression)
        let marker = "\n# Plastic memories 控制台保存的设置\n"
        let endMarker = "\n# Plastic memories 控制台设置结束\n"
        let settings = (fields + [urlLine]).joined(separator: "\n")
        var updated = cleaned
        if let start = cleaned.range(of: marker, options: .backwards),
           let end = cleaned.range(of: endMarker, range: start.upperBound..<cleaned.endIndex) {
            updated.insert(contentsOf: "\n" + settings, at: end.lowerBound)
        } else {
            updated += marker + settings + endMarker
        }
        progress("正在重启本机记忆服务…")
        let stopped = try await stopLocked(in: directory)
        do {
            var result = try await startLocked(in: directory, mode: actualMode, config: updated, port: port,
                                         replacement: updated, progress: progress, save: save)
            result["rebuildId"] = rebuildId
            return result
        } catch {
            let failure = error
            do {
                if let previous { try save(Data(previous.utf8), destination) }
                else if files.fileExists(atPath: destination.path) { try files.removeItem(at: destination) }
                if stopped["alreadyStopped"] as? Bool == false {
                    _ = try await startLocked(in: directory, mode: actualMode, config: base, port: port,
                                              replacement: base, progress: progress, save: save)
                }
            } catch { throw DeploymentFailure(message: "重启失败，恢复原服务时遇到错误。请在「服务与存储」查看日志。") }
            throw failure
        }
    }

    private func startLocked(in directory: URL, mode: String, config: String, port: Int, replacement: String? = nil, expectedToken: String? = nil,
                             progress: @MainActor (String) -> Void, save: (Data, URL) throws -> Void) async throws -> [String: Any] {
        let destination = directory.appendingPathComponent("fish-memory.env")
        let existing = try readConfig(destination)
        let base = try existing ?? readConfig(directory.appendingPathComponent(".env")) ?? ""
        let managed = Self.usesTestLauncher
        if managed && (mode != "node" || port != Int(setting("FISH_MEMORY_PORT", in: base) ?? "")) {
            throw DeploymentFailure(message: "Mac 测试版通过本机 Node.js 和已配对的测试端口启动。")
        }
        let existingToken = setting("FISH_MEMORY_TOKEN", in: base)
        let suppliedToken = setting("FISH_MEMORY_TOKEN", in: config)
        let rotating = expectedToken != nil && !managed
        if rotating {
            guard expectedToken == existingToken else {
                throw DeploymentFailure(message: "本机令牌已变化，请重新打开控制台后再更换。")
            }
            if let previousPort = Int(setting("FISH_MEMORY_PORT", in: base) ?? "8787"), !portAvailable(previousPort) {
                throw DeploymentFailure(message: "请先关闭本机记忆服务，再保存并启动以更换令牌。")
            }
        }
        guard let token = rotating ? suppliedToken : (existingToken?.isEmpty == false ? existingToken : suppliedToken),
              (24...256).contains(token.utf8.count), token.utf8.allSatisfy({ (0x21...0x7e).contains($0) }) else {
            throw DeploymentFailure(message: "记忆服务令牌无效，请在「服务与存储 → 部署」核对。")
        }
        let marker = "\n# Plastic memories 控制台保存的设置\n"
        let endMarker = "\n# Plastic memories 控制台设置结束\n"
        let settings = config.split(whereSeparator: \.isNewline)
            .filter { !$0.hasPrefix("FISH_MEMORY_TOKEN=") }.joined(separator: "\n")
        let block = marker + (try tokenLine(token)) + "\n" + settings + endMarker
        // Normalize the managed block from earlier installations before replacing it.
        var content = base
            .replacingOccurrences(of: "\n# 鱼搭子控制台保存的设置\n", with: marker)
            .replacingOccurrences(of: "\n# 鱼搭子控制台设置结束\n", with: endMarker)
            .replacingOccurrences(of: "\n# Agent -buddy 控制台保存的设置\n", with: marker)
            .replacingOccurrences(of: "\n# Agent -buddy 控制台设置结束\n", with: endMarker)
        if let start = content.range(of: marker, options: .backwards),
           let end = content.range(of: endMarker, range: start.upperBound..<content.endIndex) {
            content.replaceSubrange(start.lowerBound..<end.upperBound, with: block)
        } else {
            content += "\n" + block
        }
        if let replacement { content = replacement }
        func saveIfChanged() throws -> Bool {
            guard existing != content else { return false }
            if let existing {
                try save(Data(existing.utf8), directory.appendingPathComponent("fish-memory.env.previous"))
            }
            try save(Data(content.utf8), destination)
            return true
        }

        let result: [String: Any] = ["port": port, "token": token]
        if !portAvailable(port) {
            if await responding(port, token: token) {
                if replacement != nil { throw DeploymentFailure(message: "服务端口被其他进程占用，请刷新后重试。") }
                let configurationSaved = try saveIfChanged()
                try clearStoppedMarker(in: directory)
                return result.merging(["alreadyRunning": true, "configurationSaved": configurationSaved]) { _, new in new }
            }
            throw DeploymentFailure(message: "端口 \(port) 已被占用，请选择其他服务端口。")
        }
        if let existingToken, !existingToken.isEmpty,
           let previousPort = Int(setting("FISH_MEMORY_PORT", in: base) ?? "8787"),
           previousPort != port, (1...65535).contains(previousPort),
           await responding(previousPort, token: existingToken) {
            throw DeploymentFailure(message: "该项目的记忆服务已在端口 \(previousPort) 运行。")
        }

        let log = try makeLog()
        defer { try? log.close() }
        var env = environment
        let path = env["PATH"] ?? "/usr/bin:/bin"
        let program: URL
        let arguments: [String]
        if managed {
            program = URL(fileURLWithPath: "/bin/sh")
            arguments = ["launch/start-services.sh", "start"]
        } else if mode == "node" {
            guard let node = executable("node", path: path) else {
                throw DeploymentFailure(message: "找不到 Node.js。请安装 Node.js 24 或更高版本。")
            }
            program = node
            env["PATH"] = node.deletingLastPathComponent().path + ":" + path
            let version = try spawn(node, ["-e", "process.exit(+process.versions.node.split('.')[0] >= 24 ? 0 : 1)"],
                                    in: directory, environment: env, output: log)
            try await wait(version, seconds: 8, error: "需要 Node.js 24 或更高版本。")
            let probe = try spawn(node, ["--input-type=module", "-e", "await import('yauzl'); await import('yazl')"],
                                  in: directory, environment: env, output: FileHandle.nullDevice)
            do { try await wait(probe, seconds: 8, error: "需要安装运行依赖。") }
            catch {
                guard let npm = executable("npm", path: env["PATH"] ?? path) else {
                    throw DeploymentFailure(message: "缺少 npm，无法安装记忆服务依赖。")
                }
                progress("正在安装记忆服务依赖…")
                let install = try spawn(npm, ["ci", "--ignore-scripts"], in: directory, environment: env, output: log)
                try await wait(install, seconds: 300, error: "安装依赖失败，请查看日志。")
            }
            arguments = ["--env-file=fish-memory.env", "src/server.mjs"]
        } else {
            guard files.fileExists(atPath: directory.appendingPathComponent("compose.yaml").path) else {
                throw DeploymentFailure(message: "部署目录中缺少 compose.yaml。")
            }
            let docker = try await localDocker(in: directory, environment: env, log: log)
            program = docker
            let info = try spawn(docker, ["info", "--format", "{{.ServerVersion}}"], in: directory, environment: env, output: log)
            try await wait(info, seconds: 15, error: "Docker 未启动或无法连接。请打开 Docker 后重试。")
            arguments = ["compose", "--file", "compose.yaml", "--env-file", "fish-memory.env", "up", "-d", "--build"]
                + (replacement != nil ? ["--no-deps", "memory"] : (setting("FISH_MEMORY_QDRANT_URL", in: config) ?? "").isEmpty ? [] : ["memory"])
        }

        if mode == "compose" {
            let staged = directory.appendingPathComponent(".fish-memory-launch-\(UUID().uuidString).env")
            defer { try? files.removeItem(at: staged) }
            try save(Data(content.utf8), staged)
            let running = try await capture(program,
                ["compose", "--file", "compose.yaml", "--env-file", staged.lastPathComponent,
                 "ps", "--status", "running", "--quiet", "memory"],
                in: directory, environment: env, log: log, error: "无法检查项目中的 Docker Compose 服务。")
            guard running.isEmpty else { throw DeploymentFailure(message: "该项目的 Docker Compose 记忆服务已在运行，请核对端口和令牌。") }
        }
        _ = try saveIfChanged()
        progress("正在启动记忆服务并检查连接…")
        let process = try spawn(program, arguments, in: directory, environment: env, output: log)
        if managed { try await wait(process, seconds: 55, error: "测试版记忆服务启动失败，请查看日志。") }
        if mode == "compose" { try await wait(process, seconds: 600, error: "Docker Compose 启动失败，请查看日志。") }
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(30))
        while clock.now < deadline {
            if mode == "node" && !managed && !process.isRunning {
                throw DeploymentFailure(message: "记忆服务启动后退出，请查看日志。")
            }
            if await responding(port, token: token) {
                try clearStoppedMarker(in: directory)
                return result
            }
            try await Task.sleep(for: .milliseconds(300))
        }
        if mode == "node" && process.isRunning { process.terminate() }
        if mode == "compose",
           let details = try? spawn(program, ["compose", "--file", "compose.yaml", "--env-file", "fish-memory.env",
                "logs", "--tail", "60", "--no-color", "memory"], in: directory, environment: env, output: log) {
            try? await wait(details, seconds: 8, error: "无法读取 Compose 日志。")
        }
        throw DeploymentFailure(message: "端口 \(port) 上的记忆服务未通过启动检查，请查看日志。")
    }
}
