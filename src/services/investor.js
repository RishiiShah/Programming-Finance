// Investor concept: identity + risk tolerance; separate investors enable basket aggregation.
import { q } from '../db.js';
import { AppError, log } from '../util.js';

const LEVELS = ['LOW', 'MEDIUM', 'HIGH'];

function checkLevel(level) {
  if (!LEVELS.includes(level)) throw new AppError('riskTolerance must be LOW, MEDIUM or HIGH');
}

export function register(name, riskTolerance = 'MEDIUM') {
  const clean = String(name || '').trim();
  if (!clean) throw new AppError('Investor name is required');
  checkLevel(riskTolerance);
  const { lastInsertRowid } = q.run('INSERT INTO investor (name, risk_tolerance) VALUES (?, ?)', clean, riskTolerance);
  const inv = getInvestor(Number(lastInsertRowid));
  log(`UC-1 Registered investor #${inv.investor_id} "${inv.name}" with ${riskTolerance} risk tolerance`);
  return inv;
}

export function updateRiskTolerance(investorId, level) {
  checkLevel(level);
  getInvestor(investorId);
  q.run('UPDATE investor SET risk_tolerance = ? WHERE investor_id = ?', level, investorId);
  log(`Investor #${investorId} risk tolerance changed to ${level}`);
  return getInvestor(investorId);
}

export function getInvestor(investorId) {
  const inv = q.get('SELECT * FROM investor WHERE investor_id = ?', investorId);
  if (!inv) throw new AppError(`Investor ${investorId} not found`, 404, 'NOT_FOUND');
  return inv;
}

export const listInvestors = () => q.all('SELECT * FROM investor ORDER BY investor_id');
