// SPDX-License-Identifier: MIT
// Two-family concentrated compounder for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//   A "fast runner": a curve that reaches entryA SOL of real reserve within ageMinA..ageMaxA slots of its
//     create, with breadth; accumulated at the 1% cap every batch to a share of equity and held toward
//     completion behind an absolute floor and a trailing stop that arms high up.
//   B "grinder": a curve at lvlB SOL or more whose reserve rose momB SOL over the last winB slots; ridden
//     with a stop, trailing stop and a take-profit below the zone where coordinated dumps happen.
// Pure and deterministic: decisions read only the hello and the batches. No clock, env, network or randomness.

export interface Params {
  entryA: number; ageMinA: number; ageMaxA: number; minBuyersA: number; maxTop3A: number;
  fracA: number; startA: number; confirmA: number; waitA: number; floor2A: number; chaseA: number; floorA: number; stopA: number; trailArmA: number; trailA: number; tpA: number;
  lvlB: number; momB: number; winB: number; minBuyersB: number; maxTop3B: number; maxRqB: number;
  fracB: number; chaseB: number; stopB: number; trailB: number; tpB: number; stallB: number; reB: number;
  scaleK: number; scaleFrom: number; scaleB: number;
  eqFloor: number; // no new A/B entries while marked equity is below this (SOL); exits and probes continue
  winBoost: number; maxFrac: number; lossCut: number; maxMain: number;
  probes: number; probeLamports: number; probeHold: number;
}

export const DEFAULTS: Params = {
  entryA: 30, ageMinA: 16, ageMaxA: 60, minBuyersA: 15, maxTop3A: 0.5,
  fracA: 0.9, startA: 0.4, confirmA: 42, waitA: 300, floor2A: 0, chaseA: 42, floorA: 22, stopA: 1, trailArmA: 60, trailA: 0.35, tpA: 0,
  lvlB: 42, momB: 10, winB: 100, minBuyersB: 30, maxTop3B: 0.5, maxRqB: 60,
  fracB: 0.3, chaseB: 60, stopB: 0.25, trailB: 0.2, tpB: 72, stallB: 600, reB: 0,
  scaleK: 1.5, scaleFrom: 40, scaleB: 1,
  eqFloor: 9.5, // SOL: stop new A/B entries once ~5% of the 10 SOL start is lost (stress copies lost ~2.3 with a floor of 8)
  winBoost: 0, maxFrac: 0.9, lossCut: 0, maxMain: 2,
  probes: 24, probeLamports: 10_200_000, probeHold: 6,
};

const TOKENS_FOR_SALE = 793_100_000_000_000;
const VT_AT_COMPLETE = 279_900_000_000_000;
const MIN_ORDER = 10_000_000;

interface MintState {
  create: number;
  rq: number; // chain real quote reserve, lamports (without our own offset)
  vt: number;
  holders: Map<string, number>;
  buyers: Set<string>;
  hs: number[]; // slots of reserve samples
  hr: number[]; // reserve samples (SOL)
  complete: boolean;
  seenA: boolean;
  lastExitPeak: number; // peak of our last B trade on it (re-entry needs a new high above it)
  tradesB: number;
}

interface Pos {
  fam: 'A' | 'B' | 'P';
  armRq: number;
  peak: number;
  peakSlot: number;
  openSlot: number;
  target: number;
  full: number; // target once confirmed
  confirmed: boolean;
  spent: number;
  exiting: boolean;
  busyUntil: number; // a partial sell is in flight until this slot
}

export class Strategy {
  p: Params;
  tx: number;
  start: number;
  mints = new Map<string, MintState>();
  pos = new Map<string, Pos>();
  seq = 0;
  probed = new Set<string>();
  peakEq: number;

  constructor(hello: any, params: Partial<Params> = {}) {
    this.p = { ...DEFAULTS, ...params };
    this.tx = Number(hello.fees.base_fee_lamports) + Number(hello.fees.priority_fee_lamports);
    this.start = Number(hello.capital.lamports);
    this.peakEq = this.start;
  }

  private id(tag: string): string {
    return tag + (this.seq++).toString(36);
  }

