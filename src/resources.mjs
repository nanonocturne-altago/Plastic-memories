import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);
const mib = 1024 ** 2;
const memorySize = totalmem();
const commandOptions = { timeout: 1200, maxBuffer: 512 * 1024, windowsHide: true };
let previousCPU;
let sampledAt = -Infinity;
let cachedSample;

function readCpuPercent(processors) {
  const at = performance.now();
  const current = processors.reduce(({ idle, total }, { times }) => ({
    idle: idle + times.idle, total: total + Object.values(times).reduce((sum, time) => sum + time, 0),
  }), { idle: 0, total: 0 });
  const previous = previousCPU;
  previousCPU = { ...current, at };
  if (!previous || at - previous.at > 8000) return undefined;
  const elapsed = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (elapsed > 0 && idle >= 0 && idle <= elapsed) return (1 - idle / elapsed) * 100;
}

async function readMemoryPercent() {
  let used = memorySize - freemem();
  if (process.platform === 'linux') {
    const meminfo = await readFile('/proc/meminfo', 'utf8').catch(() => '');
    const available = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
    if (available) used = memorySize - Number(available[1]) * 1024;
  } else if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/bin/vm_stat', [], commandOptions).catch(() => ({ stdout: '' }));
    const page = /page size of (\d+) bytes/.exec(stdout);
    const app = /^Anonymous pages:\s+(\d+)/m.exec(stdout);
    const wired = /^Pages wired down:\s+(\d+)/m.exec(stdout);
    const compressed = /^Pages occupied by compressor:\s+(\d+)/m.exec(stdout);
    const purgeable = /^Pages purgeable:\s+(\d+)/m.exec(stdout);
    if (page && app && wired && compressed && purgeable) {
      used = Number(page[1]) * (Number(app[1]) + Number(wired[1]) + Number(compressed[1]) - Number(purgeable[1]));
    }
  }
  if (memorySize > 0) return Math.max(0, Math.min(100, 100 * used / memorySize));
}

async function readGpu() {
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1', '-w', '0'], commandOptions);
    const stats = /"PerformanceStatistics"\s*=\s*\{([^\n}]*)\}/.exec(stdout)?.[1] || '';
    const entries = Object.fromEntries(Array.from(stats.matchAll(/"([^"]+)"\s*=\s*(\d+(?:\.\d+)?)(?=\s*(?:,|$))/g),
      ([, name, value]) => [name, Number(value)]));
    const vramUsed = entries.vramUsedBytes;
    const vramFree = entries.vramFreeBytes;
    return {
      gpuPercent: entries['Device Utilization %'] ?? entries['GPU Activity(%)'] ?? entries['GPU Core Utilization'],
      gpuMemoryUsed: vramUsed ?? entries['In use system memory'],
      gpuMemoryTotal: Number.isFinite(vramUsed) && Number.isFinite(vramFree) ? vramUsed + vramFree : undefined,
    };
  }
  if (process.platform === 'linux' || process.platform === 'win32') {
    const { stdout } = await run('nvidia-smi', ['--id=0', '--query-gpu=utilization.gpu,memory.used,memory.total',
      '--format=csv,noheader,nounits'], commandOptions);
    const [gpuPercent, used, total] = stdout.trim().split(',').map(value => /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : undefined);
    return { gpuPercent, gpuMemoryUsed: used === undefined ? undefined : used * mib,
      gpuMemoryTotal: total === undefined ? undefined : total * mib };
  }
  return {};
}

export function readSystemResources() {
  const now = performance.now();
  if (now - sampledAt >= 1500) {
    sampledAt = now;
    const processors = cpus();
    const cpuPercent = readCpuPercent(processors);
    const cpuModel = processors[0]?.model;
    cachedSample = Promise.all([readMemoryPercent(), readGpu().catch(() => ({}))])
      .then(([memoryPercent, gpu]) => ({ cpuPercent, cpuModel, memoryPercent, memoryTotal: memorySize, ...gpu }));
  }
  return cachedSample;
}
