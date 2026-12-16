// Tilted trend-ride with washout entries for the agent-fun/bars-replay/v1 harness.
//
// Design (72 hourly bars, long only, 25% max weight, fee+slippage ~15bps/side):
// - Cold start probe: 14.2% in each of the 7 symbols on the first scored bar, so the
//   bot is invested like buy-and-hold from the start instead of bleeding cash drag
//   while it waits for lookbacks, and the >=8 trades guardrail is secured early.
// - Every 12 bars a relative-strength tilt: score = 0.55*rank(ret12) + 0.30*rank(ret24)
//   + a small static high-beta tilt + a washout bonus. Held symbols are kept unless
//   they fall to rank 7 (hysteresis: no resizing, no churn); freed cash rotates into
//   the top-4 and tops the strongest held names up toward the 24.9% cap.
// - Breadth brake: exposure 99% when >=5/7 symbols are up over 12 bars, 88% at 3-4,
//   60% at <=2, but 72% in a deep washout (market ret12 < -4%) where bounces pay.
// - Risk exits checked every bar: cut a position down 4.5% from cost (after 4 bars),
//   trail out 5.5% from the peak close once up 5%. Cooldowns stop instant re-entry.
// - Washout entry between rebalances: a symbol down >4.5% in 6 bars and stabilising
//   (last bar > -0.4%) is bought at up to 20% when cash is idle.
// - Drawdown brake: equity 10% under its peak scales exposure by 0.65, 16% by 0.4,
//   keeping the 25% max-drawdown guardrail far away.
// Sell proceeds never fund same-reply buys in this harness, so buys that cash cannot
// cover are remembered as pending targets and placed on the next bar instead.
// Fully deterministic: no clock, no randomness, no environment reads.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const BETA: Record<string, number> = {
  FARTCOIN: 1.3, POPCAT: 1.25, WIF: 1.2, RAY: 1.15, SOL: 1.0, JITOSOL: 0.95, WETH: 0.8,
};
const PROBE = 0.142; // 7 x 14.2% = 99.4% invested, matching buy-and-hold's start
const MAX_W = 0.249;
const REBAL = 12;
const STOP = -0.045;
const TRAIL = 0.055;
const SLIP = 300; // generous: a refused fill costs more than modelled slippage here

let symbols: Sym[] = [];
let warmup = 0;
let quoteScale = 6;
const closes = new Map<string, number[]>(); // close as float USDC price
const latestRaw = new Map<string, bigint>();
let cash = 0; // quote units (float, micro-USDC)
let equity = 0;
const positions = new Map<string, { qty: bigint; cost: number }>();
let orderSeq = 0;
let equityPeak = 0;
const cooldownUntil = new Map<string, number>();
const peakClose = new Map<string, number>();
const entrySeq = new Map<string, number>();
const washAt = new Map<string, number>();
let pendingBuys = new Map<string, number>(); // symbol -> target weight, expires next bar
let probed = false;
let lastRebal = -99;

function priceOf(s: string): number {
  const h = closes.get(s);
  return h && h.length ? h[h.length - 1] : 0;
}
function valueOf(s: string): number {
  const p = positions.get(s);
  const sym = symbols.find((x) => x.symbol === s);
  const raw = latestRaw.get(s);
  if (!p || !sym || raw === undefined) return 0;
  // qty * price * 10^quoteScale / 10^(qty_scale + price_scale), in quote units
  return (Number(p.qty) * Number(raw) * 10 ** quoteScale) / 10 ** (sym.qty_scale + sym.price_scale);
}
function ret(s: string, k: number): number | null {
  const h = closes.get(s);
  if (!h || h.length <= k) return null;
  const then = h[h.length - 1 - k];
  return then > 0 ? h[h.length - 1] / then - 1 : null;
}
function buyOrder(s: string, notional: number): Order {
  return {
    side: 'buy', client_id: `o${++orderSeq}`, symbol: s,
    notional_quote_units: String(Math.floor(notional)), max_slippage_bps: SLIP,
  };
}
function sellOrder(s: string, qty: bigint): Order {
  return { side: 'sell', client_id: `o${++orderSeq}`, symbol: s, qty: String(qty), max_slippage_bps: SLIP };
}

