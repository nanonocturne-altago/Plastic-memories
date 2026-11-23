import Foundation
import IOKit
import Metal

actor SystemResources {
    struct Sample: Sendable {
        var cpuPercent: Double?
        var cpuModel: String?
        var memoryPercent: Double?
        var memoryTotal: Double?
        var gpuPercent: Double?
        var gpuMemoryUsed: Double?
        var gpuMemoryTotal: Double?
        var gpuMemoryRecommended = false

        var webValues: [String: Any] {
            var values: [String: Any] = ["gpuMemoryRecommended": gpuMemoryRecommended]
            values["cpuPercent"] = cpuPercent
            values["cpuModel"] = cpuModel
            values["memoryPercent"] = memoryPercent
            values["memoryTotal"] = memoryTotal
            values["gpuPercent"] = gpuPercent
            values["gpuMemoryUsed"] = gpuMemoryUsed
            values["gpuMemoryTotal"] = gpuMemoryTotal
            return values
        }
    }

    private let host = mach_host_self()
    private let memorySize = Double(ProcessInfo.processInfo.physicalMemory)
    private lazy var cpuModel: String? = {
        let key = "machdep.cpu.brand_string"
        var length = 0
        guard sysctlbyname(key, nil, &length, nil, 0) == 0, length > 0 else { return nil }
        var buffer = [CChar](repeating: 0, count: length)
        guard sysctlbyname(key, &buffer, &length, nil, 0) == 0 else { return nil }
        let name = String(cString: buffer).trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? nil : name
    }()
    private var previousCPU: (host_cpu_load_info_data_t, TimeInterval)?
    private lazy var device = MTLCreateSystemDefaultDevice()

    deinit { mach_port_deallocate(mach_task_self_, host) }

    func sample() -> Sample {
        var sample = Sample(cpuPercent: cpuUsage(), cpuModel: cpuModel,
                            memoryPercent: memoryUsage(), memoryTotal: memorySize)
        guard let device else { return sample }
        let entry = IOServiceGetMatchingService(kIOMainPortDefault, IORegistryEntryIDMatching(device.registryID))
        guard entry != IO_OBJECT_NULL else { return sample }
        defer { IOObjectRelease(entry) }
        let stats = IORegistryEntryCreateCFProperty(entry, "PerformanceStatistics" as CFString, kCFAllocatorDefault, 0)?
            .takeRetainedValue() as? [String: NSNumber] ?? [:]
        sample.gpuPercent = (stats["Device Utilization %"] ?? stats["GPU Activity(%)"] ?? stats["GPU Core Utilization"])?.doubleValue
        if device.hasUnifiedMemory {
            sample.gpuMemoryUsed = stats["In use system memory"]?.doubleValue
        } else {
            sample.gpuMemoryUsed = stats["vramUsedBytes"]?.doubleValue
            if let used = sample.gpuMemoryUsed, let free = stats["vramFreeBytes"]?.doubleValue, used >= 0, free >= 0 {
                sample.gpuMemoryTotal = used + free
            }
        }
        if sample.gpuMemoryTotal == nil && device.recommendedMaxWorkingSetSize > 0 {
            sample.gpuMemoryTotal = Double(device.recommendedMaxWorkingSetSize)
            sample.gpuMemoryRecommended = true
        }
        return sample
    }

    private func cpuUsage() -> Double? {
        var load = host_cpu_load_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<host_cpu_load_info_data_t>.size / MemoryLayout<integer_t>.size)
        let capacity = Int(count)
        let result = withUnsafeMutablePointer(to: &load) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: capacity) {
                host_statistics(host, HOST_CPU_LOAD_INFO, $0, &count)
            }
        }
        guard result == KERN_SUCCESS else { return nil }
        let now = ProcessInfo.processInfo.systemUptime
        let previous = previousCPU
        previousCPU = (load, now)
        guard let (old, sampledAt) = previous, now - sampledAt < 8 else { return nil }
        let (user, system, idle, nice) = load.cpu_ticks
        let (oldUser, oldSystem, oldIdle, oldNice) = old.cpu_ticks
        let busy = Double(user &- oldUser) + Double(system &- oldSystem) + Double(nice &- oldNice)
        let total = busy + Double(idle &- oldIdle)
        return total > 0 ? 100 * busy / total : nil
    }

    private func memoryUsage() -> Double? {
        var memory = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size)
        let capacity = Int(count)
        let result = withUnsafeMutablePointer(to: &memory) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: capacity) {
                host_statistics64(host, HOST_VM_INFO64, $0, &count)
            }
        }
        guard result == KERN_SUCCESS, memorySize > 0 else { return nil }
        // Resident application, wired and compressed pages, excluding reclaimable pages.
        let used = Double(memory.internal_page_count) + Double(memory.wire_count)
            + Double(memory.compressor_page_count) - Double(memory.purgeable_count)
        return min(100, max(0, 100 * used * Double(vm_kernel_page_size) / memorySize))
    }
}
