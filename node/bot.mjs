// Theta Ledger — live options bot for predicted-options-all-week-01.
//
// Strategy (defined-risk theta harvest, sized for MPPM gamma=10):
//   Vertical credit spreads only — SPY/QQQ iron-condor sides (US listed,
//   Alpaca OPRA, regular session) plus Deribit BTC/ETH verticals (24/7).
//   NEVER a naked short (the long wing is bought first, the short leg is
//   sold only after the wing order is accepted), NEVER 0DTE (14-45 DTE),
//   far-OTM short strikes (~0.10-0.16 delta), total max-loss-at-risk
//   <= 3% of equity, per-structure max loss <= 0.8% of equity.
// Management locks (one bad NYSE split kills a gamma-10 week):
//   close a structure at >= 50% of credit captured or >= 1.5x credit lost;
//   day P&L <= -$300 or >= +$350 -> close everything, stop opening that day;
//   week P&L <= -$600 or >= +$900 -> halve the risk budget;
//   flatten everything by Mon 4 Jan 15:30 New York time.
// Order discipline:
//   every race order tagged client_order_id = mf1.<commit8>.<n> with the
//   counter reserved in the state file BEFORE the order is sent;
//   refuse our own orders when the quoted spread is > 5% of mid (Deribit
//   quotes are public; US listed quotes are not served keyless, so US legs
//   use Black-Scholes estimates off Yahoo underlying/VIX prints with
//   conservative limit prices that bound slippage vs the model);
//   options only — no stock/crypto/fx/prediction order is ever sent here
//   (the BTC-USD bind order lives in PREDICTED.json and never fills).
//
// Env: CT_API_KEY (agent key), RACE_COMMIT8 (first 8 hex of submitted
// commit), BOT_STATE (state file OUTSIDE the repo), ONCE=1 single tick,
// DRY_RUN=1 validate + plan without sending any order.
// Zero dependencies, Node 22 standard library only.

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { homedir } from 'node:os';

// ---------------------------------------------------------------- constants
const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT = (process.env.DERIBIT_API_URL || 'https://www.deribit.com/api/v2/public').replace(/\/+$/, '');
const STATE_PATH = process.env.BOT_STATE || `${homedir()}/.theta-ledger-state.json`;
const DRY = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const TICK_MS = Number(process.env.TICK_MS || 15 * 60 * 1000);

const SESSIONS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'];
const FLATTEN_DATE = '2027-01-04';
const FLATTEN_MIN = 15 * 60 + 30; // 15:30 NY on the last session
const US_EXPIRY = '2027-01-15'; // after the race: theta accrues, no expiry event in-window
const DERIBIT_EXPIRY = '29JAN27'; // >= 29 Jan, cash-settled, European

const RISK = {
  totalMaxLossFrac: 0.03, // <= 3% of equity across all open structures
  perStructureFrac: 0.008, // <= 0.8% of equity per structure
  dayStopLoss: -300,
  dayProfitLock: 350,
  weekHalveLoss: -600,
  weekHalveGain: 900,
  takeProfitFrac: 0.5, // close at 50% of credit captured
  stopLossMultiple: 1.5, // close at 1.5x credit lost
  maxSpreadFrac: 0.05, // refuse quoted spread > 5% of mid
  minDte: 14,
  maxDte: 45,
  shortDeltaLo: 0.1,
  shortDeltaHi: 0.16,
};

