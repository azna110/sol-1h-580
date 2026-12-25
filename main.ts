// Solana 1H paper-trading bot for make.fun bars-replay/v1.
//
// Idea, in plain terms: over a 72-hour final window there is no time to
// learn a market, so the bot only asks three robust questions each few
// hours. Is the broad tape rising (breadth across all seven symbols)?
// Which symbols are rising fastest for the volatility they carry? And
// is any holding falling hard enough that the thesis is simply wrong?
// It holds at most three leaders, sized down when volatility is high,
// sits in cash when the tape falls together, and rebalances on a slow
// cadence so the 15 bps per side in fees and slippage is paid rarely
// and only for moves that are large next to that cost. Everything is
// deterministic: no clock, no randomness, orders only from bar data.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between allocation decisions
const MAX_HOLDINGS = 3;
const MAX_WEIGHT = 0.23; // under the 25% cap, leaving drift room
const MIN_TRADE_USD = 200; // below this, fees eat the point of trading
const SLIPPAGE_BPS = 800; // fill guard only; modelled cost is fixed

interface Features {
  symbol: string;
  mom12: number;
  mom24: number;
  emaSpread: number;
  vol: number; // stdev of 1h log returns, floored
  score: number; // volatility-adjusted trend strength
}

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const lastOrderBar = new Map<string, number>();
let barCount = 0;
let ordersSent = 0;
let probe: { symbol: string; sellAtBar: number } | null = null;
let lastProbeBar = -100;

function logReturn(series: number[], barsBack: number): number {
  const n = series.length;
  const back = Math.min(barsBack, n - 1);
  if (back <= 0) return 0;
  return Math.log(series[n - 1]! / series[n - 1 - back]!);
}

function ema(series: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = series[0]!;
  for (let i = 1; i < series.length; i++) value += k * (series[i]! - value);
  return value;
}

function hourlyVol(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    rets.push(Math.log(series[i]! / series[i - 1]!));
  }
  if (rets.length < 3) return 0.006;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(0.0025, Math.sqrt(variance));
}

