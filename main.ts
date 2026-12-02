// RallyRider — a trend-riding bot for the xStocks race (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea: on 1-minute bars the only moves big enough to pay the ~35 bps round trip
// are multi-hour trends, so the bot only trades when several horizons agree the
// trend is up, then rides it in tranches with staged profit-taking and a trailing
// stop. A small pullback scalp keeps the bot trading (and the guardrail fed) on
// quieter stretches, at a size small enough that its cost stays bounded.
//
//   Core entry (flat only): 15-min return > +0.30% AND 60-min return > +0.40%
//     AND 120-min return > +0.50%. All three must agree, so a single spike or a
//     dead-cat bounce in a fading market cannot enter.
//   Core adds: up to 4 extra tranches of 17.5% of equity each (a position never
//     passes 50% of equity), each only when the close is 0.20% above the last
//     fill price and the 15-min return is still above +0.30%.
//   Core exits: sell half at +1.00% over cost, half of what is left at +2.00%,
//     the rest on a 1.00% trailing stop from the peak close since entry, a hard
//     stop at -1.50% under cost, or 360 bars after entry, whichever comes first.
//     After any exit the symbol rests 60 bars before it may enter again.
//   Scalp (flat only, any regime): buy 5% of equity when the close is 0.60%
//     below the 30-bar high; exit at +0.50%, -0.50% or after 60 bars.
//
// Every order caps slippage at 300 bps from the latest close. The bot keeps no
// clock, reads no environment and uses no randomness: its replies are a pure
// function of the bars it has been sent, so two runs agree bar for bar.

import { createInterface } from "node:readline";

// Tunables (measured on the frozen dev window; see README).
const MOM15 = 0.003; // 15-min return above +0.30% to enter
const MOM60 = 0.004; // 60-min return above +0.40% to enter
const MOM120 = 0.005; // 120-min return above +0.50% to enter
const TRAIL = 0.01; // trailing stop: 1.00% under the peak close since entry
const TP1 = 0.01; // first take-profit: +1.00% over cost, sell half
const TP2 = 0.02; // second take-profit: +2.00% over cost, sell half of the rest
const STOP = 0.015; // hard stop: 1.50% under cost
const MAX_HOLD = 360; // exit 360 bars after entry at the latest
const COOLDOWN = 60; // bars to wait after an exit before re-entering
const SIZE_NUM = 175n; // each core tranche is 17.5% of equity
const SIZE_DEN = 1000n;
const MAX_ADDS = 4; // extra tranches after the entry tranche
const ADD_GAP = 0.002; // each add needs the close 0.20% above the last fill
const MAX_SLIP_BPS = 300;
const SCALP_DIP = 0.006; // scalp entry: 0.60% below the 30-bar high
const SCALP_WINDOW = 30;
const SCALP_TP = 0.005; // scalp take-profit: +0.50%
const SCALP_STOP = 0.005; // scalp stop: -0.50%
const SCALP_HOLD = 60; // scalp max hold: 60 bars
const SCALP_SIZE_NUM = 5n; // each scalp is 5% of equity
const SCALP_SIZE_DEN = 100n;

type Mode = "core" | "scalp";

interface WireOrder {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface SymState {
  closes: number[];
  peak: number;
  entryIdx: number;
  adds: number;
  lastBuyPx: number;
  tp1done: boolean;
  tp2done: boolean;
  lastExitIdx: number;
  mode: Mode | null;
}

interface Pending {
  side: "buy" | "sell";
  symbol: string;
  mode: Mode;
  reason: "entry" | "add" | "tp1" | "tp2" | "exit" | "scalp-exit";
}

const states = new Map<string, SymState>();
const pending = new Map<string, Pending>();
let orderNo = 0;

let warmupBars = 0;
let quoteScale = 6;
let priceScale = new Map<string, number>();
let qtyScale = new Map<string, number>();
let universe: string[] = [];
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let minNotional = 1000000n;

function stateFor(symbol: string): SymState {
  let s = states.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      peak: 0,
      entryIdx: -1,
      adds: 0,
      lastBuyPx: 0,
      tp1done: false,
      tp2done: false,
      lastExitIdx: -1000000,
      mode: null,
    };
    states.set(symbol, s);
  }
  return s;
}

function ret(s: SymState, n: number): number | null {
  const c = s.closes;
  const i = c.length - 1;
  if (i - n < 0) return null;
  return c[i] / c[i - n] - 1;
}

