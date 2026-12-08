const TWSE_MIS_URL = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp';

function toNum(val) {
  if (val === null || val === undefined || val === '' || val === '-') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function round(val, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function parseBookLevels(priceStr, volStr) {
  if (!priceStr || !volStr) return [];
  const prices = String(priceStr).split('_');
  const vols = String(volStr).split('_');
  const levels = [];
  for (let i = 0; i < Math.min(prices.length, vols.length, 5); i += 1) {
    const p = toNum(prices[i]);
    const v = toNum(vols[i]);
    if (p !== null && p > 0 && v !== null && v >= 0) {
      levels.push({ price: round(p, 4), volume: Math.trunc(v) });
    }
  }
  return levels;
}

export function getTaiwanMarketSession(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const weekday = map.weekday;
  const hh = Number(map.hour === '24' ? 0 : map.hour);
  const mm = Number(map.minute);
  const ss = Number(map.second);
  const totalMin = hh * 60 + mm;
  const timeStr = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;

  if (weekday === 'Sat' || weekday === 'Sun') {
    return { phase: 'CLOSED', label: '週末休市', isOpen: false, taipeiTime: timeStr };
  }
  if (totalMin >= 510 && totalMin < 540) {
    return { phase: 'PRE_OPEN', label: '盤前試撮', isOpen: false, taipeiTime: timeStr };
  }
  if (totalMin >= 540 && totalMin <= 810) {
    return { phase: 'INTRADAY', label: '盤中即時', isOpen: true, taipeiTime: timeStr };
  }
  if (totalMin > 810 && totalMin <= 870) {
    return { phase: 'POST_MARKET', label: '盤後定價/零股', isOpen: false, taipeiTime: timeStr };
  }
  return { phase: 'CLOSED', label: '已收盤', isOpen: false, taipeiTime: timeStr };
}

export function parseMisQuote(raw, prevQuote = null, feedTime = null) {
  if (!raw || !raw.c || !raw.ex) return null;

  const symbol = String(raw.c).trim();
  const market = String(raw.ex).trim().toLowerCase();
  const prevClose = toNum(raw.y);
  const rawZ = toNum(raw.z);
  const rawPz = toNum(raw.pz);
  const rawOz = toNum(raw.oz);
  const bids = parseBookLevels(raw.b, raw.g);
  const asks = parseBookLevels(raw.a, raw.f);

  let price = null;
  let priceSource = 'none';
  if (rawZ !== null && rawZ > 0) {
    price = round(rawZ, 4);
    priceSource = 'trade';
  } else if (rawPz !== null && rawPz > 0) {
    price = round(rawPz, 4);
    priceSource = 'trial';
  } else if (rawOz !== null && rawOz > 0) {
    price = round(rawOz, 4);
    priceSource = 'post';
  } else if (bids[0]?.price > 0 || asks[0]?.price > 0) {
    price = bids[0]?.price ?? asks[0].price;
    priceSource = 'book';
  } else if (prevQuote?.price > 0) {
    price = prevQuote.price;
    priceSource = 'cached';
  } else if (prevClose !== null && prevClose > 0) {
    price = round(prevClose, 4);
    priceSource = 'prevClose';
  }

  const change = price !== null && prevClose !== null ? round(price - prevClose, 4) : 0;
  const changePct = price !== null && prevClose ? round((change / prevClose) * 100, 2) : 0;

  return {
    symbol,
    market,
    name: raw.n || prevQuote?.name || symbol,
    fullName: raw.nf || raw.n || symbol,
    price,
    priceSource,
    prevClose: prevClose !== null ? round(prevClose, 4) : null,
    open: toNum(raw.o),
    high: toNum(raw.h),
    low: toNum(raw.l),
    limitUp: toNum(raw.u),
    limitDown: toNum(raw.w),
    volume: toNum(raw.v) ?? 0,
    tickVolume: toNum(raw.tv) ?? toNum(raw.s) ?? 0,
    postPrice: rawOz,
    postTime: raw.ot || null,
    tradeTime: raw.t || raw['%'] || '',
    tradeDate: raw.d || '',
    feedTime,
    change,
    changePct,
    bids,
    asks,
    bestBid: bids[0]?.price ?? null,
    bestAsk: asks[0]?.price ?? null,
    polledAt: new Date().toISOString()
  };
}

const MAX_MATCH_QUOTE_AGE_MS = 1_000;

function isRecentTaipeiTime(date, time, nowMs) {
  if (!/^\d{8}$/.test(date) || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)) return false;
  const isoDate = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
  const ageMs = nowMs - Date.parse(`${isoDate}T${time}+08:00`);
  return ageMs >= 0 && ageMs <= MAX_MATCH_QUOTE_AGE_MS;
}

export function isFreshMisQuote(quote, now, afterHours) {
  if (!quote || !isRecentTaipeiTime(quote.tradeDate, quote.feedTime, now.getTime())) return false;
  if (afterHours) {
    return quote.postPrice > 0 && quote.postTime >= '13:30:00' &&
      isRecentTaipeiTime(quote.tradeDate, quote.postTime, now.getTime());
  }
  return quote.price > 0 && (quote.priceSource === 'trade' || quote.priceSource === 'book') &&
    quote.tradeTime >= '09:00:00' && quote.tradeTime <= '13:30:00' &&
    isRecentTaipeiTime(quote.tradeDate, quote.tradeTime, now.getTime());
}

export class TwseMarketFeed {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 4500 } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.quotes = new Map(); // symbol -> parsed quote
    this.indices = new Map(); // t00 / o00 -> parsed quote
    this.marketCache = new Map(); // symbol -> 'tse' | 'otc'
    this.marketTape = []; // newest first
    this.lastFetchStatus = {
      ok: true,
      error: null,
      latencyMs: 0,
      updatedAt: null,
      sysTime: null
    };
  }

  async #fetchExCh(exChList) {
    if (!exChList.length) return { msgArray: [], queryTime: {} };
    const url = `${TWSE_MIS_URL}?ex_ch=${encodeURIComponent(exChList.join('|'))}&json=1&delay=0&_=${Date.now()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const start = performance.now();
    try {
      const res = await this.fetchImpl(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Referer: 'https://mis.twse.com.tw/stock/fibest.jsp',
          Accept: 'application/json, text/javascript, */*; q=0.01'
        },
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`TWSE HTTP ${res.status}`);
      }
      const json = await res.json();
      if (json.rtcode && json.rtcode !== '0000') {
        throw new Error(`TWSE rtcode ${json.rtcode}: ${json.rtmessage || ''}`);
      }
      this.lastFetchStatus = {
        ok: true,
        error: null,
        latencyMs: Math.round(performance.now() - start),
        updatedAt: new Date().toISOString(),
        sysTime: json.queryTime?.sysTime || null
      };
      return json;
    } catch (err) {
      this.lastFetchStatus = {
        ok: false,
        error: err.message || String(err),
        latencyMs: Math.round(performance.now() - start),
        updatedAt: new Date().toISOString(),
        sysTime: this.lastFetchStatus.sysTime
      };
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async resolveSymbol(rawSymbol) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[0-9A-Z]{4,7}$/.test(symbol)) {
      throw new Error(`無效的台股代碼: ${rawSymbol}`);
    }

    const cachedMarket = this.marketCache.get(symbol);
    if (cachedMarket) {
      const cachedQuote = this.quotes.get(symbol);
      if (cachedQuote) return cachedQuote;
    }

    const json = await this.#fetchExCh([`tse_${symbol}.tw`, `otc_${symbol}.tw`]);
    const valid = (json.msgArray || []).find((item) => item && item.c === symbol && (item.ex === 'tse' || item.ex === 'otc'));
    if (!valid) {
      throw new Error(`查無台股代碼 ${symbol}（已查詢上市 TSE 與上櫃 OTC）`);
    }

    const parsed = parseMisQuote(valid, this.quotes.get(symbol), json.queryTime?.sysTime);
    this.marketCache.set(symbol, parsed.market);
    this.quotes.set(symbol, parsed);
    return parsed;
  }

  async pollSymbols(symbolsWithMarket) {
    const exChSet = new Set(['tse_t00.tw', 'otc_o00.tw']);
    for (const item of symbolsWithMarket) {
      const sym = String(item.symbol).trim().toUpperCase();
      const market = item.market || this.marketCache.get(sym);
      if (market === 'tse' || market === 'otc') {
        this.marketCache.set(sym, market);
        exChSet.add(`${market}_${sym}.tw`);
      } else {
        exChSet.add(`tse_${sym}.tw`);
        exChSet.add(`otc_${sym}.tw`);
      }
    }

    const json = await this.#fetchExCh(Array.from(exChSet));
    const updatedQuotes = [];
    const feedTime = json.queryTime?.sysTime;

    for (const raw of json.msgArray || []) {
      if (!raw || !raw.c || !raw.ex) continue;
      if (raw.c === 't00' || raw.c === 'o00') {
        const prevIdx = this.indices.get(raw.c);
        const parsedIdx = parseMisQuote(raw, prevIdx, feedTime);
        if (parsedIdx) this.indices.set(raw.c, parsedIdx);
        continue;
      }

      const prev = this.quotes.get(raw.c);
      const parsed = parseMisQuote(raw, prev, feedTime);
      if (!parsed) continue;
      this.marketCache.set(parsed.symbol, parsed.market);
      this.quotes.set(parsed.symbol, parsed);
      updatedQuotes.push(parsed);

      this.#recordMarketTape(prev, parsed);
    }

    return {
      quotes: updatedQuotes,
      indices: Array.from(this.indices.values()),
      status: this.lastFetchStatus
    };
  }

  #recordMarketTape(prev, curr) {
    if (!prev || curr.price === null) return;
    const volDelta = (curr.volume ?? 0) - (prev.volume ?? 0);
    const timeChanged = curr.tradeTime && curr.tradeTime !== prev.tradeTime;
    const priceChanged = curr.price !== prev.price;

    if (volDelta > 0 || (timeChanged && curr.tickVolume > 0) || priceChanged) {
      const lots = volDelta > 0 ? volDelta : curr.tickVolume || 0;
      let side = 'NEUTRAL';
      if (curr.bestAsk !== null && curr.price >= curr.bestAsk) {
        side = 'BUY';
      } else if (curr.bestBid !== null && curr.price <= curr.bestBid) {
        side = 'SELL';
      } else if (prev.bestAsk !== null && curr.price >= prev.bestAsk) {
        side = 'BUY';
      } else if (prev.bestBid !== null && curr.price <= prev.bestBid) {
        side = 'SELL';
      }

      this.marketTape.unshift({
        id: `${Date.now()}-${curr.symbol}-${Math.random().toString(36).slice(2, 6)}`,
        symbol: curr.symbol,
        name: curr.name,
        side,
        price: curr.price,
        deltaLots: lots,
        totalVolume: curr.volume,
        tradeTime: curr.tradeTime || curr.polledAt.slice(11, 19),
        polledAt: curr.polledAt
      });

      if (this.marketTape.length > 120) {
        this.marketTape.length = 120;
      }
    }
  }

  getQuote(symbol) {
    return this.quotes.get(String(symbol).trim().toUpperCase()) || null;
  }

  getSnapshot() {
    return {
      quotes: Object.fromEntries(this.quotes.entries()),
      indices: Array.from(this.indices.values()),
      marketTape: this.marketTape.slice(0, 60),
      feedStatus: this.lastFetchStatus,
      session: getTaiwanMarketSession()
    };
  }
}