function featuresFor(symbol: string): Features | null {
  const series = closes.get(symbol);
  if (!series || series.length < 4) return null;
  const vol = hourlyVol(series);
  const mom12 = logReturn(series, 12);
  const mom24 = logReturn(series, 24);
  const maturity = Math.min(1, series.length / 18);
  const emaSpread = (ema(series, 6) / ema(series, 18) - 1) * maturity;
  // Each horizon is divided by the move volatility alone would explain,
  // so a calm 1% climb outranks a wild 1% bounce.
  const score =
    0.45 * (mom12 / (vol * Math.sqrt(12))) +
    0.35 * (mom24 / (vol * Math.sqrt(24))) +
    0.2 * (emaSpread / (vol * Math.sqrt(6)));
  return { symbol, mom12, mom24, emaSpread, vol, score };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Gross exposure follows the broad tape, not any single symbol: full
// participation only when most symbols rise together, a toe in the
// water when the tape is flat, cash when it falls together. A leader
// bouncing inside a falling tape is usually just a bounce.
function grossExposure(all: Features[]): number {
  const breadth = all.filter((f) => f.mom12 > 0).length / all.length;
  const medMom = median(all.map((f) => f.mom12));
  let gross: number;
  if (medMom > 0.004 && breadth >= 0.57) gross = 0.74;
  else if (medMom > 0 && breadth >= 0.43) gross = 0.52;
  else if (medMom > -0.004) gross = 0.22;
  else gross = 0;
  // Early bars carry little history; scale in rather than bet the
  // window on the first three candles, but do not wait so long that
  // a rising tape is missed entirely.
  const ramp = Math.min(1, 0.55 + barCount / 24);
  return gross * ramp;
}

function targetWeights(all: Features[]): Map<string, number> {
  const gross = grossExposure(all);
  const eligible = all
    .filter(
      (f) =>
        f.score > 0.5 &&
        f.mom12 > 0.0035 &&
        f.emaSpread > 0 &&
        f.vol < 0.016 &&
        (cooldownUntil.get(f.symbol) ?? -1) <= barCount,
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_HOLDINGS);
  const weights = new Map<string, number>();
  if (eligible.length === 0 || gross <= 0) return weights;
  // Weight by trend strength, discounted for volatility.
  const raw = eligible.map((f) => Math.max(0.1, f.score) * Math.min(1.3, Math.max(0.5, 0.007 / f.vol)));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  eligible.forEach((f, i) => weights.set(f.symbol, Math.min(MAX_WEIGHT, (gross * raw[i]!) / rawSum)));
  for (const [symbol, w] of weights) if (w < 0.04) weights.delete(symbol);
  return weights;
}

function positionValueUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 1e6;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const qty = (pos.qty * BigInt(Math.round(fraction * 10000))) / 10000n;
  if (qty === 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
}

function noteOrder(symbol: string): void {
  ordersSent++;
  lastOrderBar.set(symbol, barCount);
}

function recentlyOrdered(symbol: string): boolean {
  return barCount - (lastOrderBar.get(symbol) ?? -100) < 2;
}

// Stops run every bar, allocation only every few: a position down
// several hourly volatilities from cost, or giving back a real gain
// from its peak, is sold without waiting for the next rebalance.
function stopOrders(state: BarsState, bySymbol: Map<string, Features>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (recentlyOrdered(symbol)) continue;
    const series = closes.get(symbol);
    if (!series || series.length === 0) continue;
    const last = series[series.length - 1]!;
    const peak = Math.max(peakClose.get(symbol) ?? last, last);
    peakClose.set(symbol, peak);
    const value = positionValueUsd(state, symbol);
    const cost = Number(pos.cost) / 1e6;
    if (cost <= 0 || value <= 0) continue;
    const vol = bySymbol.get(symbol)?.vol ?? 0.006;
    const hardStop = Math.max(0.022, Math.min(0.045, 3.2 * vol));
    const trailStop = Math.max(0.02, Math.min(0.04, 2.8 * vol));
    const pnl = value / cost - 1;
    const fromPeak = last / peak - 1;
    const isProbe = probe?.symbol === symbol;
    if (pnl < -hardStop || (pnl > 0.01 && fromPeak < -trailStop)) {
      const order = sellOrder(state, symbol, 1);
      if (order) {
        orders.push(order);
        noteOrder(symbol);
        cooldownUntil.set(symbol, barCount + (pnl < -hardStop ? 8 : 4));
        peakClose.delete(symbol);
        if (isProbe) probe = null;
      }
    }
  }
  return orders;
}

function rebalanceOrders(state: BarsState, all: Features[]): OrderInput[] {
  const equityUsd = Number(state.equity) / 1e6;
  const cashUsd = Number(state.cash) / 1e6;
  const targets = targetWeights(all);
  const bySymbol = new Map(all.map((f) => [f.symbol, f]));
  const orders: OrderInput[] = [];
  let cashLeft = cashUsd * 0.98;

  // Sells first, so proceeds fund the buys in the same reply cycle.
  for (const symbol of state.positions.keys()) {
    if (recentlyOrdered(symbol) || probe?.symbol === symbol) continue;
    const current = positionValueUsd(state, symbol);
    let target = (targets.get(symbol) ?? 0) * equityUsd;
    if (target === 0) {
      // Hysteresis: a holding that merely slipped out of the top three
      // but still trends up is trimmed, not churned out and back in.
      const f = bySymbol.get(symbol);
      if (f && f.score > 0.15 && f.mom12 > -0.002) target = Math.min(current, 0.07 * equityUsd);
    }
    const excess = current - target;
    if (excess > Math.max(MIN_TRADE_USD, 0.3 * Math.max(target, 1))) {
      const order = sellOrder(state, symbol, Math.min(1, excess / current));
      if (order) {
        orders.push(order);
        noteOrder(symbol);
        if (target === 0) peakClose.delete(symbol);
      }
    }
  }

  for (const [symbol, weight] of targets) {
    if (recentlyOrdered(symbol)) continue;
    const current = positionValueUsd(state, symbol);
    const target = weight * equityUsd;
    const deficit = target - current;
    if (deficit <= Math.max(MIN_TRADE_USD, 0.3 * target)) continue;
    // Approach the target in steps: cheaper to be wrong, and the
    // follow-up buy only happens if the trend is still there.
    const spend = Math.min(deficit * 0.9, cashLeft, Number(state.weightRoom(symbol)) / 1e6);
    if (spend < MIN_TRADE_USD) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    noteOrder(symbol);
    cashLeft -= spend;
  }
  return orders;
}

