import Foundation

/// A private pipe connects this app window to its bundled model manager.
@MainActor
final class LocalLlamaBridge {
    typealias Reply = (Any?, String?) -> Void
    private var child: Process?
    private var input: FileHandle?
    private var pending: [String: Reply] = [:]

    func close() { try? input?.close(); input = nil }

    func request(_ payload: [String: Any], reply: @escaping Reply) {
        let id = UUID().uuidString
        do {
            if child == nil { try launch() }
            var request = payload
            request["id"] = id
            var line = try JSONSerialization.data(withJSONObject: request)
            line.append(10)
            pending[id] = reply
            try input?.write(contentsOf: line)
        } catch {
            pending.removeValue(forKey: id)
            reply(nil, error.localizedDescription)
        }
    }

    private func launch() throws {
        guard let resources = Bundle.main.resourceURL else { throw CocoaError(.fileNoSuchFile) }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        let root = ProcessInfo.processInfo.environment["PLASTIC_MEMORIES_LLAMA_DIR"]
            ?? support.appendingPathComponent("Plastic memories/local-llama").path
        let proc = Process(), send = Pipe(), receive = Pipe()
        proc.executableURL = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("node")
        proc.arguments = [resources.appendingPathComponent("llama/llama-bridge.mjs").path, root,
                          resources.appendingPathComponent("llama").path]
        var environment = ProcessInfo.processInfo.environment
        environment.removeValue(forKey: "NODE_OPTIONS")
        proc.environment = environment
        proc.standardInput = send
        proc.standardOutput = receive
        try proc.run()
        child = proc
        input = send.fileHandleForWriting
        try? receive.fileHandleForWriting.close()
        try? send.fileHandleForReading.close()
        let pipe = receive.fileHandleForReading
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var buffer = Data()
            while true {
                let chunk = pipe.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let end = buffer.firstIndex(of: 10) {
                    let line = Data(buffer[..<end])
                    buffer.removeSubrange(...end)
                    DispatchQueue.main.async { self?.deliver(line) }
                }
            }
            DispatchQueue.main.async {
                guard let self else { return }
                self.child = nil
                self.input = nil
                let callbacks = self.pending
                self.pending.removeAll()
                for callback in callbacks.values { callback(nil, "本地模型管理器已退出。") }
            }
        }
    }

    private func deliver(_ line: Data) {
        guard let result = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let id = result["id"] as? String, let callback = pending.removeValue(forKey: id) else { return }
        callback(result["result"], result["error"] as? String)
    }
}