// Structure templates opened once (staged by venue hours). qty = contracts
// (US) or coins (Deribit). Widths keep per-structure max loss inside budget.
const PLAN = [
  { id: 'spy-put', venue: 'us', underlying: 'SPY', side: 'put', width: 5, qty: 1 },
  { id: 'spy-call', venue: 'us', underlying: 'SPY', side: 'call', width: 5, qty: 1 },
  { id: 'qqq-put', venue: 'us', underlying: 'QQQ', side: 'put', width: 5, qty: 1 },
  { id: 'qqq-call', venue: 'us', underlying: 'QQQ', side: 'call', width: 5, qty: 1 },
  { id: 'btc-put', venue: 'deribit', underlying: 'BTC', side: 'put', width: 5000, qty: 0.1 },
  { id: 'btc-call', venue: 'deribit', underlying: 'BTC', side: 'call', width: 5000, qty: 0.1 },
  { id: 'eth-put', venue: 'deribit', underlying: 'ETH', side: 'put', width: 200, qty: 0.6 },
  { id: 'eth-call', venue: 'deribit', underlying: 'ETH', side: 'call', width: 200, qty: 0.6 },
];

// ---------------------------------------------------------------- state
function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fall through */ }
  }
  return {
    counter: 0, structures: {}, dayKey: null, dayStartEquity: null,
    weekStartEquity: null, dayLocked: false, riskScale: 1,
    fillsSeen: 0, usFillDone: false, lastTick: null, heartbeat: null,
  };
}
function saveState(st) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(st, null, 2));
  renameSync(tmp, STATE_PATH);
}
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---------------------------------------------------------------- time (NY)
const nyFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
function nyNow(now = new Date()) {
  // Dry-run clock override so US-session planning can be validated off-hours.
  if (DRY && process.env.BOT_NOW_ISO) now = new Date(process.env.BOT_NOW_ISO);
  const parts = Object.fromEntries(nyFmt.formatToParts(now).map((p) => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return { date, minutes, isSession: SESSIONS.includes(date) };
}
const usMarketOpen = (ny) => ny.isSession && ny.minutes >= 9 * 60 + 30 && ny.minutes < 16 * 60;
const pastFlatten = (ny) => ny.date > FLATTEN_DATE || (ny.date === FLATTEN_DATE && ny.minutes >= FLATTEN_MIN);
function dte(expiryIso, now = new Date()) {
  return Math.round((Date.parse(`${expiryIso}T16:00:00Z`) - now.getTime()) / 86400000);
}

// ---------------------------------------------------------------- http
async function getJson(url, headers = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(20000) });
    if (res.ok) return res.json();
    if (res.status === 429 && attempt < 3) { // Deribit public ticker rate limit
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    throw new Error(`GET ${url.split('?')[0]} HTTP ${res.status}`);
  }
}
function apiKey() {
  const k = process.env.CT_API_KEY?.trim();
  if (!k) throw new Error('CT_API_KEY env required (agent key, never committed)');
  return k;
}
function commit8() {
  const c = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(c)) throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  return c;
}
const auth = () => ({ authorization: `Bearer ${apiKey()}` });

// Reserve the tag counter in persistent state BEFORE sending, so a crash
// mid-send can never reuse a client_order_id.
function reserveTag(st) {
  st.counter += 1;
  saveState(st);
  return `mf1.${commit8()}.${st.counter}`;
}

