const state = {
  data: null,
  prevPrices: new Map(),
  orderSide: 'BUY',
  orderSymbolManual: false
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(n, decimals = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  return Number(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
}

function fmtMoney(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  return Math.round(Number(n)).toLocaleString('en-US');
}

function fmtPrice(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  const v = Number(n);
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtSigned(n, decimals = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  const v = Number(n);
  const prefix = v > 0 ? '+' : '';
  return `${prefix}${fmtNum(v, decimals)}`;
}

function fmtTime(isoOrTime) {
  if (!isoOrTime) return '--';
  if (/^\d{2}:\d{2}:\d{2}$/.test(isoOrTime)) return isoOrTime;
  const d = new Date(isoOrTime);
  if (Number.isNaN(d.getTime())) return String(isoOrTime);
  return d.toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function dirClass(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n === 0) return 'flat';
  return n > 0 ? 'up' : 'down';
}

function showToast(text) {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderTopBar(data) {
  const { market, config, tickCount } = data;
  const session = market.session || {};
  $('marketSession').textContent = session.label || '--';
  $('taipeiClock').textContent = session.taipeiTime || '--:--:--';
  const latency = market.feedStatus?.latencyMs ?? '--';
  const ok = market.feedStatus?.ok !== false;
  $('tickInfo').textContent = `Tick #${tickCount} | ${ok ? `${latency}ms` : 'API重試中'}`;

  const intervalSelect = $('pollIntervalSelect');
  if (document.activeElement !== intervalSelect) {
    intervalSelect.value = String(config.pollIntervalMs || 1000);
  }

  const ssePill = $('sseStatus');
  ssePill.classList.add('pill-pulse');
  setTimeout(() => ssePill.classList.remove('pill-pulse'), 180);

  for (const idx of market.indices || []) {
    const el = $(`idx-${idx.symbol}`);
    if (!el) continue;
    const cls = dirClass(idx.change);
    el.querySelector('.idx-val').textContent = fmtNum(idx.price, 2);
    el.querySelector('.idx-val').className = `idx-val mono ${cls}`;
    el.querySelector('.idx-chg').textContent = `${fmtSigned(idx.change, 2)} (${fmtSigned(idx.changePct, 2)}%)`;
    el.querySelector('.idx-chg').className = `idx-chg mono ${cls}`;
  }
}

function renderPortfolio(data) {
  const acc = data.portfolio.account;
  $('metricEquity').textContent = `${fmtMoney(acc.totalEquity)}`;
  $('metricAvailableCash').textContent = `${fmtMoney(acc.availableCash)}`;
  $('metricReservedCash').textContent = `總現金: ${fmtMoney(acc.cash)} / 保留: ${fmtMoney(acc.reservedCash)}`;
  $('metricMarketValue').textContent = `${fmtMoney(acc.marketValue)}`;

  const unEl = $('metricUnrealized');
  unEl.textContent = fmtSigned(acc.unrealizedPnl, 0);
  unEl.className = `metric-value mono ${dirClass(acc.unrealizedPnl)}`;

  const reEl = $('metricRealized');
  reEl.textContent = fmtSigned(acc.realizedPnl, 0);
  reEl.className = `metric-value mono ${dirClass(acc.realizedPnl)}`;

  const retEl = $('metricReturn');
  retEl.textContent = `${fmtSigned(acc.totalReturnPct, 2)}%`;
  retEl.className = `metric-value mono ${dirClass(acc.totalReturnPct)}`;
  $('metricInitialCash').textContent = `初始: ${fmtMoney(acc.initialCash)}`;

  $('modalCashSummary').textContent =
    `目前總現金: ${fmtMoney(acc.cash)} TWD | 可用: ${fmtMoney(acc.availableCash)} TWD | 保留: ${fmtMoney(acc.reservedCash)} TWD`;
}

function renderWatchlist(data) {
  const tbody = $('watchlistBody');
  const quotes = data.market.quotes || {};
  const focused = data.focusedSymbol;

  const rowsHtml = (data.watchlist || [])
    .map((item) => {
      const q = quotes[item.symbol];
      const price = q?.price ?? null;
      const prevPrice = state.prevPrices.get(item.symbol);
      let flashClass = '';
      if (price !== null && prevPrice !== undefined && price !== prevPrice) {
        flashClass = price > prevPrice ? 'flash-up' : 'flash-down';
      }
      if (price !== null) state.prevPrices.set(item.symbol, price);

      const cls = dirClass(q?.change ?? 0);
      const isActive = item.symbol === focused ? 'active' : '';
      return `
        <tr class="watch-row ${isActive} ${flashClass}" data-symbol="${escapeHtml(item.symbol)}">
          <td>
            <strong class="mono">${escapeHtml(item.symbol)}</strong>
            <div class="muted" style="font-size:11px">${escapeHtml(q?.name || item.name || '')}</div>
          </td>
          <td class="num mono ${cls}"><strong>${fmtPrice(price)}</strong></td>
          <td class="num mono ${cls}">${q ? fmtSigned(q.change, 2) : '--'}</td>
          <td class="num mono ${cls}">${q ? `${fmtSigned(q.changePct, 2)}%` : '--'}</td>
          <td class="num mono">${q ? fmtMoney(q.volume) : '--'}</td>
          <td class="num">
            <button type="button" class="btn btn-xs remove-watch-btn" data-remove="${escapeHtml(item.symbol)}" title="移除自選">✕</button>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.innerHTML = rowsHtml || '<tr><td colspan="6" class="muted">尚無自選股</td></tr>';
}

function renderFocus(data) {
  const sym = data.focusedSymbol;
  const q = (data.market.quotes || {})[sym];

  $('focusSymbol').textContent = sym || '----';
  $('focusName').textContent = q?.name || sym || '--';
  $('focusMarket').textContent = q?.market ? q.market.toUpperCase() : '--';
  $('focusMeta').textContent = q
    ? `搓合: ${q.tradeTime || '--'} | 總量: ${fmtMoney(q.volume)} 張 | 輪詢: ${fmtTime(q.polledAt)}`
    : '等待行情中...';

  const cls = dirClass(q?.change ?? 0);
  const priceEl = $('focusPrice');
  priceEl.textContent = fmtPrice(q?.price);
  priceEl.className = `focus-price mono ${cls}`;

  const chgEl = $('focusChange');
  chgEl.textContent = q ? `${fmtSigned(q.change, 2)} (${fmtSigned(q.changePct, 2)}%)` : '--';
  chgEl.className = `focus-change mono ${cls}`;

  $('focusOpen').textContent = fmtPrice(q?.open);
  $('focusHigh').textContent = fmtPrice(q?.high);
  $('focusLow').textContent = fmtPrice(q?.low);
  $('focusPrev').textContent = fmtPrice(q?.prevClose);
  $('focusLimitUp').textContent = fmtPrice(q?.limitUp);
  $('focusLimitDown').textContent = fmtPrice(q?.limitDown);

  renderOrderBook('bidsList', q?.bids || [], 'bid', 'up');
  renderOrderBook('asksList', q?.asks || [], 'ask', 'down');

  const orderSymbolInput = $('orderSymbol');
  if (!state.orderSymbolManual && document.activeElement !== orderSymbolInput) {
    orderSymbolInput.value = sym || '';
  }
  $('ticketStockLabel').textContent = `${sym} ${q?.name || ''}`;
  updateOrderPreview();
}

function renderOrderBook(containerId, levels, barClass, textClass) {
  const el = $(containerId);
  if (!levels.length) {
    el.innerHTML = '<div class="muted" style="font-size:11px;padding:4px">無五檔報價</div>';
    return;
  }
  const maxVol = Math.max(...levels.map((l) => l.volume), 1);
  el.innerHTML = levels
    .map((lvl) => {
      const pct = Math.min(100, Math.round((lvl.volume / maxVol) * 100));
      return `
        <div class="book-row mono" data-pick-price="${lvl.price}">
          <div class="book-bar ${barClass}" style="width:${pct}%"></div>
          <span class="${textClass}"><strong>${fmtPrice(lvl.price)}</strong></span>
          <span>${fmtMoney(lvl.volume)} 張</span>
        </div>
      `;
    })
    .join('');
}

function renderRecords(data) {
  const trades = data.trades || [];
  const orders = data.orders || [];
  const positions = data.portfolio.positions || [];

  $('openOrderCount').textContent = String(orders.filter((o) => o.status === 'OPEN').length);
  $('posCount').textContent = String(positions.length);

  $('tradesBody').innerHTML =
    trades
      .map((t) => {
        const isBuy = t.side === 'BUY';
        const sideHtml = isBuy ? '<span class="up">買進</span>' : '<span class="down">賣出</span>';
        const srcBadge = t.source === 'CLI' ? 'badge-cli' : 'badge-web';
        const pnlText = isBuy
          ? `-${fmtMoney(Math.abs(t.net_cash_delta))}`
          : `${fmtMoney(t.net_cash_delta)} (${fmtSigned(t.realized_pnl, 0)})`;
        return `
          <tr>
            <td class="mono">${fmtTime(t.executed_at)}</td>
            <td><strong class="mono">${escapeHtml(t.symbol)}</strong> <span class="muted">${escapeHtml(t.name)}</span></td>
            <td><strong>${sideHtml}</strong></td>
            <td class="num mono">${fmtMoney(t.qty)}</td>
            <td class="num mono">${fmtPrice(t.price)}</td>
            <td class="num mono ${isBuy ? '' : dirClass(t.realized_pnl)}">${pnlText}</td>
            <td><span class="badge ${srcBadge}">${escapeHtml(t.source)}</span></td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="7" class="muted">尚無買賣成交紀錄</td></tr>';

  $('ordersBody').innerHTML =
    orders
      .map((o) => {
        const isBuy = o.side === 'BUY';
        const sideLabel = `${isBuy ? '<span class="up">買</span>' : '<span class="down">賣</span>'} ${o.order_type === 'LIMIT' ? '限' : '市'}`;
        const priceLabel = o.filled_price ? fmtPrice(o.filled_price) : o.limit_price ? fmtPrice(o.limit_price) : '市價';
        const cancelBtn =
          o.status === 'OPEN'
            ? `<button type="button" class="btn btn-xs cancel-order-btn" data-cancel-id="${o.id}">撤單</button>`
            : '';
        return `
          <tr>
            <td class="mono">#${o.id}</td>
            <td><strong class="mono">${escapeHtml(o.symbol)}</strong></td>
            <td>${sideLabel}</td>
            <td class="num mono">${fmtMoney(o.qty)}</td>
            <td class="num mono">${priceLabel}</td>
            <td class="mono">${escapeHtml(o.status)}</td>
            <td><span class="badge ${o.source === 'CLI' ? 'badge-cli' : 'badge-web'}">${escapeHtml(o.source)}</span></td>
            <td class="num">${cancelBtn}</td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="8" class="muted">尚無委託單</td></tr>';

  $('positionsBody').innerHTML =
    positions
      .map((p) => {
        const cls = dirClass(p.unrealizedPnl);
        return `
          <tr>
            <td><strong class="mono">${escapeHtml(p.symbol)}</strong> <span class="muted">${escapeHtml(p.name)}</span></td>
            <td class="num mono">${fmtMoney(p.qty)} / ${fmtMoney(p.availableQty)}</td>
            <td class="num mono">${fmtPrice(p.avg_cost)}</td>
            <td class="num mono ${dirClass(p.change)}">${fmtPrice(p.lastPrice)}</td>
            <td class="num mono">${fmtMoney(p.marketValue)}</td>
            <td class="num mono ${cls}">${fmtSigned(p.unrealizedPnl, 0)} (${fmtSigned(p.unrealizedPnlPct, 2)}%)</td>
            <td class="num">
              ${
                p.availableQty > 0
                  ? `<button type="button" class="btn btn-xs btn-sell quick-close-btn" data-close-sym="${escapeHtml(p.symbol)}" data-close-qty="${p.availableQty}">市價賣出</button>`
                  : ''
              }
            </td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="7" class="muted">目前無庫存持倉</td></tr>';
}

function renderFeeds(data) {
  const tape = data.market.marketTape || [];
  $('tapeBody').innerHTML =
    tape
      .map((t) => {
        const sideClass = t.side === 'BUY' ? 'up' : t.side === 'SELL' ? 'down' : 'flat';
        const sideLabel = t.side === 'BUY' ? '外盤買' : t.side === 'SELL' ? '內盤賣' : '中性';
        return `
          <tr>
            <td class="mono">${escapeHtml(t.tradeTime)}</td>
            <td><strong class="mono">${escapeHtml(t.symbol)}</strong></td>
            <td class="${sideClass}">${sideLabel}</td>
            <td class="num mono ${sideClass}">${fmtPrice(t.price)}</td>
            <td class="num mono">${fmtMoney(t.deltaLots)}</td>
            <td class="num mono">${fmtMoney(t.totalVolume)}</td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="6" class="muted">等待盤中逐秒成交明細（收盤後無新增量）</td></tr>';

  const activities = data.activities || [];
  $('activityList').innerHTML =
    activities
      .map(
        (a) => `
      <li>
        <span class="muted">${fmtTime(a.created_at)}</span>
        <span class="badge ${a.source === 'CLI' ? 'badge-cli' : 'badge-web'}">${escapeHtml(a.source)}</span>
        <span>${escapeHtml(a.detail)}</span>
      </li>
    `
      )
      .join('') || '<li class="muted">尚無操作日誌</li>';

  const ledger = data.cashLedger || [];
  $('cashLedgerList').innerHTML =
    ledger
      .map(
        (l) => `
      <li>
        <span class="muted">${fmtTime(l.created_at)}</span>
        <span class="badge">${escapeHtml(l.kind)}</span>
        <span class="${l.amount >= 0 ? 'up' : 'down'}">${fmtSigned(l.amount, 0)}</span>
        <span>餘額 ${fmtMoney(l.balance_after)}</span>
        <span class="muted">${escapeHtml(l.note)}</span>
      </li>
    `
      )
      .join('') || '<li class="muted">無異動紀錄</li>';
}

function updateOrderPreview() {
  if (!state.data) return;
  const sym = ($('orderSymbol').value || '').trim().toUpperCase();
  const q = (state.data.market.quotes || {})[sym];
  const orderType = $('orderType').value;
  const unit = $('orderUnit').value;
  const rawQty = Number($('orderQty').value || 0);
  const shares = unit === 'lots' ? rawQty * 1000 : rawQty;
  const limitPrice = Number($('orderPrice').value || 0);
  const refPrice =
    orderType === 'LIMIT' && limitPrice > 0
      ? limitPrice
      : state.orderSide === 'BUY'
      ? q?.bestAsk || q?.price || 0
      : q?.bestBid || q?.price || 0;

  if (!shares || !refPrice) {
    $('orderPreview').textContent = `股數: ${shares || 0} 股 | 預估金額: --`;
    return;
  }

  const acc = state.data.portfolio.account;
  const gross = shares * refPrice;
  const minFee = shares < 1000 ? acc.oddLotMinFee : acc.minFee;
  const fee = Math.max(minFee, Math.floor(gross * acc.feeRate * acc.feeDiscount));
  const taxRate = /^00\d{2,}/.test(sym) ? acc.etfTaxRate : acc.taxRate;
  const tax = state.orderSide === 'SELL' ? Math.floor(gross * taxRate) : 0;
  const total = state.orderSide === 'BUY' ? gross + fee : gross - fee - tax;

  $('orderPreview').textContent =
    `${shares.toLocaleString('en-US')} 股 × ${fmtPrice(refPrice)} = ${fmtMoney(gross)} | 費: ${fee}${tax ? ` | 稅: ${tax}` : ''} | 預估淨額: ${fmtMoney(total)} TWD`;
}

function renderAll(data) {
  state.data = data;
  renderTopBar(data);
  renderPortfolio(data);
  renderWatchlist(data);
  renderFocus(data);
  renderRecords(data);
  renderFeeds(data);
}

// Event Listeners
document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.orderSide = btn.dataset.side;
    document.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.remove('active-buy', 'active-sell');
    });
    btn.classList.add(state.orderSide === 'BUY' ? 'active-buy' : 'active-sell');
    const submitBtn = $('submitOrderBtn');
    submitBtn.className = `btn btn-block ${state.orderSide === 'BUY' ? 'btn-buy' : 'btn-sell'}`;
    submitBtn.textContent = state.orderSide === 'BUY' ? '送出模擬買進' : '送出模擬賣出';
    updateOrderPreview();
  });
});

$('orderType').addEventListener('change', () => {
  const isLimit = $('orderType').value === 'LIMIT';
  const priceInput = $('orderPrice');
  priceInput.disabled = !isLimit;
  if (isLimit && !priceInput.value && state.data) {
    const sym = ($('orderSymbol').value || '').trim().toUpperCase();
    const q = (state.data.market.quotes || {})[sym];
    if (q?.price) priceInput.value = q.price;
  }
  updateOrderPreview();
});

$('orderSymbol').addEventListener('input', () => {
  state.orderSymbolManual = true;
  updateOrderPreview();
});
$('orderQty').addEventListener('input', updateOrderPreview);
$('orderUnit').addEventListener('change', updateOrderPreview);
$('orderPrice').addEventListener('input', updateOrderPreview);

document.querySelectorAll('[data-qty]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('orderQty').value = btn.dataset.qty;
    $('orderUnit').value = btn.dataset.unit;
    updateOrderPreview();
  });
});

$('addWatchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sym = $('addWatchInput').value.trim().toUpperCase();
  if (!sym) return;
  try {
    await api('/api/watchlist', { method: 'POST', body: JSON.stringify({ symbol: sym, source: 'WEB' }) });
    $('addWatchInput').value = '';
    showToast(`已加入自選股 ${sym}`);
  } catch (err) {
    showToast(`加入失敗: ${err.message}`);
  }
});

$('watchlistBody').addEventListener('click', async (e) => {
  const removeBtn = e.target.closest('.remove-watch-btn');
  if (removeBtn) {
    e.stopPropagation();
    const sym = removeBtn.dataset.remove;
    try {
      await api(`/api/watchlist/${encodeURIComponent(sym)}?source=WEB`, { method: 'DELETE' });
      showToast(`已移除自選股 ${sym}`);
    } catch (err) {
      showToast(err.message);
    }
    return;
  }
  const row = e.target.closest('.watch-row');
  if (row) {
    const sym = row.dataset.symbol;
    state.orderSymbolManual = false;
    try {
      await api('/api/focus', { method: 'POST', body: JSON.stringify({ symbol: sym, source: 'WEB' }) });
    } catch (err) {
      showToast(err.message);
    }
  }
});

// Pick price from order book
document.querySelector('.orderbook-wrap').addEventListener('click', (e) => {
  const row = e.target.closest('[data-pick-price]');
  if (!row) return;
  $('orderType').value = 'LIMIT';
  $('orderPrice').disabled = false;
  $('orderPrice').value = row.dataset.pickPrice;
  updateOrderPreview();
});

$('orderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fb = $('orderFeedback');
  fb.textContent = '';
  const sym = $('orderSymbol').value.trim().toUpperCase();
  const orderType = $('orderType').value;
  const unit = $('orderUnit').value;
  const rawQty = Number($('orderQty').value);
  const qty = unit === 'lots' ? rawQty * 1000 : rawQty;
  const limitPrice = orderType === 'LIMIT' ? Number($('orderPrice').value) : null;

  try {
    const res = await api('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        symbol: sym,
        side: state.orderSide,
        orderType,
        qty,
        limitPrice,
        source: 'WEB'
      })
    });
    state.orderSymbolManual = false;
    fb.className = 'feedback-msg ok';
    fb.textContent = res.trade
      ? `成交 #${res.trade.id}: ${res.trade.symbol} ${res.trade.side} ${res.trade.qty}股 @ ${res.trade.price}`
      : `委託成功 #${res.order.id} (等待限價撮合)`;
  } catch (err) {
    fb.className = 'feedback-msg err';
    fb.textContent = err.message;
  }
});

$('ordersBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('.cancel-order-btn');
  if (!btn) return;
  try {
    await api(`/api/orders/${btn.dataset.cancelId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ source: 'WEB' })
    });
    showToast(`已撤銷委託 #${btn.dataset.cancelId}`);
  } catch (err) {
    showToast(err.message);
  }
});

$('positionsBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('.quick-close-btn');
  if (!btn) return;
  const symbol = btn.dataset.closeSym;
  const qty = Number(btn.dataset.closeQty);
  try {
    const res = await api('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ symbol, side: 'SELL', orderType: 'MARKET', qty, source: 'WEB' })
    });
    showToast(res.trade ? `已平倉 ${symbol} ${qty}股 @ ${res.trade.price}` : `已送出賣出委託 ${symbol}`);
  } catch (err) {
    showToast(err.message);
  }
});

$('pollIntervalSelect').addEventListener('change', async (e) => {
  try {
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({ pollIntervalMs: Number(e.target.value), source: 'WEB' })
    });
    showToast(`更新頻率已調整為 ${Number(e.target.value) / 1000} 秒`);
  } catch (err) {
    showToast(err.message);
  }
});

// Tabs
document.querySelectorAll('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(btn.dataset.tab).classList.add('active');
  });
});

document.querySelectorAll('[data-feed-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-feed-tab]').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.feed-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(btn.dataset.feedTab).classList.add('active');
  });
});

