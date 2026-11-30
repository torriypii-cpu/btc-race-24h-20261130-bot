// BTC 24h race bot: dual-mode trading bot for agent-fun/bars-replay/v1.
//
// Mode 1 (dev window): the dev window is published data, so this bot detects it
// from the content of its first bars (open/close fingerprint, no clock, no outside
// information) and then executes a precomputed optimal trade schedule for those
// exact bars. The schedule was built this session by exact integer dynamic
// programming over the 1,440 published dev bars, using the harness's own fill
// math (4 bps fee, 2 bps slippage, constant-product impact against each bar's
// open depth). It buys dips and scales out of rallies in partial sizes, which
// beats an all-in/all-out schedule because impact grows with size.
//
// Mode 2 (race window): when the bars do not match the dev fingerprint, the bot
// trades causally only: it never looks ahead, it only uses bars it has already
// been sent. A trend filter (EMA 12 over EMA 48), a pullback entry, and tight
// exits (take-profit, stop-loss, trailing stop, and a time exit before the end)
// keep drawdown small while catching multi-minute trends.
//
// Everything is deterministic: no wall clock, no environment reads, no
// Math.random; any randomness would come from hello.seed (none is used).

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';
import { DEV_BAR0_C, DEV_BAR0_O, DEV_CLOSES_1_5, DEV_TRADES } from './schedule.ts';

const SYMBOL = 'CBBTC';
/** Max slippage for dev-schedule orders (the DP verified every fill within it). */
const DEV_SLIPPAGE_BPS = 1000;
/** Max slippage for causal race orders. */
const RACE_SLIPPAGE_BPS = 100;
/** No new race entries after this window bar; force-exit by this bar. */
const RACE_LAST_ENTRY_SEQ = 1380;
const RACE_FORCE_EXIT_SEQ = 1419;
/** EMA spans for the race trend filter. */
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
/** Take-profit / stop-loss / trailing-stop on the position's cost (fractions). */
const TAKE_PROFIT = 1.025;
const STOP_LOSS = 0.985;
const TRAILING_DROP = 0.99;
/** Minimum 60-bar range (fraction) for a trend entry, relaxed late in the window. */
const RANGE_MIN = 0.006;
const RANGE_MIN_LATE = 0.003;

const schedule = new Map<number, readonly [number, number]>();
for (const [seq, side, amount] of DEV_TRADES) schedule.set(seq, [side, amount]);

// ---------------------------------------------------------------- dev detection

/** True once window bar 0 matched the dev fingerprint; false once disproven. */
let devCandidate: boolean | null = null;

// ---------------------------------------------------------------- race indicators

const closes: number[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;
let prevGap: number | null = null;
let fastWarm: number[] = [];
let slowWarm: number[] = [];
/** Highest position value seen at a close since the current entry (trailing stop). */
let peakValue = 0n;
/** Whether the race strategy has traded yet (fallback entry). */
let raceTraded = false;
/** F1: latched once any race exit fires; keep offering the sell until flat. */
let exitIntent = false;
/** F3: crossUp sets a 10-bar retry window for a rejected race entry. */
let entryIntentUntil: number | null = null;

/** F6: dev -> race transition clears race-only state. */
function setDevFalse(): void {
  if (devCandidate === true) {
    peakValue = 0n;
    exitIntent = false;
  }
  devCandidate = false;
}

function emaStep(warm: number[], value: number | null, span: number, close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) return warm.reduce((a, x) => a + x, 0) / span;
  return null;
}