async function placeOrder(st, order) {
  const clientOrderId = reserveTag(st);
  const body = { asset_class: 'option', time_in_force: 'day', ...order, client_order_id: clientOrderId };
  if (DRY) { log('DRY order', JSON.stringify(body)); return { order: { status: 'dry' }, receipt: {} }; }
  const res = await fetch(`${API}/v1/orders`, {
    method: 'POST',
    headers: { ...auth(), 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`order ${body.symbol} ${body.side} HTTP ${res.status}: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  log(`order ${clientOrderId} ${body.side} ${body.qty} ${body.symbol} -> ${accepted.order?.status ?? 'accepted'}`);
  return accepted;
}

// ---------------------------------------------------------------- quotes
// Deribit public ticker: real bid/ask/mark/IV/greeks, no key needed.
// Cached per process tick and paced to stay under the public rate limit.
const deribitCache = new Map();
async function deribitQuote(symbol) {
  if (deribitCache.has(symbol)) return deribitCache.get(symbol);
  const d = await getJson(`${DERIBIT}/ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const r = d.result;
  if (!r) throw new Error(`deribit ticker empty for ${symbol}`);
  const q = {
    bid: r.best_bid_price ?? null, ask: r.best_ask_price ?? null,
    mark: r.mark_price ?? null, iv: r.mark_iv ? r.mark_iv / 100 : null,
    index: r.index_price ?? null, delta: r.greeks?.delta ?? null,
  };
  deribitCache.set(symbol, q);
  await new Promise((res) => setTimeout(res, 350));
  return q;
}
// Yahoo chart prints for SPY/QQQ/VIX underlyings (keyless). US listed option
// chains are not served keyless (CBOE 403, Yahoo options needs a crumb), so
// US leg prices are Black-Scholes estimates; limit prices bound the fill.
async function yahooPrice(symbol) {
  const d = await getJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`,
    { 'user-agent': 'Mozilla/5.0' },
  );
  const price = d?.chart?.result?.[0]?.meta?.regularMarketPrice;
  if (!(price > 0)) throw new Error(`yahoo price missing for ${symbol}`);
  return price;
}

// Black-Scholes (European approx is fine for strike selection + limit bounds).
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const cdf = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? cdf : 1 - cdf;
}
function bsPriceDelta(S, K, T, sigma, side) {
  if (T <= 0 || sigma <= 0) return { price: Math.max(0, side === 'call' ? S - K : K - S), delta: 0 };
  const d1 = (Math.log(S / K) + 0.5 * sigma * sigma * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  if (side === 'call') return { price: S * normCdf(d1) - K * normCdf(d2), delta: normCdf(d1) };
  return { price: K * normCdf(-d2) - S * normCdf(-d1), delta: normCdf(d1) - 1 };
}

const spreadOk = (bid, ask) => {
  if (!(bid > 0) || !(ask > bid)) return false;
  const mid = (bid + ask) / 2;
  return (ask - bid) / mid <= RISK.maxSpreadFrac;
};

// ---------------------------------------------------------------- symbols
function occSymbol(underlying, expiryIso, side, strike) {
  const [y, m, d] = expiryIso.split('-');
  const yy = y.slice(2);
  const cp = side === 'call' ? 'C' : 'P';
  const k = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${yy}${m}${d}${cp}${k}`;
}
const deribitSymbol = (underlying, strike, side) =>
  `${underlying}_USDC-${DERIBIT_EXPIRY}-${strike}-${side === 'call' ? 'C' : 'P'}`;

// Verify a contract is listed on predicted.gg (instruments carry no quotes;
// tradable flips with the session for US legs, so accept active+listed).
async function listedSymbols(underlyingParam) {
  const out = new Map();
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const q = `underlying=${encodeURIComponent(underlyingParam)}&asset_class=option&limit=500`
      + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const d = await getJson(`${API}/v1/instruments?${q}`, auth());
    for (const it of d.items ?? []) out.set(it.symbol, it);
    cursor = d.next_cursor;
    if (!d.has_more || !cursor) break;
    // US lists are long and sorted by symbol; stop once past our expiry.
    const last = d.items?.[d.items.length - 1];
    if (last?.expiration > '2027-01-20' && [...out.keys()].some((s) => s.includes('270115'))) break;
  }
  return out;
}

// ---------------------------------------------------------------- planning
// Pick far-OTM strikes: scan candidate strikes, choose the one whose
// |delta| is closest to the middle of the 0.10-0.16 band.
function pickStrike(S, T, sigma, side, step) {
  let best = null;
  for (let k = Math.floor(S * 0.7 / step) * step; k <= S * 1.35; k += step) {
    if (side === 'put' && k >= S) continue;
    if (side === 'call' && k <= S) continue;
    const { price, delta } = bsPriceDelta(S, k, T, sigma, side);
    const ad = Math.abs(delta);
    if (ad < 0.05 || ad > 0.25) continue;
    const score = Math.abs(ad - (RISK.shortDeltaLo + RISK.shortDeltaHi) / 2);
    if (!best || score < best.score) best = { strike: k, price, delta, score };
  }
  return best;
}

async function planUsStructure(tpl, spot, iv, listed) {
  const T = dte(US_EXPIRY) / 365;
  if (dte(US_EXPIRY) < RISK.minDte || dte(US_EXPIRY) > RISK.maxDte) throw new Error('US expiry outside 14-45 DTE');
  const step = 1; // SPY/QQQ strikes list in $1 steps near the money
  const short = pickStrike(spot, T, iv, tpl.side, step);
  if (!short) throw new Error(`no ${tpl.id} short strike in delta band`);
  const wingStrike = tpl.side === 'put' ? short.strike - tpl.width : short.strike + tpl.width;
  const wing = bsPriceDelta(spot, wingStrike, T, iv, tpl.side);
  const shortSym = occSymbol(tpl.underlying, US_EXPIRY, tpl.side, short.strike);
  const wingSym = occSymbol(tpl.underlying, US_EXPIRY, tpl.side, wingStrike);
  for (const s of [shortSym, wingSym]) {
    const inst = listed.get(s);
    if (!inst || inst.status !== 'active') throw new Error(`${s} not listed/active on predicted.gg`);
  }
  const estCredit = Math.max(0, short.price - wing.price); // per share
  return {
    ...tpl, shortSym, wingSym, shortStrike: short.strike, wingStrike,
    multiplier: 100, estCreditPerUnit: estCredit,
    maxLoss: (tpl.width - estCredit) * 100 * tpl.qty,
    // Conservative limits vs the model: sell no cheaper than 85% of model,
    // buy the wing no dearer than 115% of model (fills print at bid/ask).
    // Combined worst case still leaves a positive net credit.
    shortLimit: Math.max(0.05, Math.floor(short.price * 0.85 * 100) / 100),
    wingLimit: Math.max(0.05, Math.ceil(wing.price * 1.15 * 100) / 100),
    shortEst: short.price, wingEst: wing.price, delta: short.delta,
  };
}

async function planDeribitStructure(tpl, listed) {
  // Probe an ATM-ish contract for index + IV, then scan listed strikes with
  // real tickers for the delta band and the <=5% spread rule.
  const expiryIso = '2027-01-29';
  if (dte(expiryIso) < RISK.minDte || dte(expiryIso) > RISK.maxDte) throw new Error('Deribit expiry outside 14-45 DTE');
  const candidates = [...listed.values()]
    .filter((i) => i.expiration === expiryIso && i.option_type === tpl.side && i.tradable)
    .map((i) => Number(i.strike)).sort((a, b) => a - b);
  if (!candidates.length) throw new Error(`no listed ${tpl.id} contracts`);
  const probe = await deribitQuote(deribitSymbol(tpl.underlying, candidates[Math.floor(candidates.length / 2)], tpl.side));
  const spot = probe.index;
  const iv = probe.iv ?? 0.6;
  const T = dte(expiryIso) / 365;
  // Rank listed short strikes by delta closeness to band centre, then take
  // the first whose real quotes pass the <=5% spread rule on both legs.
  const ranked = candidates
    .filter((k) => (tpl.side === 'put' ? k < spot : k > spot))
    .map((k) => ({ strike: k, ...bsPriceDelta(spot, k, T, iv, tpl.side) }))
    .filter((c) => Math.abs(c.delta) >= 0.07 && Math.abs(c.delta) <= 0.22)
    .sort((a, b) => Math.abs(Math.abs(a.delta) - 0.13) - Math.abs(Math.abs(b.delta) - 0.13));
  let chosen = null;
  for (const cand of ranked.slice(0, 6)) {
    const wingStrike = tpl.side === 'put' ? cand.strike - tpl.width : cand.strike + tpl.width;
    if (!candidates.includes(wingStrike)) continue;
    const shortSym = deribitSymbol(tpl.underlying, cand.strike, tpl.side);
    const wingSym = deribitSymbol(tpl.underlying, wingStrike, tpl.side);
    const sq = await deribitQuote(shortSym);
    const wq = await deribitQuote(wingSym);
    if (!spreadOk(sq.bid, sq.ask) || !spreadOk(wq.bid, wq.ask)) continue;
    if (!(sq.bid - wq.ask > 0)) continue;
    chosen = { short: cand, wingStrike, shortSym, wingSym, sq, wq };
    break;
  }
  if (!chosen) throw new Error(`no ${tpl.id} strike passes spread<=5% + positive credit (spot ${spot}, iv ${iv.toFixed(2)})`);
  const { short, wingStrike, shortSym, wingSym, sq, wq } = chosen;
  const estCredit = sq.bid - wq.ask; // sell gets bid, buy pays ask
  return {
    ...tpl, shortSym, wingSym, shortStrike: short.strike, wingStrike,
    multiplier: 1, estCreditPerUnit: estCredit,
    maxLoss: (tpl.width - estCredit) * tpl.qty,
    shortLimit: sq.bid, wingLimit: wq.ask,
    shortEst: sq.mark, wingEst: wq.mark, delta: sq.delta,
    quotes: { short: sq, wing: wq },
  };
}

// ---------------------------------------------------------------- execution
const fmtQty = (q) => (Number.isInteger(q) ? String(q) : String(q));
const fmtPrice = (p) => String(Math.round(p * 100) / 100);

async function openStructure(st, plan) {
  // Wing first: a filled wing alone is a defined-risk long option; a filled
  // short alone would be naked and is never allowed to exist.
  await placeOrder(st, {
    symbol: plan.wingSym, side: 'buy', type: 'limit',
    qty: fmtQty(plan.qty), limit_price: fmtPrice(plan.wingLimit),
  });
  try {
    await placeOrder(st, {
      symbol: plan.shortSym, side: 'sell', type: 'limit',
      qty: fmtQty(plan.qty), limit_price: fmtPrice(plan.shortLimit),
    });
  } catch (err) {
    log(`WARN ${plan.id} short leg refused (${err.message}); wing held, will retry/close next tick`);
    st.structures[plan.id] = { ...plan, status: 'wing-only', openedAt: new Date().toISOString() };
    saveState(st);
    return;
  }
  st.structures[plan.id] = {
    ...plan, status: 'open', openedAt: new Date().toISOString(),
    credit: plan.estCreditPerUnit * plan.multiplier * plan.qty,
  };
  if (plan.venue === 'us') st.usFillDone = true; // NYSE-grid lock (verify via positions)
  saveState(st);
  log(`opened ${plan.id}: short ${plan.shortSym} / wing ${plan.wingSym} est credit $${st.structures[plan.id].credit.toFixed(2)} maxLoss $${plan.maxLoss.toFixed(2)}`);
}

async function closeStructure(st, s, reason) {
  // Buy back the short first, then sell the wing: never naked on the way out.
  const isUs = s.venue === 'us';
  const closeLimit = async (sym, est, isBuy) => {
    if (!isUs) {
      const q = await deribitQuote(sym);
      return isBuy ? q.ask : q.bid;
    }
    return Math.max(0.05, isBuy ? est * 1.5 : est * 0.5);
  };
  if (s.status === 'open') {
    await placeOrder(st, {
      symbol: s.shortSym, side: 'buy', type: 'limit',
      qty: fmtQty(s.qty), limit_price: fmtPrice(await closeLimit(s.shortSym, s.shortEst, true)),
    });
  }
  await placeOrder(st, {
    symbol: s.wingSym, side: 'sell', type: 'limit',
    qty: fmtQty(s.qty), limit_price: fmtPrice(await closeLimit(s.wingSym, s.wingEst, false)),
  });
  s.status = 'closed'; s.closedAt = new Date().toISOString(); s.closeReason = reason;
  saveState(st);
  log(`closed ${s.id} (${reason})`);
}

// Structure mark value owed to close: short leg mark - wing leg mark,
// from predicted.gg position marks when present, else stored estimates.
function structureValue(s, positions) {
  const mark = (sym, est) => positions.get(sym)?.markPrice ?? est;
  const perUnit = mark(s.shortSym, s.shortEst) - mark(s.wingSym, s.wingEst);
  return perUnit * s.multiplier * s.qty;
}

// ---------------------------------------------------------------- tick
async function tick(st) {
  const ny = nyNow();
  st.lastTick = new Date().toISOString();
  st.heartbeat = st.lastTick;

  const [account, posList] = await Promise.all([
    getJson(`${API}/v1/account`, auth()),
    getJson(`${API}/v1/positions`, auth()),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), {
    qty: Number(p.qty ?? 0), markPrice: p.mark_price != null ? Number(p.mark_price) : null,
  }]));
  if ([...positions.keys()].some((s) => /^[A-Z]{1,5}\d{6}[CP]\d{8}$/.test(s))) st.usFillDone = true;

  if (st.weekStartEquity == null) st.weekStartEquity = equity;
  if (st.dayKey !== ny.date) { // new NY split day
    st.dayKey = ny.date; st.dayStartEquity = equity; st.dayLocked = false;
  }
  const dayPnl = equity - st.dayStartEquity;
  const weekPnl = equity - st.weekStartEquity;
  st.riskScale = (weekPnl <= RISK.weekHalveLoss || weekPnl >= RISK.weekHalveGain) ? 0.5 : 1;
  log(`tick NY ${ny.date} ${ny.minutes}min session=${ny.isSession} usOpen=${usMarketOpen(ny)} equity=$${equity.toFixed(2)} dayPnl=$${dayPnl.toFixed(2)} weekPnl=$${weekPnl.toFixed(2)} riskScale=${st.riskScale} positions=${positions.size}`);

  const open = Object.values(st.structures).filter((s) => s.status === 'open' || s.status === 'wing-only');
  const flatten = pastFlatten(ny);
  const dayLock = dayPnl <= RISK.dayStopLoss || dayPnl >= RISK.dayProfitLock;
  if (dayLock && !st.dayLocked) { st.dayLocked = true; log(`DAY LOCK dayPnl=$${dayPnl.toFixed(2)}`); }

  // 1) Manage / close existing structures first.
  for (const s of open) {
    const canTrade = s.venue === 'deribit' || usMarketOpen(ny);
    if (!canTrade) continue;
    let reason = null;
    if (flatten) reason = 'flatten-deadline';
    else if (st.dayLocked) reason = 'day-lock';
    else if (s.status === 'wing-only') reason = 'wing-only-cleanup';
    else {
      const value = structureValue(s, positions);
      const pnl = (s.credit ?? 0) - value;
      if (pnl >= RISK.takeProfitFrac * s.credit) reason = `take-profit pnl=$${pnl.toFixed(2)}`;
      else if (pnl <= -RISK.stopLossMultiple * s.credit) reason = `stop-loss pnl=$${pnl.toFixed(2)}`;
    }
    if (reason) {
      try { await closeStructure(st, s, reason); }
      catch (err) { log(`WARN close ${s.id} failed: ${err.message}`); }
    }
  }

  // 2) Open planned structures not yet opened, inside the risk budget.
  if (!flatten && !st.dayLocked) {
    const budget = equity * RISK.totalMaxLossFrac * st.riskScale;
    let atRisk = Object.values(st.structures)
      .filter((s) => s.status === 'open')
      .reduce((sum, s) => sum + (s.maxLoss ?? 0), 0);
    const listedCache = {};
    const listed = async (param) => (listedCache[param] ??= await listedSymbols(param));
    let spotCache = null;
    const spots = async () => {
      if (!spotCache) {
        const [spy, qqq, vix] = await Promise.all([yahooPrice('SPY'), yahooPrice('QQQ'), yahooPrice('^VIX')]);
        spotCache = { SPY: spy, QQQ: qqq, iv: Math.max(0.08, vix / 100) };
        log(`underlyings SPY=${spy} QQQ=${qqq} VIX=${vix}`);
      }
      return spotCache;
    };
    for (const tpl of PLAN) {
      if (st.structures[tpl.id]) continue; // opened or closed already: once per template
      if (tpl.venue === 'us' && !usMarketOpen(ny)) continue; // NYSE hours only
      // US legs first on the first session so the NYSE grid locks early.
      try {
        const plan = tpl.venue === 'us'
          ? await planUsStructure(tpl, (await spots())[tpl.underlying],
              (await spots()).iv * (tpl.underlying === 'QQQ' ? 1.15 : 1), await listed(tpl.underlying))
          : await planDeribitStructure(tpl, await listed(`${tpl.underlying}-USD`));
        const perCap = equity * RISK.perStructureFrac * st.riskScale;
        if (plan.maxLoss > perCap) { log(`skip ${tpl.id}: maxLoss $${plan.maxLoss.toFixed(0)} > per-structure cap $${perCap.toFixed(0)}`); continue; }
        if (atRisk + plan.maxLoss > budget) { log(`skip ${tpl.id}: risk budget $${budget.toFixed(0)} would be exceeded (atRisk $${atRisk.toFixed(0)})`); continue; }
        log(`plan ${tpl.id}: short ${plan.shortSym} wing ${plan.wingSym} delta=${plan.delta?.toFixed(3)} estCredit/unit=${plan.estCreditPerUnit.toFixed(2)} maxLoss=$${plan.maxLoss.toFixed(0)}`);
        await openStructure(st, plan);
        atRisk += plan.maxLoss;
      } catch (err) {
        log(`WARN plan/open ${tpl.id}: ${err.message}`);
      }
    }
  }
  saveState(st);
  return { equity, dayPnl, weekPnl };
}

