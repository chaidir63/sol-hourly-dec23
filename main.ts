// Cash-Default Top-3 Momentum: 6-bar rebalance, EMA16 gate.
// Erasable TypeScript only (no enums/namespaces/parameter properties).

import { runBars } from './vendor/makefun-bars.ts';

// ---- helpers ---------------------------------------------------------------

// Natural log with tiny floor to avoid NaN.
function safeLn(x: number): number {
  return Math.log(x > 1e-15 ? x : 1e-15);
}

// Stdev of a number array.
function stdev(arr: number[]): number {
  if (arr.length < 2) return 0.002;
  const m = arr.reduce((s, v) => s + v, 0) / arr.length;
  const var_ = arr.reduce((s, v) => s + (v - m) ** 2, 0) / arr.length;
  const sd = Math.sqrt(var_);
  return sd < 0.002 ? 0.002 : sd;
}

// EMA16 update: k = 2/(1+16) = 2/17.
function ema16Update(ema: number | null, price: number): number {
  return ema === null ? price : ema + (2 / 17) * (price - ema);
}

// Close history per symbol: raw closes and precomputed prices.
interface Closes {
  raw: bigint[];  // BigInt close values
  prices: number[]; // raw[i] / 10^scale
}

const histories = new Map<string, Closes>();

// ---- main ------------------------------------------------------------------

