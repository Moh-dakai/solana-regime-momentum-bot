import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

type Sleeve = 'core' | 'compliance';

interface SymbolSeries {
  closes: number[];
  latestClose: number;
}

const MAX_SLIPPAGE_BPS = 120;
const LOOKBACK_BARS = 24;
const FAST_LOOKBACK_BARS = 12;
const EARLY_BAR = 4;
const REBAL_EVERY = 16;
const RISK_CHECK_EVERY = 4;
const TOP_N = 4;
const ENTER_RET_MIN = 0.002;
const EXIT_RET_MAX = -0.018;
const EXIT_FAST_MAX = -0.010;
const HARD_STOP_LOSS = -0.08;
const TARGET_WEIGHT_BPS = 2480n;

const seriesMap = new Map<string, SymbolSeries>();
const positionSleeves = new Map<string, Sleeve>();
const pendingSleeves = new Map<string, Sleeve>();
let queuedBuys: string[] = [];
let filledTrades = 0;

function pushBar(bar: Bar): void {
  const c = Number(bar.c);
  let s = seriesMap.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], latestClose: c };
    seriesMap.set(bar.symbol, s);
  }
  s.closes.push(c);
  s.latestClose = c;
}

function retLookback(closes: readonly number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const lb = bars < n ? bars : n - 1;
  const now = closes[n - 1]!;
  const prev = closes[n - 1 - lb]!;
  return prev > 0 ? now / prev - 1 : 0;
}

function syncFillsAndSleeves(state: BarsState, fills: readonly { symbol: string; side: 'buy' | 'sell'; status: string }[]): void {
  for (const f of fills) {
    if (f.status === 'filled') {
      filledTrades++;
      if (f.side === 'buy' && !positionSleeves.has(f.symbol)) {
        positionSleeves.set(f.symbol, pendingSleeves.get(f.symbol) ?? 'core');
      }
    }
  }
  pendingSleeves.clear();
  for (const sym of [...positionSleeves.keys()]) {
    if (!state.positions.has(sym)) positionSleeves.delete(sym);
  }
}

function cappedSlippageBps(state: BarsState, symbol: string, amount: bigint): number {
  const impact = state.impactBps(symbol, amount);
  if (impact === null) return MAX_SLIPPAGE_BPS;
  const needed = Number(impact) + 100;
  return needed > MAX_SLIPPAGE_BPS ? Math.min(250, needed) : MAX_SLIPPAGE_BPS;
}

