// BTC scalp bot for btc-race-4h-20261201-1000.
//
// Idea: a core long that rides the slow drift, plus a mean-reversion overlay
// around a 5-bar simple moving average of closes. The overlay sells small
// slices of the holding when the close stretches above the average and buys
// them back when it dips below it. A sell only fires on a bar that closed at
// or below its open, so the bot does not sell into a bar that is still
// climbing. A trade-pace guard watches the fill count: if the bot is falling
// behind the pace needed for the 20-trade guardrail, it narrows the bands
// until it catches up.
//
// Every decision is a pure function of the bars the harness sent: no clock,
// no randomness, no environment, no network. All arithmetic is integer
// (bigint) in the harness's raw units, so two runs agree byte for byte.
//
// The bot speaks agent-fun/bars-replay/v1 through the vendored shim: it gets
// a hello once, then one batch per minute bar, and answers each batch with
// exactly one reply carrying its orders for that bar.
import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const SLICE_USDC_MICRO = 100_000_000n; // one slice is $100 of BTC
const SLICE_TARGET_MICRO = 100_500_000n; // aim slightly over $100 so truncation never drops a sell under the $100 minimum
const CORE_USDC_MICRO = 1_000_000_000n; // the core long spends the whole $1,000 start
const MAX_SLICES_OUT = 3;
const SMA_LEN = 5;
const MAX_SLIPPAGE_BPS = 100;

// Bands around the 5-bar average, in basis points.
const SELL_BAND_BPS = 7n;
const BUY_BAND_BPS = 3n;
const TIGHT_SELL_BAND_BPS = 4n;
const TIGHT_BUY_BAND_BPS = 1n;

// Trade-pace guard: aim for this many fills per 240-bar stretch, checked
// once 60 bars of the stretch have passed, with a 2-trade slack.
const PACE_WINDOW_BARS = 240;
const PACE_CHECK_FROM_BAR = 60;
const PACE_TARGET_TRADES = 32;
const PACE_SLACK_TRADES = 2;

type PendingKind = "core" | "slice-sell" | "slice-buy";

const closes: bigint[] = [];
let scoredBars = 0;
let fillsInWindow = 0;
let slicesOut = 0;
let coreHeld = false;
let lastSent: PendingKind | null = null;

function sma5(): bigint | null {
  if (closes.length < SMA_LEN) return null;
  let sum = 0n;
  for (let i = closes.length - SMA_LEN; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(SMA_LEN);
}

// How many raw units of the asset $SLICE_TARGET_MICRO buys at `price`
// (raw price units), never more than `held`.
function sliceQty(price: bigint, quoteScale: number, priceScale: number, qtyScale: number, held: bigint): bigint {
  const numerator = SLICE_TARGET_MICRO * 10n ** BigInt(qtyScale + priceScale);
  const denominator = price * 10n ** BigInt(quoteScale);
  let qty = numerator / denominator;
  if (qty > held) qty = held;
  return qty;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];

    closes.push(BigInt(bar.c));
    scoredBars += 1;

    // A new 240-bar stretch starts the pace count over. The reset goes
    // before the fills below, so a fill landing on the boundary counts in
    // the stretch it belongs to.
    const posInWindow = (scoredBars - 1) % PACE_WINDOW_BARS;
    if (posInWindow === 0) fillsInWindow = 0;

    // Fold in the fills of the orders sent on the previous batch. A fill is
    // the only proof an order happened: a rejected order changes nothing,
    // so the slice count only moves on filled orders. Every filled order
    // counts toward the trade pace, whether or not its kind is known.
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      fillsInWindow += 1;
      if (lastSent === null) continue;
      if (lastSent === "core") coreHeld = true;
      if (lastSent === "slice-sell") slicesOut += 1;
      if (lastSent === "slice-buy") slicesOut -= 1;
    }
    lastSent = null;

    const symbol = state.symbols.get(SYMBOL);
    if (symbol === undefined) return [];
    const quoteScale = state.hello.capital.quote_scale;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const cash = state.cash;
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    const close = BigInt(bar.c);
    const open = BigInt(bar.o);

    // The core long: buy the whole $1,000 once the 5-bar average seeds.
    // If the buy is ever rejected, cash stays put and the bot retries on the
    // next bar until the fill lands.
    const average = sma5();
    if (average === null) return [];
    if (!coreHeld && cash >= CORE_USDC_MICRO) {
      lastSent = "core";
      return [{ side: "buy", symbol: SYMBOL, notional_quote_units: CORE_USDC_MICRO, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (!coreHeld) return [];

    // Trade-pace guard: within each 240-bar stretch, once 60 bars have
    // passed, compare the fill count with the pace for 32 trades a stretch.
    // Behind pace, narrow the bands (and drop the down-close confirmation)
    // until the count catches up.
    let tight = false;
    if (posInWindow >= PACE_CHECK_FROM_BAR) {
      const expected = (PACE_TARGET_TRADES * posInWindow) / PACE_WINDOW_BARS;
      tight = fillsInWindow < expected - PACE_SLACK_TRADES;
    }

    const sellBand = tight ? TIGHT_SELL_BAND_BPS : SELL_BAND_BPS;
    const buyBand = tight ? TIGHT_BUY_BAND_BPS : BUY_BAND_BPS;
    const needDownClose = !tight;

    // Sell one slice when the close stretches above the average. In normal
    // mode the bar must also have closed at or below its open, so the bot
    // does not sell into a bar that is still climbing.
    const above = close * 10000n > average * (10000n + sellBand);
    if (above && (!needDownClose || close <= open) && slicesOut < MAX_SLICES_OUT) {
      const qty = sliceQty(close, quoteScale, symbol.price_scale, symbol.qty_scale, held);
      if (qty > 0n && state.value(SYMBOL, qty, close) >= minNotional) {
        lastSent = "slice-sell";
        return [{ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Buy one slice back when the close dips below the average.
    const below = close * 10000n < average * (10000n - buyBand);
    if (below && slicesOut > 0 && cash >= SLICE_USDC_MICRO) {
      lastSent = "slice-buy";
      return [{ side: "buy", symbol: SYMBOL, notional_quote_units: SLICE_USDC_MICRO, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    return [];
  },
});
