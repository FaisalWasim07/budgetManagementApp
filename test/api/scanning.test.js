// What a statement is read with, and what that costs.
//
// The model is not called. The SDK's own `stream` is replaced with something
// that records what it was handed and answers with a fixed message, so these
// checks are about the request this app builds rather than about what any model
// does with it. That is the part worth pinning down: two of the three settings
// here are ones a wrong value makes the request fail outright, and the third is
// money.
const path = require('path');
const service = require('../../server/src/services/statementService');
const { results } = require('../support/client');

const { check, report } = results();

// The same module instance the service holds, resolved from where the service
// resolves it — requiring '@anthropic-ai/sdk' from this directory would find a
// different copy, patch that, and pass while proving nothing.
const Anthropic = require(
  require.resolve('@anthropic-ai/sdk', {
    paths: [path.join(__dirname, '../../server/src/services')],
  }),
);

process.env.ANTHROPIC_API_KEY = 'test-key-not-a-real-one';

const sent = [];
const answer = {
  stop_reason: 'end_turn',
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        rows: [
          {
            date: '2026-07-30',
            postDate: '2026-08-01',
            raw: 'TAP COFFEE DUBAI',
            merchant: 'Tap Coffee',
            what: 'a coffee shop',
            amount: 28,
            direction: 'out',
            kind: 'purchase',
            category: 'Eating out',
            confidence: 'high',
          },
          {
            date: '2026-08-04',
            postDate: '2026-08-04',
            raw: 'ONLY ONE DATE COLUMN',
            merchant: 'Somewhere',
            what: 'a shop',
            amount: 12,
            direction: 'out',
            kind: 'purchase',
            category: 'Eating out',
            confidence: 'high',
          },
        ],
        statement: {
          openingBalance: 100,
          closingBalance: 128,
          periodStart: '2026-08-01',
          periodEnd: '2026-08-31',
        },
      }),
    },
  ],
  usage: {
    input_tokens: 10_000,
    output_tokens: 2_000,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  },
};

// Both endpoints: a model with server-side fallbacks is called through the
// beta one, which takes the `fallbacks` parameter; the rest through the plain
// one.
const stubClient = new Anthropic({ apiKey: 'x' });
const messages = Object.getPrototypeOf(stubClient.messages);
const betaMessages = Object.getPrototypeOf(stubClient.beta.messages);
messages.stream = function stub(body) {
  sent.push(body);
  return { finalMessage: async () => answer };
};
betaMessages.stream = messages.stream;

// The written summary does not stream — it is a paragraph, not a hundred rows —
// so it goes through `create` and needs its own stub.
const prose = {
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'August was mostly groceries and one large government charge.' }],
  usage: {
    input_tokens: 600,
    output_tokens: 250,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  },
};
messages.create = async function stubCreate(body) {
  sent.push(body);
  return prose;
};
betaMessages.create = messages.create;

const lastSent = () => sent[sent.length - 1];

