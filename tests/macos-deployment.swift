import Foundation

@main struct DeploymentRegression {
    @MainActor static func main() async throws {
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let port = Int(CommandLine.arguments[2])!
        let session = URLSession(configuration: .ephemeral)
        let deployment = ServiceDeployment(session: session, logDirectory: directory.appendingPathComponent("logs"))
        let token = "isolated-macos-deployment-regression"
        let live = CommandLine.arguments.count == 5
        let qdrant = live ? CommandLine.arguments[3] : "http://127.0.0.1:1"
        let url = live ? CommandLine.arguments[4] : "http://127.0.0.1:1/v1"
        let originalEmbedding = live ? "FISH_MEMORY_EMBED_URL=\(url)\nFISH_MEMORY_EMBED_MODEL=test/first\nFISH_MEMORY_EMBED_DIM=3\n" : ""
        let config = "FISH_MEMORY_PORT=\(port)\nFISH_MEMORY_TOKEN=\(token)\nFISH_MEMORY_DATA_DIR=./data\nFISH_MEMORY_QDRANT_URL=\(qdrant)\n" + originalEmbedding
        let model = "fixture-reranker"
        let updated = config + "FISH_MEMORY_RERANK_URL=http://127.0.0.1:1\nFISH_MEMORY_RERANK_MODEL=\(model)\nFISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES=1\n"
        let environment = directory.appendingPathComponent("fish-memory.env")
        let previous = directory.appendingPathComponent("fish-memory.env.previous")
        let manual = "# 手动维护的配置\nFISH_MEMORY_HOST=127.0.0.1\n"
        let legacyBlock = "\n# 鱼搭子控制台保存的设置\nFISH_MEMORY_TOKEN=\(token)\n# 鱼搭子控制台设置结束\n"
        try (manual + legacyBlock).write(to: directory.appendingPathComponent(".env"), atomically: true, encoding: .utf8)

        let registryRoot = directory.appendingPathComponent("registry-fixture", isDirectory: true)
        let registryData = registryRoot.appendingPathComponent("data")
        try FileManager.default.createDirectory(at: registryData, withIntermediateDirectories: true)
        let registry = registryData.appendingPathComponent("memory-pools.json")
        let invalidRegistries: [[String: Any]] = [["version": 2, "pools": ["fish", "sakana"]], ["version": 1, "pools": ["fish", "fish"]]]
        for value in invalidRegistries {
            try JSONSerialization.data(withJSONObject: value).write(to: registry)
            do {
                _ = try PoolSettings.read(in: registryRoot, settings: [:])
                throw DeploymentFailure(message: "不能使用未知或重复的池目录。")
            } catch let error as DeploymentFailure {
                try require(error.message == "记忆池目录格式无效。", "应明确报告池目录格式错误")
            }
        }
        try JSONSerialization.data(withJSONObject: ["version": 1, "pools": ["sakana", "fish"]]).write(to: registry)
        let state = try PoolSettings.read(in: registryRoot, settings: [:])
        try require(state["activePool"] as? String == "sakana", "应保留已登记的主池")

        var writes: [String] = []
        func start(_ content: String) async throws -> [String: Any] {
            try await deployment.start(in: directory, mode: "node", config: content, port: port, progress: { _ in },
                save: { data, url in
                    writes.append(url.lastPathComponent)
                    try data.write(to: url, options: .atomic)
                })
        }
        func runningReranker() async throws -> String? {
            var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/status")!)
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (data, response) = try await session.data(for: request)
            try require((response as? HTTPURLResponse)?.statusCode == 200, "状态请求必须通过认证")
            let status = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            return status?["reranker"] as? String
        }

        func call(_ path: String, _ body: [String: Any]? = nil) async throws -> [String: Any] {
            var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/" + path)!)
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let body {
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            let (data, response) = try await session.data(for: request)
            try require((response as? HTTPURLResponse)?.statusCode == 200 || (response as? HTTPURLResponse)?.statusCode == 201, "测试服务请求失败")
            return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        }
        func waitForIndex(_ model: String) async throws {
            for _ in 0..<100 {
                let vector = try await call("status")["vector"] as? [String: Any]
                let embedding = vector?["embedding"] as? [String: Any]
                let indexed = embedding?["indexed"] as? [String: Any]
                if indexed?["model"] as? String == model && vector?["pending"] as? Int == 0 { return }
                try await Task.sleep(for: .milliseconds(150))
            }
            throw DeploymentFailure(message: "等待重建完成超时")
        }

        do {
            _ = try await start(config)
            let initial = try String(contentsOf: environment, encoding: .utf8)
            try require(initial.hasPrefix(manual), "首次保存应保留手动配置")
            try require(!initial.contains("鱼搭子控制台") && initial.components(separatedBy: "FISH_MEMORY_TOKEN=").count == 2,
                        "升级时应原位替换旧版控制台配置块")
            let priorPreview = initial.replacingOccurrences(of: "# Plastic memories 控制台", with: "# Agent -buddy 控制台")
            try priorPreview.write(to: environment, atomically: true, encoding: .utf8)
            writes.removeAll()

            let result = try await start(updated)
            try require(result["alreadyRunning"] as? Bool == true, "重复启动应识别正在运行的服务")
            try require(result["configurationSaved"] as? Bool == true, "更改应报告已写入配置")
            try require(writes == ["fish-memory.env.previous", "fish-memory.env"], "应备份旧配置并保存新配置")
            let saved = try String(contentsOf: environment, encoding: .utf8)
            let reloaded = try deployment.savedSettings(in: directory)
            try require(reloaded["FISH_MEMORY_EXPERIMENTAL_SHORT_QUERIES"] == "1", "本机控制台应能回读部署中的短查询开关")
            let backup = try String(contentsOf: previous, encoding: .utf8)
            try require(saved.contains(model) && !saved.contains("Agent -buddy 控制台") && backup == priorPreview, "磁盘配置和备份内容应正确")
            try require(try await runningReranker() == nil, "原服务应继续使用启动时的配置")

            writes.removeAll()
            let repeated = try await start(updated)
            try require(repeated["configurationSaved"] as? Bool == false && writes.isEmpty, "重复保存同样的配置应幂等")
            _ = try await deployment.stop(in: directory)
            _ = try await start(updated)
            try require(writes.isEmpty, "启动时应复用已经保存的配置")
            try require(try await runningReranker() == model, "服务重启后应读到新设置")
            if live {
                _ = try await call("remember", ["key":"mac-fixture", "requestId":"mac-seed", "text":"青玉书签藏在第三只木盒里。"])
                try await waitForIndex("test/first")
            }
            let embedding: [String: Any] = ["model":"test/new", "url":url, "key":"", "dimensions":4, "sha256":""]
            for (address, credential, diagnostic) in [
                ("http://127.0.0.1:\(port == 65535 ? 65534 : port + 1)", token, "本机端口"),
                ("http://127.0.0.1:\(port)", "stale-console-only-test-token", "服务令牌已变化")
            ] {
                do {
                    _ = try await deployment.restartEmbedding(in: directory, mode: "node", embedding: embedding,
                        serviceUrl: address, token: credential, progress: { _ in },
                        save: { _, _ in throw DeploymentFailure(message: "拒绝过期连接前不应写文件") })
                    throw DeploymentFailure(message: "不应接受与部署不匹配的凭据")
                } catch let error as DeploymentFailure {
                    try require(error.message.contains(diagnostic), "应区分地址和令牌错误")
                }
                try require(try await runningReranker() == model, "拒绝过期连接应保留运行中的服务")
            }
            let applied = try await deployment.restartEmbedding(in: directory, mode: "node", embedding: embedding,
                serviceUrl: "http://127.0.0.1:\(port)", token: token, progress: { _ in },
                save: { data, url in try data.write(to: url, options: .atomic) })
            if live {
                try await waitForIndex("test/new")
                let answer = try await call("context", ["query":"下午提到的物品"])
                try require(answer["mode"] as? String == "hybrid" && (answer["memories"] as? [[String:Any]])?.first?["key"] as? String == "mac-fixture",
                    "Mac 重启后旧记忆须可用新模型向量召回")
            }
            let changed = try String(contentsOf: environment, encoding: .utf8)
            try require(applied["rebuildId"] is String && changed.contains("test/new"), "一键重启必须写入新配置和重建标记")
            try require(changed.contains(manual) && changed.contains(model), "重建应保留其他配置")
            try require(try await runningReranker() == model, "重启后应就绪并保留重排器")
            _ = try await deployment.stop(in: directory)
            _ = try await start(updated)
            let restored = try deployment.savedSettings(in: directory)
            try require(restored["FISH_MEMORY_EMBED_MODEL"] == (live ? "test/first" : nil), "后续保存应能正常替换重建配置")
            let newToken = "isolated-new-deployment-regression-token"
            let rotated = updated.replacingOccurrences(of: token, with: newToken)
            func rotate(_ expected: String) async throws -> [String: Any] {
                try await deployment.start(in: directory, mode: "node", config: rotated, port: port, expectedToken: expected,
                    progress: { _ in }, save: { data, file in try data.write(to: file, options: .atomic) })
            }
            do {
                _ = try await rotate(token)
                throw DeploymentFailure(message: "不应覆盖运行中的令牌")
            } catch let error as DeploymentFailure { try require(error.message.contains("请先关闭"), "运行时应提示先关闭服务") }
            _ = try await deployment.stop(in: directory)
            do {
                _ = try await rotate("stale-token")
                throw DeploymentFailure(message: "不能用过期的配置更换令牌")
            } catch let error as DeploymentFailure { try require(error.message.contains("已变化"), "并发修改后需重新载入") }
            let rotationResult = try await rotate(token)
            try require((rotationResult["token"] as? String) == newToken, "应使用新的本机令牌启动")
            for (credential, statusCode) in [(token,401),(newToken,200)] {
                var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/status")!)
                request.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")
                let (_, response) = try await session.data(for: request)
                try require((response as? HTTPURLResponse)?.statusCode == statusCode, "令牌生效结果错误")
            }
            _ = try await deployment.stop(in: directory)
        } catch {
            _ = try? await deployment.stop(in: directory)
            throw error
        }
    }

    private static func require(_ condition: Bool, _ message: String) throws {
        guard condition else { throw DeploymentFailure(message: message) }
    }
}
