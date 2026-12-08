import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  DEFAULT_HOST,
  DEFAULT_INITIAL_CASH,
  DEFAULT_PORT,
  MAX_POLL_INTERVAL_MS,
  MIN_POLL_INTERVAL_MS,
  PID_PATH,
  PUBLIC_DIR
} from './config.mjs';
import { Store } from './store.mjs';
import { TwseMarketFeed } from './market/twse.mjs';
import { PaperBroker } from './broker/paper.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

export function createAppServer({
  dbPath,
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  marketFeed = null,
  pidPath = PID_PATH,
  enablePolling = true
} = {}) {
  const store = new Store(dbPath);
  const feed = marketFeed || new TwseMarketFeed();
  const broker = new PaperBroker({ store, marketFeed: feed });

  const sseClients = new Set();
  let pollTimer = null;
  let isPolling = false;
  let tickCount = 0;
  let startedAt = Date.now();
  let isClosing = false;

  function buildStateSnapshot() {
    const config = store.getConfig();
    const watchlist = store.listWatchlist();
    const portfolio = broker.getPortfolioSummary(feed.quotes);
    const market = feed.getSnapshot();
    const orders = store.listOrders({ limit: 80 });
    const trades = store.listTrades({ limit: 80 });
    const cashLedger = store.listCashLedger(40);
    const activities = store.listActivities(40);

    return {
      serverTime: new Date().toISOString(),
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      tickCount,
      pid: process.pid,
      config,
      focusedSymbol: config.focusedSymbol,
      watchlist,
      market,
      portfolio,
      orders,
      trades,
      cashLedger,
      activities
    };
  }

  function broadcastEvent(eventName, payload) {
    if (!sseClients.size) return;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function broadcastState(eventName = 'state') {
    if (!sseClients.size) return;
    broadcastEvent(eventName, buildStateSnapshot());
  }

  async function runPollTick() {
    if (isPolling || isClosing) return;
    isPolling = true;
    try {
      const symbolMap = new Map();
      for (const w of store.listWatchlist()) {
        symbolMap.set(w.symbol, { symbol: w.symbol, market: w.market });
      }
      for (const p of store.listPositions()) {
        if (!symbolMap.has(p.symbol)) {
          symbolMap.set(p.symbol, { symbol: p.symbol, market: p.market });
        }
      }
      for (const o of store.listOpenOrders()) {
        if (!symbolMap.has(o.symbol)) {
          symbolMap.set(o.symbol, { symbol: o.symbol, market: o.market });
        }
      }
      const focused = store.getConfig().focusedSymbol;
      if (focused && !symbolMap.has(focused)) {
        symbolMap.set(focused, { symbol: focused, market: feed.marketCache.get(focused) || null });
      }

      const { quotes } = symbolMap.size > 0
        ? await feed.pollSymbols(Array.from(symbolMap.values()))
        : { quotes: [] };

      // Sync newly resolved stock names into watchlist
      for (const w of store.listWatchlist()) {
        const q = feed.getQuote(w.symbol);
        if (q && q.name && q.name !== w.name) {
          store.upsertWatchlist(w.symbol, q.market, q.name);
        }
      }

      const fills = await broker.onTick(new Map(quotes.map((quote) => [quote.symbol, quote])));
      tickCount += 1;
      broadcastState('state');
      if (fills.length > 0) {
        broadcastEvent('fills', fills);
      }
    } catch {
      // Keep SSE heartbeat/status updated even on transient upstream fetch errors
      tickCount += 1;
      broadcastState('state');
    } finally {
      isPolling = false;
    }
  }

  function schedulePoller() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!enablePolling || isClosing) return;
    const interval = store.getConfig().pollIntervalMs;
    pollTimer = setInterval(() => {
      void runPollTick();
    }, interval);
  }

  function adjustVirtualCash({ action, amount, note = '', source = 'CLI' }) {
    const val = Number(amount);
    if (!Number.isFinite(val) || val < 0) {
      throw new HttpError(400, '金額必須為大於或等於 0 的數字');
    }
    const acc = store.getAccount();
    const reserved = broker.getReservedCash();
    let newCash = acc.cash;
    let kind = 'SET';
    let ledgerAmount = val;
    let label = note;

    if (action === 'deposit' || action === 'add') {
      if (val <= 0) throw new HttpError(400, '儲值金額必須大於 0');
      newCash = acc.cash + val;
      kind = 'DEPOSIT';
      ledgerAmount = val;
      label = label || `儲值虛擬資金 +${val.toLocaleString('en-US')}`;
    } else if (action === 'withdraw') {
      if (val <= 0) throw new HttpError(400, '提領金額必須大於 0');
      if (acc.cash - val < reserved) {
        throw new HttpError(
          400,
          `提領後現金不可低於委託保留金額 (${Math.ceil(reserved).toLocaleString('en-US')} TWD)`
        );
      }
      newCash = acc.cash - val;
      kind = 'WITHDRAW';
      ledgerAmount = -val;
      label = label || `提領虛擬資金 -${val.toLocaleString('en-US')}`;
    } else if (action === 'set') {
      if (val < reserved) {
        throw new HttpError(
          400,
          `設定金額不可低於目前買單保留金額 (${Math.ceil(reserved).toLocaleString('en-US')} TWD)`
        );
      }
      newCash = val;
      kind = 'SET';
      ledgerAmount = newCash - acc.cash;
      label = label || `設定虛擬現金為 ${val.toLocaleString('en-US')}`;
    } else {
      throw new HttpError(400, `不支援的資金操作: ${action}`);
    }

    const delta = newCash - acc.cash;
    const newInitial = Math.max(0, acc.initial_cash + delta);
    const updated = store.transaction(() => {
      const result = store.updateAccountCash(newCash, {
        kind,
        amount: ledgerAmount,
        note: label,
        source,
        updateInitial: false
      });
      store.db.prepare('UPDATE account SET initial_cash = ? WHERE id = 1').run(newInitial);
      return store.getAccount();
    });
    broadcastState('state');
    return updated;
  }

  async function handleApi(req, res, urlObj) {
    const pathname = urlObj.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        tickCount,
        pollIntervalMs: store.getConfig().pollIntervalMs,
        sseClients: sseClients.size,
        feedStatus: feed.lastFetchStatus
      });
    }

    if (method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, buildStateSnapshot());
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(`event: state\ndata: ${JSON.stringify(buildStateSnapshot())}\n\n`);
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/quotes') {
      const symbolsParam = urlObj.searchParams.get('symbols') || '';
      const list = symbolsParam
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      if (!list.length) {
        return sendJson(res, 200, {
          quotes: Array.from(feed.quotes.values()),
          indices: Array.from(feed.indices.values()),
          feedStatus: feed.lastFetchStatus
        });
      }
      const items = [];
      for (const sym of list) {
        try {
          const q = await feed.resolveSymbol(sym);
          items.push(q);
        } catch (err) {
          items.push({ symbol: sym, error: err.message });
        }
      }
      return sendJson(res, 200, { quotes: items, feedStatus: feed.lastFetchStatus });
    }

    if (method === 'GET' && pathname === '/api/watchlist') {
      return sendJson(res, 200, { watchlist: store.listWatchlist() });
    }

    if (method === 'POST' && pathname === '/api/watchlist') {
      const body = await readJsonBody(req);
      const rawSymbol = String(body.symbol || '').trim().toUpperCase();
      if (!rawSymbol) throw new HttpError(400, '缺少股票代碼 symbol');
      const source = body.source || 'CLI';
      const quote = await feed.resolveSymbol(rawSymbol);
      const item = store.upsertWatchlist(quote.symbol, quote.market, quote.name);
      store.addActivity(source, 'WATCH_ADD', `加入自選股 ${quote.symbol} ${quote.name} (${quote.market.toUpperCase()})`);
      broadcastState('state');
      return sendJson(res, 200, { item, quote });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/watchlist/')) {
      const symbol = decodeURIComponent(pathname.slice('/api/watchlist/'.length)).trim().toUpperCase();
      const removed = store.removeWatchlist(symbol);
      if (!removed) throw new HttpError(404, `自選股中沒有 ${symbol}`);
      const source = urlObj.searchParams.get('source') || 'CLI';
      store.addActivity(source, 'WATCH_REMOVE', `移除自選股 ${symbol}`);
      broadcastState('state');
      return sendJson(res, 200, { removed: true, symbol });
    }

    if (method === 'POST' && pathname === '/api/focus') {
      const body = await readJsonBody(req);
      const rawSymbol = String(body.symbol || '').trim().toUpperCase();
      if (!rawSymbol) throw new HttpError(400, '缺少股票代碼 symbol');
      const source = body.source || 'CLI';
      const quote = await feed.resolveSymbol(rawSymbol);
      store.setAppState('focused_symbol', quote.symbol);
      store.addActivity(source, 'UI_FOCUS', `切換看盤焦點至 ${quote.symbol} ${quote.name}`);
      broadcastState('state');
      return sendJson(res, 200, { focusedSymbol: quote.symbol, quote });
    }

    if (method === 'GET' && pathname === '/api/orders') {
      const status = urlObj.searchParams.get('status') || null;
      const symbol = urlObj.searchParams.get('symbol') || null;
      const limit = Number(urlObj.searchParams.get('limit') || 100);
      return sendJson(res, 200, { orders: store.listOrders({ status, symbol, limit }) });
    }

    if (method === 'POST' && pathname === '/api/orders') {
      const body = await readJsonBody(req);
      const result = await broker.placeOrder({
        symbol: body.symbol,
        side: body.side,
        orderType: body.orderType || 'MARKET',
        qty: body.qty,
        limitPrice: body.limitPrice ?? null,
        stopPrice: body.stopPrice ?? null,
        source: body.source || 'CLI',
        note: body.note || ''
      });
      broadcastState('state');
      if (result.trade) {
        broadcastEvent('fills', [{ order: result.order, trade: result.trade }]);
      }
      return sendJson(res, 201, result);
    }

    if (method === 'POST' && /^\/api\/orders\/\d+\/cancel$/.test(pathname)) {
      const id = pathname.split('/')[3];
      const body = await readJsonBody(req);
      const cancelled = await broker.cancelOrder(id, body.source || 'CLI');
      broadcastState('state');
      return sendJson(res, 200, { order: cancelled });
    }

    if (method === 'GET' && pathname === '/api/trades') {
      const symbol = urlObj.searchParams.get('symbol') || null;
      const limit = Number(urlObj.searchParams.get('limit') || 100);
      return sendJson(res, 200, { trades: store.listTrades({ symbol, limit }) });
    }

    if (method === 'GET' && pathname === '/api/positions') {
      return sendJson(res, 200, broker.getPortfolioSummary(feed.quotes));
    }

    if (method === 'GET' && pathname === '/api/account') {
      return sendJson(res, 200, {
        ...broker.getPortfolioSummary(feed.quotes),
        cashLedger: store.listCashLedger(30)
      });
    }

    if (method === 'POST' && pathname === '/api/cash') {
      const body = await readJsonBody(req);
      const account = adjustVirtualCash({
        action: body.action || 'set',
        amount: body.amount,
        note: body.note || '',
        source: body.source || 'CLI'
      });
      return sendJson(res, 200, {
        ...broker.getPortfolioSummary(feed.quotes),
        rawAccount: account
      });
    }

    if (method === 'POST' && pathname === '/api/account/reset') {
      const body = await readJsonBody(req);
      const initialCash = body.initialCash ?? DEFAULT_INITIAL_CASH;
      const source = body.source || 'CLI';
      store.resetAccount(initialCash, source);
      broadcastState('state');
      return sendJson(res, 200, broker.getPortfolioSummary(feed.quotes));
    }

    if (method === 'POST' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const source = body.source || 'CLI';
      if (body.pollIntervalMs !== undefined) {
        const ms = Number(body.pollIntervalMs);
        if (!Number.isInteger(ms) || ms < MIN_POLL_INTERVAL_MS || ms > MAX_POLL_INTERVAL_MS) {
          throw new HttpError(400, `輪詢間隔須介於 ${MIN_POLL_INTERVAL_MS} ~ ${MAX_POLL_INTERVAL_MS} 毫秒`);
        }
        store.setAppState('poll_interval_ms', String(ms));
        store.addActivity(source, 'CONFIG_INTERVAL', `調整更新頻率為 ${ms} ms`);
        schedulePoller();
      }
      if (body.afterHoursFill !== undefined) {
        const flag = Boolean(body.afterHoursFill);
        store.setAppState('after_hours_fill', flag ? 'true' : 'false');
        store.addActivity(source, 'CONFIG_AFTER_HOURS', `盤後模擬撮合設為 ${flag ? '開啟' : '關閉'}`);
      }
      if (body.feeDiscount !== undefined) {
        const disc = Number(body.feeDiscount);
        if (!Number.isFinite(disc) || disc <= 0 || disc > 1) {
          throw new HttpError(400, '手續費折數須介於 0.01 ~ 1.0');
        }
        store.db.prepare('UPDATE account SET fee_discount = ?, updated_at = ? WHERE id = 1').run(
          disc,
          new Date().toISOString()
        );
        store.addActivity(source, 'CONFIG_FEE', `手續費折數調整為 ${disc}`);
      }
      broadcastState('state');
      return sendJson(res, 200, { config: store.getConfig(), account: broker.getPortfolioSummary(feed.quotes).account });
    }

    if (method === 'POST' && pathname === '/api/shutdown') {
      sendJson(res, 200, { ok: true, message: 'Server shutting down' });
      setTimeout(() => {
        void stop();
      }, 50);
      return;
    }

    throw new HttpError(404, `Unknown API endpoint: ${method} ${pathname}`);
  }

  function handleStatic(req, res, urlObj) {
    let relPath = urlObj.pathname === '/' ? '/index.html' : urlObj.pathname;
    relPath = path.posix.normalize(relPath).replace(/^\/+/, '');
    const fullPath = path.resolve(PUBLIC_DIR, relPath);
    if (!fullPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(fullPath).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (urlObj.pathname.startsWith('/api/')) {
        await handleApi(req, res, urlObj);
      } else {
        handleStatic(req, res, urlObj);
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      if (!res.headersSent) {
        sendJson(res, status, { error: err.message || 'Internal server error' });
      }
    }
  });

  async function start() {
    startedAt = Date.now();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (pidPath) {
      fs.mkdirSync(path.dirname(pidPath), { recursive: true });
      fs.writeFileSync(
        pidPath,
        JSON.stringify({
          pid: process.pid,
          host: address.address,
          port: address.port,
          startedAt: new Date(startedAt).toISOString()
        }),
        'utf-8'
      );
    }

    if (enablePolling) {
      await runPollTick();
      schedulePoller();
    }

    return {
      host: address.address,
      port: address.port,
      url: `http://${address.address}:${address.port}`
    };
  }

  async function stop() {
    if (isClosing) return;
    isClosing = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    sseClients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    if (pidPath && fs.existsSync(pidPath)) {
      try {
        const info = JSON.parse(fs.readFileSync(pidPath, 'utf-8'));
        if (info.pid === process.pid) {
          fs.unlinkSync(pidPath);
        }
      } catch {
        // Ignore
      }
    }
    store.close();
  }

  return {
    server,
    store,
    feed,
    broker,
    start,
    stop,
    runPollTick,
    buildStateSnapshot
  };
}
