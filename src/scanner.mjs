/**
 * 全网无漏实时扫描引擎 V3（GMGN 精细市值分段 + DexScreener 多路发现）
 * - 将用户市值区间自动切分为多个子区间（1-5万 / 5-15万 / 15-50万 / 50-200万 等），
 *   每段分别按 volume / swaps / holder_count / visiting_count 拉取 Top 100，彻底消除大币挤占小币。
 * - 同时接入 DexScreener boosts(latest/top) + profiles(latest) + 活跃搜索补充，捕获 GMGN 漏录币。
 * - 不截断潜在达标候选（单次最多保留 200 候选），交由 DexScreener 极速核验 + GMGN 精准补全。
 */
import { request, sleep } from './proxy-fetch.mjs';

const GMGN_BASE = 'https://gmgn.ai';
const DEX_BASE = 'https://api.dexscreener.com';

const GMGN_HEADERS = {
  Referer: 'https://gmgn.ai/',
  Origin: 'https://gmgn.ai',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export function isValidSymbol(symbol, thresholds = {}, isOldCoin = false) {
  if (!symbol || typeof symbol !== 'string') return false;
  const s = symbol.trim();
  if (!s) return false;
  if (thresholds.rejectMixedCase !== false && /[A-Z]/.test(s) && /[a-z]/.test(s)) {
    return false;
  }
  const minLen = thresholds.nameLetterMin ?? 3;
  const maxLen = thresholds.nameLetterMax ?? 8;
  if (/^[A-Za-z]+$/.test(s)) {
    return s.length >= minLen && s.length <= maxLen;
  }
  return isOldCoin && s.length <= maxLen;
}

/**
 * 将用户的市值区间自动切分为多个不重叠子区间，确保每个市值段都能拉满 Top 100 不漏币
 */
function buildMarketCapBuckets(minMc, maxMc) {
  const lo = minMc != null ? Math.max(1000, Math.floor(minMc * 0.6)) : 5000;
  const hi = maxMc != null ? Math.ceil(maxMc * 1.25) : 5000000;
  const cuts = [lo, 50000, 150000, 500000, 1500000, 5000000, 10000000, 30000000, hi]
    .filter((v) => v >= lo && v <= hi)
    .sort((a, b) => a - b);

  const uniq = [];
  for (const v of cuts) {
    if (!uniq.length || v - uniq[uniq.length - 1] >= 10000) uniq.push(v);
  }
  if (uniq[uniq.length - 1] < hi) uniq.push(hi);

  const buckets = [];
  for (let i = 0; i < uniq.length - 1; i++) {
    buckets.push([uniq[i], uniq[i + 1]]);
  }
  return buckets.length ? buckets : [[lo, hi]];
}

function buildGmgnQueries(thresholds) {
  const minHolders = thresholds.minHolders != null ? Math.max(100, Math.floor(thresholds.minHolders * 0.7)) : null;
  const minMc = thresholds.minMarketCapUsd != null ? Math.max(1000, Math.floor(thresholds.minMarketCapUsd * 0.6)) : null;
  const maxMc = thresholds.maxMarketCapUsd != null ? Math.ceil(thresholds.maxMarketCapUsd * 1.25) : null;

  const makeQs = (lo, hi) => {
    const p = new URLSearchParams();
    p.set('direction', 'desc');
    p.set('limit', '100');
    if (lo != null) p.set('min_marketcap', String(lo));
    if (hi != null) p.set('max_marketcap', String(hi));
    if (minHolders != null) p.set('min_holder_count', String(minHolders));
    return p.toString();
  };

  const queries = [];
  // 1) 全区间多维度（24h + 6h + 1h）
  const fullQs = makeQs(minMc, maxMc);
  for (const [period, orderby] of [
    ['24h', 'volume'],
    ['24h', 'swaps'],
    ['24h', 'holder_count'],
    ['24h', 'visiting_count'],
    ['24h', 'liquidity'],
    ['6h', 'volume'],
    ['6h', 'swaps'],
    ['6h', 'visiting_count'],
    ['1h', 'volume'],
    ['1h', 'swaps'],
  ]) {
    queries.push({ period, orderby, qs: fullQs });
  }

  // 2) 精细市值分段专扫（每个子段分别按 volume + holder_count 拉满 100 条）
  const buckets = buildMarketCapBuckets(thresholds.minMarketCapUsd, thresholds.maxMarketCapUsd);
  for (const [bLo, bHi] of buckets) {
    const bQs = makeQs(bLo, bHi);
    queries.push({ period: '24h', orderby: 'volume', qs: bQs });
    queries.push({ period: '24h', orderby: 'holder_count', qs: bQs });
    queries.push({ period: '6h', orderby: 'volume', qs: bQs });
  }

  return queries;
}

async function fetchGmgnRank(period, orderby, qs) {
  const url = `${GMGN_BASE}/defi/quotation/v1/rank/sol/swaps/${period}?orderby=${orderby}&${qs}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await request(url, { headers: GMGN_HEADERS, timeout: 14000, retries: 0 });
      if (res.status === 429) {
        await sleep(1200 * (attempt + 1));
        continue;
      }
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const json = JSON.parse(res.text);
      if (json && json.code !== undefined && json.code !== 0) {
        throw new Error(`GMGN code=${json.code}`);
      }
      return json?.data?.rank || [];
    } catch (e) {
      if (attempt === 1) throw e;
      await sleep(500);
    }
  }
  return [];
}

function mergeRankRecord(prev, curr) {
  if (!prev) return { ...curr };
  const score = (x) => (Number(x.holder_count) || 0) + (Number(x.liquidity) || 0);
  const merged = score(curr) > score(prev) ? { ...prev, ...curr } : { ...curr, ...prev };

  for (const k of ['visiting_count', 'holder_count', 'volume', 'swaps']) {
    const a = numOrNull(prev[k]);
    const b = numOrNull(curr[k]);
    if (a != null && b != null) merged[k] = Math.max(a, b);
    else if (merged[k] == null) merged[k] = a ?? b ?? null;
  }

  for (const k of ['twitter_username', 'website', 'logo', 'pool_address']) {
    if (!merged[k]) merged[k] = prev[k] || curr[k] || null;
  }

  for (const k of ['buy_tax', 'sell_tax']) {
    const a = numOrNull(prev[k]);
    const b = numOrNull(curr[k]);
    if (a != null && b != null) merged[k] = String(Math.max(a, b));
    else if (a != null) merged[k] = String(a);
    else if (b != null) merged[k] = String(b);
  }

  return merged;
}

function buildTwitterObj(rawTw) {
  const tw = rawTw ? String(rawTw).trim() : '';
  if (!tw) return null;
  if (tw.startsWith('http://') || tw.startsWith('https://')) {
    return { url: tw, followers: null };
  }
  const handle = tw.replace(/^@+/, '');
  return { url: `https://x.com/${handle}`, followers: null };
}

function fromGmgnEntry(raw) {
  const createdSec = numOrNull(raw.creation_timestamp) ?? numOrNull(raw.open_timestamp);
  const createdDate = createdSec
    ? new Date(createdSec > 1e12 ? createdSec : createdSec * 1000).toISOString().slice(0, 10)
    : null;
  const twitter = buildTwitterObj(raw.twitter_username);
  const website = raw.website ? String(raw.website).trim() : null;

  let overall = 'pending';
  if (!twitter && !website) overall = 'social_fail';
  else if (twitter && website) overall = 'passed';

  return {
    address: raw.address,
    pairId: raw.pool_address || null,
    symbol: String(raw.symbol || '').trim(),
    name: String(raw.name || raw.symbol || '').trim(),
    overall,
    createdDate,
    rugRatio: numOrNull(raw.rug_ratio),
    devClosed: raw.creator_token_status === 'creator_close' || Number(raw.dev_team_hold_rate) === 0,
    devTeamHoldRate: numOrNull(raw.dev_team_hold_rate) ?? 0,
    twitter,
    website,
    source: 'market_scan',
    seed: {
      priceUsd: numOrNull(raw.price),
      marketCap: numOrNull(raw.market_cap),
      liquidityUsd: numOrNull(raw.liquidity),
      volume24h: numOrNull(raw.volume),
      holders: numOrNull(raw.holder_count),
      visitingCount: numOrNull(raw.visiting_count),
      buyTax: numOrNull(raw.buy_tax),
      sellTax: numOrNull(raw.sell_tax),
      creatorCreatedCount: numOrNull(raw.creator_created_count),
      botDegenRate: numOrNull(raw.bot_degen_rate),
    },
  };
}

/**
 * DexScreener 发现源：拉取 boosts(latest/top) + profiles(latest) 的 Solana 币
 */
async function discoverFromDexScreener(thresholds) {
  const endpoints = [
    `${DEX_BASE}/token-boosts/latest/v1`,
    `${DEX_BASE}/token-boosts/top/v1`,
    `${DEX_BASE}/token-profiles/latest/v1`,
  ];

  const metaByAddr = new Map();
  await Promise.all(
    endpoints.map(async (url) => {
      try {
        const res = await request(url, { timeout: 10000, retries: 1 });
        if (res.status !== 200) return;
        const arr = JSON.parse(res.text);
        if (!Array.isArray(arr)) return;
        for (const item of arr) {
          if (!item || item.chainId !== 'solana' || !item.tokenAddress) continue;
          const prev = metaByAddr.get(item.tokenAddress) || { twitter: null, website: null };
          const links = Array.isArray(item.links) ? item.links : [];
          for (const l of links) {
            if (!l?.url) continue;
            if (l.type === 'twitter' || /x\.com|twitter\.com/i.test(l.url)) {
              if (!prev.twitter) prev.twitter = l.url;
            } else if (!l.type || l.type === 'website') {
              if (!prev.website && /^https?:\/\//i.test(l.url)) prev.website = l.url;
            }
          }
          metaByAddr.set(item.tokenAddress, prev);
        }
      } catch {
        /* ignore single dex discovery failure */
      }
    })
  );

  const addrs = [...metaByAddr.keys()];
  if (!addrs.length) return { scanned: 0, entries: [] };

  const bestPairByAddr = new Map();
  for (let i = 0; i < addrs.length; i += 30) {
    const batch = addrs.slice(i, i + 30);
    try {
      const res = await request(`${DEX_BASE}/latest/dex/tokens/${batch.join(',')}`, { timeout: 12000, retries: 1 });
      if (res.status !== 200) continue;
      const pairs = JSON.parse(res.text)?.pairs || [];
      for (const p of pairs) {
        const a = p.baseToken?.address;
        if (!a || !metaByAddr.has(a)) continue;
        const prev = bestPairByAddr.get(a);
        const liq = Number(p.liquidity?.usd || 0);
        if (!prev || liq > Number(prev.liquidity?.usd || 0)) {
          bestPairByAddr.set(a, p);
        }
      }
    } catch {
      /* ignore */
    }
  }

  const nowMs = Date.now();
  const entries = [];
  for (const [addr, p] of bestPairByAddr.entries()) {
    const sym = String(p.baseToken?.symbol || '').trim();
    if (!sym) continue;

    const createdMs = p.pairCreatedAt ? Number(p.pairCreatedAt) : null;
    const ageDays = createdMs != null ? (nowMs - createdMs) / 86400000 : null;
    const liqUsd = numOrNull(p.liquidity?.usd) || 0;
    const oldCoinSymbolExempt = ageDays != null && ageDays >= 30 && liqUsd >= 50000;
    if (!isValidSymbol(sym, thresholds, oldCoinSymbolExempt)) continue;

    const mc = numOrNull(p.marketCap) ?? numOrNull(p.fdv);
    if (mc != null) {
      if (thresholds.minMarketCapUsd != null && mc < thresholds.minMarketCapUsd * 0.5) continue;
      if (thresholds.maxMarketCapUsd != null && mc > thresholds.maxMarketCapUsd * 1.4) continue;
    }

    if (ageDays != null && thresholds.minAgeDays != null && thresholds.minAgeDays > 0) {
      if (ageDays < Math.max(0, thresholds.minAgeDays - 1)) continue;
    }

    const vol24h = numOrNull(p.volume?.h24);
    if (vol24h != null && thresholds.minVolume24hUsd != null && vol24h < thresholds.minVolume24hUsd * 0.4) {
      continue;
    }

    const meta = metaByAddr.get(addr) || {};
    const infoSocials = p.info?.socials || [];
    const infoWebs = p.info?.websites || [];
    const twUrl = meta.twitter || infoSocials.find((s) => s.type === 'twitter')?.url || null;
    const webUrl = meta.website || infoWebs[0]?.url || null;

    const twitter = buildTwitterObj(twUrl);
    if (thresholds.requireTwitter && !twitter) continue;
    if (!webUrl || !String(webUrl).trim()) continue;

    let overall = 'pending';
    if (!twitter && !webUrl) overall = 'social_fail';
    else if (twitter && webUrl) overall = 'passed';

    entries.push({
      address: addr,
      pairId: p.pairAddress || null,
      symbol: sym,
      name: String(p.baseToken?.name || sym).trim(),
      overall,
      createdDate: createdMs ? new Date(createdMs).toISOString().slice(0, 10) : null,
      rugRatio: null,
      devClosed: false,
      devTeamHoldRate: 0,
      twitter,
      website: webUrl,
      source: 'dex_scan',
      seed: {
        priceUsd: numOrNull(p.priceUsd),
        marketCap: mc,
        liquidityUsd: numOrNull(p.liquidity?.usd),
        volume24h: vol24h,
      },
    });
  }

  return { scanned: addrs.length, entries };
}

/**
 * 执行一次全网精细分段扫描（GMGN 多段全扫 + DexScreener 发现源）
 */
export async function scanMarketTokens(thresholds, onProgress = () => {}) {
  const gmgnQueries = buildGmgnQueries(thresholds);
  const byAddr = new Map();
  let doneCount = 0;
  let okBatches = 0;

  const dexPromise = discoverFromDexScreener(thresholds);

  // 每批 4 个并发拉取 GMGN 分段榜单，兼顾覆盖率与速度
  for (let i = 0; i < gmgnQueries.length; i += 4) {
    const chunk = gmgnQueries.slice(i, i + 4);
    await Promise.all(
      chunk.map(async (c) => {
        try {
          const rows = await fetchGmgnRank(c.period, c.orderby, c.qs);
          okBatches++;
          for (const r of rows) {
            if (!r || !r.address) continue;
            byAddr.set(r.address, mergeRankRecord(byAddr.get(r.address), r));
          }
        } catch (e) {
          console.warn(`[scanner] GMGN 榜单 ${c.period}/${c.orderby} 失败: ${e.message}`);
        } finally {
          doneCount++;
          onProgress(`全网分段扫描 ${doneCount}/${gmgnQueries.length}（已去重 ${byAddr.size}）`);
        }
      })
    );
    if (i + 4 < gmgnQueries.length) await sleep(150);
  }

  const dexRes = await dexPromise;
  const rawList = [...byAddr.values()];
  const nowSec = Date.now() / 1000;

  const gmgnCandidates = rawList
    .filter((r) => {
      if (!r.symbol || !String(r.symbol).trim()) return false;
      if (Number(r.is_honeypot) === 1) return false;

      const holders = numOrNull(r.holder_count);
      const createdSec = numOrNull(r.creation_timestamp) ?? numOrNull(r.open_timestamp);
      const sec = createdSec != null ? (createdSec > 1e12 ? createdSec / 1000 : createdSec) : null;
      const ageDays = sec != null ? (nowSec - sec) / 86400 : null;
      const oldCoinExempt = ageDays != null && ageDays >= 30 && holders != null && holders >= 3000;

      if (!isValidSymbol(r.symbol, thresholds, oldCoinExempt)) return false;

      const mc = numOrNull(r.market_cap);
      if (mc != null) {
        if (thresholds.minMarketCapUsd != null && mc < thresholds.minMarketCapUsd * 0.5) return false;
        if (thresholds.maxMarketCapUsd != null && mc > thresholds.maxMarketCapUsd * 1.4) return false;
      }

      if (holders != null && thresholds.minHolders != null && holders < thresholds.minHolders * 0.7) {
        return false;
      }

      if (ageDays != null && thresholds.minAgeDays != null && thresholds.minAgeDays > 0) {
        if (ageDays < Math.max(0, thresholds.minAgeDays - 1)) return false;
      }

      if (thresholds.requireTwitter && !r.twitter_username) return false;
      if (!r.website || !String(r.website).trim()) return false;
      return true;
    })
    .map(fromGmgnEntry);

  const mergedMap = new Map();
  for (const c of gmgnCandidates) mergedMap.set(c.address, c);
  for (const d of dexRes.entries) {
    if (!mergedMap.has(d.address)) {
      mergedMap.set(d.address, d);
    } else {
      const ex = mergedMap.get(d.address);
      if (!ex.twitter && d.twitter) ex.twitter = d.twitter;
      if (!ex.website && d.website) ex.website = d.website;
    }
  }

  const allCandidates = [...mergedMap.values()];
  allCandidates.sort((a, b) => (Number(b.seed?.volume24h) || 0) - (Number(a.seed?.volume24h) || 0));
  const selected = allCandidates.slice(0, 200);

  return {
    okBatches: okBatches + (dexRes.scanned > 0 ? 1 : 0),
    totalBatches: gmgnQueries.length + 1,
    scannedUnique: byAddr.size + dexRes.scanned,
    dexDiscovered: dexRes.entries.length,
    candidates: selected,
  };
}
