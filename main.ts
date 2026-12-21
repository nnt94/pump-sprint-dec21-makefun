// Second-Wave Lantern — deterministic paper-trading bot, pumpfun-replay/v2.
//
// Most Pump.fun curves die within minutes, so this bot never buys the first
// spike. It waits for a second wave: broad buying that is net-positive in
// BOTH halves of a 90-slot window (a single burst that already faded fails
// the second half), price up over the window but pulled back a few percent
// from the window high, no single wallet dominating, the creator not
// selling, and real reserves inside a liquid-but-not-late band. Size is
// capped by the harness order cap (1% of real reserves), adds only follow
// confirmed strength with fresh flow, and every exit is mechanical: hard
// stop, trailing stop, staged take-profit, flow-fade and big-sell exits,
// and a time stop. Tiny pacing probes keep the 20-coin round-trip
// guardrail satisfied when real entries are scarce, and an equity brake
// halves size after a drawdown and stops entries after a deep one.
// No randomness, no clock, no network: same batches in, same orders out.

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator share, used to value exits

const P = {
  window: 90, // entry lookback in slots (~36 s)
  minNetSol: 4.0, // net buy SOL inside the window
  minGrossBuySol: 6.0,
  minHalfNetSol: 1.0, // each half of the window must stay net-positive
  minBuys: 12,
  minBuyers: 12,
  maxSellShare: 0.18, // sell SOL / buy SOL inside the window
  minPriceUp: 0.1,
  maxPriceUp: 0.5, // anti-chase cap
  pullbackLow: 0.9, // price vs window high: buy the dip, not the top
  pullbackHigh: 0.96,
  maxBuyerShare: 0.28,
  creatorSellSol: 0.2, // any creator sell this large vetoes entry
  minRealSol: 15,
  maxRealSol: 50,
  minAgeSlots: 1200,
  initialSol: 0.45, // further capped by the 1%-of-reserve order cap
  addSol: 0.2,
  targetSol: 1.0, // most SOL into one position, adds included
  minOrderSol: 0.04,
  buySlipBps: 700,
  stopRatio: 0.95, // exit when close value / cost falls to this
  trailArm: 1.08,
  trailKeep: 0.92,
  tp1Ratio: 1.25, // sell half
  tp2Ratio: 2.0, // sell half of the rest
  fadeWindow: 25,
  fadeNetSol: 0.5,
  bigSellSol: 1.2,
  maxHoldSlots: 1200,
  hardHoldSlots: 2700,
  cooldownSlots: 2000,
  maxExposureSol: 3.5,
  probeSol: 0.011, // just above the 0.01 SOL round-trip guardrail minimum
  probeEverySlots: 5000, // pace 4 guardrail coins per interval
  guardrailCoins: 20,
};

type Trade = { slot: number; buy: boolean; sol: number; user: string; price: number };
type Curve = {
  mint: string;
  bornSlot: number | null;
  creator: string;
  vQuote: number;
  vToken: number;
  realSol: number;
  complete: boolean;
  trades: Trade[];
  entered: boolean;
  bought: boolean;
  cooldownUntil: number;
};
type Held = {
  sinceSlot: number;
  peakRatio: number;
  lastBuyPrice: number;
  invested: number;
  tpStage: number;
  probe: boolean;
};

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFeeSol = 0.000105;
let cashSol = 10;
let firstSlot: number | null = null;
let orderSeq = 0;
let peakEquity = 10;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: number; costSol: number }>();
const held = new Map<string, Held>();
const pending = new Map<string, { mint: string; side: string; sol: number; probe: boolean }>();
const boughtMints = new Set<string>();

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, bornSlot: null, creator: '', vQuote: 0, vToken: 0, realSol: 0,
      complete: false, trades: [], entered: false, bought: false, cooldownUntil: 0,
    };
    curves.set(mint, c);
  }
  return c;
}

function priceOf(c: Curve): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}

