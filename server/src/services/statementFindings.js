// Everything the scanner says with a number in it is worked out here, in code,
// from the rows the model returned. The model is not asked to add up, compare
// or count — it is allowed to be wrong about what a line is, which you can see
// and correct, and never about how much, which you cannot.
//
// Nothing in this file touches the database, reads it, or writes anything. It
// takes the rows read out of one statement and returns what can be said about
// that statement alone.
//
// That isolation is deliberate and was not always the case. This used to be
// handed the household's subscriptions so it could say which recurring charges
// were already budgeted for, and which budgeted ones had not been charged. It
// read well and it was wrong: a scan is a look at a document, and pulling the
// ledger into it made a statement report that was half ledger — listing things
// the statement had never mentioned. The two halves are separate until somebody
// asks for them not to be.

// Two amounts are the same charge if they are within a fraction of a unit of
// each other. Statements round, and a charge of 55.99 shows up as 56.00 often
// enough to matter.
const SAME_AMOUNT = 0.02;

// A line is an outlier if it is this many times its own category's median. A
// median rather than a mean, so one large payment does not raise the bar past
// itself and hide.
const OUTLIER_MULTIPLE = 4;

// Below this a category cannot say anything about a typical line, so no line in
// it is called unusual.
const MIN_FOR_OUTLIERS = 4;

// Small and frequent is only worth pointing at when there is a habit rather
// than a handful.
const FREQUENT_TIMES = 5;

const money = (n) => Math.round(n * 100) / 100;
const sum = (rows) => money(rows.reduce((total, row) => total + row.amount, 0));
const sameAmount = (a, b) => Math.abs(a - b) <= SAME_AMOUNT;

// Merchants are compared loosely on purpose. A bank writes "NETFLIX.COM
// AMSTERDAM" where the subscription is called "Netflix", and the reading tidies
// "ADNH Catering LLC OPC" on one line and "ADNH Catering" on the next; an exact
// match would call each pair two businesses.
//
// The rule is the browser's, in client/src/utils/merchantKey.js, written out
// again here because the server cannot load that file; see there for why each
// part is what it is. test/api/merchant-key.test.js holds the two to the same
// answers, so they cannot drift apart.
const MERCHANT_COMPANY = new Set([
  'llc', 'l', 'opc', 'fze', 'fzco', 'fzc', 'fzllc', 'fz', 'dmcc', 'ltd', 'limited', 'inc', 'incorporated',
  'co', 'company', 'corp', 'corporation', 'plc', 'pjsc', 'psc', 'pvt', 'private', 'est', 'establishment',
  'gmbh', 'bv', 'sarl', 'spc', 'wll', 'br', 'branch', 'the',
]);
const MERCHANT_WEB = new Set(['com', 'net', 'org', 'ae', 'co', 'io', 'www', 'app']);
const MERCHANT_PLACE = new Set([
  'dubai', 'dxb', 'abu', 'dhabi', 'abudhabi', 'auh', 'sharjah', 'shj', 'ajman', 'rak', 'fujairah', 'uae', 'are',
  'alain', 'ain',
  'amsterdam', 'nld', 'london', 'gbr', 'gb', 'uk', 'dublin', 'irl', 'ie', 'luxembourg', 'lux', 'lu',
  'singapore', 'sgp', 'sg', 'usa', 'us', 'ca',
]);
const isReference = (word) =>
  /^\d+$/.test(word) || (word.length >= 4 && /\d/.test(word) && /[a-z]/.test(word));
const isTrailing = (word) =>
  MERCHANT_COMPANY.has(word) || MERCHANT_PLACE.has(word) || MERCHANT_WEB.has(word);

const key = (text) => {
  const base = String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return '';
  const words = base.split(' ').filter((word) => !isReference(word));
  while (words.length && (words[0] === 'the' || words[0] === 'www')) words.shift();
  while (words.length > 1 && isTrailing(words[words.length - 1])) words.pop();
  return words.join(' ') || base;
};

const median = (numbers) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// --- the shape of the statement ------------------------------------------

