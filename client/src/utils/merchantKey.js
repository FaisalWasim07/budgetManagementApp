// Which merchant a line belongs to, as a key two spellings of the same place
// share.
//
// A bank names one business several ways, and the reading tidies them
// unevenly: "ADNH Catering" on one line and "ADNH Catering LLC OPC" on the
// next, "Talabat" and "Talabat.com", "Careem" and "Careem Dubai". Grouped by
// the name as written, each spelling became a merchant of its own — a row in
// the table, a line in what changed, a habit that never reached the count that
// makes it one.
//
// So the key keeps what names the business and drops what does not: company
// forms, web endings, the city and country a card terminal adds, and store or
// reference numbers. What is left is compared exactly. It deliberately does no
// fuzzy matching: two businesses that share a first word ("Noon" and "Noon
// Food") stay two, because merging them is a guess and a wrong merge is worse
// than a missed one.
//
// The server has the same rule in services/statementFindings.js, and
// test/api/merchant-key.test.js holds the two to the same answers.

// Words that say what kind of company it is, not which one.
const COMPANY = new Set([
  'llc', 'l', 'opc', 'fze', 'fzco', 'fzc', 'fzllc', 'fz', 'dmcc', 'ltd', 'limited', 'inc', 'incorporated',
  'co', 'company', 'corp', 'corporation', 'plc', 'pjsc', 'psc', 'pvt', 'private', 'est', 'establishment',
  'gmbh', 'bv', 'sarl', 'spc', 'wll', 'br', 'branch', 'the',
]);

// Web endings and the "www" in front of them.
const WEB = new Set(['com', 'net', 'org', 'ae', 'co', 'io', 'www', 'app']);

// Where the terminal was, which card statements append to the name: the
// emirates, and the cities and country codes overseas subscriptions bill from.
const PLACE = new Set([
  'dubai', 'dxb', 'abu', 'dhabi', 'abudhabi', 'auh', 'sharjah', 'shj', 'ajman', 'rak', 'fujairah', 'uae', 'are',
  'alain', 'ain',
  'amsterdam', 'nld', 'london', 'gbr', 'gb', 'uk', 'dublin', 'irl', 'ie', 'luxembourg', 'lux', 'lu',
  'singapore', 'sgp', 'sg', 'usa', 'us', 'ca',
]);

const plain = (text) =>
  String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

// The loose form: lowercase, punctuation to spaces. Kept as the fallback so a
// name made only of droppable words ("The Company") still has a key.
const loose = (text) =>
  plain(text)
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// A store number or reference: all digits, or a run with digits in it of four
// characters or more ("4471", "p39a2b"). A short mix such as "7up" or "3m" is
// kept, because it is the name.
const isReference = (word) => /^\d+$/.test(word) || (word.length >= 4 && /\d/.test(word) && /[a-z]/.test(word));

// Company forms, places and web endings are taken off the end only, which is
// where a terminal puts them ("CAPO CAFE LLC ABU DHABI ARE"). A name that
// begins with a place keeps it — "Abu Dhabi Service" and "Dubai Service" are
// different businesses, and dropping the place from the front would merge
// them. References go wherever they are; a leading "the" or "www" goes too.
const trailing = (word) => COMPANY.has(word) || PLACE.has(word) || WEB.has(word);

export function merchantKey(text) {
  const base = loose(text);
  if (!base) return '';
  const words = base.split(' ').filter((word) => !isReference(word));
  while (words.length && (words[0] === 'the' || words[0] === 'www')) words.shift();
  while (words.length > 1 && trailing(words[words.length - 1])) words.pop();
  return words.join(' ') || base;
}

// The name to show for a group of spellings: the one used most, and of those
// the shortest, which is usually the tidy one ("ADNH Catering" over "ADNH
// Catering LLC OPC").
export function displayName(names) {
  const counts = new Map();
  for (const name of names) {
    const n = String(name || '').trim();
    if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))[0]?.[0] ?? '';
}
