// Which spellings of a merchant count as one business.
//
// The rule is written twice — once for the browser (client/src/utils/
// merchantKey.js), once for the server (services/statementFindings.js) —
// because the server cannot load the browser's file. The first thing checked
// here is that the two give the same answer for every name below, so they
// cannot drift apart. Then: what must merge, what must not, and that the
// statement comparison and the charges-every-statement list follow the rule.
const path = require('path');
const { results } = require('../support/client');
const findings = require('../../server/src/services/statementFindings');
const history = require('../../server/src/services/statementHistory');

const { check, report } = results();

const NAMES = [
  'ADNH Catering', 'ADNH Catering LLC OPC', 'ADNH CATERING LLC OPC ABU DHABI ARE',
  'Talabat', 'TALABAT.COM', 'Talabat.com Dubai ARE', 'TALABAT COM DUBAI ARE 46.40',
  'Careem', 'Careem Dubai', 'Abu Dhabi Service', 'Dubai Service', 'Noon', 'Noon Food',
  'The Coffee Club', 'www.amazon.ae', 'Amazon', 'TAP*DUB4471 AE', '7up', 'Netflix.com Amsterdam NLD',
  'Netflix', 'Spotify P39A2B', 'Spotify', 'Dubai', 'LLC', '', 'Café Nero', 'Cafe Nero',
];

(async () => {
  const { merchantKey, displayName } = await import(
    path.join(__dirname, '../../client/src/utils/merchantKey.js')
  );
  const server = findings.key;

  // --- the two copies agree -------------------------------------------------
  const disagree = NAMES.filter((name) => merchantKey(name) !== server(name));
  check('the browser and the server fold every name the same way', disagree.length === 0,
    disagree.map((n) => `${n}: ${merchantKey(n)} / ${server(n)}`).join(' | '));

  // --- what merges ----------------------------------------------------------
  const same = (a, b) => merchantKey(a) === merchantKey(b);
  check('a company form on the end is the same business', same('ADNH Catering', 'ADNH Catering LLC OPC'));
  check('so is the city and country a terminal adds', same('ADNH Catering', 'ADNH CATERING LLC OPC ABU DHABI ARE'));
  check('a web ending is the same business', same('Talabat', 'TALABAT.COM') && same('Talabat', 'Talabat.com Dubai ARE'));
  check('a reference or amount on the end is dropped', same('Talabat', 'TALABAT COM DUBAI ARE 46.40') && same('Spotify', 'Spotify P39A2B'));
  check('an overseas billing city and country are dropped', same('Netflix', 'Netflix.com Amsterdam NLD'));
  check('a leading "the" or "www" is dropped', same('Coffee Club', 'The Coffee Club') && same('Amazon', 'www.amazon.ae'));
  check('accents do not make a second merchant', same('Café Nero', 'Cafe Nero'));

  // --- what stays apart -----------------------------------------------------
  check('two businesses that share a first word stay two', !same('Noon', 'Noon Food'));
  check('a place at the front of a name is part of the name', !same('Abu Dhabi Service', 'Dubai Service'));
  check('a short name with a digit in it is kept', merchantKey('7up') === '7up');
  check('a name made only of dropped words still has a key', merchantKey('LLC') === 'llc' && merchantKey('Dubai') === 'dubai');
  check('no name, no key', merchantKey('') === '' && merchantKey(null) === '');

  // --- the name shown -------------------------------------------------------
  check('a group is named by the spelling used most',
    displayName(['ADNH Catering LLC OPC', 'ADNH Catering', 'ADNH Catering']) === 'ADNH Catering');
  check('and between equals, the shorter',
    displayName(['ADNH Catering LLC OPC', 'ADNH Catering']) === 'ADNH Catering');

  // --- the comparison and the charges that come back follow it --------------
  const row = (merchant, amount) => ({ date: '2026-11-04', merchant, amount, direction: 'out', kind: 'purchase', category: 'Eating out' });
  const before = [row('ADNH Catering', 30), row('Talabat', 40)];
  const after = [row('ADNH Catering LLC OPC', 30), row('TALABAT.COM', 55), row('ADNH Catering', 24)];
  const compared = history.compare(before, after);
  check('a merchant spelled differently next month is not new',
    !compared.merchants.appeared.some((m) => /adnh|talabat/i.test(m.name)),
    JSON.stringify(compared.merchants.appeared.map((m) => m.name)));
  check('nor gone',
    !compared.merchants.stopped.some((m) => /adnh|talabat/i.test(m.name)),
    JSON.stringify(compared.merchants.stopped.map((m) => m.name)));
  const talabat = compared.merchants.moved.find((m) => /talabat/i.test(m.name));
  check('it is the same merchant charging something different',
    talabat && talabat.before === 40 && talabat.after === 55,
    JSON.stringify(talabat));
  check('named by its tidy spelling from either month', talabat?.name === 'Talabat', talabat?.name);

  const kept = [
    { id: 1, periodStart: '2026-09-01', periodEnd: '2026-09-30', rows: [row('Netflix.com Amsterdam NLD', 56)] },
    { id: 2, periodStart: '2026-10-01', periodEnd: '2026-10-31', rows: [row('NETFLIX.COM', 56)] },
    { id: 3, periodStart: '2026-11-01', periodEnd: '2026-11-30', rows: [row('Netflix', 56)] },
  ];
  const recurring = history.recurring(kept);
  check('a charge spelled three ways is found in all three statements',
    recurring.length === 1 && recurring[0].statements === 3,
    JSON.stringify(recurring.map((r) => [r.merchant, r.statements])));
  check('and named by its tidiest spelling', recurring[0]?.merchant === 'Netflix', recurring[0]?.merchant);

  const { failed } = report('Merchant spellings');
  process.exit(failed ? 1 : 0);
})();
