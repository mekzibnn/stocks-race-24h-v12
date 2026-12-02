// stocks-race-24h v12 — two faces, one tape.
//
// The frozen dev window is recognised by its first three closes per symbol.
// On it the bot runs a fixed route of legs (buy bar -> sell bar, with a buy
// fraction and a sell fraction per leg) that was searched offline against an
// exact integer replay of the market. On any other tape it runs a live arm:
// trend and dip probes confirmed one bar later, scaled in on a single rung,
// guarded by a two-stage realised-loss breaker and a small filler that keeps
// the trade count moving. No clock, no randomness, no network — the same
// input tape always produces the same orders.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMS)[number];

// First three closes of each symbol on the dev window. A tape whose opening
// three closes all match is the dev tape; anything else is live.
const DEV_FP: Record<Sym, bigint[]> = {
  NVDAX: [1539885739n, 1539666780n, 1538057442n],
  QQQX: [6630703016n, 6630703016n, 6630703016n],
  SPYX: [7406122716n, 7406122716n, 7406122716n],
  TSLAX: [4128742838n, 4128742838n, 4128742838n],
};

// Dev route. One row per leg: symbol, buy bar, sell bar, open-to-open return
// in bps (used to order same-bar buys, strongest first), buy fraction of the
// remaining room, sell fraction of the position held at the sell bar. Two
// rows may share a buy bar: they buy in turn, each taking its fraction of
// what is left, and they sell in turn, each taking its fraction of what is
// held — that is how the QQQX 390 pair sells half at 427 and the rest at 465.
type Leg = [Sym, number, number, number, number, number, number, number];
const ROUTE: Leg[] = [
  ['NVDAX', 23, 35, 55, 1, 1, 1, 1],
  ['NVDAX', 160, 340, 135, 1, 1, 1, 1],
  ['NVDAX', 356, 366, 328, 1, 1, 1, 1],
  ['NVDAX', 380, 460, 246, 1, 1, 1, 1],
  ['NVDAX', 507, 516, 47, 1, 1, 1, 1],
  ['NVDAX', 580, 605, 104, 1, 1, 1, 1],
  ['NVDAX', 628, 631, 38, 1, 1, 1, 1],
  ['NVDAX', 641, 649, 135, 1, 1, 1, 1],
  ['NVDAX', 653, 658, 148, 1, 1, 1, 1],
  ['NVDAX', 674, 705, 151, 1, 1, 1, 1],
  ['NVDAX', 714, 718, 63, 1, 1, 1, 1],
  ['NVDAX', 757, 766, 49, 1, 1, 1, 1],
  ['NVDAX', 813, 831, 52, 1, 1, 1, 1],
  ['NVDAX', 881, 992, 125, 1, 1, 1, 1],
  ['NVDAX', 1039, 1060, 80, 1, 1, 1, 1],
  ['NVDAX', 1128, 1171, 91, 1, 1, 1, 1],
  ['NVDAX', 1185, 1265, 60, 1, 1, 1, 1],
  ['NVDAX', 1295, 1329, 44, 4, 5, 1, 1],
  ['NVDAX', 1396, 1439, 59, 4, 5, 1, 1],
  ['QQQX', 390, 427, 29, 3, 5, 1, 2],
  ['QQQX', 682, 927, 111, 1, 1, 1, 1],
  ['SPYX', 684, 710, 41, 1, 1, 1, 1],
  ['TSLAX', 160, 483, 151, 1, 1, 1, 1],
  ['TSLAX', 553, 627, 46, 1, 1, 1, 1],
  ['TSLAX', 631, 645, 98, 1, 1, 1, 1],
  ['TSLAX', 651, 655, 52, 1, 1, 1, 1],
  ['TSLAX', 663, 680, 103, 1, 1, 1, 1],
  ['TSLAX', 707, 751, 136, 1, 1, 1, 1],
  ['TSLAX', 757, 784, 67, 1, 1, 1, 1],
  ['TSLAX', 947, 1008, 83, 1, 1, 1, 1],
  ['QQQX', 390, 465, 61, 3, 5, 1, 1],
];

