import CryptoKit
import Foundation

struct DSHPluginInstaller {
    private struct Package: Decodable {
        let name, version, file, sha256, sourceSha256: String
        let files: [String]
    }
    private let resources: URL
    private let environment: [String: String]
    private let support: URL
    private let fm = FileManager.default

    init(resources: URL, environment: [String: String] = ProcessInfo.processInfo.environment,
         support: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]) {
        self.resources = resources
        self.environment = environment
        self.support = support
    }

    private var home: URL {
        environment["DSH_HOME"].map { URL(fileURLWithPath: $0) } ?? fm.homeDirectoryForCurrentUser.appendingPathComponent(".dsh")
    }
    private var cli: URL? {
        let standard = [fm.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin").path, "/opt/homebrew/bin", "/usr/local/bin"]
        let path = (environment["PATH"] ?? "").components(separatedBy: ":").filter { $0.hasPrefix("/") }
        let candidates = (standard + path).map { URL(fileURLWithPath: $0).appendingPathComponent("dsh") }
        return (candidates + [URL(fileURLWithPath: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh")])
            .first { fm.isExecutableFile(atPath: $0.path) }
    }
    private func validProfile(_ name: String) -> Bool {
        name.range(of: #"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"#, options: .regularExpression) != nil
    }
    private func profiles() -> [String] {
        let root = home.appendingPathComponent("profiles")
        let existing = (try? fm.contentsOfDirectory(atPath: root.path)) ?? []
        return Array(Set(["acp", "desktop"] + existing.filter {
            validProfile($0) && fm.fileExists(atPath: root.appendingPathComponent($0 + "/package.json").path)
        })).sorted()
    }
    private func manifest() throws -> Package {
        let url = resources.appendingPathComponent("plugin.json")
        let m = try JSONDecoder().decode(Package.self, from: Data(contentsOf: url))
        guard m.name == "dsh-fish-buddy-memory", m.file == "\(m.name)-\(m.version).tgz",
              !m.file.contains("/"), m.sha256.count == 64 else {
            throw DeploymentFailure(message: "应用内的插件清单无效，请重新复制测试版应用。")
        }
        return m
    }
    private func hex(_ digest: SHA256.Digest) -> String { digest.map { String(format: "%02x", $0) }.joined() }

    private func matches(_ directory: URL, _ m: Package) -> Bool {
        var hash = SHA256()
        for file in m.files.sorted() {
            guard let data = try? Data(contentsOf: directory.appendingPathComponent(file)) else { return false }
            hash.update(data: Data((file + "\0").utf8))
            hash.update(data: Data(SHA256.hash(data: data)))
        }
        return hex(hash.finalize()) == m.sourceSha256
    }

    func status(profile: String) throws -> [String: Any] {
        let m = try manifest()
        guard validProfile(profile) else { throw DeploymentFailure(message: "请选择有效的 DSH 配置。") }
        let directory = home.appendingPathComponent("profiles/" + profile)
        let installed = directory.appendingPathComponent("node_modules/" + m.name)
        let data = try? Data(contentsOf: directory.appendingPathComponent("package.json"))
        let config = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let profileConfig = (config?["dsh"] as? [String: Any])?["profile"] as? [String: Any]
        let registered = (profileConfig?["bundles"] as? [String])?.contains(m.name) == true
        let exists = fm.fileExists(atPath: installed.appendingPathComponent("package.json").path)
        let current = registered && exists && matches(installed, m)
        let hasCLI = cli != nil
        let message = current ? "此配置已启用随包版本 \(m.version)。"
            : !hasCLI ? "未找到本机 DSH。安装 DeepSeek Harness 后重新检测。"
            : exists ? "此配置有其他构建或尚未启用，可更新为随包版本 \(m.version)。" : "此配置尚未安装插件。随包版本 \(m.version)。"
        return ["profiles": profiles(), "current": current, "available": hasCLI, "exists": exists,
                "profile": profile, "directory": directory.path, "message": message]
    }

    func install(profile: String) throws -> [String: Any] {
        let state = try status(profile: profile)
        if state["current"] as? Bool == true { return state }
        guard let executable = cli, profiles().contains(profile) else { throw DeploymentFailure(message: "找不到本机 DSH 或选定的配置，请重新检测。") }
        let m = try manifest()
        let bytes = try Data(contentsOf: resources.appendingPathComponent(m.file))
        guard hex(SHA256.hash(data: bytes)) == m.sha256 else { throw DeploymentFailure(message: "随包插件校验失败，请重新复制测试版应用。") }
        // pnpm records the tarball's path. Keep it valid after ejecting the DMG
        // and distinguish different builds that share the same package version.
        let cache = support.appendingPathComponent("Plastic memories/dsh-packages/" + m.sha256)
        try fm.createDirectory(at: cache, withIntermediateDirectories: true)
        let archive = cache.appendingPathComponent(m.file)
        try bytes.write(to: archive, options: .atomic)
        let process = Process()
        process.executableURL = executable
        process.arguments = ["plugin", "--profile", profile, "add", archive.path]
        process.currentDirectoryURL = cache
        var env = environment
        env["DSH_HOME"] = home.path
        env["PATH"] = [executable.deletingLastPathComponent().path, "/opt/homebrew/bin", "/usr/local/bin",
                       env["PATH"] ?? "/usr/bin:/bin"].joined(separator: ":")
        env.removeValue(forKey: "NODE_OPTIONS")
        process.environment = env
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw DeploymentFailure(message: "DSH 安装失败（退出码 \(process.terminationStatus)）。请检查所选配置目录的写权限及 DSH 的依赖连接，再重新检测。") }
        var result = try status(profile: profile)
        guard result["current"] as? Bool == true else { throw DeploymentFailure(message: "DSH 已退出，但该配置的插件清单或文件未通过核对。请重新检测。") }
        result["message"] = "已安装并核对插件。完全退出再打开使用 \(profile) 的聊天宿主后生效。"
        return result
    }
}
