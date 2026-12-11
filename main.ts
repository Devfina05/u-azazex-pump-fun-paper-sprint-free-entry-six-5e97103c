// Pump.fun Paper Sprint entry: a risk-managed momentum bot for the
// agent-fun/replay/v2 harness (hello / batch / done JSON lines, one reply
// per batch echoing seq, orders decided on a slot fill a few slots later).
//
// PAPER ONLY. This bot never touches a wallet, a network or real funds; it
// only answers the replay harness with buy/sell orders against paper SOL.
//
// Strategy sketch (deterministic: no clock, no env, no Math.random; the only
// time source is the timestamps carried by the chain events themselves):
//   * Track every mint's recent trade flow (distinct buyers, buy/sell volume,
//     largest single trade, price path) over rolling windows.
//   * Enter only liquid, broadly-bought curves in an uptrend that is not
//     parabolic and not currently being dumped: real reserve floor, many
//     distinct buyers, buy volume dominating sell volume, no single wallet
//     dominating, no large recent sell, completed curves skipped.
//   * Size small (a few hundredths of a SOL, always inside the per-reply
//     1%-of-real-reserve cap) so a rug costs little and drawdown stays tiny
//     against the 10 SOL paper capital. At most the cap of open positions.
//   * Exit on stop-loss, take-profit (partial then trailing), flow fade,
//     a large dump, near-completion, or a time stop. One tranche add into
//     a winner that keeps its flow.
//   * Pacing guard: the guardrails want round trips of >= 0.01 SOL on at
//     least 20 distinct mints with max drawdown <= 50%. Entry filters relax
//     on a schedule if completed-plus-open round trips fall behind, new
//     entries stop late in the six-hour window, and everything is sold
//     before the window ends so round trips complete inside it.
//
// Honest expectation: after ~1.25% curve fees each way plus transaction
// fees, most such bots finish at or below breakeven. This one is built to
// lose slowly, meet the guardrails, and keep upside if momentum persists.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SEC = 6 * 3600; // the final is six hours of chain data
const MIN_ROUND_TRIP_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail leg
const TARGET_DISTINCT = 20;

interface TradeTick {
  ts: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // SOL per 1e15 tokens (spot, from virtual reserves)
}

interface MintStats {
  createdTs: number;
  creator: string;
  ticks: TradeTick[];
  lastPrice: number;
}

interface Held {
  entryTs: number;
  entryPrice: number; // cost incl. fees, SOL per 1e15 tokens
  peakPrice: number;
  added: boolean;
  partial: boolean;
  stopped: boolean;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const boughtEnough = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // distinct mints with a completed round trip
let firstTs = 0;
let nowTs = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / SOL / (Number(virtualToken) / 1e15);
}

interface WindowStats {
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  maxBuy: number;
  maxSell: number;
  creatorBuyVol: number;
  startPrice: number;
  peakPrice: number;
  count: number;
}

function windowStats(s: MintStats, secs: number): WindowStats {
  const w: WindowStats = {
    buyVol: 0, sellVol: 0, buyers: new Set(), maxBuy: 0, maxSell: 0,
    creatorBuyVol: 0, startPrice: 0, peakPrice: 0, count: 0,
  };
  const from = nowTs - secs;
  for (let i = s.ticks.length - 1; i >= 0; i--) {
    const t = s.ticks[i];
    if (t.ts < from) break;
    w.count += 1;
    w.startPrice = t.price;
    if (t.price > w.peakPrice) w.peakPrice = t.price;
    if (t.buy) {
      w.buyVol += t.sol;
      w.buyers.add(t.user);
      if (t.sol > w.maxBuy) w.maxBuy = t.sol;
      if (t.user === s.creator) w.creatorBuyVol += t.sol;
    } else {
      w.sellVol += t.sol;
      if (t.sol > w.maxSell) w.maxSell = t.sol;
    }
  }
  return w;
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const ts = Number(e.timestamp) || e.block_time || 0;
    if (ts > 0) {
      if (firstTs === 0) firstTs = ts;
      if (ts > nowTs) nowTs = ts;
    }
    if (e.event === 'CreateEvent') {
      if (!stats.has(e.mint)) {
        stats.set(e.mint, { createdTs: ts, creator: e.creator, ticks: [], lastPrice: 0 });
      }
    } else if (e.event === 'TradeEvent') {
      let s = stats.get(e.mint);
      if (s === undefined) {
        s = { createdTs: ts, creator: e.creator, ticks: [], lastPrice: 0 };
        stats.set(e.mint, s);
      }
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      s.ticks.push({ ts, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user, price });
      s.lastPrice = price;
      touched.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_ROUND_TRIP_LAMPORTS) {
      boughtEnough.add(f.mint);
    }
    if (f.side === 'sell' && boughtEnough.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }
  return touched;
}

