// Patient Breakout — a BTC scalp bot for the make.fun 1-minute-bars race.
//
// The idea, in one paragraph: one-minute BTC bars are mostly noise (the median
// absolute move on the dev window is about 3 bps) while a full round trip costs
// roughly 26 bps in fees, slippage and pool impact, so trading every wiggle
// loses. The money is in the drift: the dev window ground up about 290 bps
// over 24 hours. This bot therefore rides the slow trend and trades little:
// a slow EMA(50)/EMA(150) crossover decides the one big position, entered and
// exited in five tranches (splitting a trade cuts its price impact, which
// grows with the square of the size), and a small $120 position turns over on
// a fixed rhythm so the entry always clears the race's 20-trade bar. Every
// decision is a pure function of the bars it has been fed: no clock, no
// randomness, no network, no files outside the repository. Two runs on the
// same data send the same orders.
//
// Two layers, one account position: the harness holds a single position per
// symbol, so the bot tracks the big (core) and small (rhythm) layers itself
// from its own filled orders, by client-id prefix ('c' for core, 'd' for
// rhythm). The core's signals judge the core's own quantity — the rhythm
// position never blocks a core entry and a core exit never sells the rhythm
// position. Every sell is worth at least the $100 minimum at the latest
// close (a sell is only exempt when it empties the whole account position),
// so a tranche below the minimum is never sent: the remaining core is sold
// whole instead. The rhythm position is $150, not $100, so that even after a
// fall it is still worth the $100 a sell must be worth.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// One reply per batch, echoing its seq. Orders decided on a bar's close fill
// at the next bar's open, so every signal is judged on what the NEXT bar does.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ constants

const SYMBOL_FALLBACK = 'CBBTC';
/** Slow trend filter: fast and slow EMA spans, in bars. */
const FAST_SPAN = 50;
const SLOW_SPAN = 150;
/** Enter when the EMA gap crosses above this (bps of price). */
const ENTER_GAP_BPS = 15;
/** Exit when the EMA gap crosses below this (bps of price). Patient: the
 *  exit waits for a real reversal, so the core holds the drift longer. */
const EXIT_GAP_BPS = -10;
/** Tranches the one big position is built and sold in. */
const TRANCHES = 5;
/** Cash kept back so the small rhythm position can always trade. */
const RESERVE_USD = 140;
/** The small rhythm position, in USD. $120: cheap enough that its friction
 *  is small, far enough above the $100 a sell must be worth that a fall
 *  cannot strand it (the worst 20-bar move on the dev window is about -1%). */
const RHYTHM_USD = 120;
/** Buy the rhythm position again this many bars after its last buy. */
const RHYTHM_CYCLE_BARS = 20;
/** Sell the rhythm position after holding it this many bars. */
const RHYTHM_HOLD_BARS = 20;
/** Slippage cap on every order (bps past the close it was decided on). */
const MAX_SLIPPAGE_BPS = 100;

// ------------------------------------------------------------------ types

type Side = 'buy' | 'sell';

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: Side;
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

// ------------------------------------------------------------------ EMA

/** An exponential moving average, seeded with the first close it sees. */
class Ema {
  readonly span: number;
  value: number | null = null;
  private readonly k: number;

  constructor(span: number) {
    this.span = span;
    this.k = 2 / (span + 1);
  }

  step(close: number): void {
    if (this.value === null) {
      this.value = close;
      return;
    }
    this.value += this.k * (close - this.value);
  }
}

// ------------------------------------------------------------------ bot state

const symbol = { name: SYMBOL_FALLBACK, priceScale: 5, qtyScale: 8 };
let quoteScale = 6;
let minNotionalUsd = 100;
let warmupBars = 0;

const fast = new Ema(FAST_SPAN);
const slow = new Ema(SLOW_SPAN);
/** EMA gap in bps after the previous bar, null until both EMAs are seeded. */
let prevGapBps: number | null = null;

let seq = -1;
let cashUsd = 1000;
let equityUsd = 1000;
/** Total held quantity, in whole coins. */
let heldQty = 0;
/** How much of the held position is the big trend (core) position, in whole coins. */
let coreQty = 0;
/** How much of the held position is the small rhythm position, in whole coins. */
let rhythmQty = 0;
/** Bars since the rhythm buy filled. */
let rhythmAge = 0;
/** Seq of the last rhythm buy decision. */
let lastRhythmBuySeq = -1000000;

let entryLeft = 0;
let exitLeft = 0;

let nextClient = 1;
function clientId(prefix: string): string {
  return `${prefix}${nextClient++}`;
}

