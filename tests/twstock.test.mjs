import assert from 'node:assert/strict';
import test from 'node:test';
import { computeFee, computeTax, PaperBroker } from '../src/broker/paper.mjs';
import { executeCliCommand } from '../src/cli.mjs';
import { isFreshMisQuote, parseMisQuote, TwseMarketFeed } from '../src/market/twse.mjs';
import { createAppServer } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

const marketTime = new Date('2026-12-08T02:00:00Z');

function createMockFeed(initialQuotes = {}) {
  const queryTime = { sysTime: '10:00:00' };
  const quoteDb = {
    '2330': {
      ex: 'tse',
      c: '2330',
      n: '台積電',
      z: '1000.0000',
      y: '990.0000',
      o: '995.0000',
      h: '1010.0000',
      l: '990.0000',
      u: '1085.0000',
      w: '891.0000',
      v: '12000',
      tv: '5',
      t: '10:00:00',
      b: '999.0000_998.0000_',
      g: '100_200_',
      a: '1000.0000_1005.0000_',
      f: '50_80_'
    },
    '0050': {
      ex: 'tse',
      c: '0050',
      n: '元大台灣50',
      z: '100.0000',
      y: '99.0000',
      o: '99.5000',
      h: '101.0000',
      l: '99.0000',
      u: '108.5000',
      w: '89.5000',
      v: '5000',
      tv: '10',
      t: '10:00:00',
      b: '99.9000_',
      g: '100_',
      a: '100.0000_',
      f: '100_'
    },
    '6488': {
      ex: 'otc',
      c: '6488',
      n: '環球晶',
      z: '500.0000',
      y: '510.0000',
      o: '508.0000',
      h: '512.0000',
      l: '498.0000',
      u: '561.0000',
      w: '459.0000',
      v: '3000',
      tv: '2',
      t: '10:00:00',
      b: '499.0000_',
      g: '20_',
      a: '500.0000_',
      f: '15_'
    },
    ...initialQuotes
  };

  const fetchImpl = async (urlStr) => {
    const url = new URL(urlStr);
    const exCh = url.searchParams.get('ex_ch') || '';
    const parts = exCh.split('|');
    const msgArray = parts.map((p) => {
      const m = /^(tse|otc)_([^.]+)\.tw$/.exec(p);
      if (!m) return { c: '', z: '-' };
      const [, ex, sym] = m;
      if (sym === 't00' && ex === 'tse') {
        return { ex: 'tse', c: 't00', n: '發行量加權股價指數', z: '23000.00', y: '22900.00', t: '10:00:00' };
      }
      if (sym === 'o00' && ex === 'otc') {
        return { ex: 'otc', c: 'o00', n: '櫃買指數', z: '250.00', y: '249.00', t: '10:00:00' };
      }
      const item = quoteDb[sym];
      if (item && item.ex === ex) {
        return { d: '20261208', ...item };
      }
      return { c: '', z: '-' };
    });

    return {
      ok: true,
      status: 200,
      async json() {
        return { rtcode: '0000', msgArray, queryTime: { ...queryTime } };
      }
    };
  };

  const feed = new TwseMarketFeed({ fetchImpl });
  return { feed, quoteDb, queryTime };
}

test('parseMisQuote parses TWSE bid/ask and falls back when z is "-"', () => {
  const first = parseMisQuote({
    ex: 'tse',
    c: '2330',
    n: '台積電',
    z: '1000.0000',
    y: '980.0000',
    b: '999.0000_998.0000_',
    g: '10_20_',
    a: '1000.0000_1005.0000_',
    f: '5_15_',
    v: '1234'
  });
  assert.equal(first.price, 1000);
  assert.equal(first.change, 20);
  assert.equal(first.bids.length, 2);
  assert.equal(first.asks[0].price, 1000);

  const second = parseMisQuote(
    {
      ex: 'tse',
      c: '2330',
      n: '台積電',
      z: '-',
      y: '980.0000',
      v: '1234'
    },
    first
  );
  assert.equal(second.price, 1000);
  assert.equal(second.priceSource, 'cached');
});

