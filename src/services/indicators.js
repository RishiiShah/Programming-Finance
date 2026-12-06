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
  const val = () => (loss === 0 ? gain === 0 ? 50 : 100 : 100 - 100 / (1 + gain / loss));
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

// ---------------------------------------------------------------------------
// Report #2 trader indicators. Every function is causal and leaves warm-up
// positions null, so the composite score and the Research page never look ahead.
// ---------------------------------------------------------------------------

export function trueRange(bars) {
  const out = new Array(bars.length).fill(null);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (i === 0) out[i] = b.high - b.low;
    else {
      const prev = bars[i - 1].close;
      out[i] = Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev));
    }
  }
  return out;
}

// Wilder smoothed average true range.
export function atr(bars, n = 14) {
  const out = new Array(bars.length).fill(null);
  if (bars.length < n) return out;
  const tr = trueRange(bars);
  let v = 0;
  for (let i = 0; i < n; i++) v += tr[i];
  v /= n;
  out[n - 1] = v;
  for (let i = n; i < bars.length; i++) {
    v = (v * (n - 1) + tr[i]) / n;
    out[i] = v;
  }
  return out;
}

// Wilder ADX with +DI / -DI. First ADX needs 2n bars because DI needs n bars to smooth.
export function adx(bars, n = 14) {
  const len = bars.length;
  const plusDI = new Array(len).fill(null);
  const minusDI = new Array(len).fill(null);
  const adxLine = new Array(len).fill(null);
  if (len < 2 * n) return { adx: adxLine, plusDI, minusDI };

  const plusDM = new Array(len).fill(0);
  const minusDM = new Array(len).fill(0);
  const tr = trueRange(bars);
  for (let i = 1; i < len; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
  }

  let sp = 0;
  let sm = 0;
  let st = 0;
  for (let i = 1; i <= n; i++) {
    sp += plusDM[i];
    sm += minusDM[i];
    st += tr[i];
  }
  const record = (i) => {
    const p = st > 0 ? (100 * sp) / st : 0;
    const m = st > 0 ? (100 * sm) / st : 0;
    plusDI[i] = p;
    minusDI[i] = m;
    return p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0;
  };
  const dx = new Array(len).fill(null);
  dx[n] = record(n);
  for (let i = n + 1; i < len; i++) {
    sp = sp - sp / n + plusDM[i];
    sm = sm - sm / n + minusDM[i];
    st = st - st / n + tr[i];
    dx[i] = record(i);
  }

  let sum = 0;
  for (let i = n; i < 2 * n; i++) sum += dx[i] ?? 0;
  let prev = sum / n;
  adxLine[2 * n - 1] = prev;
  for (let i = 2 * n; i < len; i++) {
    prev = (prev * (n - 1) + (dx[i] ?? 0)) / n;
    adxLine[i] = prev;
  }
  return { adx: adxLine, plusDI, minusDI };
}

// Stochastic oscillator: %K then a simple moving average for %D.
export function stochastic(bars, k = 14, d = 3) {
  const len = bars.length;
  const kLine = new Array(len).fill(null);
  const dLine = new Array(len).fill(null);
  for (let i = k - 1; i < len; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - k + 1; j <= i; j++) {
      hi = Math.max(hi, bars[j].high);
      lo = Math.min(lo, bars[j].low);
    }
    kLine[i] = hi === lo ? 50 : ((bars[i].close - lo) / (hi - lo)) * 100;
  }
  for (let i = k - 1 + d - 1; i < len; i++) {
    let s = 0;
    for (let j = i - d + 1; j <= i; j++) s += kLine[j];
    dLine[i] = s / d;
  }
  return { k: kLine, d: dLine };
}

// On-balance volume: cumulative volume signed by the close-to-close direction.
export function obv(bars) {
  const out = new Array(bars.length).fill(0);
  for (let i = 1; i < bars.length; i++) {
    const dir = Math.sign(bars[i].close - bars[i - 1].close);
    out[i] = out[i - 1] + dir * (bars[i].volume || 0);
  }
  return out;
}

export function roc(values, n = 20) {
  const out = new Array(values.length).fill(null);
  for (let i = n; i < values.length; i++) {
    if (values[i - n]) out[i] = (values[i] / values[i - n] - 1) * 100;
  }
  return out;
}

// Rolling volume-weighted average price using the typical price (H + L + C) / 3.
export function vwap(bars, n = 20) {
  const out = new Array(bars.length).fill(null);
  for (let i = n - 1; i < bars.length; i++) {
    let pv = 0;
    let vol = 0;
    for (let j = i - n + 1; j <= i; j++) {
      const b = bars[j];
      const typical = (b.high + b.low + b.close) / 3;
      pv += typical * (b.volume || 0);
      vol += b.volume || 0;
    }
    out[i] = vol > 0 ? pv / vol : null;
  }
  return out;
}

export function donchian(bars, n = 20) {
  const high = new Array(bars.length).fill(null);
  const low = new Array(bars.length).fill(null);
  for (let i = n - 1; i < bars.length; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - n + 1; j <= i; j++) {
      hi = Math.max(hi, bars[j].high);
      lo = Math.min(lo, bars[j].low);
    }
    high[i] = hi;
    low[i] = lo;
  }
  return { high, low };
}

// Rolling annualized standard deviation of daily log returns.
export function realizedVol(values, n = 20) {
  const out = new Array(values.length).fill(null);
  if (values.length <= n) return out;
  const rets = new Array(values.length).fill(null);
  for (let i = 1; i < values.length; i++) rets[i] = Math.log(values[i] / values[i - 1]);
  for (let i = n; i < values.length; i++) {
    let m = 0;
    for (let j = i - n + 1; j <= i; j++) m += rets[j];
    m /= n;
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (rets[j] - m) ** 2;
    out[i] = Math.sqrt(v / (n - 1)) * Math.sqrt(252);
  }
  return out;
}

// Interpret the latest value of each indicator as BUY / SELL / HOLD (or NO_DATA during warm-up).
export const INDICATORS = {
  SMA: {
    label: 'SMA 50/200',
    compute: (c, p = { fast: 50, slow: 200 }) => ({ fast: sma(c, p.fast), slow: sma(c, p.slow) }),
    signal: (v, i) => (v.fast[i] == null || v.slow[i] == null ? 'NO_DATA' : v.fast[i] > v.slow[i] ? 'BUY' : 'SELL'),
  },
  SMA_21_51: {
    label: 'SMA 21/51',
    compute: (c, p = { fast: 21, slow: 51 }) => ({ fast: sma(c, p.fast), slow: sma(c, p.slow) }),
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
  RSI21: {
    label: 'RSI 21',
    compute: (c, p = { n: 21 }) => ({ rsi: rsi(c, p.n) }),
    signal: (v, i) => (v.rsi[i] == null ? 'NO_DATA' : v.rsi[i] < 35 ? 'BUY' : v.rsi[i] > 65 ? 'SELL' : 'HOLD'),
  },
  RSI51: {
    label: 'RSI 51 momentum',
    compute: (c, p = { n: 51 }) => ({ rsi: rsi(c, p.n) }),
    signal: (v, i) => (v.rsi[i] == null ? 'NO_DATA' : v.rsi[i] > 55 ? 'BUY' : v.rsi[i] < 45 ? 'SELL' : 'HOLD'),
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