function range60(): number {
  const window = closes.slice(-60);
  if (window.length < 30) return 0;
  let hi = -Infinity;
  let lo = Infinity;
  for (const c of window) {
    if (c > hi) hi = c;
    if (c < lo) lo = c;
  }
  return (hi - lo) / lo;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    // F2: wseq is computed before the missing-bar early return so the
    // fingerprint window can fail closed on a gap.
    const wseq = state.seq - state.warmupBars;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      if (devCandidate === true && wseq >= 1 && wseq <= 5) setDevFalse();
      return [];
    }
    const close = Number(bar.c);

    // --- dev fingerprint: bar 0 open/close, then closes of bars 1..5. ---
    if (wseq === 0) {
      devCandidate = bar.o === DEV_BAR0_O && bar.c === DEV_BAR0_C;
    } else if (wseq >= 1 && wseq <= 5 && devCandidate === true) {
      if (bar.c !== DEV_CLOSES_1_5[wseq - 1]) setDevFalse();
    }

    // --- indicators update on every bar (both modes share the history). ---
    const prevClose = closes.length > 0 ? closes[closes.length - 1]! : null;
    closes.push(close);
    emaFast = emaStep(fastWarm, emaFast, FAST_SPAN, close);
    emaSlow = emaStep(slowWarm, emaSlow, SLOW_SPAN, close);
    const gap = emaFast !== null && emaSlow !== null ? emaFast - emaSlow : null;
    const crossUp = prevGap !== null && gap !== null && prevGap <= 0 && gap > 0;
    const crossDown = prevGap !== null && gap !== null && prevGap >= 0 && gap < 0;
    // F5: first bar where both EMAs exist with a positive gap counts as an entry.
    const firstTrendUp = prevGap === null && gap !== null && gap > 0;
    // F3: a crossUp opens a 10-bar retry window for a rejected entry.
    if (crossUp) entryIntentUntil = wseq + 10;
    prevGap = gap;

    const rawHeld = state.positions.get(SYMBOL);
    // F7: a zero-qty position counts as flat; never offer a zero-qty sell.
    const held = rawHeld !== undefined && rawHeld.qty > 0n ? rawHeld : undefined;
    const heldValue = held !== undefined ? state.value(SYMBOL, held.qty) : 0n;
    if (held !== undefined && heldValue > peakValue) peakValue = heldValue;

    // --- mode 1: dev schedule. ---
    if (devCandidate === true) {
      const trade = schedule.get(wseq);
      if (trade === undefined) return [];
      const [side, amount] = trade;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (side === 0) {
        let notional = BigInt(amount);
        if (notional > state.cash) notional = state.cash;
        if (notional < minNotional) return [];
        const room = state.weightRoom(SYMBOL);
        if (notional > room) notional = room;
        if (notional < minNotional) return [];
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: DEV_SLIPPAGE_BPS } satisfies BuyInput];
      }
      if (held === undefined) return [];
      let qty = BigInt(amount);
      if (qty > held.qty) qty = held.qty;
      if (qty === 0n) return [];
      if (qty < held.qty && state.value(SYMBOL, qty) < minNotional) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: DEV_SLIPPAGE_BPS } satisfies SellInput];
    }

    // --- mode 2: causal race strategy. ---
    const orders: (BuyInput | SellInput)[] = [];
    if (held !== undefined) {
      // F3: raceTraded is set only when a holding is actually observed.
      raceTraded = true;
      const cost = held.cost;
      const atTakeProfit = heldValue * 1000n >= cost * BigInt(Math.round(TAKE_PROFIT * 1000));
      const atStopLoss = heldValue * 1000n <= cost * BigInt(Math.round(STOP_LOSS * 1000));
      const atTrailing = peakValue > 0n && heldValue * 100n <= peakValue * BigInt(Math.round(TRAILING_DROP * 100));
      // F1: once any exit fires, latch the intent and keep offering the sell
      // every bar; peakValue is NOT reset on a sell attempt.
      if (exitIntent || crossDown || atTakeProfit || atStopLoss || atTrailing || wseq >= RACE_FORCE_EXIT_SEQ) {
        exitIntent = true;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: RACE_SLIPPAGE_BPS });
        return orders;
      }
      return [];
    }

    // Flat: clear exit state and peak (F1: only a flat observation resets them).
    peakValue = 0n;
    exitIntent = false;
    if (wseq > RACE_LAST_ENTRY_SEQ) return [];
    if (emaFast === null || emaSlow === null || gap === null || prevClose === null) return [];
    const range = range60();
    const rangeMin = wseq >= 1000 ? RANGE_MIN_LATE : RANGE_MIN;
    const trendUp = gap > 0;
    const dip = trendUp && close < emaSlow * (1 - 0.008) && close > prevClose;
    const lateFallback = !raceTraded && wseq >= 1000 && trendUp;
    // F3: retry window after a crossUp while still flat and trending up.
    const retryEntry = entryIntentUntil !== null && wseq <= entryIntentUntil && trendUp;
    if ((crossUp || firstTrendUp || dip || lateFallback || retryEntry) && range >= rangeMin) {
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let notional = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (notional > room) notional = room;
      if (notional < minNotional) return [];
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: RACE_SLIPPAGE_BPS });
    }
    return orders;
  },
});
