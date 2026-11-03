// Shared fixtures: fresh in-memory DB, investors, portfolios and quotes per test.
import { initDb } from '../../src/db.js';
import { register } from '../../src/services/investor.js';
import { createPortfolio } from '../../src/services/portfolio.js';
import { setQuote, saveHistory, syntheticHistory } from '../../src/services/stock.js';
import { stockConfig } from '../../src/services/stock.js';

export function freshDb() {
  stockConfig.source = 'synthetic';
  initDb(':memory:');
}

export function makePortfolio(cash = 1000, name = 'Alice', risk = 'MEDIUM', horizonYears = 1) {
  const inv = register(name, risk);
  return createPortfolio({ investorId: inv.investor_id, cash, horizonYears });
}

export function withQuote(ticker, price, at = new Date()) {
  saveHistory(ticker, syntheticHistory(ticker, { years: 2 }), 'synthetic');
  setQuote(ticker, price, at);
}
