import AppKit

extension SetupApp {
    func fetchModelEndpoint(_ payload: [String: Any]) async throws -> [String: Any] {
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

    func readInstalledDsh() throws -> [String: Any]? {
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

    func consoleDirectory() -> URL {
        if let path = UserDefaults.standard.string(forKey: deploymentPathKey) {
            let directory = URL(fileURLWithPath: path, isDirectory: true)
            if ServiceDeployment.isProject(directory) { return directory }
        }
        let candidate = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        if ServiceDeployment.isProject(candidate) { return candidate }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/FishBuddyMemory", isDirectory: true)
    }

    private func mcpPaths(in directory: URL) -> [String: String] {
        let files = FileManager.default
        let node = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("node")
        let command = node.flatMap { files.isExecutableFile(atPath: $0.path) ? $0.path : nil }
        let selected = UserDefaults.standard.string(forKey: deploymentPathKey) == directory.path || ServiceDeployment.usesTestLauncher
        let script = directory.appendingPathComponent("src/mcp-server.mjs")
        let available = selected && ServiceDeployment.isProject(directory) && files.isReadableFile(atPath: script.path)
            && (try? script.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        return ["command": command ?? "", "script": available ? script.path : ""]
    }

    func copyConfigurationText(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let text = payload["text"] as? String, !text.isEmpty, text.utf8.count <= 16_384,
              text.unicodeScalars.allSatisfy({ scalar in
                  [9, 10, 13].contains(scalar.value) || (scalar.value >= 32 && !(127...159).contains(scalar.value))
              }) else { reply(nil, "配置文本无效或超过 16 KiB。"); return }
        let clipboard = NSPasteboard.general
        clipboard.clearContents()
        if clipboard.setString(text, forType: .string) { reply([:], nil) }
        else { reply(nil, "未能复制配置。") }
    }

    func deploymentInfo(_ directory: URL, _ settings: [String: String]) -> [String: Any] {
        let port = settings["FISH_MEMORY_PORT"] ?? "8787"
        var info: [String: Any] = ["port": port, "managed": ServiceDeployment.usesTestLauncher, "mcp": mcpPaths(in: directory),
            "qdrantUrl": settings["FISH_MEMORY_QDRANT_URL"] ?? "", "qdrantKey": settings["FISH_MEMORY_QDRANT_KEY"] ?? ""]
        info["modelConnections"] = [
            "embed": ["url": settings["FISH_MEMORY_EMBED_URL"] ?? "", "key": settings["FISH_MEMORY_EMBED_KEY"] ?? ""],
            "rerank": ["url": settings["FISH_MEMORY_RERANK_URL"] ?? "", "key": settings["FISH_MEMORY_RERANK_KEY"] ?? ""]
        ]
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

    func consoleConnection(payload: [String: Any]) throws -> [String: Any]? {
        if payload["useInstalled"] as? Bool == true {
            if let installed = try readInstalledDsh() { return installed }
            let settings = try deployment.savedSettings(in: consoleDirectory())
            if let token = settings["FISH_MEMORY_TOKEN"] {
                return ["serviceUrl": "http://127.0.0.1:\(settings["FISH_MEMORY_PORT"] ?? "8787")", "token": token]
            }
        }
        return payload["dshConfig"] as? [String: Any]
    }

    func managedDshInfo() throws -> [String: Any]? {
        guard ProcessInfo.processInfo.environment["FISH_MEMORY_MANAGED_DSH"] == "1" else { return nil }
        let directory = consoleDirectory()
        let settings = try deployment.savedSettings(in: directory)
        guard let pool = settings["FISH_MEMORY_COMPANION"], PoolSettings.validName(pool) else {
            throw SetupFailure(message: "找不到测试聊天的记忆池。")
        }
        let records = try StageConversation.read(in: directory.appendingPathComponent("stage-sessions"))
        return ["pool": pool, "sessionIds": Array(Set(records.compactMap(\.sessionId))).sorted()]
    }

    func applyManagedDsh(_ payload: [String: Any]) throws {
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
        if let provider = extraction["provider"] as? String {
            let previous = current["extraction"] as? [String: Any]
            guard let model = extraction["model"] as? String,
                  providers.contains(provider) || (provider == previous?["provider"] as? String && model == previous?["model"] as? String),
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

    private func readAgentCatalog(_ config: [String: Any]?) async throws -> [[String: Any]] {
        guard let config else { throw SetupFailure(message: "请先保存并启动记忆服务。") }
        var request = try memoryRequest(config, path: "/v1/agent-sessions", body: [:])
        request.httpMethod = "GET"
        request.httpBody = nil
        let (data, response) = try await querySession.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode
        if status == 404 { return [] }
        if status == 401 { throw SetupFailure(message: "记忆服务令牌无效。") }
        guard status == 200, let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sessions = result["sessions"] as? [[String: Any]] else {
            throw SetupFailure(message: "无法读取 Agent 会话目录。请检查记忆服务。")
        }
        return sessions
    }

    func localSessions(_ payload: [String: Any]) async throws -> [[String: Any]] {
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
        guard pairedDsh else { return catalog }
        let local = try await Task.detached(priority: .userInitiated) { try StageConversation.readLocal() }.value
        return local.map(\.webValues) + catalog
    }

    func fetchMemoryPools(_ payload: [String: Any]) async throws -> [String: Any] {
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

    func memoryRequest(_ config: [String: Any], path: String, body: [String: Any]) throws -> URLRequest {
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

    func fetchOverviewStatus(_ payload: [String: Any]) async -> [String: Any] {
        async let memory = fetchMemoryHealth(payload["memoryPort"] as? Int)
        var result = await fetchSessionOverviewStatus(payload)
        result["memory"] = await memory
        return result
    }

    func fetchMemory(_ payload: [String: Any]) async throws -> [String: Any] {
        let operations: [String: (String, String, [String])] = [
            "recallBudget": ("POST", "/v1/recall-budget", ["action", "real", "roleplay"]),
            "queryLexicon": ("POST", "/v1/query-lexicon", ["action", "text", "query", "expectedConfigRev", "id", "version", "entryId", "enabled", "target"]),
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
            "recallBasis": ("GET", "/v1/recalls/basis", ["traceId", "key"]),
            "recall": ("POST", "/v1/context", ["query"]),
            "history": ("POST", "/v1/history/search", ["query", "date", "kind", "limit", "cursor"]),
            "expand": ("POST", "/v1/history/expand", ["documentId", "contentHash", "offset", "maxChars"]),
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
        let session = operation == "queryLexicon" && body["action"] as? String == "preview" ? lexiconPreviewSession : memorySession
        let (data, response) = try await session.data(for: request)
        guard data.count <= 2 * 1024 * 1024, let http = response as? HTTPURLResponse,
              let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw SetupFailure(message: "记忆响应无效或过大，请缩小查询范围。")
        }
        guard (200...299).contains(http.statusCode) else {
            if operation == "queryLexicon", http.statusCode == 409 {
                return ["conflict": true, "error": result["error"] as? String ?? "词表配置已变化。"]
            }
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
}
