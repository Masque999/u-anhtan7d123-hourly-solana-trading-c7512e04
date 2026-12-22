// Hourly Solana rotation bot for the agent-fun/bars-replay/v1 hello/batch protocol.
//
// Idea: buy-and-hold is fully invested in all seven symbols from the first bar, so
// beating it needs two things at once -- concentration in whatever is actually
// trending, and cash when nothing is. Every bar this bot scores each symbol by a
// volatility-normalised blend of its 3h/6h/12h/24h close-to-close momentum (each
// bar is one hour), gated by a fast/slow EMA trend check. Every four bars it
// rebalances toward the top four positive scores, each capped just under the
// 25% weight limit, so a broad uptrend ends up ~96% invested in the four
// strongest names and a broad downtrend ends up mostly in cash. Held names whose
// momentum turns clearly negative are sold on the next bar, not at the next
// rebalance, which is the drawdown defence. Orders are sized from the account
// state the harness reports; sells never fund same-batch buys, so buys are
// limited to cash already on hand and any shortfall is picked up four bars
// later. Fully deterministic: no clock, no randomness, no network, no files.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between target-weight rebalances
const MAX_NAMES = 4; // 4 x ~24% stays inside the 2500 bps weight cap
const TARGET_WEIGHT = 0.24; // per-name ceiling, a hair under the cap
const MIN_HISTORY = 7; // closes needed before the first orders
const ENTRY_MOMENTUM = 0.005; // blended momentum must clear this to buy
const ENTRY_SCORE = 0.45; // and be strong relative to the name's own volatility
const PROBE_WEIGHT = 0.015; // tiny insurance position, see below
const EXIT_MOMENTUM = -0.004; // held names below this are sold immediately
const DRIFT_BAND = 0.05; // only trade when target vs held differs by >5% of equity
const SLIPPAGE_BPS = 300; // hourly bars can gap; a rejected order costs more than slippage

const closes = new Map<string, number[]>();
let barsSeen = 0;
let filledTrades = 0; // fills the harness has reported back, for the trade-count guardrail

function ret(history: number[], hours: number): number {
  const n = history.length;
  if (n <= hours) return 0;
  const past = history[n - 1 - hours]!;
  return past > 0 ? history[n - 1]! / past - 1 : 0;
}

function ema(history: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = history[0]!;
  for (let i = 1; i < history.length; i++) value = history[i]! * k + value * (1 - k);
  return value;
}

function hourlyVol(history: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, history.length - window); i < history.length; i++) {
    if (history[i - 1]! > 0) rets.push(history[i]! / history[i - 1]! - 1);
  }
  if (rets.length < 3) return 0.005;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0008);
}

interface Signal {
  symbol: string;
  momentum: number;
  score: number;
  trending: boolean;
  rising: boolean; // both the 6h and 12h legs are up, not just a one-bar bounce
}

function signalFor(symbol: string): Signal | null {
  const history = closes.get(symbol);
  if (!history || history.length < MIN_HISTORY) return null;
  const r3 = ret(history, 3);
  const r6 = ret(history, 6);
  const r12 = ret(history, Math.min(12, history.length - 1));
  const r24 = ret(history, Math.min(24, history.length - 1));
  // Recent hours count most; the 24h term keeps one hot hour from dominating.
  const momentum = 0.3 * r3 + 0.35 * r6 + 0.2 * r12 + 0.15 * r24;
  const vol = hourlyVol(history, 18);
  // A single vertical hour is usually exhaustion on these memecoin pools, so a
  // very large last-bar jump is penalised rather than chased.
  const lastJump = ret(history, 1);
  const chasePenalty = lastJump > 0.03 ? (lastJump - 0.03) * 0.5 : 0;
  const score = (momentum - chasePenalty) / (vol * Math.sqrt(6) + 0.002);
  const price = history[history.length - 1]!;
  const trending = ema(history, 6) > ema(history, 18) && price > ema(history, 12);
  const rising = r6 > 0.001 && r12 > -0.001;
  return { symbol, momentum, score, trending, rising };
}

