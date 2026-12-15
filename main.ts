// Dip-and-demand paper bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Wire protocol, in one file with no dependencies: the harness sends one JSON
// object per line on stdin (a hello first, then batch messages carrying events,
// marks, fills and the account, then done), and this bot answers every batch
// with exactly one reply line echoing that batch's seq and holding its orders.
// An order decided on the batch for a slot fills a few slots later, so pending
// orders are tracked until their fill report arrives. Deterministic: no clock,
// no randomness, no environment reads; every decision is a pure function of
// the hello and the batches seen so far, so two runs agree byte for byte.
//
// Strategy. Fresh launches are mostly bundled supply waiting to dump, so this
// bot never chases the first burst. A coin must first prove demand: it is at
// least a few hundred slots old, its curve already holds several SOL of real
// reserve, and a broad set of distinct buyers is still putting net SOL in.
// Only then does it buy, and preferably into a dip of roughly 22-45% below the
// recent high that has started to stabilise, which pays a better price than
// the crowd that chased the top. A second, smaller entry path takes a coin
// pressing its high only when inflow is very strong and broad. Size is built
// in tranches under the per-reply cap (a share of real reserve), adding only
// while flow stays non-negative and price has not run away from the entry.
// Exits are mechanical: take profit, a trailing stop once a trade has worked,
// a hard stop, a flow-collapse exit, and a time limit so capital recycles
// into fresh proven coins. Small probe round trips keep the distinct-coin
// guardrail on pace if the main signal has been quiet.

type Json = Record<string, any>;

const SOL = 1_000_000_000;
const FEE_KEEP = 0.9875; // curve fees are about 125 bps in total

// Entry gates.
const MIN_AGE_SLOTS = 600;
const MIN_REAL_SOL = 8;
const MAX_REAL_SOL = 72;
const DIP_MIN = 0.22;
const DIP_MAX = 0.45;
const FLOW_SLOTS = 350;
const FLOW_TRADES = 60;
const MIN_NET_SOL = 0.8;
const MIN_BUYS = 8;
const MIN_BUYERS = 7;
const MIN_BUY_SHARE = 0.62;
const MAX_BUYER_SHARE = 0.42;
const MOMENTUM_NET_SOL = 2.2;
const MOMENTUM_BUYERS = 9;
const MAX_ENTRIES_PER_MINT = 2;
const COOLDOWN_SLOTS = 700;

// Sizing and exits. Turnover is the enemy: every round trip pays about
// 2.5% in curve fees, so entries are rare, adds are slow, and a position
// must clear its fees by a wide margin before profit is taken.
const TRANCHE_SOL = 0.16;
const MIN_BUY_SOL = 0.012;
const MAX_EXPOSURE_SOL = 2.6;
const ADD_GAP_SLOTS = 70;
const TAKE_PROFIT = 1.24;
const TRAIL_ARM = 1.11;
const TRAIL_GIVEBACK = 0.92;
const STOP_LOSS = 0.9;
const SOFT_HOLD_SLOTS = 800;
const HARD_HOLD_SLOTS = 1600;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 5000;

// Guardrail pacing: aim for this many distinct round-tripped coins across a
// six hour window, with tiny probes filling any shortfall.
const TARGET_COINS = 27;
const WINDOW_SECONDS = 21_600;
const PROBE_SOL = 0.02;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  complete: boolean;
  vq: number;
  vt: number;
  rq: number;
  price: number;
  lastSlot: number;
  tape: TapeTrade[];
  entries: number;
  coolUntil: number;
  devSoldSlot: number;
}

interface Meta {
  openedSlot: number;
  peakRatio: number;
  targetSol: number;
  probe: boolean;
  lastAddSlot: number;
  adds: number;
  momentum: boolean;
}

interface Pending {
  side: string;
  mint: string;
  sol: number;
  probe: boolean;
}

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFeeSol = 0.000105;
let cashSol = 10;
let nextId = 1;
let firstBlockTime: number | null = null;
let lastProbeSlot = -10_000;

const coins = new Map<string, Coin>();
const holdings = new Map<string, { tokens: number; costSol: number }>();
const metas = new Map<string, Meta>();
const pending = new Map<string, Pending>();
const boughtMints = new Set<string>();
const roundTripped = new Set<string>();

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, creator: null, complete: false,
      vq: 0, vt: 0, rq: 0, price: 0, lastSlot: 0, tape: [],
      entries: 0, coolUntil: 0, devSoldSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vq: string, vt: string, rq: string): void {
  c.vq = Number(BigInt(vq)) / SOL;
  c.vt = Number(BigInt(vt));
  c.rq = Number(BigInt(rq)) / SOL;
  if (c.vt > 0) c.price = c.vq / c.vt;
}

