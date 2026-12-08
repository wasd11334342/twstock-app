import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HOST, DEFAULT_INITIAL_CASH, DEFAULT_PORT, DEFAULT_URL, PID_PATH } from './config.mjs';
import { createAppServer } from './server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '../bin/twstock.mjs');

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
};

function colorNum(val, text) {
  const n = Number(val);
  if (!Number.isFinite(n) || n === 0) return text;
  return n > 0 ? `${C.red}${text}${C.reset}` : `${C.green}${text}${C.reset}`;
}

function fmtMoney(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  return Math.round(Number(n)).toLocaleString('en-US');
}

function fmtPrice(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtTaipeiTime(isoStr) {
  if (!isoStr) return '--:--:--';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(11, 19);
  return d.toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function fmtSigned(n, digits = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  const v = Number(n);
  const p = v > 0 ? '+' : '';
  return `${p}${v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token.startsWith('-') && token.length === 2) {
      const key = token.slice(1);
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

async function apiRequest(baseUrl, pathStr, { method = 'GET', body = null } = {}) {
  let res;
  try {
    res = await fetch(`${baseUrl}${pathStr}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== null ? JSON.stringify(body) : undefined
    });
  } catch (err) {
    const e = new Error(`無法連線至運行中的應用程式 (${baseUrl})。請先執行: twstock start`);
    e.code = 'APP_NOT_RUNNING';
    e.cause = err;
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function printHelp() {
  console.log(`
${C.bold}${C.cyan}TWSTOCK 台股即時看盤與模擬交易 CLI${C.reset}

${C.bold}應用程式生命週期:${C.reset}
  twstock start [--port 8787] [--no-open]     背景啟動應用程式並開啟即時看盤畫面
  twstock serve [--port 8787] [--open]        前景啟動伺服器（適合除錯/觀察日誌）
  twstock open                                開啟已啟動的 Web Dashboard 畫面
  twstock status                              查看伺服器、市場狀態與帳戶總覽
  twstock stop                                優雅關閉運行中的應用程式

${C.bold}在應用程式開啟時即時操作指令:${C.reset}
  twstock focus <代號>                        切換開啟中的畫面焦點到指定股票
  twstock watch list                          查看自選股報價列表
  twstock watch add <代號>                    加入自選股並同步更新畫面
  twstock watch rm <代號>                     移除自選股
  twstock quote <代號...> [--stream]          查詢即時行情與五檔 (--stream 每秒即時刷新)

${C.bold}模擬下單與紀錄:${C.reset}
  twstock buy <代號> <數量> [--lot] [--price <限價>]    買進（預設單位為股，加 --lot 為張）
  twstock sell <代號> <數量> [--lot] [--price <限價>] [--stop <停損價>]
                                                    賣出；同時給限價與停損價即為停利/停損括號單
  twstock cancel <委託單號>                            撤銷未成交限價單
  twstock orders [--status OPEN|FILLED]               查看委託單紀錄
  twstock trades [--limit 20]                         查看買進/賣出成交紀錄
  twstock positions                                   查看目前持倉與未實現損益

${C.bold}虛擬資產管理 (自由設定):${C.reset}
  twstock account                                     查看虛擬資產總覽與近期資金流水
  twstock cash set <金額>                             直接設定目前虛擬現金餘額
  twstock cash deposit <金額>                         儲值增加虛擬資金
  twstock cash withdraw <金額>                        提領減少虛擬資金
  twstock reset [--cash 1000000]                      重置所有持倉/紀錄並指定初始虛擬資金

${C.bold}設定與互動模式:${C.reset}
  twstock config interval <毫秒>                      調整每秒行情更新頻率 (如 1000)
  twstock config after-hours <on|off>                 開關盤後模擬撮合
  twstock shell                                       進入互動式 CLI 控制台 (REPL)

${C.bold}通用參數:${C.reset}
  --url <http://127.0.0.1:8787>   指定目標伺服器位址
  --json                          以 JSON 格式輸出結果
`);
}

function renderQuotesTable(quotes) {
  if (!quotes.length) {
    console.log('無報價資料');
    return;
  }
  console.log(
    `${C.dim}代號     名稱          成交價      漲跌      幅度      開盤      最高      最低    總量(張)  時間${C.reset}`
  );
  for (const q of quotes) {
    if (q.error) {
      console.log(`${q.symbol.padEnd(8)} ${C.red}${q.error}${C.reset}`);
      continue;
    }
    const sym = q.symbol.padEnd(8);
    const name = String(q.name || '').slice(0, 6).padEnd(10);
    const price = colorNum(q.change, fmtPrice(q.price).padStart(10));
    const chg = colorNum(q.change, fmtSigned(q.change, 2).padStart(9));
    const pct = colorNum(q.change, `${fmtSigned(q.changePct, 2)}%`.padStart(9));
    console.log(
      `${sym} ${name} ${price} ${chg} ${pct} ${fmtPrice(q.open).padStart(9)} ${fmtPrice(q.high).padStart(9)} ${fmtPrice(q.low).padStart(9)} ${fmtMoney(q.volume).padStart(10)}  ${q.tradeTime || '--'}`
    );
  }
}

export async function executeCliCommand(argv, { baseUrl = DEFAULT_URL, jsonMode = false } = {}) {
  const { positionals, flags } = parseArgs(argv);
  const url = typeof flags.url === 'string' ? flags.url : baseUrl;
  const asJson = Boolean(flags.json || jsonMode);
  const cmd = (positionals[0] || 'help').toLowerCase();

  if (cmd === 'help' || cmd === '-h' || flags.help) {
    printHelp();
    return 0;
  }

  if (cmd === 'serve') {
    const port = Number(flags.port || DEFAULT_PORT);
    const host = typeof flags.host === 'string' ? flags.host : DEFAULT_HOST;
    const app = createAppServer({ host, port });
    const info = await app.start();
    console.log(`${C.green}TWSTOCK 伺服器已啟動:${C.reset} ${info.url} (PID: ${process.pid})`);
    console.log(`${C.dim}現在可以在另一個終端機使用 twstock buy / sell / focus / cash 等指令即時操作。按 Ctrl+C 結束。${C.reset}`);
    if (flags.open) {
      openBrowser(info.url);
    }
    const shutdown = async () => {
      await app.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return new Promise(() => {});
  }

  if (cmd === 'start') {
    const port = Number(flags.port || DEFAULT_PORT);
    const host = typeof flags.host === 'string' ? flags.host : DEFAULT_HOST;
    const targetUrl = `http://${host}:${port}`;

    // Check if already running
    try {
      const health = await apiRequest(targetUrl, '/api/health');
      console.log(`${C.yellow}應用程式已在運行中${C.reset} (${targetUrl}, PID: ${health.pid})`);
      if (!flags['no-open']) openBrowser(targetUrl);
      return 0;
    } catch {
      // Not running yet, spawn detached process
    }

    const child = spawn(process.execPath, [BIN_PATH, 'serve', '--port', String(port), '--host', host], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();

    // Wait up to 6 seconds for health endpoint
    let ready = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        ready = await apiRequest(targetUrl, '/api/health');
        break;
      } catch {
        // Keep waiting
      }
    }

    if (!ready) {
      throw new Error('伺服器啟動逾時，請改用 twstock serve 查看錯誤輸出');
    }
    if (asJson) {
      console.log(JSON.stringify({ ok: true, url: targetUrl, health: ready }, null, 2));
    } else {
      console.log(`${C.green}TWSTOCK 已在背景啟動:${C.reset} ${targetUrl} (PID: ${ready.pid})`);
      console.log(`可用 CLI 指令即時操作，例如: twstock buy 2330 1 --lot / twstock shell`);
    }
    if (!flags['no-open']) {
      openBrowser(targetUrl);
    }
    return 0;
  }

  if (cmd === 'open') {
    await apiRequest(url, '/api/health');
    openBrowser(url);
    console.log(`已開啟瀏覽器: ${url}`);
    return 0;
  }

  if (cmd === 'stop') {
    try {
      const res = await apiRequest(url, '/api/shutdown', { method: 'POST', body: {} });
      console.log(asJson ? JSON.stringify(res) : `${C.yellow}已送出關閉指令，應用程式正在關閉。${C.reset}`);
      return 0;
    } catch (err) {
      if (fs.existsSync(PID_PATH)) {
        const info = JSON.parse(fs.readFileSync(PID_PATH, 'utf-8'));
        try {
          process.kill(info.pid);
          fs.unlinkSync(PID_PATH);
          console.log(`已終止背景程序 PID ${info.pid}`);
          return 0;
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  if (cmd === 'status') {
    const state = await apiRequest(url, '/api/state');
    if (asJson) {
      console.log(JSON.stringify(state, null, 2));
      return 0;
    }
    const acc = state.portfolio.account;
    console.log(`${C.bold}TWSTOCK 運行狀態${C.reset} (PID: ${state.pid} | Tick #${state.tickCount} | 輪詢: ${state.config.pollIntervalMs}ms)`);
    console.log(`市場狀態: ${state.market.session?.label} (${state.market.session?.taipeiTime}) | 焦點股票: ${state.focusedSymbol}`);
    console.log(
      `總資產: ${fmtMoney(acc.totalEquity)} TWD | 可用現金: ${fmtMoney(acc.availableCash)} | 持倉市值: ${fmtMoney(acc.marketValue)} | 總損益: ${colorNum(acc.totalPnl, `${fmtSigned(acc.totalPnl, 0)} (${fmtSigned(acc.totalReturnPct, 2)}%)`)}`
    );
    return 0;
  }

  if (cmd === 'focus') {
    const symbol = positionals[1];
    if (!symbol) throw new Error('請指定股票代碼，例如: twstock focus 2330');
    const res = await apiRequest(url, '/api/focus', {
      method: 'POST',
      body: { symbol, source: 'CLI' }
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`已將開啟中的看盤焦點切換至 ${C.cyan}${res.focusedSymbol}${C.reset} ${res.quote?.name || ''}`);
    }
    return 0;
  }

  if (cmd === 'watch') {
    const sub = (positionals[1] || 'list').toLowerCase();
    if (sub === 'list' || sub === 'ls') {
      const state = await apiRequest(url, '/api/state');
      const quotes = state.watchlist.map((w) => state.market.quotes[w.symbol] || { symbol: w.symbol, name: w.name });
      if (asJson) {
        console.log(JSON.stringify(quotes, null, 2));
      } else {
        renderQuotesTable(quotes);
      }
      return 0;
    }
    if (sub === 'add') {
      const sym = positionals[2];
      if (!sym) throw new Error('請指定股票代碼，例如: twstock watch add 2317');
      const res = await apiRequest(url, '/api/watchlist', {
        method: 'POST',
        body: { symbol: sym, source: 'CLI' }
      });
      console.log(asJson ? JSON.stringify(res) : `已加入自選股: ${res.item.symbol} ${res.item.name}`);
      return 0;
    }
    if (sub === 'rm' || sub === 'remove' || sub === 'del') {
      const sym = positionals[2];
      if (!sym) throw new Error('請指定股票代碼，例如: twstock watch rm 2317');
      const res = await apiRequest(url, `/api/watchlist/${encodeURIComponent(sym)}?source=CLI`, { method: 'DELETE' });
      console.log(asJson ? JSON.stringify(res) : `已移除自選股: ${res.symbol}`);
      return 0;
    }
    throw new Error(`未知 watch 子指令: ${sub}`);
  }

  if (cmd === 'quote' || cmd === 'q') {
    const syms = positionals.slice(1);
    const stream = Boolean(flags.stream);

    const showOnce = async () => {
      const query = syms.length ? `?symbols=${encodeURIComponent(syms.join(','))}` : '';
      const res = await apiRequest(url, `/api/quotes${query}`);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (stream) console.clear();
      console.log(`${C.dim}TWSE 更新: ${new Date().toLocaleTimeString('zh-TW', { hour12: false })} (延遲 ${res.feedStatus?.latencyMs ?? '--'}ms)${C.reset}`);
      renderQuotesTable(res.quotes || []);
      if (syms.length === 1 && res.quotes?.[0] && !res.quotes[0].error) {
        const q = res.quotes[0];
        console.log(`\n${C.bold}五檔委託:${C.reset}`);
        for (let i = 0; i < 5; i += 1) {
          const b = q.bids?.[i];
          const a = q.asks?.[i];
          const bStr = b ? `${C.red}${fmtPrice(b.price).padStart(9)} (${String(b.volume).padStart(5)}張)${C.reset}` : ' '.repeat(18);
          const aStr = a ? `${C.green}${fmtPrice(a.price).padStart(9)} (${String(a.volume).padStart(5)}張)${C.reset}` : '';
          console.log(`  買${i + 1}: ${bStr}   |   賣${i + 1}: ${aStr}`);
        }
      }
    };

    await showOnce();
    if (!stream) return 0;

    console.log(`\n${C.dim}每秒即時更新中... 按 Ctrl+C 停止${C.reset}`);
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        void showOnce().catch((e) => console.error(e.message));
      }, 1000);
      process.once('SIGINT', () => {
        clearInterval(timer);
        resolve();
      });
    });
    return 0;
  }

  if (cmd === 'buy' || cmd === 'sell') {
    const symbol = positionals[1];
    const rawQty = Number(positionals[2]);
    if (!symbol || !Number.isFinite(rawQty) || rawQty <= 0) {
      throw new Error(`用法: twstock ${cmd} <代號> <數量> [--lot] [--price <限價>]`);
    }
    const isLot = Boolean(flags.lot || flags.lots);
    const qty = isLot ? Math.round(rawQty * 1000) : Math.round(rawQty);
    const hasPrice = flags.price !== undefined || flags.p !== undefined;
    const limitPrice = hasPrice ? Number(flags.price ?? flags.p) : null;
    const orderType = hasPrice ? 'LIMIT' : 'MARKET';
    const stopPrice = flags.stop !== undefined ? Number(flags.stop) : null;
    if (stopPrice !== null && (cmd !== 'sell' || !hasPrice)) {
      throw new Error('--stop 必須與 sell --price 一起使用');
    }

    const res = await apiRequest(url, '/api/orders', {
      method: 'POST',
      body: {
        symbol,
        side: cmd.toUpperCase(),
        orderType,
        qty,
        limitPrice,
        stopPrice,
        source: 'CLI'
      }
    });

    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }

    if (res.trade) {
      const t = res.trade;
      console.log(
        `${C.bold}${t.side === 'BUY' ? C.red + '買進成交' : C.green + '賣出成交'}${C.reset} #${t.id}: ${t.symbol} ${t.name} ${t.qty} 股 @ ${fmtPrice(t.price)} | 手續費 ${t.fee}${t.tax ? ` | 稅 ${t.tax}` : ''} | 淨額 ${fmtMoney(t.net_cash_delta)} TWD`
      );
    } else {
      const o = res.order;
      console.log(
        `已送出委託 #${o.id}: ${o.symbol} ${o.side} ${o.qty} 股 @ 限價 ${fmtPrice(o.limit_price)}${o.stop_price ? ` / 停損 ${fmtPrice(o.stop_price)}` : ''} (${o.status})`
      );
    }
    return 0;
  }

  if (cmd === 'cancel') {
    const id = positionals[1];
    if (!id) throw new Error('請指定委託單號，例如: twstock cancel 12');
    const res = await apiRequest(url, `/api/orders/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: { source: 'CLI' }
    });
    console.log(asJson ? JSON.stringify(res) : `已撤銷委託單 #${res.order.id} (${res.order.symbol})`);
    return 0;
  }

  if (cmd === 'orders') {
    const status = typeof flags.status === 'string' ? flags.status.toUpperCase() : '';
    const limit = flags.limit || 30;
    const q = new URLSearchParams({ limit: String(limit) });
    if (status) q.set('status', status);
    const res = await apiRequest(url, `/api/orders?${q.toString()}`);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (!res.orders.length) {
      console.log('尚無委託單');
      return 0;
    }
    console.log(`${C.dim}#     代號     方向  類別    股數      委託價    成交價  狀態       來源${C.reset}`);
    for (const o of res.orders) {
      console.log(
        `${String(o.id).padEnd(5)} ${o.symbol.padEnd(8)} ${o.side.padEnd(5)} ${o.order_type.padEnd(7)} ${String(o.qty).padStart(7)} ${fmtPrice(o.limit_price).padStart(10)} ${fmtPrice(o.filled_price).padStart(9)}  ${o.status.padEnd(9)}  ${o.source}`
      );
    }
    return 0;
  }

  if (cmd === 'trades') {
    const limit = flags.limit || 30;
    const res = await apiRequest(url, `/api/trades?limit=${limit}`);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (!res.trades.length) {
      console.log('尚無買賣成交紀錄');
      return 0;
    }
    console.log(`${C.dim}#     代號     方向   股數      成交價       費用    已實現損益  來源  時間${C.reset}`);
    for (const t of res.trades) {
      const feeTax = t.fee + t.tax;
      console.log(
        `${String(t.id).padEnd(5)} ${t.symbol.padEnd(8)} ${t.side.padEnd(5)} ${String(t.qty).padStart(6)} ${fmtPrice(t.price).padStart(10)} ${fmtMoney(feeTax).padStart(9)} ${colorNum(t.realized_pnl, fmtSigned(t.realized_pnl, 0).padStart(13))}  ${t.source.padEnd(4)}  ${fmtTaipeiTime(t.executed_at)}`
      );
    }
    return 0;
  }

  if (cmd === 'positions' || cmd === 'pos') {
    const res = await apiRequest(url, '/api/positions');
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (!res.positions.length) {
      console.log('目前無持倉');
      return 0;
    }
    console.log(`${C.dim}代號     名稱          股數(可用)     均價      現價        市值      未實現損益${C.reset}`);
    for (const p of res.positions) {
      const name = String(p.name || '').slice(0, 6).padEnd(10);
      const qtyStr = `${p.qty}(${p.availableQty})`.padStart(12);
      const pnlStr = `${fmtSigned(p.unrealizedPnl, 0)} (${fmtSigned(p.unrealizedPnlPct, 2)}%)`;
      console.log(
        `${p.symbol.padEnd(8)} ${name} ${qtyStr} ${fmtPrice(p.avg_cost).padStart(9)} ${fmtPrice(p.lastPrice).padStart(9)} ${fmtMoney(p.marketValue).padStart(11)} ${colorNum(p.unrealizedPnl, pnlStr.padStart(16))}`
      );
    }
    return 0;
  }

  if (cmd === 'account' || cmd === 'acc') {
    const res = await apiRequest(url, '/api/account');
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    const a = res.account;
    console.log(`${C.bold}虛擬帳戶總覽${C.reset}`);
    console.log(`  總資產淨值: ${fmtMoney(a.totalEquity)} TWD (初始資金: ${fmtMoney(a.initialCash)})`);
    console.log(`  總現金餘額: ${fmtMoney(a.cash)} TWD (可用: ${fmtMoney(a.availableCash)} / 委託保留: ${fmtMoney(a.reservedCash)})`);
    console.log(`  持倉總市值: ${fmtMoney(a.marketValue)} TWD`);
    console.log(`  未實現損益: ${colorNum(a.unrealizedPnl, fmtSigned(a.unrealizedPnl, 0))} TWD`);
    console.log(`  已實現損益: ${colorNum(a.realizedPnl, fmtSigned(a.realizedPnl, 0))} TWD`);
    console.log(`  總報酬率:   ${colorNum(a.totalReturnPct, `${fmtSigned(a.totalReturnPct, 2)}%`)}`);
    return 0;
  }

  if (cmd === 'cash') {
    const action = (positionals[1] || '').toLowerCase();
    const amount = Number(positionals[2]);
    if (!['set', 'deposit', 'add', 'withdraw'].includes(action) || !Number.isFinite(amount)) {
      throw new Error('用法: twstock cash <set|deposit|withdraw> <金額>');
    }
    const res = await apiRequest(url, '/api/cash', {
      method: 'POST',
      body: { action, amount, source: 'CLI' }
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`虛擬資金已更新 -> 目前現金: ${C.cyan}${fmtMoney(res.account.cash)} TWD${C.reset} (可用: ${fmtMoney(res.account.availableCash)})`);
    }
    return 0;
  }

  if (cmd === 'reset') {
    const initialCash = flags.cash !== undefined ? Number(flags.cash) : Number(positionals[1] ?? DEFAULT_INITIAL_CASH);
    const res = await apiRequest(url, '/api/account/reset', {
      method: 'POST',
      body: { initialCash, source: 'CLI' }
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`已重置模擬帳戶，初始虛擬資金: ${C.cyan}${fmtMoney(res.account.cash)} TWD${C.reset}`);
    }
    return 0;
  }

  if (cmd === 'config') {
    const key = (positionals[1] || '').toLowerCase();
    const val = positionals[2];
    if (key === 'interval') {
      const res = await apiRequest(url, '/api/config', {
        method: 'POST',
        body: { pollIntervalMs: Number(val), source: 'CLI' }
      });
      console.log(`行情更新頻率已設為 ${res.config.pollIntervalMs} ms`);
      return 0;
    }
    if (key === 'after-hours') {
      const enabled = ['on', 'true', '1', 'yes'].includes(String(val).toLowerCase());
      const res = await apiRequest(url, '/api/config', {
        method: 'POST',
        body: { afterHoursFill: enabled, source: 'CLI' }
      });
      console.log(`盤後模擬撮合: ${res.config.afterHoursFill ? '開啟' : '關閉'}`);
      return 0;
    }
    throw new Error('用法: twstock config <interval|after-hours> <值>');
  }

  if (cmd === 'shell') {
    await apiRequest(url, '/api/health');
    console.log(`${C.cyan}進入 TWSTOCK 互動式控制終端 (${url})${C.reset} — 輸入 help 查看指令，輸入 exit 離開`);
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: 'twstock> '
    });
    rl.prompt();
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) {
        rl.prompt();
        continue;
      }
      if (trimmed === 'exit' || trimmed === 'quit') {
        break;
      }
      const tokens = trimmed.match(/"[^"]+"|\S+/g)?.map((t) => t.replace(/^"|"$/g, '')) || [];
      try {
        await executeCliCommand(tokens, { baseUrl: url, jsonMode: asJson });
      } catch (err) {
        console.error(`${C.red}錯誤:${C.reset} ${err.message}`);
      }
      rl.prompt();
    }
    rl.close();
    return 0;
  }

  throw new Error(`未知指令: ${cmd}（輸入 twstock help 查看可用指令）`);
}