// Place buys toward target weights with the cash actually on hand; remember the rest.
function executeTargets(targets: Map<string, number>, orders: Order[]): void {
  let spendable = cash * 0.999;
  const nextPending = new Map<string, number>();
  // Sells first: exits and trims.
  for (const sym of symbols) {
    const s = sym.symbol;
    const p = positions.get(s);
    if (!p || p.qty === 0n) continue;
    const want = (targets.get(s) ?? 0) * equity;
    const cur = valueOf(s);
    // A full exit always trades, however small the residual: a sub-threshold
    // leftover would otherwise re-trigger its stop every bar and block rebalances.
    if (want <= 0 || want < cur - 0.04 * equity) {
      const frac = want <= 0 ? 1 : Math.min(1, (cur - want) / cur);
      const qty = frac >= 0.999 ? p.qty : BigInt(Math.floor(Number(p.qty) * frac));
      if (qty > 0n) orders.push(sellOrder(s, qty));
    }
  }
  // Buys, strongest target first, limited to cash on hand (sell proceeds land next bar).
  const buys = [...targets.entries()]
    .filter(([s, w]) => w * equity > valueOf(s) + 0.04 * equity)
    .sort((a, b) => b[1] - a[1]);
  for (const [s, w] of buys) {
    const room = Math.min(MAX_W * equity - valueOf(s), w * equity - valueOf(s));
    const spend = Math.min(room, spendable);
    if (spend > 20_000_000) { // > $20, far above the $1 minimum notional
      orders.push(buyOrder(s, spend));
      spendable -= spend;
      if (room - spend > 0.04 * equity) nextPending.set(s, w);
    } else if (room > 0.04 * equity) {
      nextPending.set(s, w);
    }
  }
  pendingBuys = nextPending;
}

function currentTargets(): Map<string, number> {
  const t = new Map<string, number>();
  for (const sym of symbols) {
    const v = valueOf(sym.symbol);
    if (equity > 0 && v > 0.01 * equity) t.set(sym.symbol, v / equity);
  }
  return t;
}

function rebalance(scored: number, orders: Order[]): void {
  lastRebal = scored;
  const names = symbols.map((s) => s.symbol);
  const rankOf = (k: number) => {
    const vals = new Map(names.map((s) => [s, ret(s, k) ?? 0]));
    const order = [...names].sort((a, b) => (vals.get(a)! - vals.get(b)!) || (a < b ? -1 : 1));
    return { rank: new Map(order.map((s, i) => [s, names.length > 1 ? i / (names.length - 1) : 0])), vals };
  };
  const r12 = rankOf(12);
  const r24 = rankOf(scored >= 24 ? 24 : 12);
  const scores = new Map<string, number>();
  for (const s of names) {
    let sc = 0.55 * r12.rank.get(s)! + 0.3 * r24.rank.get(s)! + 0.15 * ((BETA[s] ?? 1) - 0.8);
    const d6 = ret(s, 6);
    if (d6 !== null && d6 < -0.045) sc += 0.25;
    if (scored < (cooldownUntil.get(s) ?? -1)) sc -= 10;
    scores.set(s, sc);
  }
  const ranked = [...names].sort((a, b) => (scores.get(b)! - scores.get(a)!) || (a < b ? -1 : 1));
  const rankPos = new Map(ranked.map((s, i) => [s, i + 1]));
  const breadth = names.filter((s) => (r12.vals.get(s) ?? 0) > 0).length;
  const mkt = names.reduce((a, s) => a + (r12.vals.get(s) ?? 0), 0) / names.length;
  let expo = breadth >= 5 ? 0.99 : breadth >= 3 ? 0.88 : mkt < -0.04 ? 0.72 : 0.6;
  const dd = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  if (dd > 0.16) expo *= 0.4;
  else if (dd > 0.1) expo *= 0.65;

  const targets = new Map<string, number>();
  for (const s of names) {
    const v = valueOf(s);
    if (equity > 0 && v > 0.01 * equity && rankPos.get(s)! <= 6) targets.set(s, v / equity);
  }
  // Trim lowest-ranked kept names if exposure must fall materially.
  let kept = [...targets.values()].reduce((a, b) => a + b, 0);
  if (kept > expo + 0.12) {
    for (const s of [...targets.keys()].sort((a, b) => rankPos.get(b)! - rankPos.get(a)!)) {
      const excess = [...targets.values()].reduce((a, b) => a + b, 0) - expo;
      if (excess <= 0) break;
      const cut = Math.min(targets.get(s)!, excess);
      const left = targets.get(s)! - cut;
      if (left < 0.01) targets.delete(s);
      else targets.set(s, left);
    }
    kept = [...targets.values()].reduce((a, b) => a + b, 0);
  }
  // Rotate freed cash into the top-4, then top up the strongest held names.
  let room = expo - kept;
  for (const s of ranked.slice(0, 4)) {
    if (room <= 0.03) break;
    if (valueOf(s) <= 0.01 * equity) {
      const add = Math.min(MAX_W, room);
      targets.set(s, add);
      room -= add;
    }
  }
  if (room > 0.03) {
    for (const s of ranked) {
      if (room <= 0.03) break;
      const cur = targets.get(s) ?? 0;
      if (cur > 0.01 && cur < MAX_W) {
        const add = Math.min(MAX_W - cur, room);
        targets.set(s, cur + add);
        room -= add;
      }
    }
  }
  executeTargets(targets, orders);
}

