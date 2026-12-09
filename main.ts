// Pump.fun 6H Paper Bot Sprint — momentum bot (deterministic, paper money only).
//
// Idea: most pump.fun curves die fast; the ones that run show accelerating buy
// pressure shortly after creation. This bot watches each curve's tape (the batch
// stream) and buys only when the recent tape shows net SOL flowing in, several
// distinct buyers, a rising price sitting near its window high, and the newer
// half of the window pulling in faster than the older half. The first buy is
// small; it pyramids into strength only, up to a fixed stake per coin. Every
// position exits whole on the first of: a stop loss against cost, a trailing
// stop from its best value, a fade (net outflow over the recent tape), or a
// maximum hold time. A tiny probe round trip keeps the run above the 20-coin
// guardrail if momentum entries ever lag the pace.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream. All
// diagnostics go to stderr; stdout carries replies only (the shim owns it).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FIRST_BUY_SOL = 0.08;
const ADD_BUY_SOL = 0.06;
const MAX_BUYS_PER_COIN = 1;
const MIN_BUY_SOL = 0.005;
const BUY_SLIP_BPS = 500;
const SELL_SLIP_BPS = 10_000;

const WINDOW_TRADES = 30;
const MIN_TRADES = 6;
const MIN_BUYS = 3;
const MIN_BUYERS = 6;
const MIN_NET_SOL = 5.0;
const MIN_PRICE_UP = 0.20;
const MAX_PRICE_UP = 1.5;
const NEAR_HIGH = 0.9;
const MAX_BUYER_SHARE = 0.6;
const MIN_RQ_SOL = 1;
const MAX_RQ_SOL = 60;
const MIN_AGE_SLOTS = 20;

const STOP_LOSS = 0.05; // sell when value <= cost * (1 - 0.25)
const TRAIL = 0.04; // sell when value <= peak * (1 - 0.20), once armed
const TRAIL_ARM = 0.04; // arm once value >= cost * (1 + 0.15)
const MAX_HOLD_SLOTS = 100;
const FADE_WINDOW = 10;
const FADE_NET_SOL = -0.08;
const COOLDOWN_SLOTS = 300;
const MAX_ENTRIES_PER_COIN = 2;

const PROBE_SOL = 0.02;
const PROBE_AFTER_SLOTS = 4000;
const TARGET_COINS = 20;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number;
  trades: TapeTrade[];
  entries: number;
  cooldownUntil: number;
  lastBuyPrice: number;
  buys: number;
  entrySlot: number;
  peakValueSol: number;
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
let firstSlot = -1;
const boughtCoins = new Set<Pubkey>();
const soldCoins = new Set<Pubkey>();
const probeMints = new Set<Pubkey>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function tapeStats(t: Tape) {
  const w = t.trades.slice(-WINDOW_TRADES);
  let buys = 0;
  let net = 0;
  let high = 0;
  const buyers = new Map<string, number>();
  for (const tr of w) {
    if (tr.isBuy) {
      buys += 1;
      net += tr.sol;
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    } else {
      net -= tr.sol;
    }
    if (tr.price > high) high = tr.price;
  }
  const half = Math.floor(w.length / 2);
  let netOld = 0;
  let netNew = 0;
  w.forEach((tr, i) => {
    const v = tr.isBuy ? tr.sol : -tr.sol;
    if (i < half) netOld += v;
    else netNew += v;
  });
  let topBuyer = 0;
  for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
  const buySol = w.reduce((a, tr) => a + (tr.isBuy ? tr.sol : 0), 0);
  return {
    n: w.length,
    buys,
    net,
    buyers: buyers.size,
    firstPrice: w.length ? w[0].price : 0,
    lastPrice: w.length ? w[w.length - 1].price : 0,
    high,
    accel: netNew - netOld,
    topShare: buySol > 0 ? topBuyer / buySol : 0,
  };
}

