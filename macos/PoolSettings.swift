import Foundation
import Darwin

enum PoolSettings {
    static func validName(_ value: String) -> Bool {
        value.range(of: #"^[a-z0-9][a-z0-9_-]{0,31}$"#, options: .regularExpression) != nil
    }

    static func validate(_ state: [String: Any]) throws {
        guard state["version"] as? Int == 1, let revision = state["revision"] as? Int, revision >= 0,
              let pools = state["pools"] as? [String], !pools.isEmpty, pools.allSatisfy(validName),
              Set(pools).count == pools.count, let active = state["activePool"] as? String, pools.contains(active),
              let sessions = state["sessions"] as? [[String: Any]] else {
            throw DeploymentFailure(message: "记忆池配置格式无效，请重新打开控制台后重试。")
        }
        if let raw = state["pendingPoolPurposes"] {
            guard let drafts = raw as? [String: String], drafts.allSatisfy({ pools.contains($0.key)
                && $0.value.utf16.count <= 200 && $0.value.range(of: #"[\p{Cc}\x{2028}\x{2029}]"#, options: .regularExpression) == nil }) else {
                throw DeploymentFailure(message: "待同步的池用途格式无效。")
            }
        }
        var ids = Set<String>()
        for entry in sessions {
            guard let id = entry["sessionId"] as? String,
                  id.range(of: #"^[\p{L}\p{N}_.:@/-]{1,150}$"#, options: .regularExpression) != nil,
                  ids.insert(id).inserted, let name = entry["pool"] as? String, pools.contains(name),
                  entry["selected"] is Bool, let title = entry["title"] as? String, title.utf16.count <= 1000,
                  entry["updatedAt"] is NSNull || entry["updatedAt"] is Double else {
                throw DeploymentFailure(message: "会话绑定格式无效，请重新打开控制台后重试。")
            }
        }
        if let raw = state["preferences"] {
            guard let preferences = raw as? [String: [String: Any]],
                  Set(preferences.keys).isSubset(of: ["service", "models", "dsh", "memories"]),
                  (try JSONSerialization.data(withJSONObject: preferences)).count <= 65_536 else {
                throw DeploymentFailure(message: "设置格式无效。")
            }
        }
    }

    private static func withoutCredentials(_ value: Any, inConnections: Bool = false) -> Any {
        if let group = value as? [String: Any] {
            var clean: [String: Any] = [:]
            for (name, item) in group {
                if ["token","localToken","qdrantKey","embedKey","rerankKey","pageKey","apiKey"].contains(name)
                    || (inConnections && name == "key") { continue }
                clean[name] = withoutCredentials(item, inConnections: inConnections || name == "connections")
            }
            return clean
        }
        if let items = value as? [Any] { return items.map { withoutCredentials($0, inConnections: inConnections) } }
        return value
    }

    static func writePrivateJSON(_ object: [String: Any], to file: URL) throws {
        let files = FileManager.default
        let temporary = file.deletingLastPathComponent().appendingPathComponent(".settings-\(UUID()).tmp")
        let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
        defer { try? files.removeItem(at: temporary) }
        guard files.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]),
              Darwin.rename(temporary.path, file.path) == 0 else {
            throw DeploymentFailure(message: "无法写入设置。请检查本地目录的权限。")
        }
    }

    static func read(in directory: URL, settings: [String: String]) throws -> [String: Any] {
        let file = directory.appendingPathComponent("config/console-state.json")
        if FileManager.default.fileExists(atPath: file.path) {
            let data = try Data(contentsOf: file)
            guard let state = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw DeploymentFailure(message: "无法读取记忆池配置。")
            }
            try validate(state)
            return state
        }
        var pools = ([settings["FISH_MEMORY_COMPANION"] ?? "fish"]
            + (settings["FISH_MEMORY_POOLS"] ?? "").components(separatedBy: ",")).filter(validName)
        let data = URL(fileURLWithPath: settings["FISH_MEMORY_DATA_DIR"] ?? "data", relativeTo: directory)
        let registry = data.appendingPathComponent("memory-pools.json")
        if FileManager.default.fileExists(atPath: registry.path) {
            let bytes = try Data(contentsOf: registry)
            guard let value = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                  value["version"] as? Int == 1, let known = value["pools"] as? [String],
                  !known.isEmpty, known.allSatisfy(validName), Set(known).count == known.count else {
                throw DeploymentFailure(message: "记忆池目录格式无效。")
            }
            let removed = Set(value["removed"] as? [String] ?? [])
            pools = known + pools.filter { !removed.contains($0) }
        }
        var seen = Set<String>()
        pools = pools.filter { seen.insert($0).inserted }
        guard let active = pools.first else { throw DeploymentFailure(message: "记忆池名称无效。") }
        return ["version": 1, "revision": 0, "pools": pools, "activePool": active, "sessions": []]
    }

    static func save(_ state: [String: Any], in directory: URL, settings: [String: String]) throws -> [String: Any] {
        try validate(state)
        let files = FileManager.default
        let config = directory.appendingPathComponent("config", isDirectory: true)
        try files.createDirectory(at: config, withIntermediateDirectories: true)
        let lock = config.appendingPathComponent(".console-state.lock", isDirectory: true)
        if let attributes = try? files.attributesOfItem(atPath: lock.path),
           let modified = attributes[.modificationDate] as? Date, Date().timeIntervalSince(modified) > 30 {
            try files.removeItem(at: lock)
        }
        do { try files.createDirectory(at: lock, withIntermediateDirectories: false) }
        catch { throw DeploymentFailure(message: "另一个窗口正在保存记忆池配置，请稍后重试。") }
        defer { try? files.removeItem(at: lock) }
        let previous = try read(in: directory, settings: settings)
        guard previous["revision"] as? Int == state["revision"] as? Int else {
            throw DeploymentFailure(message: "记忆池配置已在其他窗口更新，请重新打开控制台后重试。")
        }
        let service = (state["preferences"] as? [String: [String: Any]])?["service"]
        let oldService = (previous["preferences"] as? [String: [String: Any]])?["service"]
        if let raw = service?["port"], !(service as NSDictionary? == oldService as NSDictionary?) {
            guard let text = raw as? String, let port = Int(text), (1...65535).contains(port) else {
                throw DeploymentFailure(message: "服务端口须为 1–65535 的整数。")
            }
        }
        var saved = state
        if let preferences = saved["preferences"] { saved["preferences"] = withoutCredentials(preferences) }
        saved["revision"] = (state["revision"] as? Int ?? 0) + 1
        let file = config.appendingPathComponent("console-state.json")
        try writePrivateJSON(saved, to: file)
        return saved
    }
}
