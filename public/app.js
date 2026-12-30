(function () {
  const state = {
    snapshot: null,
    draftThresholds: null,
    filter: 'live_pass',
    search: '',
    sortKey: 'change1h',
    sortDir: 'desc',
    prevPrices: new Map(),
    toastTimer: null,
    scanPollTimer: null,
    wasScanning: false,
    formInitialized: false,
    alertEnabled: localStorage.getItem('sol_buy_alert_on') === '1',
    alertedMap: new Map(), // address -> { label, at }
    titleFlashTimer: null,
    origTitle: document.title,
    audioCtx: null,
    traderFormInitialized: false,
    favorites: new Set(
      (() => {
        try {
          const raw = JSON.parse(localStorage.getItem('sol_screener_favorites') || '[]');
          return Array.isArray(raw) ? raw.filter(Boolean) : [];
        } catch {
          return [];
        }
      })()
    ),
  };

  function saveFavorites() {
    try {
      localStorage.setItem('sol_screener_favorites', JSON.stringify([...state.favorites]));
    } catch {
      /* ignore */
    }
  }

  const AVATARS = [
    ['#eef2ff', '#4f46e5'],
    ['#ecfdf5', '#059669'],
    ['#eff6ff', '#2563eb'],
    ['#fffbeb', '#d97706'],
    ['#fdf2f8', '#db2777'],
    ['#f0f9ff', '#0284c7'],
    ['#f5f3ff', '#7c3aed'],
  ];

  const SORT_LABELS = {
    symbol: '代币代号',
    priceUsd: '价格',
    marketCap: '市值',
    change5m: '5分钟涨跌',
    change1h: '1小时涨跌',
    change6h: '6小时涨跌',
    change24h: '24小时涨跌',
    ageDays: '发布天数',
    holders: '持币地址',
    trackCount: '聪明钱',
    visitingCount: '浏览人数',
    turnoverRate: '换手率',
    volumeRatio: '量比',
    volume24h: '24h 成交额',
    volume7d: '周成交额',
    buyTax: '买卖税率',
    creatorCreatedCount: '发币数',
  };

  const SOCIAL_LABEL = {
    passed: '社交已通过',
    pending: '待人工确认',
    social_fail: '社交不达标',
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtPrice(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    const v = Number(n);
    if (v === 0) return '$0';
    const a = Math.abs(v);
    const d = a >= 1 ? 4 : a >= 0.001 ? 6 : a >= 0.000001 ? 8 : 10;
    return '$' + v.toFixed(d);
  }

  function fmtUsd(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    const v = Number(n);
    if (v === 0) return '$0万';
    const wan = v / 10000;
    if (Math.abs(wan) >= 100) return '$' + wan.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 }) + '万';
    if (Math.abs(wan) >= 0.01) return '$' + wan.toFixed(2) + '万';
    return '$' + wan.toFixed(4) + '万';
  }

  function fmtNum(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    return Number(n).toLocaleString('en-US');
  }

  function fmtPct(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    return (Number(n) * 100).toFixed(2) + '%';
  }

  function fmtTime(iso) {
    if (!iso) return '未同步';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map((x) => String(x).padStart(2, '0'))
      .join(':');
  }

  function fmtRelativeTime(iso) {
    if (!iso) return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    if (diffMin < 60) return `${diffMin}分前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}小时前`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return `${diffDay}天前`;
    return iso.slice(5, 10);
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function playAlertSound() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!state.audioCtx) state.audioCtx = new AC();
      const ctx = state.audioCtx;
      if (ctx.state === 'suspended') ctx.resume();
      const now = ctx.currentTime;
      const notes = [880, 1108.73, 1318.51];
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.11);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.11);
        gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.11 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.11);
        osc.stop(now + idx * 0.11 + 0.3);
      });
    } catch {
      /* ignore audio block */
    }
  }

  function flashPageTitle(text) {
    clearInterval(state.titleFlashTimer);
    let step = 0;
    state.titleFlashTimer = setInterval(() => {
      document.title = step % 2 === 0 ? text : state.origTitle;
      step++;
      if (step >= 16) {
        clearInterval(state.titleFlashTimer);
        document.title = state.origTitle;
      }
    }, 800);
  }

  function sendDesktopAlert(title, body, tag) {
    playAlertSound();
    flashPageTitle(`🔔 ${title}`);
    showToast(`${title} · ${body}`);
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body, tag: tag || undefined, silent: true });
        n.onclick = () => {
          window.focus();
          n.close();
        };
      } catch {
        /* ignore */
      }
    }
  }

  function updateAlertBtnUi() {
    const btn = document.getElementById('btn-alert-toggle');
    const txt = document.getElementById('alert-toggle-text');
    if (!btn || !txt) return;
    btn.setAttribute('data-on', state.alertEnabled ? 'true' : 'false');
    txt.textContent = state.alertEnabled ? '买点提醒已开' : '开启买点提醒';
  }

  function checkBuySignals(evaluatedRows) {
    if (!state.alertEnabled) return;
    const now = Date.now();
    const COOLDOWN_MS = 30 * 60 * 1000;
    const hits = evaluatedRows.filter(
      (r) =>
        r.allLivePass &&
        r.signal &&
        (r.signal.label === '底部放量' || r.signal.label === '洗盘重启' || r.signal.label === '异动起爆')
    );
    for (const r of hits) {
      const prev = state.alertedMap.get(r.address);
      if (prev && prev.label === r.signal.label && now - prev.at < COOLDOWN_MS) continue;
      state.alertedMap.set(r.address, { label: r.signal.label, at: now });
      const icon = r.signal.label === '底部放量' ? '🔥' : r.signal.label === '洗盘重启' ? '🚀' : '⚡';
      const title =
        r.signal.label === '异动起爆' ? `${icon} 异动加自选：${r.symbol}` : `${icon} ${r.signal.label}：${r.symbol}`;
      const chg1h = r.change1h != null ? `${r.change1h > 0 ? '+' : ''}${Number(r.change1h).toFixed(1)}%` : '—';
      const volr = r.volumeRatio != null ? `${r.volumeRatio.toFixed(1)}x` : '—';
      const turn = r.turnoverRate != null ? `${r.turnoverRate.toFixed(1)}%` : '—';
      const body = `市值 ${fmtUsd(r.marketCap)} · 1h ${chg1h} · 量比 ${volr} · 换手 ${turn}`;
      sendDesktopAlert(title, body, `sol-buy-${r.address}`);
    }
  }

  function evaluateRow(r, T) {
    const checks = {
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
              Number(r.change1h) >= 20 &&
              Number(r.volume24h) / (Number(r.volume7d) / 7) >= 1.8)
          : null,
      tax:
        r.buyTax != null || r.sellTax != null
          ? T.maxTaxRate == null || Math.max(r.buyTax || 0, r.sellTax || 0) <= T.maxTaxRate
          : null,
      dev:
        (r.ageDays != null && r.ageDays >= 30 && r.holders != null && r.holders >= 3000)
          ? true
          : r.creatorCreatedCount != null
            ? T.maxCreatorCreatedCount == null || r.creatorCreatedCount <= T.maxCreatorCreatedCount
            : null,
    };
    const isOldCoin = r.ageDays != null && r.ageDays >= 30 && r.holders != null && r.holders >= 3000;
    const isValidSym = (() => {
      const s = String(r.symbol || '').trim();
      if (!s) return false;
      if (T.rejectMixedCase !== false && /[A-Z]/.test(s) && /[a-z]/.test(s)) return false;
      const minLen = T.nameLetterMin ?? 3;
      const maxLen = T.nameLetterMax ?? 8;
      if (/^[A-Za-z]+$/.test(s)) return s.length >= minLen && s.length <= maxLen;
      return isOldCoin && s.length <= maxLen;
    })();
    const devExempt =
      isOldCoin &&
      T.maxCreatorCreatedCount != null &&
      r.creatorCreatedCount != null &&
      r.creatorCreatedCount > T.maxCreatorCreatedCount;
    checks.symbol = isValidSym;
    checks.website = !!(r.website && String(r.website).trim());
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
    const turnoverRate =
      r.volume24h != null && r.marketCap != null && Number(r.marketCap) > 0
        ? (Number(r.volume24h) / Number(r.marketCap)) * 100
        : null;
    const volumeRatio =
      r.volume24h != null && r.volume7d != null && Number(r.volume7d) > 0
        ? Number(r.volume24h) / (Number(r.volume7d) / 7)
        : null;
    const drawdown7dPct =
      r.priceUsd != null && r.high7d != null && Number(r.high7d) > 0
        ? ((Number(r.priceUsd) - Number(r.high7d)) / Number(r.high7d)) * 100
        : null;

    const c1h = r.change1h != null ? Number(r.change1h) : null;
    const c6h = r.change6h != null ? Number(r.change6h) : null;
    const c24h = r.change24h != null ? Number(r.change24h) : null;
    const hasLive1hVol =
      r.volume1h != null && r.volume24h != null && Number(r.volume24h) > 0
        ? Number(r.volume1h) >= (Number(r.volume24h) / 24) * 1.5
        : false;
    const detailParts = [];
    if (r.volume1h != null) detailParts.push(`1h量 ${fmtUsd(r.volume1h)}`);
    if (volumeRatio != null) detailParts.push(`量比 ${volumeRatio.toFixed(2)}x`);
    if (turnoverRate != null) detailParts.push(`换手 ${turnoverRate.toFixed(1)}%`);
    if (drawdown7dPct != null) detailParts.push(`距7日高点 ${drawdown7dPct.toFixed(1)}%`);
    if (r.top10HolderRate != null) detailParts.push(`Top10 ${(Number(r.top10HolderRate) * 100).toFixed(1)}%`);
    const detailStr = detailParts.join(' · ');

    let signal = null;
    const isOverheated = (c24h != null && c24h >= 100) || (c1h != null && c1h >= 35);
    if (
      (turnoverRate != null && turnoverRate >= 35 && c24h != null && c24h <= -5 && c1h != null && c1h < 0) ||
      (c24h != null && c24h <= -20 && volumeRatio != null && volumeRatio >= 1.5)
    ) {
      signal = { label: '放量阴跌', cls: 'sig-dump', tip: `⚠️ 高换手下跌，疑似派发/刷量阴跌（${detailStr}）` };
    } else if (
      !isOverheated &&
      hasLive1hVol &&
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
      signal = { label: '底部放量', cls: 'sig-fire', tip: `🔥 底部放量首波启动且当前1h真放量，重点观察买点（${detailStr}）` };
    } else if (
      !isOverheated &&
      hasLive1hVol &&
      turnoverRate != null &&
      turnoverRate >= 40 &&
      c1h != null &&
      c1h >= 3 &&
      c6h != null &&
      c6h > 0 &&
      (c24h == null || c24h >= -15) &&
      (Number(r.smartWallets) || 0) >= 50
    ) {
      signal = { label: '洗盘重启', cls: 'sig-rocket', tip: `🚀 高换手强势重启且当前1h真放量，右侧顺势观察（${detailStr}）` };
    } else if (
      hasLive1hVol &&
      c1h != null &&
      c1h >= 20 &&
      volumeRatio != null &&
      volumeRatio >= 1.8 &&
      turnoverRate != null &&
      turnoverRate >= 5 &&
      (c24h == null || c24h <= 120)
    ) {
      signal = {
        label: '异动起爆',
        cls: 'sig-surge',
        tip: `⚡ 首波大阳线放量异动，建议先加自选观察，等回踩走稳再买（${detailStr}）`,
      };
    } else if (isOverheated) {
      signal = { label: '短线过热', cls: 'sig-hot', tip: `⚠️ 短线涨幅过大，谨防追高接盘（${detailStr}）` };
    } else if (
      drawdown7dPct != null &&
      drawdown7dPct <= -30 &&
      drawdown7dPct >= -65 &&
      c1h != null &&
      c1h > 0 &&
      (c6h == null || c6h >= 0)
    ) {
      signal = { label: '回踩企稳', cls: 'sig-watch', tip: `👀 回调到位初步企稳，等放量确认（${detailStr}）` };
    }

    return { ...r, turnoverRate, volumeRatio, drawdown7dPct, signal, devExempt, checks, passCount, totalChecks, allLivePass };
  }

  function populateForm(T) {
    const set = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v == null ? '' : String(v);
    };
    const toWan = (v) => (v == null ? null : Number((Number(v) / 10000).toFixed(4)));
    set('th-minMc', toWan(T.minMarketCapUsd));
    set('th-maxMc', toWan(T.maxMarketCapUsd));
    set('th-minAge', T.minAgeDays);
    set('th-minHolders', T.minHolders);
    set('th-minVol', toWan(T.minVolume24hUsd));
    set('th-minVol7d', toWan(T.minVolume7dUsd));
    set('th-maxTax', T.maxTaxRate != null ? Number((T.maxTaxRate * 100).toFixed(4)) : '');
    set('th-maxDev', T.maxCreatorCreatedCount);
  }

  function readForm() {
    const num = (id) => {
      const raw = document.getElementById(id)?.value?.trim();
      if (raw === '' || raw == null) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const fromWan = (id) => {
      const v = num(id);
      return v == null ? null : Math.round(v * 10000);
    };
    const taxPct = num('th-maxTax');
    return {
      ...(state.snapshot?.thresholds || {}),
      minMarketCapUsd: fromWan('th-minMc'),
      maxMarketCapUsd: fromWan('th-maxMc'),
      minAgeDays: num('th-minAge'),
      minHolders: num('th-minHolders'),
      minVolume24hUsd: fromWan('th-minVol'),
      minVolume7dUsd: fromWan('th-minVol7d'),
      maxTaxRate: taxPct == null ? null : taxPct / 100,
      maxCreatorCreatedCount: num('th-maxDev'),
    };
  }

  function renderHistoryItem(h, liveMap) {
    const d = new Date(Number(h.at));
    const ymdhm = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const isFire = h.label === '底部放量';
    const isSurge = h.label === '异动起爆';
    const icon = isFire ? '🔥' : isSurge ? '⚡' : '🚀';
    const chipCls = isFire ? 'fire' : isSurge ? 'surge' : 'rocket';
    const live = liveMap.get(h.address);
    let deltaHtml = '';
    if (live?.marketCap != null && h.marketCap > 0) {
      const pct = ((live.marketCap - h.marketCap) / h.marketCap) * 100;
      const cls = pct >= 0 ? 'up' : 'down';
      deltaHtml = ` <span class="hb-delta ${cls}">→ 现${fmtUsd(live.marketCap)} (${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%)</span>`;
    }
    const tip = `触发时间：${ymdhm} · ${h.label} · 触发市值 ${fmtUsd(h.marketCap)} · 量比 ${h.volumeRatio ?? '—'}x · 换手 ${h.turnoverRate ?? '—'}%（点击打开 GMGN）`;
    return `<a class="hb-chip ${chipCls}" href="${esc(h.gmgnUrl)}" target="_blank" rel="noopener" title="${esc(tip)}"><span>${icon}</span><span class="hb-time">${ymdhm}</span><span class="hb-sym">${esc(h.symbol)}</span><span>${esc(h.label)} ${fmtUsd(h.marketCap)}</span>${deltaHtml}</a>`;
  }

  function renderHistory(snap) {
    const barEl = document.getElementById('history-bar');
    const previewEl = document.getElementById('history-preview');
    const listEl = document.getElementById('history-list');
    const countEl = document.getElementById('hb-count');
    const clearBtn = document.getElementById('btn-clear-history');
    const foldBtn = document.getElementById('btn-fold-history');
    if (!listEl || !previewEl) return;
    const hist = snap.signalHistory || [];
    if (!hist.length) {
      previewEl.innerHTML = '<span class="hb-empty">暂无（触发「底部放量 / 洗盘重启 / 异动起爆」将自动留存 24 小时，方便次日回看）</span>';
      listEl.innerHTML = '';
      if (countEl) countEl.style.display = 'none';
      if (clearBtn) clearBtn.style.display = 'none';
      if (foldBtn) foldBtn.style.display = 'none';
      return;
    }
    if (countEl) {
      countEl.textContent = String(hist.length);
      countEl.style.display = '';
    }
    if (clearBtn) clearBtn.style.display = '';
    if (foldBtn) {
      const collapsed = barEl ? barEl.classList.contains('collapsed') : true;
      foldBtn.style.display = '';
      foldBtn.textContent = collapsed ? `展开 (${hist.length})` : '收起';
    }
    const liveMap = new Map((snap.rows || []).map((r) => [r.address, r]));
    previewEl.innerHTML = renderHistoryItem(hist[0], liveMap);
    listEl.innerHTML = hist.slice(0, 30).map((h) => renderHistoryItem(h, liveMap)).join('');
  }

  function renderTrader(tr) {
    if (!tr) return;
    const cfg = tr.config || {};
    const sw = document.getElementById('btn-tr-toggle');
    const swTxt = document.getElementById('tr-toggle-text');
    if (sw && swTxt) {
      sw.setAttribute('data-on', cfg.enabled ? 'true' : 'false');
      swTxt.textContent = cfg.enabled ? '自动交易运行中' : '自动交易已暂停';
    }
    const eq = document.getElementById('tr-equity');
    const cash = document.getElementById('tr-cash');
    const pnl = document.getElementById('tr-pnl');
    const wr = document.getElementById('tr-winrate');
    const pc = document.getElementById('tr-pos-cnt');
    const wc = document.getElementById('tr-watch-cnt');
    const coldTag = document.getElementById('tr-cold-tag');
    const halt = document.getElementById('tr-halt-tag');
    if (eq) eq.textContent = `$${Number(tr.totalEquityUsd || 0).toFixed(2)}`;
    if (cash) cash.textContent = `$${Number(tr.cashUsd || 0).toFixed(2)}`;
    if (pnl) {
      const p = Number(tr.totalPnlUsd || 0);
      const pct = Number(tr.totalPnlPct || 0);
      pnl.textContent = `${p >= 0 ? '+' : ''}$${p.toFixed(2)} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)`;
      pnl.className = p > 0.01 ? 'up' : p < -0.01 ? 'down' : '';
    }
    if (wr) {
      wr.textContent =
        tr.winRatePct != null
          ? `${tr.winRatePct.toFixed(0)}% (${tr.stats.wins}/${tr.stats.totalClosed})`
          : '—';
    }
    if (pc) pc.textContent = `${(tr.positions || []).length}/${cfg.maxPositions || 3}`;
    if (wc) wc.textContent = String((tr.surgeWatchlist || []).length);
    if (coldTag) {
      const isColdPaused = cfg.enabled && cfg.pauseOnCold !== false && tr.marketSentiment?.level === 'cold';
      coldTag.style.display = isColdPaused ? '' : 'none';
    }
    if (halt) halt.style.display = tr.dailyLoss?.halted ? '' : 'none';

    if (!state.traderFormInitialized) {
      const setV = (id, v) => {
        const el = document.getElementById(id);
        if (el && v != null) el.value = String(v);
      };
      setV('tr-order', cfg.orderSizeUsd);
      setV('tr-maxpos', cfg.maxPositions);
      setV('tr-sl', cfg.stopLossPct);
      setV('tr-tp1', cfg.tp1Pct);
      setV('tr-trail', cfg.trailingStopPct);
      setV('tr-daily', cfg.dailyMaxLossUsd);
      const coldChk = document.getElementById('tr-pause-cold');
      if (coldChk) coldChk.checked = cfg.pauseOnCold !== false;
      state.traderFormInitialized = true;
    }

    const posEl = document.getElementById('tr-pos-list');
    if (posEl) {
      const list = tr.positions || [];
      if (!list.length) {
        posEl.innerHTML =
          '<div class="tr-empty">空仓等待中（优先买「回踩二次启动」，兼顾「底部放量 / 洗盘重启」）</div>';
      } else {
        posEl.innerHTML = list
          .map((p) => {
            const cls = p.unrealPnlUsd >= 0 ? 'up' : 'down';
            const sign = p.unrealPnlUsd >= 0 ? '+' : '';
            const st = p.tp1Hit ? '<span class="tr-tag tp1">已卖半保本</span>' : '';
            return `<div class="tr-item">
              <div class="tr-item-l">
                <a class="tr-sym" href="${esc(p.gmgnUrl)}" target="_blank" rel="noopener">${esc(p.symbol)}</a>
                <span class="tr-tag buy">${esc(p.signal)}</span>
                ${st}
                <span>本$${p.remainingCostUsd.toFixed(0)} · 买${fmtUsd(p.entryMarketCap)} → 现${fmtUsd(p.currentMarketCap)}</span>
              </div>
              <div class="tr-item-r">
                <span class="tr-pnl ${cls}">${sign}$${p.unrealPnlUsd.toFixed(2)} (${sign}${p.unrealPnlPct.toFixed(1)}%)</span>
                <button class="tr-close-btn" type="button" data-tr-close="${esc(p.id)}">平仓</button>
              </div>
            </div>`;
          })
          .join('');
      }
    }

    const watchEl = document.getElementById('tr-watch-list');
    if (watchEl) {
      const wList = tr.surgeWatchlist || [];
      if (!wList.length) {
        watchEl.innerHTML =
          '<div class="tr-empty">暂无起爆币（触发「异动起爆」自动入池盯盘，回撤 12%~35% 企稳拐头自动买）</div>';
      } else {
        watchEl.innerHTML = wList
          .map((w) => {
            const st = w.pullbackReady
              ? `<span class="tr-tag tp1">已回踩 · 待拐头</span>`
              : `<span class="tr-tag watch">等回踩</span>`;
            const ddStr = `${w.ddPct >= 0 ? '+' : ''}${w.ddPct}%`;
            const rebStr = w.reboundPct > 0 ? ` · 反弹+${w.reboundPct}%` : '';
            return `<div class="tr-item">
              <div class="tr-item-l">
                <a class="tr-sym" href="${esc(w.gmgnUrl)}" target="_blank" rel="noopener">${esc(w.symbol)}</a>
                ${st}
                <span>峰${fmtUsd(w.peakMc)} → 现${fmtUsd(w.currentMc)} (${ddStr}${rebStr})</span>
              </div>
              <div class="tr-item-r"><span style="color:var(--text-3)">剩${w.remainMin}m</span></div>
            </div>`;
          })
          .join('');
      }
    }

    const tradeEl = document.getElementById('tr-trade-list');
    if (tradeEl) {
      const trades = (tr.trades || []).slice(0, 8);
      if (!trades.length) {
        tradeEl.innerHTML = '<div class="tr-empty">暂无成交记录</div>';
      } else {
        tradeEl.innerHTML = trades
          .map((t) => {
            const d = new Date(Number(t.at));
            const ymdhm = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
            const isBuy = t.side === 'BUY';
            let pnlHtml = `<span>$${Number(t.amountUsd || 0).toFixed(1)}</span>`;
            if (!isBuy && t.pnlUsd != null) {
              const cls = t.pnlUsd >= 0 ? 'up' : 'down';
              const s = t.pnlUsd >= 0 ? '+' : '';
              pnlHtml = `<span class="tr-pnl ${cls}">${s}$${Number(t.pnlUsd).toFixed(2)} (${s}${Number(t.pnlPct || 0).toFixed(1)}%)</span>`;
            }
            return `<div class="tr-item">
              <div class="tr-item-l">
                <span style="color:var(--text-3)">${ymdhm}</span>
                <span class="tr-tag ${isBuy ? 'buy' : 'sell'}">${isBuy ? '买' : '卖'}</span>
                <b class="tr-sym">${esc(t.symbol)}</b>
                <span style="color:var(--text-2)">${esc(t.reason)}</span>
              </div>
              <div class="tr-item-r">${pnlHtml}</div>
            </div>`;
          })
          .join('');
      }
    }
  }

  function renderSources(snap) {
    const proxyTag = document.getElementById('proxy-tag');
    if (proxyTag) {
      proxyTag.textContent = snap.proxy ? `代理 ${snap.proxy}` : snap.proxyChecked ? '直连' : '探测中…';
    }
    const sentTag = document.getElementById('sentiment-tag');
    if (sentTag && snap.marketSentiment) {
      const s = snap.marketSentiment;
      sentTag.textContent = `${s.icon} ${s.label} (${s.up24hPct}%涨)`;
      sentTag.className = `sentiment-chip sent-${s.level}`;
      sentTag.title = s.tip || '';
    }
    renderHistory(snap);
    renderTrader(snap.trader);
  }

  function renderChg(val) {
    if (val == null || !Number.isFinite(Number(val))) return '<span class="chg-na">—</span>';
    const n = Number(val);
    const cls = n > 0.005 ? 'chg-up' : n < -0.005 ? 'chg-down' : 'chg-flat';
    return `<span class="chg-pill ${cls}">${n > 0 ? '+' : ''}${n.toFixed(2)}%</span>`;
  }

  function renderChk(ok) {
    if (ok === false) return '<span class="chk fail" title="未达阈值">✕</span>';
    return '';
  }

  function updateSortUi() {
    document.querySelectorAll('#sort-header .sh-btn').forEach((btn) => {
      if (btn.dataset.sort === state.sortKey) {
        btn.setAttribute('data-dir', state.sortDir);
      } else {
        btn.removeAttribute('data-dir');
      }
    });
    const status = document.getElementById('sort-status');
    if (status) {
      const label = SORT_LABELS[state.sortKey] || state.sortKey;
      status.textContent = `当前排序：${label} ${state.sortDir === 'asc' ? '▲ 升序' : '▼ 降序'}`;
    }
  }

  function renderList() {
    if (!state.snapshot) return;
    const T = state.draftThresholds || state.snapshot.thresholds || {};
    const evaluated = (state.snapshot.rows || []).map((r) => evaluateRow(r, T));
    checkBuySignals(evaluated);

    const livePassCount = evaluated.filter((r) => r.allLivePass).length;
    const totalVol = evaluated.reduce((s, r) => s + (Number(r.volume24h) || 0), 0);
    const totalLiq = evaluated.reduce((s, r) => s + (Number(r.liquidityUsd) || 0), 0);

    document.getElementById('sum-total').textContent = `${evaluated.length} 个代币`;
    document.getElementById('sum-pass').textContent = `${livePassCount}/${evaluated.length}`;
    document.getElementById('sum-vol').textContent = fmtUsd(totalVol);
    document.getElementById('sum-liq').textContent = fmtUsd(totalLiq);

    const favCount = evaluated.filter((r) => state.favorites.has(r.address)).length;
    const cntLiveEl = document.getElementById('cnt-live_pass');
    const cntFavEl = document.getElementById('cnt-favorites');
    if (cntLiveEl) cntLiveEl.textContent = livePassCount;
    if (cntFavEl) cntFavEl.textContent = favCount;

    const q = state.search.trim().toLowerCase();
    const list = evaluated.filter((r) => {
      if (state.filter === 'live_pass' && !r.allLivePass) return false;
      if (state.filter === 'favorites' && !state.favorites.has(r.address)) return false;
      if (q && !`${r.symbol} ${r.name} ${r.address}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const key = state.sortKey;
    const dir = state.sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      if (key === 'symbol') {
        return String(a.symbol || '').localeCompare(String(b.symbol || ''), 'en') * dir;
      }
      const av = a[key] == null ? (dir === 1 ? 1e18 : -1e18) : Number(a[key]);
      const bv = b[key] == null ? (dir === 1 ? 1e18 : -1e18) : Number(b[key]);
      return (av - bv) * dir;
    });

    updateSortUi();

    const stack = document.getElementById('rows-stack');
    if (!list.length) {
      stack.innerHTML =
        state.filter === 'favorites'
          ? `<div class="empty-row">暂无自选代币，点击「仅看符合指标」中代币名称前的 ☆ 五角星即可加入自选。</div>`
          : `<div class="empty-row">当前阈值下没有完全符合全部指标的代币（已自动隐藏 ${evaluated.length} 个未达标代币），您可以在上方适当调宽指标阈值。</div>`;
      return;
    }

    stack.innerHTML = list
      .map((r) => {
        const shortAddr = `${r.address.slice(0, 6)}…${r.address.slice(-4)}`;

        const prevPrice = state.prevPrices.get(r.address);
        let flash = '';
        if (prevPrice != null && r.priceUsd != null && prevPrice !== r.priceUsd) {
          flash = r.priceUsd > prevPrice ? ' flash-up' : ' flash-down';
        }
        if (r.priceUsd != null) state.prevPrices.set(r.address, r.priceUsd);

        const taxDisplay =
          r.buyTax == null && r.sellTax == null
            ? '—'
            : `${(Number(r.buyTax || 0) * 100).toFixed(2)}% / ${(Number(r.sellTax || 0) * 100).toFixed(2)}%`;

        const trackTitle = `全网聪明钱钱包 ${fmtNum(r.smartWallets)}（KOL ${fmtNum(r.renownedWallets)} / 巨鲸 ${fmtNum(r.whaleWallets)}）`;

        const twRel = fmtRelativeTime(r.twitter?.lastTweetAt);
        const twLabel = twRel ? `X ${twRel}` : 'X';
        const twTitle = twRel
          ? `最新发帖：${r.twitter.lastTweetAt.slice(0, 16).replace('T', ' ')} UTC（点击打开推特）`
          : '点击打开推特查看最新动态（配置 TWITTERAPI_IO_KEY 后自动显示最新发帖时间）';

        const isFav = state.favorites.has(r.address);
        return `<article class="token-row${r.allLivePass ? ' all-pass' : ''}">
          <div class="row-main row-grid">
            <div class="tk-cell">
              <button class="tk-star-btn${isFav ? ' is-fav' : ''}" type="button" data-fav="${esc(r.address)}" data-sym="${esc(r.symbol)}" title="${isFav ? '移出自选' : '加入自选'}" aria-label="${isFav ? '移出自选' : '加入自选'}" aria-pressed="${isFav ? 'true' : 'false'}">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l2.93 5.94 6.56.95-4.75 4.63 1.12 6.53L12 17.46 6.14 20.55l1.12-6.53-4.75-4.63 6.56-.95L12 2.5z"/></svg>
              </button>
              <span class="tk-sym" title="${esc(r.name)}">${esc(r.symbol)}</span>
              <button class="tk-copy-btn" type="button" data-copy="${esc(r.address)}" title="点击复制完整合约：${esc(r.address)}">复制</button>
              ${r.signal ? `<span class="sig-badge ${r.signal.cls}" title="${esc(r.signal.tip)}">${esc(r.signal.label)}</span>` : ''}
              ${!r.allLivePass ? `<span class="pass-tag part">${r.passCount}/${r.totalChecks}</span>` : ''}
            </div>

            <div class="cell-num"><span class="price-val${flash}">${fmtPrice(r.priceUsd)}</span></div>

            <div class="cell-num">
              <span class="val-with-flag${r.checks.marketCap === false ? ' fail' : ''}">
                ${renderChk(r.checks.marketCap)}<span>${fmtUsd(r.marketCap)}</span>
              </span>
            </div>

            <div class="cell-center">${renderChg(r.change5m)}</div>
            <div class="cell-center">${renderChg(r.change1h)}</div>
            <div class="cell-center">${renderChg(r.change6h)}</div>
            <div class="cell-center">${renderChg(r.change24h)}</div>

            <div class="cell-num">
              <span class="val-with-flag${r.checks.age === false ? ' fail' : ''}">
                ${renderChk(r.checks.age)}<span>${r.ageDays != null ? r.ageDays + '天' : '—'}</span>
              </span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag${r.checks.holders === false ? ' fail' : ''}">
                ${renderChk(r.checks.holders)}<span>${fmtNum(r.holders)}</span>
              </span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag" title="${esc(trackTitle)}">${r.trackCount != null ? fmtNum(r.trackCount) : '—'}</span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag">${r.visitingCount != null ? fmtNum(r.visitingCount) + ' 人' : '—'}</span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag${r.turnoverRate != null && r.turnoverRate >= 30 ? ' turn-hot' : ''}" title="24h 成交额 ÷ 市值">${r.turnoverRate != null ? r.turnoverRate.toFixed(1) + '%' : '—'}</span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag${r.volumeRatio != null && r.volumeRatio >= 1.8 ? ' volr-hot' : ''}" title="24h 成交额 ÷ 近7日日均成交额">${r.volumeRatio != null ? r.volumeRatio.toFixed(2) + 'x' : '—'}</span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag${r.checks.volume24h === false ? ' fail' : ''}">
                ${renderChk(r.checks.volume24h)}<span>${fmtUsd(r.volume24h)}</span>
              </span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag${r.checks.volume7d === false ? ' fail' : ''}">
                ${renderChk(r.checks.volume7d)}<span>${fmtUsd(r.volume7d)}</span>
              </span>
            </div>

            <div class="cell-num">
              <span class="val-with-flag${r.checks.tax === false ? ' fail' : ''}">
                ${renderChk(r.checks.tax)}<span class="tax-text" title="买入税 / 卖出税">${esc(taxDisplay)}</span>
              </span>
            </div>

            <div class="cell-center">
              <span class="dev-pill ${r.checks.dev === false ? 'dev-fail' : 'dev-ok'}"${r.devExempt ? ' title="老币自动豁免（发布 ≥30天 且 持币 ≥3000）"' : ''}>${r.creatorCreatedCount != null ? esc(r.creatorCreatedCount) : '—'}</span>
            </div>

            <div class="cell-links">
              <a class="lnk-btn" href="${esc(r.links.gmgn)}" target="_blank" rel="noopener">GMGN</a>
              <a class="lnk-btn" href="${esc(r.links.dex)}" target="_blank" rel="noopener">DEX</a>
              ${r.twitter?.url ? `<a class="lnk-btn lnk-tw" href="${esc(r.twitter.url)}" target="_blank" rel="noopener" title="${esc(twTitle)}">${esc(twLabel)}</a>` : ''}
              ${r.website ? `<a class="lnk-btn lnk-ws" href="${esc(r.website)}" target="_blank" rel="noopener">官网</a>` : ''}
            </div>
          </div>
        </article>`;
      })
      .join('');
  }

  async function loadSnapshot() {
    try {
      const res = await fetch('/api/snapshot', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.snapshot = await res.json();
      if (!state.formInitialized) {
        state.draftThresholds = { ...state.snapshot.thresholds };
        populateForm(state.draftThresholds);
        state.formInitialized = true;
      }
      renderSources(state.snapshot);
      renderList();
    } catch (e) {
      console.error('[ui] 拉取失败:', e);
    }
  }

  async function triggerSync(source = 'all') {
    const label = source === 'dex' ? 'DexScreener' : source === 'gmgn' ? 'GMGN' : 'DexScreener 与 GMGN';
    showToast(`正在同步 ${label}…`);
    try {
      const res = await fetch(`/api/refresh?source=${source}`, { method: 'POST' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.snapshot = await res.json();
      renderSources(state.snapshot);
      renderList();
      showToast(`${label} 同步完成`);
    } catch (e) {
      showToast(`同步失败：${e.message}`);
    }
  }

  // 顶部指标实时联动 + 1 秒防抖自动同步后端并触发新范围全网扫描
  let autoSaveTimer = null;
  async function saveThresholdsToServer(silent = false) {
    try {
      const res = await fetch('/api/thresholds', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(readForm()),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.snapshot = await res.json();
      state.draftThresholds = { ...state.snapshot.thresholds };
      if (!silent) {
        populateForm(state.draftThresholds);
        showToast('指标配置已保存，后台已按新范围全网扫描');
      }
      renderList();
    } catch (e) {
      if (!silent) showToast('保存失败：' + e.message);
    }
  }

  document.getElementById('threshold-form').addEventListener('input', () => {
    state.draftThresholds = readForm();
    renderList();
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => saveThresholdsToServer(true), 1000);
  });

  document.getElementById('btn-save-th').addEventListener('click', () => {
    clearTimeout(autoSaveTimer);
    saveThresholdsToServer(false);
  });

  document.getElementById('btn-reset-th').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/thresholds/reset', { method: 'POST' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.snapshot = await res.json();
      state.draftThresholds = { ...state.snapshot.thresholds };
      populateForm(state.draftThresholds);
      renderList();
      showToast('已恢复默认指标阈值');
    } catch (e) {
      showToast('恢复失败：' + e.message);
    }
  });

  // 行上方表头点击排序
  document.getElementById('sort-header').addEventListener('click', (e) => {
    const btn = e.target.closest('.sh-btn');
    if (!btn) return;
    const key = btn.dataset.sort;
    if (state.sortKey === key) {
      state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
    } else {
      state.sortKey = key;
      state.sortDir = key === 'symbol' ? 'asc' : 'desc';
    }
    renderList();
  });

  document.getElementById('filter-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.f-pill');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    document.querySelectorAll('.f-pill').forEach((b) => b.classList.toggle('active', b === btn));
    renderList();
  });

  document.getElementById('search-input').addEventListener('input', (e) => {
    state.search = e.target.value || '';
    renderList();
  });

  document.getElementById('rows-stack').addEventListener('click', (e) => {
    const favBtn = e.target.closest('[data-fav]');
    if (favBtn) {
      const addr = favBtn.getAttribute('data-fav');
      const sym = favBtn.getAttribute('data-sym') || '';
      if (state.favorites.has(addr)) {
        state.favorites.delete(addr);
        showToast(`已移出自选：${sym}`);
      } else {
        state.favorites.add(addr);
        showToast(`已加入自选：${sym}`);
      }
      saveFavorites();
      renderList();
      return;
    }
    const btn = e.target.closest('[data-copy]');
    if (!btn) return;
    const addr = btn.getAttribute('data-copy');
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(addr).then(() => showToast(`已复制合约：${addr.slice(0, 6)}…${addr.slice(-4)}`));
    }
  });

  // 买点桌面提醒开关与一键测试
  const btnAlertToggle = document.getElementById('btn-alert-toggle');
  const btnAlertTest = document.getElementById('btn-alert-test');

  if (btnAlertToggle) {
    btnAlertToggle.addEventListener('click', async () => {
      state.alertEnabled = !state.alertEnabled;
      localStorage.setItem('sol_buy_alert_on', state.alertEnabled ? '1' : '0');
      updateAlertBtnUi();
      if (state.alertEnabled) {
        if ('Notification' in window && Notification.permission === 'default') {
          try {
            await Notification.requestPermission();
          } catch {
            /* ignore */
          }
        }
        playAlertSound();
        showToast('已开启买点提醒（出现「底部放量 / 洗盘重启 / 异动起爆」将自动响铃+弹窗）');
      } else {
        showToast('已暂停买点提醒');
      }
    });
  }

  if (btnAlertTest) {
    btnAlertTest.addEventListener('click', async () => {
      if ('Notification' in window && Notification.permission === 'default') {
        try {
          await Notification.requestPermission();
        } catch {
          /* ignore */
        }
      }
      sendDesktopAlert(
        '🔥 底部放量：测试币种',
        '市值 $44.8万 · 1h +23.7% · 量比 2.7x · 换手 17.1%',
        'sol-buy-test'
      );
      if ('Notification' in window && Notification.permission === 'denied') {
        showToast('已响铃！如需桌面弹窗，请在浏览器地址栏左侧允许通知权限');
      }
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.titleFlashTimer) {
      clearInterval(state.titleFlashTimer);
      state.titleFlashTimer = null;
      document.title = state.origTitle;
    }
  });

  const btnClearHistory = document.getElementById('btn-clear-history');
  if (btnClearHistory) {
    btnClearHistory.addEventListener('click', async () => {
      try {
        await fetch('/api/history', { method: 'DELETE' });
        if (state.snapshot) {
          state.snapshot.signalHistory = [];
          renderHistory(state.snapshot);
        }
        showToast('已清空 24h 买点记录');
      } catch {
        showToast('清空失败');
      }
    });
  }

  const btnFoldHistory = document.getElementById('btn-fold-history');
  const historyBar = document.getElementById('history-bar');
  if (btnFoldHistory && historyBar) {
    btnFoldHistory.addEventListener('click', () => {
      const collapsed = historyBar.classList.toggle('collapsed');
      const total = state.snapshot?.signalHistory?.length || 0;
      btnFoldHistory.textContent = collapsed ? `展开 (${total})` : '收起';
    });
  }

  // 自动交易面板交互
  const btnTrToggle = document.getElementById('btn-tr-toggle');
  if (btnTrToggle) {
    btnTrToggle.addEventListener('click', async () => {
      const next = btnTrToggle.getAttribute('data-on') !== 'true';
      try {
        const res = await fetch('/api/trader/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: next }),
        });
        const j = await res.json();
        if (j.trader) renderTrader(j.trader);
        showToast(next ? '已开启自动模拟交易' : '已暂停自动模拟交易');
      } catch {
        showToast('切换失败');
      }
    });
  }

  const btnTrReset = document.getElementById('btn-tr-reset');
  if (btnTrReset) {
    btnTrReset.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/trader/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ initialBalanceUsd: 500 }),
        });
        const j = await res.json();
        state.traderFormInitialized = false;
        if (j.trader) renderTrader(j.trader);
        showToast('模拟盘已重置为 $500');
      } catch {
        showToast('重置失败');
      }
    });
  }

  const btnTrFold = document.getElementById('btn-tr-fold');
  const trBody = document.getElementById('tr-body');
  if (btnTrFold && trBody) {
    btnTrFold.addEventListener('click', () => {
      const collapsed = trBody.classList.toggle('collapsed');
      btnTrFold.textContent = collapsed ? '展开' : '收起';
    });
  }

  // 筛选指标面板收起/展开（每次打开页面默认收起）
  const btnFoldTh = document.getElementById('btn-fold-th');
  const thPanel = document.getElementById('threshold-panel');
  if (btnFoldTh && thPanel) {
    btnFoldTh.addEventListener('click', () => {
      const collapsed = thPanel.classList.toggle('collapsed');
      btnFoldTh.textContent = collapsed ? '展开' : '收起';
    });
  }

  let trCfgTimer = null;
  const trCfgForm = document.getElementById('tr-cfg-form');
  if (trCfgForm) {
    const saveTrCfg = () => {
      clearTimeout(trCfgTimer);
      trCfgTimer = setTimeout(async () => {
        const val = (id) => Number(document.getElementById(id)?.value);
        const pauseOnCold = document.getElementById('tr-pause-cold')?.checked ?? true;
        try {
          const res = await fetch('/api/trader/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              orderSizeUsd: val('tr-order'),
              maxPositions: val('tr-maxpos'),
              stopLossPct: val('tr-sl'),
              tp1Pct: val('tr-tp1'),
              trailingStopPct: val('tr-trail'),
              dailyMaxLossUsd: val('tr-daily'),
              pauseOnCold,
            }),
          });
          const j = await res.json();
          if (j.trader) renderTrader(j.trader);
          showToast('自动交易参数已保存');
        } catch {
          /* ignore */
        }
      }, 600);
    };
    trCfgForm.addEventListener('input', saveTrCfg);
    trCfgForm.addEventListener('change', saveTrCfg);
  }

  const trPosList = document.getElementById('tr-pos-list');
  if (trPosList) {
    trPosList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-tr-close]');
      if (!btn) return;
      const id = btn.getAttribute('data-tr-close');
      try {
        const res = await fetch('/api/trader/close', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        const j = await res.json();
        if (j.trader) renderTrader(j.trader);
        showToast('已手动平仓');
      } catch {
        showToast('平仓失败');
      }
    });
  }

  updateAlertBtnUi();

  loadSnapshot();
  setInterval(loadSnapshot, 3000);
})();