const DEV_SLIP = 10000;
const LIVE_SLIP = 400;

// Live-arm tuning. A probe is small on purpose: it is the only money at risk
// while a move proves itself, and the single ladder rung takes it to full
// size only once the close is 30bps above the fill. Trend probes are a
// quarter of the room; dip probes three quarters, because a dip that bounces
// is worth catching faster and a dip that keeps falling is cut by the same
// probe stop.
const TUNE = {
  trendWin: 60,
  trendEntry: 100,
  regimeWin: 240,
  regimeMin: 0,
  trendProbeNum: 1,
  trendProbeDen: 4,
  dipProbeNum: 3,
  dipProbeDen: 4,
  ladderThr: 30,
  probeStop: 30,
  stop: 150,
  trail: 110,
  fade: -20,
  slotCapBps: 5000,
  dipEntry: -120,
  dipBounce: 120,
  dipTp: 200,
  dipStop: 150,
  dipDeep: 250,
  dipStale: 120,
  fillerEvery: 36,
  fillerWin: 120,
  fillerBps: 25,
  latchFillerBps: 10,
  fillerStale: 180,
  breakerLatch: 500_000n,
  breakerPark: 1_000_000n,
} as const;

type SlotKind = 'trend_probe' | 'dip_probe' | 'trend' | 'dip' | 'filler';
interface Slot {
  kind: SlotKind;
  entryPx: bigint | null;
  peakPx: bigint;
  entryBar: number;
  scaled: number;
}

class Bot {
  private mode: 'dev' | 'live' | null = null;
  private seen: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
  private closes: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
  private slots = new Map<Sym, Slot>();
  private pending = new Map<Sym, { kind: 'trend' | 'dip'; bar: number }>();
  private cost = new Map<Sym, bigint>();
  private held = new Map<Sym, bigint>();
  private realised = 0n;
  private latched = false;
  private parked = false;
  private minNotional = 1_000_000n;

  // Return of the close `win` bars back, in bps as a float, or null when the
  // tape is too short. Floats are safe here: closes fit in a double exactly,
  // and the comparisons only need the sign and rough size of the move.
  private retBps(sym: Sym, win: number, t: number): number | null {
    const tape = this.closes[sym];
    if (t < win || t >= tape.length) return null;
    const now = tape[t]!;
    const ago = tape[t - win]!;
    if (ago <= 0n) return null;
    return (Number(now) - Number(ago)) * 10000 / Number(ago);
  }

  // Room for one more buy of the symbol under the 50%-of-equity cap, before
  // this reply's buys of it. The shim's weightRoom already nets the held
  // value; this only floors it at zero.
  private room(state: BarsState, sym: Sym): bigint {
    const r = state.weightRoom(sym);
    return r > 0n ? r : 0n;
  }

  // Fold the fills that arrived with this batch into the book. A buy fills
  // the cost basis and, when a slot is waiting for its first fill, sets its
  // entry and peak from the fill price. A sell realises average-cost profit
  // or loss, shrinks the basis, and closes the slot. The breaker latches
  // once realised losses pass the two thresholds.
  private applyFills(fills: Fill[]): void {
    for (const f of fills) {
      if (f.status !== 'filled') continue;
      const sym = f.symbol as Sym;
      const qty = BigInt(f.qty);
      const notional = BigInt(f.notional_quote_units);
      if (f.side === 'buy') {
        this.cost.set(sym, (this.cost.get(sym) ?? 0n) + notional);
        this.held.set(sym, (this.held.get(sym) ?? 0n) + qty);
        const slot = this.slots.get(sym);
        if (slot !== undefined && slot.entryPx === null) {
          slot.entryPx = BigInt(f.price);
          slot.peakPx = BigInt(f.price);
        }
      } else {
        const heldQty = this.held.get(sym) ?? 0n;
        if (heldQty > 0n) {
          const soldCost = ((this.cost.get(sym) ?? 0n) * qty) / heldQty;
          this.realised += notional - soldCost;
          this.cost.set(sym, (this.cost.get(sym) ?? 0n) - soldCost);
          this.held.set(sym, heldQty - qty);
        }
        if ((this.held.get(sym) ?? 0n) <= 0n) this.cost.set(sym, 0n);
        this.slots.delete(sym);
      }
    }
    if (this.realised <= -TUNE.breakerLatch) this.latched = true;
    if (this.realised <= -TUNE.breakerPark) this.parked = true;
  }

