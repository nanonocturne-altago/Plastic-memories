import tls from 'node:tls';

let active = false;

// Node's default CA list is per thread. Each host calls this before its first TLS request.
export function useWindowsSystemCa(enabled) {
  if (!enabled || process.platform !== 'win32' || active) return;
  if (typeof tls.setDefaultCACertificates !== 'function') {
    throw new Error('使用 Windows 系统证书需要支持 tls.setDefaultCACertificates 的 Node.js（例如 22.19+ 或 24.5+）。');
  }
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
  active = true;
}
