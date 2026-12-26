/**
 * Solana 自动交易引擎（默认安全模拟盘 Paper Trading + 实盘 Jupiter 接口架构）
 *
 * 安全原则：
 * - 默认 mode = 'paper'（0 风险模拟盘，真实扣除 3% 综合滑点与税费）
 * - 私钥与微信 Key 仅从本机 .env 读取（已加入 .gitignore，绝不上传 GitHub）
 * - 内置单笔上限、最大持仓数、24h 防重复买、流动性/Top10 二次风控、日亏熔断、分批止盈+保本移动止损
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_TRADER_CONFIG = {
  enabled: true,
  mode: 'paper', // 'paper' | 'live'
  initialBalanceUsd: 500,
  orderSizeUsd: 100,
  maxPositions: 3,
  minLiquidityUsd: 50000,
  maxTop10Rate: 0.25,
  frictionPct: 3.0, // 模拟盘综合来回摩擦（买 1.5% + 卖 1.5%）
  stopLossPct: 15, // 硬止损 -15%
  tp1Pct: 40, // 第一止盈 +40% 卖出一半并上移止损到成本价
  trailingStopPct: 18, // 剩余仓位自最高点回撤 -18% 清仓
  maxHoldHours: 8, // 死水横盘超时平仓（小时）
  dailyMaxLossUsd: 60, // 当日最大亏损熔断（USD）
  cooldownHours: 24, // 同币防重复买入冷却（小时）
  pauseOnCold: true, // 市场情绪冰点时自动暂停新开仓（已有持仓止损止盈照常执行）
  pullbackWatchHours: 6, // 异动起爆后自动盯盘回踩时长（小时）
};

export function loadLocalEnv(rootDir) {
  const envPath = path.join(rootDir, '.env');
  const out = {};
  try {
    if (!fs.existsSync(envPath)) return out;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (k) out[k] = v;
    }
  } catch {
    /* ignore */
  }
  return out;
}

function todayStrBj() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function fmtWan(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  return `$${(Number(v) / 10000).toFixed(2)}万`;
}

export class AutoTrader {
  constructor(rootDir, stateFilePath) {
    this.rootDir = rootDir;
    this.stateFilePath = stateFilePath;
    this.localEnv = loadLocalEnv(rootDir);
    this.state = this.createFreshState(DEFAULT_TRADER_CONFIG);
    this.loadState();
  }

  createFreshState(cfg = DEFAULT_TRADER_CONFIG) {
    const c = { ...DEFAULT_TRADER_CONFIG, ...cfg };
    return {
      config: c,
      cashUsd: c.initialBalanceUsd,
      positions: [], // 持仓列表
      trades: [], // 成交历史（倒序，最多保留 100 条）
      surgeWatchlist: [], // 异动起爆后 6h 回踩观察池
      cooldownMap: {}, // address -> lastBuyMs
      dailyLoss: { date: todayStrBj(), realizedPnlUsd: 0, halted: false },
      stats: { totalClosed: 0, wins: 0, losses: 0, realizedPnlUsd: 0 },
      lastSentiment: null,
      updatedAt: new Date().toISOString(),
    };
  }

  loadState() {
    try {
      if (!fs.existsSync(this.stateFilePath)) {
        this.saveState();
        return;
      }
      const saved = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
      if (saved && saved.config) {
        this.state = {
          ...this.createFreshState(saved.config),
          ...saved,
          surgeWatchlist: Array.isArray(saved.surgeWatchlist) ? saved.surgeWatchlist : [],
          config: { ...DEFAULT_TRADER_CONFIG, ...saved.config },
        };
      }
    } catch {
      this.state = this.createFreshState(DEFAULT_TRADER_CONFIG);
    }
  }

