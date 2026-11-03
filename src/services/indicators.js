// Technical Indicator concept. Every function is causal: value[i] depends only on
// inputs[0..i], so backtests never see future data. Warm-up positions are null.

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

export function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let prev = 0;
  for (let i = 0; i < n; i++) prev += values[i];
  prev /= n;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

// Wilder's RSI.
export function rsi(values, n = 14) {
  const out = new Array(values.length).fill(null);
  if (values.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  const val = () => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[n] = val();
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = val();
  }
  return out;
}

export function macd(values, fast = 12, slow = 26, signalN = 9) {
  const ef = ema(values, fast);
  const es = ema(values, slow);
  const line = values.map((_, i) => (ef[i] != null && es[i] != null ? ef[i] - es[i] : null));
  const start = slow - 1;
  const signal = new Array(values.length).fill(null);
  if (values.length > start) {
    const sig = ema(line.slice(start), signalN);
    for (let i = 0; i < sig.length; i++) signal[start + i] = sig[i];
  }
  const hist = line.map((m, i) => (m != null && signal[i] != null ? m - signal[i] : null));
  return { macd: line, signal, hist };
}

export function bollinger(values, n = 20, k = 2) {
  const mid = sma(values, n);
  const upper = new Array(values.length).fill(null);
  const lower = new Array(values.length).fill(null);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    sumSq += values[i] * values[i];
    if (i >= n) {
      sum -= values[i - n];
      sumSq -= values[i - n] * values[i - n];
    }
    if (i >= n - 1) {
      const mean = sum / n;
      const sd = Math.sqrt(Math.max(sumSq / n - mean * mean, 0));
      upper[i] = mean + k * sd;
      lower[i] = mean - k * sd;
    }
  }
  return { mid, upper, lower };
}

// Interpret the latest value of each indicator as BUY / SELL / HOLD (or NO_DATA during warm-up).
export const INDICATORS = {
  SMA: {
    label: 'SMA 50/200',
    compute: (c, p = { fast: 50, slow: 200 }) => ({ fast: sma(c, p.fast), slow: sma(c, p.slow) }),
    signal: (v, i) => (v.fast[i] == null || v.slow[i] == null ? 'NO_DATA' : v.fast[i] > v.slow[i] ? 'BUY' : 'SELL'),
  },
  EMA: {
    label: 'Price vs EMA 20',
    compute: (c, p = { n: 20 }) => ({ ema: ema(c, p.n), close: c }),
    signal: (v, i) => (v.ema[i] == null ? 'NO_DATA' : v.close[i] > v.ema[i] ? 'BUY' : 'SELL'),
  },
  RSI: {
    label: 'RSI 14',
    compute: (c, p = { n: 14 }) => ({ rsi: rsi(c, p.n) }),
    signal: (v, i) => (v.rsi[i] == null ? 'NO_DATA' : v.rsi[i] < 30 ? 'BUY' : v.rsi[i] > 70 ? 'SELL' : 'HOLD'),
  },
  MACD: {
    label: 'MACD 12/26/9',
    compute: (c) => macd(c),
    signal: (v, i) => (v.signal[i] == null ? 'NO_DATA' : v.macd[i] > v.signal[i] ? 'BUY' : 'SELL'),
  },
  BOLLINGER: {
    label: 'Bollinger 20/2',
    compute: (c) => ({ ...bollinger(c), close: c }),
    signal: (v, i) =>
      v.lower[i] == null ? 'NO_DATA' : v.close[i] < v.lower[i] ? 'BUY' : v.close[i] > v.upper[i] ? 'SELL' : 'HOLD',
  },
};

// getSignal(date) from Report #1: signal on the last bar at or before `date`, or NO_DATA.
export function signalAt(type, bars, date) {
  const ind = INDICATORS[type];
  if (!ind) throw new Error(`Unknown indicator ${type}`);
  let i = bars.length - 1;
  while (i >= 0 && bars[i].date > date) i--;
  if (i < 0) return 'NO_DATA';
  return ind.signal(ind.compute(bars.map((b) => b.close)), i);
}