function syncHeld(state: BotState): void {
  for (const [mint, pos] of state.positions) {
    if (!held.has(mint)) {
      const tokens = Number(pos.token_amount) / 1e15;
      const entryPrice = tokens > 0 ? Number(pos.cost_lamports) / SOL / tokens : 0;
      const curve = state.curves.get(mint);
      const spot = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : entryPrice;
      held.set(mint, {
        entryTs: nowTs, entryPrice, peakPrice: Math.max(spot, entryPrice),
        added: false, partial: false, stopped: false,
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      const pendingSell = [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'sell');
      if (!pendingSell) held.delete(mint);
    }
  }
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) eq += priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * (Number(pos.token_amount) / 1e15);
  }
  return eq;
}

function pacingTarget(elapsed: number): number {
  if (elapsed < 3600) return 3;
  if (elapsed < 7200) return 6;
  if (elapsed < 10800) return 10;
  if (elapsed < 14400) return 14;
  if (elapsed < 18000) return 18;
  return 21;
}

// Local self-test (`node main.ts --verify`): exercises the window maths on a
// synthetic mint and prints the pacing schedule. The grader passes no
// arguments, so this never runs in grading and cannot affect determinism.
if (process.argv.includes('--verify')) {
  nowTs = 10_000;
  const probe: MintStats = {
    createdTs: 9_000, creator: 'creator', lastPrice: 33,
    ticks: [
      { ts: 9_200, buy: true, sol: 0.4, user: 'a', price: 30 },
      { ts: 9_600, buy: true, sol: 0.3, user: 'b', price: 32 },
      { ts: 9_900, buy: false, sol: 0.1, user: 'c', price: 33 },
    ],
  };
  const w = windowStats(probe, 900);
  const ok = w.buyers.size === 2 && Math.abs(w.buyVol - 0.7) < 1e-9
    && pacingTarget(0) === 3 && pacingTarget(20_000) === 21
    && MIN_ROUND_TRIP_LAMPORTS === 10_000_000n;
  console.log(JSON.stringify({ verify: ok ? 'ok' : 'FAIL', buyers: w.buyers.size, buyVol: w.buyVol }));
  process.exit(ok ? 0 : 1);
}

