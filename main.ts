// Paper replay bot for pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea in one line: only buy curves that already proved someone else wants
// them, start small, add only while the price and the inflow agree, and get
// out on a stop, a trailing stop, a flow reversal, or a clock.
//
// Why this shape:
// - A round trip pays about 1.25% curve fee on each side plus price impact,
//   so a trade needs a real move just to break even. Fresh curves are mostly
//   bundled launches that get dumped, so entries wait for some age and for
//   net SOL inflow from several distinct buyers in a short window.
// - The buy cap is 1% of a curve's real SOL reserve, so size has to grow
//   with the curve. The first buy is small; later buys ("adds") only happen
//   while price holds above the average entry and inflow stays positive.
//   False starts stay cheap, runners get the size.
// - Exits are mechanical: stop loss against cost, trailing stop once a
//   position is meaningfully up, flow exit when recent net flow turns hard
//   negative, and a time limit so dead positions free their slot.
// - Guardrail: the run needs a round trip of at least 0.01 SOL on at least
//   20 coins. Main trades normally cover that. If the coin count lags a
//   pace line, the bot opens tiny probe round trips on liquid curves and
//   sells them as soon as the buy lands. One of the five position slots is
//   kept free for probes while the count is behind pace.
// - Drawdown guard: if account value falls under a floor, new main entries
//   stop, and total exposure at cost stays near 1 SOL. A 50% drawdown
//   should never be in reach, and the loss budget keeps a bad window small
//   while a rare runner can still carry the run into profit.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration
// follows insertion-ordered maps fed by the batch stream, and ties break on
// mint address, so two runs produce the same orders byte for byte.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;

// Entry signal window, in slots (a slot is roughly 0.4 seconds).
const WINDOW = 40;
const MIN_AGE = 400; // slots since CreateEvent before an entry is allowed
const MIN_NET_INFLOW = 2.0; // SOL, buys minus sells inside the window
const MIN_BUYS = 6;
const MIN_BUYERS = 8;
const MIN_PRICE_UP = 0.08;
const MAX_PRICE_UP = 0.5;
const NEAR_HIGH = 0.94; // last price at least this share of the window high
const MAX_SELL_SHARE = 0.25; // sell SOL over buy SOL inside the window
const MAX_BUYER_SHARE = 0.5; // largest single buyer over buy SOL
const MIN_REAL_SOL = 8;
const MAX_REAL_SOL = 45;
const MAX_MAIN_ENTRIES = 14; // whole run; selectivity over activity

// Sizing. A round trip costs roughly 2.5% in curve fees before impact, and
// most curves go nowhere, so size stays small until a position has already
// paid for its own risk.
const FIRST_BUY = 0.06; // SOL
const ADD_BUY = 0.1; // SOL per add
const MAX_STAKE = 0.3; // SOL per position, at cost
const MAX_ADDS = 3;
const ADD_GAP = 40; // slots between buys on one position
const ADD_PRICE_STEP = 1.1; // value must hold this far above cost to add
const ADD_MIN_INFLOW = 1.0; // SOL net inflow in the window to add
const MAX_EXPOSURE = 1.0; // SOL at cost across all positions
const MIN_BUY = 0.03; // smallest main buy worth sending
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 10_000;

// Exits.
const STOP_LOSS = 0.88; // close value under this share of cost: sell
const TRAIL_ARM = 1.25; // trailing stop arms at this multiple of cost
const TRAIL_KEEP = 0.7; // sell when value falls to this share of its peak
const FLOW_WINDOW = 25;
const FLOW_EXIT = -1.0; // SOL net flow inside FLOW_WINDOW
const MAX_HOLD = 900; // slots
const HOLD_IF_UP = 1.4; // time limit does not apply while this far up
const COOLDOWN = 600; // slots before the same curve may be bought again
const MAX_ENTRIES_PER_MINT = 1;

// Guardrail pacing and the drawdown floor.
const TARGET_COINS = 22;
const PACE_SLOTS = 40_000; // about four and a half hours of slots
const PROBE_BUY = 0.012; // SOL, above the 0.01 round-trip minimum
const PROBE_MIN_REAL_SOL = 5;
// Loss budget: under this account value, main entries stop and only cheap
// probes run. Most curves go nowhere and fees are real, so the run protects
// its downside and lets a rare runner carry the upside.
const VALUE_FLOOR = 9.55; // SOL
const CURVE_FEE = 0.0125; // protocol plus creator, fallback rates

interface TradeMark {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote per virtual token, SOL units
}

interface CurveTape {
  createdSlot: number | null;
  marks: TradeMark[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  lastBuySlot: number;
  adds: number;
  peakValue: number; // SOL, best close value seen
  exiting: boolean;
  probe: boolean;
}

const tapes = new Map<string, CurveTape>();
const held = new Map<string, Held>();
const pendingBuys = new Set<string>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
let firstSlot: number | null = null;
let mainEntries = 0;

function tapeOf(mint: string): CurveTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { createdSlot: null, marks: [], entries: 0, lastExitSlot: -1_000_000 };
    tapes.set(mint, tape);
  }
  return tape;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
}