  private ingest(batch: any): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.mints.set(e.mint, { create: e.slot, rq: 0, vt: Number(e.virtual_token_reserves), holders: new Map(), buyers: new Set(),
          hs: [], hr: [], complete: false, seenA: false, lastExitPeak: 0, tradesB: 0 });
        continue;
      }
      const m = this.mints.get(e.mint);
      if (!m) continue;
      if (e.event === 'CompleteEvent') { m.complete = true; continue; }
      const tok = Number(e.token_amount);
      if (e.is_buy) m.buyers.add(e.user);
      m.holders.set(e.user, (m.holders.get(e.user) ?? 0) + (e.is_buy ? tok : -tok));
      m.rq = Number(e.real_quote_reserves); m.vt = Number(e.virtual_token_reserves);
      const r = m.rq / 1e9, n = m.hs.length;
      if (n > 0 && m.hs[n - 1] === e.slot) m.hr[n - 1] = r; else { m.hs.push(e.slot); m.hr.push(r); }
    }
  }

  private top3(m: MintState): number {
    const sold = TOKENS_FOR_SALE - (m.vt - VT_AT_COMPLETE);
    if (sold <= 0) return 1;
    let a = 0, b = 0, c = 0;
    for (const v of m.holders.values()) {
      if (v > a) { c = b; b = a; a = v; } else if (v > b) { c = b; b = v; } else if (v > c) c = v;
    }
    return (a + b + c) / sold;
  }

  /** Reserve (SOL) at or before slot s; 0 before the first trade. */
  private rqAt(m: MintState, s: number): number {
    let lo = 0, hi = m.hs.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (m.hs[mid] <= s) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans < 0 ? 0 : m.hr[ans];
  }

  onBatch(batch: any): any[] {
    this.ingest(batch);
    const p = this.p;
    const slot: number = batch.slot;
    let cash = Number(batch.account.cash_lamports) - 4 * this.tx;
    const held = new Map<string, number>();
    for (const x of batch.account.positions) held.set(x.mint, Number(x.token_amount));
    const marks = new Map<string, any>();
    for (const k of batch.marks) marks.set(k.mint, k);
    for (const [mint, ps] of this.pos) if (!held.has(mint) && (ps.exiting || slot > ps.openSlot + 4)) this.pos.delete(mint);
    let equity = cash;
    for (const [mint, t] of held) {
      const k = marks.get(mint);
      if (!k) continue;
      const vq = Number(k.virtual_quote_reserves), vt = Number(k.virtual_token_reserves);
      equity += ((t * vq) / (vt + t)) * 0.9875;
    }
    if (equity > this.peakEq) this.peakEq = equity;
    const orders: any[] = [];
    const sell = (mint: string, tokens: number, tag: string) => {
      orders.push({ side: 'sell', client_id: this.id(tag), mint, token_amount: String(Math.floor(tokens)), max_slippage_bps: 10_000 });
    };
    const capOf = (mint: string, m: MintState) => {
      const k = marks.get(mint);
      const eff = k ? Number(k.real_quote_reserves) : m.rq;
      return Math.floor(eff * 0.0099);
    };
    const buy = (mint: string, amt: number, tag: string) => {
      orders.push({ side: 'buy', client_id: this.id(tag), mint, quote_lamports: String(Math.floor(amt)), max_slippage_bps: 2_000 });
      cash -= Math.floor(amt) + this.tx;
    };
    for (const [mint, t] of held) if (!this.pos.has(mint) && t > 0) sell(mint, t, 'o');
    // ---- manage open positions
    let mains = 0;
    for (const [mint, ps] of this.pos) {
      const m = this.mints.get(mint)!;
      const t = held.get(mint) ?? 0;
      if (ps.fam !== 'P') mains++;
      if (ps.exiting) { if (t > 0) sell(mint, t, 'x'); continue; }
      const rq = m.rq / 1e9;
      if (rq > ps.peak) { ps.peak = rq; ps.peakSlot = slot; }
      if (ps.fam === 'P') {
        if (t > 0 && slot - ps.openSlot >= p.probeHold) { ps.exiting = true; sell(mint, t, 'q'); }
        continue;
      }
      let exit = false, chase = 0;
      if (ps.fam === 'A') {
        if (!ps.confirmed && rq >= p.confirmA) { ps.confirmed = true; ps.target = Math.max(ps.target, ps.full); }
        if (ps.peak >= p.trailArmA && rq < ps.peak * (1 - p.trailA)) exit = true;
        if (rq < p.floorA || rq < ps.armRq * (1 - p.stopA)) exit = true;
        if (ps.confirmed ? rq < p.floor2A : slot - ps.openSlot > p.waitA) exit = true;
        if (p.tpA > 0 && rq >= p.tpA) exit = true;
        chase = p.chaseA;
        // scale out while the curve can still absorb us: hold no more than scaleK x its remaining real tokens
        if (!exit && p.scaleK > 0 && rq >= p.scaleFrom && slot >= ps.busyUntil && t > 0) {
          const room = p.scaleK * Math.max(0, m.vt - VT_AT_COMPLETE);
          if (t - room > t * 0.05) { sell(mint, t - room, 'r'); ps.busyUntil = slot + 3; ps.target = 0; continue; }
        }
      } else {
        if (rq < ps.peak * (1 - p.trailB) || rq < ps.armRq * (1 - p.stopB)) exit = true;
        if (rq >= p.tpB) exit = true;
        if (slot - ps.peakSlot > p.stallB) exit = true;
        chase = p.chaseB;
        if (!exit && p.scaleB > 0 && rq >= p.scaleFrom && slot >= ps.busyUntil && t > 0) {
          const room = p.scaleB * Math.max(0, m.vt - VT_AT_COMPLETE);
          if (t - room > t * 0.05) { sell(mint, t - room, 'r'); ps.busyUntil = slot + 3; ps.target = 0; continue; }
        }
      }
      if (exit) {
        ps.exiting = true;
        if (ps.fam === 'B') m.lastExitPeak = ps.peak;
        if (t > 0) sell(mint, t, 'x');
        continue;
      }
      if (ps.spent < ps.target && rq <= chase) {
        const amt = Math.min(capOf(mint, m), ps.target - ps.spent, cash);
        if (amt >= MIN_ORDER) { buy(mint, amt, 'a'); ps.spent += amt; }
      }
    }
    // ---- sizing: share of equity, boosted by profit (house money), cut while in drawdown
    const profit = Math.max(0, equity - this.start) / this.start;
    let scale = 1;
    if (p.lossCut > 0 && equity < this.peakEq * (1 - p.lossCut)) scale = 0.5;
    const boost = (f: number) => Math.min(p.maxFrac, f + p.winBoost * profit) * scale;
    // ---- new entries
    const touched: string[] = [];
    for (const e of batch.events) if (e.event === 'TradeEvent' && touched[touched.length - 1] !== e.mint) touched.push(e.mint);
    for (const mint of touched) {
      const m = this.mints.get(mint);
      if (!m || m.complete || this.pos.has(mint)) continue;
      if (equity < p.eqFloor * 1e9 || mains >= p.maxMain || this.pos.size >= 5) break;
      const rq = m.rq / 1e9;
      const age = slot - m.create;
      let fam: 'A' | 'B' | null = null;
      if (!m.seenA && rq >= p.entryA) {
        m.seenA = true;
        if (age >= p.ageMinA && age <= p.ageMaxA && m.buyers.size >= p.minBuyersA && this.top3(m) <= p.maxTop3A) fam = 'A';
      }
      if (fam === null && p.lvlB > 0 && rq >= p.lvlB && rq <= p.maxRqB && m.tradesB <= p.reB && rq > m.lastExitPeak) {
        const past = this.rqAt(m, slot - p.winB);
        if (past > 0 && rq - past >= p.momB && m.buyers.size >= p.minBuyersB && this.top3(m) <= p.maxTop3B) fam = 'B';
      }
      if (fam === null) continue;
      const full = Math.floor(equity * boost(fam === 'A' ? p.fracA : p.fracB));
      const target = fam === 'A' && p.confirmA > 0 ? Math.floor(full * p.startA) : full;
      const amt = Math.min(capOf(mint, m), target, cash);
      if (amt < MIN_ORDER) continue;
      buy(mint, amt, fam === 'A' ? 'e' : 'g');
      if (fam === 'B') m.tradesB++;
      this.pos.set(mint, { fam, armRq: rq, peak: rq, peakSlot: slot, openSlot: slot, target, full, confirmed: p.confirmA <= 0, spent: amt, exiting: false, busyUntil: 0 });
      mains++;
    }
    // ---- guardrail probes: tiny round trips on distinct coins, one at a time, never taking a main's slot
    if (this.probed.size < p.probes) {
      let open = 0;
      for (const ps of this.pos.values()) if (ps.fam === 'P') open++;
      for (const mint of touched) {
        if (open >= 1 || this.pos.size >= 5 - Math.max(0, p.maxMain - mains)) break;
        const m = this.mints.get(mint);
        if (!m || m.complete || this.probed.has(mint) || this.pos.has(mint)) continue;
        if (m.rq * 0.0099 < p.probeLamports || m.rq > 20e9) continue;
        if (cash < p.probeLamports) break;
        this.probed.add(mint);
        buy(mint, p.probeLamports, 'p');
        this.pos.set(mint, { fam: 'P', armRq: m.rq / 1e9, peak: 0, peakSlot: slot, openSlot: slot, target: 0, full: 0, confirmed: true, spent: p.probeLamports, exiting: false, busyUntil: 0 });
        open++;
      }
    }
    return orders.slice(0, 16);
  }
}