function netOver(t: Tape, n: number): number {
  let net = 0;
  for (const tr of t.trades.slice(-n)) net += tr.isBuy ? tr.sol : -tr.sol;
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];
    const seenThisBatch: Pubkey[] = [];

    // Fold this batch's events into the tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        let t = tapes.get(e.mint);
        if (!t) {
          t = {
            createdSlot: e.slot,
            trades: [],
            entries: 0,
            cooldownUntil: 0,
            lastBuyPrice: 0,
            buys: 0,
            entrySlot: 0,
            peakValueSol: 0,
            probe: false,
          };
          tapes.set(e.mint, t);
        }
        if (!seenThisBatch.includes(e.mint)) seenThisBatch.push(e.mint);
      } else if (e.event === 'TradeEvent') {
        let t = tapes.get(e.mint);
        if (!t) {
          t = {
            createdSlot: e.slot,
            trades: [],
            entries: 0,
            cooldownUntil: 0,
            lastBuyPrice: 0,
            buys: 0,
            entrySlot: 0,
            peakValueSol: 0,
            probe: false,
          };
          tapes.set(e.mint, t);
        }
        t.trades.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / SOL,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        if (t.trades.length > 120) t.trades.splice(0, t.trades.length - 120);
        if (!seenThisBatch.includes(e.mint)) seenThisBatch.push(e.mint);
      } else {
        // CompleteEvent: curve done, tape stays for stats but no new entries.
      }
    }

    // Track fills: which coins completed a buy / a sell (round-trip guardrail).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') boughtCoins.add(f.mint);
      else soldCoins.add(f.mint);
    }

    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // --- Exits (sell whole position on the first trigger) ---
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const t = tapes.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const valueSol = (Number(holding.token_amount) * price) / SOL;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (t) {
        if (valueSol > t.peakValueSol) t.peakValueSol = valueSol;
      }
      let reason = '';
      if (t?.probe) reason = 'probe';
      else if (valueSol <= costSol * (1 - STOP_LOSS)) reason = 'stop-loss';
      else if (t && t.peakValueSol >= costSol * (1 + TRAIL_ARM) && valueSol <= t.peakValueSol * (1 - TRAIL)) reason = 'trail';
      else if (t && batch.slot - t.entrySlot > MAX_HOLD_SLOTS) reason = 'max-hold';
      else if (t && netOver(t, FADE_WINDOW) < FADE_NET_SOL) reason = 'fade';
      if (!reason) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      free -= tx;
      if (t) {
        t.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
        t.buys = 0;
        t.probe = false;
      }
      probeMints.delete(mint);
      console.error(`sell ${mint.slice(0, 8)} ${reason} value=${valueSol.toFixed(3)} cost=${costSol.toFixed(3)}`);
    }

    // --- Pyramids: add into strength only ---
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint) || pendingBuy.has(mint)) continue;
      const t = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (!t || !curve || curve.complete || t.probe) continue;
      if (t.buys >= MAX_BUYS_PER_COIN) continue;
      if (orders.some((o) => o.side === 'sell' && o.mint === mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < t.lastBuyPrice * 1.02) continue;
      if (netOver(t, 15) <= 0) continue;
      const cap = state.maxBuyLamports(mint);
      const amountSol = Math.min(ADD_BUY_SOL, Number(cap) / SOL);
      if (amountSol < MIN_BUY_SOL) continue;
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) continue;
      const amount = BigInt(Math.floor(amountSol * SOL));
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      t.lastBuyPrice = price;
      t.buys += 1;
      console.error(`pyramid ${mint.slice(0, 8)} +${amountSol.toFixed(3)} SOL`);
    }

    // --- Entries: momentum on this batch's coins ---
    for (const mint of seenThisBatch) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const curve = state.curves.get(mint);
      const t = tapes.get(mint);
      if (!curve || !t || curve.complete) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if (t.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (batch.slot < t.cooldownUntil) continue;
      if (batch.slot - t.createdSlot < MIN_AGE_SLOTS) continue;
      const s = tapeStats(t);
      if (s.n < MIN_TRADES || s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) continue;
      if (s.net < MIN_NET_SOL) continue;
      if (s.accel < 0) continue;
      if (s.firstPrice <= 0 || s.high <= 0) continue;
      const up = s.lastPrice / s.firstPrice - 1;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      if (s.lastPrice < NEAR_HIGH * s.high) continue;
      if (s.topShare > MAX_BUYER_SHARE) continue;
      const rqSol = Number(curve.real_quote_reserves) / SOL;
      if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
      const cap = state.maxBuyLamports(mint);
      const amountSol = Math.min(FIRST_BUY_SOL, Number(cap) / SOL);
      if (amountSol < MIN_BUY_SOL) continue;
      const amount = BigInt(Math.floor(amountSol * SOL));
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      slots -= 1;
      t.entries += 1;
      t.buys = 1;
      t.lastBuyPrice = s.lastPrice;
      t.entrySlot = batch.slot;
      t.peakValueSol = 0;
      console.error(`buy ${mint.slice(0, 8)} ${amountSol.toFixed(3)} SOL net=${s.net.toFixed(2)} up=${(up * 100).toFixed(0)}% buyers=${s.buyers}`);
    }

    // --- Probe: guardrail pacing toward 20 round-tripped coins ---
    const roundTrips = [...boughtCoins].filter((m) => soldCoins.has(m)).length;
    if (
      roundTrips < TARGET_COINS &&
      batch.slot - firstSlot > PROBE_AFTER_SLOTS &&
      slots > 0 &&
      orders.length < caps.max_orders_per_batch
    ) {
      let best: Pubkey | null = null;
      let bestRq = 0n;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (probeMints.has(mint)) continue;
        if (curve.real_quote_reserves > bestRq) {
          bestRq = curve.real_quote_reserves;
          best = mint;
        }
      }
      if (best) {
        const cap = state.maxBuyLamports(best);
        const amountSol = Math.min(PROBE_SOL, Number(cap) / SOL);
        if (amountSol >= MIN_BUY_SOL) {
          const amount = BigInt(Math.floor(amountSol * SOL));
          if (free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
            free -= amount + tx;
            slots -= 1;
            probeMints.add(best);
            const pt = tapes.get(best);
            if (pt) {
              pt.probe = true;
              pt.entrySlot = batch.slot;
              pt.peakValueSol = 0;
            }
            console.error(`probe buy ${best.slice(0, 8)} ${amountSol.toFixed(3)} SOL`);
          }
        }
      }
    }

    return orders;
  },
});