(async () => {
  // --- the choice reaches the API -----------------------------------------
  await service.scan({ text: 'a line', model: 'claude-sonnet-5-5', effort: 'medium' });
  check(
    'the model picked is the model asked for',
    lastSent().model === 'claude-sonnet-5-5',
    lastSent().model,
  );
  check(
    'and so is the effort',
    lastSent().output_config.effort === 'medium',
    String(lastSent().output_config.effort),
  );

  // --- a name nobody put on the list --------------------------------------
  // The browser can send anything. An unrecognised model must fall back rather
  // than be passed on: forwarding it would turn a typo into a 404 from the API,
  // and a made-up name into somebody else's bill.
  await service.scan({ text: 'a line', model: 'claude-opus-9-ultra' });
  check(
    'a model nobody offered falls back rather than being forwarded',
    lastSent().model === service.DEFAULT_MODEL,
    lastSent().model,
  );
  check(
    'and modelFor says the same about nothing at all',
    service.modelFor(undefined) === service.DEFAULT_MODEL &&
      service.modelFor(null) === service.DEFAULT_MODEL,
  );

  await service.scan({ text: 'a line', effort: 'extreme' });
  check(
    'an effort nobody offered falls back to the default',
    lastSent().output_config.effort === service.DEFAULT_EFFORT,
    lastSent().output_config.effort,
  );

  // --- effort is always sent ----------------------------------------------
  // Every model on the list thinks, and their own default effort is higher
  // than transcription needs, so the effort is sent rather than left out.
  for (const id of Object.keys(service.MODELS)) {
    await service.scan({ text: 'a line', model: id, effort: 'high' });
    check(
      `${service.MODELS[id].label} is sent the effort asked for`,
      lastSent().output_config.effort === 'high',
      JSON.stringify(lastSent().output_config.effort),
    );
    check(
      `and asked for the same shape of answer`,
      lastSent().output_config.format?.type === 'json_schema',
    );
  }

  // --- a decline is re-run rather than failing the scan --------------------
  // Opus and Sonnet have server-side fallbacks: a declined slice is re-run on
  // another model in the same request. Haiku has none, so it is not asked for.
  await service.scan({ text: 'a line', model: 'claude-opus-5-5' });
  check(
    'Opus is read with fallbacks on',
    lastSent().fallbacks === 'default' && lastSent().betas?.includes('server-side-fallback-2026-07-01'),
    JSON.stringify({ fallbacks: lastSent().fallbacks, betas: lastSent().betas }),
  );
  await service.scan({ text: 'a line', model: 'claude-sonnet-5-5' });
  check('so is Sonnet', lastSent().fallbacks === 'default');
  await service.scan({ text: 'a line', model: 'claude-haiku-5-5' });
  check(
    'Haiku is not asked for a fallback it does not have',
    !('fallbacks' in lastSent()) && !('betas' in lastSent()),
    Object.keys(lastSent()).join(', '),
  );
  check(
    'no model is sent a thinking setting, which every one of them rejects in some form',
    sent.every((body) => !('thinking' in body)),
  );

  // --- what makes the caching work ----------------------------------------
  // The instructions go in a marked system block and the slice goes in the user
  // message. Both halves matter: a cached prefix ends at the first byte that
  // differs, so anything per-slice in the system block would cache nothing.
  await service.scan({ text: 'a line of the statement', currency: 'AED' });
  const call = lastSent();
  check(
    'the instructions are sent as a block that can be cached',
    call.system[0].cache_control?.type === 'ephemeral',
    JSON.stringify(call.system[0].cache_control),
  );
  check('with the currency of the account being read against', call.system[0].text.includes('AED'));
  check(
    'and the slice itself is the only thing that changes between requests',
    call.messages[0].content === 'a line of the statement',
    call.messages[0].content,
  );

  // Nothing from the ledger goes out with a scan. The household's own category
  // names used to ride along in the cached block so the model would use the
  // same words as the rest of the app — useful, and still the household's
  // private vocabulary being sent to answer a question about a PDF.
  check(
    'nothing the household has typed anywhere is sent with the statement',
    !('categories' in (lastSent().system[0] ?? {})) &&
      !/Categories already used/.test(call.system[0].text),
    call.system[0].text.slice(-160),
  );

  // --- rows are checked before anything downstream sees them --------------
  const scanned = await service.scan({ text: 'a line' });
  check(
    'the rows come back read',
    scanned.rows.length === 2 && scanned.rows[0].amount === 28,
    JSON.stringify(scanned.rows),
  );
  check(
    'with the bank’s own figures alongside them',
    scanned.statement.closingBalance === 128,
    JSON.stringify(scanned.statement),
  );

  // --- both dates a statement can print, kept apart -----------------------
  // A bank statement's transaction date is when the thing happened; the
  // posting date is when the card settled it, often a day or two later —
  // and sometimes in a different calendar month at the edges. Both are
  // needed, and the transaction date is the one every downstream figure
  // uses; the posting date rides along for anyone reconciling against a
  // bank feed. The schema requires the field, and a row where the two
  // dates match gets `postDate: null` — the model sometimes echoes the
  // same date rather than leaving it null, and echoing it downstream
  // would put the same fact on the screen twice.
  const dateSchema = service.ROW_SCHEMA.properties.rows.items.properties.date;
  const postSchema = service.ROW_SCHEMA.properties.rows.items.properties.postDate;
  check(
    'the schema says which date is which',
    /transaction/i.test(dateSchema.description) && /posting/i.test(postSchema.description),
    dateSchema.description.slice(0, 60) + ' | ' + postSchema.description.slice(0, 60),
  );
  check(
    'both fields are required, so the model does not silently drop one',
    service.ROW_SCHEMA.properties.rows.items.required.includes('postDate'),
  );
  check(
    'a row that straddled a month is kept as two dates',
    scanned.rows[0].date === '2026-07-30' && scanned.rows[0].postDate === '2026-08-01',
    `${scanned.rows[0].date} / ${scanned.rows[0].postDate}`,
  );
  check(
    'a row where they matched is left with postDate null, not a duplicate of the transaction date',
    scanned.rows[1].date === '2026-08-04' && scanned.rows[1].postDate === null,
    `${scanned.rows[1].date} / ${scanned.rows[1].postDate}`,
  );
  check(
    'and what it used',
    scanned.usage.input === 10_000 && scanned.usage.output === 2_000,
    JSON.stringify(scanned.usage),
  );

  // --- the money ----------------------------------------------------------
  const usage = { input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 0 };
  const opus = service.priceOf({ model: 'claude-opus-5-5', usage });
  const sonnet = service.priceOf({ model: 'claude-sonnet-5-5', usage });
  const haiku = service.priceOf({ model: 'claude-haiku-5-5', usage });
  // 10,000 in at $4 and 2,000 out at $20 per million.
  check('a run is priced from the tokens it used', Math.abs(opus - 0.08) < 1e-9, String(opus));
  // 10,000 in at $0.10 and 2,000 out at $0.50.
  check('Haiku at its own rates', Math.abs(haiku - 0.002) < 1e-9, String(haiku));
  check(
    'a cheaper model is cheaper',
    sonnet < opus && haiku < sonnet,
    `${opus} ${sonnet} ${haiku}`,
  );
  check(
    'an unknown model is priced as the default rather than as free',
    service.priceOf({ model: 'nonsense', usage }) ===
      service.priceOf({ model: service.DEFAULT_MODEL, usage }),
    String(service.priceOf({ model: 'nonsense', usage })),
  );

  // The three input buckets are separate: `input` is what was sent uncached,
  // and the cached and written tokens are charged on top of it, not carved out
  // of it. Getting this backwards drove the fresh input to zero on every slice
  // after the first and under-reported a real scan by a fifth.
  const nineFresh = service.priceOf({
    model: 'claude-opus-5-5',
    usage: { input: 19_000, output: 2_000, cacheRead: 0, cacheWrite: 0 },
  });
  const nineCached = service.priceOf({
    model: 'claude-opus-5-5',
    usage: { input: 10_000, output: 2_000, cacheRead: 9_000, cacheWrite: 0 },
  });
  // The whole reason the instructions are sent as one cacheable block: on every
  // slice after the first they are read back at a small fraction of the price.
  check(
    'nineteen thousand tokens in cost less when nine of them came from cache',
    nineCached < nineFresh,
    `${nineCached} < ${nineFresh}`,
  );
  check(
    'but not nothing — cached input is still charged',
    nineCached > opus,
    `${nineCached} > ${opus}`,
  );
  // The bug itself, pinned: cached tokens are additional input, so adding them
  // to a run can only make it dearer. It used to make it cheaper than free.
  const withCache = service.priceOf({
    model: 'claude-opus-5-5',
    usage: { input: 10_000, output: 2_000, cacheRead: 9_000, cacheWrite: 0 },
  });
  check(
    'cached tokens are charged on top of the input, never subtracted from it',
    withCache > opus,
    `${withCache} vs ${opus} with no cache`,
  );
  // Read back at Opus's own cache rate, $0.20 per million.
  check(
    'and the fresh input is still paid for in full',
    Math.abs(withCache - (opus + (9_000 * 0.2) / 1e6)) < 1e-9,
    String(withCache),
  );

  const written = service.priceOf({
    model: 'claude-opus-5-5',
    usage: { input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 9_000 },
  });
  check(
    'writing the cache costs a quarter more than sending those tokens plainly',
    Math.abs(written - (opus + (9_000 * 1.25 * 4) / 1e6)) < 1e-9,
    String(written),
  );

  const free = service.priceOf({ model: 'claude-opus-5-5', usage: { input: 0, output: 0 } });
  check('a run that used nothing costs nothing', free === 0, String(free));

  // --- the list the browser is given --------------------------------------
  const choices = service.choices();
  check(
    'every model offered can actually be picked',
    choices.models.every((m) => service.modelFor(m.id) === m.id),
    JSON.stringify(choices.models.map((m) => m.id)),
  );
  check(
    'and the default effort is one that is offered',
    choices.efforts.includes(choices.defaultEffort),
    choices.defaultEffort,
  );

  // --- what a statement is read with unless somebody says otherwise -------
  // Sonnet rather than Opus, and on evidence: read against the same August
  // statement at low effort it produced identical figures — every row, every
  // date, the same closing balance — for about a quarter of the price. The
  // constant is checked here because it is a decision, not a detail.
  check(
    'a statement is read with Sonnet by default',
    service.DEFAULT_MODEL === 'claude-sonnet-5-5',
    service.DEFAULT_MODEL,
  );
  check(
    'and read at low effort, because transcription has nothing to reason about',
    service.DEFAULT_EFFORT === 'low',
    service.DEFAULT_EFFORT,
  );

  // --- the written summary -------------------------------------------------
  // The model is handed figures, never rows, and never anything it could add up
  // differently from the app — the same division of labour as the reading. What
  // is checked here is what actually goes into that request.
  const findings = require('../../server/src/services/statementFindings');
  const rows = [
    { date: '2026-08-02', merchant: 'Carrefour', amount: 300, direction: 'out', kind: 'purchase', category: 'Groceries' },
    { date: '2026-08-11', merchant: 'Abu Dhabi Service', amount: 1700, direction: 'out', kind: 'purchase', category: 'Government' },
    { date: '2026-08-11', merchant: 'Abu Dhabi Service', amount: 1700, direction: 'out', kind: 'purchase', category: 'Government' },
  ];
  const analysis = findings.analyse(rows, {
    openingBalance: 0,
    closingBalance: 3700,
    periodStart: '2026-08-01',
    periodEnd: '2026-08-31',
  });

  const digest = service.digestFor({ analysis, currency: 'AED' });
  check('the digest is written in the account currency', digest.includes('AED 300.00'), digest.slice(0, 120));
  check(
    'and carries the totals the app worked out, not the rows it worked them out from',
    digest.includes('Total spent: AED 3700.00') && !digest.includes('purchase'),
    digest.slice(0, 200),
  );
  check('with the categories, largest first',
    digest.indexOf('Government') < digest.indexOf('Groceries'), digest);
  check('and the findings it will be asked to explain',
    digest.includes('Abu Dhabi Service') && digest.includes('2 times'), digest);
  // The seclusion the whole scanner is built on. Nothing from the household —
  // no subscriptions, no ledger categories, no history — has any way in here,
  // and the digest is the last place to check that before it leaves.
  check(
    'and nothing at all about the household that owns the statement',
    !/subscription|household|budget/i.test(digest),
    digest,
  );

  const mismatched = service.digestFor({
    analysis: findings.analyse(rows, { openingBalance: 0, closingBalance: 9999, periodStart: null, periodEnd: null }),
    currency: 'AED',
  });
  check(
    'a reading that does not add up says so in the digest, not only on screen',
    mismatched.includes('DOES NOT ADD UP'),
    mismatched,
  );

  const paragraph = await service.summarise({ analysis, currency: 'AED', model: 'claude-sonnet-5-5', effort: 'low' });
  check('the summary comes back as prose', paragraph.summary.startsWith('August was'), paragraph.summary);
  check('the digest is the whole of what is sent',
    lastSent().messages.length === 1 && lastSent().messages[0].content === digest,
    JSON.stringify(lastSent().messages).slice(0, 120));
  check('written at the effort it was asked for', lastSent().output_config.effort === 'low',
    JSON.stringify(lastSent().output_config));
  // Capped, as a ceiling on a runaway. Thinking counts against the cap on every
  // model on the list, so it leaves room for some before the paragraph, and is
  // still nowhere near what a scan is allowed.
  check('and capped well below what a reading is allowed',
    lastSent().max_tokens <= 2000 && lastSent().max_tokens < service.MAX_TOKENS,
    String(lastSent().max_tokens));
  // A cent or two was the promise made on the button.
  const summaryCost = service.priceOf({ model: 'claude-sonnet-5-5', usage: paragraph.usage });
  check(
    'a summary costs a cent or two, which is what the button says it does',
    summaryCost > 0 && summaryCost < 0.05,
    `$${summaryCost.toFixed(4)}`,
  );

  const { failed } = report('Statement scanning: model, effort and cost');
  process.exit(failed ? 1 : 0);
})();