// Money coming back is not one thing, and on a card statement it is mostly not
// income at all. Paying the card off appears as a credit of the whole balance —
// counting that as money received says you earned ten thousand dirhams by
// settling your own bill. Refunds and cashback are money back from a purchase.
// Only `income` is earnings.
function overview(rows) {
  const out = rows.filter((r) => r.direction === 'out');
  const inn = rows.filter((r) => r.direction === 'in');
  const ofKind = (kind) => sum(inn.filter((r) => r.kind === kind));
  const dates = rows.map((r) => r.date).filter(Boolean).sort();

  return {
    lines: rows.length,
    spent: sum(out),
    credited: sum(inn),
    credits: {
      payments: ofKind('payment'),
      refunds: ofKind('refund'),
      cashback: ofKind('cashback'),
      income: ofKind('income'),
    },
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
  };
}

// Categories, largest first. Share is of what left the account, not of
// everything that moved — money arriving is not part of how it was spent.
function byCategory(rows) {
  const out = rows.filter((r) => r.direction === 'out');
  const total = out.reduce((t, r) => t + r.amount, 0);
  const groups = new Map();

  for (const row of out) {
    const name = row.category || 'Uncategorised';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(row);
  }

  return [...groups.entries()]
    .map(([category, items]) => ({
      category,
      total: sum(items),
      count: items.length,
      average: money(items.reduce((t, r) => t + r.amount, 0) / items.length),
      // Zero rather than NaN when nothing went out at all.
      share: total > 0 ? Math.round((items.reduce((t, r) => t + r.amount, 0) / total) * 1000) / 10 : 0,
      rows: items,
    }))
    .sort((a, b) => b.total - a.total);
}

// --- findings -------------------------------------------------------------

// The same amount to the same place on the same day. Usually a genuine repeat,
// occasionally a bank charging twice — either way it is worth a look, and it is
// exact rather than a guess.
function duplicates(rows) {
  const seen = new Map();
  for (const row of rows) {
    const id = `${row.date}|${key(row.merchant)}|${row.amount.toFixed(2)}`;
    if (!seen.has(id)) seen.set(id, []);
    seen.get(id).push(row);
  }

  return [...seen.values()]
    .filter((group) => group.length > 1)
    .map((group) => ({
      date: group[0].date,
      merchant: group[0].merchant,
      amount: group[0].amount,
      times: group.length,
      total: sum(group),
    }))
    .sort((a, b) => b.total - a.total);
}

// The shortest gap that can look like a subscription rather than a habit. A
// works canteen charging the same 20.00 on fifteen days of one month is not a
// recurring charge somebody forgot to budget for, and reporting it as one is
// worse than saying nothing — it buries the real finding under lunch.
const PERIODIC_DAYS = 20;

const daysBetween = (a, b) => Math.abs(new Date(a) - new Date(b)) / 86400000;

