import Foundation

@main struct DeploymentRegression {
    @MainActor static func main() async throws {
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let port = Int(CommandLine.arguments[2])!
        let session = URLSession(configuration: .ephemeral)
        let deployment = ServiceDeployment(session: session, logDirectory: directory.appendingPathComponent("logs"))
        let token = "isolated-macos-deployment-regression"
        let config = "FISH_MEMORY_PORT=\(port)\nFISH_MEMORY_TOKEN=\(token)\nFISH_MEMORY_DATA_DIR=./data\n"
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
