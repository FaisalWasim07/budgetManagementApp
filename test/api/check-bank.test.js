// Does this match my bank?
//
// The figure the bank shows is checked against what bayt has. If they agree
// the account is marked checked and nothing else changes. If they do not, the
// difference becomes one correction entry, dated the day of the check, that
// moves the balance and nothing else: it is not spending, not income, and the
// month's totals do not see it. It can be undone, and undoing it undoes the
// check. A card is checked by what is owed. A view-only member cannot correct.
const { client, results, unique } = require('../support/client');

const { check, report } = results();
const u = unique();

const now = new Date();
const THIS_MONTH = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const TODAY = `${THIS_MONTH}-${String(now.getUTCDate()).padStart(2, '0')}`;

(async () => {
  const me = client();
  await me.post('/api/auth/signup', { username: `checkbank_${u}`, password: 'checkbankpass123' });
  const household = await me.post('/api/households', { name: 'Check Home', people: ['Faisal'] });
  me.use(household.data.id);

  const main = (await me.get('/api/accounts')).data[0];
  const make = async (name, type, opening) =>
    (
      await me.post('/api/accounts', {
        person_id: main.person_id,
        name,
        currency: 'AED',
        type,
        opening_balance: opening,
      })
    ).data;
  const bills = await make('Bills', 'current', 5000);
  const card = await make('Card', 'credit', 0);
  await me.post('/api/transactions', { account_id: bills.id, month: THIS_MONTH, kind: 'expense', amount: 200, category: 'Groceries' });
  await me.post('/api/transactions', { account_id: card.id, month: THIS_MONTH, kind: 'expense', amount: 1500, category: 'Shopping' });

  const summary = async () => (await me.get(`/api/summary/${THIS_MONTH}`)).data;
  const accountIn = (s, id) => s.persons.flatMap((p) => p.accounts).find((a) => a.id === id);
  const before = await summary();
  const spentBefore = before.household?.expenses ?? before.totals?.expenses;
  check('bayt has 4,800 in Bills before the check', accountIn(before, bills.id)?.balance === 4800,
    accountIn(before, bills.id)?.balance);
  check('and nobody has checked it yet', accountIn(before, bills.id)?.checkedOn == null);

  // --- it matches ---------------------------------------------------------
  const agree = await me.post(`/api/accounts/${bills.id}/check`, { bank_balance: 4800, month: THIS_MONTH, date: TODAY });
  check('a figure that matches says so', agree.status === 200 && agree.data.matched === true, JSON.stringify(agree.data));
  check('and writes nothing', agree.data.entry == null);
  const afterAgree = await summary();
  check('the account remembers the day it was checked', accountIn(afterAgree, bills.id)?.checkedOn === TODAY,
    accountIn(afterAgree, bills.id)?.checkedOn);
  check('and its balance has not moved', accountIn(afterAgree, bills.id)?.balance === 4800);

  // --- the bank has less --------------------------------------------------
  const less = await me.post(`/api/accounts/${bills.id}/check`, { bank_balance: 4735.5, month: THIS_MONTH, date: TODAY });
  check('a figure that does not match writes a correction', less.status === 201 && less.data.matched === false,
    JSON.stringify(less.data));
  check('of the difference, going out', less.data.entry?.kind === 'correction_out' && less.data.entry?.amount === 64.5
    && less.data.difference === -64.5, JSON.stringify(less.data.entry));
  check('dated the day of the check, and named for what it is',
    less.data.entry?.entry_date === TODAY && less.data.entry?.description === 'Balance correction');
  const afterLess = await summary();
  check('the balance now matches the bank', accountIn(afterLess, bills.id)?.balance === 4735.5,
    accountIn(afterLess, bills.id)?.balance);
  const spentAfter = afterLess.household?.expenses ?? afterLess.totals?.expenses;
  check('and the month’s spending does not count it', spentAfter === spentBefore, `${spentBefore} -> ${spentAfter}`);
  check('nor does the account’s own spending', accountIn(afterLess, bills.id)?.activity?.expense === 200,
    JSON.stringify(accountIn(afterLess, bills.id)?.activity));
  const listed = (await me.get(`/api/transactions?month=${THIS_MONTH}&accountId=${bills.id}`)).data;
  check('it is in the account’s activity, where it can be seen', listed.some((t) => t.kind === 'correction_out'));

  const edit = await me.patch(`/api/transactions/${less.data.entry.id}`, { amount: 10 });
  check('a correction cannot be edited into something else', edit.status === 400, String(edit.status));

  // --- undo ---------------------------------------------------------------
  const undo = await me.del(`/api/transactions/${less.data.entry.id}`);
  const afterUndo = await summary();
  check('undoing it puts the balance back', undo.status === 204 && accountIn(afterUndo, bills.id)?.balance === 4800,
    accountIn(afterUndo, bills.id)?.balance);
  check('and the account no longer says it was checked that day', accountIn(afterUndo, bills.id)?.checkedOn == null,
    accountIn(afterUndo, bills.id)?.checkedOn);

  // --- the bank has more --------------------------------------------------
  const more = await me.post(`/api/accounts/${bills.id}/check`, { bank_balance: 4900, month: THIS_MONTH, date: TODAY });
  check('a bank with more writes a correction coming in', more.data.entry?.kind === 'correction_in' && more.data.entry?.amount === 100,
    JSON.stringify(more.data.entry));
  const afterMore = await summary();
  const incomeAfter = afterMore.household?.income ?? afterMore.totals?.income;
  const incomeBefore = before.household?.income ?? before.totals?.income;
  check('which is not income either', incomeAfter === incomeBefore, `${incomeBefore} -> ${incomeAfter}`);
  check('and the balance matches', accountIn(afterMore, bills.id)?.balance === 4900);

  // --- a card, by what is owed ---------------------------------------------
  // The card owes 1,500 by bayt's count; the bank says 1,520 is owed, which
  // the dialog sends as a balance of -1,520.
  const owed = await me.post(`/api/accounts/${card.id}/check`, { bank_balance: -1520, month: THIS_MONTH, date: TODAY });
  check('a card owing more than bayt thought is corrected outward',
    owed.data.entry?.kind === 'correction_out' && owed.data.entry?.amount === 20, JSON.stringify(owed.data));
  const afterCard = await summary();
  check('and now owes what the bank says', accountIn(afterCard, card.id)?.balance === -1520,
    accountIn(afterCard, card.id)?.balance);

  // --- asked properly -------------------------------------------------------
  const junk = await me.post(`/api/accounts/${bills.id}/check`, { bank_balance: 'lots' });
  check('a figure that is not a number is refused', junk.status === 400, String(junk.status));

  const invite = await me.post(`/api/households/${household.data.id}/invites`, { role: 'viewer' });
  const guest = client();
  await guest.post('/api/auth/signup', { username: `checkbank_v_${u}`, password: 'checkbankpass123' });
  await guest.post('/api/households/accept', { code: invite.data.code });
  guest.use(household.data.id);
  const guestChecks = await guest.post(`/api/accounts/${bills.id}/check`, { bank_balance: 1 });
  check('a view-only member cannot correct an account',
    guestChecks.status === 403 && guestChecks.data.code === 'VIEW_ONLY', JSON.stringify(guestChecks.data));

  const other = client();
  await other.post('/api/auth/signup', { username: `checkbank_other_${u}`, password: 'checkbankpass123' });
  const theirs = await other.post('/api/households', { name: 'Other', people: ['Sam'] });
  other.use(theirs.data.id);
  const across = await other.post(`/api/accounts/${bills.id}/check`, { bank_balance: 1 });
  check('another household cannot check this account', across.status === 404, String(across.status));

  const { failed } = report('Checking against the bank');
  process.exit(failed ? 1 : 0);
})();