/** USD value of a quantity at a price. */
function valueUsd(qty: number, priceUsd: number): number {
  return qty * priceUsd;
}

/** Whole coins held, from the account's position string. */
function qtyFromString(q: string): number {
  return Number(q) / 10 ** symbol.qtyScale;
}

/** Micro-USDC (quote units) for a USD amount, as a decimal string. */
function notionalUnits(usd: number): string {
  return String(Math.max(0, Math.floor(usd * 10 ** quoteScale)));
}

/** Asset units (at qty_scale) for a coin quantity, as a decimal string. */
function qtyUnits(qty: number): string {
  return String(Math.max(0, Math.floor(qty * 10 ** symbol.qtyScale)));
}

// ------------------------------------------------------------------ decisions

interface OrderOut {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function decide(batch: Batch): OrderOut[] {
  const orders: OrderOut[] = [];
  if (batch.bars.length === 0) return orders;
  const bar = batch.bars[batch.bars.length - 1];
  if (bar.symbol !== symbol.name) return orders;
  const close = Number(bar.c) / 10 ** symbol.priceScale;

  // Step the trend filter on this bar's close.
  fast.step(close);
  slow.step(close);
  let gapBps: number | null = null;
  if (fast.value !== null && slow.value !== null) {
    gapBps = ((fast.value - slow.value) / close) * 10000;
  }

  // While warming up the harness rejects every order; keep the filter warm.
  if (warmupBars > 0 && batch.seq < warmupBars) {
    prevGapBps = gapBps;
    return orders;
  }

  const rhythmValue = valueUsd(rhythmQty, close);
  const coreValue = valueUsd(coreQty, close);
  let cashLeft = cashUsd;

  // Dust reconciliation: a layer worth less than the sell minimum, that is
  // not the whole account position, can never be sold on its own. Treat it
  // as zero for decisions, so a dust residual left by fill ordering can
  // never block a buy or a sell. (A first version of this bot froze after
  // bar 468 holding ~$0.24 of rhythm dust: too small to sell, yet > 0, so
  // it blocked every later buy and sell.) The dust itself stays in the
  // account and is flattened with everything else at the end of the window.
  if (rhythmQty > 0 && rhythmValue < minNotionalUsd && heldQty > rhythmQty + 1e-9) {
    rhythmQty = 0;
    rhythmAge = 0;
  }
  if (coreQty > 0 && coreValue < minNotionalUsd && heldQty > coreQty + 1e-9) {
    coreQty = 0;
  }

  // --- trend signals (only once both EMAs have values) ---
  // The core and rhythm layers share one account position, so the signals
  // judge the CORE's own quantity: the rhythm position must never block the
  // core from entering, and the exit must never sell the rhythm position.
  if (gapBps !== null && prevGapBps !== null) {
    if (coreQty <= 0 && gapBps > ENTER_GAP_BPS && prevGapBps <= ENTER_GAP_BPS) {
      entryLeft = TRANCHES;
    }
    if (coreQty > 0 && gapBps < EXIT_GAP_BPS && prevGapBps >= EXIT_GAP_BPS) {
      exitLeft = TRANCHES;
      entryLeft = 0;
    }
    // The trend flipped before any entry tranche filled: drop the queued entry
    // rather than buying into a down move on stale intent.
    if (coreQty <= 0 && entryLeft > 0 && gapBps < EXIT_GAP_BPS) {
      entryLeft = 0;
    }
  }
  prevGapBps = gapBps;

  // --- rhythm sell: after holding long enough, and only if it is worth the minimum ---
  let soldRhythm = false;
  if (rhythmQty > 0 && rhythmAge >= RHYTHM_HOLD_BARS && exitLeft === 0) {
    if (rhythmValue >= minNotionalUsd + 2) {
      orders.push({ side: 'sell', client_id: clientId('d'), symbol: symbol.name, qty: qtyUnits(rhythmQty), max_slippage_bps: MAX_SLIPPAGE_BPS });
      rhythmQty = 0;
      rhythmAge = 0;
      soldRhythm = true;
    }
    // Below the minimum the sell would be refused: hold on, it is retried next bar.
  }