  saveState() {
    try {
      this.state.updatedAt = new Date().toISOString();
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      fs.writeFileSync(this.stateFilePath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch (e) {
      console.error('[trader] 保存交易状态失败:', e.message);
    }
  }

  hasLiveKey() {
    this.localEnv = loadLocalEnv(this.rootDir);
    return !!(this.localEnv.SOL_PRIVATE_KEY || process.env.SOL_PRIVATE_KEY);
  }

  getServerChanKey() {
    return (this.localEnv.SERVERCHAN_KEY || process.env.SERVERCHAN_KEY || '').trim();
  }

  async notifyWeChat(title, markdown) {
    const key = this.getServerChanKey();
    if (!key) return;
    try {
      const body = new URLSearchParams({ title, desp: markdown }).toString();
      await fetch(`https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    } catch {
      /* ignore notify error */
    }
  }

  updateConfig(patch = {}) {
    const c = { ...this.state.config };
    if (patch.enabled !== undefined) c.enabled = Boolean(patch.enabled);
    if (patch.pauseOnCold !== undefined) c.pauseOnCold = Boolean(patch.pauseOnCold);
    if (patch.mode === 'paper' || patch.mode === 'live') {
      if (patch.mode === 'live' && !this.hasLiveKey()) {
        throw new Error('未检测到本地 .env 中的 SOL_PRIVATE_KEY，无法切换实盘模式');
      }
      c.mode = patch.mode;
    }
    const numKeys = [
      'initialBalanceUsd',
      'orderSizeUsd',
      'maxPositions',
      'minLiquidityUsd',
      'maxTop10Rate',
      'frictionPct',
      'stopLossPct',
      'tp1Pct',
      'trailingStopPct',
      'maxHoldHours',
      'dailyMaxLossUsd',
      'cooldownHours',
    ];
    for (const k of numKeys) {
      if (patch[k] !== undefined && patch[k] !== '' && patch[k] !== null) {
        const v = Number(patch[k]);
        if (Number.isFinite(v) && v >= 0) c[k] = v;
      }
    }
    this.state.config = c;
    this.saveState();
    return this.getPublicState();
  }

  resetPaper(initialBalanceUsd) {
    const nextCfg = {
      ...this.state.config,
      mode: 'paper',
      ...(initialBalanceUsd != null && Number(initialBalanceUsd) > 0
        ? { initialBalanceUsd: Number(initialBalanceUsd) }
        : {}),
    };
    this.state = this.createFreshState(nextCfg);
    this.saveState();
    return this.getPublicState();
  }

  detectSurgeSignal(r) {
    if (!r.allLivePass || !r.priceUsd || r.priceUsd <= 0) return false;
    const turn = r.marketCap > 0 && r.volume24h != null ? (r.volume24h / r.marketCap) * 100 : null;
    const volR = r.volume7d > 0 && r.volume24h != null ? r.volume24h / (r.volume7d / 7) : null;
    const hasLive1hVol = r.volume1h != null && r.volume24h > 0 && r.volume1h >= (r.volume24h / 24) * 1.5;
    const c1 = r.change1h;
    const c24 = r.change24h;
    if ((turn >= 35 && c24 <= -5 && c1 < 0) || (c24 <= -20 && volR >= 1.5)) return false;
    return !!(
      hasLive1hVol &&
      c1 != null &&
      c1 >= 20 &&
      volR != null &&
      volR >= 1.8 &&
      turn != null &&
      turn >= 5 &&
      (c24 == null || c24 <= 120)
    );
  }

  detectBuySignal(r) {
    if (!r.allLivePass) return null;
    const turn = r.marketCap > 0 && r.volume24h != null ? (r.volume24h / r.marketCap) * 100 : null;
    const volR = r.volume7d > 0 && r.volume24h != null ? r.volume24h / (r.volume7d / 7) : null;
    const hasLive1hVol = r.volume1h != null && r.volume24h > 0 && r.volume1h >= (r.volume24h / 24) * 1.5;
    const c1 = r.change1h;
    const c6 = r.change6h;
    const c24 = r.change24h;
    if ((turn >= 35 && c24 <= -5 && c1 < 0) || (c24 <= -20 && volR >= 1.5)) return null;
    if ((c24 != null && c24 >= 100) || (c1 != null && c1 >= 35)) return null;
    if (!hasLive1hVol) return null;

    if (
      volR != null &&
      volR >= 1.8 &&
      turn != null &&
      turn >= 15 &&
      c1 != null &&
      c1 >= 3 &&
      c6 != null &&
      c6 > 0 &&
      (c24 == null || (c24 >= 0 && c24 <= 50))
    ) {
      return { label: '底部放量', icon: '🔥', volR, turn };
    }
    if (
      turn != null &&
      turn >= 40 &&
      c1 != null &&
      c1 >= 3 &&
      c6 != null &&
      c6 > 0 &&
      (c24 == null || c24 >= -15) &&
      (r.smartWallets || 0) >= 50
    ) {
      return { label: '洗盘重启', icon: '🚀', volR, turn };
    }
    return null;
  }

  /**
   * 实盘 Jupiter Swap 执行入口（当前默认安全模拟盘，切换 live 前需完成本地私钥与 RPC 配置）
   */
  async executeLiveSwap(/* { side, mint, amountUsd } */) {
    throw new Error('实盘链上签名模块处于保护锁定状态：请先完成 3~7 天模拟盘验证后再启用实盘签名');
  }

  ensureDailyBucket() {
    const today = todayStrBj();
    if (this.state.dailyLoss.date !== today) {
      this.state.dailyLoss = { date: today, realizedPnlUsd: 0, halted: false };
    }
  }

  openPaperPosition(row, sig) {
    const cfg = this.state.config;
    const spend = Math.min(cfg.orderSizeUsd, this.state.cashUsd);
    if (spend < 10 || !row.priceUsd || row.priceUsd <= 0) return;

    const halfFriction = (cfg.frictionPct / 100) / 2;
    const fillPrice = row.priceUsd * (1 + halfFriction);
    const qty = spend / fillPrice;
    const now = Date.now();

    this.state.cashUsd = Number((this.state.cashUsd - spend).toFixed(2));
    const pos = {
      id: `pos_${now}_${row.symbol}`,
      address: row.address,
      symbol: row.symbol,
      signal: sig.label,
      mode: cfg.mode,
      entryTime: now,
      entryPrice: fillPrice,
      entryMarketCap: row.marketCap,
      currentPrice: row.priceUsd,
      currentMarketCap: row.marketCap,
      peakPrice: fillPrice,
      costUsd: Number(spend.toFixed(2)),
      remainingCostUsd: Number(spend.toFixed(2)),
      qty,
      tp1Hit: false,
      gmgnUrl: row.links?.gmgn || `https://gmgn.ai/sol/token/${row.address}`,
    };
    this.state.positions.unshift(pos);
    this.state.cooldownMap[row.address] = now;
    this.state.trades.unshift({
      at: now,
      side: 'BUY',
      reason: sig.label,
      symbol: row.symbol,
      address: row.address,
      price: fillPrice,
      marketCap: row.marketCap,
      amountUsd: Number(spend.toFixed(2)),
      pnlUsd: null,
      pnlPct: null,
      mode: cfg.mode,
    });
    this.state.trades = this.state.trades.slice(0, 100);
    this.saveState();

    console.log(`[trader] [模拟买入] ${row.symbol} $${spend.toFixed(2)} @ $${fillPrice.toFixed(6)} (${sig.label})`);
    this.notifyWeChat(
      `🟢 [模拟买入] ${row.symbol} $${spend.toFixed(0)} (${sig.label})`,
      [
        `### ${sig.icon} 自动模拟买入：${row.symbol}`,
        `- **触发信号**：${sig.label}`,
        `- **买入金额**：$${spend.toFixed(2)}（已含 ${(halfFriction * 100).toFixed(2)}% 买方滑点/税费）`,
        `- **触发市值**：${fmtWan(row.marketCap)} ｜ **量比**：${sig.volR ? sig.volR.toFixed(2) + 'x' : '—'} ｜ **换手**：${sig.turn ? sig.turn.toFixed(1) + '%' : '—'}`,
        `- **风控预设**：止损 -${cfg.stopLossPct}% ｜ 第一止盈 +${cfg.tp1Pct}%（卖半保本） ｜ 回撤止盈 -${cfg.trailingStopPct}%`,
        `- [打开 GMGN 查看](${pos.gmgnUrl})`,
      ].join('\n')
    );
  }

  closePaperPosition(pos, sellRatio, reason, livePrice, liveMc) {
    const cfg = this.state.config;
    const halfFriction = (cfg.frictionPct / 100) / 2;
    const rawPrice = livePrice && livePrice > 0 ? livePrice : pos.currentPrice;
    const fillPrice = rawPrice * (1 - halfFriction);
    const sellQty = pos.qty * sellRatio;
    const proceedsUsd = sellQty * fillPrice;
    const costPortion = pos.remainingCostUsd * sellRatio;
    const pnlUsd = proceedsUsd - costPortion;
    const pnlPct = costPortion > 0 ? (pnlUsd / costPortion) * 100 : 0;
    const now = Date.now();

    this.state.cashUsd = Number((this.state.cashUsd + proceedsUsd).toFixed(2));
    pos.qty = pos.qty - sellQty;
    pos.remainingCostUsd = Number((pos.remainingCostUsd - costPortion).toFixed(2));

    this.ensureDailyBucket();
    this.state.dailyLoss.realizedPnlUsd = Number((this.state.dailyLoss.realizedPnlUsd + pnlUsd).toFixed(2));
    if (this.state.dailyLoss.realizedPnlUsd <= -cfg.dailyMaxLossUsd) {
      this.state.dailyLoss.halted = true;
    }

    this.state.stats.realizedPnlUsd = Number((this.state.stats.realizedPnlUsd + pnlUsd).toFixed(2));
    const isFullClose = sellRatio >= 0.999 || pos.remainingCostUsd < 1;
    if (isFullClose) {
      this.state.stats.totalClosed += 1;
      if (pnlUsd >= 0) this.state.stats.wins += 1;
      else this.state.stats.losses += 1;
      this.state.positions = this.state.positions.filter((p) => p.id !== pos.id);
    }

    this.state.trades.unshift({
      at: now,
      side: 'SELL',
      reason,
      symbol: pos.symbol,
      address: pos.address,
      price: fillPrice,
      marketCap: liveMc ?? pos.currentMarketCap,
      amountUsd: Number(proceedsUsd.toFixed(2)),
      pnlUsd: Number(pnlUsd.toFixed(2)),
      pnlPct: Number(pnlPct.toFixed(1)),
      mode: pos.mode,
    });
    this.state.trades = this.state.trades.slice(0, 100);
    this.saveState();

    const sign = pnlUsd >= 0 ? '+' : '';
    const icon = pnlUsd >= 0 ? '💰' : '🛑';
    console.log(`[trader] [模拟卖出] ${pos.symbol} (${reason}) ${sign}$${pnlUsd.toFixed(2)} (${sign}${pnlPct.toFixed(1)}%)`);
    this.notifyWeChat(
      `${icon} [模拟卖出] ${pos.symbol} ${sign}$${pnlUsd.toFixed(1)} (${reason})`,
      [
        `### ${icon} 自动模拟卖出：${pos.symbol}`,
        `- **卖出原因**：${reason}`,
        `- **回收金额**：$${proceedsUsd.toFixed(2)}（净盈亏 **${sign}$${pnlUsd.toFixed(2)} / ${sign}${pnlPct.toFixed(1)}%**）`,
        `- **卖出市值**：${fmtWan(liveMc ?? pos.currentMarketCap)}`,
        `- **当前可用余额**：$${this.state.cashUsd.toFixed(2)}${this.state.dailyLoss.halted ? '（⚠️ 已触发今日亏损熔断）' : ''}`,
        `- [打开 GMGN 查看](${pos.gmgnUrl})`,
      ].join('\n')
    );
  }

  manualClose(posId) {
    const pos = this.state.positions.find((p) => p.id === posId);
    if (!pos) throw new Error('未找到该持仓');
    this.closePaperPosition(pos, 1, '手动平仓', pos.currentPrice, pos.currentMarketCap);
    return this.getPublicState();
  }

  /**
   * 每次行情刷新后调用：先盯盘止盈止损，再扫描新买点
   */
  onSnapshot(snapshot) {
    const rows = snapshot?.rows || [];
    if (!rows.length) return;
    const byAddr = new Map(rows.map((r) => [r.address, r]));
    const cfg = this.state.config;
    const now = Date.now();
    this.ensureDailyBucket();

    let dirty = false;

    // 1) 更新并监控全部持仓的止盈/止损
    for (const pos of [...this.state.positions]) {
      const live = byAddr.get(pos.address);
      if (!live || !live.priceUsd || live.priceUsd <= 0) continue;

      pos.currentPrice = live.priceUsd;
      pos.currentMarketCap = live.marketCap ?? pos.currentMarketCap;
      if (live.priceUsd > pos.peakPrice) pos.peakPrice = live.priceUsd;
      dirty = true;

      if (!cfg.enabled) continue;

      const netPct = ((live.priceUsd * (1 - (cfg.frictionPct / 100) / 2) - pos.entryPrice) / pos.entryPrice) * 100;
      const ddFromPeakPct = pos.peakPrice > 0 ? ((live.priceUsd - pos.peakPrice) / pos.peakPrice) * 100 : 0;
      const holdHours = (now - pos.entryTime) / 3600000;

      if (!pos.tp1Hit) {
        // 未触发 TP1：检查硬止损 / TP1 卖半 / 超时死水
        if (netPct <= -cfg.stopLossPct) {
          this.closePaperPosition(pos, 1, `硬止损 -${cfg.stopLossPct}%`, live.priceUsd, live.marketCap);
          continue;
        }
        if (netPct >= cfg.tp1Pct) {
          pos.tp1Hit = true;
          this.closePaperPosition(pos, 0.5, `TP1 止盈卖半 +${cfg.tp1Pct}%`, live.priceUsd, live.marketCap);
          continue;
        }
        if (cfg.maxHoldHours > 0 && holdHours >= cfg.maxHoldHours && netPct < 15) {
          this.closePaperPosition(pos, 1, `超时平仓 (${cfg.maxHoldHours}h)`, live.priceUsd, live.marketCap);
          continue;
        }
      } else {
        // 已触发 TP1：剩余 50% 仓位保护成本 + 移动回撤止盈
        if (netPct <= 0.5) {
          this.closePaperPosition(pos, 1, '保本止损', live.priceUsd, live.marketCap);
          continue;
        }
        if (ddFromPeakPct <= -cfg.trailingStopPct) {
          this.closePaperPosition(pos, 1, `移动止盈 (自高点回撤 -${cfg.trailingStopPct}%)`, live.priceUsd, live.marketCap);
          continue;
        }
      }
    }

    if (dirty) this.saveState();

    // 1.5) 维护「异动起爆 → 6h 回踩观察池」
    this.state.lastSentiment = snapshot.marketSentiment || null;
    if (!Array.isArray(this.state.surgeWatchlist)) this.state.surgeWatchlist = [];
    const watchMs = (cfg.pullbackWatchHours || 6) * 3600 * 1000;
    const heldSet = new Set(this.state.positions.map((p) => p.address));
    const cooldownMs = cfg.cooldownHours * 3600 * 1000;
    let watchDirty = false;

    // 清理超期/跌破结构/已持仓项，并更新实时高点与回踩最低点
    const nextWatch = [];
    const pullbackReadyCandidates = [];
    for (const w of this.state.surgeWatchlist) {
      if (now > w.expiresAt || heldSet.has(w.address)) {
        watchDirty = true;
        continue;
      }
      const live = byAddr.get(w.address);
      if (!live || !live.priceUsd || live.priceUsd <= 0) {
        nextWatch.push(w);
        continue;
      }
      if (live.priceUsd > w.peakPrice) {
        w.peakPrice = live.priceUsd;
        w.peakMc = live.marketCap ?? w.peakMc;
        w.minPullbackPrice = live.priceUsd;
        w.pullbackReady = false;
        watchDirty = true;
      }
      if (w.minPullbackPrice == null || live.priceUsd < w.minPullbackPrice) {
        w.minPullbackPrice = live.priceUsd;
        watchDirty = true;
      }
      w.currentPrice = live.priceUsd;
      w.currentMc = live.marketCap ?? w.currentMc;

      const ddFromPeakPct = w.peakPrice > 0 ? ((live.priceUsd - w.peakPrice) / w.peakPrice) * 100 : 0;
      const minDdPct = w.peakPrice > 0 ? ((w.minPullbackPrice - w.peakPrice) / w.peakPrice) * 100 : 0;
      // 跌破起爆前基准价或自高点跌超 40% → 视为假起爆失效，移出观察池
      if (ddFromPeakPct <= -40 || (w.basePrice > 0 && live.priceUsd < w.basePrice * 0.98)) {
        watchDirty = true;
        continue;
      }
      const ageMin = (now - w.addedAt) / 60000;
      if (!w.pullbackReady && ageMin >= 15 && minDdPct <= -12 && minDdPct >= -35) {
        w.pullbackReady = true;
        watchDirty = true;
      }

      // 检查是否满足「回踩企稳二次启动」买点
      const reboundPct = w.minPullbackPrice > 0 ? ((live.priceUsd - w.minPullbackPrice) / w.minPullbackPrice) * 100 : 0;
      const hasVol = live.volume1h != null && live.volume24h > 0 && live.volume1h >= (live.volume24h / 24) * 1.2;
      const turn = live.marketCap > 0 && live.volume24h != null ? (live.volume24h / live.marketCap) * 100 : null;
      const volR = live.volume7d > 0 && live.volume24h != null ? live.volume24h / (live.volume7d / 7) : null;
      const c5 = live.change5m;
      const c1 = live.change1h;
      const c24 = live.change24h;
      const lastBuy = this.state.cooldownMap[w.address];
      const liqOk = !(cfg.minLiquidityUsd > 0 && (live.liquidityUsd == null || live.liquidityUsd < cfg.minLiquidityUsd));
      const top10Ok = !(cfg.maxTop10Rate > 0 && live.top10HolderRate != null && live.top10HolderRate > cfg.maxTop10Rate);

      if (
        w.pullbackReady &&
        live.allLivePass &&
        liqOk &&
        top10Ok &&
        !(lastBuy && now - lastBuy < cooldownMs) &&
        reboundPct >= 4 &&
        live.priceUsd < w.peakPrice * 0.95 &&
        hasVol &&
        (c5 == null || c5 > 0) &&
        c1 != null &&
        c1 > 0 &&
        c1 < 30 &&
        (c24 == null || c24 < 100)
      ) {
        pullbackReadyCandidates.push({
          watch: w,
          row: live,
          sig: { label: '回踩二次启动', icon: '🎯', volR, turn, priority: 10 },
        });
      }
      nextWatch.push(w);
    }

    // 把新出现的「异动起爆」自动加入 6h 回踩观察池
    const watchSet = new Set(nextWatch.map((w) => w.address));
    for (const r of rows) {
      if (watchSet.has(r.address) || heldSet.has(r.address)) continue;
      const lastBuy = this.state.cooldownMap[r.address];
      if (lastBuy && now - lastBuy < cooldownMs) continue;
      if (this.detectSurgeSignal(r)) {
        const c1 = Number(r.change1h) || 20;
        const basePrice = r.priceUsd / (1 + Math.max(0.05, c1 / 100));
        nextWatch.unshift({
          address: r.address,
          symbol: r.symbol,
          addedAt: now,
          expiresAt: now + watchMs,
          basePrice,
          surgePrice: r.priceUsd,
          peakPrice: r.priceUsd,
          peakMc: r.marketCap,
          minPullbackPrice: r.priceUsd,
          currentPrice: r.priceUsd,
          currentMc: r.marketCap,
          pullbackReady: false,
          gmgnUrl: r.links?.gmgn || `https://gmgn.ai/sol/token/${r.address}`,
        });
        watchSet.add(r.address);
        watchDirty = true;
      }
    }
    this.state.surgeWatchlist = nextWatch.slice(0, 20);
    if (watchDirty) this.saveState();

    // 2) 检查是否满足新开仓条件（含市场冰点保护）
    if (!cfg.enabled || cfg.mode !== 'paper') return;
    if (this.state.dailyLoss.halted) return;
    if (cfg.pauseOnCold && snapshot.marketSentiment?.level === 'cold') return;
    if (this.state.positions.length >= cfg.maxPositions) return;
    if (this.state.cashUsd < Math.min(10, cfg.orderSizeUsd)) return;

    // 优先买「回踩二次启动」，再买常规「底部放量 / 洗盘重启」
    const pickedAddrs = new Set();
    const candidates = [];
    for (const c of pullbackReadyCandidates) {
      pickedAddrs.add(c.row.address);
      candidates.push(c);
    }
    for (const r of rows) {
      if (heldSet.has(r.address) || pickedAddrs.has(r.address)) continue;
      const lastBuy = this.state.cooldownMap[r.address];
      if (lastBuy && now - lastBuy < cooldownMs) continue;
      if (cfg.minLiquidityUsd > 0 && (r.liquidityUsd == null || r.liquidityUsd < cfg.minLiquidityUsd)) continue;
      if (cfg.maxTop10Rate > 0 && r.top10HolderRate != null && r.top10HolderRate > cfg.maxTop10Rate) continue;
      const sig = this.detectBuySignal(r);
      if (sig) candidates.push({ row: r, sig: { ...sig, priority: 5 } });
    }

    candidates.sort(
      (a, b) => (b.sig.priority || 0) - (a.sig.priority || 0) || (Number(b.row.change1h) || 0) - (Number(a.row.change1h) || 0)
    );
    for (const c of candidates) {
      if (this.state.positions.length >= cfg.maxPositions) break;
      if (this.state.cashUsd < cfg.orderSizeUsd) break;
      this.openPaperPosition(c.row, c.sig);
      if (c.watch) {
        this.state.surgeWatchlist = this.state.surgeWatchlist.filter((w) => w.address !== c.row.address);
        this.saveState();
      }
    }
  }

  getPublicState() {
    const cfg = this.state.config;
    const halfFriction = (cfg.frictionPct / 100) / 2;
    let positionValueUsd = 0;
    const positions = this.state.positions.map((p) => {
      const estSellPrice = (p.currentPrice || p.entryPrice) * (1 - halfFriction);
      const valUsd = p.qty * estSellPrice;
      const unrealPnlUsd = valUsd - p.remainingCostUsd;
      const unrealPnlPct = p.remainingCostUsd > 0 ? (unrealPnlUsd / p.remainingCostUsd) * 100 : 0;
      const peakGainPct = p.entryPrice > 0 ? ((p.peakPrice - p.entryPrice) / p.entryPrice) * 100 : 0;
      positionValueUsd += valUsd;
      return {
        ...p,
        marketValueUsd: Number(valUsd.toFixed(2)),
        unrealPnlUsd: Number(unrealPnlUsd.toFixed(2)),
        unrealPnlPct: Number(unrealPnlPct.toFixed(1)),
        peakGainPct: Number(peakGainPct.toFixed(1)),
      };
    });

    const totalEquityUsd = Number((this.state.cashUsd + positionValueUsd).toFixed(2));
    const totalPnlUsd = Number((totalEquityUsd - cfg.initialBalanceUsd).toFixed(2));
    const totalPnlPct = cfg.initialBalanceUsd > 0 ? Number(((totalPnlUsd / cfg.initialBalanceUsd) * 100).toFixed(1)) : 0;
    const winRatePct =
      this.state.stats.totalClosed > 0
        ? Number(((this.state.stats.wins / this.state.stats.totalClosed) * 100).toFixed(1))
        : null;

    const now = Date.now();
    const surgeWatchlist = (this.state.surgeWatchlist || []).map((w) => {
      const ddPct = w.peakPrice > 0 && w.currentPrice > 0 ? ((w.currentPrice - w.peakPrice) / w.peakPrice) * 100 : 0;
      const reboundPct =
        w.minPullbackPrice > 0 && w.currentPrice > 0 ? ((w.currentPrice - w.minPullbackPrice) / w.minPullbackPrice) * 100 : 0;
      const remainMin = Math.max(0, Math.round((w.expiresAt - now) / 60000));
      return {
        ...w,
        ddPct: Number(ddPct.toFixed(1)),
        reboundPct: Number(reboundPct.toFixed(1)),
        remainMin,
      };
    });

    return {
      config: cfg,
      hasLiveKey: this.hasLiveKey(),
      hasWeChat: !!this.getServerChanKey(),
      cashUsd: this.state.cashUsd,
      positionValueUsd: Number(positionValueUsd.toFixed(2)),
      totalEquityUsd,
      totalPnlUsd,
      totalPnlPct,
      winRatePct,
      stats: this.state.stats,
      dailyLoss: this.state.dailyLoss,
      marketSentiment: this.state.lastSentiment,
      surgeWatchlist,
      positions,
      trades: this.state.trades.slice(0, 20),
      updatedAt: this.state.updatedAt,
    };
  }
}