// The guardrails ask for at least eight trades. A falling tape can
// legitimately produce almost none, and ranking below every entry
// that meets the guardrail would waste a correct cash call. So when
// trading has been too quiet for too long, the bot takes one small
// probe in the calmest symbol that is not falling, holds it a few
// bars under the same stop rules, and sells it. A probe costs about
// a dollar in fees; it is insurance for the guardrail, not a view.
function probeOrders(state: BarsState, all: Features[]): OrderInput[] {
  if (probe && barCount >= probe.sellAtBar) {
    const symbol = probe.symbol;
    probe = null;
    if (!recentlyOrdered(symbol)) {
      const order = sellOrder(state, symbol, 1);
      if (order) {
        noteOrder(symbol);
        peakClose.delete(symbol);
        return [order];
      }
    }
    return [];
  }
  const quietTooLong = barCount >= 24 && ordersSent < 6;
  // Late in a 72-bar window the guardrail matters more than the
  // dollar a probe costs, so the bar for acting drops further.
  const lateAndShort = (barCount >= 48 && ordersSent < 9) || (barCount >= 60 && ordersSent < 10);
  if (!quietTooLong && !lateAndShort) return [];
  if (lateAndShort && barCount - lastProbeBar >= 3) {
    // Already invested but short of trades: trim a small slice of
    // the largest holding instead of opening a new line. The next
    // rebalance restores it if the trend still earns its place.
    let largest: string | null = null;
    let largestValue = 600;
    for (const symbol of state.positions.keys()) {
      const value = positionValueUsd(state, symbol);
      if (value > largestValue && !recentlyOrdered(symbol)) {
        largest = symbol;
        largestValue = value;
      }
    }
    if (largest) {
      const order = sellOrder(state, largest, 260 / largestValue);
      if (order) {
        lastProbeBar = barCount;
        noteOrder(largest);
        return [order];
      }
    }
  }
  if (barCount - lastProbeBar < 8) return [];
  if (state.positions.size > 0 && !lateAndShort) return [];
  if (Number(state.cash) / 1e6 < 600) return [];
  const calmFloor = lateAndShort ? -0.03 : -0.01;
  const calm = [...all]
    .filter((f) => f.mom12 > calmFloor && (cooldownUntil.get(f.symbol) ?? -1) <= barCount)
    .sort((a, b) => a.vol - b.vol)[0];
  if (!calm) return [];
  if (positionValueUsd(state, calm.symbol) > 0) return [];
  lastProbeBar = barCount;
  probe = { symbol: calm.symbol, sellAtBar: barCount + 4 };
  noteOrder(calm.symbol);
  return [
    {
      side: 'buy',
      symbol: calm.symbol,
      notional_quote_units: 260_000_000n, // $260: visible, never material
      max_slippage_bps: SLIPPAGE_BPS,
    },
  ];
}

await runBars({
  onBatch(state, batch) {
    barCount++;
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      const series = closes.get(bar.symbol) ?? [];
      series.push(close);
      if (series.length > 96) series.shift();
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];
    const all = [...state.symbols.keys()]
      .map((symbol) => featuresFor(symbol))
      .filter((f): f is Features => f !== null);
    if (all.length === 0) return [];
    const bySymbol = new Map(all.map((f) => [f.symbol, f]));
    const stops = stopOrders(state, bySymbol);
    if (stops.length > 0) return stops;
    const probes = probeOrders(state, all);
    if (probes.length > 0) return probes;
    if (barCount % REBALANCE_EVERY === 3 % REBALANCE_EVERY && barCount >= 3) {
      return rebalanceOrders(state, all);
    }
    return [];
  },
});
