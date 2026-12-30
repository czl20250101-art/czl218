/**
 * 双源实时数据引擎：DexScreener + GMGN
 * - DexScreener：每 30 秒同步（价格、市值、流动性、5m/1h/6h/24h 涨跌幅、24h 成交额、发布天数）
 * - GMGN：每 5 分钟同步
 *     1) token_stat：持币地址、开发者发币数、Bot 占比、团队持仓
 *     2) token_fee_info_polling：买卖税率
 *     3) vas/api/v1/search_v3：单币实时浏览人数（visiting_count，100% 覆盖，不依赖 Top100 榜单）
 *     4) api/v1/token_candles (1d)：近 7 天日 K 线汇总周交易额（volume7d）
 * - 支持实时修改阈值并持久化
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { request, setProxy, getProxy, sleep } from './proxy-fetch.mjs';
import { scanMarketTokens, isValidSymbol } from './scanner.mjs';

const DEX_BASE = 'https://api.dexscreener.com';
const GMGN_BASE = 'https://gmgn.ai';

const BASE_GMGN_HEADERS = {
  Referer: 'https://gmgn.ai/',
  Origin: 'https://gmgn.ai',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

export const DEFAULT_THRESHOLDS = {
  minMarketCapUsd: 10000,
  maxMarketCapUsd: 1000000,
  minAgeDays: 3,
  minHolders: 3000,
  minVolume24hUsd: 20000,
  minVolume7dUsd: 10000,
  nameLetterMin: 3,
  nameLetterMax: 8,
  rejectMixedCase: true,
  maxCreatorCreatedCount: 10,
  maxTaxRate: 0.0125,
  requireTwitter: true,
  requireWebsiteLogin: true,
};

const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function portAlive(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 350 });
    s.on('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
    s.on('timeout', () => {
      s.destroy();
      resolve(false);
    });
  });
}

async function testProxyUrl(proxyUrl) {
  setProxy(proxyUrl);
  try {
    const r = await request(`${DEX_BASE}/latest/dex/tokens/So11111111111111111111111111111111111111112`, {
      timeout: 6000,
      retries: 0,
    });
    return r.status === 200 && r.text.includes('pairs');
  } catch {
    return false;
  } finally {
    setProxy(null);
  }
}

export async function resolveProxy() {
  const cands = [];
  const add = (v) => {
    if (!v) return;
    const s = String(v).trim();
    if (s && !cands.includes(s)) cands.push(s);
  };
  add(process.env.SCREENER_PROXY);
  add('http://127.0.0.1:7890');
  add('http://127.0.0.1:7897');
  add('http://127.0.0.1:10809');
  add('http://127.0.0.1:1080');
  add(process.env.HTTPS_PROXY);
  add(process.env.HTTP_PROXY);

  for (const c of cands) {
    try {
      const u = new URL(c);
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        const alive = await portAlive(u.hostname, Number(u.port || 80));
        if (!alive) continue;
      }
      if (await testProxyUrl(c)) {
        setProxy(c);
        return c;
      }
    } catch {
      /* ignore invalid candidate */
    }
  }

  setProxy(null);
  return null;
}

export class DualSourceEngine {
  constructor(seedData, dataFilePath, authFilePath) {
    this.seedData = seedData;
    this.dataFilePath = dataFilePath;
    this.authFilePath = authFilePath;
    this.tokens = seedData.tokens || [];
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(seedData.thresholds || {}) };
    this.auth = {
      gmgnCookie: process.env.GMGN_COOKIE || '',
      gmgnAuthorization: process.env.GMGN_AUTHORIZATION || '',
      twitterApiKey: process.env.TWITTERAPI_IO_KEY || '',
    };
    this.loadAuth();

    this.dexMap = new Map();
    this.gmgnMap = new Map();
    this.twitterLastMap = new Map(); // handle(lower) -> { lastTweetAt, fetchedAt }
    this.cacheFilePath = dataFilePath ? path.join(path.dirname(dataFilePath), 'live-cache.json') : null;
    this.historyFilePath = dataFilePath ? path.join(path.dirname(dataFilePath), 'signal-history.json') : null;
    this.signalHistory = [];
    this.loadLiveCache();
    this.loadSignalHistory();
    this.proxy = null;
    this.proxyChecked = false;

