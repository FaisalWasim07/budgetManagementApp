import { get, post, patch, del } from './client';

export function listTransactions({ accountId, month, personId } = {}) {
  const params = new URLSearchParams();
  if (accountId) params.set('accountId', accountId);
  if (month) params.set('month', month);
  if (personId) params.set('personId', personId);
  return get(`/transactions?${params.toString()}`);
}

// Every category used before, per kind, most used first.
export const listCategories = () => get('/transactions/categories');

export const createTransaction = (tx) => post('/transactions', tx);
export const createTransfer = (transfer) => post('/transactions/transfer', transfer);
// The rates actually got on moves from one currency to another, each beside
// the market rate at the time.
export const getRatesGot = (from, to) =>
  get(`/transactions/rates-got?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
export const deleteTransaction = (id) => del(`/transactions/${id}`);

export const updateTransaction = (id, body) => patch(`/transactions/${id}`, body);