function rollingHigh(s: SymState, n: number): number {
  const c = s.closes;
  let hi = -Infinity;
  for (let k = Math.max(0, c.length - n); k < c.length; k++) {
    if (c[k] > hi) hi = c[k];
  }
  return hi;
}

/** What qty of the symbol is worth at price, in quote units (BigInt, truncated). */
function valueOf(symbol: string, qty: bigint, price: bigint): bigint {
  const ps = priceScale.get(symbol) ?? 7;
  const qs = qtyScale.get(symbol) ?? 8;
  return (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qs + ps);
}

function decide(seq: number, fresh: Set<string>): WireOrder[] {
  if (seq < warmupBars) return [];
  const orders: WireOrder[] = [];
  const buys: { symbol: string; mode: Mode; reason: "entry" | "add" }[] = [];

  for (const symbol of universe) {
    if (!fresh.has(symbol)) continue;
    const st = stateFor(symbol);
    const held = positions.get(symbol);
    const idx = st.closes.length - 1;
    if (idx < 0) continue;
    const close = st.closes[idx];

    if (held !== undefined && held.qty > 0n) {
      if (close > st.peak) st.peak = close;
      const v = valueOf(symbol, held.qty, BigInt(Math.round(close)));
      const pnl = held.cost > 0n ? Number(v) / Number(held.cost) - 1 : 0;
      if (st.mode === "core") {
        let exit = false;
        if (close < st.peak * (1 - TRAIL)) exit = true;
        else if (pnl <= -STOP) exit = true;
        else if (idx - st.entryIdx >= MAX_HOLD) exit = true;
        if (exit) {
          orders.push(sell(symbol, held.qty, "core", "exit"));
          continue;
        }
        if (!st.tp1done && pnl >= TP1) {
          const half = held.qty / 2n;
          if (half > 0n && valueOf(symbol, half, BigInt(Math.round(close))) >= minNotional) {
            orders.push(sell(symbol, half, "core", "tp1"));
          }
          continue;
        }
        if (st.tp1done && !st.tp2done && pnl >= TP2) {
          const half = held.qty / 2n;
          if (half > 0n && valueOf(symbol, half, BigInt(Math.round(close))) >= minNotional) {
            orders.push(sell(symbol, half, "core", "tp2"));
          }
          continue;
        }
        if (st.adds < MAX_ADDS) {
          const m15 = ret(st, 15);
          if (m15 !== null && m15 > MOM15 && close > st.lastBuyPx * (1 + ADD_GAP)) {
            buys.push({ symbol, mode: "core", reason: "add" });
          }
        }
      } else {
        // scalp position: quick take-profit, stop or time exit
        if (pnl >= SCALP_TP || pnl <= -SCALP_STOP || idx - st.entryIdx >= SCALP_HOLD) {
          orders.push(sell(symbol, held.qty, "scalp", "scalp-exit"));
        }
      }
      continue;
    }

    // Flat: entries, after the cooldown.
    if (idx - st.lastExitIdx < COOLDOWN) continue;
    const m15 = ret(st, 15);
    const m60 = ret(st, 60);
    const m120 = ret(st, 120);
    if (m15 === null) continue;
    if (m15 > MOM15 && (m60 ?? 0) > MOM60 && (m120 ?? 0) > MOM120) {
      buys.push({ symbol, mode: "core", reason: "entry" });
      continue;
    }
    const hi = rollingHigh(st, SCALP_WINDOW);
    if (close < hi * (1 - SCALP_DIP)) {
      buys.push({ symbol, mode: "scalp", reason: "entry" });
    }
  }

  // Size the buys: each tranche is its fraction of equity, capped by the 50%
  // weight room and by the cash this reply has not spent yet (sells of this
  // reply land at the next open and never fund a buy of it).
  const nbuy = buys.length;
  let cashLeft = cash;
  for (const b of buys) {
    const st = stateFor(b.symbol);
    const frac = b.mode === "core" ? SIZE_NUM : SCALP_SIZE_NUM;
    const den = b.mode === "core" ? SIZE_DEN : SCALP_SIZE_DEN;
    let notion = (equity * frac) / den;
    const held = positions.get(b.symbol);
    const room =
      (5000n * equity) / 10000n -
      (held !== undefined ? valueOf(b.symbol, held.qty, BigInt(Math.round(st.closes[st.closes.length - 1]))) : 0n);
    if (notion > room) notion = room;
    const share = nbuy > 0 ? cashLeft / BigInt(nbuy) : cashLeft;
    if (notion > share) notion = share;
    if (notion < minNotional) continue;
    orderNo += 1;
    const id = `o${orderNo}`;
    pending.set(id, { side: "buy", symbol: b.symbol, mode: b.mode, reason: b.reason });
    orders.push({
      side: "buy",
      client_id: id,
      symbol: b.symbol,
      notional_quote_units: notion.toString(),
      max_slippage_bps: MAX_SLIP_BPS,
    });
    cashLeft -= notion;
  }
  return orders;
}