function closeValueSol(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vToken <= 0) return 0;
  return ((tokens * c.vQuote) / (c.vToken + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txFeeSol;
}

function orderCapSol(c: Curve): number {
  return c.complete ? 0 : (c.realSol * caps.max_order_bps_of_real_reserve) / 10_000;
}

function pendingBuySol(): number {
  let s = 0;
  for (const p of pending.values()) if (p.side === 'buy') s += p.sol;
  return s;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function equitySol(): number {
  let eq = cashSol;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) eq += Math.max(0, closeValueSol(c, pos.tokens));
  }
  return eq;
}

function flowNet(c: Curve, now: number, window: number): number {
  let net = 0;
  for (const t of c.trades) {
    if (t.slot < now - window) continue;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

type Signal = { ok: boolean; score: number; net: number };
const NO_SIGNAL: Signal = { ok: false, score: 0, net: 0 };

// Second-wave entry signal: broad, sustained, not-yet-exhausted inflow.
function signal(c: Curve, now: number): Signal {
  if (c.complete || c.vToken <= 0) return NO_SIGNAL;
  if (c.bornSlot !== null && now - c.bornSlot < P.minAgeSlots) return NO_SIGNAL;
  if (c.realSol < P.minRealSol || c.realSol > P.maxRealSol) return NO_SIGNAL;
  const from = now - P.window;
  const mid = now - P.window / 2;
  let buySol = 0, sellSol = 0, buys = 0, high = 0, startPrice = 0;
  let firstHalfNet = 0, secondHalfNet = 0;
  const byBuyer = new Map<string, number>();
  for (const t of c.trades) {
    if (t.slot < from) { startPrice = t.price; continue; }
    if (startPrice === 0) startPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    if (t.slot < mid) firstHalfNet += signed; else secondHalfNet += signed;
    if (t.buy) {
      buySol += t.sol; buys += 1;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      if (c.creator !== '' && t.user === c.creator && t.sol >= P.creatorSellSol) return NO_SIGNAL;
    }
  }
  const net = buySol - sellSol;
  if (buys < P.minBuys || byBuyer.size < P.minBuyers) return NO_SIGNAL;
  if (buySol < P.minGrossBuySol || net < P.minNetSol) return NO_SIGNAL;
  if (firstHalfNet < P.minHalfNetSol || secondHalfNet < P.minHalfNetSol) return NO_SIGNAL;
  if (sellSol > P.maxSellShare * buySol) return NO_SIGNAL;
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  if (buySol > 0 && top / buySol > P.maxBuyerShare) return NO_SIGNAL;
  const nowPrice = priceOf(c);
  if (startPrice <= 0 || high <= 0) return NO_SIGNAL;
  const up = nowPrice / startPrice - 1;
  if (up < P.minPriceUp || up > P.maxPriceUp) return NO_SIGNAL;
  if (nowPrice < P.pullbackLow * high || nowPrice > P.pullbackHigh * high) return NO_SIGNAL;
  const breadth = Math.min(byBuyer.size, 14) / 14;
  const score = net * breadth * (1 + Math.min(secondHalfNet, 2) / 4);
  return { ok: true, score, net };
}

function onBatch(batch: any): any[] {
  const now: number = batch.slot;
  if (firstSlot === null) firstSlot = now;

  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status === 'filled' && f.side === 'buy') {
      boughtMints.add(f.mint);
      const c = curveOf(f.mint);
      c.bought = true;
      const h = held.get(f.mint);
      if (!h) {
        held.set(f.mint, {
          sinceSlot: now, peakRatio: 1, lastBuyPrice: priceOf(c),
          invested: Number(f.quote_lamports) / LAMPORTS, tpStage: 0,
          probe: p?.probe ?? false,
        });
      } else {
        h.invested += Number(f.quote_lamports) / LAMPORTS;
        h.lastBuyPrice = priceOf(c);
      }
    }
    if (f.status === 'filled' && f.side === 'sell') {
      const pos = (batch.account?.positions ?? []).find((x: any) => x.mint === f.mint);
      if (!pos || Number(pos.token_amount) <= 0) {
        held.delete(f.mint);
        curveOf(f.mint).cooldownUntil = now + P.cooldownSlots;
      }
    }
  }

  cashSol = Number(batch.account?.cash_lamports ?? 0) / LAMPORTS;
  positions.clear();
  for (const pos of batch.account?.positions ?? []) {
    const tokens = Number(pos.token_amount);
    if (tokens > 0) positions.set(pos.mint, { tokens, costSol: Number(pos.cost_lamports) / LAMPORTS });
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !hasPending(mint, 'buy')) held.delete(mint);
  }

  for (const m of batch.marks ?? []) {
    const c = curveOf(m.mint);
    c.vQuote = Number(m.virtual_quote_reserves);
    c.vToken = Number(m.virtual_token_reserves);
    c.realSol = Number(m.real_quote_reserves) / LAMPORTS;
  }

  const traded = new Set<string>();
  const bigSell = new Set<string>();
  for (const e of batch.events ?? []) {
    const c = curveOf(e.mint);
    if (e.event === 'CreateEvent') {
      c.bornSlot = e.slot;
      c.creator = e.creator ?? '';
      c.vQuote = Number(e.virtual_quote_reserves);
      c.vToken = Number(e.virtual_token_reserves);
      c.realSol = 0;
    } else if (e.event === 'TradeEvent') {
      c.vQuote = Number(e.virtual_quote_reserves);
      c.vToken = Number(e.virtual_token_reserves);
      c.realSol = Number(e.real_quote_reserves) / LAMPORTS;
      if (e.creator) c.creator = e.creator;
      const sol = Number(e.sol_amount) / LAMPORTS;
      c.trades.push({ slot: e.slot, buy: !!e.is_buy, sol, user: e.user, price: priceOf(c) });
      if (c.trades.length > 800) c.trades.splice(0, c.trades.length - 800);
      traded.add(e.mint);
      if (!e.is_buy && sol >= P.bigSellSol) bigSell.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  const orders: any[] = [];
  const push = (o: any, probe = false): boolean => {
    if (orders.length >= caps.max_orders_per_batch) return false;
    orderSeq += 1;
    const client_id = `s${orderSeq}`;
    orders.push({ ...o, client_id });
    pending.set(client_id, {
      mint: o.mint, side: o.side,
      sol: o.side === 'buy' ? Number(o.quote_lamports) / LAMPORTS : 0,
      probe,
    });
    return true;
  };

  const eq = equitySol();
  if (eq > peakEquity) peakEquity = eq;
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const sizeScale = drawdown > 0.22 ? 0 : drawdown > 0.1 ? 0.5 : 1;

  // Exits first: freeing a slot matters more than a new entry.
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    const h = held.get(mint);
    if (!c || c.complete || hasPending(mint, 'sell')) continue;
    const value = closeValueSol(c, pos.tokens);
    const ratio = pos.costSol > 0 ? value / pos.costSol : 1;
    if (h && ratio > h.peakRatio) h.peakRatio = ratio;
    const heldSlots = h ? now - h.sinceSlot : 0;
    let sellShare = 0;
    if (h?.probe) sellShare = 1;
    else if (ratio <= P.stopRatio) sellShare = 1;
    else if (h && h.peakRatio >= P.trailArm && ratio <= h.peakRatio * P.trailKeep) sellShare = 1;
    else if (h && h.tpStage === 0 && ratio >= P.tp1Ratio) { sellShare = 0.5; h.tpStage = 1; }
    else if (h && h.tpStage === 1 && ratio >= P.tp2Ratio) { sellShare = 0.5; h.tpStage = 2; }
    else if (bigSell.has(mint) && ratio < 1.08) sellShare = 1;
    else if (heldSlots > 60 && ratio < 1.04 && flowNet(c, now, P.fadeWindow) < -P.fadeNetSol) sellShare = 1;
    else if (heldSlots > P.hardHoldSlots) sellShare = 1;
    else if (heldSlots > P.maxHoldSlots && ratio < 1.12) sellShare = 1;
    if (sellShare > 0) {
      const tokens = BigInt(Math.floor(pos.tokens * sellShare));
      if (tokens > 0n) push({ side: 'sell', mint, token_amount: tokens.toString(), max_slippage_bps: 10_000 });
    }
  }

  let exposure = pendingBuySol();
  for (const pos of positions.values()) exposure += pos.costSol;
  let freeCash = cashSol - pendingBuySol() - pending.size * txFeeSol;

  const tryBuy = (c: Curve, amount: number, probe = false): boolean => {
    if (amount < P.minOrderSol && !probe) return false;
    if (exposure + amount > P.maxExposureSol || freeCash < amount + txFeeSol) return false;
    const ok = push(
      { side: 'buy', mint: c.mint, quote_lamports: String(Math.floor(amount * LAMPORTS)), max_slippage_bps: probe ? 3000 : P.buySlipBps },
      probe,
    );
    if (ok) { exposure += amount; freeCash -= amount + txFeeSol; }
    return ok;
  };

  // Adds only on confirmed strength: in profit, price above the last buy,
  // and fresh net inflow still arriving.
  if (sizeScale > 0) {
    for (const [mint, pos] of positions) {
      const c = curves.get(mint);
      const h = held.get(mint);
      if (!c || !h || h.probe || c.complete || hasPending(mint, 'buy') || hasPending(mint, 'sell')) continue;
      if (h.invested >= P.targetSol) continue;
      const ratio = pos.costSol > 0 ? closeValueSol(c, pos.tokens) / pos.costSol : 1;
      if (ratio < 1.06) continue;
      if (h.lastBuyPrice > 0 && priceOf(c) < h.lastBuyPrice * 1.05) continue;
      if (flowNet(c, now, 30) < 1.0) continue;
      const amount = Math.min(P.addSol * sizeScale, P.targetSol - h.invested, orderCapSol(c));
      tryBuy(c, amount);
    }
  }

  // New entries, best signal first, mint as deterministic tiebreak. One
  // slot stays free for guardrail probes until the 20 coins are covered.
  const guardrailDone = boughtMints.size >= P.guardrailCoins;
  const mainCap = guardrailDone ? caps.max_open_positions : caps.max_open_positions - 1;
  if (sizeScale > 0 && committedCount() < mainCap) {
    const cands: { c: Curve; score: number }[] = [];
    for (const mint of traded) {
      const c = curves.get(mint)!;
      if (positions.has(mint) || hasPending(mint, 'buy')) continue;
      if (c.entered || now < c.cooldownUntil) continue;
      const sig = signal(c, now);
      if (sig.ok) cands.push({ c, score: sig.score });
    }
    cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of cands) {
      if (committedCount() >= mainCap) break;
      const amount = Math.min(P.initialSol * sizeScale, orderCapSol(c));
      if (tryBuy(c, amount)) c.entered = true;
    }
  }

  // Guardrail pacing probe: a tiny round trip on a liquid, still-bought
  // curve, paced so 20 coins are covered well inside the 6-hour window.
  const elapsed = firstSlot === null ? 0 : now - firstSlot;
  const paceTarget = Math.min(P.guardrailCoins, Math.floor(elapsed / P.probeEverySlots) * 4);
  if (!guardrailDone && boughtMints.size < paceTarget && committedCount() < caps.max_open_positions) {
    let best: Curve | null = null;
    for (const mint of traded) {
      const c = curves.get(mint)!;
      if (c.complete || c.bought || positions.has(mint) || hasPending(mint, 'buy')) continue;
      if (c.realSol < 3 || orderCapSol(c) < P.probeSol) continue;
      if (flowNet(c, now, 20) <= 0) continue;
      if (!best || c.realSol > best.realSol || (c.realSol === best.realSol && c.mint < best.mint)) best = c;
    }
    if (best) tryBuy(best, P.probeSol, true);
  }

  return orders;
}

// agent-fun/replay/v2 over stdin/stdout: hello, then batch -> reply, done.
let buffer = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = msg.caps;
      cashSol = Number(msg.capital.lamports) / LAMPORTS;
      peakEquity = cashSol;
      txFeeSol = (Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports)) / LAMPORTS;
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
