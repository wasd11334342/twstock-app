import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

export const DEFAULT_HOST = process.env.TWSTOCK_HOST || '127.0.0.1';
export const DEFAULT_PORT = Number(process.env.TWSTOCK_PORT || 8787);
export const DEFAULT_URL = process.env.TWSTOCK_URL || `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;

export const DB_PATH = process.env.TWSTOCK_DB || path.join(DATA_DIR, 'twstock.db');
export const PID_PATH = path.join(DATA_DIR, 'server.pid');

export const DEFAULT_POLL_INTERVAL_MS = 1000;
export const MIN_POLL_INTERVAL_MS = 500;
export const MAX_POLL_INTERVAL_MS = 60000;

export const DEFAULT_INITIAL_CASH = 1_000_000;
export const DEFAULT_FEE_RATE = 0.001425;
export const DEFAULT_FEE_DISCOUNT = 0.6;
export const DEFAULT_MIN_FEE = 20;
export const DEFAULT_ODD_LOT_MIN_FEE = 1;
export const DEFAULT_STOCK_TAX_RATE = 0.003;
export const DEFAULT_ETF_TAX_RATE = 0.001;

export const DEFAULT_WATCHLIST = [
  { symbol: '2330', market: 'tse', name: '台積電' },
  { symbol: '2317', market: 'tse', name: '鴻海' },
  { symbol: '2454', market: 'tse', name: '聯發科' },
  { symbol: '0050', market: 'tse', name: '元大台灣50' },
  { symbol: '0056', market: 'tse', name: '元大高股息' },
  { symbol: '6488', market: 'otc', name: '環球晶' }
];