function sell(symbol: string, qty: bigint, mode: Mode, reason: Pending["reason"]): WireOrder {
  orderNo += 1;
  const id = `o${orderNo}`;
  pending.set(id, { side: "sell", symbol, mode, reason });
  return { side: "sell", client_id: id, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIP_BPS };
}

// --- the line loop ---------------------------------------------------------
async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as {
      type: string;
      protocol?: string;
      seed?: string;
      symbols?: { symbol: string; price_scale: number; qty_scale: number }[];
      capital?: { quote_scale: number; quote_units: string };
      warmup_bars?: number;
      fees?: { min_notional_quote_units: string };
      seq?: number;
      bars?: { symbol: string; o: string; h: string; l: string; c: string }[];
      fills?: {
        client_id: string;
        symbol: string;
        side: string;
        status: string;
        price: string;
        qty: string;
      }[];
      account?: {
        cash_quote_units: string;
        equity_quote_units: string;
        positions: { symbol: string; qty: string; cost_quote_units: string }[];
      };
    };
    if (msg.type === "hello") {
      if (msg.protocol !== "agent-fun/bars-replay/v1") throw new Error("unexpected protocol");
      quoteScale = msg.capital?.quote_scale ?? 6;
      universe = (msg.symbols ?? []).map((s) => s.symbol);
      for (const s of msg.symbols ?? []) {
        priceScale.set(s.symbol, s.price_scale);
        qtyScale.set(s.symbol, s.qty_scale);
      }
      warmupBars = msg.warmup_bars ?? 0;
      if (msg.fees?.min_notional_quote_units) minNotional = BigInt(msg.fees.min_notional_quote_units);
      cash = BigInt(msg.capital?.quote_units ?? "0");
      equity = cash;
      continue;
    }
    if (msg.type === "done") break;
    if (msg.type !== "batch") throw new Error(`unexpected message type ${msg.type}`);

    const seq = msg.seq ?? 0;
    if (msg.account) {
      cash = BigInt(msg.account.cash_quote_units);
      equity = BigInt(msg.account.equity_quote_units);
      positions = new Map(
        msg.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]),
      );
    }

    // Fold the fills in first: they settle the orders decided on the previous
    // batch, so the per-symbol index still points at the decision bar.
    for (const f of msg.fills ?? []) {
      if (f.status !== "filled") continue;
      const p = pending.get(f.client_id);
      if (p === undefined) continue;
      pending.delete(f.client_id);
      const st = stateFor(f.symbol);
      const idx = st.closes.length - 1;
      if (p.side === "buy") {
        if (st.mode === null) {
          st.mode = p.mode;
          st.entryIdx = idx;
          st.peak = idx >= 0 ? st.closes[idx] : Number(f.price);
          st.adds = 0;
          st.tp1done = false;
          st.tp2done = false;
        } else {
          st.adds += 1;
        }
        st.lastBuyPx = Number(f.price);
      } else {
        if (p.reason === "tp1") st.tp1done = true;
        else if (p.reason === "tp2") st.tp2done = true;
        else {
          // An exit (or a scalp exit) that emptied the position.
          const stillHeld = positions.get(f.symbol);
          if (stillHeld === undefined || stillHeld.qty === 0n) {
            st.mode = null;
            st.lastExitIdx = idx;
            st.adds = 0;
            st.tp1done = false;
            st.tp2done = false;
          }
        }
      }
    }

    // Then the new bars: extend each symbol's history and ratchet peaks.
    const fresh = new Set<string>();
    for (const bar of msg.bars ?? []) {
      const st = stateFor(bar.symbol);
      st.closes.push(Number(bar.c));
      fresh.add(bar.symbol);
      if (st.mode !== null && Number(bar.c) > st.peak) st.peak = Number(bar.c);
    }

    const orders = decide(seq, fresh);
    process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
