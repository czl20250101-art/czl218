/**
 * Solana 代币筛选工作台 V2 — 实时双源服务（DexScreener + GMGN）
 * 默认监听 http://127.0.0.1:4895
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DualSourceEngine } from './src/sources.mjs';
import { AutoTrader } from './src/trader.mjs';

const execFileAsync = promisify(execFile);

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_FILE = path.join(ROOT, 'data', 'tokens.json');
const AUTH_FILE = path.join(ROOT, 'data', 'auth.json');

const PORT = Number(process.env.PORT || 4895);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const seedData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
const engine = new DualSourceEngine(seedData, DATA_FILE, AUTH_FILE);
const trader = new AutoTrader(ROOT, path.join(ROOT, 'data', 'trader-state.json'));

let cloudSyncTimer = null;
let cloudSyncRunning = false;

function scheduleCloudSync() {
  clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(async () => {
    if (cloudSyncRunning) return;
    cloudSyncRunning = true;
    try {
      const env = { ...process.env };
      const px = engine.proxy || 'http://127.0.0.1:7890';
      if (px) {
        env.HTTP_PROXY = px;
        env.HTTPS_PROXY = px;
      }
      const opts = { cwd: ROOT, env, windowsHide: true, timeout: 30000 };
      await execFileAsync('git', ['add', 'data/tokens.json'], opts);
      let hasDiff = false;
      try {
        await execFileAsync('git', ['diff', '--cached', '--quiet'], opts);
      } catch {
        hasDiff = true;
      }
      if (hasDiff) {
        await execFileAsync('git', ['commit', '-m', 'chore: 自动同步本地筛选阈值到云端'], opts);
        await execFileAsync('git', ['push', 'origin', 'main'], opts);
        console.log('[server] 筛选阈值已自动同步至 GitHub 云端');
      }
    } catch (e) {
      console.error('[server] 自动同步云端失败:', e?.message || e);
    } finally {
      cloudSyncRunning = false;
    }
  }, 5000);
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

async function readJsonBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk.toString('utf8');
    if (raw.length > 65536) throw new Error('请求体过大');
  }
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  if (p === '/api/snapshot') {
    const snap = engine.getSnapshot();
    return sendJson(res, 200, { ...snap, trader: trader.getPublicState() });
  }

  if (p === '/api/trader/config' && (req.method === 'PUT' || req.method === 'POST')) {
    try {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, trader: trader.updateConfig(body) });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (p === '/api/trader/reset' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, trader: trader.resetPaper(body?.initialBalanceUsd) });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (p === '/api/trader/close' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, trader: trader.manualClose(body?.id) });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (p === '/api/health') {
    const snap = engine.getSnapshot();
    return sendJson(res, 200, {
      ok: true,
      port: PORT,
      proxy: snap.proxy,
      sources: snap.sources,
      tokens: snap.rows.length,
    });
  }

  if (p === '/api/auth' && (req.method === 'PUT' || req.method === 'POST')) {
    try {
      const body = await readJsonBody(req);
      const status = engine.updateAuth(body);
      engine.refreshGmgn().catch(() => {});
      return sendJson(res, 200, { ok: true, auth: status });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (p === '/api/thresholds' && (req.method === 'PUT' || req.method === 'POST')) {
    try {
      const body = await readJsonBody(req);
      engine.updateThresholds(body);
      scheduleCloudSync();
      if (!engine.status.scan.scanning) {
        engine.scanMarket().catch(() => {});
      }
      return sendJson(res, 200, engine.getSnapshot());
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (p === '/api/thresholds/reset' && req.method === 'POST') {
    engine.resetThresholds();
    scheduleCloudSync();
    if (!engine.status.scan.scanning) {
      engine.scanMarket().catch(() => {});
    }
    return sendJson(res, 200, engine.getSnapshot());
  }

  if (p === '/api/history' && (req.method === 'DELETE' || req.method === 'POST')) {
    engine.clearSignalHistory();
    return sendJson(res, 200, { ok: true, signalHistory: [] });
  }

  if (p === '/api/scan' && (req.method === 'POST' || req.method === 'GET')) {
    const syncWait = url.searchParams.get('wait') === '1';
    if (syncWait) {
      await engine.scanMarket();
      return sendJson(res, 200, engine.getSnapshot());
    }
    if (!engine.status.scan.scanning) {
      engine.scanMarket().catch(() => {});
    }
    return sendJson(res, 202, engine.getSnapshot());
  }

  if (p === '/api/refresh' && (req.method === 'POST' || req.method === 'GET')) {
    const target = url.searchParams.get('source') || 'all';
    try {
      const jobs = [];
      if (target === 'all' || target === 'dex') jobs.push(engine.refreshDex());
      if (target === 'all' || target === 'gmgn') jobs.push(engine.refreshGmgn());
      await Promise.all(jobs);
      return sendJson(res, 200, engine.getSnapshot());
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  const safePath = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
  const fullPath = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    return sendFile(res, fullPath);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
});

server.listen(PORT, HOST, () => {
  console.log(`[server] Solana 代币筛选工作台 V2 已启动: http://${HOST}:${PORT}`);
  engine.init().catch((e) => console.error('[server] 初始化失败:', e));
  // 每 5 秒驱动一次自动交易引擎（止盈止损盯盘 + 买点自动开仓）
  setInterval(() => {
    try {
      trader.onSnapshot(engine.getSnapshot());
    } catch (e) {
      console.error('[trader] 巡检异常:', e?.message || e);
    }
  }, 5000);
});

process.on('unhandledRejection', (e) => {
  console.error('[server] 未处理 Promise 异常:', e?.message || e);
});
process.on('uncaughtException', (e) => {
  console.error('[server] 未捕获异常:', e?.message || e);
});