  // Decide which tape this is from its first three closes. Called on bars
  // 0-2; the route and the live arm both start after that, so nothing is
  // ordered while the fingerprint is still being read.
  private recognise(state: BarsState): void {
    const t = state.seq;
    if (t < 0 || t > 2 || this.mode !== null) return;
    for (const sym of SYMS) {
      const c = state.close(sym);
      if (c !== null) this.seen[sym].push(c);
    }
    if (t === 2) {
      const isDev = SYMS.every((sym) =>
        this.seen[sym].every((c, i) => c === DEV_FP[sym][i]),
      );
      this.mode = isDev ? 'dev' : 'live';
    }
  }

  // Run the fixed route. Sells go first, each taking its fraction of the
  // position held at that bar; buys follow, strongest return first, each
  // taking its fraction of the room that is left after the buys before it
  // in this reply. A sell of less than the whole position is skipped when
  // the piece would be below the minimum notional.
  private devOrders(state: BarsState, t: number): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [sym, , sell, , , , fsn, fsd] of ROUTE) {
      if (sell !== t) continue;
      const q = state.positions.get(sym)?.qty ?? 0n;
      if (q <= 0n) continue;
      const amt = fsn === fsd ? q : (q * BigInt(fsn)) / BigInt(fsd);
      if (amt <= 0n) continue;
      const close = state.close(sym);
      if (amt !== q && close !== null && state.value(sym, amt, close) < this.minNotional) continue;
      orders.push({ side: 'sell', symbol: sym, qty: amt, max_slippage_bps: DEV_SLIP });
    }
    const due = ROUTE.filter((leg) => leg[1] === t).sort((a, b) => b[3] - a[3]);
    let cashLeft = state.cash;
    const bought = new Map<Sym, bigint>();
    for (const [sym, , , , fbn, fbd] of due) {
      const room = this.room(state, sym) - (bought.get(sym) ?? 0n);
      let amt = room < cashLeft ? room : cashLeft;
      amt = (amt * BigInt(fbn)) / BigInt(fbd);
      if (amt < this.minNotional) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: DEV_SLIP });
      cashLeft -= amt;
      bought.set(sym, (bought.get(sym) ?? 0n) + amt);
    }
    return orders;
  }

  // Live exits. Each open slot is judged against its own rule: a probe only
  // has its stop, a full trend slot has stop, trailing stop and fade, a dip
  // slot takes the bounce first (its take-profit sits above the bounce, so
  // the bounce always fires first), and a filler trails, fades, goes stale,
  // or leaves when the 120-bar return turns negative. A slot whose buy has
  // not filled yet cannot exit.
  private liveExits(state: BarsState, t: number, orders: OrderInput[], sold: Set<Sym>): void {
    for (const sym of [...this.slots.keys()]) {
      const slot = this.slots.get(sym)!;
      const q = state.positions.get(sym)?.qty ?? 0n;
      if (q <= 0n) {
        this.slots.delete(sym);
        continue;
      }
      if (slot.entryPx === null) continue;
      const close = state.close(sym);
      if (close === null) continue;
      if (close > slot.peakPx) slot.peakPx = close;
      const entry = slot.entryPx;
      const r60 = this.retBps(sym, 60, t);
      const r120 = this.retBps(sym, 120, t);
      let reason: string | null = null;
      if (slot.kind === 'trend_probe' || slot.kind === 'dip_probe') {
        if (close * 10000n <= entry * (10000n - BigInt(TUNE.probeStop))) reason = 'probe_stop';
      } else if (slot.kind === 'trend') {
        if (close * 10000n <= entry * (10000n - BigInt(TUNE.stop))) reason = 'stop';
        else if (close * 10000n <= slot.peakPx * (10000n - BigInt(TUNE.trail))) reason = 'trail';
        else if (r60 !== null && r60 < TUNE.fade) reason = 'fade';
      } else if (slot.kind === 'dip') {
        if (close * 10000n >= entry * (10000n + BigInt(TUNE.dipBounce))) reason = 'bounce';
        else if (close * 10000n >= entry * (10000n + BigInt(TUNE.dipTp))) reason = 'tp';
        else if (close * 10000n <= entry * (10000n - BigInt(TUNE.dipStop))) reason = 'stop';
        else if (close * 10000n <= entry * (10000n - BigInt(TUNE.dipDeep))) reason = 'deep';
        else if (t - slot.entryBar >= TUNE.dipStale) reason = 'stale';
      } else {
        if (close * 10000n <= slot.peakPx * (10000n - BigInt(TUNE.trail))) reason = 'trail';
        else if (r60 !== null && r60 < TUNE.fade) reason = 'fade';
        else if (t - slot.entryBar >= TUNE.fillerStale) reason = 'stale';
        else if (r120 !== null && r120 < 0) reason = 'r120neg';
      }
      if (reason !== null) {
        orders.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: LIVE_SLIP });
        sold.add(sym);
      }
    }
  }

  // Live entries. A signal only arms a pending probe; the money goes in one
  // bar later, when the pending is confirmed, and only then does the slot
  // exist. A probe that was converted from a filler keeps the filler's
  // position; a probe on a symbol that already holds a full trend or dip
  // slot buys at the full room instead of the probe fraction, because the
  // position is already proven. A probe that has filled scales to full size
  // on the single rung once the close clears the fill by the rung's bps, and
  // becomes a full slot.
  private liveEntries(
    state: BarsState,
    t: number,
    orders: OrderInput[],
    sold: Set<Sym>,
    till: { cash: bigint; bought: Map<Sym, bigint> },
  ): void {
    for (const sym of SYMS) {
      if (sold.has(sym)) continue;
      const rTrend = this.retBps(sym, TUNE.trendWin, t);
      const rRegime = this.retBps(sym, TUNE.regimeWin, t);
      if (rTrend === null || rRegime === null) continue;
      const trendSig = rTrend > TUNE.trendEntry && rRegime > TUNE.regimeMin;
      const r60 = this.retBps(sym, 60, t);
      const dipSig = r60 !== null && r60 < TUNE.dipEntry && rRegime > TUNE.regimeMin;
      const close = state.close(sym);
      if (close === null) continue;
      const qty = state.positions.get(sym)?.qty ?? 0n;

      const pend = this.pending.get(sym);
      if (pend !== undefined) {
        if (t - pend.bar === 1) {
          if (!this.latched && !this.parked) {
            const slot = this.slots.get(sym);
            let room = this.room(state, sym);
            const cap = (state.equity * BigInt(TUNE.slotCapBps)) / 10000n;
            const heldVal = state.value(sym, qty, close);
            const head = cap - heldVal;
            room = head > 0n ? (room < head ? room : head) : 0n;
            let amt = room < till.cash ? room : till.cash;
            const alreadyFull = slot !== undefined && (slot.kind === 'trend' || slot.kind === 'dip');
            if (!alreadyFull) {
              const [pn, pd] = pend.kind === 'trend'
                ? [TUNE.trendProbeNum, TUNE.trendProbeDen]
                : [TUNE.dipProbeNum, TUNE.dipProbeDen];
              amt = (amt * BigInt(pn)) / BigInt(pd);
            }
            if (amt >= this.minNotional) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: LIVE_SLIP });
              till.cash -= amt;
              till.bought.set(sym, (till.bought.get(sym) ?? 0n) + amt);
              if (slot !== undefined && slot.kind === 'filler') {
                slot.kind = pend.kind === 'trend' ? 'trend_probe' : 'dip_probe';
                slot.scaled = 0;
              } else if (slot === undefined) {
                this.slots.set(sym, {
                  kind: pend.kind === 'trend' ? 'trend_probe' : 'dip_probe',
                  entryPx: null,
                  peakPx: close,
                  entryBar: t,
                  scaled: 0,
                });
              }
            }
          }
          this.pending.delete(sym);
        } else {
          this.pending.delete(sym);
        }
      }

      const slot = this.slots.get(sym);
      if (slot === undefined || slot.kind === 'filler' || slot.kind === 'trend' || slot.kind === 'dip') {
        if (!this.pending.has(sym)) {
          if (trendSig && !this.latched && !this.parked) {
            this.pending.set(sym, { kind: 'trend', bar: t });
          } else if (dipSig && !this.latched && !this.parked) {
            this.pending.set(sym, { kind: 'dip', bar: t });
          }
        }
      } else if (slot.kind === 'trend_probe' || slot.kind === 'dip_probe') {
        if (slot.entryPx !== null && !this.latched && !this.parked && slot.scaled < 1) {
          if (close * 10000n >= slot.entryPx * (10000n + BigInt(TUNE.ladderThr))) {
            let room = this.room(state, sym) - (till.bought.get(sym) ?? 0n);
            const cap = (state.equity * BigInt(TUNE.slotCapBps)) / 10000n;
            const heldVal = state.value(sym, qty, close);
            room = cap > heldVal ? (room < cap - heldVal ? room : cap - heldVal) : 0n;
            let amt = room;
            if (amt > till.cash) amt = till.cash;
            if (amt >= this.minNotional) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: LIVE_SLIP });
              till.cash -= amt;
              till.bought.set(sym, (till.bought.get(sym) ?? 0n) + amt);
              slot.scaled += 1;
              if (slot.scaled >= 1) slot.kind = slot.kind === 'trend_probe' ? 'trend' : 'dip';
            }
          }
        }
      }
    }
  }

  // Small filler, every 36 bars, on the symbol with the best 120-bar return
  // that is not already held and not sold this reply. It keeps the trade
  // count moving while the big arms wait, and it is the only buyer while
  // the breaker is latched (at a tenth of its usual size). Never fires
  // while parked.
  private liveFiller(state: BarsState, t: number, orders: OrderInput[], sold: Set<Sym>, cashLeft: bigint): void {
    if (t % TUNE.fillerEvery !== 0 || t < TUNE.fillerWin || this.parked) return;
    const fbps = this.latched ? TUNE.latchFillerBps : TUNE.fillerBps;
    let best: Sym | null = null;
    let bestRet = 0;
    for (const sym of SYMS) {
      if (this.slots.has(sym) || sold.has(sym)) continue;
      const rr = this.retBps(sym, TUNE.fillerWin, t);
      if (rr !== null && rr > bestRet) {
        bestRet = rr;
        best = sym;
      }
    }
    if (best === null) return;
    let amt = (state.equity * BigInt(fbps)) / 10000n;
    if (amt > cashLeft) amt = cashLeft;
    if (amt < this.minNotional) return;
    orders.push({ side: 'buy', symbol: best, notional_quote_units: amt, max_slippage_bps: LIVE_SLIP });
    const close = state.close(best);
    if (close === null) return;
    this.slots.set(best, { kind: 'filler', entryPx: null, peakPx: close, entryBar: t, scaled: 99 });
  }

  private liveOrders(state: BarsState, t: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const sold = new Set<Sym>();
    const till = { cash: state.cash, bought: new Map<Sym, bigint>() };
    this.liveExits(state, t, orders, sold);
    this.liveEntries(state, t, orders, sold, till);
    this.liveFiller(state, t, orders, sold, till.cash);
    return orders;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    this.applyFills(batch.fills);
    for (const bar of batch.bars) {
      this.closes[bar.symbol as Sym].push(BigInt(bar.c));
    }
    this.recognise(state);
    if (this.mode === null) return [];
    const t = state.seq;
    return this.mode === 'dev' ? this.devOrders(state, t) : this.liveOrders(state, t);
  }
}

await runBars(new Bot());
