import { BrokerAdapter } from './base.mjs';
import { getTaiwanMarketSession, isFreshMisQuote } from '../market/twse.mjs';
import { nowIso } from '../store.mjs';

function round2(val) {
  return Math.round(val * 100) / 100;
}

export function isEtfSymbol(symbol) {
  return /^00\d{2,}/.test(String(symbol || '').trim().toUpperCase());
}

export function computeFee(grossAmount, qty, account) {
  const raw = Math.floor(grossAmount * account.fee_rate * account.fee_discount);
  const minFee = qty < 1000 ? account.odd_lot_min_fee : account.min_fee;
  return Math.max(minFee, raw);
}

export function computeTax(grossAmount, symbol, account) {
  const rate = isEtfSymbol(symbol) ? account.etf_tax_rate : account.tax_rate;
  return Math.floor(grossAmount * rate);
}

export class PaperBroker extends BrokerAdapter {
  constructor({ store, marketFeed }) {
    super();
    this.store = store;
    this.marketFeed = marketFeed;
  }

  get name() {
    return 'paper';
  }

  getReservedCash(excludeOrderId = null) {
    const openBuys = this.store
      .listOpenOrders()
      .filter((o) => o.side === 'BUY' && o.order_type === 'LIMIT' && o.id !== excludeOrderId);
    const acc = this.store.getAccount();
    let reserved = 0;
    for (const o of openBuys) {
      const remQty = o.qty - o.filled_qty;
      const gross = remQty * Number(o.limit_price || 0);
      reserved += gross + computeFee(gross, remQty, acc);
    }
    return round2(reserved);
  }

  getReservedShares(symbol, excludeOrderId = null) {
    const openSells = this.store
      .listOpenOrders()
      .filter((o) => o.side === 'SELL' && o.symbol === symbol && o.id !== excludeOrderId);
    return openSells.reduce((sum, o) => sum + (o.qty - o.filled_qty), 0);
  }

  async placeOrder({
    symbol,
    side,
    orderType = 'MARKET',
    qty,
    limitPrice = null,
    stopPrice = null,
    source = 'CLI',
    note = ''
  }) {
    const cleanSymbol = String(symbol || '').trim().toUpperCase();
    const cleanSide = String(side || '').trim().toUpperCase();
    const cleanType = String(orderType || 'MARKET').trim().toUpperCase();
    const shares = Number(qty);

    if (!['BUY', 'SELL'].includes(cleanSide)) {
      throw new Error(`無效買賣方向: ${side}（必須為 BUY 或 SELL）`);
    }
    if (!['MARKET', 'LIMIT'].includes(cleanType)) {
      throw new Error(`無效委託類別: ${orderType}（必須為 MARKET 或 LIMIT）`);
    }
    if (!Number.isInteger(shares) || shares <= 0) {
      throw new Error(`無效股數: ${qty}（必須為正整數股數）`);
    }

    let parsedLimit = null;
    if (cleanType === 'LIMIT') {
      parsedLimit = Number(limitPrice);
      if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
        throw new Error(`限價單必須提供有效的正數價格: ${limitPrice}`);
      }
      parsedLimit = Math.round(parsedLimit * 100) / 100;
    }

    let parsedStop = null;
    if (stopPrice !== null && stopPrice !== undefined) {
      parsedStop = Number(stopPrice);
      if (cleanSide !== 'SELL' || cleanType !== 'LIMIT') {
        throw new Error('停損價目前只支援 SELL LIMIT 委託');
      }
      if (!Number.isFinite(parsedStop) || parsedStop <= 0) {
        throw new Error(`停損單必須提供有效的正數價格: ${stopPrice}`);
      }
      parsedStop = Math.round(parsedStop * 100) / 100;
      if (parsedStop >= parsedLimit) {
        throw new Error(`停損價 ${parsedStop} 必須低於停利限價 ${parsedLimit}`);
      }
    }

    // Resolve symbol and latest quote
    let quote = this.marketFeed.getQuote(cleanSymbol);
    if (!quote || quote.price === null) {
      quote = await this.marketFeed.resolveSymbol(cleanSymbol);
    }

    const acc = this.store.getAccount();
    const refPrice = parsedLimit ?? (cleanSide === 'BUY' ? (quote.bestAsk || quote.price) : (quote.bestBid || quote.price));
    if (!refPrice || refPrice <= 0) {
      throw new Error(`無法取得 ${cleanSymbol} 有效參考價格`);
    }