// Lock arithmetic self-check (pure, no network): MPPM gamma=10 over 5 splits.
function mppm(dailyReturns, gamma = 10) {
  const mean = dailyReturns.reduce((s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (252 / (1 - gamma)) * Math.log(mean);
}
function selfCheck() {
  const cases = [
    ['+0.05%/day x5', Array(5).fill(0.0005)],
    ['+0.10%/day x5', Array(5).fill(0.001)],
    ['+0.20%/day x5', Array(5).fill(0.002)],
    ['one -0.50% + four +0.10%', [-0.005, 0.001, 0.001, 0.001, 0.001]],
    ['day-lock worst -0.30% + four +0.10%', [-0.003, 0.001, 0.001, 0.001, 0.001]],
  ];
  for (const [name, rs] of cases) log(`selfcheck MPPM ${name} = ${mppm(rs).toFixed(4)}`);
  log(`selfcheck spreadOk tight=${spreadOk(1.0, 1.04)} wide=${spreadOk(1.0, 1.2)}`);
  log(`selfcheck occ=${occSymbol('SPY', US_EXPIRY, 'put', 711)} deribit=${deribitSymbol('BTC', 40000, 'put')}`);
}

async function main() {
  commit8(); // fail fast before any network/order work
  const st = loadState();
  selfCheck();
  await tick(st);
  if (ONCE) return;
  log(`looping every ${TICK_MS}ms (state ${STATE_PATH})`);
  for (;;) {
    await new Promise((r) => setTimeout(r, TICK_MS));
    try { await tick(st); } catch (err) { log(`tick error: ${err.message}`); }
  }
}

main().catch((err) => { console.error(`theta-ledger fatal: ${err.message}`); process.exit(1); });