    this.status = {
      dex: {
        name: 'DexScreener',
        ok: false,
        syncing: false,
        updatedAt: null,
        ms: null,
        hits: 0,
        total: this.tokens.length,
        error: null,
        intervalSec: 5,
      },
      gmgn: {
        name: 'GMGN',
        ok: false,
        syncing: false,
        updatedAt: null,
        ms: null,
        hits: 0,
        total: this.tokens.length,
        error: null,
        intervalSec: 30,
      },
      scan: {
        name: '全网扫描',
        ok: false,
        scanning: false,
        stage: null,
        updatedAt: null,
        ms: null,
        scannedUnique: 0,
        matched: 0,
        added: 0,
        error: null,
        intervalSec: 120,
      },
    };
  }

  loadLiveCache() {
    if (!this.cacheFilePath) return;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const saved = JSON.parse(fs.readFileSync(this.cacheFilePath, 'utf8'));
      if (saved?.dex && typeof saved.dex === 'object') {
        for (const [k, v] of Object.entries(saved.dex)) this.dexMap.set(k, v);
      }
      if (saved?.gmgn && typeof saved.gmgn === 'object') {
        for (const [k, v] of Object.entries(saved.gmgn)) this.gmgnMap.set(k, v);
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  saveLiveCache() {
    if (!this.cacheFilePath) return;
    try {
      const keep = new Set(this.tokens.map((t) => t.address));
      const dex = {};
      const gmgn = {};
      for (const [k, v] of this.dexMap.entries()) {
        if (keep.has(k)) dex[k] = v;
      }
      for (const [k, v] of this.gmgnMap.entries()) {
        if (keep.has(k)) gmgn[k] = v;
      }
      fs.writeFileSync(
        this.cacheFilePath,
        JSON.stringify({ savedAt: new Date().toISOString(), dex, gmgn }),
        'utf8'
      );
    } catch {
      /* ignore */
    }
  }

  loadSignalHistory() {
    if (!this.historyFilePath) return;
    try {
      if (!fs.existsSync(this.historyFilePath)) return;
      const arr = JSON.parse(fs.readFileSync(this.historyFilePath, 'utf8'));
      const cutoff = Date.now() - 24 * 3600 * 1000;
      this.signalHistory = Array.isArray(arr) ? arr.filter((x) => x && Number(x.at) > cutoff) : [];
    } catch {
      this.signalHistory = [];
    }
  }

  saveSignalHistory() {
    if (!this.historyFilePath) return;
    try {
      const cutoff = Date.now() - 24 * 3600 * 1000;
      this.signalHistory = this.signalHistory.filter((x) => x && Number(x.at) > cutoff).slice(0, 60);
      fs.writeFileSync(this.historyFilePath, JSON.stringify(this.signalHistory, null, 2), 'utf8');
    } catch {
      /* ignore */
    }
  }

  clearSignalHistory() {
    this.signalHistory = [];
    this.saveSignalHistory();
  }

  recordBuySignals(rows) {
    const now = Date.now();
    const COOLDOWN_MS = 60 * 60 * 1000;
    let changed = false;

    const prevLen = this.signalHistory.length;
    const cutoff = now - 24 * 3600 * 1000;
    this.signalHistory = this.signalHistory.filter((x) => x && Number(x.at) > cutoff);
    if (this.signalHistory.length !== prevLen) changed = true;

    for (const r of rows) {
      if (!r.allLivePass) continue;
      const turn = r.marketCap > 0 && r.volume24h != null ? (r.volume24h / r.marketCap) * 100 : null;
      const volR = r.volume7d > 0 && r.volume24h != null ? r.volume24h / (r.volume7d / 7) : null;
      const hasLive1hVol = r.volume1h != null && r.volume24h > 0 && r.volume1h >= (r.volume24h / 24) * 1.5;
      const c1 = r.change1h;
      const c6 = r.change6h;
      const c24 = r.change24h;
      if ((turn >= 35 && c24 <= -5 && c1 < 0) || (c24 <= -20 && volR >= 1.5)) continue;
      const isOverheated = (c24 != null && c24 >= 100) || (c1 != null && c1 >= 35);

      let label = null;
      if (!isOverheated && hasLive1hVol && volR != null && volR >= 1.8 && turn != null && turn >= 15 && c1 != null && c1 >= 3 && c6 != null && c6 > 0 && (c24 == null || (c24 >= 0 && c24 <= 50))) {
        label = '底部放量';
      } else if (!isOverheated && hasLive1hVol && turn != null && turn >= 40 && c1 != null && c1 >= 3 && c6 != null && c6 > 0 && (c24 == null || c24 >= -15) && (r.smartWallets || 0) >= 50) {
        label = '洗盘重启';
      } else if (hasLive1hVol && c1 != null && c1 >= 20 && volR != null && volR >= 1.8 && turn != null && turn >= 5 && (c24 == null || c24 <= 120)) {
        label = '异动起爆';
      }
      if (!label) continue;

      const recentSame = this.signalHistory.find(
        (h) => h.address === r.address && h.label === label && now - Number(h.at) < COOLDOWN_MS
      );
      if (recentSame) continue;

      this.signalHistory.unshift({
        at: now,
        address: r.address,
        symbol: r.symbol,
        label,
        marketCap: r.marketCap,
        change1h: c1,
        volumeRatio: volR != null ? Number(volR.toFixed(2)) : null,
        turnoverRate: turn != null ? Number(turn.toFixed(1)) : null,
        gmgnUrl: r.links?.gmgn || `https://gmgn.ai/sol/token/${r.address}`,
      });
      changed = true;
    }

    if (changed) this.saveSignalHistory();
  }

  loadAuth() {
    if (!this.authFilePath) return;
    try {
      if (fs.existsSync(this.authFilePath)) {
        const saved = JSON.parse(fs.readFileSync(this.authFilePath, 'utf8'));
        if (saved.gmgnCookie) this.auth.gmgnCookie = String(saved.gmgnCookie).trim();
        if (saved.gmgnAuthorization) this.auth.gmgnAuthorization = String(saved.gmgnAuthorization).trim();
        if (saved.twitterApiKey) this.auth.twitterApiKey = String(saved.twitterApiKey).trim();
      }
    } catch {
      /* ignore */
    }
  }

  updateAuth(patch = {}) {
    if (patch.gmgnCookie !== undefined) this.auth.gmgnCookie = String(patch.gmgnCookie || '').trim();
    if (patch.gmgnAuthorization !== undefined) this.auth.gmgnAuthorization = String(patch.gmgnAuthorization || '').trim();
    if (patch.twitterApiKey !== undefined) this.auth.twitterApiKey = String(patch.twitterApiKey || '').trim();
    if (this.authFilePath) {
      fs.writeFileSync(this.authFilePath, JSON.stringify(this.auth, null, 2), 'utf8');
    }
    return this.getAuthStatus();
  }

  getAuthStatus() {
    return {
      hasGmgnAuth: !!(this.auth.gmgnCookie || this.auth.gmgnAuthorization),
      hasTwitterKey: !!this.auth.twitterApiKey,
    };
  }

  getGmgnPublicHeaders() {
    return { ...BASE_GMGN_HEADERS };
  }

  getGmgnAuthContext() {
    const raw = this.auth.gmgnAuthorization || '';
    if (!raw) return null;
    try {
      const jwt = raw.replace(/^Bearer\s+/i, '').trim();
      const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
      const d = payload?.data || {};
      if (!d.device_id || !d.client_id) return null;
      // 检查是否过期
      if (payload.exp && Date.now() / 1000 > payload.exp - 30) return null;
      const qs = new URLSearchParams({
        device_id: d.device_id,
        client_id: d.client_id,
        from_app: d.app || 'gmgn',
        app_ver: String(d.client_id).replace(/^gmgn_web_/, ''),
        tz_name: 'Asia/Shanghai',
        tz_offset: '28800',
        app_lang: 'zh-CN',
        os: 'web',
      }).toString();
      const headers = {
        ...BASE_GMGN_HEADERS,
        Authorization: raw.startsWith('Bearer ') ? raw : `Bearer ${raw}`,
        ...(this.auth.gmgnCookie ? { Cookie: this.auth.gmgnCookie } : {}),
      };
      return { qs, headers };
    } catch {
      return null;
    }
  }

  updateThresholds(patch) {
    const next = { ...this.thresholds };
    const numFields = [
      'minMarketCapUsd',
      'maxMarketCapUsd',
      'minAgeDays',
      'minHolders',
      'minVolume24hUsd',
      'minVolume7dUsd',
      'maxCreatorCreatedCount',
      'maxTaxRate',
    ];
    for (const k of numFields) {
      if (patch[k] === null || patch[k] === '') {
        next[k] = null;
      } else if (patch[k] !== undefined) {
        const v = Number(patch[k]);
        if (Number.isFinite(v) && v >= 0) next[k] = v;
      }
    }
    this.thresholds = next;
    this.seedData.thresholds = next;
    if (this.dataFilePath) {
      fs.writeFileSync(this.dataFilePath, JSON.stringify(this.seedData, null, 2), 'utf8');
    }
    return this.thresholds;
  }

  resetThresholds() {
    return this.updateThresholds({ ...DEFAULT_THRESHOLDS });
  }

  async init() {
    this.proxy = await resolveProxy();
    this.proxyChecked = true;
    console.log(`[dual-src] 代理探测结果: ${this.proxy || '直连模式'}`);

    this.refreshDex().catch(() => {});
    setTimeout(() => {
      this.refreshGmgn().catch(() => {});
    }, 500);

    setInterval(() => {
      this.refreshDex().catch(() => {});
    }, this.status.dex.intervalSec * 1000);

    setInterval(() => {
      this.refreshGmgn().catch(() => {});
    }, this.status.gmgn.intervalSec * 1000);

    // 启动 2 秒后自动执行一次全网发现扫描，之后每 15 分钟自动扫描新币
    setTimeout(() => {
      this.scanMarket().catch(() => {});
    }, 2000);

    setInterval(() => {
      this.scanMarket().catch(() => {});
    }, this.status.scan.intervalSec * 1000);
  }

  persistData() {
    if (!this.dataFilePath) return;
    this.seedData.tokens = this.tokens;
    this.seedData.thresholds = this.thresholds;
    try {
      fs.writeFileSync(this.dataFilePath, JSON.stringify(this.seedData, null, 2), 'utf8');
    } catch (e) {
      console.error('[dual-src] 写入 tokens.json 失败:', e.message);
    }
  }

  async scanMarket() {
    if (this.status.scan.scanning) return this.status.scan;
    this.status.scan.scanning = true;
    this.status.scan.error = null;
    this.status.scan.stage = '正在连接 GMGN 全网榜单…';
    const t0 = Date.now();
    try {
      const res = await scanMarketTokens(this.thresholds, (stage) => {
        this.status.scan.stage = stage;
      });

      if (res.okBatches === 0) {
        throw new Error('GMGN 全网榜单暂不可达');
      }

      const byAddr = new Map(this.tokens.map((t) => [t.address, t]));
      let added = 0;

      for (const cand of res.candidates) {
        const existing = byAddr.get(cand.address);
        if (!existing) {
          byAddr.set(cand.address, cand);
          added++;
        } else {
          // 补充老记录缺失的元数据，保留已验证的社交/粉丝数据
          if (!existing.pairId && cand.pairId) existing.pairId = cand.pairId;
          if (!existing.twitter && cand.twitter) existing.twitter = cand.twitter;
          if (!existing.website && cand.website) existing.website = cand.website;
          if (existing.rugRatio == null && cand.rugRatio != null) existing.rugRatio = cand.rugRatio;
          if (!existing.createdDate && cand.createdDate) existing.createdDate = cand.createdDate;
          if (cand.seed) existing.seed = { ...(existing.seed || {}), ...cand.seed };
        }
      }

      // 控制候选池上限 260 个：优先保留非扫描种子币 + 本次新扫描候选 + 其余高活跃币
      const freshAddrSet = new Set(res.candidates.map((c) => c.address));
      let mergedList = [...byAddr.values()];
      if (mergedList.length > 260) {
        mergedList.sort((a, b) => {
          const pa = a.source !== 'market_scan' && a.source !== 'dex_scan' ? 2 : freshAddrSet.has(a.address) ? 1 : 0;
          const pb = b.source !== 'market_scan' && b.source !== 'dex_scan' ? 2 : freshAddrSet.has(b.address) ? 1 : 0;
          if (pa !== pb) return pb - pa;
          const va = Number(this.dexMap.get(a.address)?.volume24h ?? a.seed?.volume24h ?? 0);
          const vb = Number(this.dexMap.get(b.address)?.volume24h ?? b.seed?.volume24h ?? 0);
          return vb - va;
        });
        mergedList = mergedList.slice(0, 260);
      }

      this.tokens = mergedList;
      this.status.dex.total = this.tokens.length;
      this.status.gmgn.total = this.tokens.length;
      this.persistData();

      this.status.scan.stage = `初筛命中 ${res.candidates.length} 币（新增 ${added}），双源补全中…`;
      await Promise.all([this.refreshDex(true), this.refreshGmgn(true)]);

      this.status.scan.ok = true;
      this.status.scan.scannedUnique = res.scannedUnique;
      this.status.scan.matched = res.candidates.length;
      this.status.scan.added = added;
      this.status.scan.ms = Date.now() - t0;
      this.status.scan.updatedAt = new Date().toISOString();
      this.status.scan.stage = null;
      console.log(
        `[dual-src] 全网扫描完成：去重 ${res.scannedUnique} 币，初筛 ${res.candidates.length} 币，新增 ${added} 币，总池 ${this.tokens.length} 币 (${this.status.scan.ms}ms)`
      );
    } catch (e) {
      this.status.scan.ok = false;
      this.status.scan.ms = Date.now() - t0;
      this.status.scan.error = e.message || String(e);
      this.status.scan.stage = null;
      console.error(`[dual-src] 全网扫描失败: ${this.status.scan.error}`);
    } finally {
      this.status.scan.scanning = false;
    }
    return this.status.scan;
  }

  async refreshDex(waitIfBusy = false) {
    if (this.status.dex.syncing) {
      if (!waitIfBusy) return this.status.dex;
      while (this.status.dex.syncing) await sleep(200);
    }
    this.status.dex.syncing = true;
    this.status.dex.total = this.tokens.length;
    const t0 = Date.now();
    try {
      const addrs = this.tokens.map((t) => t.address);
      const addrSet = new Set(addrs);
      const bestByAddr = new Map();
      const wantPairByAddr = new Map(this.tokens.map((t) => [t.address, t.pairId]));

      // DexScreener /latest/dex/tokens 单次响应最多返回 30 个 pairs，
      // 拆成每批 8 个代币并发拉取，彻底避免多池代币导致后端截断漏币
      const batches = [];
      for (let i = 0; i < addrs.length; i += 8) {
        batches.push(addrs.slice(i, i + 8));
      }

      for (let i = 0; i < batches.length; i += 4) {
        const wave = batches.slice(i, i + 4);
        await Promise.all(
          wave.map(async (batch) => {
            try {
              const res = await request(`${DEX_BASE}/latest/dex/tokens/${batch.join(',')}`, {
                timeout: 12000,
                retries: 1,
              });
              if (res.status !== 200) return;
              const json = JSON.parse(res.text);
              const pairs = json.pairs || [];

              const MAIN_QUOTES = new Set(['SOL', 'WSOL', 'USDC', 'USDT', 'USD1']);
              for (const p of pairs) {
                if (p.chainId && p.chainId !== 'solana') continue;
                const addr = p.baseToken?.address;
                if (!addr || !addrSet.has(addr)) continue;
                const wantPair = wantPairByAddr.get(addr);
                const prev = bestByAddr.get(addr);
                const pLiq = Number(p.liquidity?.usd || 0);
                const prevLiq = Number(prev?.liquidity?.usd || 0);
                const pMain = MAIN_QUOTES.has(String(p.quoteToken?.symbol || '').toUpperCase()) && pLiq >= 500;
                const prevMain = prev && MAIN_QUOTES.has(String(prev.quoteToken?.symbol || '').toUpperCase()) && prevLiq >= 500;
                const isExact = wantPair && p.pairAddress === wantPair && pMain;
                const prevExact = prev && wantPair && prev.pairAddress === wantPair && prevMain;
                const pHasChg = p.priceChange && Object.keys(p.priceChange).length > 0;
                const prevHasChg = prev?.priceChange && Object.keys(prev.priceChange).length > 0;

                // 严格优先选 SOL/USDC/USDT/USD1 主流计价池（避免 MET 等非主流计价池导致价格/市值严重失真）
                if (!prev) {
                  bestByAddr.set(addr, p);
                } else if (pMain && !prevMain) {
                  bestByAddr.set(addr, p);
                } else if (!pMain && prevMain) {
                  continue;
                } else if (
                  (pHasChg && !prevHasChg && pLiq >= prevLiq * 0.2) ||
                  (isExact && !prevExact && pHasChg) ||
                  (pLiq > prevLiq && (pHasChg || !prevHasChg))
                ) {
                  bestByAddr.set(addr, p);
                }
              }
            } catch {
              /* ignore single batch error */
            }
          })
        );
      }

      for (const [addr, p] of bestByAddr.entries()) {
        const createdMs = p.pairCreatedAt ? Number(p.pairCreatedAt) : null;
        this.dexMap.set(addr, {
          priceUsd: numOrNull(p.priceUsd),
          marketCap: numOrNull(p.marketCap) ?? numOrNull(p.fdv),
          fdv: numOrNull(p.fdv),
          liquidityUsd: numOrNull(p.liquidity?.usd),
          volume1h: numOrNull(p.volume?.h1),
          volume24h: numOrNull(p.volume?.h24),
          txns24hBuys: numOrNull(p.txns?.h24?.buys),
          txns24hSells: numOrNull(p.txns?.h24?.sells),
          change5m: numOrNull(p.priceChange?.m5),
          change1h: numOrNull(p.priceChange?.h1),
          change6h: numOrNull(p.priceChange?.h6),
          change24h: numOrNull(p.priceChange?.h24),
          pairCreatedAt: createdMs ? new Date(createdMs).toISOString() : null,
          ageDays: createdMs ? Math.max(0, Math.floor((Date.now() - createdMs) / 86400000)) : null,
          dexId: p.dexId || null,
          pairAddress: p.pairAddress || null,
          updatedAt: new Date().toISOString(),
        });
      }

      this.status.dex.ok = bestByAddr.size > 0;
      this.status.dex.hits = bestByAddr.size;
      this.status.dex.ms = Date.now() - t0;
      this.status.dex.updatedAt = new Date().toISOString();
      this.status.dex.error = bestByAddr.size > 0 ? null : '未返回有效交易对数据';
      console.log(`[dual-src] DexScreener 同步完成 ${bestByAddr.size}/${addrs.length} (${this.status.dex.ms}ms)`);
    } catch (e) {
      this.status.dex.ok = false;
      this.status.dex.ms = Date.now() - t0;
      this.status.dex.error = e.message || String(e);
      console.error(`[dual-src] DexScreener 同步失败: ${this.status.dex.error}`);
      // 若开机时代理尚未就绪，失败后自动重新探测本地代理
      if (!this.proxy) {
        resolveProxy()
          .then((p) => {
            if (p) {
              this.proxy = p;
              console.log(`[dual-src] 自动发现晚启动代理: ${p}`);
            }
          })
          .catch(() => {});
      }
    } finally {
      this.status.dex.syncing = false;
    }
    return this.status.dex;
  }

  async gmgnReq(url, opts = {}, tries = 2) {
    let last = null;
    for (let i = 0; i < tries; i++) {
      try {
        const r = await request(url, { ...opts, retries: 0 });
        if (r.status !== 429) return r;
        last = r;
        await sleep(1400 * (i + 1));
      } catch (e) {
        last = { status: 0, text: '', error: e.message };
        await sleep(500 * (i + 1));
      }
    }
    return last;
  }

  async refreshGmgn(waitIfBusy = false) {
    if (this.status.gmgn.syncing) {
      if (!waitIfBusy) return this.status.gmgn;
      while (this.status.gmgn.syncing) await sleep(250);
    }
    this.status.gmgn.syncing = true;
    this.status.gmgn.total = this.tokens.length;
    const t0 = Date.now();
    try {
      const addrs = this.tokens.map((t) => t.address).sort((a, b) => {
        const ga = this.gmgnMap.get(a);
        const gb = this.gmgnMap.get(b);
        const missA = !ga || ga.volume7d == null || ga.buyTax == null || ga.creatorCreatedCount == null ? 0 : 1;
        const missB = !gb || gb.volume7d == null || gb.buyTax == null || gb.creatorCreatedCount == null ? 0 : 1;
        return missA - missB;
      });
      const fresh = new Map();
      for (const a of addrs) {
        const prev = this.gmgnMap.get(a) || {};
        fresh.set(a, { ...prev });
      }

      let statHits = 0;
      let feeHits = 0;
      let visitHits = 0;
      let vol7dHits = 0;
      let lastStatus = null;

      const nowMs = Date.now();
      const fromMs = nowMs - 7 * 86400 * 1000;

      // 公开接口不带短期 JWT，避免 30 分钟过期后影响行情与基础数据
      const gmHeaders = this.getGmgnPublicHeaders();
      const authCtx = this.getGmgnAuthContext();

      // 1) 先批量拉取买卖税率（20 个一批，几秒即可全量就绪并优先覆盖新币）
      for (let i = 0; i < addrs.length; i += 20) {
        const batch = addrs.slice(i, i + 20);
        try {
          const r = await this.gmgnReq(`${GMGN_BASE}/api/v1/token_fee_info_polling`, {
            method: 'POST',
            headers: { ...gmHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chain: 'sol',
              tokens: batch.map((address) => ({ chain: 'sol', address })),
            }),
            timeout: 10000,
          });
          if (r && r.status === 200) {
            const list = JSON.parse(r.text)?.data?.list || [];
            const nowIso = new Date().toISOString();
            for (const it of list) {
              if (!it?.address || !fresh.has(it.address)) continue;
              const row = fresh.get(it.address);
              if (it.total_buy_tax != null) row.buyTax = Number(it.total_buy_tax);
              if (it.total_sell_tax != null) row.sellTax = Number(it.total_sell_tax);
              row.taxAt = nowIso;
              this.gmgnMap.set(it.address, { ...row });
              feeHits++;
            }
          }
        } catch {
          /* ignore */
        }
        if (i + 20 < addrs.length) await sleep(100);
      }

      // 2) 按 8 个并发批拉取：token_stat + search_v3 (浏览人数) + token_candles 1d (周交易额) + token_wallet_tags_stat (聪明钱)
      //    缺数据的新币已排在最前面，且每完成一个币立刻写入 gmgnMap，无需等待整轮 200 币结束
      for (let i = 0; i < addrs.length; i += 8) {
        const chunk = addrs.slice(i, i + 8);
        await Promise.all(
          chunk.map(async (a) => {
            const row = fresh.get(a);
            const [rStat, rSearch, rCandle, rTags] = await Promise.all([
              this.gmgnReq(`${GMGN_BASE}/api/v1/token_stat/sol/${a}`, { headers: gmHeaders, timeout: 10000 }),
              this.gmgnReq(`${GMGN_BASE}/vas/api/v1/search_v3?chain=sol&q=${a}`, { headers: gmHeaders, timeout: 10000 }),
              this.gmgnReq(
                `${GMGN_BASE}/api/v1/token_candles/sol/${a}?resolution=1d&from=${fromMs}&to=${nowMs}&limit=10`,
                { headers: gmHeaders, timeout: 10000 }
              ),
              this.gmgnReq(
                authCtx
                  ? `${GMGN_BASE}/api/v1/token_wallet_tags_stat/sol/${a}?${authCtx.qs}`
                  : `${GMGN_BASE}/api/v1/token_wallet_tags_stat/sol/${a}`,
                { headers: authCtx ? authCtx.headers : gmHeaders, timeout: 10000 }
              ),
            ]);

            if (rStat) lastStatus = rStat.status;
            if (rStat && rStat.status === 200) {
              try {
                const d = JSON.parse(rStat.text)?.data || {};
                if (d.holder_count != null) row.holders = Number(d.holder_count);
                if (d.creator_created_count != null) row.creatorCreatedCount = Number(d.creator_created_count);
                if (d.bot_degen_rate != null) row.botDegenRate = numOrNull(d.bot_degen_rate);
                if (d.top_10_holder_rate != null) row.top10HolderRate = numOrNull(d.top_10_holder_rate);
                if (d.dev_team_hold_rate != null) row.devTeamHoldRate = numOrNull(d.dev_team_hold_rate);
                if (d.creator_hold_rate != null) row.creatorHoldRate = numOrNull(d.creator_hold_rate);
                row.holdersAt = new Date().toISOString();
                statHits++;
              } catch {
                /* ignore */
              }
            }

            if (rSearch && rSearch.status === 200) {
              try {
                const coins = JSON.parse(rSearch.text)?.data?.coins || [];
                const hit = coins.find((c) => c && c.address === a) || coins[0];
                if (hit) {
                  if (hit.visiting_count != null && Number.isFinite(Number(hit.visiting_count))) {
                    row.visitingCount = Number(hit.visiting_count);
                    row.visitingAt = new Date().toISOString();
                    visitHits++;
                  }
                  if (row.holders == null && hit.holder_count != null) {
                    row.holders = Number(hit.holder_count);
                  }
                  if (hit.total_buy_tax != null && row.buyTax == null) {
                    row.buyTax = Number(hit.total_buy_tax);
                  }
                  if (hit.total_sell_tax != null && row.sellTax == null) {
                    row.sellTax = Number(hit.total_sell_tax);
                  }
                }
              } catch {
                /* ignore */
              }
            }

            if (rCandle && rCandle.status === 200) {
              try {
                const list = JSON.parse(rCandle.text)?.data?.list || [];
                if (list.length > 0) {
                  // 取最近 7 根日 K 线汇总周交易额（USD）及 7 日高低点
                  const recent7 = list.slice(-7);
                  const sum7d = recent7.reduce((acc, item) => acc + (Number(item.volume) || 0), 0);
                  if (Number.isFinite(sum7d)) {
                    row.volume7d = Number(sum7d.toFixed(2));
                    row.volume7dAt = new Date().toISOString();
                    vol7dHits++;
                  }
                  const highs = recent7.map((item) => Number(item.high)).filter((n) => Number.isFinite(n) && n > 0);
                  const lows = recent7.map((item) => Number(item.low)).filter((n) => Number.isFinite(n) && n > 0);
                  if (highs.length) row.high7d = Math.max(...highs);
                  if (lows.length) row.low7d = Math.min(...lows);
                }
              } catch {
                /* ignore */
              }
            }

            if (rTags && rTags.status === 200) {
              try {
                const td = JSON.parse(rTags.text)?.data || {};
                const following = numOrNull(td.following_wallets);
                const smart = numOrNull(td.smart_wallets);
                const renowned = numOrNull(td.renowned_wallets);
                const whale = numOrNull(td.whale_wallets);
                row.followingWallets = following;
                row.smartWallets = smart;
                row.renownedWallets = renowned;
                row.whaleWallets = whale;
                // 统一使用公开稳定的全网聪明钱钱包数（免登录）
                row.trackCount = smart;
                row.trackMode = 'smart';
              } catch {
                /* ignore */
              }
            }

            // 单币拉完即刻生效，新币 3~5 秒即可上榜
            this.gmgnMap.set(a, { ...row });
          })
        );
        await sleep(100);
      }

      const anySuccess = statHits > 0 || feeHits > 0 || visitHits > 0 || vol7dHits > 0;
      if (anySuccess) {
        for (const [addr, row] of fresh.entries()) {
          this.gmgnMap.set(addr, row);
        }
        this.saveLiveCache();
      }

      // 3) 若配置了 TwitterAPI Key，异步补齐最新发帖时间（10 分钟缓存）
      if (this.auth.twitterApiKey) {
        this.refreshTwitterLast().catch(() => {});
      }

      this.status.gmgn.ok = anySuccess;
      this.status.gmgn.hits = Math.max(statHits, visitHits, feeHits, vol7dHits);
      this.status.gmgn.ms = Date.now() - t0;
      if (anySuccess) {
        this.status.gmgn.updatedAt = new Date().toISOString();
        this.status.gmgn.error = null;
      } else {
        this.status.gmgn.error = `GMGN 暂不可达（状态 ${lastStatus || '超时'}）`;
      }
      console.log(
        `[dual-src] GMGN 同步完成 stat=${statHits}/${addrs.length} visit=${visitHits}/${addrs.length} vol7d=${vol7dHits}/${addrs.length} fee=${feeHits}/${addrs.length} (${this.status.gmgn.ms}ms)`
      );
    } catch (e) {
      this.status.gmgn.ok = false;
      this.status.gmgn.ms = Date.now() - t0;
      this.status.gmgn.error = e.message || String(e);
      console.error(`[dual-src] GMGN 同步失败: ${this.status.gmgn.error}`);
    } finally {
      this.status.gmgn.syncing = false;
    }
    return this.status.gmgn;
  }

  extractTwitterHandle(url) {
    if (!url) return null;
    const m = String(url).match(/(?:twitter\.com|x\.com)\/([A-Za-z0-9_]{1,30})/i);
    if (!m) return null;
    const h = m[1];
    if (/^(i|home|explore|search|intent|hashtag|communities|share)$/i.test(h)) return null;
    return h;
  }

  async refreshTwitterLast() {
    const key = this.auth.twitterApiKey;
    if (!key) return;
    const now = Date.now();
    const handles = new Set();
    for (const tk of this.tokens) {
      const h = this.extractTwitterHandle(tk.twitter?.url);
      if (!h) continue;
      const cached = this.twitterLastMap.get(h.toLowerCase());
      if (cached && now - cached.fetchedAt < 10 * 60 * 1000) continue;
      handles.add(h);
    }
    const list = [...handles].slice(0, 30);
    for (let i = 0; i < list.length; i += 4) {
      const batch = list.slice(i, i + 4);
      await Promise.all(
        batch.map(async (h) => {
          try {
            const res = await request(
              `https://api.twitterapi.io/twitter/user/last_tweets?userName=${encodeURIComponent(h)}`,
              { headers: { 'X-API-Key': key }, timeout: 10000, retries: 0 }
            );
            if (res.status !== 200) return;
            const json = JSON.parse(res.text);
            const tweets = json?.data?.tweets || json?.tweets || [];
            let latestMs = null;
            for (const tw of tweets) {
              const ts = Date.parse(tw.createdAt || tw.created_at || '');
              if (Number.isFinite(ts) && (latestMs == null || ts > latestMs)) latestMs = ts;
            }
            this.twitterLastMap.set(h.toLowerCase(), {
              lastTweetAt: latestMs ? new Date(latestMs).toISOString() : null,
              fetchedAt: Date.now(),
            });
          } catch {
            /* ignore */
          }
        })
      );
    }
  }

  getSnapshot() {
    const T = this.thresholds;
    const rows = this.tokens.map((tk) => {
      const dex = this.dexMap.get(tk.address) || null;
      const gm = this.gmgnMap.get(tk.address) || null;
      const s = tk.seed || {};

      const priceUsd = dex?.priceUsd ?? s.priceUsd ?? null;
      const marketCap = dex?.marketCap ?? s.marketCap ?? null;
      const liquidityUsd = dex?.liquidityUsd ?? s.liquidityUsd ?? null;
      const volume1h = dex?.volume1h ?? null;
      const volume24h = dex?.volume24h ?? s.volume24h ?? null;
      const volume7d = gm?.volume7d ?? null;
      const change5m = dex?.change5m ?? s.change5m ?? null;
      const change1h = dex?.change1h ?? s.change1h ?? null;
      const change6h = dex?.change6h ?? s.change6h ?? null;
      const change24h = dex?.change24h ?? s.change24h ?? null;

      let ageDays = dex?.ageDays ?? null;
      let createdDate = tk.createdDate;
      if (dex?.pairCreatedAt) {
        createdDate = dex.pairCreatedAt.slice(0, 10);
      } else if (tk.createdDate) {
        const ms = Date.parse(tk.createdDate);
        if (Number.isFinite(ms)) ageDays = Math.max(0, Math.floor((Date.now() - ms) / 86400000));
      }

      const holders = gm?.holders ?? s.holders ?? null;
      const trackCount = gm?.trackCount ?? null;
      const trackMode = gm?.trackMode ?? (process.env.GMGN_COOKIE ? 'following' : 'smart');
      const smartWallets = gm?.smartWallets ?? null;
      const renownedWallets = gm?.renownedWallets ?? null;
      const whaleWallets = gm?.whaleWallets ?? null;
      const twHandle = this.extractTwitterHandle(tk.twitter?.url);
      const twitterLastAt = twHandle ? (this.twitterLastMap.get(twHandle.toLowerCase())?.lastTweetAt ?? null) : null;
      const visitingCount = gm?.visitingCount != null ? gm.visitingCount : null;
      const visitingAt = gm?.visitingAt ?? null;
      const buyTax = gm?.buyTax ?? s.buyTax ?? null;
      const sellTax = gm?.sellTax ?? s.sellTax ?? null;
      const creatorCreatedCount = gm?.creatorCreatedCount ?? s.creatorCreatedCount ?? null;
      const botDegenRate = gm?.botDegenRate ?? s.botDegenRate ?? null;
      const devTeamHoldRate = gm?.devTeamHoldRate ?? tk.devTeamHoldRate ?? 0;

      const isOldCoin = ageDays != null && ageDays >= 30 && holders != null && holders >= 3000;
      const hasWebsite = !!(tk.website && String(tk.website).trim());
      const checks = {
        symbol: isValidSymbol(tk.symbol, T, isOldCoin),
        website: hasWebsite,
        marketCap:
          marketCap != null
            ? (T.minMarketCapUsd == null || marketCap >= T.minMarketCapUsd) &&
              (T.maxMarketCapUsd == null || marketCap <= T.maxMarketCapUsd)
            : null,
        age: ageDays != null ? T.minAgeDays == null || ageDays >= T.minAgeDays : null,
        holders: holders != null ? T.minHolders == null || holders >= T.minHolders : null,
        volume24h: volume24h != null ? T.minVolume24hUsd == null || volume24h >= T.minVolume24hUsd : null,
        volume7d:
          volume7d != null
            ? T.minVolume7dUsd == null ||
              volume7d >= T.minVolume7dUsd ||
              (volume24h != null &&
                volume24h >= 30000 &&
                volume7d >= 40000 &&
                change1h != null &&
                change1h >= 20 &&
                volume24h / (volume7d / 7) >= 1.8)
            : null,
        tax:
          buyTax != null || sellTax != null
            ? T.maxTaxRate == null || Math.max(buyTax || 0, sellTax || 0) <= T.maxTaxRate
            : null,
        dev:
          isOldCoin
            ? true
            : creatorCreatedCount != null
              ? T.maxCreatorCreatedCount == null || creatorCreatedCount <= T.maxCreatorCreatedCount
              : null,
      };

      const activeRules = [
        { enabled: true, ok: checks.symbol },
        { enabled: true, ok: checks.website },
        { enabled: T.minMarketCapUsd != null || T.maxMarketCapUsd != null, ok: checks.marketCap },
        { enabled: T.minAgeDays != null, ok: checks.age },
        { enabled: T.minHolders != null, ok: checks.holders },
        { enabled: T.minVolume24hUsd != null, ok: checks.volume24h },
        { enabled: T.minVolume7dUsd != null, ok: checks.volume7d },
        { enabled: T.maxTaxRate != null, ok: checks.tax },
        { enabled: T.maxCreatorCreatedCount != null, ok: checks.dev },
      ].filter((x) => x.enabled);
      const passCount = activeRules.filter((x) => x.ok === true).length;
      const totalChecks = activeRules.length;
      const allLivePass = totalChecks > 0 && passCount === totalChecks;

      return {
        address: tk.address,
        pairId: dex?.pairAddress || tk.pairId,
        symbol: tk.symbol,
        name: tk.name,
        overall: tk.overall,
        createdDate,
        priceUsd,
        marketCap,
        liquidityUsd,
        volume1h,
        volume24h,
        volume7d,
        high7d: gm?.high7d ?? null,
        low7d: gm?.low7d ?? null,
        top10HolderRate: gm?.top10HolderRate ?? null,
        txns24hBuys: dex?.txns24hBuys ?? null,
        txns24hSells: dex?.txns24hSells ?? null,
        change5m,
        change1h,
        change6h,
        change24h,
        ageDays,
        holders,
        trackCount,
        trackMode,
        smartWallets,
        renownedWallets,
        whaleWallets,
        visitingCount,
        visitingAt,
        buyTax,
        sellTax,
        creatorCreatedCount,
        botDegenRate,
        rugRatio: tk.rugRatio,
        devClosed: tk.devClosed,
        devTeamHoldRate,
        twitter: tk.twitter ? { ...tk.twitter, lastTweetAt: twitterLastAt } : null,
        website: tk.website,
        checks,
        passCount,
        totalChecks,
        allLivePass,
        liveFlags: {
          dex: !!dex,
          gmgn: !!gm && (gm.holders != null || gm.visitingCount != null),
        },
        links: {
          gmgn: `https://gmgn.ai/sol/token/${tk.address}`,
          dex: `https://dexscreener.com/solana/${(dex?.pairAddress || tk.pairId || tk.address).toLowerCase()}`,
          solscan: `https://solscan.io/token/${tk.address}`,
        },
      };
    });

    this.recordBuySignals(rows);

    const passRows = rows.filter((r) => r.allLivePass);
    const sampleRows = passRows.length >= 5 ? passRows : rows.filter((r) => r.change24h != null);
    const with24h = sampleRows.filter((r) => r.change24h != null);
    const with1h = sampleRows.filter((r) => r.change1h != null);
    const up24h = with24h.filter((r) => Number(r.change24h) > 0).length;
    const up1h = with1h.filter((r) => Number(r.change1h) > 0).length;
    const up24hPct = with24h.length ? Math.round((up24h / with24h.length) * 100) : 50;
    const up1hPct = with1h.length ? Math.round((up1h / with1h.length) * 100) : 50;
    const totalVol24h = rows.reduce((s, r) => s + (Number(r.volume24h) || 0), 0);

    let sentimentLevel = 'warm';
    let sentimentIcon = '🌤️';
    let sentimentLabel = '温和 · 择机入场';
    if (
      up24hPct < 35 ||
      (up24hPct < 45 && up1hPct < 30) ||
      (rows.length >= 20 && totalVol24h < 5000000)
    ) {
      sentimentLevel = 'cold';
      sentimentIcon = '❄️';
      sentimentLabel = '冰点 · 暂停开仓';
    } else if (up24hPct >= 60 && up1hPct >= 50 && totalVol24h >= 8000000) {
      sentimentLevel = 'hot';
      sentimentIcon = '🔥';
      sentimentLabel = '火热 · 积极博弈';
    }
    const marketSentiment = {
      level: sentimentLevel,
      icon: sentimentIcon,
      label: sentimentLabel,
      up24hPct,
      up1hPct,
      sampleCount: with24h.length,
      totalVol24h,
      tip: `达标币 24h 上涨占比 ${up24hPct}%（${up24h}/${with24h.length}），1h 上涨占比 ${up1hPct}%，全池 24h 成交 $${(totalVol24h / 10000).toFixed(0)}万`,
    };

    return {
      serverTime: new Date().toISOString(),
      proxy: getProxy() || this.proxy || null,
      proxyChecked: this.proxyChecked,
      auth: this.getAuthStatus(),
      thresholds: this.thresholds,
      sources: this.status,
      marketSentiment,
      signalHistory: this.signalHistory,
      rows,
    };
  }
}
