import { TwseMarketFeed, getTaiwanMarketSession } from '../src/market/twse.mjs';

const sources = [
  {
    market: 'tse',
    url: 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL',
    fields: { symbol: 'Code', name: 'Name', value: 'TradeValue', close: 'ClosingPrice', high: 'HighestPrice' }
  },
  {
    market: 'otc',
    url: 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes',
    fields: { symbol: 'SecuritiesCompanyCode', name: 'CompanyName', value: 'TransactionAmount', close: 'Close', high: 'High' }
  }
];

const roundCount = 12;
const batchSize = 30;
const universeOnly = process.argv.includes('--universe-only');

function number(value) {
  return Number(String(value ?? '').trim().replaceAll(',', ''));
}

async function selectUniverse({ market, url, fields }) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('收盤資料格式不符');

  const date = rows.map((row) => String(row.Date ?? '')).filter((day) => /^\d{7}$/.test(day)).sort().at(-1);
  const bySymbol = new Map();
  for (const row of rows) {
    const symbol = String(row[fields.symbol] ?? '').trim();
    if (String(row.Date) !== date || !/^[1-9]\d{3}$/.test(symbol)) continue;
    const value = number(row[fields.value]);
    const close = number(row[fields.close]);
    const change = number(row.Change);
    if (!Number.isFinite(value) || value < 0 || !Number.isFinite(close) || close <= 0) continue;
    bySymbol.set(symbol, {
      symbol, market, name: String(row[fields.name] ?? '').trim(), value, close,
      high: number(row[fields.high]) || null, move: Math.abs(change / close) || 0
    });
  }
  if (bySymbol.size < 40) throw new Error('有效四碼股票不足，無法建立掃描名單');

  const ranked = [...bySymbol.values()].sort((a, b) => b.value - a.value || a.symbol.localeCompare(b.symbol));
  const active = ranked.slice(0, 20).map((row) => ({ ...row, group: 'active' }));
  const lowerTurnover = ranked.slice(20)
    .filter((row) => row.value >= 5_000_000 && row.value <= 150_000_000 && row.move > 0)
    .sort((a, b) => b.move - a.move || b.value - a.value)
    .slice(0, 20)
    .map((row) => ({ ...row, group: 'lowerTurnover' }));
  const priority = [...active, ...lowerTurnover];
  const prioritySymbols = new Set(priority.map(({ symbol }) => symbol));
  const rotation = ranked.filter(({ symbol }) => !prioritySymbols.has(symbol))
    .map((row) => ({ ...row, group: 'rotation' }));
  return { market, date, eligibleCount: ranked.length, priority, rotation };
}

function secondsSinceMidnight(hhmmss) {
  if (!/^\d{2}:\d{2}:\d{2}$/.test(hhmmss)) return NaN;
  const [h, m, s] = hhmmss.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

const outcomes = await Promise.allSettled(sources.map(selectUniverse));
const errors = [];
const markets = [];
for (const [index, outcome] of outcomes.entries()) {
  if (outcome.status === 'fulfilled') markets.push(outcome.value);
  else errors.push(`${sources[index].market}: ${outcome.reason.message}`);
}

const sessionAtStart = getTaiwanMarketSession();
const secondsAtStart = secondsSinceMidnight(sessionAtStart.taipeiTime);
const firstRoundWindow = 9 * 3600 + 10 * 60;
const round = Math.max(0, Math.min(roundCount - 1, Math.floor((secondsAtStart - firstRoundWindow) / (20 * 60))));
const universe = markets.flatMap(({ priority, rotation }) => [
  ...priority,
  ...(universeOnly ? [] : rotation.filter((_, index) => index % roundCount === round))
]);
const feed = new TwseMarketFeed({ timeoutMs: 8000 });
const quotes = new Map();
for (let offset = 0; !universeOnly && offset < universe.length; offset += batchSize) {
  const batch = universe.slice(offset, offset + batchSize);
  try {
    const response = await feed.pollSymbols(batch);
    for (const quote of response.quotes) quotes.set(`${quote.market}:${quote.symbol}`, quote);
  } catch (error) {
    errors.push(`${batch[0].market} ${batch[0].group}: ${error.message}`);
  }
}

const now = new Date();
const session = getTaiwanMarketSession(now);
const dayParts = new Intl.DateTimeFormat('en', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'
}).formatToParts(now);
const date = ['year', 'month', 'day'].map((part) => dayParts.find(({ type }) => type === part).value).join('');
const candidates = universe.map(({ market, symbol, name, group, value, close, high }) => {
  const q = quotes.get(`${market}:${symbol}`);
  const reference = { market, symbol, name, group, referenceTurnover: value, referenceClose: close, referenceHigh: high };
  if (!q) return { ...reference, usable: false };

  const ageSec = secondsSinceMidnight(session.taipeiTime) - secondsSinceMidnight(q.tradeTime);
  const spreadPct = q.bestBid > 0 && q.bestAsk >= q.bestBid
    ? Math.round((q.bestAsk / q.bestBid - 1) * 10000) / 100
    : null;
  const usable = session.isOpen && session.taipeiTime < '13:30:00' && q.tradeDate === date && ageSec >= 0 && ageSec <= 180 &&
    spreadPct !== null && q.volume > 0 && ['trade', 'book'].includes(q.priceSource);
  const turnoverEstimate = q.price > 0 && q.volume > 0 ? Math.round(q.price * q.volume * 1000) : null;
  return {
    ...reference, name: q.name, usable, date: q.tradeDate, time: q.tradeTime, priceSource: q.priceSource,
    price: q.price, prevClose: q.prevClose, open: q.open, high: q.high, low: q.low,
    changePct: q.changePct, volumeLots: q.volume, turnoverEstimate, limitUp: q.limitUp, limitDown: q.limitDown,
    bid: q.bestBid, ask: q.bestAsk, bidLots: q.bids[0]?.volume ?? 0, askLots: q.asks[0]?.volume ?? 0, spreadPct
  };
});

console.log(JSON.stringify({
  date, session, universeOnly, round: round + 1, roundCount, feedTime: feed.lastFetchStatus.sysTime,
  markets: markets.map(({ market, date: referenceDate, eligibleCount, priority, rotation }) => ({
    market, referenceDate, eligibleCount, priorityCount: priority.length,
    rotationSizes: Array.from({ length: roundCount }, (_, index) => Math.floor((rotation.length + roundCount - 1 - index) / roundCount))
  })),
  selected: universe.length, quoted: quotes.size, usable: candidates.filter((row) => row.usable).length,
  errors, candidates
}));
if (universe.length === 0 || (!universeOnly && quotes.size === 0)) process.exitCode = 1;
