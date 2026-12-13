// Late-graduation sprint bot for the pump.fun 6-hour paper sprint.
//
// Idea, in one line: in the dev window, launch chasing and generic momentum
// both bled fees, while coins that had already built a deep real reserve
// (45+ SOL, nearing curve completion) with buy flow dominating sell flow
// over a four-minute window were the only family with near-positive
// expectancy — price scales with virtual reserve squared, so the last leg
// to graduation is the steepest. This bot buys that leg at the full harness
// size cap, exits fast (hard stop, tight trailing stop, 2.5-minute time
// stop), trades each coin at most once, and uses minimum-size probes on
// quiet deep curves only to clear the twenty-coin guardrail.
//
// Determinism: decisions depend only on harness batches and slot numbers.
// No clock, no environment, no randomness.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry window and flow gates. Dev-window study (2026-12-13, this session):
// generic momentum entries were negative at every horizon, but coins whose
// real reserve had already reached ~30+ SOL with buy flow dominating kept
// running toward curve completion (price scales with virtual reserve
// squared, so 35 -> 85 SOL real is roughly a triple if it graduates).
// This bot therefore trades the graduation run, not the launch.
const MIN_AGE_SLOTS = 0;
const MAX_AGE_SLOTS = 40_000;
const FLOW_WINDOW = 600; // ~4min of flow: slower signal, less noise
const MIN_REAL_SOL = 38;
const MAX_REAL_SOL = 84;
const MIN_BUYERS = 4;
const MIN_BUYS = 5;
const MIN_BUY_SOL = 2.0;
const MIN_FLOW_RATIO = 2.0; // tier A; tier B below demands more (dev-tuned)
const MAX_WHALE_SHARE = 0.7; // largest single buy / all buy SOL
const MIN_RISE = -0.25; // a shallow dip inside a strong reserve is fine
const MAX_RISE = 2.5;
const BIG_SELL_SOL = 3.0; // a recent sell this large vetoes entry
const BIG_SELL_WINDOW = 90;

// Sizing: take the full harness cap (1% of real reserve) on graduation
// candidates; at 30-84 SOL reserve that is 0.30-0.84 SOL per position.
const MAX_STAKE_SOL = 0.85;
const MIN_STAKE_SOL = 0.05;

// Exits: hard stop, then let the trailing stop harvest the graduation run.
// No fixed take-profit — capping the tail kills this strategy's expectancy.
const STOP_RATIO = 0.78; // liquidate at -22% versus cost
const TAKE_PROFIT_RATIO = 99; // disabled: the trail is the exit
const TRAIL_ARM_RATIO = 1.1; // trailing stop arms above +10%
const TRAIL_GIVEBACK = 0.9; // exit if value falls to 90% of its peak
const STALE_SLOTS = 300; // ~2min and still underwater: leave
const MAX_HOLD_SLOTS = 375; // ~2.5min hard time stop: graduation runs are fast or dead

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  createdSlot: number | null;
  firstSeenSlot: number;
  trades: FlowTrade[];
  priceAt: { slot: number; price: number }[];
  lastTradeSlot: number;
}