test('parseMisQuote replaces a cached pre-open trial price with the live intraday book', () => {
  const preOpen = parseMisQuote({
    ex: 'tse',
    c: '2355',
    n: '敬鵬',
    z: '-',
    pz: '65.5000',
    y: '67.0000',
    d: '20261208',
    t: '08:40:00',
    b: '65.4000_',
    g: '10_',
    a: '65.5000_',
    f: '12_'
  });
  assert.equal(preOpen.price, 65.5);
  assert.equal(preOpen.priceSource, 'trial');

  const intraday = parseMisQuote(
    {
      ex: 'tse',
      c: '2355',
      n: '敬鵬',
      z: '-',
      pz: '-',
      y: '67.0000',
      o: '67.6000',
      h: '71.7000',
      l: '65.2000',
      d: '20261208',
      t: '09:21:56',
      v: '34353',
      b: '69.1000_',
      g: '26_',
      a: '69.2000_',
      f: '9_'
    },
    preOpen
  );

  assert.equal(intraday.price, 69.1);
  assert.equal(intraday.priceSource, 'book');
});

test('matching accepts only quote and feed timestamps within the last second', () => {
  const now = new Date('2026-12-08T02:00:01.001Z');
  const quote = { price: 100, priceSource: 'trade', tradeDate: '20261208', tradeTime: '10:00:01', feedTime: '10:00:01' };
  assert.equal(isFreshMisQuote(quote, now, false), true);
  assert.equal(isFreshMisQuote({ ...quote, feedTime: '10:00:00' }, now, false), false, 'feed 1.001 s old');
  assert.equal(isFreshMisQuote({ ...quote, tradeTime: '10:00:00' }, now, false), false, 'trade 1.001 s old');
  assert.equal(isFreshMisQuote({ ...quote, tradeTime: '10:00:02' }, now, false), false, 'future trade timestamp');
  assert.equal(isFreshMisQuote(quote, new Date('2026-12-08T02:00:02.000Z'), false), true, 'exactly 1 s old');
});

test('PaperBroker handles market buy/sell, limit orders, fees, ETF tax, and accounting invariant', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: marketTime });
  const store = new Store(':memory:');
  const { feed, quoteDb } = createMockFeed();
  const broker = new PaperBroker({ store, marketFeed: feed });

  // Customize virtual cash to 2,000,000
  store.resetAccount(2_000_000, 'TEST');

  // Buy 1000 shares of 0050 (ETF) @ ask1=100
  const buyRes = await broker.placeOrder({
    symbol: '0050',
    side: 'BUY',
    orderType: 'MARKET',
    qty: 1000,
    source: 'TEST'
  });
  assert.equal(buyRes.order.status, 'FILLED');
  assert.equal(buyRes.trade.price, 100);
  const expectedFee = computeFee(100_000, 1000, store.getAccount());
  assert.equal(buyRes.trade.fee, expectedFee);
  assert.equal(buyRes.trade.tax, 0);

  // Place limit sell @ 110 -> remains OPEN and reserves 1000 shares
  const limitSell = await broker.placeOrder({
    symbol: '0050',
    side: 'SELL',
    orderType: 'LIMIT',
    qty: 1000,
    limitPrice: 110,
    source: 'TEST'
  });
  assert.equal(limitSell.order.status, 'OPEN');

  // Cannot oversell reserved shares
  await assert.rejects(
    () =>
      broker.placeOrder({
        symbol: '0050',
        side: 'SELL',
        orderType: 'MARKET',
        qty: 1,
        source: 'TEST'
      }),
    /庫存不足/
  );

  // Price moves up to 110 -> next poll fills limit sell
  quoteDb['0050'].z = '110.0000';
  quoteDb['0050'].b = '110.0000_';
  quoteDb['0050'].a = '110.5000_';
  quoteDb['0050'].v = '5200';
  await feed.pollSymbols([{ symbol: '0050', market: 'tse' }]);
  const fills = await broker.onTick(feed.quotes);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].order.status, 'FILLED');
  assert.equal(fills[0].trade.tax, computeTax(110_000, '0050', store.getAccount()));
  assert.equal(fills[0].trade.tax, 110); // 0.1% ETF tax

  const summary = broker.getPortfolioSummary(feed.quotes);
  assert.equal(summary.positions.length, 0);
  assert.equal(
    Math.round((summary.account.totalEquity - summary.account.initialCash) * 100) / 100,
    summary.account.totalPnl
  );
  assert.ok(summary.account.realizedPnl > 0);
  store.close();
});