/** What selling the whole position right now would roughly return, in SOL. */
function closeValue(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  const position = state.positions.get(mint);
  if (curve === undefined || position === undefined) return 0;
  const tokens = Number(position.token_amount);
  const virtualTokens = Number(curve.virtual_token_reserves);
  const virtualQuote = Number(curve.virtual_quote_reserves) / SOL;
  if (tokens <= 0 || virtualTokens <= 0) return 0;
  const gross = (virtualQuote * tokens) / (virtualTokens + tokens);
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / SOL;
}

interface WindowStats {
  netInflow: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  priceUp: number;
  nearHigh: boolean;
}

function windowStats(tape: CurveTape, now: number, window: number): WindowStats | null {
  const from = now - window;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = 0;
  let high = 0;
  let last = 0;
  const byBuyer = new Map<string, number>();
  for (const mark of tape.marks) {
    if (mark.slot <= from) {
      startPrice = mark.price;
      continue;
    }
    if (startPrice === 0) startPrice = mark.price;
    if (mark.buy) {
      buySol += mark.sol;
      buys += 1;
      byBuyer.set(mark.user, (byBuyer.get(mark.user) ?? 0) + mark.sol);
    } else {
      sellSol += mark.sol;
    }
    if (mark.price > high) high = mark.price;
    last = mark.price;
  }
  if (last === 0 || startPrice === 0) return null;
  let top = 0;
  for (const value of byBuyer.values()) if (value > top) top = value;
  return {
    netInflow: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    priceUp: last / startPrice - 1,
    nearHigh: last >= high * NEAR_HIGH,
  };
}

function entryScore(stats: WindowStats, realSol: number): number {
  // Relative pressure matters more than raw inflow: 1 SOL into a 5 SOL curve
  // moves it far more than 1 SOL into a 60 SOL curve. Price rise counts, but
  // capped, so a vertical candle does not outrank steady pressure.
  const pressure = stats.netInflow / Math.max(realSol, 1);
  const rise = Math.min(stats.priceUp, 0.5);
  return pressure + rise * 0.2;
}

