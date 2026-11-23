// Candidate universe for portfolio suggestions: large, liquid US companies with long
// price histories, spread across all 11 GICS sectors for diversification.
export const UNIVERSE = [
  { ticker: 'AAPL', name: 'Apple Inc.', sector: 'Information Technology' },
  { ticker: 'MSFT', name: 'Microsoft Corp.', sector: 'Information Technology' },
  { ticker: 'NVDA', name: 'NVIDIA Corp.', sector: 'Information Technology' },
  { ticker: 'ORCL', name: 'Oracle Corp.', sector: 'Information Technology' },
  { ticker: 'ADBE', name: 'Adobe Inc.', sector: 'Information Technology' },
  { ticker: 'JNJ', name: 'Johnson & Johnson', sector: 'Health Care' },
  { ticker: 'UNH', name: 'UnitedHealth Group', sector: 'Health Care' },
  { ticker: 'PFE', name: 'Pfizer Inc.', sector: 'Health Care' },
  { ticker: 'MRK', name: 'Merck & Co.', sector: 'Health Care' },
  { ticker: 'ABT', name: 'Abbott Laboratories', sector: 'Health Care' },
  { ticker: 'JPM', name: 'JPMorgan Chase & Co.', sector: 'Financials' },
  { ticker: 'BAC', name: 'Bank of America', sector: 'Financials' },
  { ticker: 'GS', name: 'Goldman Sachs Group', sector: 'Financials' },
  { ticker: 'BRK-B', name: 'Berkshire Hathaway B', sector: 'Financials' },
  { ticker: 'AMZN', name: 'Amazon.com Inc.', sector: 'Consumer Discretionary' },
  { ticker: 'HD', name: 'Home Depot', sector: 'Consumer Discretionary' },
  { ticker: 'MCD', name: "McDonald's Corp.", sector: 'Consumer Discretionary' },
  { ticker: 'NKE', name: 'Nike Inc.', sector: 'Consumer Discretionary' },
  { ticker: 'PG', name: 'Procter & Gamble', sector: 'Consumer Staples' },
  { ticker: 'KO', name: 'Coca-Cola Co.', sector: 'Consumer Staples' },
  { ticker: 'PEP', name: 'PepsiCo Inc.', sector: 'Consumer Staples' },
  { ticker: 'WMT', name: 'Walmart Inc.', sector: 'Consumer Staples' },
  { ticker: 'COST', name: 'Costco Wholesale', sector: 'Consumer Staples' },
  { ticker: 'XOM', name: 'Exxon Mobil', sector: 'Energy' },
  { ticker: 'CVX', name: 'Chevron Corp.', sector: 'Energy' },
  { ticker: 'COP', name: 'ConocoPhillips', sector: 'Energy' },
  { ticker: 'CAT', name: 'Caterpillar Inc.', sector: 'Industrials' },
  { ticker: 'HON', name: 'Honeywell International', sector: 'Industrials' },
  { ticker: 'UPS', name: 'United Parcel Service', sector: 'Industrials' },
  { ticker: 'LMT', name: 'Lockheed Martin', sector: 'Industrials' },
  { ticker: 'GOOGL', name: 'Alphabet Inc. A', sector: 'Communication Services' },
  { ticker: 'DIS', name: 'Walt Disney Co.', sector: 'Communication Services' },
  { ticker: 'VZ', name: 'Verizon Communications', sector: 'Communication Services' },
  { ticker: 'T', name: 'AT&T Inc.', sector: 'Communication Services' },
  { ticker: 'NEE', name: 'NextEra Energy', sector: 'Utilities' },
  { ticker: 'DUK', name: 'Duke Energy', sector: 'Utilities' },
  { ticker: 'SO', name: 'Southern Co.', sector: 'Utilities' },
  { ticker: 'LIN', name: 'Linde plc', sector: 'Materials' },
  { ticker: 'APD', name: 'Air Products & Chemicals', sector: 'Materials' },
  { ticker: 'SHW', name: 'Sherwin-Williams', sector: 'Materials' },
  { ticker: 'PLD', name: 'Prologis Inc.', sector: 'Real Estate' },
  { ticker: 'AMT', name: 'American Tower', sector: 'Real Estate' },
  { ticker: 'O', name: 'Realty Income', sector: 'Real Estate' },
];

// Benchmark tickers are cached like stocks but never enter the suggestion ranking.
export const BENCHMARKS = [
  { ticker: 'SPY', name: 'SPDR S&P 500 ETF Trust', sector: 'Benchmark' },
];

export const findUniverse = (ticker) => UNIVERSE.find((u) => u.ticker === ticker);
export const findBenchmark = (ticker) => BENCHMARKS.find((u) => u.ticker === ticker);
export const isKnownTicker = (ticker) => Boolean(findUniverse(ticker) || findBenchmark(ticker));
