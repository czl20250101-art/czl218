/**
 * 云端定时巡检与微信买点推送脚本（适配 GitHub Actions 0 元 24 小时运行）
 *
 * 用法：
 *   node cloud-monitor.mjs           # 执行一次全网扫描，命中「底部放量 / 洗盘重启」即推送微信
 *   node cloud-monitor.mjs --dry-run # 仅扫描打印结果，不发微信
 *   node cloud-monitor.mjs --test    # 发送一条测试微信消息，验证 PushPlus / Server酱 配置
 *
 * 环境变量（二选一，推荐 PushPlus）：
 *   PUSHPLUS_TOKEN   PushPlus 微信推送 Token（https://www.pushplus.plus/）
 *   SERVERCHAN_KEY   Server酱 SendKey（https://sct.ftqq.com/）
 *   ALERT_COOLDOWN_MIN 同币同信号冷却分钟数，默认 60 分钟
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { request, setProxy, sleep } from './src/proxy-fetch.mjs';
import { resolveProxy, DEFAULT_THRESHOLDS } from './src/sources.mjs';
import { scanMarketTokens, isValidSymbol } from './src/scanner.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(ROOT, 'data', 'tokens.json');
const STATE_FILE = path.join(ROOT, 'data', 'cloud-alert-state.json');

const DEX_BASE = 'https://api.dexscreener.com';
const GMGN_BASE = 'https://gmgn.ai';
const GMGN_HEADERS = {
  Referer: 'https://gmgn.ai/',
  Origin: 'https://gmgn.ai',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

const args = new Set(process.argv.slice(2));
const IS_TEST = args.has('--test');
const IS_DRY = args.has('--dry-run');
const COOLDOWN_MS = Math.max(5, Number(process.env.ALERT_COOLDOWN_MIN || 60)) * 60 * 1000;

const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function fmtWan(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  return `$${(Number(v) / 10000).toFixed(2)}万`;
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
    }
  } catch {
    /* ignore */
  }
  return {};
}

function saveState(state) {
  try {
    // 只保留 24 小时内的冷却记录，防止文件膨胀
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const pruned = {};
    for (const [k, v] of Object.entries(state)) {
      if (v && Number(v.at) > cutoff) pruned[k] = v;
    }
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(pruned, null, 2), 'utf8');
  } catch (e) {
    console.error('[cloud] 保存冷却状态失败:', e.message);
  }
}