// Charges that come back at something like a monthly rhythm, and whether the
// household already budgets for them.
//
// Worth being straight about what this cannot do: a monthly subscription
// appears exactly once in a one-month statement, and nothing here can find a
// repeat that is not in the file. This earns its keep on a statement spanning
// more than one cycle. Over a single month it will usually say nothing, which
// is the honest answer rather than a guess dressed up as a finding.
function repeats(rows) {
  const groups = new Map();
  for (const row of rows.filter((r) => r.direction === 'out')) {
    const id = `${key(row.merchant)}|${row.amount.toFixed(2)}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }

  return [...groups.values()]
    .filter((group) => group.length > 1)
    // A same-day repeat is a duplicate, reported above.
    .filter((group) => new Set(group.map((r) => r.date)).size > 1)
    // And a charge that comes back every few days is a habit, not a
    // subscription. Every gap has to look like a billing cycle, not just the
    // longest one, or a daily charge with a gap over a holiday would qualify.
    .filter((group) => {
      const dates = [...new Set(group.map((r) => r.date))].sort();
      return dates.every((date, i) => i === 0 || daysBetween(date, dates[i - 1]) >= PERIODIC_DAYS);
    })
    .map((group) => ({
      merchant: group[0].merchant,
      amount: group[0].amount,
      times: group.length,
      total: sum(group),
    }))
    .sort((a, b) => b.total - a.total);
}

// Lines far above what is normal for their own category. Compared within the
// category rather than across the statement, so a large rent payment is not
// reported as unusual for being larger than a coffee.
function outliers(groups) {
  const found = [];
  for (const group of groups) {
    if (group.count < MIN_FOR_OUTLIERS) continue;
    const typical = median(group.rows.map((r) => r.amount));
    if (!(typical > 0)) continue;
    for (const row of group.rows) {
      if (row.amount >= typical * OUTLIER_MULTIPLE) {
        found.push({
          date: row.date,
          merchant: row.merchant,
          category: group.category,
          amount: row.amount,
          typical: money(typical),
        });
      }
    }
  }
  return found.sort((a, b) => b.amount - a.amount);
}

// The spend that hides by being boring: small amounts, over and over, to the
// same place. Individually beneath noticing and collectively not.
function frequent(rows) {
  const groups = new Map();
  for (const row of rows.filter((r) => r.direction === 'out')) {
    const id = key(row.merchant);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }

  return [...groups.values()]
    .filter((group) => group.length >= FREQUENT_TIMES)
    .map((group) => ({
      merchant: group[0].merchant,
      times: group.length,
      total: sum(group),
      average: money(group.reduce((t, r) => t + r.amount, 0) / group.length),
    }))
    .sort((a, b) => b.total - a.total);
}

// Does the reading add up? The bank prints what the account started and ended
// at, and those two figures plus the rows are enough to check the whole scan
// arithmetically:
//
//   opening + everything out - everything in === closing
//
// This is the only check here that can catch the model dropping a line,
// inventing one, or misreading a digit. Everything else describes what was
// read; this says whether to believe it. When it fails the app should say so
// rather than present the findings as fact — a wrong figure shown confidently
// in a budget is worse than a visible failure.
//
// Skipped, not failed, when the statement prints no balances: plenty of
// transaction lists do not, and having nothing to check against is not the
// same as failing the check.
function reconcile(rows, statement) {
  const opening = statement?.openingBalance;
  const closing = statement?.closingBalance;
  if (typeof opening !== 'number' || typeof closing !== 'number') {
    return { status: 'unchecked' };
  }

  const out = rows.filter((r) => r.direction === 'out').reduce((t, r) => t + r.amount, 0);
  const inn = rows.filter((r) => r.direction === 'in').reduce((t, r) => t + r.amount, 0);

  // Which way the sum runs depends on what the balance means, and statements do
  // not agree. On a credit card the balance is what is owed, so a purchase
  // raises it and a payment lowers it. On a current account it is what is
  // there, and spending lowers it. Applying one formula to both would report
  // every bank statement as not adding up, which is worse than not checking.
  //
  // Both are tried, and either balancing is the answer. That is not a loophole:
  // landing exactly on the printed closing balance by accident, in the wrong
  // direction, needs the debits and credits to be equal — at which point the
  // orientation did not matter anyway.
  const asCard = money(opening + out - inn);
  const asAccount = money(opening - out + inn);
  const shape = Math.abs(asCard - closing) <= Math.abs(asAccount - closing)
    ? { reads: 'card', expected: asCard }
    : { reads: 'account', expected: asAccount };
  const delta = money(shape.expected - closing);

  // A cent of rounding is not a misread statement.
  if (Math.abs(delta) <= 0.01) {
    return { status: 'ok', opening: money(opening), closing: money(closing), reads: shape.reads };
  }

  // A gap the size of one line is usually a row counted twice or missed at a
  // page break. Only the first of those can be pointed at: a line that was
  // counted twice is still in the rows, where a line that was missed is by
  // definition not there to name. So this hint is offered when it exists and
  // the delta is reported either way.
  const twice = rows.find((r) => sameAmount(r.amount, Math.abs(delta)));

  return {
    status: 'mismatch',
    expected: shape.expected,
    opening: money(opening),
    closing: money(closing),
    delta,
    reads: shape.reads,
    countedTwice: twice ? { date: twice.date, merchant: twice.merchant, amount: twice.amount } : null,
  };
}

// Everything, in one pass, for a route that has the rows of one statement.
function analyse(rows, statement = null) {
  const groups = byCategory(rows);
  return {
    overview: overview(rows),
    reconciliation: reconcile(rows, statement),
    // The rows within each group are useful on screen but repeat what the
    // caller already has, so they are dropped from the summary itself.
    categories: groups.map(({ rows: _rows, ...rest }) => rest),
    findings: {
      duplicates: duplicates(rows),
      repeats: repeats(rows),
      outliers: outliers(groups),
      frequent: frequent(rows),
    },
  };
}

module.exports = {
  analyse,
  reconcile,
  overview,
  byCategory,
  duplicates,
  repeats,
  outliers,
  frequent,
  // Exported for statementHistory, which reads several statements at once.
  // It has to group merchants and round money by exactly these rules: a
  // merchant folded together inside one statement's report and split apart in
  // the view across months would be the same data disagreeing with itself on
  // two screens, and the reader would have no way to tell which was right.
  key,
  money,
};