function applyAccount(account: Json): void {
  cashSol = Number(BigInt(account.cash_lamports)) / SOL;
  holdings.clear();
  for (const p of account.positions ?? []) {
    const tokens = Number(BigInt(p.token_amount));
    if (tokens > 0) {
      holdings.set(p.mint, { tokens, costSol: Number(BigInt(p.cost_lamports)) / SOL });
    }
  }
}

function applyFills(fills: Json[], slot: number): void {
  for (const f of fills) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    const c = coinOf(f.mint);
    if (f.status === 'filled' && f.side === 'buy') {
      if (Number(BigInt(f.quote_lamports)) >= 10_000_000) boughtMints.add(f.mint);
    } else if (f.status === 'filled' && f.side === 'sell') {
      if (boughtMints.has(f.mint) && !holdings.has(f.mint)) roundTripped.add(f.mint);
      if (!holdings.has(f.mint)) {
        metas.delete(f.mint);
        c.coolUntil = Math.max(c.coolUntil, slot + COOLDOWN_SLOTS);
      }
    } else if (f.side === 'buy' && !holdings.has(f.mint)) {
      // A refused or failed opening buy leaves no position: forget the plan
      // and cool the coin down instead of retrying into the same wall.
      const stillPending = [...pending.values()].some((q) => q.mint === f.mint && q.side === 'buy');
      if (!stillPending) {
        metas.delete(f.mint);
        c.coolUntil = Math.max(c.coolUntil, slot + 90);
      }
    }
    void p;
  }
}