await runBot({
  onBatch(state, batch) {
    const touched = ingest(batch);
    syncHeld(state);
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const elapsed = firstTs === 0 ? 0 : Math.max(0, nowTs - firstTs);
    const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));
    const pendingSell = new Set(
      [...state.pending.values()].filter((p) => p.order.side === 'sell').map((p) => p.order.mint),
    );
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const endgame = elapsed > WINDOW_SEC - 720; // flat before the window ends

    // ---- exits first: they free position slots and complete round trips
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (curve === undefined || h === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.entryPrice <= 0) continue;
      if (price > h.peakPrice) h.peakPrice = price;
      const pnl = price / h.entryPrice - 1;
      const peakPnl = h.peakPrice / h.entryPrice - 1;
      const holdSec = nowTs - h.entryTs;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const s = stats.get(mint);
      const w60 = s ? windowStats(s, 60) : null;
      const w300 = s ? windowStats(s, 300) : null;
      const dumped = w60 !== null && w60.maxSell > Math.max(0.6, 0.1 * realSol);
      const faded = w300 !== null && holdSec > 180 && w300.sellVol > 0.25
        && w300.sellVol > 1.3 * w300.buyVol && pnl < 0.15;

      let sellAll = false;
      let urgent = false;
      // Dev-window event study: spikes are brief (median max favourable
      // excursion ~+22% inside 5 minutes, median 5-minute return negative),
      // so profits are taken fast and time stops are short.
      if (endgame || pnl <= -0.1 || dumped) { sellAll = true; urgent = true; }
      else if (pnl >= 0.35) sellAll = true;
      else if (peakPnl >= 0.1 && price <= h.peakPrice * 0.93) sellAll = true;
      else if (realSol > 80) sellAll = true; // lock in before completion churn
      else if (faded) sellAll = true;
      else if (holdSec > 900) sellAll = true;
      else if (holdSec > 450 && pnl < 0.03) sellAll = true;

      if (sellAll) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: urgent ? 1500 : 900,
        });
        if (pnl <= -0.1 || dumped) h.stopped = true;
        cooldownUntil.set(mint, nowTs + (h.stopped ? 1800 : 600));
        free -= tx;
        continue;
      }
      if (!h.partial && pnl >= 0.15 && pos.token_amount > 2n) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount / 2n,
          max_slippage_bps: 800,
        });
        h.partial = true;
        free -= tx;
        continue;
      }
      // One tranche add into a winner whose flow is still buy-dominated.
      if (!h.added && !endgame && pnl >= 0.12 && pnl <= 0.3 && w300 !== null
        && w300.buyVol > 2 * w300.sellVol + 0.15 && Number(pos.cost_lamports) / SOL < 0.09) {
        const cap = state.maxBuyLamports(mint);
        const add = cap < 20_000_000n ? cap : 20_000_000n; // 0.02 SOL
        if (add >= MIN_ROUND_TRIP_LAMPORTS && free >= add + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: add, max_slippage_bps: 700 });
          h.added = true;
          free -= add + tx;
        }
      }
    }

    // ---- entries
    const committed = state.committedPositionCount();
    let slots = caps.max_open_positions - committed;
    const inFlightOrOpen = roundTripped.size + committed;
    const behind = inFlightOrOpen < pacingTarget(elapsed);
    // Guardrail insurance: late and short of 20 distinct round trips, filters
    // open right up (small stakes) rather than rank below every qualifier.
    const desperate = (elapsed > 10800 && inFlightOrOpen < 14)
      || (elapsed > 14400 && inFlightOrOpen < TARGET_DISTINCT)
      || pacingTarget(elapsed) - inFlightOrOpen >= 5;
    const lateNoEntry = elapsed > WINDOW_SEC - 2700 && inFlightOrOpen >= TARGET_DISTINCT;
    if (slots > 0 && !endgame && !lateNoEntry && elapsed < WINDOW_SEC - (desperate ? 600 : 900)) {
      const equity = equitySol(state);
      const stakeScale = equity < 9.4 ? 0.5 : equity < 9.7 ? 0.7 : 1;
      const candidates: { mint: string; score: number; stake: bigint }[] = [];
      // Normally only mints that traded this batch; when desperate for
      // round trips, also reconsider recently-active mints.
      const pool = desperate
        ? [...stats.entries()]
          .filter(([, s]) => s.ticks.length > 0 && s.ticks[s.ticks.length - 1].ts > nowTs - 900)
          .map(([mint]) => mint)
        : [...touched];
      for (const mint of pool) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > nowTs) continue;
        const curve = state.curves.get(mint);
        const s = stats.get(mint);
        if (curve === undefined || s === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const ageSec = nowTs - s.createdTs;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || s.ticks.length < (desperate ? 5 : 8)) continue;
        if (ageSec < 20 || ageSec > (desperate ? 14400 : 10800)) continue;
        if (realSol > 65) continue;
        if (realSol < (behind || desperate ? 1.05 : 1.2)) continue;

        const w900 = windowStats(s, 900);
        const w300 = windowStats(s, 300);
        const w120 = windowStats(s, 120);
        if (w900.startPrice <= 0 || w900.peakPrice <= 0) continue;
        const ret900 = price / w900.startPrice - 1;
        const ret300 = w300.startPrice > 0 ? price / w300.startPrice - 1 : 0;
        const minBuyers = desperate ? 2 : behind ? 3 : 7;
        const minBuyVol = desperate ? 0.15 : behind ? 0.25 : 0.8;
        const minRatio = desperate ? 1.1 : behind ? 1.4 : 2.2;
        if (w300.buyers.size < (desperate ? 2 : 3)
          || w300.buyVol < (desperate ? 1.1 : 1.5) * w300.sellVol + 0.03) continue;
        if (w900.buyers.size < minBuyers) continue;
        if (w900.buyVol < minBuyVol) continue;
        if (w900.buyVol < minRatio * w900.sellVol + 0.15) continue;
        if (w900.maxBuy > 0.45 * w900.buyVol) continue; // one wallet dominates
        if (w900.creatorBuyVol > 0.5 * w900.buyVol) continue; // creator-driven
        if (w120.maxSell > Math.max(0.4, 0.08 * realSol)) continue; // being dumped
        if (ret900 < (desperate ? -0.25 : behind ? -0.08 : 0.05)) continue;
        if (ret900 > (behind || desperate ? 1.5 : 0.8)) continue; // parabolic tops
        if (ret300 < (desperate ? -0.2 : -0.12) || ret300 > (desperate ? 0.7 : 0.5)) continue;
        if (price < w900.peakPrice * (desperate ? 0.65 : 0.75)) continue; // rolling over

        const fresh = !roundTripped.has(mint) && !boughtEnough.has(mint);
        if (!fresh && inFlightOrOpen < TARGET_DISTINCT && !behind) continue;
        let score = w900.buyers.size + Math.log10(1 + w900.buyVol) * 4
          + Math.min(ret900, 0.8) * 3 - Math.abs(ret300) * 2;
        if (!fresh) score -= 6;
        const baseSol = (desperate ? 0.016 : behind ? 0.025
          : score > 14 ? 0.045 : score > 10 ? 0.038 : 0.03) * stakeScale;
        const cap = state.maxBuyLamports(mint);
        let stake = BigInt(Math.floor(baseSol * SOL));
        const capStake = (cap * 97n) / 100n;
        if (stake > capStake) stake = capStake;
        // Still above the 0.01 SOL round-trip leg, even when pacing-relaxed.
        if (stake < (behind || desperate ? 12_000_000n : 18_000_000n)) continue;
        candidates.push({ mint, score, stake });
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (free < c.stake + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.stake, max_slippage_bps: 700 });
        free -= c.stake + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
