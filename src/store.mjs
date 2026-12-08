import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DB_PATH,
  DEFAULT_ETF_TAX_RATE,
  DEFAULT_FEE_DISCOUNT,
  DEFAULT_FEE_RATE,
  DEFAULT_INITIAL_CASH,
  DEFAULT_MIN_FEE,
  DEFAULT_ODD_LOT_MIN_FEE,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STOCK_TAX_RATE,
  DEFAULT_WATCHLIST
} from './config.mjs';

export function nowIso() {
  return new Date().toISOString();
}

export class Store {
  constructor(dbPath = DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.txDepth = 0;
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.#migrate();
    this.#seedDefaults();
  }

  close() {
    this.db.close();
  }

  transaction(fn) {
    if (this.txDepth > 0) {
      return fn();
    }
    this.txDepth += 1;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if already rolled back
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cash REAL NOT NULL,
        initial_cash REAL NOT NULL,
        fee_rate REAL NOT NULL,
        fee_discount REAL NOT NULL,
        min_fee REAL NOT NULL,
        odd_lot_min_fee REAL NOT NULL,
        tax_rate REAL NOT NULL,
        etf_tax_rate REAL NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cash_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        amount REAL NOT NULL,
        balance_after REAL NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'SYSTEM',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watchlist (
        symbol TEXT PRIMARY KEY,
        market TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        symbol TEXT PRIMARY KEY,
        market TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        qty INTEGER NOT NULL,
        avg_cost REAL NOT NULL,
        realized_pnl REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        market TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        side TEXT NOT NULL,
        order_type TEXT NOT NULL,
        qty INTEGER NOT NULL,
        filled_qty INTEGER NOT NULL DEFAULT 0,
        limit_price REAL,
        stop_price REAL,
        filled_price REAL,
        status TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'CLI',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        market TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        side TEXT NOT NULL,
        qty INTEGER NOT NULL,
        price REAL NOT NULL,
        gross_amount REAL NOT NULL,
        fee REAL NOT NULL,
        tax REAL NOT NULL,
        net_cash_delta REAL NOT NULL,
        realized_pnl REAL NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'CLI',
        executed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const orderColumns = this.db.prepare('PRAGMA table_info(orders)').all();
    if (!orderColumns.some((column) => column.name === 'stop_price')) {
      this.db.exec('ALTER TABLE orders ADD COLUMN stop_price REAL;');
    }
  }

  #seedDefaults() {
    const existingAccount = this.db.prepare('SELECT id FROM account WHERE id = 1').get();
    if (!existingAccount) {
      const ts = nowIso();
      this.db.prepare(`
        INSERT INTO account (
          id, cash, initial_cash, fee_rate, fee_discount, min_fee, odd_lot_min_fee, tax_rate, etf_tax_rate, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        DEFAULT_INITIAL_CASH,
        DEFAULT_INITIAL_CASH,
        DEFAULT_FEE_RATE,
        DEFAULT_FEE_DISCOUNT,
        DEFAULT_MIN_FEE,
        DEFAULT_ODD_LOT_MIN_FEE,
        DEFAULT_STOCK_TAX_RATE,
        DEFAULT_ETF_TAX_RATE,
        ts
      );

      this.db.prepare(`
        INSERT INTO cash_ledger (kind, amount, balance_after, note, source, created_at)
        VALUES ('INIT', ?, ?, '初始虛擬資金', 'SYSTEM', ?)
      `).run(DEFAULT_INITIAL_CASH, DEFAULT_INITIAL_CASH, ts);
    }

    const watchCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM watchlist').get().cnt;
    if (watchCount === 0) {
      const ts = nowIso();
      const stmt = this.db.prepare(`
        INSERT INTO watchlist (symbol, market, name, sort_order, added_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      DEFAULT_WATCHLIST.forEach((item, idx) => {
        stmt.run(item.symbol, item.market, item.name, idx + 1, ts);
      });
    }

    this.ensureAppState('focused_symbol', DEFAULT_WATCHLIST[0].symbol);
    this.ensureAppState('poll_interval_ms', String(DEFAULT_POLL_INTERVAL_MS));
    this.ensureAppState('after_hours_fill', 'true');
  }

  ensureAppState(key, defaultValue) {
    const row = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get(key);
    if (!row) {
      this.db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)').run(key, defaultValue);
      return defaultValue;
    }
    return row.value;
  }

  getAppState(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setAppState(key, value) {
    this.db.prepare(`
      INSERT INTO app_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  getConfig() {
    return {
      focusedSymbol: this.getAppState('focused_symbol', '2330'),
      pollIntervalMs: Number(this.getAppState('poll_interval_ms', String(DEFAULT_POLL_INTERVAL_MS))),
      afterHoursFill: this.getAppState('after_hours_fill', 'true') === 'true'
    };
  }

  getAccount() {
    return this.db.prepare('SELECT * FROM account WHERE id = 1').get();
  }

  updateAccountCash(newCash, { kind, amount, note = '', source = 'CLI', updateInitial = false } = {}) {
    return this.transaction(() => {
      const acc = this.getAccount();
      const ts = nowIso();
      const cleanCash = Math.max(0, Math.round(Number(newCash) * 100) / 100);
      const initialCash = updateInitial ? cleanCash : acc.initial_cash;
      this.db.prepare('UPDATE account SET cash = ?, initial_cash = ?, updated_at = ? WHERE id = 1').run(
        cleanCash,
        initialCash,
        ts
      );
      this.db.prepare(`
        INSERT INTO cash_ledger (kind, amount, balance_after, note, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(kind || 'SET', Number(amount ?? cleanCash), cleanCash, note, source, ts);
      this.addActivity(source, `CASH_${kind || 'SET'}`, `${note || kind} -> 現金 ${cleanCash.toLocaleString('en-US')} TWD`);
      return this.getAccount();
    });
  }

  resetAccount(initialCash = DEFAULT_INITIAL_CASH, source = 'CLI') {
    const amount = Number(initialCash);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('Initial cash must be a non-negative number');
    }
    return this.transaction(() => {
      const ts = nowIso();
      this.db.prepare('DELETE FROM positions').run();
      this.db.prepare('DELETE FROM orders').run();
      this.db.prepare('DELETE FROM trades').run();
      this.db.prepare('DELETE FROM cash_ledger').run();
      this.db.prepare('UPDATE account SET cash = ?, initial_cash = ?, updated_at = ? WHERE id = 1').run(
        amount,
        amount,
        ts
      );
      this.db.prepare(`
        INSERT INTO cash_ledger (kind, amount, balance_after, note, source, created_at)
        VALUES ('RESET', ?, ?, '重置虛擬帳戶', ?, ?)
      `).run(amount, amount, source, ts);
      this.addActivity(source, 'ACCOUNT_RESET', `重置虛擬帳戶，初始資金 ${amount.toLocaleString('en-US')} TWD`);
      return this.getAccount();
    });
  }

  listCashLedger(limit = 50) {
    return this.db.prepare('SELECT * FROM cash_ledger ORDER BY id DESC LIMIT ?').all(limit);
  }

  listWatchlist() {
    return this.db.prepare('SELECT * FROM watchlist ORDER BY sort_order ASC, symbol ASC').all();
  }

  getWatchItem(symbol) {
    return this.db.prepare('SELECT * FROM watchlist WHERE symbol = ?').get(symbol);
  }

  upsertWatchlist(symbol, market, name = '') {
    const existing = this.getWatchItem(symbol);
    if (existing) {
      if (name && existing.name !== name) {
        this.db.prepare('UPDATE watchlist SET market = ?, name = ? WHERE symbol = ?').run(market, name, symbol);
      }
      return this.getWatchItem(symbol);
    }
    const maxOrder = this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM watchlist').get().m;
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO watchlist (symbol, market, name, sort_order, added_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(symbol, market, name, maxOrder + 1, ts);
    return this.getWatchItem(symbol);
  }

  removeWatchlist(symbol) {
    const res = this.db.prepare('DELETE FROM watchlist WHERE symbol = ?').run(symbol);
    return res.changes > 0;
  }

  listPositions() {
    return this.db.prepare('SELECT * FROM positions WHERE qty > 0 ORDER BY symbol ASC').all();
  }

  getPosition(symbol) {
    return this.db.prepare('SELECT * FROM positions WHERE symbol = ?').get(symbol);
  }

  listOrders({ status = null, symbol = null, limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (symbol) {
      clauses.push('symbol = ?');
      params.push(symbol);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    return this.db.prepare(`SELECT * FROM orders ${where} ORDER BY id DESC LIMIT ?`).all(...params);
  }

  listOpenOrders() {
    return this.db.prepare("SELECT * FROM orders WHERE status = 'OPEN' ORDER BY id ASC").all();
  }

  getOrder(id) {
    return this.db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(id));
  }

  listTrades({ symbol = null, limit = 100 } = {}) {
    if (symbol) {
      return this.db
        .prepare('SELECT * FROM trades WHERE symbol = ? ORDER BY id DESC LIMIT ?')
        .all(symbol, limit);
    }
    return this.db.prepare('SELECT * FROM trades ORDER BY id DESC LIMIT ?').all(limit);
  }

  addActivity(source, action, detail) {
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO activity_log (source, action, detail, created_at)
      VALUES (?, ?, ?, ?)
    `).run(source, action, detail, ts);
    // Keep table bounded
    this.db.exec(`
      DELETE FROM activity_log
      WHERE id NOT IN (SELECT id FROM activity_log ORDER BY id DESC LIMIT 200);
    `);
  }

  listActivities(limit = 40) {
    return this.db.prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT ?').all(limit);
  }
}