function signalOk(stats: WindowStats): boolean {
  return (
    stats.netInflow >= MIN_NET_INFLOW &&
    stats.buys >= MIN_BUYS &&
    stats.buyers >= MIN_BUYERS &&
    stats.priceUp >= MIN_PRICE_UP &&
    stats.priceUp <= MAX_PRICE_UP &&
    stats.nearHigh &&
    stats.buySol > 0 &&
    stats.sellSol <= stats.buySol * MAX_SELL_SHARE &&
    stats.topBuyerShare <= MAX_BUYER_SHARE
  );
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;

    // Fold this batch's events into the tapes.
    for (const event of batch.events) {
      const tape = tapeOf(event.mint);
      if (event.event === 'CreateEvent') {
        tape.createdSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const virtualTokens = Number(event.virtual_token_reserves);
        const price =
          virtualTokens > 0 ? Number(event.virtual_quote_reserves) / virtualTokens : 0;
        tape.marks.push({
          slot: event.slot,
          buy: event.is_buy,
          sol: Number(event.quote_amount) / SOL,
          user: event.user,
          price,
        });
      }
    }
    // Keep tapes short; nothing reads further back than the flow window.
    const keepFrom = now - Math.max(WINDOW, FLOW_WINDOW) - 10;
    for (const tape of tapes.values()) {
      let drop = 0;
      while (drop < tape.marks.length && tape.marks[drop].slot < keepFrom) drop += 1;
      if (drop > 0) tape.marks.splice(0, drop);
    }

    // Learn from fills: which buys landed, which coins completed a round
    // trip, and clear pending flags either way.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        pendingBuys.delete(fill.mint);
        if (fill.status === 'filled') boughtMints.add(fill.mint);
      } else if (fill.status === 'filled' && boughtMints.has(fill.mint)) {
        roundTripped.add(fill.mint);
      }
    }
    // A held record whose position is gone (sold, completed, written off)
    // starts its cooldown now.
    for (const [mint, record] of held) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
        held.delete(mint);
        tapeOf(mint).lastExitSlot = now;
        void record;
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // ---- Exits first: freeing a slot matters more than opening one. ----
    for (const [mint, record] of held) {
      if (orders.length >= maxOrders) break;
      if (record.exiting) continue;
      const position = state.positions.get(mint);
      if (position === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(position.cost_lamports) / SOL;
      const value = closeValue(state, mint);
      if (value > record.peakValue) record.peakValue = value;

      let sell = false;
      if (record.probe) {
        sell = true; // probes exist only to complete a round trip
      } else if (cost > 0 && value < cost * STOP_LOSS) {
        sell = true;
      } else if (
        cost > 0 &&
        record.peakValue >= cost * TRAIL_ARM &&
        value <= record.peakValue * TRAIL_KEEP
      ) {
        sell = true;
      } else if (now - record.openedSlot >= MAX_HOLD && value < cost * HOLD_IF_UP) {
        sell = true;
      } else {
        const flow = windowStats(tapeOf(mint), now, FLOW_WINDOW);
        if (flow !== null && flow.netInflow <= FLOW_EXIT && value < cost * 1.05) sell = true;
      }
      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        record.exiting = true;
        freeCash -= txSol;
      }
    }

    // Account value for the drawdown floor and the exposure cap.
    let exposure = 0;
    let accountValue = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) {
      const position = state.positions.get(mint);
      if (position !== undefined) exposure += Number(position.cost_lamports) / SOL;
      accountValue += closeValue(state, mint);
    }

    const committed = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;
    const elapsed = now - firstSlot;
    const paceTarget = Math.min(TARGET_COINS, (TARGET_COINS * elapsed) / PACE_SLOTS);
    const behindPace = roundTripped.size < paceTarget;

    // ---- Adds: pyramid into strength, never average down. ----
    if (accountValue >= VALUE_FLOOR) {
      for (const [mint, record] of held) {
        if (orders.length >= maxOrders) break;
        if (record.probe || record.exiting || pendingBuys.has(mint)) continue;
        if (record.adds >= MAX_ADDS || now - record.lastBuySlot < ADD_GAP) continue;
        const position = state.positions.get(mint);
        if (position === undefined) continue;
        const cost = Number(position.cost_lamports) / SOL;
        if (cost >= MAX_STAKE || exposure >= MAX_EXPOSURE) continue;
        const value = closeValue(state, mint);
        if (value < cost * ADD_PRICE_STEP) continue;
        const stats = windowStats(tapeOf(mint), now, WINDOW);
        if (stats === null || stats.netInflow < ADD_MIN_INFLOW) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(ADD_BUY, MAX_STAKE - cost, cap, MAX_EXPOSURE - exposure);
        if (amount < MIN_BUY || freeCash < amount + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuys.add(mint);
        record.adds += 1;
        record.lastBuySlot = now;
        exposure += amount;
        freeCash -= amount + txSol;
      }
    }

    // ---- New main entries: rank every candidate, take the best first. ----
    const mainSlots = behindPace ? maxOpen - 1 : maxOpen;
    if (
      accountValue >= VALUE_FLOOR &&
      mainEntries < MAX_MAIN_ENTRIES &&
      committed < mainSlots &&
      exposure < MAX_EXPOSURE
    ) {
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, tape] of tapes) {
        if (held.has(mint) || pendingBuys.has(mint)) continue;
        if (tape.createdSlot === null || now - tape.createdSlot < MIN_AGE) continue;
        if (tape.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (now - tape.lastExitSlot < COOLDOWN) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = realSolOf(state, mint);
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const stats = windowStats(tape, now, WINDOW);
        if (stats === null || !signalOk(stats)) continue;
        candidates.push({ mint, score: entryScore(stats, realSol) });
      }
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );
      let slotsLeft = mainSlots - committed;
      for (const candidate of candidates) {
        if (slotsLeft <= 0 || orders.length >= maxOrders) break;
        if (mainEntries >= MAX_MAIN_ENTRIES) break;
        if (exposure >= MAX_EXPOSURE) break;
        const cap = Number(state.maxBuyLamports(candidate.mint)) / SOL;
        const amount = Math.min(FIRST_BUY, cap, MAX_EXPOSURE - exposure);
        if (amount < MIN_BUY || freeCash < amount + txSol) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuys.add(candidate.mint);
        mainEntries += 1;
        const tape = tapeOf(candidate.mint);
        tape.entries += 1;
        held.set(candidate.mint, {
          openedSlot: now,
          lastBuySlot: now,
          adds: 0,
          peakValue: 0,
          exiting: false,
          probe: false,
        });
        exposure += amount;
        freeCash -= amount + txSol;
        slotsLeft -= 1;
      }
    }

    // ---- Probes: keep the 20-coin round-trip guardrail on pace. ----
    if (behindPace && orders.length < maxOrders) {
      const probeInFlight = [...held.values()].some((record) => record.probe);
      if (!probeInFlight && state.committedPositionCount() < maxOpen) {
        let bestMint: string | null = null;
        let bestReal = 0;
        for (const [mint, tape] of tapes) {
          if (held.has(mint) || pendingBuys.has(mint) || roundTripped.has(mint)) continue;
          if (tape.createdSlot === null) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = realSolOf(state, mint);
          if (realSol < PROBE_MIN_REAL_SOL) continue;
          if (realSol > bestReal || (realSol === bestReal && bestMint !== null && mint < bestMint)) {
            bestReal = realSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const cap = Number(state.maxBuyLamports(bestMint)) / SOL;
          const amount = Math.min(PROBE_BUY, cap);
          // The round trip only counts at 0.01 SOL or more, so a probe
          // smaller than that is wasted fees. Wait for a liquid enough curve.
          if (amount >= 0.01 && freeCash >= amount + txSol) {
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: BigInt(Math.floor(amount * SOL)),
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            pendingBuys.add(bestMint);
            held.set(bestMint, {
              openedSlot: now,
              lastBuySlot: now,
              adds: 0,
              peakValue: 0,
              exiting: false,
              probe: true,
            });
          }
        }
      }
    }

    return orders;
  },
});