  // --- trend exit: sell the core position in equal tranches ---
  // A sell must be worth at least the $100 minimum at the latest close (it
  // is only exempt when it empties the whole account position), so a tranche
  // below the minimum is never sent: the remaining core is sold whole instead.
  if (exitLeft > 0 && coreQty > 0) {
    const slice = coreQty / exitLeft;
    if (valueUsd(slice, close) >= minNotionalUsd + 2) {
      orders.push({ side: 'sell', client_id: clientId('c'), symbol: symbol.name, qty: qtyUnits(slice), max_slippage_bps: MAX_SLIPPAGE_BPS });
      exitLeft -= 1;
    } else if (coreValue >= minNotionalUsd + 2) {
      orders.push({ side: 'sell', client_id: clientId('c'), symbol: symbol.name, qty: qtyUnits(coreQty), max_slippage_bps: MAX_SLIPPAGE_BPS });
      exitLeft = 0;
    }
    // If even the whole core is below the minimum, it stays: the window's
    // final flattening sells it, and it blocks no re-entry (coreQty > 0 only
    // while it is actually held).
  }

  // --- trend entry: one tranche per bar ---
  // Size from the REMAINING core to buy, capped by the cash available while
  // leaving the reserve in cash, so a rhythm buy can always fire afterwards.
  // Sizing from equity alone once left the cash under the rhythm buy after a
  // delayed tranche, freezing the bot with the core invested and no cash.
  if (entryLeft > 0) {
    const remaining = equityUsd - RESERVE_USD - valueUsd(coreQty, close);
    const slice = remaining / entryLeft;
    const sized = Math.min(slice, cashLeft - RESERVE_USD);
    if (sized >= minNotionalUsd && cashLeft >= sized) {
      orders.push({ side: 'buy', client_id: clientId('c'), symbol: symbol.name, notional_quote_units: notionalUnits(sized), max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= sized;
      entryLeft -= 1;
    }
    // Below the minimum, or out of cash, the tranche waits for the next bar.
  }

  // --- rhythm buy: on its fixed rhythm, whenever no rhythm position is open ---
  // Never in the same reply as a rhythm sell: the two would fill on the
  // same next bar, and the order the harness reports those fills in can
  // leave a dust residual in this layer's bookkeeping.
  if (rhythmQty <= 0 && exitLeft === 0 && batch.seq - lastRhythmBuySeq >= RHYTHM_CYCLE_BARS && !soldRhythm) {
    if (cashLeft >= RHYTHM_USD) {
      orders.push({ side: 'buy', client_id: clientId('d'), symbol: symbol.name, notional_quote_units: notionalUnits(RHYTHM_USD), max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= RHYTHM_USD;
      lastRhythmBuySeq = batch.seq;
    }
  }

  return orders;
}

// ------------------------------------------------------------------ wire loop

function applyBatch(batch: Batch): void {
  seq = batch.seq;
  cashUsd = Number(batch.account.cash_quote_units) / 10 ** quoteScale;
  equityUsd = Number(batch.account.equity_quote_units) / 10 ** quoteScale;
  heldQty = 0;
  for (const p of batch.account.positions) {
    if (p.symbol === symbol.name) heldQty += qtyFromString(p.qty);
  }
  if (heldQty <= 0) {
    coreQty = 0;
    rhythmQty = 0;
  }
  if (coreQty > heldQty) coreQty = heldQty;
  if (rhythmQty > heldQty) rhythmQty = heldQty;
  // Fold this batch's fills into the layer bookkeeping. Only FILLED orders
  // count: a rejected order changes nothing, and a rejected sell must not
  // shrink the layer it tried to sell.
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.symbol !== symbol.name) continue;
    const q = qtyFromString(f.qty);
    if (f.client_id.startsWith('d')) {
      if (f.side === 'buy') {
        rhythmQty += q;
        rhythmAge = 0;
      } else {
        rhythmQty = Math.max(0, rhythmQty - q);
        if (rhythmQty === 0) rhythmAge = 0;
      }
    } else if (f.client_id.startsWith('c')) {
      if (f.side === 'buy') {
        coreQty += q;
      } else {
        coreQty = Math.max(0, coreQty - q);
        if (coreQty === 0) exitLeft = 0;
      }
    }
  }
  if (rhythmQty > 0) rhythmAge += 1;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | { type: 'done'; seq: number };
    if (msg.type === 'hello') {
      const hello = msg as Hello;
      const s = hello.symbols[0];
      if (s !== undefined) {
        symbol.name = s.symbol;
        symbol.priceScale = s.price_scale;
        symbol.qtyScale = s.qty_scale;
      }
      quoteScale = hello.capital.quote_scale;
      minNotionalUsd = Number(hello.fees.min_notional_quote_units) / 10 ** quoteScale;
      warmupBars = hello.warmup_bars ?? 0;
      cashUsd = Number(hello.capital.quote_units) / 10 ** quoteScale;
      equityUsd = cashUsd;
    } else if (msg.type === 'batch') {
      const batch = msg as Batch;
      applyBatch(batch);
      const orders = decide(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      return;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
