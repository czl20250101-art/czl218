/**
 * 高可靠 HTTP 客户端：优先调用系统 curl.exe（支持 HTTP/2 与系统原生 TLS，实测 DexScreener 与 GMGN 均稳定 200 OK）
 * 并提供轻量 sleep 工具。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let PROXY = null;
export function setProxy(p) {
  PROXY = p || null;
}
export function getProxy() {
  return PROXY;
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CURL_BIN = process.platform === 'win32' ? 'curl.exe' : 'curl';

async function requestOnce(
  urlStr,
  { method = 'GET', headers = {}, body = null, timeout = 15000 } = {}
) {
  const sec = Math.max(2, Math.ceil(timeout / 1000));
  const args = [
    '-sS',
    '-L',
    '--compressed',
    '-m',
    String(sec),
    '--connect-timeout',
    String(Math.min(8, sec)),
    '-w',
    '\n__HTTP_STATUS__:%{http_code}',
    '-X',
    method,
    '-H',
    `User-Agent: ${UA}`,
  ];

  if (PROXY) {
    args.push('-x', PROXY);
  }

  for (const [k, v] of Object.entries(headers)) {
    if (v != null && k.toLowerCase() !== 'user-agent') {
      args.push('-H', `${k}: ${v}`);
    }
  }

  if (body != null) {
    args.push('--data-raw', typeof body === 'string' ? body : String(body));
  }

  args.push(urlStr);

  const { stdout } = await execFileAsync(CURL_BIN, args, {
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });

  const marker = '\n__HTTP_STATUS__:';
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) {
    return { status: 0, headers: {}, text: stdout };
  }

  const text = stdout.slice(0, idx);
  const status = parseInt(stdout.slice(idx + marker.length).trim(), 10) || 0;
  return { status, headers: {}, text };
}

export async function request(url, opts = {}) {
  const { retries = 1, ...rest } = opts;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await requestOnce(url, rest);
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(350 * (attempt + 1));
    }
  }
  throw lastErr;
}