test('PaperBroker bracket sell triggers its stop while preserving the take-profit limit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: marketTime });
  const store = new Store(':memory:');
  const { feed, quoteDb } = createMockFeed();
  const broker = new PaperBroker({ store, marketFeed: feed });

  store.resetAccount(2_000_000, 'TEST');
  await broker.placeOrder({
    symbol: '0050',
    side: 'BUY',
    orderType: 'MARKET',
    qty: 1000,
    source: 'TEST'
  });

  const bracket = await broker.placeOrder({
    symbol: '0050',
    side: 'SELL',
    orderType: 'LIMIT',
    qty: 1000,
    limitPrice: 110,
    stopPrice: 95,
    source: 'TEST'
  });
  assert.equal(bracket.order.status, 'OPEN');
  assert.equal(bracket.order.limit_price, 110);
  assert.equal(bracket.order.stop_price, 95);

  quoteDb['0050'].z = '94.5000';
  quoteDb['0050'].b = '94.5000_';
  quoteDb['0050'].a = '94.6000_';
  await feed.pollSymbols([{ symbol: '0050', market: 'tse' }]);
  const fills = await broker.onTick(feed.quotes);

  assert.equal(fills.length, 1);
  assert.equal(fills[0].order.status, 'FILLED');
  assert.equal(fills[0].trade.price, 94.5);
  assert.equal(broker.getPortfolioSummary(feed.quotes).positions.length, 0);
  store.close();
});

test('PaperBroker leaves a marketable limit open until the feed timestamp is fresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: marketTime });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { feed, queryTime } = createMockFeed();
  const broker = new PaperBroker({ store, marketFeed: feed });

  queryTime.sysTime = '09:58:00';
  const { order } = await broker.placeOrder({ symbol: '0050', side: 'BUY', orderType: 'LIMIT', qty: 100, limitPrice: 100 });
  assert.equal(order.status, 'OPEN');
  assert.equal(store.listTrades().length, 0);

  queryTime.sysTime = '10:00:00';
  await feed.pollSymbols([{ symbol: '0050', market: 'tse' }]);
  const fills = await broker.onTick(feed.quotes);
  assert.equal(fills[0].trade.price, 100);
});

test('PaperBroker ignores stale, previous-day, and trial quotes for an open stop', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: marketTime });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { feed, quoteDb, queryTime } = createMockFeed();
  const broker = new PaperBroker({ store, marketFeed: feed });
  await broker.placeOrder({ symbol: '0050', side: 'BUY', qty: 100 });
  const { order } = await broker.placeOrder({ symbol: '0050', side: 'SELL', orderType: 'LIMIT', qty: 100, limitPrice: 110, stopPrice: 95 });
  const underlying = quoteDb['0050'];
  const request = [{ symbol: '0050', market: 'tse' }];

  for (const override of [
    { t: '09:58:00' },
    { t: '10:00:45' },
    { d: '20261207' },
    { t: '' },
    { z: '-', pz: '94.50' }
  ]) {
    quoteDb['0050'] = { ...underlying, z: '94.50', b: '94.50_', a: '94.60_', ...override };
    await feed.pollSymbols(request);
    assert.deepEqual(await broker.onTick(feed.quotes), [], JSON.stringify(override));
    assert.equal(store.getOrder(order.id).status, 'OPEN');
  }

  quoteDb['0050'] = { ...underlying, z: '94.50', b: '94.50_', a: '94.60_' };
  await feed.pollSymbols(request);
  t.mock.timers.tick(16_000);
  assert.equal((await broker.onTick(feed.quotes)).length, 0);

  quoteDb['0050'].t = queryTime.sysTime = '10:00:16';
  await feed.pollSymbols(request);
  const fills = await broker.onTick(feed.quotes);
  assert.equal(fills[0].trade.price, 94.5);
  assert.equal(store.listTrades().length, 2);
});

