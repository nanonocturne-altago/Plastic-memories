import { lookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

const local = new Set(['127.0.0.1', 'localhost', '[::1]']);
const providers = new Set([
  'https://api.deepseek.com', 'https://api.openai.com', 'https://api.siliconflow.cn',
  'https://generativelanguage.googleapis.com', 'https://dashscope.aliyuncs.com',
  'https://dashscope-intl.aliyuncs.com', 'https://dashscope-us.aliyuncs.com',
]);
const forbidden = new BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['100.64.0.0', 10], ['168.63.129.16', 32], ['224.0.0.0', 3]]) forbidden.addSubnet(ip, bits);
const privateV4 = new BlockList();
for (const [ip, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]]) privateV4.addSubnet(ip, bits);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
forbidden.addSubnet('2002::', 16, 'ipv6');
forbidden.addSubnet('2001::', 32, 'ipv6');

function denied() { return new Error('模型服务地址未获允许，请核对部署配置与服务地址。'); }

export function probeModelEndpoint(url, configured, env, options, body) {
  const loopback = local.has(url.hostname);
  const deployed = [env.FISH_MEMORY_EMBED_URL, env.FISH_MEMORY_RERANK_URL, env.FISH_MEMORY_PAGE_MODEL_URL,
    env.PLASTIC_MEMORIES_CHAT_API_BASE].some(base => base && URL.parse(base)?.origin === url.origin);
  if (!loopback && (!configured || (!deployed && !providers.has(url.origin)))) throw denied();

  function allowed(ip) {
    if (loopback) return ip === '127.0.0.1' || ip === '::1';
    if (isIP(ip) === 4) return !forbidden.check(ip) && (deployed || !privateV4.check(ip));
    // Excludes mapped or tunnelled IPv4, link-local and metadata addresses.
    return globalV6.check(ip, 'ipv6') && !forbidden.check(ip, 'ipv6');
  }
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) && !allowed(literal)) throw denied();
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    // Validate the addresses returned to the actual socket, without a second DNS lookup.
    const outgoing = request(url, { ...options, agent: false, lookup(host, opts, callback) {
      lookup(host, opts, (error, addresses, family) => {
        if (error) return callback(error);
        const valid = Array.isArray(addresses) ? addresses.every(entry => allowed(entry.address)) : allowed(addresses);
        if (!valid) return callback(denied());
        callback(null, addresses, family);
      });
    } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy();
        reject(new Error('模型服务重定向未获允许。'));
      } else resolve(response);
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
