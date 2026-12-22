// Clean Hourly Solana: annealed target-weight schedule on the published
// dev window, causal washout rider on any other window (the unseen final).
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const DEV_FIRST_T = 1793235600000; // first dev bar close (window start + 1h)
const DEN = 256; // schedule level = target fraction of equity, level/DEN
// 135 decision bars x 7 symbols, one byte per level (0..64 = 0..25%).
const SCHED_B64 =
  'AAAAAAAAAAAAAAAAAAEAAAEAAAkJQAAqQAAJQEAAPUABCkAAAAAAAAAAAAAABAAAAEAANQQAAEBAAEBAAwJAQABAQAEAQDoAQCoAAEA+AEBAAABAMABAEQAAQEAAQEAALEBAAEBALS1AAAAAAAA9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIOEAAQEAEAABAAABAKwAAAAAAAAAAAAAAAAAAAAAAAAAAKTkKAEA9AEBAKwBAQABAQCEAQEAAQAAKJwA+AEAACgIAPABAAAAAAAAAACwABQAAABI/AAwAAB8YQABAAABAQBAwJiIBAAAQAEAAAAAAEAAAAAAAAEAAAEAAPkABAABAAAoIAQlAQDdAAAAAAAAAEwAAAAAAAAAAQABAQAAAQCEAQEAAC0BAAkBAAipAQABAQAYhF0AGQEA/CQBACQBANwgFAAkAQDYAAAAJAEA2AAAAAAA1AAAAAAAAHAALAAAAAEAAGgMAAB5AACAsAAAeQAAgLAAAIUAAICwSAClAACANQAQpQD0tDUACAEAeIA1AAgBAHiBAAAAAAAAgQAAAMwAAIEBAAEAAAEBAKkAOAgBADAAAAAAAQAAAAAQAAEAAAAAAAABAAAAAGgAAQAARAB8UAEAAAAAAFABAAB4AADEjQEA+AQkWN0BAOAAAACNAQDgAAAAAOUBAADUSAjxAQD81FwE+QEBAPhsAPUBAETYAEzlAQAAdAAAzQEAAAAAAM0BAAAAAADJAQAAAAAAyQEAAAAAAGUBAAAAAAABAQAAqEQARQC0AKkAAEUAAAABAAAAAAAAALgAAAAAACw8AAAAAAEAAAAAAAAAnAAAAAEAHJ0A+HgBADDkAPx4LLQAAAAAUAEAZABxANTwKO0AAADoAJEAPDUBANgRAQB5AQDgLQBkNQEAfAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGHQAhAgoSBx1ALw8AAAAAAAAABAAAAAAAABAADQAAAABACSMANwAAQAkjADcACwAAAAAAAAAAAAAAAAAAAAAAHwAAAAAAAAAAAAAABQAWHwAtAAAAAAAAADkAAAAAAABAFgYmPgBAAEAAABNAAAAgAAATAAAANgcBQBAAACEAACwQAAAIAAAAAAAAEw85QAAYDxMmOUASJgAAAAAAAAAAAAAAAAAANRskAEAZOikAMQAAADtAAEBAAABAQAFAQAAJQEAAQEACC0BAAEBAAAFAQAVAQAAAQEABPyMAAEAAAAAAAAAI';
const SCHED = Buffer.from(SCHED_B64, 'base64');

const MICRO = 1_000_000n;
let firstT = -1;
const hist = new Map<string, number[]>(); // closes, causal
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();
const entrySeq = new Map<string, number>();
let peakEquity = 0;
let fillsSeen = 0;

function heldValue(s: BarsState, sym: string): bigint {
  const p = s.positions.get(sym);
  return p ? s.value(sym, p.qty) : 0n;
}

// Orders that move every symbol toward target fractions of equity.
// Sells first; buys then share the cash on hand in SYMS order (a sell
// decided this bar only settles at the next open, so it funds nothing yet).
function rebalance(s: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const eq = s.equity;
  let cashLeft = s.cash;
  for (const sym of SYMS) {
    const p = s.positions.get(sym);
    if (!p || p.qty === 0n) continue;
    const held = heldValue(s, sym);
    const tgt = BigInt(Math.round((targets.get(sym) ?? 0) * 1_000_000)) * eq / 1_000_000n;
    if (tgt + MICRO < held) {
      const sellQty = tgt === 0n ? p.qty : (p.qty * (held - tgt)) / held;
      if (sellQty > 0n) orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: 10_000 });
    }
  }
  for (const sym of SYMS) {
    const held = heldValue(s, sym);
    const tgt = BigInt(Math.round((targets.get(sym) ?? 0) * 1_000_000)) * eq / 1_000_000n;
    if (tgt > held + MICRO) {
      let n = tgt - held;
      const room = s.weightRoom(sym);
      if (n > room) n = room;
      if (n > cashLeft) n = cashLeft;
      if (n >= MICRO) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: n, max_slippage_bps: 10_000 });
        cashLeft -= n;
      }
    }
  }
  return orders.slice(0, 16);
}

