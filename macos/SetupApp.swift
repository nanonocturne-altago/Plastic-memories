import AppKit
import CryptoKit
import UniformTypeIdentifiers
import WebKit

private final class StopRedirects: NSObject, URLSessionTaskDelegate {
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

private struct SetupFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private struct VerifiedBackup {
    let directory: URL
    let file: URL
    let sha256: String
    let name: String
}

private struct StageConversation: Sendable {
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

    static func find(_ sessionId: String) throws -> StageConversation {
        guard sessionId.range(of: sessionPattern, options: .regularExpression) != nil else {
            throw SetupFailure(message: "请填写完整的会话 ID。")
        }
        if let match = try readLocal().filter({ $0.sessionId == sessionId })
            .max(by: { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) }) { return match }
        throw SetupFailure(message: "未找到这个本机会话。请核对完整的会话 ID。")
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

@MainActor
private final class SetupApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private let name = "Plastic memories"
    private var window: NSWindow?
    private var entry: URL?
    private let loopback = Set(["127.0.0.1", "::1", "[::1]", "localhost"])
    private let configurationFiles = Set(["fish-memory.env", "fish-buddy-memory.json"])
    private let resources = SystemResources()
    private let localLlama = LocalLlamaBridge()
    private var installingDSHPlugin = false
    private var backupActive = false
    private var serviceStarting = false
    private let deploymentPathKey = "FishMemoryDeploymentPath"
    private lazy var deployment = ServiceDeployment(session: querySession)
    private lazy var querySession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 3
        config.timeoutIntervalForResource = 4
        return URLSession(configuration: config, delegate: StopRedirects(), delegateQueue: nil)
    }()
    private lazy var memorySession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config, delegate: StopRedirects(), delegateQueue: nil)
    }()
    private lazy var backupSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 3600
        config.timeoutIntervalForResource = 3600
        return URLSession(configuration: config, delegate: StopRedirects(), delegateQueue: nil)
    }()

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenus()
        guard let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "setup") else {
            let alert = NSAlert()
            alert.messageText = "找不到配置界面"
            alert.informativeText = "请从项目目录重新构建 Plastic memories。"
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        entry = page.standardizedFileURL
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "setupHost")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self

        let frame = NSRect(x: 0, y: 0, width: 1010, height: 686)
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.title = name
        window.contentMinSize = NSSize(width: 700, height: 510)
        window.isReleasedWhenClosed = false
        window.toolbar = NSToolbar(identifier: "FishMemorySetup")
        window.toolbarStyle = .unifiedCompact
        window.contentView = webView
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
        webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        if #available(macOS 14, *) { NSApp.activate() }
        else { NSApp.activate(ignoringOtherApps: true) }
    }

    func applicationWillTerminate(_ notification: Notification) { localLlama.close() }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let destination = navigationAction.request.url?.standardizedFileURL
        decisionHandler(navigationAction.targetFrame?.isMainFrame == true && destination == entry ? .allow : .cancel)
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.standardizedFileURL == entry,
              let payload = message.body as? [String: Any], let action = payload["action"] as? String else {
            replyHandler(nil, "配置页面尚未就绪。")
            return
        }
        switch action {
        case "resources":
            Task {
                let sample = await resources.sample()
                replyHandler(sample.webValues, nil)
            }
        case "export-plugin-guide":
            guard let guide = Bundle.main.url(forResource: "HOST-COMPATIBILITY", withExtension: "md", subdirectory: "dsh") else {
                replyHandler(nil, "应用内缺少插件兼容指南。")
                return
            }
            save(defaultName: guide.lastPathComponent, title: "导出插件兼容指南", write: { destination in
                try Self.writeConfiguration(Data(contentsOf: guide), to: destination)
            }, reply: replyHandler)
        case "dsh-plugin":
            guard let operation = payload["operation"] as? String, ["status", "install"].contains(operation),
                  let profile = payload["profile"] as? String, let root = Bundle.main.resourceURL else {
                replyHandler(nil, "插件请求无效。")
                return
            }
            if installingDSHPlugin { replyHandler(nil, "正在安装插件，请稍候。"); return }
            let installer = DSHPluginInstaller(resources: root.appendingPathComponent("dsh"))
            let installing = operation == "install"
            if installing { installingDSHPlugin = true }
            Task {
                defer { if installing { installingDSHPlugin = false } }
                do {
                    let result = try await Task.detached(priority: .userInitiated) {
                        try installing ? installer.install(profile: profile) : installer.status(profile: profile)
                    }.value
                    replyHandler(result, nil)
                } catch { replyHandler(nil, error.localizedDescription) }
            }
        case "local-llama":
            localLlama.request(payload, reply: replyHandler)
        case "models":
            Task {
                do { replyHandler(try await fetchModelEndpoint(payload), nil) }
                catch let error as SetupFailure { replyHandler(nil, error.message) }
                catch { replyHandler(nil, "无法读取模型服务。请核对地址、运行状态和密钥。") }
            }
        case "overview-status":
            Task { replyHandler(await fetchOverviewStatus(payload), nil) }
        case "memory":
            Task {
                do { replyHandler(try await fetchMemory(payload), nil) }
                catch let error as SetupFailure { replyHandler(nil, error.message) }
                catch { replyHandler(nil, "无法读取记忆服务。请核对连接设置和服务运行状态。") }
            }
        case "local-sessions", "stage-sessions":
            Task {
                do {
                    var result: [String: Any] = ["sessions": try await localSessions(payload)]
                    result["managedDsh"] = try managedDshInfo()
                    replyHandler(result, nil)
                } catch let error as SetupFailure {
                    replyHandler(nil, error.message)
                } catch {
                    replyHandler(nil, "无法读取本机会话。请检查记忆服务和会话目录。")
                }
            }
        case "lookup-session":
            guard let id = payload["sessionId"] as? String else { replyHandler(nil, "请输入会话 ID。"); return }
            Task {
                do {
                    if id.hasPrefix("agent:") {
                        let catalog = try await readAgentCatalog(consoleConnection(payload: payload))
                        guard let record = catalog.sessions.first(where: { $0["sessionId"] as? String == id }) else {
                            throw SetupFailure(message: "未找到这个 Agent 会话。请重新读取会话列表。")
                        }
                        replyHandler(["session": record], nil)
                    } else {
                        let record = try await Task.detached(priority: .userInitiated) { try StageConversation.find(id) }.value
                        replyHandler(["session": record.webValues], nil)
                    }
                } catch { replyHandler(nil, error.localizedDescription) }
            }
        case "console-state":
            do {
                let directory = consoleDirectory()
                let settings = try deployment.savedSettings(in: directory)
                if let state = payload["state"] as? [String: Any] {
                    replyHandler(["state": try PoolSettings.save(state, in: directory, settings: settings)], nil)
                } else {
                    let connection = try consoleConnection(payload: ["useInstalled": true])
                    var result: [String: Any] = ["state": try PoolSettings.read(in: directory, settings: settings),
                                                 "deployedShortQueries": settings["FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES"] == "1",
                                                 "connection": connection as Any? ?? NSNull()]
                    if let base = settings["FISH_MEMORY_EMBED_URL"], !base.isEmpty,
                       let model = settings["FISH_MEMORY_EMBED_MODEL"], !model.isEmpty {
                        result["deployedEmbedding"] = ["model": model, "dimensions": Int(settings["FISH_MEMORY_EMBED_DIM"] ?? "4096") ?? 0] as [String: Any]
                    }
                    result["deployment"] = deploymentInfo(directory, settings)
                    result["managedDsh"] = try managedDshInfo()
                    replyHandler(result, nil)
                }
            } catch {
                replyHandler(nil, error.localizedDescription)
            }
        case "memory-pools":
            Task {
                do { replyHandler(try await fetchMemoryPools(payload), nil) }
                catch { replyHandler(nil, error.localizedDescription) }
            }
        case "apply-managed-dsh":
            do {
                try applyManagedDsh(payload)
                replyHandler(["applied": true], nil)
            } catch { replyHandler(nil, error.localizedDescription) }
        case "restart-embedding":
            restartEmbedding(payload, reply: replyHandler)
        case "start-service":
            startService(payload, webView: message.webView, reply: replyHandler)
        case "stop-service":
            stopService(reply: replyHandler)
        case "show-start-log":
            if let log = deployment.latestLog() {
                let opened = NSWorkspace.shared.open(log)
                replyHandler(opened ? [:] : ["message": "无法打开启动日志。"], nil)
            } else {
                replyHandler(["message": "还没有启动日志。"], nil)
            }
        case "copy-model-address":
            guard let address = payload["address"] as? String, let url = URLComponents(string: address),
                  url.scheme == "http", url.host == "127.0.0.1", let port = url.port, (1...65535).contains(port),
                  address == "http://127.0.0.1:\(port)/v1" else {
                replyHandler(nil, "本机服务地址无效。")
                return
            }
            let clipboard = NSPasteboard.general
            clipboard.clearContents()
            if clipboard.setString(address, forType: .string) { replyHandler([:], nil) }
            else { replyHandler(nil, "无法复制服务地址。") }
        case "copy-token":
            guard let token = payload["token"] as? String, (24...256).contains(token.utf8.count),
                  token.utf8.allSatisfy({ (0x21...0x7e).contains($0) }) else {
                replyHandler(nil, "记忆服务令牌无效。")
                return
            }
            let clipboard = NSPasteboard.general
            clipboard.clearContents()
            if clipboard.setString(token, forType: .string) { replyHandler([:], nil) }
            else { replyHandler(nil, "无法复制记忆服务令牌。") }
        case "save":
            chooseSaveLocation(payload, reply: replyHandler)
        case "backup":
            saveBackup(payload, reply: replyHandler)
        case "restore-backup":
            restoreBackup(reply: replyHandler)
        default:
            replyHandler(nil, "未知的配置操作。")
        }
    }

    private func deploymentDirectory(choose: Bool = false) async -> URL? {
        if ServiceDeployment.usesTestLauncher, ServiceDeployment.isProject(consoleDirectory()) { return consoleDirectory() }
        if !choose, let path = UserDefaults.standard.string(forKey: deploymentPathKey) {
            let directory = URL(fileURLWithPath: path, isDirectory: true)
            if ServiceDeployment.isProject(directory) { return directory }
        }
        guard let window, window.attachedSheet == nil else { return nil }
        let panel = NSOpenPanel()
        panel.title = "选择 Plastic memories 项目目录"
        panel.message = "请选择包含 compose.yaml 和 src 的 Plastic memories 项目目录。"
        panel.prompt = "选定目录"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        let candidate = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        if ServiceDeployment.isProject(candidate) { panel.directoryURL = candidate }
        return await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { response in
                continuation.resume(returning: response == .OK ? panel.url : nil)
            }
        }
    }

    private func startService(_ payload: [String: Any], webView: WKWebView?, reply: @escaping (Any?, String?) -> Void) {
        guard !serviceStarting else { reply(nil, "已有服务操作正在执行。"); return }
        guard let mode = payload["mode"] as? String, ["node", "compose"].contains(mode),
              let config = payload["content"] as? String, !config.isEmpty, config.utf8.count <= 65_536,
              let port = payload["port"] as? Int, (1...65535).contains(port) else {
            reply(nil, "启动配置无效。")
            return
        }
        serviceStarting = true
        Task {
            defer { serviceStarting = false }
            let choose = payload["chooseDirectory"] as? Bool == true
            if choose && ServiceDeployment.usesTestLauncher { reply(["error": "专用测试启动器使用固定的服务目录。"], nil); return }
            guard let directory = await deploymentDirectory(choose: choose) else { reply(["cancelled": true], nil); return }
            guard ServiceDeployment.isProject(directory) else {
                reply(["error": "请选择 Plastic memories 项目目录。"], nil)
                return
            }
            @MainActor func progress(_ text: String) {
                guard let data = try? JSONSerialization.data(withJSONObject: text, options: [.fragmentsAllowed]),
                      let argument = String(data: data, encoding: .utf8) else { return }
                webView?.evaluateJavaScript("window.fishServiceProgress?.(\(argument))", completionHandler: nil)
            }
            progress("正在检查部署环境…")
            do {
                var result = try await deployment.start(in: directory, mode: mode, config: config, port: port,
                                                        progress: progress, save: Self.writeConfiguration)
                UserDefaults.standard.set(directory.path, forKey: deploymentPathKey)
                do {
                    let settings = try deployment.savedSettings(in: directory)
                    result["deployment"] = deploymentInfo(directory, settings)
                    if let submitted = payload["preferences"] as? [String: Any] {
                        var state = try PoolSettings.read(in: directory, settings: settings)
                        var groups = state["preferences"] as? [String: [String: Any]] ?? [:]
                        groups["service"] = submitted.filter { ["runtime","port","qdrantUrl","qdrantKey","windowsSystemCa"].contains($0.key) }
                        state["preferences"] = groups
                        result["state"] = try PoolSettings.save(state, in: directory, settings: settings)
                    }
                } catch {
                    result["preferenceError"] = "部署配置已写入，控制台设置未能同步。请重新打开后核对。"
                }
                reply(result, nil)
            } catch {
                let reason = (error as? DeploymentFailure)?.message ?? (error as? SetupFailure)?.message
                    ?? "无法完成启动。请核对部署目录或查看日志。"
                reply(["error": reason], nil)
            }
        }
    }

    private func restartEmbedding(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard !serviceStarting else { reply(nil, "已有服务操作正在执行。"); return }
        guard let embedding = payload["embedding"] as? [String: Any], let mode = payload["mode"] as? String,
              ["node","compose"].contains(mode), let url = payload["serviceUrl"] as? String, let token = payload["token"] as? String else {
            reply(nil, "请先连接当前部署并检测嵌入模型。"); return
        }
        serviceStarting = true
        Task {
            defer { serviceStarting = false }
            var directory = consoleDirectory()
            if !ServiceDeployment.isProject(directory) {
                guard let chosen = await deploymentDirectory(choose: true) else { reply(["cancelled": true], nil); return }
                directory = chosen
            }
            guard ServiceDeployment.isProject(directory) else { reply(nil, "请选择包含 src/server.mjs 的 Plastic memories 服务目录。"); return }
            do {
                let result = try await deployment.restartEmbedding(in: directory, mode: mode, embedding: embedding,
                    serviceUrl: url, token: token, progress: { _ in }, save: Self.writeConfiguration)
                UserDefaults.standard.set(directory.path, forKey: deploymentPathKey)
                reply(result, nil)
            } catch { reply(nil, error.localizedDescription) }
        }
    }

    private func stopService(reply: @escaping (Any?, String?) -> Void) {
        guard !serviceStarting else { reply(nil, "已有服务操作正在执行。"); return }
        let directory = consoleDirectory()
        guard ServiceDeployment.isProject(directory) else {
            reply(nil, "找不到本机记忆服务的部署目录。")
            return
        }
        serviceStarting = true
        Task {
            defer { serviceStarting = false }
            do { reply(try await deployment.stop(in: directory), nil) }
            catch let error as DeploymentFailure { reply(nil, error.message) }
            catch { reply(nil, "无法关闭记忆服务，请查看日志。") }
        }
    }

    private func fetchModelEndpoint(_ payload: [String: Any]) async throws -> [String: Any] {
        guard let base = payload["base"] as? String, base.utf8.count <= 2048,
              var address = URLComponents(string: base),
              let scheme = address.scheme, ["http", "https"].contains(scheme.lowercased()),
              let host = address.host, !host.isEmpty,
              payload["configured"] as? Bool == true || loopback.contains(host.lowercased()),
              address.user == nil, address.password == nil, address.query == nil, address.fragment == nil else {
            throw SetupFailure(message: "请输入有效的模型服务 HTTP(S) 地址。")
        }
        let path = address.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let model = payload["model"] as? String
        if payload["model"] != nil, model?.isEmpty != false || (model?.utf8.count ?? 0) > 2048 {
            throw SetupFailure(message: "模型 ID 无效。")
        }
        let endpoint = model != nil ? "/embeddings" : payload["health"] as? Bool == true ? "/health" : "/models"
        address.path = (path.isEmpty ? "" : "/" + path) + endpoint
        guard let url = address.url else { throw SetupFailure(message: "无法解析模型服务地址。") }
        let key = payload["key"] as? String ?? ""
        guard key.utf8.count <= 4096, !key.contains("\n"), !key.contains("\r") else {
            throw SetupFailure(message: "请输入有效的 API Key。")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        if !key.isEmpty { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        if let model {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: ["model": model, "input": "Plastic memories 维度检测"])
        }
        let (data, response) = try await querySession.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw SetupFailure(message: "模型服务没有返回 HTTP 响应。")
        }
        let limit = model == nil ? 1_048_576 : 4_194_304
        let body = data.count < limit ? (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] : nil
        return ["code": http.statusCode, "body": body ?? [:]]
    }

    private func readInstalledDsh() throws -> [String: Any]? {
        let env = ProcessInfo.processInfo.environment
        let defaultHome = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".dsh")
        let dshHome = env["DSH_HOME"].map { URL(fileURLWithPath: $0) } ?? defaultHome
        let settings = env["FISH_MEMORY_DSH_CONFIG"].map { URL(fileURLWithPath: $0) }
            ?? dshHome.appendingPathComponent("fish-buddy-memory.json")
        do {
            let data = try Data(contentsOf: settings)
            if let config = try JSONSerialization.jsonObject(with: data) as? [String: Any] { return config }
            throw SetupFailure(message: "配置格式无效。")
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            return nil
        } catch {
            throw SetupFailure(message: "已保存的 DSH 配置无法读取。")
        }
    }

    private func consoleDirectory() -> URL {
        if let path = UserDefaults.standard.string(forKey: deploymentPathKey) {
            let directory = URL(fileURLWithPath: path, isDirectory: true)
            if ServiceDeployment.isProject(directory) { return directory }
        }
        let candidate = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        if ServiceDeployment.isProject(candidate) { return candidate }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/FishBuddyMemory", isDirectory: true)
    }

    private func deploymentInfo(_ directory: URL, _ settings: [String: String]) -> [String: Any] {
        let port = settings["FISH_MEMORY_PORT"] ?? "8787"
        var info: [String: Any] = ["port": port, "managed": ServiceDeployment.usesTestLauncher,
            "qdrantUrl": settings["FISH_MEMORY_QDRANT_URL"] ?? "", "qdrantKey": settings["FISH_MEMORY_QDRANT_KEY"] ?? ""]
        if let number = Int(port), (1...65535).contains(number), let token = settings["FISH_MEMORY_TOKEN"], !token.isEmpty {
            info["connection"] = ["serviceUrl": "http://127.0.0.1:\(number)", "token": token]
            info["stopped"] = deployment.stoppedPort(in: directory) == number
        }
        for name in ["fish-memory.env", ".env"] {
            let file = directory.appendingPathComponent(name)
            if let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate {
                info["modifiedAt"] = modified.timeIntervalSince1970 * 1000
                break
            }
        }
        return info
    }

    private func consoleConnection(payload: [String: Any]) throws -> [String: Any]? {
        if payload["useInstalled"] as? Bool == true {
            if let installed = try readInstalledDsh() { return installed }
            let settings = try deployment.savedSettings(in: consoleDirectory())
            if let token = settings["FISH_MEMORY_TOKEN"] {
                return ["serviceUrl": "http://127.0.0.1:\(settings["FISH_MEMORY_PORT"] ?? "8787")", "token": token]
            }
        }
        return payload["dshConfig"] as? [String: Any]
    }

    private func managedDshInfo() throws -> [String: Any]? {
        guard ProcessInfo.processInfo.environment["FISH_MEMORY_MANAGED_DSH"] == "1" else { return nil }
        let directory = consoleDirectory()
        let settings = try deployment.savedSettings(in: directory)
        guard let pool = settings["FISH_MEMORY_COMPANION"], PoolSettings.validName(pool) else {
            throw SetupFailure(message: "找不到测试聊天的记忆池。")
        }
        let records = try StageConversation.read(in: directory.appendingPathComponent("stage-sessions"))
        return ["pool": pool, "sessionIds": Array(Set(records.compactMap(\.sessionId))).sorted()]
    }

    private func applyManagedDsh(_ payload: [String: Any]) throws {
        let directory = consoleDirectory()
        let settings = try deployment.savedSettings(in: directory)
        let state = try PoolSettings.read(in: directory, settings: settings)
        guard let revision = payload["revision"] as? Int, state["revision"] as? Int == revision else {
            throw SetupFailure(message: "设置已在另一个窗口更新，请重新打开控制台后保存。")
        }
        guard let managed = try managedDshInfo(), let pool = managed["pool"] as? String,
              let available = managed["sessionIds"] as? [String], let config = payload["config"] as? [String: Any],
              var current = try readInstalledDsh(), let ids = config["sessionIds"] as? [String],
              ids.count == Set(ids).count, Set(ids).isSubset(of: Set(available)),
              let groups = config["pools"] as? [[String: Any]],
              groups.allSatisfy({ group in
                  guard let members = group["sessionIds"] as? [String] else { return false }
                  return members.isEmpty || group["name"] as? String == pool
              }),
              groups.flatMap({ $0["sessionIds"] as? [String] ?? [] }).sorted() == ids.sorted(),
              let captureTurns = config["captureTurns"] as? Bool,
              let extraction = config["extraction"] as? [String: Any], extraction["enabled"] is Bool else {
            throw SetupFailure(message: "会话和记忆池必须属于本机测试聊天，请重新读取会话后保存。")
        }
        let installedRequest = try memoryRequest(current, path: "/v1/overview-status", body: [:])
        let requested = try memoryRequest(config, path: "/v1/overview-status", body: [:])
        guard installedRequest.url == requested.url,
              installedRequest.value(forHTTPHeaderField: "Authorization") == requested.value(forHTTPHeaderField: "Authorization") else {
            throw SetupFailure(message: "测试聊天使用当前已配对的服务地址和令牌，请核对连接设置。")
        }
        let providers = ["deepseek-account", "deepseek-official"]
        var route: [String: Any] = ["enabled": extraction["enabled"] as? Bool == true]
        if route["enabled"] as? Bool == true, let provider = extraction["provider"] as? String {
            guard providers.contains(provider), let model = extraction["model"] as? String,
                  !model.isEmpty, model.utf8.count <= 256 else { throw SetupFailure(message: "提取模型配置无效。") }
            route["provider"] = provider
            route["model"] = model
        }
        current["sessionIds"] = ids
        current["pools"] = [["name": pool, "sessionIds": ids]]
        current["captureTurns"] = captureTurns
        current["allowHistoryRead"] = config["allowHistoryRead"] as? Bool == true
        current["extraction"] = route
        if let contexts = current["sessionContexts"] as? [String: Any] {
            let selected = Set(ids)
            current["sessionContexts"] = contexts.filter { selected.contains($0.key) }
        }
        let file = directory.appendingPathComponent("dsh/fish-buddy-memory.json").standardizedFileURL
        guard ProcessInfo.processInfo.environment["FISH_MEMORY_DSH_CONFIG"] == file.path,
              file.resolvingSymlinksInPath().path == file.path else {
            throw SetupFailure(message: "无法确认测试聊天的本地配置文件。")
        }
        try PoolSettings.writePrivateJSON(current, to: file)
    }

    private func readAgentCatalog(_ config: [String: Any]?) async throws -> (sessions: [[String: Any]], dshConnected: Bool) {
        guard let config else { throw SetupFailure(message: "请先保存并启动记忆服务。") }
        var request = try memoryRequest(config, path: "/v1/agent-sessions", body: [:])
        request.httpMethod = "GET"
        request.httpBody = nil
        let (data, response) = try await querySession.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode
        if status == 404 { return ([], false) }
        if status == 401 { throw SetupFailure(message: "记忆服务令牌无效。") }
        guard status == 200, let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sessions = result["sessions"] as? [[String: Any]] else {
            throw SetupFailure(message: "无法读取 Agent 会话目录。请检查记忆服务。")
        }
        return (sessions, result["dshConnected"] as? Bool == true)
    }

    private func localSessions(_ payload: [String: Any]) async throws -> [[String: Any]] {
        let config = try consoleConnection(payload: payload)
        let catalog = try await readAgentCatalog(config)
        let pairedDsh: Bool
        if let config, let installed = try readInstalledDsh(), let token = config["token"] as? String,
           token == installed["token"] as? String {
            pairedDsh = try memoryRequest(installed, path: "/v1/agent-sessions", body: [:]).url
                == memoryRequest(config, path: "/v1/agent-sessions", body: [:]).url
        } else {
            pairedDsh = false
        }
        guard pairedDsh || catalog.dshConnected else { return catalog.sessions }
        let local = try await Task.detached(priority: .userInitiated) { try StageConversation.readLocal() }.value
        return local.map(\.webValues) + catalog.sessions
    }

    private func fetchMemoryPools(_ payload: [String: Any]) async throws -> [String: Any] {
        guard let config = try consoleConnection(payload: payload) else {
            throw SetupFailure(message: "请先保存并启动记忆服务。")
        }
        let name = payload["name"] as? String
        if let name, !PoolSettings.validName(name) { throw SetupFailure(message: "请输入有效的记忆池名称。") }
        let operation = payload["operation"] as? String
        if let operation, !["removal-preview", "remove", "purpose"].contains(operation) { throw SetupFailure(message: "无效的记忆池操作。") }
        var body: [String: Any] = [:]
        body["name"] = name
        body["ticket"] = payload["ticket"] as? String
        body["purpose"] = payload["purpose"] as? String
        body["expectedPurpose"] = payload["expectedPurpose"] as? String
        body["storeId"] = payload["storeId"] as? String
        body["allowPending"] = payload["allowPending"] as? Bool
        body["recreate"] = payload["recreate"] as? Bool
        let path = "/v1/pools" + (operation.map { "/" + $0 } ?? "")
        var request = try memoryRequest(config, path: path, body: body)
        if name == nil && operation == nil { request.httpMethod = "GET"; request.httpBody = nil }
        request.timeoutInterval = operation == nil ? 8 : 120
        let (data, response) = try await querySession.data(for: request)
        guard let http = response as? HTTPURLResponse,
              let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw SetupFailure(message: "记忆服务返回了无效的记忆池信息。")
        }
        guard http.statusCode == 200 else {
            throw SetupFailure(message: result["error"] as? String ?? "请更新并重新启动记忆服务后读取记忆池。")
        }
        return result
    }

    private func memoryRequest(_ config: [String: Any], path: String, body: [String: Any]) throws -> URLRequest {
        guard let base = config["serviceUrl"] as? String,
              var components = URLComponents(string: base),
              let scheme = components.scheme, ["http", "https"].contains(scheme.lowercased()),
              let host = components.host, !host.isEmpty, components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              let token = config["token"] as? String, (24...256).contains(token.utf8.count),
              token.utf8.allSatisfy({ (0x21...0x7e).contains($0) }) else {
            throw SetupFailure(message: "请填写正在运行的 Plastic memories 服务地址和令牌。")
        }
        while components.path.hasSuffix("/") { components.path.removeLast() }
        components.path += path
        guard let endpoint = components.url else { throw SetupFailure(message: "记忆服务地址无效。") }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let pool = config["pool"] as? String {
            guard PoolSettings.validName(pool) else { throw SetupFailure(message: "记忆池名称无效。") }
            request.setValue(pool, forHTTPHeaderField: "X-Fish-Memory-Pool")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return request
    }

    private func fetchOverviewStatus(_ payload: [String: Any]) async -> [String: Any] {
        async let memory = fetchMemoryHealth(payload["memoryPort"] as? Int)
        var result = await fetchSessionOverviewStatus(payload)
        result["memory"] = await memory
        return result
    }

    private func fetchMemory(_ payload: [String: Any]) async throws -> [String: Any] {
        let operations: [String: (String, String, [String])] = [
            "status": ("GET", "/v1/status", []),
            "layers": ("GET", "/v1/layers", ["view"]),
            "project": ("POST", "/v1/project-page", ["action","title","epoch","revision","policy","route","sections","draftId","sectionId","restoreRevision"]),
            "objectReview": ("POST", "/v1/object-review", ["id","text","discard"]),
            "checkEmbedding": ("POST", "/v1/embedding-check", []),
            "contexts": ("GET", "/v1/contexts", []),
            "stats": ("GET", "/v1/stats", []),
            "list": ("GET", "/v1/memories", ["query", "kind", "status", "offset", "limit"]),
            "detail": ("GET", "/v1/memory", ["key", "offset", "limit"]),
            "recalls": ("GET", "/v1/recalls", []),
            "recall": ("POST", "/v1/context", ["query"]),
            "history": ("POST", "/v1/history/search", ["query", "date", "kind", "limit", "cursor"]),
            "expand": ("POST", "/v1/history/expand", ["documentId", "offset", "maxChars"]),
            "manual": ("POST", "/v1/manual-memory", ["action", "requestId", "key", "text", "kind", "expectedRevision"]),
            "remember": ("POST", "/v1/remember", ["requestId", "key", "text", "kind", "importance", "expectedRevision", "metadata"]),
            "classify": ("POST", "/v1/classify", ["requestId", "key", "expectedRevision", "targetScope"]),
            "restore": ("POST", "/v1/restore", ["requestId", "key", "revision", "expectedRevision"]),
            "resolve": ("POST", "/v1/conflicts/resolve", ["requestId", "conflictId", "resolution", "expectedRevision"])
        ]
        guard let operation = payload["operation"] as? String, let route = operations[operation],
              let args = payload["args"] as? [String: Any] else {
            throw SetupFailure(message: "记忆操作无效。")
        }
        let installed = payload["useInstalled"] as? Bool == true ? try readInstalledDsh() : nil
        guard var config = installed ?? payload["dshConfig"] as? [String: Any] else {
            throw SetupFailure(message: "请在 DSH 会话中填写记忆服务地址和令牌。")
        }
        if let pool = payload["pool"] as? String { config["pool"] = pool }
        let body = args.filter { route.2.contains($0.key) && !($0.value is NSNull) }
        var request = try memoryRequest(config, path: route.1, body: body)
        if let context = args["context"] as? [String: Any] {
            let mode = context["mode"] as? String ?? ""
            guard Set(context.keys).isSubset(of: Set(["mode", "worldId", "timelineId", "characterId"])),
                  ["real", "roleplay", "legacy"].contains(mode) else {
                throw SetupFailure(message: "记忆范围无效。")
            }
            if mode == "roleplay" {
                for key in ["worldId", "timelineId"] + (context["characterId"] == nil ? [] : ["characterId"]) {
                    guard let value = context[key] as? String,
                          value.range(of: #"^[a-zA-Z0-9_-]{1,48}$"#, options: .regularExpression) != nil else {
                        throw SetupFailure(message: "世界、剧情线或角色 ID 无效。")
                    }
                }
            } else if context["worldId"] != nil || context["timelineId"] != nil || context["characterId"] != nil {
                throw SetupFailure(message: "现实或待归类模式不能指定剧情角色。")
            }
            let bytes = try JSONSerialization.data(withJSONObject: context, options: [.sortedKeys])
            request.setValue(String(decoding: bytes, as: UTF8.self), forHTTPHeaderField: "X-Fish-Memory-Context")
        }
        if route.0 == "GET" {
            guard var components = request.url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }),
                  body.values.allSatisfy({ $0 is String || $0 is NSNumber }) else {
                throw SetupFailure(message: "记忆查询参数无效。")
            }
            if !body.isEmpty { components.queryItems = body.map { URLQueryItem(name: $0.key, value: String(describing: $0.value)) } }
            request.url = components.url
            request.httpMethod = "GET"
            request.httpBody = nil
        }
        let (data, response) = try await memorySession.data(for: request)
        guard data.count <= 2 * 1024 * 1024, let http = response as? HTTPURLResponse,
              let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw SetupFailure(message: "记忆响应无效或过大，请缩小查询范围。")
        }
        guard (200...299).contains(http.statusCode) else {
            throw SetupFailure(message: result["error"] as? String ?? "无法读取记忆服务，请核对服务版本和查询。")
        }
        return result
    }

    private func retryableConnection(_ error: Error) -> Bool {
        guard let error = error as? URLError else { return false }
        return [.timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet].contains(error.code)
    }

    private func fetchMemoryHealth(_ port: Int?) async -> [String: Any] {
        guard let port, (1...65535).contains(port),
              let url = URL(string: "http://127.0.0.1:\(port)/healthz?storage=1") else {
            return ["state": "off", "detail": "请设置有效的服务端口。"]
        }
        do {
            let (data, response) = try await querySession.data(for: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
            if (response as? HTTPURLResponse)?.statusCode == 200,
               let body = try JSONSerialization.jsonObject(with: data) as? [String: Any], body["ok"] as? Bool == true {
                if let health = body["storage"] as? [String: String], let state = health["state"],
                   ["ready", "starting", "fault"].contains(state) { return health }
                return ["state": "off", "detail": "记忆服务已响应，更新服务后可检查 Qdrant 状态。"]
            }
        } catch {
            if retryableConnection(error), deployment.stoppedPort(in: consoleDirectory()) == port {
                return ["state": "off", "detail": "记忆服务已手动关闭。"]
            }
            return ["state": "fault", "retryable": retryableConnection(error),
                    "detail": "无法连接本机记忆服务，请检查服务端口和运行状态。"]
        }
        return ["state": "fault", "detail": "无法连接本机记忆服务，请检查服务端口和运行状态。"]
    }

    private func fetchSessionOverviewStatus(_ payload: [String: Any]) async -> [String: Any] {
        let config: [String: Any]
        let usingInstalled: Bool
        do {
            let installed = payload["useInstalled"] as? Bool == true ? try readInstalledDsh() : nil
            guard let chosen = installed ?? (payload["useDraft"] as? Bool == true ? payload["dshConfig"] as? [String: Any] : nil) else {
                return ["configured": false]
            }
            config = chosen
            usingInstalled = installed != nil
        } catch {
            return ["configured": true, "state": "fault", "detail": "已保存的 DSH 配置无法读取。"]
        }
        let sessionIds = config["sessionIds"] as? [Any] ?? []
        let extraction = config["extraction"] as? [String: Any]
        let extractionEnabled = extraction?["enabled"] as? Bool != false
        var info: [String: Any] = [
            "configured": true, "usingInstalled": usingInstalled, "sessionsConfigured": !sessionIds.isEmpty,
            "extractionEnabled": extractionEnabled, "extractionConfigured": !sessionIds.isEmpty && extractionEnabled,
        ]
        do {
            var query: [String: Any] = ["sessionIds": sessionIds, "extractionEnabled": extractionEnabled, "sessionOnly": true]
            if let pools = config["pools"] { query["pools"] = pools }
            let request = try memoryRequest(config, path: "/v1/overview-status", body: query)
            let (data, response) = try await querySession.data(for: request)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            if (200..<300).contains(code), let lights = body?["lights"] as? [String: Any] {
                info["lights"] = lights
                info["program"] = body?["program"]
                info["indexes"] = body?["indexes"]
            } else if code == 503, body?["state"] as? String == "starting" {
                info["state"] = "starting"
                info["detail"] = "记忆服务正在启动。"
            } else {
                let messages = [
                    400: "记忆服务或 DSH 会话配置无效。", 401: "记忆服务令牌无效。",
                    403: "记忆服务拒绝访问。", 404: "记忆服务需要更新以提供运行状态。",
                ]
                info["state"] = "fault"
                info["retryable"] = [502, 503, 504].contains(code)
                info["detail"] = messages[code] ?? "记忆服务返回异常响应。"
            }
        } catch {
            if retryableConnection(error), let base = config["serviceUrl"] as? String,
               let url = URL(string: base), let host = url.host, loopback.contains(host.lowercased()),
               let stopped = deployment.stoppedPort(in: consoleDirectory()),
               stopped == (url.port ?? (url.scheme == "https" ? 443 : 80)) {
                info["state"] = "off"
                info["detail"] = "记忆服务已手动关闭。"
                return info
            }
            info["state"] = "fault"
            info["retryable"] = retryableConnection(error)
            info["detail"] = (error as? SetupFailure)?.message ?? "无法连接记忆服务或请求超时。"
        }
        return info
    }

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

    private func saveBackup(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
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

    private func chooseSaveLocation(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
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

    private func restoreBackup(reply: @escaping (Any?, String?) -> Void) {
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

    private func save(defaultName: String, zip: Bool = false, title: String? = nil, write: @escaping @Sendable (URL) throws -> Void,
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

    nonisolated private static func writeConfiguration(_ data: Data, to destination: URL) throws {
        let temporary = destination.deletingLastPathComponent().appendingPathComponent(".fish-memory-\(UUID().uuidString)")
        let fileManager = FileManager.default
        defer { try? fileManager.removeItem(at: temporary) }
        guard fileManager.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]),
              rename(temporary.path, destination.path) == 0 else {
            throw SetupFailure(message: "配置写入失败。")
        }
    }

    private func installMenus() {
        let menu = NSMenu()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于\(name)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏\(name)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出\(name)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let appItem = NSMenuItem()
        appItem.submenu = appMenu
        menu.addItem(appItem)

        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        for (title, action, key) in [("剪切", "cut:", "x"), ("复制", "copy:", "c"), ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            editMenu.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }
        let editItem = NSMenuItem()
        editItem.submenu = editMenu
        menu.addItem(editItem)

        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        let windowItem = NSMenuItem()
        windowItem.submenu = windowMenu
        menu.addItem(windowItem)
        NSApp.mainMenu = menu
        NSApp.windowsMenu = windowMenu
    }
}

@main
private struct Launcher {
    @MainActor static func main() {
        let application = NSApplication.shared
        let delegate = SetupApp()
        application.setActivationPolicy(.regular)
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }
}