function onBatch(seq: number): Order[] {
  const orders: Order[] = [];
  const scored = seq - warmup;
  if (scored < 0) return orders;
  equityPeak = Math.max(equityPeak, equity);

  // Pending buys from last bar's sells: cash has landed now.
  if (pendingBuys.size > 0) {
    const targets = currentTargets();
    for (const [s, w] of pendingBuys) targets.set(s, Math.max(targets.get(s) ?? 0, w));
    pendingBuys = new Map();
    executeTargets(targets, orders);
    if (orders.length > 0) return orders.slice(0, 16);
  }

  // Cold start probe (or straight to a tilt when warm-up history exists).
  if (!probed && positions.size === 0) {
    probed = true;
    if (warmup >= 12) {
      rebalance(scored, orders);
    } else {
      const targets = new Map(symbols.map((s) => [s.symbol, PROBE]));
      executeTargets(targets, orders);
    }
    return orders.slice(0, 16);
  }
  probed = true;
  if (scored < 6) return orders;

  // Risk exits every bar.
  let stopped = false;
  const targets = currentTargets();
  for (const sym of symbols) {
    const s = sym.symbol;
    const p = positions.get(s);
    if (!p || p.qty === 0n) {
      entrySeq.delete(s);
      peakClose.delete(s);
      continue;
    }
    if (!entrySeq.has(s)) {
      entrySeq.set(s, scored);
      peakClose.set(s, priceOf(s));
    }
    peakClose.set(s, Math.max(peakClose.get(s) ?? 0, priceOf(s)));
    const pnl = p.cost > 0 ? valueOf(s) / p.cost - 1 : 0;
    const held = scored - (entrySeq.get(s) ?? scored);
    if (held >= 4 && pnl < STOP) {
      targets.delete(s);
      cooldownUntil.set(s, scored + 8);
      stopped = true;
    } else if (pnl > 0.05 && peakClose.get(s)! > 0 && priceOf(s) / peakClose.get(s)! - 1 < -TRAIL) {
      targets.delete(s);
      cooldownUntil.set(s, scored + 4);
      stopped = true;
    }
  }
  if (stopped) {
    executeTargets(targets, orders);
    return orders.slice(0, 16);
  }

  // Scheduled rebalance only: cash left idle by stop exits is the brake working.
  // Re-entering early was tested on the dev window and fed the stops again;
  // the next 12-bar mark (or a washout entry) redeploys it with fresh ranks.
  if (scored >= REBAL && scored % REBAL === 0) {
    rebalance(scored, orders);
    return orders.slice(0, 16);
  }

  // Washout entry with idle cash between rebalances.
  if (equity > 0 && cash / equity > 0.14) {
    const cands: [number, string][] = [];
    for (const sym of symbols) {
      const s = sym.symbol;
      const d6 = ret(s, 6);
      const d1 = ret(s, 1);
      if (
        valueOf(s) <= 0.01 * equity && d6 !== null && d6 < -0.045 && (d1 ?? 0) > -0.004 &&
        scored >= (cooldownUntil.get(s) ?? -1) && scored - (washAt.get(s) ?? -99) >= 12
      ) cands.push([d6, s]);
    }
    if (cands.length > 0) {
      cands.sort((a, b) => a[0] - b[0]);
      const s = cands[0][1];
      const t = currentTargets();
      t.set(s, Math.min(0.2, cash / equity - 0.02));
      washAt.set(s, scored);
      executeTargets(t, orders);
    }
  }
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    warmup = msg.warmup_bars ?? 0;
    quoteScale = msg.capital?.quote_scale ?? 6;
    cash = equity = Number(msg.capital?.quote_units ?? 0);
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars ?? []) {
      const sym = symbols.find((x) => x.symbol === bar.symbol);
      if (!sym) continue;
      const raw = BigInt(bar.c);
      latestRaw.set(bar.symbol, raw);
      closes.get(bar.symbol)!.push(Number(raw) / 10 ** sym.price_scale);
    }
    // Keep history aligned for symbols with no bar this batch.
    for (const s of symbols) {
      const h = closes.get(s.symbol)!;
      while (h.length < msg.seq + 1) h.push(h.length ? h[h.length - 1] : 0);
    }
    cash = Number(msg.account.cash_quote_units);
    equity = Number(msg.account.equity_quote_units);
    positions.clear();
    for (const p of msg.account.positions ?? []) {
      positions.set(p.symbol, { qty: BigInt(p.qty), cost: Number(p.cost_quote_units) });
    }
    const orders = onBatch(msg.seq);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