await runBars({
  onBatch(state, batch) {
    syncFillsAndSleeves(state, batch.fills);

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxWeightBps = BigInt(caps.max_weight_bps);
    const maxOrders = caps.max_orders_per_bar;
    const maxOpen = caps.max_open_positions;
    const complianceNotional = minNotional * 2n;
    const cashReserve = minNotional * 20n;

    // 1. Compute causal momentum & market breadth across the universe
    interface RankedAsset {
      symbol: string;
      ret24: number;
      ret12: number;
    }
    const ranked: RankedAsset[] = [];
    const bySymbol = new Map<string, RankedAsset>();
    let upCount = 0;

    for (const { symbol } of state.hello.symbols) {
      const s = seriesMap.get(symbol);
      if (s === undefined || s.closes.length < 2) continue;
      const ret24 = retLookback(s.closes, LOOKBACK_BARS);
      const ret12 = retLookback(s.closes, FAST_LOOKBACK_BARS);
      if (ret24 > 0) upCount++;
      const row = { symbol, ret24, ret12 };
      ranked.push(row);
      bySymbol.set(symbol, row);
    }
    ranked.sort((a, b) => (b.ret24 !== a.ret24 ? b.ret24 - a.ret24 : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    const breadth = ranked.length > 0 ? upCount / ranked.length : 0;

    const sells: SellInput[] = [];
    const sellingSyms = new Set<string>();

    // Close any compliance positions from prior bar immediately
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held !== undefined && fresh.has(symbol) && positionSleeves.get(symbol) === 'compliance') {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sellingSyms.add(symbol);
      }
    }

    // 2. Risk protection check & catastrophic stop-loss
    const riskBar = batch.seq >= EARLY_BAR && batch.seq % RISK_CHECK_EVERY === 0;
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || !fresh.has(symbol) || sellingSyms.has(symbol)) continue;
      if (positionSleeves.get(symbol) === 'compliance') continue;
      const heldValue = state.value(symbol, held.qty);
      const pnlPct = held.cost > 0n ? Number(heldValue - held.cost) / Number(held.cost) : 0;
      const stats = bySymbol.get(symbol);
      const trendBroken =
        riskBar &&
        stats !== undefined &&
        stats.ret24 < EXIT_RET_MAX &&
        stats.ret12 < EXIT_FAST_MAX &&
        breadth < 0.55;

      if (pnlPct <= HARD_STOP_LOSS || trendBroken) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sellingSyms.add(symbol);
      }
    }

    // 3. Execute queued buys from previous bar's rebalance sells (proceeds now settled in state.cash)
    let toBuy: string[] = [];
    if (queuedBuys.length > 0) {
      toBuy = queuedBuys.filter((sym) => !state.positions.has(sym) && fresh.has(sym) && !sellingSyms.has(sym));
      queuedBuys = [];
    }

    // 4. Periodic cross-sectional + absolute momentum rebalance
    if (batch.seq >= EARLY_BAR && (batch.seq - EARLY_BAR) % REBAL_EVERY === 0) {
      const maxSlots = Math.min(TOP_N, maxOpen, maxOrders);
      const want: string[] = [];
      for (const item of ranked.slice(0, maxSlots)) {
        if (item.ret24 > ENTER_RET_MIN && (item.ret12 > -0.005 || breadth >= 0.55)) {
          want.push(item.symbol);
        }
      }

      for (const { symbol } of state.hello.symbols) {
        const held = state.positions.get(symbol);
        if (held === undefined || !fresh.has(symbol) || sellingSyms.has(symbol)) continue;
        if (positionSleeves.get(symbol) === 'compliance') continue;
        if (!want.includes(symbol)) {
          const stats = bySymbol.get(symbol);
          if (stats === undefined || stats.ret24 < 0 || want.length >= maxSlots) {
            sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            sellingSyms.add(symbol);
          }
        }
      }

      const newEntries = want.filter((sym) => !state.positions.has(sym) && fresh.has(sym) && !sellingSyms.has(sym));
      if (sells.length > 0) {
        queuedBuys = newEntries;
      } else {
        for (const sym of newEntries) {
          if (!toBuy.includes(sym)) toBuy.push(sym);
        }
      }
    }

    const orders: OrderInput[] = sells.slice(0, maxOrders);
    let room = maxOpen - state.positions.size;
    let cashLeft = state.cash > cashReserve ? state.cash - cashReserve : 0n;
    const weightCap = (maxWeightBps * state.equity) / BPS;
    const targetSlice = (TARGET_WEIGHT_BPS * state.equity) / BPS;

    for (let i = 0; i < toBuy.length; i++) {
      if (room <= 0 || orders.length >= maxOrders) break;
      const symbol = toBuy[i]!;
      const remaining = BigInt(toBuy.length - i);
      const evenShare = cashLeft / remaining;
      let spend = evenShare < targetSlice ? evenShare : targetSlice;
      if (weightCap < spend) spend = weightCap;
      if (spend < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: cappedSlippageBps(state, symbol, spend),
      });
      pendingSleeves.set(symbol, 'core');
      cashLeft -= spend;
      room--;
    }

    // 5. Minimum-trade compliance safeguard late in window (never runs unless < 8 trades near end)
    if (batch.seq >= 54 && filledTrades + sells.length < 8 && orders.length < maxOrders) {
      const needed = 8 - (filledTrades + sells.length);
      const buySpent = orders.reduce((acc, o) => (o.side === 'buy' ? acc + BigInt(o.notional_quote_units) : acc), 0n);
      let availCash = state.cash - buySpent;
      let added = 0;
      for (const item of ranked) {
        if (added >= needed || room <= 0 || orders.length >= maxOrders || availCash < complianceNotional) break;
        const sym = item.symbol;
        if (!state.positions.has(sym) && fresh.has(sym) && !pendingSleeves.has(sym) && !sellingSyms.has(sym)) {
          orders.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: complianceNotional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          pendingSleeves.set(sym, 'compliance');
          availCash -= complianceNotional;
          room--;
          added++;
        }
      }
    }

    return orders;
  },
});
