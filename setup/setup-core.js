window.createSetupCore = function () {

  const form = document.getElementById('configuration');
  const field = name => form.elements.namedItem(name);
  const value = name => field(name).value.trim();
  const checked = name => field(name).checked;
  const usesVectorRecall = () => value('recallMode') === 'hybrid';
  const el = id => document.getElementById(id);
  const nativeHost = window.webkit?.messageHandlers?.setupHost;

  const statusLabels = { off: '未启用', fault: '故障', warning: '需要注意', connecting: '正在连接', starting: '准备中', ready: '工作正常',
    idle: '等待上线', partial: '部分在线', expired: '心跳过期' };

  const localModelHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);

  function report(id, message, error = false) {
    el(id).textContent = message;
    el(id).classList.toggle('error', error);
  }

  function showFields(id, enabled) {
    el(id).hidden = !enabled;
    el(id).disabled = !enabled;
  }

  function displayStatusLight(light, reading) {
    const state = Object.hasOwn(statusLabels, reading.state) ? reading.state : 'fault';
    const text = reading.detail ? `${statusLabels[state]}。${reading.detail}` : statusLabels[state];
    light.dataset.state = state;
    light.title = text;
    light.setAttribute('aria-label', text);
  }

  function localServiceUrl(port = field('port').valueAsNumber) {
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}` : '';
  }

  function newToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    field('localToken').value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function dotenv(val) {
    if (/^[\p{L}\p{N}_:/@.\-+]*$/u.test(val)) return val;
    if (/[\x00-\x1f\x7f]/.test(val)) throw new Error('配置字段中有控制字符。');
    if (!val.includes("'")) return `'${val}'`;
    if (!/["$\\]/.test(val)) return `"${val}"`;
    throw new Error('配置字段无法同时写入 Node 和 Compose 的 .env。请为该模型使用简短别名。');
  }

  async function saveFile(name, body, { message } = {}) {
    if (nativeHost) {
      const result = await nativeHost.postMessage({ action: 'save', name, content: body });
      report('export-status', result.cancelled ? '已取消保存。' : `已保存 ${result.name}`);
      return;
    }
    downloadFile(name, new Blob([body], { type: 'application/octet-stream' }));
    report('export-status', message || `已生成 ${name}`);
  }

  function downloadFile(name, blob) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function validToken(t) {
    if (!/^[\x21-\x7e]{24,256}$/.test(t)) throw new Error('记忆服务令牌需要 24–256 个 ASCII 非空白字符。');
    return t;
  }

  function sameConnection(a, b) {
    if (!a?.serviceUrl || !b?.serviceUrl || a.token !== b.token) return false;
    return a.serviceUrl.replace(/\/+$/, '') === b.serviceUrl.replace(/\/+$/, '');
  }

  return {
    form, field, value, checked, usesVectorRecall, el, nativeHost, statusLabels, localModelHosts,
    report, showFields, displayStatusLight, localServiceUrl, newToken, dotenv, saveFile, downloadFile,
    validToken, sameConnection,
  };
};