// Cash Modal
$('openCashModalBtn').addEventListener('click', () => $('cashModal').classList.remove('hidden'));
$('closeCashModalBtn').addEventListener('click', () => $('cashModal').classList.add('hidden'));
document.querySelector('#cashModal .modal-backdrop').addEventListener('click', () => $('cashModal').classList.add('hidden'));

document.querySelectorAll('.cash-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('cashAmount').value = btn.dataset.val;
  });
});

$('cashAdjustForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fb = $('cashFeedback');
  try {
    await api('/api/cash', {
      method: 'POST',
      body: JSON.stringify({
        action: $('cashAction').value,
        amount: Number($('cashAmount').value),
        source: 'WEB'
      })
    });
    fb.className = 'feedback-msg ok';
    fb.textContent = '虛擬資金已更新';
  } catch (err) {
    fb.className = 'feedback-msg err';
    fb.textContent = err.message;
  }
});

$('resetAccountForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fb = $('cashFeedback');
  try {
    await api('/api/account/reset', {
      method: 'POST',
      body: JSON.stringify({
        initialCash: Number($('resetCashInput').value),
        source: 'WEB'
      })
    });
    fb.className = 'feedback-msg ok';
    fb.textContent = '模擬帳戶已重置';
  } catch (err) {
    fb.className = 'feedback-msg err';
    fb.textContent = err.message;
  }
});

// Connect SSE stream
function connectSse() {
  const es = new EventSource('/api/events');
  es.onopen = () => {
    const pill = $('sseStatus');
    pill.textContent = '● LIVE 即時同步';
    pill.classList.remove('offline');
  };
  es.addEventListener('state', (ev) => {
    const data = JSON.parse(ev.data);
    renderAll(data);
  });
  es.addEventListener('fills', (ev) => {
    const fills = JSON.parse(ev.data);
    for (const f of fills) {
      const t = f.trade;
      showToast(`成交通知: ${t.symbol} ${t.side === 'BUY' ? '買進' : '賣出'} ${t.qty}股 @ ${t.price}`);
    }
  });
  es.onerror = () => {
    const pill = $('sseStatus');
    pill.textContent = '○ 重新連線中';
    pill.classList.add('offline');
  };
}

connectSse();