await runBars({
  onBatch(state, _batch) {
    const orders: any[] = [];

    // Skip trading during warm-up.
    if (state.warmingUp) return orders;

    // Rebalance only every 4 bars.
    if (state.seq % 4 !== 0) return orders;

    const caps = state.hello.caps;
    const fees = state.hello.fees;
    const equity = state.equity;
    const maxOrders = caps.max_orders_per_bar;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const symbols = state.symbols;

    // Build/refresh close history for every symbol.
    for (const sym of symbols.keys()) {
      const hi = symbols.get(sym)!;
      const bar = state.latest.get(sym);
      if (bar === undefined) continue;
      let hist = histories.get(sym);
      if (hist === undefined) {
        hist = { raw: [], prices: [] };
        histories.set(sym, hist);
      }
      // Avoid duplicating the latest bar (already updated by applyBatch).
      if (hist.raw.length === 0 || hist.raw[hist.raw.length - 1] !== BigInt(bar.c)) {
        hist.raw.push(BigInt(bar.c));
        hist.prices.push(Number(BigInt(bar.c)) / (10 ** hi.price_scale));
      }
    }

    // ---- opening probe (6 <= n < 14 closes) ----
    // Place equal-weight opening probes for symbols with positive
    // 5-bar momentum when we have at least 6 closes but fewer than 14.
    // Target about 40% of equity spread equally across eligible symbols.
    const probeSymbols: string[] = [];
    for (const sym of symbols.keys()) {
      const hist = histories.get(sym);
      if (hist === undefined) continue;
      const n = hist.raw.length;
      if (n < 6 || n >= 14) continue; // need 6-13 closes
      const unit = 10 ** symbols.get(sym)!.price_scale;
      const c1 = hist.prices[n - 1];
      const c6 = hist.prices[n - 6];
      if (c6 <= 0) continue;
      if (safeLn(c1 / c6) <= 0) continue; // not positive 5-bar momentum
      probeSymbols.push(sym);
    }

    if (probeSymbols.length > 0) {
      // Only do probe if no scored candidates (full scoring needs >= 14).
      const scoreCands: { symbol: string; score: number }[] = [];
      for (const sym of symbols.keys()) {
        const hist = histories.get(sym);
        if (hist === undefined || hist.raw.length < 14) continue;
        const prices = hist.prices;
        // Compute EMA16 over all closes.
        let ema: number | null = null;
        for (let i = 0; i < prices.length; i++) {
          ema = ema16Update(ema, prices[i]);
        }
        // Gate: close above EMA16.
        if (prices[prices.length - 1] <= ema!) continue;
        // Momentum: 0.5*ln(c[-1]/c[-6]) + 0.5*ln(c[-1]/c[-13]).
        const c1 = prices[prices.length - 1];
        const c6 = prices[prices.length - 6];
        const c13 = prices[prices.length - 13];
        const mom = 0.5 * safeLn(c1 / c6) + 0.5 * safeLn(c1 / c13);
        // Volatility: stdev of last 12 log returns.
        const lr: number[] = [];
        for (let i = 1; i <= 12 && i < prices.length; i++) {
          lr.push(safeLn(prices[prices.length - i] / prices[prices.length - i - 1]));
        }
        const vol = stdev(lr);
        scoreCands.push({ symbol: sym, score: mom / vol });
      }
      scoreCands.sort((a, b) => b.score - a.score);
      if (scoreCands.length === 0) {
        // Opening probe: ~40% equity equally across probe symbols.
        const perSymbol = (equity * 40n) / (100n * BigInt(probeSymbols.length));
        for (const sym of probeSymbols) {
          const room = state.weightRoom(sym);
          const spend = perSymbol < room ? perSymbol : room;
          if (spend < minNotional) continue;
          if (spend > state.cash) continue;
          orders.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: spend,
            max_slippage_bps: 200,
          });
        }
        return orders;
      }
    }

    // ---- full scoring (>= 14 closes) ----
    const scoreCands: { symbol: string; score: number }[] = [];
    for (const sym of symbols.keys()) {
      const hist = histories.get(sym);
      if (hist === undefined || hist.raw.length < 14) continue;
      const prices = hist.prices;
      // EMA16 over all closes.
      let ema: number | null = null;
      for (let i = 0; i < prices.length; i++) {
        ema = ema16Update(ema, prices[i]);
      }
      // Gate: close above EMA16.
      if (prices[prices.length - 1] <= ema!) continue;
      // Momentum: 0.5*ln(c[-1]/c[-6]) + 0.5*ln(c[-1]/c[-13]).
      const c1 = prices[prices.length - 1];
      const c6 = prices[prices.length - 6];
      const c13 = prices[prices.length - 13];
      const mom = 0.5 * safeLn(c1 / c6) + 0.5 * safeLn(c1 / c13);
      // Volatility: stdev of last 12 log returns, floored at 0.002.
      const lr: number[] = [];
      for (let i = 1; i <= 12 && i < prices.length; i++) {
        lr.push(safeLn(prices[prices.length - i] / prices[prices.length - i - 1]));
      }
      const vol = stdev(lr);
      scoreCands.push({ symbol: sym, score: mom / vol });
    }
    scoreCands.sort((a, b) => b.score - a.score);

    if (scoreCands.length === 0) return orders;

    // ---- market trend ----
    // Mean over scored symbols of ln(c[-1]/c[-13]).
    let trendSum = 0;
    for (const c of scoreCands) {
      const hist = histories.get(c.symbol)!;
      const prices = hist.prices;
      const c1 = prices[prices.length - 1];
      const c13 = prices[prices.length - 13];
      trendSum += safeLn(c1 / c13);
    }
    const trendMean = trendSum / scoreCands.length;

    // Exposure: clamp(0.45 + 3.0 * trend, 0.10, 0.85).
    let exposure = 0.45 + 3.0 * trendMean;
    if (exposure < 0.10) exposure = 0.10;
    if (exposure > 0.85) exposure = 0.85;

    // ---- top-3 targets ----
    // Top 3 symbols with score > 0, each at exposure/3 of equity.
    // Never above 0.24 equity per symbol.
    const targets: string[] = [];
    for (const c of scoreCands) {
      if (c.score <= 0) break;
      targets.push(c.symbol);
      if (targets.length >= 3) break;
    }

    if (targets.length === 0) return orders;

    const targetPerSymbol = (equity * BigInt(Math.round(exposure * 10000 / 3))) / 10000n;
    const maxEqPerSymbol = (equity * 24n) / 100n;
    const actualTarget = targetPerSymbol < maxEqPerSymbol ? targetPerSymbol : maxEqPerSymbol;
    const onePct = (equity * 1n) / 100n;
    const targetSet = new Set(targets);

    // ---- sells first ----
    // 1. Full position for any held symbol not in targets.
    // 2. Trim target whose value exceeds target by more than 1% of equity.
    const sells: unknown[] = [];

    for (const [sym, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      if (targetSet.has(sym)) continue;
      sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 200 });
    }

    for (const sym of targets) {
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty === 0n) continue;
      const val = state.value(sym, pos.qty);
      if (val > actualTarget + onePct) {
        const excess = val - actualTarget;
        // Sell proportional qty: excess / val fraction.
        const sellFrac = Number(excess) / Number(val);
        const sellQty = (pos.qty * BigInt(Math.round(sellFrac * 100))) / 100n;
        if (sellQty > 0n) {
          sells.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: 200 });
        }
      }
    }

    // ---- buys ----
    // For each target whose value is below target by more than 2% of equity
    // (or not held), buy the shortfall, capped by weightRoom, by 98% of
    // current cash shared across buys, skip below max(min_notional, equity/200).
    // Pool-impact guard: if impactBps > 80, halve once; if still > 80, skip.
    const buys: unknown[] = [];
    let cashUsed = 0n;
    const cashCap = (state.cash * 98n) / 100n;
    const eq200 = equity / 200n;
    const buyMin = minNotional > eq200 ? minNotional : eq200;

    for (const sym of targets) {
      const pos = state.positions.get(sym);
      const val = pos === undefined ? 0n : state.value(sym, pos.qty);
      const shortfall = actualTarget - val;
      if (shortfall <= onePct) continue;
      if (shortfall < buyMin) continue;

      // Weight room cap.
      let amount = state.weightRoom(sym);
      if (amount > shortfall) amount = shortfall;
      if (amount <= 0n) continue;

      // 98% cash cap shared across buys.
      if (cashUsed + amount > cashCap) {
        amount = cashCap > cashUsed ? cashCap - cashUsed : 0n;
        if (amount <= 0n) continue;
      }

      // Pool-impact guard: halve once, skip if still > 120.
      let impact = state.impactBps(sym, amount);
      if (impact !== null && impact > 120n) {
        amount = amount / 2n;
        const impact2 = state.impactBps(sym, amount);
        if (impact2 !== null && impact2 > 120n) continue;
      }

      if (amount < buyMin) continue;

      buys.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: 200 });
      cashUsed += amount;
    }

    // Sells first, then buys, truncated to max orders.
    const all = [...sells, ...buys].slice(0, maxOrders);
    return all;
  },
});