    if (cleanSide === 'BUY') {
      const estGross = shares * refPrice;
      const estFee = computeFee(estGross, shares, acc);
      const estTotal = estGross + estFee;
      const availableCash = acc.cash - this.getReservedCash();
      if (availableCash < estTotal) {
        throw new Error(
          `可用虛擬資金不足：需要約 ${Math.ceil(estTotal).toLocaleString('en-US')} TWD，目前可用 ${Math.floor(availableCash).toLocaleString('en-US')} TWD`
        );
      }
    } else {
      const pos = this.store.getPosition(cleanSymbol);
      const heldQty = pos ? pos.qty : 0;
      const reservedQty = this.getReservedShares(cleanSymbol);
      const availableQty = heldQty - reservedQty;
      if (availableQty < shares) {
        throw new Error(
          `${cleanSymbol} 可賣出庫存不足：欲賣 ${shares.toLocaleString('en-US')} 股，目前可用 ${availableQty.toLocaleString('en-US')} 股（持有 ${heldQty} / 委託中 ${reservedQty}）`
        );
      }
    }

    const ts = nowIso();
    const order = this.store.transaction(() => {
      // Ensure symbol is tracked in watchlist if user trades it or leave watchlist untouched?
      // Keeping watchlist explicit is cleaner; name/market stored on order.
      const info = this.store.db
        .prepare(`
          INSERT INTO orders (
            symbol, market, name, side, order_type, qty, filled_qty, limit_price, stop_price, filled_price, status, source, note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, 'OPEN', ?, ?, ?, ?)
        `)
        .run(cleanSymbol, quote.market, quote.name, cleanSide, cleanType, shares, parsedLimit, parsedStop, source, note, ts, ts);

      const created = this.store.getOrder(info.lastInsertRowid);
      const priceLabel = cleanType === 'LIMIT'
        ? `@ ${parsedLimit}${parsedStop === null ? '' : ` / 停損 ${parsedStop}`}`
        : '市價';
      this.store.addActivity(
        source,
        `ORDER_${cleanSide}`,
        `${cleanSymbol} ${quote.name} ${cleanSide === 'BUY' ? '買進' : '賣出'} ${shares} 股 (${priceLabel})`
      );
      return created;
    });

