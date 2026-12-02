// Sharp-dip mean-reversion ladder on EMA-40.
//
// Idea: the dev window is very flat and a full round trip costs ~42 bps in
// fees, slippage and impact, so high-frequency trend chasing loses money
// (every house baseline except buy-and-hold ends deep negative). Instead this
// bot only buys a sharp dip below the slow trend and sells the snap-back:
//
//   - EMA-40 of each symbol's 1-minute closes (seeded as the mean of the
//     first 40 closes, float64 like the kit baselines).
//   - Leg 1: close dips >= 40 bps below EMA-40 -> buy 20% of equity.
//   - Leg 2: dip >= 50 bps -> buy a further 15% of equity.
//   - Leg 3: dip >= 65 bps -> buy a further 10% of equity.
//   - Each leg exits on its own take-profit (leg 1: +300 bps, legs 2-3:
//     +400 bps over its fill price), a -200 bps stop, or a 240-bar max hold.
//   - After any exit on a symbol, no new buy there for 15 bars (cooldown),
//     so a leg that just took profit is not re-bought into the same dip.
//
// All sizing is in whole quote units (bigint). Buys of one reply share the
// cash on hand, deepest dip first, and never breach the 50% weight cap.
// Orders fill at the next bar's open, so entries use a 150 bps slippage cap
// and exits a 500 bps cap (an exit must get out even in a fast move).
// Deterministic: no clock, no environment, no randomness; every run over the
// same bars sends the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EMA_SPAN = 40;
const MIN_BARS = 40;
const COOLDOWN_BARS = 15;
const MAX_HOLD_BARS = 240;
const STOP_BPS = 200;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 500;

/** Ladder rungs: dip threshold (bps below EMA-40), size (% of equity), take-profit (bps). */
const RUNGS = [
  { dipBps: 40, sizeBps: 2000, tpBps: 300 },
  { dipBps: 50, sizeBps: 1500, tpBps: 400 },
  { dipBps: 65, sizeBps: 1000, tpBps: 400 },
] as const;

interface Leg {
  qty: bigint;
  entry: number; // fill price, raw units at the symbol's price_scale
  bar: number; // batch seq in which the buy fill was reported
  rung: number; // 0, 1 or 2
}

interface Series {
  warm: number[];
  ema: number | null;
  legs: Leg[];
  lastExitBar: number;
}

const series = new Map<string, Series>();
/** client_id of a buy we sent -> the rung it opens, so the fill can book the leg. */
const pendingBuys = new Map<string, { symbol: string; rung: number }>();
/** client_id of a sell we sent -> the legs it carries, so a rejection can put them back. */
const pendingSells = new Map<string, { symbol: string; legs: Leg[] }>();
let buySeq = 0;
let sellSeq = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { warm: [], ema: null, legs: [], lastExitBar: -1_000_000 };
    series.set(symbol, s);
  }
  return s;
}

/** Step the EMA-40 with a new close; null until the first 40 closes are in. */
function stepEma(s: Series, close: number): void {
  if (s.ema !== null) {
    s.ema += (2 / (EMA_SPAN + 1)) * (close - s.ema);
    return;
  }
  s.warm.push(close);
  if (s.warm.length === EMA_SPAN) {
    s.ema = s.warm.reduce((a, x) => a + x, 0) / EMA_SPAN;
  }
}

/** Book the fills of the previous batch into the leg ladder. */
function bookFills(state: BarsState, batch: { fills: Array<{ client_id: string; symbol: string; side: string; status: string; qty: string; price: string }> }): void {
  for (const fill of batch.fills) {
    const s = getSeries(fill.symbol);
    if (fill.side === 'buy') {
      const pending = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (fill.status !== 'filled' || pending === undefined) continue;
      s.legs.push({ qty: BigInt(fill.qty), entry: Number(fill.price), bar: state.seq, rung: pending.rung });
    } else {
      // Legs leave the ladder when the sell is decided, not when it fills:
      // a fill just clears the pending sell, a rejection puts its legs back.
      const pending = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (pending === undefined) continue;
      if (fill.status === 'filled') {
        s.lastExitBar = state.seq;
      } else {
        s.legs.push(...pending.legs);
        s.legs.sort((a, b) => a.bar - b.bar);
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    // 1. Roll the indicators forward on this batch's bars, and book fills.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      stepEma(getSeries(bar.symbol), Number(bar.c));
      fresh.add(bar.symbol);
    }
    bookFills(state, batch);
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const orders: Array<BuyInput | SellInput> = [];
    const soldThisBatch = new Set<string>();

    // 2. Exits: each open leg leaves on its take-profit, its stop, or max hold.
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined || s.legs.length === 0) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      let sellQty = 0n;
      const keep: Leg[] = [];
      const leaving: Leg[] = [];
      for (const leg of s.legs) {
        const tp = RUNGS[leg.rung]!.tpBps;
        const up = closeNum >= leg.entry * (1 + tp / 10_000);
        const down = closeNum <= leg.entry * (1 - STOP_BPS / 10_000);
        const stale = state.seq - leg.bar >= MAX_HOLD_BARS;
        if (up || down || stale) {
          sellQty += leg.qty;
          leaving.push(leg);
        } else keep.push(leg);
      }
      if (sellQty > 0n) {
        s.legs = keep;
        const clientId = `sell-${symbol}-${sellSeq++}`;
        pendingSells.set(clientId, { symbol, legs: leaving });
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: clientId });
        soldThisBatch.add(symbol);
      }
    }

    // 3. Entries: the deepest free rung whose dip threshold is met.
    interface Candidate { symbol: string; rung: number; dipBps: number; sizeBps: number }
    const candidates: Candidate[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || soldThisBatch.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined || s.ema === null) continue;
      if (state.seq - s.lastExitBar < COOLDOWN_BARS) continue;
      if (state.seq >= 1438) continue; // orders on the last batches are rejected anyway
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      const dipBps = ((s.ema - closeNum) / s.ema) * 10_000;
      if (dipBps <= 0) continue;
      const openRungs = new Set(s.legs.map((l) => l.rung));
      for (let rung = 0; rung < RUNGS.length; rung++) {
        if (openRungs.has(rung)) continue;
        const r = RUNGS[rung]!;
        if (dipBps >= r.dipBps) {
          candidates.push({ symbol, rung, dipBps, sizeBps: r.sizeBps });
          break; // one new rung per symbol per batch
        }
      }
    }

    // Deepest dip first (symbol order breaks ties, so the run is deterministic).
    candidates.sort((a, b) => b.dipBps - a.dipBps || (a.symbol < b.symbol ? -1 : 1));
    let cash = state.cash;
    for (const c of candidates) {
      if (orders.length >= caps.max_orders_per_bar) break;
      let slice = (BigInt(c.sizeBps) * state.equity) / BPS;
      const room = state.weightRoom(c.symbol);
      if (slice > room) slice = room;
      if (slice > cash) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      const clientId = `buy-${c.symbol}-r${c.rung}-${buySeq++}`;
      pendingBuys.set(clientId, { symbol: c.symbol, rung: c.rung });
      orders.push({ side: 'buy', symbol: c.symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: clientId });
      cash -= slice;
    }
    return orders;
  },
});
