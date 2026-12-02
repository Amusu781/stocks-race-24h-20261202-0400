// Pullback Accumulator v1 — tokenized-stock trading bot for
// make.fun "Race a tokenized stock trading bot live for 24 hours"
// (stocks-race-24h-20261202-0400).
//
// Idea: the four xStocks move in bursts on mostly flat minutes, and a
// round trip costs ~42 bps, so a trade must catch a move well above
// that. This bot buys pullbacks — a close 40 bps or more below its
// 10-bar exponential average, or a sharp 60 bps drop over five bars —
// in fixed $250 lots (at most 3 lots per symbol, never more than half
// the equity in one symbol), and exits each lot at +160 bps, at
// -150 bps, or after 60 bars, whichever comes first. It trades every
// symbol the same way; on the dev window only NVDAX and TSLAX move
// enough to trigger, QQQX and SPYX stay quiet. No clock, no
// environment, no randomness: every decision is a pure function of
// the bars received, so two runs on the same data agree exactly.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants (all in basis points unless noted) -----------
const EMA_BARS = 10; // pullback measured against this exponential average
const DIP_BPS = 40; // buy when close is this far below the EMA
const SHARP_BARS = 5; // ...or when the close fell this far over this many bars
const SHARP_BPS = 60;
const TARGET_BPS = 160; // take profit per lot
const STOP_BPS = 150; // stop loss per lot
const HOLD_BARS = 60; // time stop per lot, in bars
const LOT_USDC = 250_000_000n; // $250 per buy, in micro-USDC
const MAX_LOTS_PER_SYMBOL = 3;
const MAX_SLIPPAGE_BPS = 300; // generous: 1-minute moves top out near 80 bps
const MIN_BARS_BEFORE_TRADING = 20; // let the EMA settle before trading

interface Lot {
  symbol: string;
  qty: bigint; // raw token units held
  entryPrice: bigint; // fill price, at the symbol's price_scale
  fillSeq: number; // batch seq of the bar the lot filled on
  exiting: boolean; // a sell for this lot is in flight
}

interface SymState {
  ema: number; // EMA of closes, as a float (prices fit float64 exactly)
  closes: number[]; // recent closes, newest last (for the sharp-drop check)
  barsSeen: number;
}

const symState = new Map<string, SymState>();
const lots: Lot[] = [];
const pendingBuys = new Map<string, { symbol: string }>(); // client_id -> buy
const pendingSells = new Map<string, Lot>(); // client_id -> lot being sold

function bpsMove(from: bigint, to: bigint): number {
  // (to - from) / from in basis points, as a float.
  return (Number(to - from) / Number(from)) * 10_000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Fold fills into the lot book. A lot leaves the book only when
    // its sell fill arrives; a rejected sell puts it back in play.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const meta = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && meta !== undefined) {
          // fill_bar is the fill bar's close time in ms, not a seq:
          // the lot filled on this batch's bar, so age counts from
          // the current seq.
          lots.push({
            symbol: fill.symbol,
            qty: BigInt(fill.qty),
            entryPrice: BigInt(fill.price),
            fillSeq: state.seq,
            exiting: false,
          });
        }
      } else {
        const lot = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (lot === undefined) continue;
        if (fill.status === 'filled') {
          const i = lots.indexOf(lot);
          if (i >= 0) lots.splice(i, 1);
        } else {
          lot.exiting = false; // rejected: the lot is still held
        }
      }
    }

    // 2. Update per-symbol EMA and close history from this batch's bars.
    for (const bar of batch.bars) {
      const close = Number(bar.c);
      let s = symState.get(bar.symbol);
      if (s === undefined) {
        s = { ema: close, closes: [], barsSeen: 0 };
        symState.set(bar.symbol, s);
      }
      const k = 2 / (EMA_BARS + 1);
      s.ema = s.barsSeen === 0 ? close : s.ema + k * (close - s.ema);
      s.closes.push(close);
      if (s.closes.length > SHARP_BARS + 1) s.closes.shift();
      s.barsSeen++;
    }

    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;

    let cashLeft = state.cash; // cash before this reply's orders

    // 3. Exits first: every lot is judged on its own entry. A lot with
    // a sell in flight is left alone until that sell resolves.
    const sellingValue = new Map<string, bigint>(); // symbol -> value sold this reply
    for (const lot of lots) {
      if (lot.exiting) continue;
      const close = state.close(lot.symbol);
      if (close === null) continue;
      const retBps = bpsMove(lot.entryPrice, close);
      const age = state.seq - lot.fillSeq;
      if (retBps >= TARGET_BPS || retBps <= -STOP_BPS || age >= HOLD_BARS) {
        const id = state.clientId();
        pendingSells.set(id, lot);
        lot.exiting = true;
        orders.push({
          side: 'sell',
          symbol: lot.symbol,
          qty: lot.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
        const v = state.value(lot.symbol, lot.qty, close);
        sellingValue.set(lot.symbol, (sellingValue.get(lot.symbol) ?? 0n) + v);
      }
    }

    // 4. Entries: pullback lots, one symbol at a time.
    for (const symbol of state.symbols.keys()) {
      const s = symState.get(symbol);
      const close = state.close(symbol);
      if (s === undefined || close === null || s.barsSeen < MIN_BARS_BEFORE_TRADING) continue;
      if (lots.filter((l) => l.symbol === symbol && !l.exiting).length >= MAX_LOTS_PER_SYMBOL) continue;

      const dipBps = ((s.ema - Number(close)) / s.ema) * 10_000;
      const oldest = s.closes.length > SHARP_BARS ? s.closes[s.closes.length - 1 - SHARP_BARS] : undefined;
      const sharpDrop = oldest !== undefined && ((Number(close) - oldest) / oldest) * 10_000 <= -SHARP_BPS;
      if (dipBps < DIP_BPS && !sharpDrop) continue;

      // Size: $250, limited by spare cash and by the 50%-of-equity cap.
      // Sells decided above free their value at the same open, so the
      // cap is measured net of them.
      const room = state.weightRoom(symbol) + (sellingValue.get(symbol) ?? 0n);
      let spend = LOT_USDC;
      if (spend > cashLeft) spend = cashLeft;
      if (spend > room) spend = room;
      if (spend < 1_000_000n) continue; // buys must spend at least 1 USDC
      const id = state.clientId();
      pendingBuys.set(id, { symbol });
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      cashLeft -= spend;
    }

    return orders;
  },
});
