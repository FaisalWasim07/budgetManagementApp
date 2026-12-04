// What each kind of entry is called, and which way it moves a balance.
//
// Three lists (Home's latest, Activity, an account's own page) each kept their
// own copy of this, which was fine while there were four kinds. A balance
// correction makes six, and six copies of the same table drift.

export const KIND_LABEL = {
  income: 'Income',
  expense: 'Expense',
  transfer_in: 'Transfer in',
  transfer_out: 'Transfer out',
  correction_in: 'Balance correction',
  correction_out: 'Balance correction',
};

// The difference found when an account was checked against the bank. It moves
// the balance and is neither earned nor spent.
export const isCorrection = (kind) => kind === 'correction_in' || kind === 'correction_out';

export const isCredit = (kind) =>
  kind === 'income' || kind === 'transfer_in' || kind === 'correction_in';

export const isMove = (kind) => kind === 'transfer_in' || kind === 'transfer_out';