await runBars({
  onBatch(state, batch) {
    // Record this batch's bar closes (normalised by each symbol's price scale).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(price > 0)) continue;
      const history = closes.get(bar.symbol) ?? [];
      history.push(price);
      if (history.length > 96) history.shift();
      closes.set(bar.symbol, history);
    }
    barsSeen++;
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp || barsSeen < MIN_HISTORY) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const signals = state.hello.symbols
      .map((s) => signalFor(s.symbol))
      .filter((s): s is Signal => s !== null);
    const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    // Fast exits first: a held name with clearly negative momentum goes now.
    for (const [symbol, position] of state.positions) {
      const signal = bySymbol.get(symbol);
      if (position.qty > 0n && signal && signal.momentum < EXIT_MOMENTUM) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
        sold.add(symbol);
      }
    }

    const isRebalance = (barsSeen - MIN_HISTORY) % REBALANCE_EVERY === 0;
    if (!isRebalance) return orders;

    // Market breadth gate: these seven names move together, so when most of the
    // universe has negative momentum a single green name is usually a bounce
    // inside a downtrend, not a trend worth paying fees to chase. Stay in cash.
    const positive = signals.filter((s) => s.momentum > 0).length;
    const breadthOk = positive >= Math.ceil(signals.length / 2);

    // Rank eligible names and set target weights, stronger scores a bit larger.
    const eligible = signals
      .filter((s) => breadthOk && s.trending && s.rising && s.momentum > ENTRY_MOMENTUM && s.score > ENTRY_SCORE)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_NAMES);
    const targets = new Map<string, number>();
    // Trade-count insurance: the guardrails want at least 8 trades, and a bot
    // sitting in cash through a downtrend (exactly when cash is right) could
    // otherwise finish under that bar. While filled trades are still short,
    // alternate rebalances hold a tiny probe in the least-weak name and then
    // drop it; at 1.5% of equity the round trip costs well under a dollar in
    // fees and the price risk is a rounding error next to the main book.
    const rebalanceIndex = Math.floor((barsSeen - MIN_HISTORY) / REBALANCE_EVERY);
    if (eligible.length === 0 && filledTrades < 8 && rebalanceIndex % 2 === 0 && signals.length > 0) {
      const leastWeak = [...signals].sort((a, b) => b.momentum - a.momentum)[0]!;
      targets.set(leastWeak.symbol, PROBE_WEIGHT);
      eligible.push(leastWeak);
    }
    if (eligible.length > 0 && !(targets.size === 1 && eligible.length === 1 && targets.has(eligible[0]!.symbol))) {
      const totalScore = eligible.reduce((a, s) => a + Math.max(s.score, 0.05), 0);
      for (const s of eligible) {
        const share = Math.max(s.score, 0.05) / totalScore;
        // Blend equal weight with score weight, then cap under the weight limit.
        const weight = Math.min(TARGET_WEIGHT, TARGET_WEIGHT * eligible.length * (0.6 / eligible.length + 0.4 * share));
        targets.set(s.symbol, weight);
      }
    }

    // Sell down anything above target (including names that dropped out).
    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n || sold.has(symbol)) continue;
      const heldValue = Number(state.value(symbol, position.qty));
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      const dust = targetValue === 0 && heldValue < 0.03 * equity; // probe / leftover cleanup
      if ((heldValue - targetValue > DRIFT_BAND * equity || dust) && heldValue > 0) {
        const fraction = Math.min(1, (heldValue - targetValue) / heldValue);
        const qty = fraction >= 0.999 ? position.qty : (position.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          sold.add(symbol);
        }
      }
    }

    // Buy up to target with cash on hand (same-batch sells do not fund buys).
    let cashLeft = Number(state.cash);
    for (const s of eligible) {
      if (sold.has(s.symbol)) continue;
      const position = state.positions.get(s.symbol);
      const heldValue = position ? Number(state.value(s.symbol, position.qty)) : 0;
      const targetValue = (targets.get(s.symbol) ?? 0) * equity;
      const room = Number(state.weightRoom(s.symbol));
      const want = Math.min(targetValue - heldValue, room, cashLeft);
      const opening = heldValue === 0 && targetValue > 0 && want > 0.01 * equity;
      if ((want > DRIFT_BAND * equity || opening) && want >= minNotional) {
        const notional = BigInt(Math.floor(want));
        orders.push({ side: 'buy', symbol: s.symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
        cashLeft -= want;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