async function sendWeChat(title, markdown) {
  const pushplus = (process.env.PUSHPLUS_TOKEN || '').trim();
  const serverchan = (process.env.SERVERCHAN_KEY || '').trim();

  if (!pushplus && !serverchan) {
    console.warn('[cloud] 未配置 PUSHPLUS_TOKEN 或 SERVERCHAN_KEY，跳过微信发送。');
    console.log('--- 推送预览 ---\n' + title + '\n' + markdown + '\n----------------');
    return false;
  }

  let sent = false;

  if (pushplus) {
    const res = await fetch('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: pushplus,
        title,
        content: markdown,
        template: 'markdown',
      }),
    });
    const text = await res.text();
    console.log(`[cloud] PushPlus 响应 (${res.status}): ${text.slice(0, 200)}`);
    if (res.ok && text.includes('"code":200')) sent = true;
  }

  if (serverchan) {
    const body = new URLSearchParams({ title, desp: markdown }).toString();
    const res = await fetch(`https://sctapi.ftqq.com/${encodeURIComponent(serverchan)}.send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const text = await res.text();
    console.log(`[cloud] Server酱 响应 (${res.status}): ${text.slice(0, 200)}`);
    if (res.ok && text.includes('"code":0')) sent = true;
  }

  return sent;
}

async function fetchDexBatch(addrs) {
  const map = new Map();
  for (let i = 0; i < addrs.length; i += 8) {
    const batch = addrs.slice(i, i + 8);
    try {
      const res = await request(`${DEX_BASE}/latest/dex/tokens/${batch.join(',')}`, { timeout: 12000, retries: 1 });
      if (res.status !== 200) continue;
      const pairs = JSON.parse(res.text)?.pairs || [];
      const MAIN_QUOTES = new Set(['SOL', 'WSOL', 'USDC', 'USDT', 'USD1']);
      for (const p of pairs) {
        if (p.chainId && p.chainId !== 'solana') continue;
        const a = p.baseToken?.address;
        if (!a) continue;
        const prev = map.get(a);
        const liq = Number(p.liquidity?.usd || 0);
        const prevLiq = Number(prev?.liquidity?.usd || 0);
        const pMain = MAIN_QUOTES.has(String(p.quoteToken?.symbol || '').toUpperCase()) && liq >= 500;
        const prevMain = prev && MAIN_QUOTES.has(String(prev.quoteToken?.symbol || '').toUpperCase()) && prevLiq >= 500;
        const hasChg = p.priceChange && Object.keys(p.priceChange).length > 0;
        const prevHasChg = prev?.priceChange && Object.keys(prev.priceChange).length > 0;
        if (!prev || (pMain && !prevMain)) {
          map.set(a, p);
        } else if (!pMain && prevMain) {
          continue;
        } else if ((hasChg && !prevHasChg && liq >= prevLiq * 0.2) || (liq > prevLiq && (hasChg || !prevHasChg))) {
          map.set(a, p);
        }
      }
    } catch {
      /* ignore */
    }
  }
  return map;
}

async function enrichGmgn(addrs) {
  const map = new Map();
  for (const a of addrs) map.set(a, {});

  // 1) 批量拉取税率
  for (let i = 0; i < addrs.length; i += 20) {
    const batch = addrs.slice(i, i + 20);
    try {
      const r = await request(`${GMGN_BASE}/api/v1/token_fee_info_polling`, {
        method: 'POST',
        headers: { ...GMGN_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ chain: 'sol', tokens: batch.map((address) => ({ chain: 'sol', address })) }),
        timeout: 10000,
        retries: 1,
      });
      if (r.status === 200) {
        const list = JSON.parse(r.text)?.data?.list || [];
        for (const it of list) {
          if (!it?.address || !map.has(it.address)) continue;
          const row = map.get(it.address);
          if (it.total_buy_tax != null) row.buyTax = Number(it.total_buy_tax);
          if (it.total_sell_tax != null) row.sellTax = Number(it.total_sell_tax);
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 2) 并发补全 token_stat + 1d K 线（周成交）+ 聪明钱 + 浏览人数
  const nowMs = Date.now();
  const fromMs = nowMs - 7 * 86400 * 1000;
  for (let i = 0; i < addrs.length; i += 8) {
    const chunk = addrs.slice(i, i + 8);
    await Promise.all(
      chunk.map(async (a) => {
        const row = map.get(a);
        const [rStat, rCandle, rTags, rSearch] = await Promise.all([
          request(`${GMGN_BASE}/api/v1/token_stat/sol/${a}`, { headers: GMGN_HEADERS, timeout: 10000, retries: 1 }).catch(() => null),
          request(`${GMGN_BASE}/api/v1/token_candles/sol/${a}?resolution=1d&from=${fromMs}&to=${nowMs}&limit=10`, { headers: GMGN_HEADERS, timeout: 10000, retries: 1 }).catch(() => null),
          request(`${GMGN_BASE}/api/v1/token_wallet_tags_stat/sol/${a}`, { headers: GMGN_HEADERS, timeout: 10000, retries: 1 }).catch(() => null),
          request(`${GMGN_BASE}/vas/api/v1/search_v3?chain=sol&q=${a}`, { headers: GMGN_HEADERS, timeout: 10000, retries: 1 }).catch(() => null),
        ]);

        if (rStat?.status === 200) {
          try {
            const d = JSON.parse(rStat.text)?.data || {};
            if (d.holder_count != null) row.holders = Number(d.holder_count);
            if (d.creator_created_count != null) row.creatorCreatedCount = Number(d.creator_created_count);
            if (d.top_10_holder_rate != null) row.top10HolderRate = numOrNull(d.top_10_holder_rate);
          } catch {}
        }
        if (rCandle?.status === 200) {
          try {
            const list = JSON.parse(rCandle.text)?.data?.list || [];
            if (list.length) {
              const recent7 = list.slice(-7);
              const sum7d = recent7.reduce((acc, it) => acc + (Number(it.volume) || 0), 0);
              if (Number.isFinite(sum7d)) row.volume7d = Number(sum7d.toFixed(2));
            }
          } catch {}
        }
        if (rTags?.status === 200) {
          try {
            const td = JSON.parse(rTags.text)?.data || {};
            row.smartWallets = numOrNull(td.smart_wallets);
          } catch {}
        }
        if (rSearch?.status === 200) {
          try {
            const coins = JSON.parse(rSearch.text)?.data?.coins || [];
            const hit = coins.find((c) => c && c.address === a) || coins[0];
            if (hit?.visiting_count != null) row.visitingCount = Number(hit.visiting_count);
          } catch {}
        }
      })
    );
    if (i + 8 < addrs.length) await sleep(120);
  }
  return map;
}

function evaluateBuySignal(r, T) {
  const isOldCoin = r.ageDays != null && r.ageDays >= 30 && r.holders != null && r.holders >= 3000;
  const checks = {
    symbol: isValidSymbol(r.symbol, T, isOldCoin),
    website: !!(r.website && String(r.website).trim()),
    marketCap:
      r.marketCap != null
        ? (T.minMarketCapUsd == null || r.marketCap >= T.minMarketCapUsd) &&
          (T.maxMarketCapUsd == null || r.marketCap <= T.maxMarketCapUsd)
        : null,
    age: r.ageDays != null ? T.minAgeDays == null || r.ageDays >= T.minAgeDays : null,
    holders: r.holders != null ? T.minHolders == null || r.holders >= T.minHolders : null,
    volume24h: r.volume24h != null ? T.minVolume24hUsd == null || r.volume24h >= T.minVolume24hUsd : null,
    volume7d:
      r.volume7d != null
        ? T.minVolume7dUsd == null ||
          r.volume7d >= T.minVolume7dUsd ||
          (r.volume24h != null &&
            r.volume24h >= 30000 &&
            r.volume7d >= 40000 &&
            r.change1h != null &&
            r.change1h >= 20 &&
            r.volume24h / (r.volume7d / 7) >= 1.8)
        : null,
    tax:
      r.buyTax != null || r.sellTax != null
        ? T.maxTaxRate == null || Math.max(r.buyTax || 0, r.sellTax || 0) <= T.maxTaxRate
        : null,
    dev:
      isOldCoin
        ? true
        : r.creatorCreatedCount != null
          ? T.maxCreatorCreatedCount == null || r.creatorCreatedCount <= T.maxCreatorCreatedCount
          : null,
  };

  const active = [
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

  const allPass = active.length > 0 && active.every((x) => x.ok === true);
  if (!allPass) return null;

  const turnoverRate = r.marketCap > 0 && r.volume24h != null ? (r.volume24h / r.marketCap) * 100 : null;
  const volumeRatio = r.volume7d > 0 && r.volume24h != null ? r.volume24h / (r.volume7d / 7) : null;
  const hasLive1hVol = r.volume1h != null && r.volume24h > 0 && r.volume1h >= (r.volume24h / 24) * 1.5;
  const c1h = r.change1h;
  const c6h = r.change6h;
  const c24h = r.change24h;

  // 排除放量阴跌
  if ((turnoverRate >= 35 && c24h <= -5 && c1h < 0) || (c24h <= -20 && volumeRatio >= 1.5)) return null;
  if (!hasLive1hVol) return null;
  const isOverheated = (c24h != null && c24h >= 100) || (c1h != null && c1h >= 35);

  if (
    !isOverheated &&
    volumeRatio != null &&
    volumeRatio >= 1.8 &&
    turnoverRate != null &&
    turnoverRate >= 15 &&
    c1h != null &&
    c1h >= 3 &&
    c6h != null &&
    c6h > 0 &&
    (c24h == null || (c24h >= 0 && c24h <= 50))
  ) {
    return { label: '底部放量', icon: '🔥', turnoverRate, volumeRatio, watchOnly: false };
  }

  if (
    !isOverheated &&
    turnoverRate != null &&
    turnoverRate >= 40 &&
    c1h != null &&
    c1h >= 3 &&
    c6h != null &&
    c6h > 0 &&
    (c24h == null || c24h >= -15) &&
    (r.smartWallets || 0) >= 50
  ) {
    return { label: '洗盘重启', icon: '🚀', turnoverRate, volumeRatio, watchOnly: false };
  }

  if (
    c1h != null &&
    c1h >= 20 &&
    volumeRatio != null &&
    volumeRatio >= 1.8 &&
    turnoverRate != null &&
    turnoverRate >= 5 &&
    (c24h == null || c24h <= 120)
  ) {
    return { label: '异动起爆', icon: '⚡', turnoverRate, volumeRatio, watchOnly: true };
  }

  return null;
}

async function main() {
  if (IS_TEST) {
    const nowStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const md = [
      `### 🔔 Solana 买点云端提醒测试成功`,
      `- **触发时间**：${nowStr} (北京时间)`,
      `- **示例信号**：🔥 底部放量 · \`TEST\``,
      `- **市值 / 1h / 量比 / 换手**：$44.8万 · +23.7% · 2.70x · 17.1%`,
      `- 电脑关机期间，GitHub Actions 将每 10 分钟自动巡检全网并推送符合买入信号的代币。`,
    ].join('\n');
    const ok = await sendWeChat('🔔 Solana 买点云端微信提醒测试', md);
    process.exit(ok ? 0 : 1);
  }

  // 云端直连；若在本机运行则自动探测本地代理
  if (!process.env.GITHUB_ACTIONS) {
    const p = await resolveProxy();
    console.log(`[cloud] 本地模式代理: ${p || '直连'}`);
  } else {
    setProxy(null);
    console.log('[cloud] GitHub Actions 云端直连模式');
  }

  const seed = fs.existsSync(DATA_FILE) ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) : { tokens: [], thresholds: {} };
  const T = { ...DEFAULT_THRESHOLDS, ...(seed.thresholds || {}) };
  console.log(`[cloud] 当前筛选阈值: 市值 ${fmtWan(T.minMarketCapUsd)}~${fmtWan(T.maxMarketCapUsd)} | 天数>=${T.minAgeDays} | 持币>=${T.minHolders} | 24h>=${fmtWan(T.minVolume24hUsd)} | 周>=${fmtWan(T.minVolume7dUsd)} | 税<=${(T.maxTaxRate * 100).toFixed(2)}% | 发币<=${T.maxCreatorCreatedCount}`);

  const scan = await scanMarketTokens(T);
  const byAddr = new Map();
  for (const t of seed.tokens || []) byAddr.set(t.address, t);
  for (const c of scan.candidates || []) {
    if (!byAddr.has(c.address)) byAddr.set(c.address, c);
  }

  const allTokens = [...byAddr.values()];
  console.log(`[cloud] 全网初筛候选 ${scan.candidates.length} 个，合并池共 ${allTokens.length} 个`);

  // 先用 DexScreener 极速筛选出市值/24h成交/天数/涨跌可能触发买点的子集，大幅提速并减少 GMGN 请求
  const dexMap = await fetchDexBatch(allTokens.map((t) => t.address));
  const shortlist = [];
  const nowMs = Date.now();
  for (const tk of allTokens) {
    const p = dexMap.get(tk.address);
    if (!p) continue;
    const mc = numOrNull(p.marketCap) ?? numOrNull(p.fdv);
    const vol24h = numOrNull(p.volume?.h24);
    const createdMs = p.pairCreatedAt ? Number(p.pairCreatedAt) : tk.createdDate ? Date.parse(tk.createdDate) : null;
    const ageDays = createdMs ? Math.max(0, Math.floor((nowMs - createdMs) / 86400000)) : null;
    if (T.minMarketCapUsd != null && (mc == null || mc < T.minMarketCapUsd)) continue;
    if (T.maxMarketCapUsd != null && (mc == null || mc > T.maxMarketCapUsd)) continue;
    if (T.minVolume24hUsd != null && (vol24h == null || vol24h < T.minVolume24hUsd)) continue;
    if (T.minAgeDays != null && (ageDays == null || ageDays < T.minAgeDays)) continue;
    shortlist.push({ tk, p, mc, vol24h, ageDays });
  }

  console.log(`[cloud] DexScreener 初筛通过 ${shortlist.length} 个，正在拉取 GMGN 深度指标…`);
  const gmgnMap = await enrichGmgn(shortlist.map((x) => x.tk.address));

  const state = loadState();
  const now = Date.now();
  const toNotify = [];
  let passTotal = 0;

  for (const { tk, p, mc, vol24h, ageDays } of shortlist) {
    const gm = gmgnMap.get(tk.address) || {};
    const row = {
      address: tk.address,
      symbol: tk.symbol,
      name: tk.name,
      website: tk.website || null,
      marketCap: mc,
      volume1h: numOrNull(p.volume?.h1),
      volume24h: vol24h,
      volume7d: gm.volume7d ?? null,
      ageDays,
      holders: gm.holders ?? tk.seed?.holders ?? null,
      buyTax: gm.buyTax ?? null,
      sellTax: gm.sellTax ?? null,
      creatorCreatedCount: gm.creatorCreatedCount ?? null,
      smartWallets: gm.smartWallets ?? null,
      visitingCount: gm.visitingCount ?? null,
      top10HolderRate: gm.top10HolderRate ?? null,
      change1h: numOrNull(p.priceChange?.h1),
      change6h: numOrNull(p.priceChange?.h6),
      change24h: numOrNull(p.priceChange?.h24),
      pairId: p.pairAddress || tk.pairId || tk.address,
    };

    const sig = evaluateBuySignal(row, T);
    if (!sig) continue;
    passTotal++;

    const prev = state[row.address];
    if (prev && prev.label === sig.label && now - Number(prev.at) < COOLDOWN_MS) {
      console.log(`[cloud] 冷却中跳过: ${row.symbol} (${sig.label})`);
      continue;
    }

    toNotify.push({ row, sig });
  }

  console.log(`[cloud] 本轮命中买点信号 ${passTotal} 个，待推送 ${toNotify.length} 个`);
  if (!toNotify.length) return;

  const bjTime = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
  const title =
    toNotify.length === 1
      ? `${toNotify[0].sig.icon} ${toNotify[0].sig.watchOnly ? '异动加自选' : toNotify[0].sig.label}：${toNotify[0].row.symbol} (${fmtWan(toNotify[0].row.marketCap)})`
      : `🔔 Solana 发现 ${toNotify.length} 个买点/异动信号 (${toNotify.map((x) => x.row.symbol).join(', ')})`;

  const blocks = toNotify.map(({ row, sig }) => {
    const c1 = row.change1h != null ? `${row.change1h > 0 ? '+' : ''}${row.change1h.toFixed(1)}%` : '—';
    const c6 = row.change6h != null ? `${row.change6h > 0 ? '+' : ''}${row.change6h.toFixed(1)}%` : '—';
    const c24 = row.change24h != null ? `${row.change24h > 0 ? '+' : ''}${row.change24h.toFixed(1)}%` : '—';
    const top10 = row.top10HolderRate != null ? `${(row.top10HolderRate * 100).toFixed(1)}%` : '—';
    const hint = sig.watchOnly
      ? `- **操作建议**：首波大阳线异动，建议**先加自选观察**，等回踩企稳或放量确认再出手（自动交易不追高）`
      : null;
    return [
      `### ${sig.icon} ${row.symbol}（${sig.watchOnly ? '异动起爆 · 加自选' : sig.label}）`,
      hint,
      `- **市值**：${fmtWan(row.marketCap)} ｜ **发布**：${row.ageDays} 天 ｜ **持币**：${row.holders}`,
      `- **涨跌**：1h **${c1}** ｜ 6h ${c6} ｜ 24h ${c24}`,
      `- **量能**：换手 **${sig.turnoverRate.toFixed(1)}%** ｜ 量比 **${sig.volumeRatio.toFixed(2)}x**`,
      `- **成交**：1h ${fmtWan(row.volume1h)} ｜ 24h ${fmtWan(row.volume24h)} ｜ 周成交 ${fmtWan(row.volume7d)}`,
      `- **筹码**：聪明钱 ${row.smartWallets ?? '—'} ｜ 浏览 ${row.visitingCount ?? '—'} 人 ｜ Top10 ${top10} ｜ 发币 ${row.creatorCreatedCount}`,
      `- **合约**：\`${row.address}\``,
      `- **直达**：[打开 GMGN](https://gmgn.ai/sol/token/${row.address}) ｜ [打开 DexScreener](https://dexscreener.com/solana/${String(row.pairId).toLowerCase()})`,
    ]
      .filter(Boolean)
      .join('\n');
  });

  const md = `> 巡检时间：${bjTime}（北京时间）\n\n` + blocks.join('\n\n---\n\n');

  if (IS_DRY) {
    console.log('--- DRY RUN 推送预览 ---\n' + title + '\n' + md);
    return;
  }

  const ok = await sendWeChat(title, md);
  if (ok) {
    for (const { row, sig } of toNotify) {
      state[row.address] = { label: sig.label, at: now };
    }
    saveState(state);
  }
}

main().catch((e) => {
  console.error('[cloud] 运行异常:', e);
  process.exit(1);
});
