import AppKit
import WebKit

@MainActor
final class SetupApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private let name = "Plastic memories"
    private(set) var window: NSWindow?
    private var entry: URL?
    let loopback = Set(["127.0.0.1", "::1", "[::1]", "localhost"])
    let configurationFiles = Set(["fish-memory.env", "fish-buddy-memory.json", "query-lexicon.json"])
    private let resources = SystemResources()
    private let localLlama = LocalLlamaBridge()
    private var installingDSHPlugin = false
    var backupActive = false
    private var serviceStarting = false
    let deploymentPathKey = "FishMemoryDeploymentPath"
    private var draftCredentials: (directory: URL, fields: [String: String])?
    private(set) lazy var deployment = ServiceDeployment(session: querySession)
    private(set) lazy var querySession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 3
        config.timeoutIntervalForResource = 4
        return URLSession(configuration: config, delegate: StopRedirects(), delegateQueue: nil)
    }()
    private(set) lazy var memorySession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config, delegate: StopRedirects(), delegateQueue: nil)
    }()
    private(set) lazy var lexiconPreviewSession: URLSession = {
        let config = memorySession.configuration
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 30
        return URLSession(configuration: config, delegate: StopRedirects(), delegateQueue: nil)
    }()
    private(set) lazy var backupSession: URLSession = {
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
                    if !id.hasPrefix("agent:"), try readInstalledDsh() == nil {
                        let record = try await Task.detached(priority: .userInitiated) { try StageConversation.find(id) }.value
                        if let record {
                            replyHandler(["session": record.webValues], nil)
                            return
                        }
                    }
                    let rows = try await localSessions(payload)
                    guard let record = rows.filter({ $0["sessionId"] as? String == id })
                        .max(by: { ($0["updatedAt"] as? Double ?? -1) < ($1["updatedAt"] as? Double ?? -1) }) else {
                        throw SetupFailure(message: "当前连接的 Agent 目录中没有这个会话，请核对完整 ID。")
                    }
                    replyHandler(["session": record], nil)
                } catch { replyHandler(nil, error.localizedDescription) }
            }
        case "console-state":
            do {
                let directory = consoleDirectory()
                let settings = try deployment.savedSettings(in: directory)
                if let state = payload["state"] as? [String: Any] {
                    let saved = try PoolSettings.save(state, in: directory, settings: settings)
                    let drafts = payload["draftCredentials"] as? [String: String] ?? [:]
                    draftCredentials = (directory, drafts)
                    replyHandler(["state": saved, "draftCredentials": drafts], nil)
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
                    if let draftCredentials, draftCredentials.directory == directory {
                        result["draftCredentials"] = draftCredentials.fields
                    }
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
        case "copy-text":
            copyConfigurationText(payload, reply: replyHandler)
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
        case "pick-query-lexicon":
            chooseQueryLexicon(reply: replyHandler)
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
                let expectedToken = choose ? nil : payload["expectedLocalToken"] as? String
                var result = try await deployment.start(in: directory, mode: mode, config: config, port: port, expectedToken: expectedToken,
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