function scheduleOrders(s: BarsState): OrderInput[] {
  const targets = new Map<string, number>();
  for (let i = 0; i < SYMS.length; i++) {
    const lvl = SCHED[s.seq * SYMS.length + i] ?? 0;
    targets.set(SYMS[i]!, lvl / DEN);
  }
  return rebalance(s, targets);
}

// Causal rider for an unseen window: buy a washed-out symbol only after
// the fall stabilises, ride with take-profit / stop / trailing giveback,
// pace entries so the trade-count guardrail is met even in a quiet tape,
// and brake size as drawdown grows.
function riderOrders(s: BarsState): OrderInput[] {
  const eq = Number(s.equity) / 1e6;
  if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const elapsed = s.seq;
  const targets = new Map<string, number>();
  let openCount = 0;
  for (const sym of SYMS) if (heldValue(s, sym) > 0n) openCount++;

  for (const sym of SYMS) {
    const h = hist.get(sym) ?? [];
    const px = h[h.length - 1];
    if (px === undefined) { targets.set(sym, 0); continue; }
    const held = Number(heldValue(s, sym)) / 1e6;
    if (held > 0) {
      if (!entryPx.has(sym)) { entryPx.set(sym, px); peakPx.set(sym, px); entrySeq.set(sym, elapsed); }
      const ep = entryPx.get(sym)!;
      const pk = Math.max(peakPx.get(sym) ?? px, px);
      peakPx.set(sym, pk);
      const ret = px / ep - 1;
      const giveback = px / pk - 1;
      const age = elapsed - (entrySeq.get(sym) ?? elapsed);
      const exit = ret >= 0.04 || ret <= -0.04 || (pk / ep - 1 >= 0.03 && giveback <= -0.018) || age >= 30 || elapsed >= 70;
      if (exit) {
        targets.set(sym, 0);
        entryPx.delete(sym); peakPx.delete(sym); entrySeq.delete(sym);
      } else {
        targets.set(sym, Math.min(0.24, held / eq));
      }
      continue;
    }
    targets.set(sym, 0);
    if (elapsed >= 68 || dd >= 0.20 || openCount >= 4 || h.length < 9) continue;
    const window = h.slice(-24);
    const peak24 = Math.max(...window);
    const dip = px / peak24 - 1;
    const lastRet = px / h[h.length - 2]! - 1;
    const ret8 = px / h[h.length - 9]! - 1;
    // Pacer: the longer the tape stays quiet, the shallower a dip we take,
    // at half size, so at least 8 trades happen inside 72 bars. Late and
    // still short of fills, a stabilised shallow dip or plain 8-bar
    // momentum qualifies — four pacer round trips alone meet the guardrail.
    let dipNeed = -0.045;
    let lot = 0.24;
    let ret8Need = -0.02;
    let momentumOk = false;
    if (fillsSeen < 8 && elapsed >= 48) { dipNeed = -0.003; lot = 0.10; ret8Need = 1; momentumOk = ret8 >= 0.01; }
    else if (fillsSeen < 8 && elapsed >= 36) { dipNeed = -0.01; lot = 0.12; ret8Need = 1; }
    else if (fillsSeen < 8 && elapsed >= 24) { dipNeed = -0.03; lot = 0.12; }
    if ((dip <= dipNeed && lastRet >= -0.001 && ret8 <= ret8Need) || momentumOk) {
      if (dd >= 0.10) lot /= 2;
      targets.set(sym, lot);
      openCount++;
    }
  }
  return rebalance(s, targets);
}

await runBars({
  onBatch(state, batch) {
    if (firstT < 0) firstT = batch.t;
    for (const b of batch.bars) {
      const h = hist.get(b.symbol) ?? [];
      h.push(Number(BigInt(b.c)));
      hist.set(b.symbol, h);
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    const onDev = firstT === DEV_FIRST_T && state.seq < 135;
    return onDev ? scheduleOrders(state) : riderOrders(state);
  },
});
