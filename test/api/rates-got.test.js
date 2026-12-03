// The rate you actually got on a move between currencies, beside the market.
//
// A move between currencies remembers the market rate at the moment it was
// made, on its arriving leg. The rates-got list reads that back for one pair,
// most recent first. A move from before the market rate was kept borrows the
// rate recorded for its month, and says so; a month with nothing recorded gets
// no comparison at all rather than today's rate dressed up as then.
//
// The market rate comes from the shared rate cache, which a test run cannot
// fill from the internet, so it is written directly — as the rates suite does
// for past months.
const { Client } = require('pg');
const { client, results, unique } = require('../support/client');

const { check, report } = results();
const u = unique();

const now = new Date();
const THIS_MONTH = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const shift = (month, delta) => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const LAST_MONTH = shift(THIS_MONTH, -1);
const TWO_BACK = shift(THIS_MONTH, -2);
const near = (a, b) => a != null && Math.abs(a - b) < 1e-6;

async function withDatabase(run) {
  const db = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await db.connect();
  try {
    return await run(db);
  } finally {
    await db.end();
  }
}

(async () => {
  const me = client();
  await me.post('/api/auth/signup', { username: `ratesgot_${u}`, password: 'ratesgotpass123' });
  const household = await me.post('/api/households', { name: 'Rates Got Home', people: ['Faisal'] });
  const householdId = household.data.id;
  me.use(householdId);

  const main = (await me.get('/api/accounts')).data[0];
  const account = async (name, currency, opening = 0) =>
    (
      await me.post('/api/accounts', {
        person_id: main.person_id,
        name,
        currency,
        type: 'current',
        opening_balance: opening,
      })
    ).data;
  const bills = await account('Bills', 'AED', 50000);
  const home = await account('Home PKR', 'PKR');
  const savings = await account('Savings', 'AED');

  // 1 PKR = 0.0125 AED today, so the market gives 80 rupees a dirham.
  await withDatabase((db) =>
    db.query(
      `INSERT INTO exchange_rates (base_currency, target_currency, rate, fetched_at)
       VALUES ('PKR', 'AED', 0.0125, $1)
       ON CONFLICT (base_currency, target_currency) DO UPDATE SET rate = excluded.rate, fetched_at = excluded.fetched_at`,
      [new Date().toISOString()]
    )
  );

  const move = (month, amount, toAmount) =>
    me.post('/api/transactions/transfer', {
      from_account_id: bills.id,
      to_account_id: home.id,
      month,
      amount,
      to_amount: toAmount,
    });

  // --- a move keeps the market rate of its moment -----------------------------
  const today = await move(THIS_MONTH, 1000, 78000);
  check('a move between currencies goes through', today.status === 201, JSON.stringify(today.data));
  const arriving = today.data.find?.((r) => r.kind === 'transfer_in');
  const leaving = today.data.find?.((r) => r.kind === 'transfer_out');
  check('its arriving leg remembers the market rate then', near(arriving?.market_rate, 80), arriving?.market_rate);
  check('the leaving leg does not carry one', leaving?.market_rate == null, leaving?.market_rate);

  const same = await me.post('/api/transactions/transfer', {
    from_account_id: bills.id,
    to_account_id: savings.id,
    month: THIS_MONTH,
    amount: 500,
  });
  check('a move in one currency has no market rate',
    same.data.every?.((r) => r.market_rate == null), JSON.stringify(same.data));

  // --- older moves, kept before the market rate was ---------------------------
  const before = await move(LAST_MONTH, 1000, 77500);
  const older = await move(TWO_BACK, 500, 39000);
  const oldIds = [...before.data, ...older.data].map((r) => r.id);
  await withDatabase(async (db) => {
    await db.query('UPDATE transactions SET market_rate = NULL WHERE id = ANY($1)', [oldIds]);
    // Last month was recorded at 0.0128 AED a rupee: 78.125 rupees a dirham.
    await db.query(
      `INSERT INTO exchange_rate_history (household_id, month, base_currency, target_currency, rate)
       VALUES ($1, $2, 'PKR', 'AED', 0.0128)`,
      [householdId, LAST_MONTH]
    );
  });

  const got = await me.get('/api/transactions/rates-got?from=AED&to=PKR');
  const moves = got.data.moves ?? [];
  check('the rates got are listed for the pair', got.status === 200 && moves.length === 3,
    JSON.stringify(got.data));
  check('most recent first', moves.map((m) => m.month).join() === [THIS_MONTH, LAST_MONTH, TWO_BACK].join(),
    moves.map((m) => m.month).join());
  check('each with the rate the bank gave', near(moves[0]?.rate, 78) && near(moves[1]?.rate, 77.5),
    JSON.stringify(moves.map((m) => m.rate)));
  check('beside the market rate on the day it was made',
    near(moves[0]?.market, 80) && moves[0]?.marketFrom === 'day', JSON.stringify(moves[0]));
  check('an older move borrows the rate recorded for its month, and says so',
    near(moves[1]?.market, 78.125) && moves[1]?.marketFrom === 'month', JSON.stringify(moves[1]));
  check('a month with nothing recorded has no comparison rather than today’s rate',
    moves[2]?.market == null && moves[2]?.marketFrom == null, JSON.stringify(moves[2]));
  check('a move filed under an earlier month has that month and no day',
    moves[1]?.date == null && moves[1]?.month === LAST_MONTH, JSON.stringify(moves[1]));
  check('and what was sent and what arrived come with it',
    moves[0]?.sent === 1000 && moves[0]?.arrived === 78000, JSON.stringify(moves[0]));

  const reverse = await me.get('/api/transactions/rates-got?from=PKR&to=AED');
  check('the other direction is its own list', reverse.data.moves?.length === 0, JSON.stringify(reverse.data));

  // --- asked properly, and only of your own household -------------------------
  const bad = await me.get('/api/transactions/rates-got?from=AED&to=AED');
  check('one currency to itself is not a question', bad.status === 400, String(bad.status));
  const junk = await me.get('/api/transactions/rates-got?from=dirhams&to=PKR');
  check('nor is something that is not a currency code', junk.status === 400, String(junk.status));

  const other = client();
  await other.post('/api/auth/signup', { username: `ratesgot_other_${u}`, password: 'ratesgotpass123' });
  const theirs = await other.post('/api/households', { name: 'Other Home', people: ['Sam'] });
  other.use(theirs.data.id);
  const peek = await other.get('/api/transactions/rates-got?from=AED&to=PKR');
  check('another household sees none of these moves', peek.data.moves?.length === 0, JSON.stringify(peek.data));

  const { failed } = report('Rates got');
  process.exit(failed ? 1 : 0);
})();