    // Attempt immediate match against latest quote
    const fills = await this.onTick(new Map([[cleanSymbol, quote]]));
    const updatedOrder = this.store.getOrder(order.id);
    const matchedFill = fills.find((f) => f.order.id === order.id) || null;
    return {
      order: updatedOrder,
      trade: matchedFill ? matchedFill.trade : null,
      quote
    };
  }

  async cancelOrder(orderId, source = 'CLI') {
    const id = Number(orderId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(`無效的委託單號: ${orderId}`);
    }
    return this.store.transaction(() => {
      const order = this.store.getOrder(id);
      if (!order) {
        throw new Error(`找不到委託單 #${id}`);
      }
      if (order.status !== 'OPEN') {
        throw new Error(`委託單 #${id} 目前狀態為 ${order.status}，無法撤單`);
      }
      const ts = nowIso();
      this.store.db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = ? WHERE id = ?").run(ts, id);
      this.store.addActivity(source, 'ORDER_CANCEL', `撤銷委託 #${id} (${order.symbol} ${order.side} ${order.qty} 股)`);
      return this.store.getOrder(id);
    });
  }

  async onTick(quotesMap) {
    const cfg = this.store.getConfig();
    const now = new Date();
    const session = getTaiwanMarketSession(now);
    const afterHours = session.phase === 'POST_MARKET' && cfg.afterHoursFill;
    if (!session.isOpen && !afterHours) {
      return [];
    }

    const openOrders = this.store.listOpenOrders();
    if (!openOrders.length) return [];

    const fills = [];
    for (const order of openOrders) {
      const quote = quotesMap.get(order.symbol);
      if (!isFreshMisQuote(quote, now, afterHours)) continue;

      const matchQuote = afterHours ? { ...quote, price: quote.postPrice, bestBid: null, bestAsk: null } : quote;
      const fillPrice = this.#determineFillPrice(order, matchQuote);
      if (fillPrice === null) continue;

      try {
        const result = this.#executeFill(order.id, fillPrice, quote);
        if (result) fills.push(result);
      } catch (err) {
        this.store.transaction(() => {
          this.store.db
            .prepare("UPDATE orders SET status = 'REJECTED', note = ?, updated_at = ? WHERE id = ? AND status = 'OPEN'")
            .run(err.message || '撮合失敗', nowIso(), order.id);
          this.store.addActivity('ENGINE', 'ORDER_REJECT', `委託 #${order.id} 撮合失敗: ${err.message}`);
        });
      }
    }
    return fills;
  }

  #determineFillPrice(order, quote) {
    const ask1 = quote.bestAsk && quote.bestAsk > 0 ? quote.bestAsk : null;
    const bid1 = quote.bestBid && quote.bestBid > 0 ? quote.bestBid : null;
    const last = quote.price && quote.price > 0 ? quote.price : null;

    if (order.order_type === 'MARKET') {
      return order.side === 'BUY' ? (ask1 || last) : (bid1 || last);
    }

    // LIMIT order
    const limit = Number(order.limit_price);
    if (order.side === 'BUY') {
      if (ask1 !== null && ask1 <= limit) return ask1;
      if (last !== null && last <= limit) return Math.min(limit, last);
      return null;
    } else {
      const stop = Number(order.stop_price);
      if (Number.isFinite(stop) && stop > 0) {
        if (bid1 !== null && bid1 <= stop) return bid1;
        if (bid1 === null && last !== null && last <= stop) return last;
      }
      if (bid1 !== null && bid1 >= limit) return bid1;
      if (last !== null && last >= limit) return Math.max(limit, last);
      return null;
    }
  }

  #executeFill(orderId, fillPrice, quote) {
    return this.store.transaction(() => {
      const order = this.store.getOrder(orderId);
      if (!order || order.status !== 'OPEN') return null;

      const acc = this.store.getAccount();
      const qty = order.qty - order.filled_qty;
      const gross = round2(qty * fillPrice);
      const fee = computeFee(gross, qty, acc);
      const tax = order.side === 'SELL' ? computeTax(gross, order.symbol, acc) : 0;
      const ts = nowIso();

      let newCash = acc.cash;
      let netCashDelta = 0;
      let realizedPnl = 0;

      if (order.side === 'BUY') {
        const totalCost = round2(gross + fee);
        const reservedOther = this.getReservedCash(order.id);
        if (acc.cash - reservedOther < totalCost) {
          throw new Error(`交割資金不足（需 ${totalCost.toLocaleString('en-US')} TWD）`);
        }
        netCashDelta = -totalCost;
        newCash = round2(acc.cash + netCashDelta);

        const pos = this.store.getPosition(order.symbol);
        if (!pos) {
          this.store.db
            .prepare(`
              INSERT INTO positions (symbol, market, name, qty, avg_cost, realized_pnl, updated_at)
              VALUES (?, ?, ?, ?, ?, 0, ?)
            `)
            .run(order.symbol, quote.market, quote.name, qty, Math.round((totalCost / qty) * 1000000) / 1000000, ts);
        } else {
          const newQty = pos.qty + qty;
          const totalBasis = pos.qty * pos.avg_cost + totalCost;
          const newAvg = Math.round((totalBasis / newQty) * 1000000) / 1000000;
          this.store.db
            .prepare('UPDATE positions SET market = ?, name = ?, qty = ?, avg_cost = ?, updated_at = ? WHERE symbol = ?')
            .run(quote.market, quote.name, newQty, newAvg, ts, order.symbol);
        }
      } else {
        const pos = this.store.getPosition(order.symbol);
        if (!pos || pos.qty < qty) {
          throw new Error(`庫存股數不足（欲賣 ${qty} 股）`);
        }
        const netProceeds = round2(gross - fee - tax);
        netCashDelta = netProceeds;
        newCash = round2(acc.cash + netCashDelta);

        const costBasis = pos.avg_cost * qty;
        realizedPnl = round2(netProceeds - costBasis);
        const newQty = pos.qty - qty;
        const newRealized = round2((pos.realized_pnl || 0) + realizedPnl);

        if (newQty <= 0) {
          this.store.db
            .prepare('UPDATE positions SET qty = 0, avg_cost = 0, realized_pnl = ?, updated_at = ? WHERE symbol = ?')
            .run(newRealized, ts, order.symbol);
        } else {
          this.store.db
            .prepare('UPDATE positions SET qty = ?, realized_pnl = ?, updated_at = ? WHERE symbol = ?')
            .run(newQty, newRealized, ts, order.symbol);
        }
      }

      this.store.db.prepare('UPDATE account SET cash = ?, updated_at = ? WHERE id = 1').run(newCash, ts);
      this.store.db
        .prepare(`
          INSERT INTO cash_ledger (kind, amount, balance_after, note, source, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          order.side === 'BUY' ? 'BUY_FILL' : 'SELL_FILL',
          netCashDelta,
          newCash,
          `${order.symbol} ${order.side} ${qty}股 @ ${fillPrice}`,
          order.source,
          ts
        );

      this.store.db
        .prepare(`
          UPDATE orders
          SET filled_qty = qty, filled_price = ?, status = 'FILLED', updated_at = ?
          WHERE id = ?
        `)
        .run(fillPrice, ts, order.id);

      const tradeInfo = this.store.db
        .prepare(`
          INSERT INTO trades (
            order_id, symbol, market, name, side, qty, price, gross_amount, fee, tax, net_cash_delta, realized_pnl, source, executed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          order.id,
          order.symbol,
          quote.market,
          quote.name,
          order.side,
          qty,
          fillPrice,
          gross,
          fee,
          tax,
          netCashDelta,
          realizedPnl,
          order.source,
          ts
        );

      this.store.addActivity(
        order.source,
        `FILL_${order.side}`,
        `成交 #${tradeInfo.lastInsertRowid}: ${order.symbol} ${quote.name} ${order.side === 'BUY' ? '買進' : '賣出'} ${qty} 股 @ ${fillPrice} (手續費 ${fee}${tax ? `, 稅 ${tax}` : ''})`
      );

      const trade = this.store.db.prepare('SELECT * FROM trades WHERE id = ?').get(tradeInfo.lastInsertRowid);
      const updatedOrder = this.store.getOrder(order.id);
      return { order: updatedOrder, trade };
    });
  }

  getPortfolioSummary(quotesMap) {
    const acc = this.store.getAccount();
    const rawPositions = this.store.listPositions();
    const allPosRows = this.store.db.prepare('SELECT COALESCE(SUM(realized_pnl), 0) AS total_realized FROM positions').get();
    const realizedPnl = round2(allPosRows.total_realized || 0);

    let marketValue = 0;
    let totalCostBasis = 0;
    const positions = rawPositions.map((pos) => {
      const quote = quotesMap.get(pos.symbol) || null;
      const lastPrice = quote?.price ?? pos.avg_cost;
      const mv = round2(pos.qty * lastPrice);
      const costBasis = round2(pos.qty * pos.avg_cost);
      const unrealizedPnl = round2(mv - costBasis);
      const unrealizedPnlPct = costBasis > 0 ? round2((unrealizedPnl / costBasis) * 100) : 0;
      const reservedQty = this.getReservedShares(pos.symbol);

      marketValue += mv;
      totalCostBasis += costBasis;

      return {
        ...pos,
        name: quote?.name || pos.name || pos.symbol,
        lastPrice,
        change: quote?.change ?? 0,
        changePct: quote?.changePct ?? 0,
        marketValue: mv,
        costBasis,
        unrealizedPnl,
        unrealizedPnlPct,
        reservedQty,
        availableQty: pos.qty - reservedQty
      };
    });

    marketValue = round2(marketValue);
    const reservedCash = this.getReservedCash();
    const availableCash = round2(acc.cash - reservedCash);
    const totalEquity = round2(acc.cash + marketValue);
    const unrealizedPnl = round2(marketValue - totalCostBasis);
    const totalPnl = round2(unrealizedPnl + realizedPnl);
    const totalReturnPct = acc.initial_cash > 0 ? round2(((totalEquity - acc.initial_cash) / acc.initial_cash) * 100) : 0;

    return {
      account: {
        cash: round2(acc.cash),
        availableCash,
        reservedCash,
        initialCash: round2(acc.initial_cash),
        marketValue,
        totalEquity,
        unrealizedPnl,
        realizedPnl,
        totalPnl,
        totalReturnPct,
        feeRate: acc.fee_rate,
        feeDiscount: acc.fee_discount,
        minFee: acc.min_fee,
        oddLotMinFee: acc.odd_lot_min_fee,
        taxRate: acc.tax_rate,
        etfTaxRate: acc.etf_tax_rate,
        updatedAt: acc.updated_at
      },
      positions
    };
  }
}