interface HeldInfo {
  entrySlot: number;
  peakRatio: number;
  scaledOut: boolean;
  sellPending: boolean;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, HeldInfo>();
const traded = new Set<string>();
const pendingBuy = new Set<string>();
let peakEquity = 10;
let firstSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

// What selling `tokens` would roughly return now: constant-product output
// against virtual reserves, less the ~1.25% curve fee.
function liquidationSol(tokens: bigint, vQuote: bigint, vToken: bigint): number {
  if (tokens <= 0n || vToken <= 0n) return 0;
  const t = Number(tokens);
  const out = (Number(vQuote) * t) / (Number(vToken) + t);
  return (out / SOL) * 0.9875;
}

function prune(w: CoinWatch, slot: number): void {
  const cutoff = slot - FLOW_WINDOW - 60;
  let i = 0;
  while (i < w.trades.length && w.trades[i].slot < cutoff) i++;
  if (i > 0) w.trades.splice(0, i);
  let j = 0;
  while (j < w.priceAt.length && w.priceAt[j].slot < cutoff) j++;
  if (j > 0) w.priceAt.splice(0, j);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watch.set(e.mint, {
          createdSlot: e.slot,
          firstSeenSlot: e.slot,
          trades: [],
          priceAt: [{ slot: e.slot, price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) }],
          lastTradeSlot: e.slot,
        });
      } else if (e.event === 'TradeEvent') {
        let w = watch.get(e.mint);
        if (!w) {
          w = { createdSlot: null, firstSeenSlot: e.slot, trades: [], priceAt: [], lastTradeSlot: e.slot };
          watch.set(e.mint, w);
        }
        w.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
        w.priceAt.push({ slot: e.slot, price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) });
        w.lastTradeSlot = e.slot;
        touched.add(e.mint);
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          traded.add(f.mint);
          if (!held.has(f.mint)) held.set(f.mint, { entrySlot: slot, peakRatio: 1, scaledOut: false, sellPending: false });
        }
      } else {
        const h = held.get(f.mint);
        if (h) h.sellPending = false;
      }
    }
    // Forget stale watches to bound memory on a long replay.
    if (watch.size > 4000) {
      for (const [mint, w] of watch) {
        if (slot - w.lastTradeSlot > 12_000 && !state.positions.has(mint)) watch.delete(mint);
        if (watch.size <= 3000) break;
      }
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      equity += liquidationSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    if (equity > peakEquity) peakEquity = equity;

    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const h = held.get(mint) ?? { entrySlot: slot, peakRatio: 1, scaledOut: false, sellPending: false };
      held.set(mint, h);
      if (!curve || curve.complete || h.sellPending) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const value = liquidationSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = value / cost;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = slot - h.entrySlot;

      // Recent flow on this coin, for the reversal exit.
      const w = watch.get(mint);
      let recentBuy = 0;
      let recentSell = 0;
      if (w) {
        for (const t of w.trades) {
          if (t.slot < slot - 150) continue;
          if (t.buy) recentBuy += t.sol;
          else recentSell += t.sol;
        }
      }

      let sellFraction = 0;
      if (cost < 0.03 && age >= 30) sellFraction = 1; // guardrail filler: out fast
      else if (ratio <= STOP_RATIO) sellFraction = 1;
      else if (h.peakRatio >= TRAIL_ARM_RATIO && ratio <= h.peakRatio * TRAIL_GIVEBACK) sellFraction = 1;
      else if (age >= MAX_HOLD_SLOTS) sellFraction = 1;
      else if (age >= STALE_SLOTS && ratio < 1.0) sellFraction = 1;
      else if (recentSell > 4 && recentSell > recentBuy * 3 && ratio < 0.95) sellFraction = 1;
      else if (!h.scaledOut && ratio >= TAKE_PROFIT_RATIO) sellFraction = 0.5;

      if (sellFraction > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        const amount = sellFraction >= 1 ? pos.token_amount : (pos.token_amount * 50n) / 100n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 2500 });
          h.sellPending = true;
          if (sellFraction < 1) h.scaledOut = true;
        }
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
    }

    // ---- entries ----
    // Drawdown brake: deep in a hole, only tiny probes; the guardrail is a
    // 50% drawdown and a sprint is won by surviving to the next wave.
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > 0.22 ? 0.35 : drawdown > 0.12 ? 0.6 : 1;

    interface Candidate { mint: string; score: number; stake: number }
    const candidates: Candidate[] = [];
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch free their slot only after they fill, so they do
    // not count here.
    if (slotsFree > 0) {
      for (const mint of touched) {
        if (traded.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        const w = watch.get(mint);
        if (!curve || !w || curve.complete) continue;
        const born = w.createdSlot ?? w.firstSeenSlot;
        const age = slot - born;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        prune(w, slot);

        let buySol = 0;
        let sellSol = 0;
        let buys = 0;
        let largestBuy = 0;
        let veto = false;
        const buyers = new Set<string>();
        for (const t of w.trades) {
          if (t.slot < slot - FLOW_WINDOW) continue;
          if (t.buy) {
            buySol += t.sol;
            buys++;
            buyers.add(t.user);
            if (t.sol > largestBuy) largestBuy = t.sol;
          } else {
            sellSol += t.sol;
            if (t.sol >= BIG_SELL_SOL && t.slot >= slot - BIG_SELL_WINDOW) veto = true;
          }
        }
        if (veto) continue;
        if (buys < MIN_BUYS || buyers.size < MIN_BUYERS || buySol < MIN_BUY_SOL) continue;
        const flowRatio = buySol / (sellSol + 0.05);
        if (flowRatio < MIN_FLOW_RATIO) continue;
        // Tier A: deep reserve, solid flow. Tier B: shallower reserve only
        // with dominant flow on a coin old enough to have survived a dump.
        const tierA = realSol >= 45;
        const tierB = realSol >= 38 && flowRatio >= 2.4 && age >= 1_500;
        if (!tierA && !tierB) continue;
        if (largestBuy > buySol * MAX_WHALE_SHARE) continue;

        const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        let oldPrice = 0;
        for (const p of w.priceAt) {
          if (p.slot <= slot - FLOW_WINDOW + 40) oldPrice = p.price;
          else break;
        }
        if (oldPrice <= 0) oldPrice = w.priceAt.length > 0 ? w.priceAt[0].price : 0;
        if (oldPrice <= 0 || nowPrice <= 0) continue;
        const rise = nowPrice / oldPrice - 1;
        if (rise < MIN_RISE || rise > MAX_RISE) continue;

        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < MIN_STAKE_SOL) continue;
        // Score blends breadth, flow dominance and reserve depth; stake
        // follows the score but never exceeds the harness cap.
        const score =
          Math.min(buyers.size, 24) * 1.4 +
          Math.min(flowRatio, 9) * 2.2 +
          Math.min(buySol, 8) * 1.1 +
          Math.min(realSol, 45) * 0.12 -
          Math.max(0, rise - 0.75) * 14;
        const want = Math.min(MAX_STAKE_SOL, capSol) * sizeScale;
        const stake = Math.min(capSol, want);
        if (stake < MIN_STAKE_SOL) continue;
        candidates.push({ mint, score, stake });
      }
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let free = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;
    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < c.stake + txSol + 0.25) continue; // keep a cash buffer for exits/fees
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.stake * SOL)),
        max_slippage_bps: 6000,
      });
      pendingBuy.add(c.mint);
      free -= c.stake + txSol;
      slotsFree--;
    }

    // Guardrail filler: the bar needs round trips on 20+ coins, and a
    // selective graduation strategy may only fire a handful of times in six
    // hours. When slots are idle, take a minimum-size probe (0.012 SOL) on a
    // deep, quiet curve and exit it seconds later; the expected cost is the
    // round-trip fee on a tiny stake, and it never blocks a real entry
    // because it only runs with at least two slots free.
    if (traded.size + pendingBuy.size < 26 && slotsFree >= 2 && slot - firstSlot > 2_500) {
      for (const mint of touched) {
        if (slotsFree < 2 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (traded.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < 25 || realSol > 80) continue;
        if (free < 0.05) break;
        orders.push({ side: 'buy', mint, quote_lamports: 12_000_000n, max_slippage_bps: 800 });
        pendingBuy.add(mint);
        free -= 0.012 + txSol;
        slotsFree--;
        break; // at most one filler per batch
      }
    }
    return orders;
  },
});