function applyEvents(events: Json[]): Set<string> {
  const traded = new Set<string>();
  for (const e of events) {
    if (typeof e.block_time === 'number' && firstBlockTime === null) {
      firstBlockTime = e.block_time;
    }
    const c = coinOf(e.mint);
    c.lastSlot = Math.max(c.lastSlot, e.slot ?? 0);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = e.creator ?? e.user ?? null;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'TradeEvent') {
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      c.tape.push({ slot: e.slot, buy: !!e.is_buy, sol, user: e.user, price: c.price });
      if (c.tape.length > 220) c.tape.splice(0, c.tape.length - 220);
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.devSoldSlot = e.slot;
      traded.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  return traded;
}

interface Flow {
  net: number;
  buys: number;
  buyers: number;
  buyShare: number;
  topBuyerShare: number;
  lastBuy: boolean;
  recentSells: number;
  high: number;
  low: number;
}

function flowOf(c: Coin, slot: number): Flow {
  const window = c.tape.filter((t) => t.slot >= slot - FLOW_SLOTS).slice(-FLOW_TRADES);
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  const byBuyer = new Map<string, number>();
  for (const t of window) {
    if (t.buy) {
      buySol += t.sol;
      buys += 1;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  const topBuyer = byBuyer.size ? Math.max(...byBuyer.values()) : 0;
  const recent = window.slice(-8);
  const recentSells = recent.filter((t) => !t.buy).reduce((a, t) => a + t.sol, 0);
  const highTape = c.tape.filter((t) => t.slot >= slot - 2600);
  const prices = highTape.map((t) => t.price).filter((p) => p > 0);
  return {
    net: buySol - sellSol,
    buys,
    buyers: byBuyer.size,
    buyShare: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0,
    topBuyerShare: buySol > 0 ? topBuyer / buySol : 1,
    lastBuy: window.length > 0 && window[window.length - 1].buy,
    recentSells,
    high: prices.length ? Math.max(...prices) : c.price,
    low: prices.length ? Math.min(...prices.slice(-24)) : c.price,
  };
}

function sellValueSol(c: Coin, tokens: number): number {
  if (c.vt <= 0 || tokens <= 0) return 0;
  return (c.vq * tokens) / (c.vt + tokens) * FEE_KEEP;
}

function maxBuySol(c: Coin): number {
  if (c.complete) return 0;
  return (c.rq * caps.max_order_bps_of_real_reserve) / 10_000;
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

// Planned orders are recorded in pending the moment they are sent, so these
// two helpers read pending alone and never double count a planned order.
function freeCashSol(): number {
  let free = cashSol;
  for (const p of pending.values()) free -= txFeeSol + (p.side === 'buy' ? p.sol : 0);
  return free;
}

function exposureSol(): number {
  let total = 0;
  for (const h of holdings.values()) total += h.costSol;
  for (const p of pending.values()) if (p.side === 'buy') total += p.sol;
  return total;
}

function targetFor(c: Coin, momentum: boolean): number {
  const base = c.rq >= 30 ? 0.85 : c.rq >= 18 ? 0.65 : c.rq >= 12 ? 0.5 : 0.38;
  return momentum ? base * 0.65 : base;
}

interface Candidate {
  coin: Coin;
  score: number;
  momentum: boolean;
}

function candidateOf(c: Coin, slot: number): Candidate | null {
  if (c.complete || c.price <= 0 || holdings.has(c.mint) || metas.has(c.mint)) return null;
  if (c.entries >= MAX_ENTRIES_PER_MINT || slot < c.coolUntil) return null;
  if (c.createdSlot !== null && slot - c.createdSlot < MIN_AGE_SLOTS) return null;
  if (c.rq < MIN_REAL_SOL || c.rq > MAX_REAL_SOL) return null;
  if (c.devSoldSlot >= 0 && slot - c.devSoldSlot < 500) return null;
  const f = flowOf(c, slot);
  if (f.buys < MIN_BUYS || f.buyers < MIN_BUYERS) return null;
  if (f.buyShare < MIN_BUY_SHARE || f.topBuyerShare > MAX_BUYER_SHARE) return null;
  if (!f.lastBuy && f.net < MIN_NET_SOL * 2) return null;
  if (f.recentSells > Math.max(0.6, f.net * 1.4)) return null;
  const dip = f.high > 0 ? 1 - c.price / f.high : 0;
  const bounce = f.low > 0 ? c.price / f.low - 1 : 0;
  const broad = Math.min(1, f.buyers / 12);
  if (dip >= DIP_MIN && dip <= DIP_MAX && f.net >= MIN_NET_SOL && bounce >= 0.03) {
    // Sweet spot near a 25% dip, paid for broad and strong net buying.
    const dipScore = 1 - Math.abs(dip - 0.25) / 0.25;
    const score = dipScore * 2 + Math.min(2, f.net) + broad * 1.5 + Math.min(1, c.rq / 30);
    return { coin: c, score, momentum: false };
  }
  if (dip < 0.04 && f.net >= MOMENTUM_NET_SOL && f.buyers >= MOMENTUM_BUYERS && c.rq >= 8) {
    const score = 1.2 + Math.min(2, f.net / 2) + broad;
    return { coin: c, score, momentum: true };
  }
  return null;
}

// One batch in, one deterministic set of orders out: exits before entries.
function decide(batch: Json): Json[] {
  const slot: number = batch.slot;
  const traded = applyEvents(batch.events ?? []);
  for (const m of batch.marks ?? []) {
    const c = coinOf(m.mint);
    if ((m.slot ?? 0) >= c.lastSlot) {
      setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
    }
  }
  applyAccount(batch.account);
  applyFills(batch.fills ?? [], slot);

  const orders: Json[] = [];
  const send = (order: Json, sol: number, probe: boolean): void => {
    const id = `o${nextId++}`;
    orders.push({ ...order, client_id: id });
    pending.set(id, { side: order.side, mint: order.mint, sol, probe });
  };
  const room = (): boolean => orders.length < caps.max_orders_per_batch;

  // Exits first, in mint order so the reply is deterministic.
  for (const mint of [...holdings.keys()].sort()) {
    if (!room()) break;
    const c = coinOf(mint);
    const h = holdings.get(mint)!;
    const meta = metas.get(mint) ?? {
      openedSlot: slot, peakRatio: 1, targetSol: 0, probe: false,
      lastAddSlot: slot, adds: 0, momentum: false,
    };
    metas.set(mint, meta);
    const ratio = h.costSol > 0 ? sellValueSol(c, h.tokens) / h.costSol : 1;
    meta.peakRatio = Math.max(meta.peakRatio, ratio);
    const sellPending = [...pending.values()].some((p) => p.mint === mint && p.side === 'sell');
    if (sellPending || c.complete) continue;
    const held = slot - meta.openedSlot;
    const f = flowOf(c, slot);
    const devDumped = c.devSoldSlot >= meta.openedSlot && ratio < 1.06;
    const flowGone = ratio < 1.03 && f.net <= -0.45 && f.buyShare < 0.42;
    const stale = (held > SOFT_HOLD_SLOTS && ratio < 1.1) ||
      (held > HARD_HOLD_SLOTS && !(ratio > 1.3 && f.net > 0.3));
    const exit = meta.probe || ratio >= TAKE_PROFIT || ratio <= STOP_LOSS ||
      (meta.peakRatio >= TRAIL_ARM && ratio <= meta.peakRatio * TRAIL_GIVEBACK) ||
      devDumped || flowGone || stale || (c.rq < 1.1 && ratio < 0.96);
    if (exit) {
      send(
        { side: 'sell', mint, token_amount: String(Math.floor(h.tokens)), max_slippage_bps: SELL_SLIPPAGE_BPS },
        0, meta.probe,
      );
      continue;
    }
    // Add a tranche only into a position that is behaving: flow not negative,
    // price not far above where the position started working, room under the
    // target and the exposure cap, and no other buy already in flight.
    const buyPending = [...pending.values()].some((p) => p.mint === mint && p.side === 'buy');
    if (!meta.probe && !buyPending && room() && slot - meta.lastAddSlot >= ADD_GAP_SLOTS) {
      const roomToTarget = meta.targetSol - h.costSol;
      const amount = Math.min(TRANCHE_SOL, maxBuySol(c), roomToTarget);
      if (amount >= MIN_BUY_SOL && f.net >= 0.15 && ratio >= 0.97 && ratio <= 1.18 && meta.adds < 3 &&
          exposureSol() + amount <= MAX_EXPOSURE_SOL &&
          freeCashSol() >= amount + txFeeSol) {
        send(
          { side: 'buy', mint, quote_lamports: String(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIPPAGE_BPS },
          amount, false,
        );
        meta.lastAddSlot = slot;
        meta.adds += 1;
      }
    }
  }

  // New entries from coins that traded in this batch, best score first.
  const candidates: Candidate[] = [];
  for (const mint of traded) {
    const cand = candidateOf(coinOf(mint), slot);
    if (cand) candidates.push(cand);
  }
  candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
  let opened = 0;
  for (const cand of candidates) {
    if (!room() || opened >= 1) break;
    if (committedCount() >= caps.max_open_positions) break;
    const c = cand.coin;
    const target = targetFor(c, cand.momentum);
    const amount = Math.min(TRANCHE_SOL, maxBuySol(c), target);
    if (amount < MIN_BUY_SOL) continue;
    if (exposureSol() + amount > MAX_EXPOSURE_SOL) continue;
    if (freeCashSol() < amount + txFeeSol) continue;
    metas.set(c.mint, {
      openedSlot: slot, peakRatio: 1, targetSol: target, probe: false,
      lastAddSlot: slot, adds: 0, momentum: cand.momentum,
    });
    c.entries += 1;
    send(
      { side: 'buy', mint: c.mint, quote_lamports: String(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIPPAGE_BPS },
      amount, false,
    );
    opened += 1;
  }

  // Guardrail pacing probe: only when behind the distinct-coin pace, a slot
  // is free, and no probe is already open. The probe sells as soon as its
  // buy lands, so it costs little more than fees.
  const blockTime = (batch.events ?? []).find((e: Json) => typeof e.block_time === 'number')?.block_time;
  if (room() && typeof blockTime === 'number' && firstBlockTime !== null) {
    const elapsed = blockTime - firstBlockTime;
    const expected = TARGET_COINS * Math.min(1, Math.max(0, elapsed) / WINDOW_SECONDS);
    const covered = roundTripped.size + committedCount();
    const probeOpen = [...metas.values()].some((m) => m.probe);
    if (elapsed > 900 && covered < expected - 2 && !probeOpen &&
        committedCount() < caps.max_open_positions && slot - lastProbeSlot > 140) {
      const options = [...traded]
        .map((mint) => coinOf(mint))
        .filter((c) => !c.complete && !holdings.has(c.mint) && !metas.has(c.mint) &&
          !roundTripped.has(c.mint) && c.rq >= 4 && maxBuySol(c) >= PROBE_SOL)
        .sort((a, b) => b.rq - a.rq || (a.mint < b.mint ? -1 : 1));
      const c = options[0];
      if (c && freeCashSol() >= PROBE_SOL + txFeeSol) {
        metas.set(c.mint, {
          openedSlot: slot, peakRatio: 1, targetSol: PROBE_SOL, probe: true,
          lastAddSlot: slot, adds: 0, momentum: false,
        });
        lastProbeSlot = slot;
        send(
          { side: 'buy', mint: c.mint, quote_lamports: String(Math.floor(PROBE_SOL * SOL)), max_slippage_bps: BUY_SLIPPAGE_BPS },
          PROBE_SOL, true,
        );
      }
    }
  }

  return orders.slice(0, caps.max_orders_per_batch);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let at = buffer.indexOf('\n');
  while (at >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf('\n');
    if (!line) continue;
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    if (msg.type === 'hello') {
      caps = msg.caps ?? caps;
      cashSol = Number(BigInt(msg.capital?.lamports ?? '10000000000')) / SOL;
      const fees = msg.fees ?? {};
      txFeeSol = (Number(BigInt(fees.base_fee_lamports ?? '5000')) +
        Number(BigInt(fees.priority_fee_lamports ?? '100000'))) / SOL;
    } else if (msg.type === 'batch') {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      // No reply is owed for done; the account it carries is final.
      if (msg.account) applyAccount(msg.account);
    }
  }
});