test('PaperBroker uses a fresh post-market print only when after-hours matching is enabled', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: marketTime });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { feed, quoteDb, queryTime } = createMockFeed();
  const broker = new PaperBroker({ store, marketFeed: feed });
  const { order } = await broker.placeOrder({ symbol: '0050', side: 'BUY', orderType: 'LIMIT', qty: 100, limitPrice: 90 });

  t.mock.timers.setTime(Date.parse('2026-12-08T06:30:00Z'));
  queryTime.sysTime = '14:30:00';
  quoteDb['0050'].z = '85.00';
  quoteDb['0050'].t = '13:30:00';
  quoteDb['0050'].a = '85.00_';
  await feed.pollSymbols([{ symbol: '0050', market: 'tse' }]);
  assert.equal((await broker.onTick(feed.quotes)).length, 0);

  quoteDb['0050'].oz = '89.00';
  quoteDb['0050'].ot = '14:30:00';
  await feed.pollSymbols([{ symbol: '0050', market: 'tse' }]);
  store.setAppState('after_hours_fill', 'false');
  assert.equal((await broker.onTick(feed.quotes)).length, 0);

  store.setAppState('after_hours_fill', 'true');
  const fills = await broker.onTick(feed.quotes);
  assert.equal(fills[0].order.id, order.id);
  assert.equal(fills[0].trade.price, 89);
});

test('Server does not match against a cached symbol missing from its latest poll', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: marketTime });
  const { feed, quoteDb } = createMockFeed();
  const app = createAppServer({ dbPath: ':memory:', port: 0, pidPath: null, marketFeed: feed, enablePolling: false });
  await app.start();
  t.after(() => app.stop());
  const { order } = await app.broker.placeOrder({ symbol: '0050', side: 'BUY', orderType: 'LIMIT', qty: 100, limitPrice: 90 });

  const marketable = { ...quoteDb['0050'], z: '89.00', a: '89.00_' };
  quoteDb['0050'] = marketable;
  await feed.pollSymbols([{ symbol: '0050', market: 'tse' }]);
  delete quoteDb['0050'];
  await app.runPollTick();
  assert.equal(app.store.getOrder(order.id).status, 'OPEN');

  quoteDb['0050'] = marketable;
  await app.runPollTick();
  assert.equal(app.store.getOrder(order.id).filled_price, 89);
});

test('Server + live CLI commands operate running app (cash, focus, watch, buy/sell, cancel)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: marketTime });
  const { feed } = createMockFeed();
  const app = createAppServer({
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    marketFeed: feed,
    pidPath: null,
    enablePolling: true
  });
  const info = await app.start();

  try {
    // Adjust virtual cash freely via CLI
    await executeCliCommand(['cash', 'set', '5000000'], { baseUrl: info.url, jsonMode: true });
    await executeCliCommand(['cash', 'deposit', '500000'], { baseUrl: info.url, jsonMode: true });
    let state = await (await fetch(`${info.url}/api/state`)).json();
    assert.equal(state.portfolio.account.cash, 5_500_000);
    assert.equal(state.portfolio.account.initialCash, 5_500_000);

    // Focus switches live UI state
    await executeCliCommand(['focus', '6488'], { baseUrl: info.url, jsonMode: true });
    state = await (await fetch(`${info.url}/api/state`)).json();
    assert.equal(state.focusedSymbol, '6488');
    assert.equal(state.market.quotes['6488'].market, 'otc');

    // Buy 1 lot (1000 shares) of 2330 via CLI
    await executeCliCommand(['buy', '2330', '1', '--lot'], { baseUrl: info.url, jsonMode: true });
    state = await (await fetch(`${info.url}/api/state`)).json();
    assert.equal(state.trades.length, 1);
    assert.equal(state.trades[0].symbol, '2330');
    assert.equal(state.trades[0].qty, 1000);
    assert.equal(state.trades[0].source, 'CLI');
    assert.equal(state.portfolio.positions[0].qty, 1000);

    // Place a limit buy below market and cancel via CLI
    await executeCliCommand(['buy', '2330', '500', '--price', '900'], { baseUrl: info.url, jsonMode: true });
    state = await (await fetch(`${info.url}/api/state`)).json();
    const openOrder = state.orders.find((o) => o.status === 'OPEN');
    assert.ok(openOrder);
    assert.ok(state.portfolio.account.reservedCash > 450_000);

    await executeCliCommand(['cancel', String(openOrder.id)], { baseUrl: info.url, jsonMode: true });
    state = await (await fetch(`${info.url}/api/state`)).json();
    assert.equal(state.portfolio.account.reservedCash, 0);

    // Reset account with custom virtual capital
    await executeCliCommand(['reset', '--cash', '3000000'], { baseUrl: info.url, jsonMode: true });
    state = await (await fetch(`${info.url}/api/state`)).json();
    assert.equal(state.portfolio.account.cash, 3_000_000);
    assert.equal(state.trades.length, 0);
    assert.equal(state.portfolio.positions.length, 0);
  } finally {
    await app.stop();
  }
});
