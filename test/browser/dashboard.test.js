const { chromium } = require('playwright');
const { addMoney, openEntry, openTransfer, openActivity, pickCategory } = require('./helpers');

// The redesigned dashboard, driven the way a person drives it: type an amount
// into the strip, correct it, delete it, open an account, add from inside it.
// The point of this suite is that a change to how the dashboard looks can never
// quietly take away something it used to do.

const launchOptions = () =>
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {};

const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// The month is a grid you pick from, not a pair of arrows, so moving by one
// means working out which cell that is — and crossing a year boundary means
// stepping the year first.
async function pickMonth(page, delta) {
  await page.click('.month-trigger');
  await page.waitForSelector('.month-grid');
  const current = await page
    .locator('.month-trigger .short, .month-trigger .long')
    .first()
    .innerText();
  const index = SHORT.findIndex((m) => current.startsWith(m));
  const target = index + delta;
  if (target < 0) await page.click('.year-nav button[aria-label="Previous year"]');
  if (target > 11) await page.click('.year-nav button[aria-label="Next year"]');
  await page.click(`.month-grid button:has-text("${SHORT[(target + 12) % 12]}")`);
  await page.waitForTimeout(1600);
}

async function backToThisMonth(page) {
  await page.click('.month-trigger');
  await page.waitForSelector('.month-grid');
  await page.click('button:has-text("Back to this month")');
  await page.waitForTimeout(1600);
}

const URL = process.env.TEST_APP_URL || 'http://localhost:5173';
const ok = [];
const bad = [];
const check = (name, cond, extra = '') =>
  (cond ? ok : bad).push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`);

const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e3)}`;

(async () => {
  const browser = await chromium.launch(launchOptions());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (e) => bad.push('PAGE ERROR: ' + e.message));
  // Deleting asks first; this suite always means yes.
  page.on('dialog', (d) => d.accept());

  // --- set up a household to work in --------------------------------------
  // Signup is the same POST the first-run form makes; going through it directly
  // keeps this suite independent of whether a login already exists.
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.evaluate(
    async ([u, p]) => {
      await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: u, password: p }),
      });
    },
    [`dash_${stamp}`, 'dashboard123'],
  );
  await page.goto(URL, { waitUntil: 'networkidle' });

  await page.waitForSelector('input[placeholder="Our household"]', { timeout: 15000 });
  await page.fill('input[placeholder="Our household"]', 'Dash Home');
  await page.locator('input.person-name').nth(0).fill('Faisal');
  await page.locator('input.person-name').nth(1).fill('Wife');
  await page.click('button:has-text("Create household")');
  await page.waitForSelector('.hero', { timeout: 15000 });
  await page.waitForTimeout(1200);

  // --- amounts are hidden until you ask ------------------------------------
  check(
    'amounts are hidden when the app opens',
    (await page.locator('.hero .value').textContent()).includes('•'),
    await page.locator('.hero .value').textContent(),
  );
  await page.click('button[aria-label="Show amounts"]');
  // The figures disintegrate before the new ones appear — about a second, so
  // waiting less than that would be testing the animation, not the toggle.
  await page.waitForTimeout(1600);
  check(
    'the eye reveals them',
    /\d/.test(await page.locator('.hero .value').textContent()),
    await page.locator('.hero .value').textContent(),
  );

  // Entries are recorded on Home and read on Activity, so the test walks
  // between the two rather than expecting both on one screen.
  const go = async (label) => {
    if (label === 'Activity') await openActivity(page);
    else await page.click(`.side-nav button:has-text("${label}")`);
    await page.waitForTimeout(500);
  };

  // --- recording money -----------------------------------------------------
  await addMoney(page, { amount: '9000', kind: 'Received', category: 'Salary' });

  check('the sheet closes once it has saved', (await page.locator('.sheet.open').count()) === 0);

  await go('Activity');
  check(
    'an entry can be recorded from the strip',
    (await page.locator('.txn:not(.empty)').count()) === 1,
  );
  await go('Home');

  await addMoney(page, { amount: '240', kind: 'Spent', category: 'Groceries' });
  await go('Activity');
  check('a second entry lands too', (await page.locator('.txn:not(.empty)').count()) === 2);
  await go('Home');

  // --- the month card counts it -------------------------------------------
  const flow = await page.locator('.card:has(.breakdown)').textContent();
  check('the month card shows what came in', flow.includes('9,000'), flow.slice(0, 90));
  check('the month card shows what was spent', flow.includes('240'), flow.slice(0, 140));

  // --- editing -------------------------------------------------------------
  await go('Activity');
  const groceries = page.locator('.txn', { hasText: 'Groceries' }).first();
  await groceries.locator('button[title="Edit"]').click();
  await page.waitForSelector('.modal');
  await page.locator('.modal input[type="number"]').first().fill('275');
  await page.click('.modal button:has-text("Save")');
  await page.waitForTimeout(1500);
  check(
    'an entry can be edited',
    (await page.locator('.txn', { hasText: 'Groceries' }).first().textContent()).includes('275'),
    await page.locator('.txn', { hasText: 'Groceries' }).first().textContent(),
  );

  // --- saving says so ------------------------------------------------------
  // Every write used to be silent, which on a slow connection is a form that
  // looks like it did nothing.
  check(
    'recording money says it landed',
    (await page.locator('.toast.toast-success').count()) >= 1,
    `${await page.locator('.toast').count()} toasts`,
  );
  await page.locator('.toast-close').first().click();
  await page.waitForTimeout(500);

  // --- deleting ------------------------------------------------------------
  await page
    .locator('.txn', { hasText: 'Groceries' })
    .first()
    .locator('button[title="Delete"]')
    .click();
  await page.waitForTimeout(1500);
  check(
    'an entry can be deleted',
    (await page.locator('.txn', { hasText: 'Groceries' }).count()) === 0,
  );

  // An ordinary entry is a few fields you could retype, so it goes without
  // being asked about and leaves a way back instead. Confirming every delete
  // is how people learn to click through the confirmation.
  check('deleting one leaves an undo behind', (await page.locator('.toast').count()) === 1);
  check(
    'and it reads as a removal, not as a success',
    (await page.locator('.toast.toast-removed').count()) === 1,
  );

  // The toast shipped once with its text the same colour as its background,
  // because it was painted with a token this palette does not define. Counting
  // elements did not catch it and never would, so the colours are read back.
  const toastLook = await page.evaluate(() => {
    const box = document.querySelector('.toast');
    const title = box.querySelector('.toast-text b');
    const paint = (el, prop) => getComputedStyle(el)[prop];
    const rgb = (v) => (v.match(/\d+/g) || []).slice(0, 3).map(Number);
    const bg = rgb(paint(box, 'backgroundColor'));
    const fg = rgb(paint(title, 'color'));
    const lum = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return {
      text: title.textContent,
      hasBody: Boolean(box.querySelector('.toast-text small')),
      badge: rgb(paint(box.querySelector('.toast-badge'), 'backgroundColor')),
      contrast: Math.abs(lum(bg) - lum(fg)),
    };
  });
  check('its title says what happened', toastLook.text === 'Entry deleted', toastLook.text);
  check('with a line under it saying which one', toastLook.hasBody);
  check(
    'and the text is actually readable against the background',
    toastLook.contrast > 60,
    `luminance gap ${Math.round(toastLook.contrast)}`,
  );
  check(
    'the tone badge is filled, not transparent',
    toastLook.badge.length === 3 && toastLook.badge.some((c) => c > 0),
    JSON.stringify(toastLook.badge),
  );
  await page.locator('.toast button:has-text("Undo")').click();
  await page.waitForTimeout(1500);
  check(
    'and undo puts it back',
    (await page.locator('.txn', { hasText: 'Groceries' }).count()) === 1,
  );
  // Gone for good this time, so the rest of the suite sees what it expects.
  await page
    .locator('.txn', { hasText: 'Groceries' })
    .first()
    .locator('button[title="Delete"]')
    .click();
  await page.waitForTimeout(1500);
  check(
    'and it can be deleted again afterwards',
    (await page.locator('.txn', { hasText: 'Groceries' }).count()) === 0,
  );

  // --- filters -------------------------------------------------------------
  await page.click('.filter-row button:has-text("Went out")');
  await page.waitForTimeout(400);
  check(
    'filtering to spending hides the salary',
    (await page.locator('.txn:not(.empty)').count()) === 0,
  );
  await page.click('.filter-row button:has-text("Everything")');
  await page.waitForTimeout(400);
  check('and everything brings it back', (await page.locator('.txn:not(.empty)').count()) === 1);

  // --- data outlives the page it is on -------------------------------------
  // Activity and Recurring used to hold their lists in their own state, so
  // leaving threw them away and coming back fetched them again from an empty
  // screen. What is already known must be on screen before anything settles.
  await go('Activity');
  const seen = await page.locator('.txn-table .txn').count();
  check('Activity loads its entries', seen > 0, String(seen));
  await openActivity(page);
  // No wait at all: this is the first frame after the click.
  check(
    'and they are still there on the way back, with no empty flash',
    (await page.locator('.txn-table .txn').count()) === seen,
    `${await page.locator('.txn-table .txn').count()} of ${seen}`,
  );
  await page.waitForTimeout(900);
  check(
    'and it refreshed behind them anyway',
    (await page.locator('.txn-table .txn').count()) === seen,
  );

  // One button, refreshing whatever screen you are on.
  check(
    'the top bar offers a refresh',
    (await page.locator('.topbar button[aria-label="Refresh"]').count()) === 1,
  );
  await page.click('.topbar button[aria-label="Refresh"]');
  await page.waitForTimeout(1400);
  check('which leaves the list intact', (await page.locator('.txn-table .txn').count()) === seen);

  // --- Latest, on Home, is editable in place -------------------------------
  await go('Home');
  check(
    'Latest rows carry edit and delete',
    (await page.locator('.latest .txn').first().locator('.txn-acts button').count()) === 2,
  );
  const wasFirst = (await page.locator('.latest .txn').first().textContent()).trim();
  await page.locator('.latest .txn').first().click();
  await page.waitForSelector('.modal', { timeout: 8000 });
  check(
    'clicking one opens the same editor Activity uses',
    (await page.locator('.modal').count()) === 1,
  );
  await page.locator('.modal input[type="number"]').first().fill('4242');
  await page.click('.modal button:has-text("Save")');
  await page.waitForTimeout(2200);
  check(
    'and the correction lands without leaving Home',
    (await page.locator('.latest .txn').first().textContent()).includes('4,242'),
    await page.locator('.latest .txn').first().textContent(),
  );
  check(
    'the row actually changed',
    wasFirst !== (await page.locator('.latest .txn').first().textContent()).trim(),
  );

  // --- a dialog holds the page still ---------------------------------------
  await page.evaluate(() => window.scrollTo(0, 60));
  await page.locator('.latest .txn').first().click();
  await page.waitForSelector('.modal', { timeout: 8000 });
  const held = await page.evaluate(() => window.scrollY);
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(300);
  check(
    'the page cannot scroll behind an open dialog',
    (await page.evaluate(() => window.scrollY)) === held,
  );
  await page.click('.modal button[aria-label="Close"]');
  await page.waitForTimeout(300);
  check(
    'and it is handed back when the dialog closes',
    (await page.evaluate(() => document.body.style.overflow)) === '',
  );

  // --- an account's own screen ---------------------------------------------
  await go('Home');
  await page.locator('.account-row:not(.add)').first().click();
  await page.waitForSelector('.account-page', { timeout: 8000 });
  await page.waitForTimeout(700);
  check('an account row opens its own screen', (await page.locator('.account-page').count()) === 1);
  check(
    'the account screen lists that account’s entries',
    (await page.locator('.ledger-table').textContent()).includes('Salary'),
  );
  check(
    'and the ledger ends at the opening balance',
    (await page.locator('.txn.opening').count()) === 1,
  );
  check(
    'the top bar names the account',
    (await page.locator('.page-title').textContent()).length > 0,
    await page.locator('.page-title').textContent(),
  );

  // --- adding from inside an account ---------------------------------------
  // In the top bar, not in a row of its own under it.
  check(
    'the account\u2019s + is in the top bar',
    (await page.locator('.topbar .gooey-desk').count()) === 1,
  );
  await openEntry(page, 'Spent');
  check('its Spent ball opens the Spent popup', (await page.locator('.sheet.open').count()) === 1);
  check(
    'and it is preset to that account',
    Boolean(await page.locator('.sheet select').first().inputValue()),
  );

  await page.locator('.sheet input[aria-label="Amount"]').fill('60');
  await pickCategory(page, 'Fuel');
  await page.click('.sheet .pop-foot .go');
  await page.waitForTimeout(1600);
  check('the sheet saves and closes', (await page.locator('.sheet.open').count()) === 0);
  await go('Activity');
  check(
    'the entry it made is in the list',
    (await page.locator('.txn', { hasText: 'Fuel' }).count()) === 1,
  );

  // Every row carries an icon worked out from what it was called, and every
  // account row one for what kind of account it is. A row with no tile is a
  // row the list cannot be scanned by.
  const txnCount = await page.locator('.txn:not(.empty)').count();
  check(
    'every entry has an icon tile',
    (await page.locator('.txn:not(.empty) .tile svg').count()) === txnCount,
    `${await page.locator('.txn:not(.empty) .tile svg').count()} of ${txnCount}`,
  );
  check(
    'the salary is tinted as money coming in',
    (await page.locator('.txn .tile.in').count()) >= 1,
  );
  await go('Home');
  const accountCount = await page.locator('.account-row:not(.add)').count();
  check(
    'every account has one too',
    (await page.locator('.account-row:not(.add) .tile svg').count()) === accountCount,
    `${await page.locator('.account-row:not(.add) .tile svg').count()} of ${accountCount}`,
  );
  check(
    'and each person has an initial',
    (await page.locator('.person-head .avatar').count()) >= 1,
  );

  // The row itself opens the editor, which is the only way in on a phone —
  // the two icon buttons are hidden there because they cost every entry a
  // second line.
  await go('Activity');
  await page.locator('.txn.tappable').first().click();
  await page.waitForSelector('.modal', { timeout: 8000 });
  check('tapping an entry opens the editor', (await page.locator('.modal').count()) === 1);
  check(
    'and delete is inside it rather than only on the row',
    (await page.locator('.modal button:has-text("Delete")').count()) === 1,
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  check('the app names itself', (await page.locator('.brand .wordmark').textContent()) === 'Bayt');

  // --- moving money between accounts ---------------------------------------
  await go('Home');
  await page.hover('.gooey-desk .gooey-main');
  await page.waitForTimeout(700);
  check(
    'the + offers spent, received and moved as three balls',
    (await page.locator('.gooey-desk.open .gooey-opt').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))).join(',') === 'Spent,Received,Moved',
  );
  await page.locator('.gooey-desk .gooey-opt[data-kind="transfer"]').click();
  await page.waitForSelector('.sheet.open', { timeout: 8000 });
  check('Moved opens its own popup', (await page.locator('.sheet.open .pop-title b').textContent()).trim() === 'Moved');
  check('which asks where the money goes instead of a category',
    (await page.locator('.sheet select[aria-label="Category"]').count()) === 0 &&
      (await page.locator('.sheet select[aria-label="To account"]').count()) === 1);
  check('the button says what it will do', (await page.locator('.sheet .pop-foot .go').textContent()).trim() === 'Move money');
  await page.locator('.sheet input[aria-label="Amount"]').fill('500');
  await page.locator('.sheet .pop-foot .go').click();
  await page.waitForTimeout(1800);
  check('a move to one account is done in the sheet', (await page.locator('.sheet.open').count()) === 0);
  await go('Activity');
  check(
    'a transfer records both sides',
    (await page.locator('.txn b', { hasText: /^(To|From) / }).count()) === 2,
    await page.locator('.txn-list').textContent(),
  );

  // --- what a person's total is made of ------------------------------------
  await go('Home');
  // One currency, so there is nothing to break down and nothing is said.
  check(
    'a single-currency person gets no breakdown',
    (await page.locator('.person .holdings').count()) === 0,
  );

  // Add an account in another currency and the total explains itself.
  await page.locator('.account-row.add').first().click();
  await page.waitForSelector('.modal');
  await page.locator('.modal input[placeholder^="e.g."]').fill('Meezan Savings');
  await page.locator('.modal select').first().selectOption('PKR');
  await page.locator('.modal input[type="number"]').first().fill('100000');
  await page.click('.modal button:has-text("Save")');
  await page.waitForTimeout(1800);

  const holdings = await page.locator('.person .holdings').first().textContent();
  check(
    'two currencies are broken down under the total',
    holdings.includes('AED') && holdings.includes('PKR'),
    holdings,
  );
  check(
    'and only the person who holds both gets one',
    (await page.locator('.person .holdings').count()) === 1,
  );

  // --- recurring, and how it shows on the dashboard ------------------------
  await page.click('.side-nav button:has-text("Recurring")');
  await page.waitForSelector('.txn-list');
  // The action is in the top bar now, not in a strip of its own under it.
  check(
    'recurring adds from the top bar',
    (await page.locator('.topbar button:has-text("Add item")').count()) === 1,
  );
  await page.click('.topbar button:has-text("Add item")');
  await page.waitForSelector('.modal');
  await page.locator('.modal input[aria-label="Amount"]').fill('56');
  await page.locator('.modal input[placeholder^="e.g."]').fill('Netflix');
  await page.click('.modal button:has-text("Add")');
  await page.waitForTimeout(1600);
  check('a subscription can be added', (await page.locator('.txn:not(.empty)').count()) === 1);
  // It starts this month, so stopping it would remove it outright — which is
  // what delete does. One outcome gets one button.
  check(
    'a not-yet-charged item offers no Stop, only Delete',
    (await page.locator('.recurring-lists .txn button:has-text("Stop")').count()) === 0,
  );
  check(
    'the page leads with what is committed every month',
    /Committed every month/.test(await page.locator('.recurring-hero').textContent()) &&
      // Against what arrives, when something recurring does; otherwise the
      // yearly figure, which is the one that makes people cancel things.
      /a year|spoken for/.test(await page.locator('.recurring-hero').textContent()),
    await page.locator('.recurring-hero').textContent(),
  );

  // Editing one — the thing the old page promised in writing and could not do.
  await page
    .locator('.txn', { hasText: 'Netflix' })
    .first()
    .locator('button[title="Edit"]')
    .click();
  await page.waitForSelector('.modal');
  await page.locator('.modal input[aria-label="Amount"]').fill('62');
  // "Update", not "Save" — editing a recurring item changes it from this month
  // on rather than overwriting what it used to cost.
  await page.click('.modal button:has-text("Update")');
  await page.waitForTimeout(1600);
  check(
    'a recurring item can be edited',
    (await page.locator('.txn', { hasText: 'Netflix' }).first().textContent()).includes('62'),
    await page.locator('.txn', { hasText: 'Netflix' }).first().textContent(),
  );

  // Stopping is not deleting — but it only has something to keep once the item
  // has actually run, so this steps forward a month first. Stopped from
  // September, August keeps its charge and the item moves to Stopped.
  await pickMonth(page, +1);
  await page
    .locator('.txn', { hasText: 'Netflix' })
    .first()
    .locator('button:has-text("Stop")')
    .click();
  await page.waitForTimeout(1600);
  check('stopping moves it out of Going out', (await page.locator('.txn.ended').count()) === 1);
  check(
    'and says which month it stopped in',
    (await page.locator('.txn.ended').first().textContent()).includes('stopped'),
    await page.locator('.txn.ended').first().textContent(),
  );

  await page.locator('.txn.ended').first().locator('button:has-text("Restart")').click();
  await page.waitForTimeout(1600);
  check('restarting brings it back', (await page.locator('.txn.ended').count()) === 0);
  await backToThisMonth(page);

  await page.click('.side-nav button:has-text("Home")');
  await page.waitForTimeout(1600);
  const flowAfter = await page.locator('.card:has(.breakdown)').textContent();
  check(
    'the month card counts the subscription',
    flowAfter.includes('1 item'),
    flowAfter.slice(0, 200),
  );

  await page.locator('.account-row:not(.add)').first().click();
  await page.waitForSelector('.account-page', { timeout: 8000 });
  await page.waitForTimeout(700);
  check(
    'the subscription is listed above the account’s ledger',
    (await page.locator('.account-page').textContent()).includes('Netflix'),
  );
  // Back is the breadcrumb in the top bar now.
  await page.click('.page-title .crumb');
  await page.waitForTimeout(600);

  // --- a transfer opened from inside an account ----------------------------
  // An account's ledger holds one side of a transfer; the editor needs both,
  // because a transfer is edited as a pair. Opening one with only the near leg
  // threw inside render, which unmounts the app and leaves a blank page.
  await go('Home');
  await page.locator('.account-row:not(.add)').first().click();
  await page.waitForSelector('.account-page', { timeout: 8000 });
  await page.waitForTimeout(700);
  const transferRow = page.locator('.ledger-table .txn.tappable', { hasText: 'Transfer' }).first();
  if (await transferRow.count()) {
    await transferRow.click();
    await page.waitForTimeout(900);
    check('a transfer opens from inside an account', (await page.locator('.modal').count()) === 1);
    check(
      'the app is still on screen',
      (await page.evaluate(() => document.getElementById('root').innerHTML.length)) > 1000,
    );
    check(
      'and it is the pair editor, with both accounts named',
      (await page.locator('.modal').textContent()).includes('→'),
      (await page.locator('.modal').textContent()).replace(/\s+/g, ' ').slice(0, 80),
    );
    await page.click('.modal button[aria-label="Close"]');
    await page.waitForTimeout(400);
  }
  // --- does this match my bank? ----------------------------------------------
  // The bank's figure against bayt's: a difference becomes one correction that
  // moves the balance and is not spending; a match only marks it checked.
  const household = await page.evaluate(() => localStorage.getItem('budget.householdId'));
  const thisMonthKey = await page.evaluate(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const summaryNow = () =>
    page.evaluate(
      async ([hhId, m]) => (await fetch(`/api/summary/${m}`, { headers: { 'X-Household-Id': hhId } })).json(),
      [household, thisMonthKey],
    );
  check('the account says it has not been checked against the bank',
    /Not checked against the bank/.test(await page.locator('.account-page .checked-line').textContent()));
  await page.click('.account-page .check-bank-open');
  await page.waitForSelector('.modal .check-bank', { timeout: 8000 });
  const checkedName = (await page.locator('.modal').textContent()).match(/Does this match your bank\?\s*(.+?) · /)?.[1]
    ?? '';
  const before8 = await summaryNow();
  const acct8 = before8.persons.flatMap((p) => p.accounts).find((a) => checkedName.includes(a.name));
  check('it opens on the account, with bayt’s figure beside the box', Boolean(acct8), checkedName);
  const bankBox = page.locator('.modal input[type="number"]');
  await bankBox.fill(String(Math.round((acct8.balance - 12.5) * 100) / 100));
  await page.waitForTimeout(200);
  check('a figure that differs shows the difference as you type',
    (await page.locator('.check-bank-figures b.differs').count()) === 1 &&
      /Correct balance/.test(await page.locator('.modal button[type="submit"]').textContent()),
    await page.locator('.modal').textContent());
  await bankBox.fill(String(acct8.balance));
  await page.waitForTimeout(200);
  check('the same figure says there is no difference',
    (await page.locator('.check-bank-figures b.matches').textContent()) === 'None' &&
      /Mark as checked/.test(await page.locator('.modal button[type="submit"]').textContent()));
  await bankBox.fill(String(Math.round((acct8.balance - 12.5) * 100) / 100));
  await page.click('.modal button[type="submit"]');
  await page.waitForTimeout(1500);
  const after8 = await summaryNow();
  const acctAfter = after8.persons.flatMap((p) => p.accounts).find((a) => a.id === acct8.id);
  check('saving corrects the balance to the bank’s', Math.abs(acctAfter.balance - (acct8.balance - 12.5)) < 0.001,
    `${acct8.balance} -> ${acctAfter.balance}`);
  check('and the month’s spending does not count it', after8.household.expenses === before8.household.expenses,
    `${before8.household.expenses} -> ${after8.household.expenses}`);
  check('the account now says it matched the bank',
    /Matched the bank/.test(await page.locator('.account-page .checked-line').textContent()));
  const correctionRow = page.locator('.account-page .txn.tappable', { hasText: 'Balance correction' }).first();
  check('the correction is in the account’s ledger', (await correctionRow.count()) === 1);
  await page.locator('.toast-close').first().click().catch(() => {});
  await correctionRow.click();
  await page.waitForTimeout(600);
  check('opening it explains it rather than offering to edit it',
    /Balance correction/.test(await page.locator('.modal').textContent()) &&
      /cannot be edited/.test(await page.locator('.modal').textContent()));
  await page.click('.modal button.danger');
  await page.waitForTimeout(1500);
  const undone = (await summaryNow()).persons.flatMap((p) => p.accounts).find((a) => a.id === acct8.id);
  check('deleting it puts the balance back', Math.abs(undone.balance - acct8.balance) < 0.001,
    `${acct8.balance} -> ${undone.balance}`);
  check('and the account is no longer marked checked',
    /Not checked against the bank/.test(await page.locator('.account-page .checked-line').textContent()));
  await page.locator('.toast-close').first().click().catch(() => {});
  await page.click('.account-page .check-bank-open');
  await page.waitForSelector('.modal .check-bank', { timeout: 8000 });
  await page.locator('.modal input[type="number"]').fill(String(acct8.balance));
  await page.click('.modal button[type="submit"]');
  await page.waitForTimeout(1500);
  check('a figure that matches marks it checked and writes nothing',
    /Matched the bank/.test(await page.locator('.account-page .checked-line').textContent()) &&
      (await page.locator('.account-page .txn', { hasText: 'Balance correction' }).count()) === 0);
  await page.locator('.toast-close').first().click().catch(() => {});

  await page.click('.page-title .crumb');
  await page.waitForTimeout(600);
  check('and on Home its row carries the tick and the day',
    (await page.locator('.account-row .meta .checked').count()) === 1);

  // --- the reveal does not survive leaving the app --------------------------
  // Revealing a balance is a decision about the room you are in; switching
  // apps, locking the phone or handing it over takes you out of that room.
  //
  // Headless Chromium reports a page as visible even behind another tab, so it
  // will not raise the event on its own here. The state is overridden and the
  // real event dispatched — which is exactly what the app listens for.
  const setVisibility = (state) =>
    page.evaluate((v) => {
      Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);

  check(
    'amounts are showing to start with',
    !(await page.locator('.hero .value').textContent()).includes('•'),
    await page.locator('.hero .value').textContent(),
  );
  // How long a real digit is still readable anywhere on the page after the app
  // is told it is no longer on screen. The dust runs for about a second, and
  // for that second the figure is coming apart but perfectly legible — which
  // is the second somebody else is holding the phone.
  const timeToHide = () =>
    page.evaluate(
      () =>
        new Promise((res) => {
          const showing = () =>
            [...document.querySelectorAll('.money')].some((e) => /\d/.test(e.textContent)) ||
            document.querySelectorAll('canvas.dust').length > 0;
          const t0 = performance.now();
          Object.defineProperty(document, 'visibilityState', {
            value: 'hidden',
            configurable: true,
          });
          document.dispatchEvent(new Event('visibilitychange'));
          const stop = setInterval(() => {
            if (!showing()) {
              clearInterval(stop);
              res(Math.round(performance.now() - t0));
            } else if (performance.now() - t0 > 4000) {
              clearInterval(stop);
              res(-1);
            }
          }, 16);
        }),
    );

  const hiddenIn = await timeToHide();
  check(
    'backgrounding the app hides them at once, not over a second of animation',
    hiddenIn >= 0 && hiddenIn < 250,
    `${hiddenIn}ms`,
  );
  check(
    'backgrounding the app hides them again',
    (await page.locator('.hero .value').textContent()).includes('•'),
    await page.locator('.hero .value').textContent(),
  );

  await page.click('button[aria-label="Show amounts"]');
  await page.waitForTimeout(1600);

  // The dust is for the tap you chose to make, and it must survive all of this.
  await page.click('button[aria-label="Hide amounts"]');
  await page.waitForTimeout(120);
  check(
    'a deliberate tap still turns them to dust',
    (await page.locator('canvas.dust').count()) > 0,
    `${await page.locator('canvas.dust').count()} layers`,
  );
  await page.waitForTimeout(1400);
  await page.click('button[aria-label="Show amounts"]');
  await page.waitForTimeout(1600);

  // Coming back fires the same event with "visible". Re-masking on that would
  // undo the tap that had just been made.
  await setVisibility('visible');
  await page.waitForTimeout(500);
  check(
    'and coming back does not undo the tap that showed them',
    !(await page.locator('.hero .value').textContent()).includes('•'),
    await page.locator('.hero .value').textContent(),
  );

  // The iOS back/forward-cache case, which can skip the visibility change.
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.waitForTimeout(1400);
  check(
    'and a pagehide hides them too',
    (await page.locator('.hero .value').textContent()).includes('•'),
    await page.locator('.hero .value').textContent(),
  );
  await page.click('button[aria-label="Show amounts"]');
  await page.waitForTimeout(1600);

  // --- the eye must not move a scrollbar ------------------------------------
  // The dust drifts up and to the right, so from the figure nearest the right
  // edge it reached past it and grew the document — which showed a horizontal
  // scrollbar, and then a vertical one, for the length of the animation.
  const restW = await page.evaluate(() => document.documentElement.scrollWidth);
  await page.click('button[aria-label="Hide amounts"]');
  const grew = await page.evaluate(
    () =>
      new Promise((res) => {
        const start = document.documentElement.scrollWidth;
        let max = start;
        const stop = setInterval(() => {
          max = Math.max(max, document.documentElement.scrollWidth);
        }, 16);
        setTimeout(() => {
          clearInterval(stop);
          res(max);
        }, 900);
      }),
  );
  check('the eye never widens the page', grew === restW, `${grew} vs ${restW}`);
  check(
    'and the dust goes in a layer of its own',
    (await page.evaluate(() => {
      const l = document.querySelector('.dust-layer');
      return l ? getComputedStyle(l).position : null;
    })) === 'fixed',
  );
  await page.waitForTimeout(1200);
  await page.click('button[aria-label="Show amounts"]');
  await page.waitForTimeout(1600);

  // --- stats ---------------------------------------------------------------
  await page.click('.side-nav button:has-text("Stats")');
  await page.waitForTimeout(1200);
  check('stats shows six cards', (await page.locator('.chart').count()) === 6);
  const columns = await page.evaluate(
    () => getComputedStyle(document.querySelector('.charts')).gridTemplateColumns.split(' ').length,
  );
  check('and lays them out two to a row', columns === 2, `${columns} columns`);

  check('four figures head the page', (await page.locator('.kpi').count()) === 4);
  const kpiLabels = (await page.locator('.kpi .k').allTextContents()).join('|');
  check(
    'and they are in, out, kept and net worth',
    kpiLabels === 'Came in|Went out|Kept|Net worth',
    kpiLabels,
  );
  // Every tile has to say how it moved, or the figure is a number without a
  // direction — which is what the old Stats page already did.
  check('each says how it moved since last month', (await page.locator('.kpi .d').count()) === 4);
  // Kept only has a shape once two months have income to work it out from, so
  // a brand-new household draws three of the four.
  const minis = await page.locator('.kpi .mini').count();
  check('and the money figures carry a sparkline', minis >= 3, `${minis} of 4`);

  // The donut moved from hand-drawn <circle> strokes to a real bklit
  // PieChart, which draws each slice as two <path> elements — the visible
  // arc, and a transparent one sized to the full slice that carries the
  // hover events so a thin ring is still easy to point at. Only the first
  // is a slice as far as this check is concerned.
  const slices = await page.locator('.donut path:not([fill="transparent"])').count();
  const legend = await page.locator('.donut-legend li').count();
  check(
    'where it went is a donut with a legend per slice',
    slices > 0 && slices === legend,
    `${slices} slices, ${legend} legend rows`,
  );

  // Those transparent hit paths are only reachable if nothing lies over them.
  // The centre label is positioned across the whole donut, hole and ring
  // alike, so without `pointer-events: none` it swallows every one of them and
  // the ring answers only when its legend is hovered — which is a legend that
  // works, not a chart that does.
  const donutBox = await page.locator('.donut').boundingBox();
  const centreSays = () => page.locator('.donut-centre').textContent();
  const donutResting = await centreSays();
  // Halfway out along the ring, at one o'clock: inside every slice's arc
  // whatever the data divides it into.
  const reach = donutBox.width * 0.38 * Math.SQRT1_2;
  await page.mouse.move(donutBox.x + donutBox.width / 2 + reach, donutBox.y + donutBox.height / 2 - reach);
  await page.waitForTimeout(400);
  const donutHovered = await centreSays();
  const litRows = await page.locator('.donut-legend li.on').count();
  check(
    'pointing at the ring itself names the slice, not only its legend row',
    donutHovered !== donutResting && litRows === 1,
    `${donutResting} -> ${donutHovered}, ${litRows} legend rows lit`,
  );
  await page.mouse.move(4, 4);
  await page.waitForTimeout(300);

  // A tile's trend badge is not drawn for every point — the first month of the
  // year has nothing before it to have moved from — so unless its slot is held
  // open the header row is one height with it and another without, and running
  // the cursor along the sparkline nudges the figure, the caption and the
  // shape itself up the card and back.
  const headRoom = await page.evaluate(() => {
    const head = document.querySelector('.kpi-head');
    const probe = document.createElement('span');
    probe.className = 'kpi-badge up';
    probe.textContent = '↑ 9%';
    head.appendChild(probe);
    const withBadge = head.getBoundingClientRect().height;
    const badge = probe.getBoundingClientRect().height;
    probe.remove();
    return { withBadge, without: head.getBoundingClientRect().height, badge };
  });
  check(
    'a tile keeps its shape whether or not it is showing a trend badge',
    headRoom.withBadge === headRoom.without,
    `${headRoom.without}px without, ${headRoom.withBadge}px with a ${headRoom.badge}px badge`,
  );

  // bklit measures an all-positive series from zero, so a month with nothing
  // in it plots on the chart's floor. If the floor is the last row of pixels
  // the stroke is cut in half down its whole length — which is most of the
  // length, on a household that has only just started recording.
  const floor = await page.evaluate(() => {
    const svg = document.querySelector('.kpi .mini svg');
    // What the chart plots inside its own margins: the transparent rect it
    // lays down to catch the pointer is exactly that area.
    const plot = svg.querySelector('g > rect[fill="transparent"]');
    const line = [...svg.querySelectorAll('path')].find((p) => p.getAttribute('stroke-width'));
    return {
      room: svg.getBoundingClientRect().bottom - plot.getBoundingClientRect().bottom,
      half: Number(line.getAttribute('stroke-width')) / 2,
    };
  });
  check(
    'and a sparkline sitting on its floor is still a whole line',
    floor.room >= floor.half,
    `${floor.room}px under the floor, ${floor.half}px of stroke to fit`,
  );

  // Six cards ending at six different heights reads as a page that failed to
  // lay itself out. Each row takes its tallest.
  const cardHeights = await page.evaluate(() =>
    [...document.querySelectorAll('.chart')].map((el) =>
      Math.round(el.getBoundingClientRect().height),
    ),
  );
  check(
    'and the two cards in a row are the same height',
    cardHeights.length === 6 &&
      cardHeights[0] === cardHeights[1] &&
      cardHeights[2] === cardHeights[3] &&
      cardHeights[4] === cardHeights[5],
    cardHeights.join(' / '),
  );

  // Twelve months of bars are drawn to be taken in together; without a scale
  // beside them the only way to learn what any one of them is worth is to
  // hover it, one at a time, which is the opposite of what the shape is for.
  // Both axes label themselves with the same class, so the months have to be
  // filtered out: what is being asked here is whether a share scale is there
  // at all, beside the twelve names that were already.
  const keptScale = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.chart')].find((el) =>
      el.querySelector('h3').textContent.includes('Kept'),
    );
    return [...card.querySelectorAll('.text-chart-label')]
      .map((el) => el.textContent.trim())
      .filter((label) => /^-?\d+%$/.test(label));
  });
  check(
    'kept over time can be read without hovering it',
    keptScale.length > 1,
    keptScale.join(' ') || 'no share scale',
  );

  // "Went out" means spending plus what the recurring items took — the figure
  // in the tile, and the arithmetic behind the share chart. In and out used to
  // draw only the spending under that name, with subscriptions as a third bar
  // beside it, so the same two words carried two numbers a hand's width apart.
  // Hovering the last band is the month the tile is reporting, so the two have
  // to land on the same figure.
  const agreement = await page.evaluate(async () => {
    const card = document.querySelectorAll('.chart')[0];
    // The plot is the transparent rect the chart lays inside its margins; its
    // right-hand edge is the last month, whatever the card's own size.
    const plot = card.querySelector('svg g > rect[fill="transparent"]');
    const box = plot.getBoundingClientRect();
    const x = box.right - 3;
    const y = box.top + box.height / 2;
    for (const type of ['pointerover', 'pointermove', 'mouseover', 'mousemove']) {
      plot.dispatchEvent(
        new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true }),
      );
    }
    await new Promise((done) => setTimeout(done, 500));

    const row = [...document.querySelectorAll('.flex.items-center.justify-between')].find((el) =>
      el.textContent.includes('Went out'),
    );
    const digits = row ? row.textContent.replace(/[^0-9]/g, '') : '';
    const tile = [...document.querySelectorAll('.kpi')].find((el) =>
      el.querySelector('.k').textContent.includes('Went out'),
    );
    const flow = tile.querySelector('.v number-flow-react');
    return {
      chart: digits ? Number(digits) : null,
      // The tile's figure rolls rather than prints, so it is read from the
      // data the roll was built from rather than off the screen.
      tile: flow ? Math.round(JSON.parse(flow.getAttribute('data')).value) : null,
    };
  });
  check(
    'the chart and the tile agree on what went out',
    agreement.chart !== null && agreement.chart === agreement.tile,
    `chart ${agreement.chart}, tile ${agreement.tile}`,
  );
  await page.mouse.move(4, 4);
  await page.waitForTimeout(300);

  // --- the month, and coming back to today ---------------------------------
  // On Activity, not Home: Home holds no entry rows, so counting them there
  // would pass for last month whether the month selector worked or not.
  await go('Activity');
  await pickMonth(page, -1);
  check(
    'last month has none of this month’s entries',
    (await page.locator('.txn:not(.empty)').count()) === 0,
  );
  await backToThisMonth(page);
  check('one tap comes back to this month', (await page.locator('.txn:not(.empty)').count()) > 0);

  // Picks an account by name rather than position, so adding one somewhere
  // else in this suite cannot silently point these at the wrong pot.
  const pickIn = async (select, name) => {
    const options = await select.locator('option').allTextContents();
    await select.selectOption({ index: options.findIndex((text) => text.includes(name)) });
  };

  // --- a cross-currency move suggests what will arrive ----------------------
  // Needs a rate to suggest from, and this machine has no internet, so the
  // manual override stands in for the one the app would normally fetch.
  await page.evaluate(
    async (household) => {
      await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Household-Id': String(household) },
        body: JSON.stringify({ manualRates: { PKR: 0.0131 } }),
      });
    },
    await page.evaluate(() => localStorage.getItem('budget.householdId')),
  );
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.hero', { timeout: 15000 });
  await page.click('button[aria-label="Show amounts"]');
  await page.waitForTimeout(1600);

  await openTransfer(page);
  await page.waitForSelector('.modal');
  const legs = page.locator('.modal select');
  await pickIn(legs.nth(0), 'Main Account');
  await pickIn(legs.nth(1), 'Meezan Savings');
  await page.locator('.modal input[type="number"]').first().fill('1000');
  await page.waitForTimeout(400);

  const arriving = page.locator('.modal input[type="number"]').nth(1);
  check(
    'the arriving amount is filled in from the rate',
    Number(await arriving.inputValue()) > 76000,
    await arriving.inputValue(),
  );
  check(
    'and it says the figure is an estimate',
    (await page.locator('.modal').textContent()).includes('Estimated at today'),
  );
  check(
    'the implied rate is spelled out',
    (await page.locator('.modal').textContent()).includes('1 AED ='),
    (await page.locator('.modal').textContent()).slice(-160),
  );

  // Typing your own stops the estimate overwriting it.
  await arriving.fill('70000');
  await page.waitForTimeout(300);
  await page.locator('.modal input[type="number"]').first().fill('1200');
  await page.waitForTimeout(400);
  check(
    'once you type your own, the estimate leaves it alone',
    (await arriving.inputValue()) === '70000',
    await arriving.inputValue(),
  );
  // And says how that compares: 70,000 for 1,200 is 58.33 a dirham against
  // the 76.34 the app has, which is about 24% under. The app's rate here is
  // one typed in Settings, and it is called that rather than the market.
  const against = (await page.locator('.modal .rate-got-now').textContent().catch(() => '')) || '';
  check('it says how the rate typed compares, and by how much', /2[34]% below your set rate/.test(against) && /less than at/.test(against), against);

  // --- one source, several destinations -----------------------------------
  // The reason the total is computed here and not just on the server: four
  // amounts that are each affordable are not the same as four that are
  // affordable together, and you should find that out while you are typing.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // The salary basis is recurring income paid into the source account, so the
  // account needs one before there is anything to measure against.
  const hh = await page.evaluate(() => localStorage.getItem('budget.householdId'));
  const mainAccountId = await page.evaluate(async (id) => {
    const r = await fetch('/api/accounts', { headers: { 'X-Household-Id': id } });
    const list = await r.json();
    return list.find((a) => a.name === 'Main Account').id;
  }, hh);

  await openTransfer(page);
  await page.waitForSelector('.modal');
  await pickIn(page.locator('.modal select').nth(0), 'Main Account');
  await page.waitForTimeout(300);
  check(
    'with no recurring income into it, Salary is not offered',
    await page.locator('.basis button:has-text("Salary")').isDisabled(),
  );

  const destinations = await page
    .locator('.split-row select')
    .first()
    .evaluate((s) => [...s.options].slice(1).map((o) => o.value));
  const addRow = async (index, value, amount) => {
    if (index > 0) await page.click('button:has-text("Add another account")');
    const row = page.locator('.split-row').nth(index);
    await row.locator('select').selectOption(value);
    await row.locator('.split-amount').fill(String(amount));
    await page.waitForTimeout(200);
  };

  await addRow(0, destinations[0], 1000);
  // An unfinished row holds the send. Sending anyway and dropping it silently
  // would mean asking for two destinations and getting one, with nothing said.
  await page.click('button:has-text("Add another account")');
  await page.waitForTimeout(300);
  check(
    'a row with no account yet disables the transfer',
    await page.locator('.modal button[type="submit"]').isDisabled(),
  );
  await page.locator('.split-row').nth(1).locator('select').selectOption(destinations[1]);
  await page.waitForTimeout(300);
  check(
    'and an account with no amount still disables it',
    await page.locator('.modal button[type="submit"]').isDisabled(),
  );
  check(
    'with a word on why',
    (await page.locator('.modal').textContent()).includes(
      'Every row needs an account and an amount',
    ),
  );
  await page.locator('.split-row').nth(1).locator('.split-amount').fill('2000');
  await page.waitForTimeout(300);
  check(
    'rows can be added for more than one destination',
    (await page.locator('.split-row').count()) === 2,
  );
  check(
    'the running total is what they come to',
    (await page.locator('.split-total').textContent()).replace(/\s+/g, '').includes('3,000'),
    (await page.locator('.split-total').textContent()).replace(/\s+/g, ' '),
  );
  const canSend = !(await page.locator('.modal button[type="submit"]').isDisabled());
  check('and it can be sent while it fits', canSend);

  // Now push it past the balance.
  await page.locator('.split-row').nth(1).locator('.split-amount').fill('9999999');
  await page.waitForTimeout(400);
  check(
    'going over the balance is flagged',
    (await page.locator('.split-total.over').count()) === 1,
  );
  check(
    'it says how far over',
    /more than/.test(await page.locator('.split-total').textContent()),
    (await page.locator('.split-total').textContent()).replace(/\s+/g, ' '),
  );
  check(
    'and the transfer button is disabled',
    await page.locator('.modal button[type="submit"]').isDisabled(),
  );

  // Bring it back and the button comes back with it.
  await page.locator('.split-row').nth(1).locator('.split-amount').fill('2000');
  await page.waitForTimeout(400);
  check(
    'reducing it enables the button again',
    !(await page.locator('.modal button[type="submit"]').isDisabled()),
  );
  check('and clears the warning', (await page.locator('.split-total.over').count()) === 0);

  // A row removed comes back out of the total.
  await page.locator('.split-row').nth(1).locator('button[aria-label^="Remove"]').click();
  await page.waitForTimeout(300);
  check('removing a row drops it from the total', (await page.locator('.split-row').count()) === 1);
  check(
    'and the total follows',
    (await page.locator('.split-total').textContent()).replace(/\s+/g, '').includes('1,000'),
    (await page.locator('.split-total').textContent()).replace(/\s+/g, ' '),
  );

  // --- shares, and what they are shares of --------------------------------
  // The basis only decides what the percentages are measured against. It is
  // never sent and never stored, so nothing below it changes what lands.
  check(
    'shares are measured against the balance by default',
    (await page.locator('.basis button.active').textContent()).includes('This balance'),
  );

  // Pay a recurring salary into that account and it becomes measurable.
  await page.evaluate(
    async ([id, accountId, m]) => {
      await fetch('/api/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Household-Id': id },
        body: JSON.stringify({
          account_id: accountId,
          name: 'Salary',
          amount: 20000,
          cycle: 'monthly',
          direction: 'income',
          start_month: m,
          category: 'Salary',
        }),
      });
    },
    [hh, mainAccountId, await page.evaluate(() => new Date().toISOString().slice(0, 7))],
  );
  // Reopening remounts the dialog, which is what re-reads the recurring list.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await openTransfer(page);
  await page.waitForSelector('.modal');
  await pickIn(page.locator('.modal select').nth(0), 'Main Account');
  await page.waitForTimeout(700);

  check(
    'once income is paid into it, Salary can be chosen',
    !(await page.locator('.basis button:has-text("Salary")').isDisabled()),
  );
  await page.click('.basis button:has-text("Salary")');
  await page.waitForTimeout(300);
  check(
    'and it reads the recurring income paid into that account',
    (await page.locator('.basis-figure').textContent()).includes(
      'recurring income paid into this account',
    ) && (await page.locator('.basis-figure').textContent()).replace(/\s+/g, '').includes('20,000'),
    (await page.locator('.basis-figure').textContent()).replace(/\s+/g, ' '),
  );

  // A fifth of twenty thousand is four thousand — arithmetic anyone can check.
  const destAgain = await page
    .locator('.split-row select')
    .first()
    .evaluate((s) => [...s.options].slice(1).map((o) => o.value));
  await page.locator('.split-row').nth(0).locator('select').selectOption(destAgain[0]);
  await page.locator('.split-row').nth(0).locator('.split-amount').fill('4000');
  await page.waitForTimeout(400);
  check(
    'a row shows its share of the salary',
    (await page.locator('.split-share').first().textContent()).trim() === '20%',
    (await page.locator('.split-share').first().textContent()).trim(),
  );
  check(
    'and the total says what share it is',
    /20% of salary/.test((await page.locator('.split-total').textContent()).replace(/\s+/g, ' ')),
    (await page.locator('.split-total').textContent()).replace(/\s+/g, ' '),
  );

  // Switching to shares rewrites what is typed rather than rereading it.
  const asAmount = await page.locator('.split-amount').first().inputValue();
  await page.click('.enter-as button:has-text("Enter shares")');
  await page.waitForTimeout(400);
  const asShare = await page.locator('.split-amount').first().inputValue();
  check(
    'switching to shares converts what was typed',
    asShare !== asAmount && Number(asShare) > 0 && Number(asShare) < 100,
    `${asAmount} -> ${asShare}`,
  );
  check(
    'and the money is shown beside it instead',
    /\d/.test((await page.locator('.split-share').first().textContent()).trim()) &&
      !/%/.test((await page.locator('.split-share').first().textContent()).trim()),
    (await page.locator('.split-share').first().textContent()).trim(),
  );

  // A share typed against a custom figure is arithmetic anyone can check: half
  // of ten thousand is five thousand.
  await page.click('.basis button:has-text("Custom")');
  await page.waitForTimeout(300);
  await page.locator('.basis-figure input').fill('10000');
  await page.locator('.split-amount').first().fill('50');
  await page.waitForTimeout(400);
  check(
    'half of a custom ten thousand is five thousand',
    (await page.locator('.split-total').textContent()).replace(/\s+/g, '').includes('5,000'),
    (await page.locator('.split-total').textContent()).replace(/\s+/g, ' '),
  );

  // Back to amounts for the save below, so the figures are the plain ones.
  await page.click('.enter-as button:has-text("Enter amounts")');
  await page.click('.basis button:has-text("This balance")');
  await page.waitForTimeout(400);
  await page.locator('.split-row').nth(0).locator('.split-amount').fill('1000');
  await page.waitForTimeout(300);

  // And a real two-destination transfer lands as two separate transfers.
  await addRow(1, destinations[1], 500);
  const beforeSplit = await page.locator('.txn').count();
  await page.click('.modal button[type="submit"]');
  await page.waitForTimeout(2400);
  check('a split transfer saves', (await page.locator('.modal').count()) === 0);
  await go('Activity');
  const movedRows = await page.locator('.txn-table .txn', { hasText: 'To ' }).count();
  check('and shows as separate entries, one per destination', movedRows >= 2, String(movedRows));

  // The dialog closed itself on save, so there is nothing to cancel — and the
  // next block adds an account, which is done from Home.
  await go('Home');

  // --- the same as last month --------------------------------------------
  // A month-end allocation repeats with different amounts. Last month's moves
  // out of an account are offered as one press that fills the form in.
  const lastMonthKey = (() => {
    const d = new Date();
    const m = new Date(Date.UTC(d.getFullYear(), d.getMonth() - 1, 1));
    return `${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`;
  })();
  // Last month the account held nothing, and a move needs money to move, so
  // the same fifty comes in first: the account ends up where it was. The first
  // destination is the rupee account, so the move says what arrived.
  const seeded = await page.evaluate(async ([from, household, to, month]) => {
    await fetch('/api/transactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Household-Id': household },
      body: JSON.stringify({ account_id: from, month, kind: 'income', amount: 50, category: 'Salary' }),
    });
    const res = await fetch('/api/transactions/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Household-Id': household },
      body: JSON.stringify({ from_account_id: from, month, description: 'Last month', to: [{ account_id: Number(to), amount: 50, to_amount: 3800 }] }),
    });
    return `${res.status} ${await res.text()}`;
  }, [mainAccountId, hh, destinations[0], lastMonthKey]);
  check('a move can be recorded in last month', seeded.startsWith('201'), seeded);
  await openTransfer(page);
  await page.waitForSelector('.modal .repeat-last', { timeout: 10000 });
  const offer = await page.locator('.modal .repeat-last').textContent();
  check('Move money offers last month’s moves', /Same as/.test(offer) && offer.includes('50'), offer);
  await page.click('.modal .repeat-last');
  await page.waitForTimeout(400);
  check('pressing it fills in where the money came from',
    Number(await page.locator('.modal select').nth(0).inputValue()) === mainAccountId,
    await page.locator('.modal select').nth(0).inputValue());
  check('and where it went, with last month’s amount to start from',
    (await page.locator('.split-row').count()) === 1 &&
      (await page.locator('.split-row select').first().inputValue()) === String(destinations[0]) &&
      (await page.locator('.split-row .split-amount').first().inputValue()) === '50',
    `${await page.locator('.split-row').count()} rows`);
  check('and says it did, so the amounts get checked',
    /Filled in from/.test(await page.locator('.modal .repeat-note').textContent()));
  // Last month's move was 50 dirhams for 3,800 rupees, and it is listed under
  // the arriving amount as the rate actually got.
  const past = (await page.locator('.modal .rate-got-past').textContent().catch(() => '')) || '';
  check('the rates got before are listed under the arriving amount', /Your last rates/i.test(past) && past.includes('1 AED = 76'), past);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  // The same offer sits in the Moved popup, where most moves start, and opens
  // the full dialog already filled in.
  await openEntry(page, 'Moved');
  await page.waitForSelector('.sheet .move-repeat', { timeout: 10000 });
  check('the Moved popup offers it too', /Same as/.test(await page.locator('.sheet .move-repeat').textContent()));
  await page.click('.sheet .move-repeat');
  await page.waitForSelector('.modal .repeat-note', { timeout: 10000 });
  check('and opens Move money already filled in',
    (await page.locator('.split-row .split-amount').first().inputValue()) === '50');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // --- savings to savings is not saving -------------------------------------
  // Adding up only what arrives counted this as money saved, because the
  // destination reported it arriving and nothing reported it leaving.
  const addAccount = async (name, type, opening) => {
    await page.locator('.account-row.add').first().click();
    await page.waitForSelector('.modal');
    await page.locator('.modal input[placeholder^="e.g."]').fill(name);
    await page.locator('.modal select').nth(1).selectOption(type);
    await page.locator('.modal input[type="number"]').first().fill(String(opening));
    await page.click('.modal button:has-text("Save")');
    await page.waitForTimeout(1600);
  };

  const move = async (from, to, amount) => {
    await openTransfer(page);
    await page.waitForSelector('.modal');
    const both = page.locator('.modal select');
    await pickIn(both.nth(0), from);
    await pickIn(both.nth(1), to);
    await page.locator('.modal input[type="number"]').first().fill(String(amount));
    await page.click('.modal button:has-text("Transfer")');
    await page.waitForTimeout(1800);
  };

  // The month card's keys are one line each now, so the savings one is the
  // key that says Moved or From savings rather than a labelled block.
  const savingsTile = () =>
    page
      .locator('.breakdown .k')
      .filter({ hasText: /Moved|From savings/ })
      .first();

  // Intl separates the currency code from the number with a non-breaking
  // space, which does not compare equal to the one you type.
  const figure = async () =>
    (await savingsTile().locator('b').textContent()).replace(/\s+/g, ' ').trim();

  await addAccount('Rainy Day', 'savings', 5000);
  await addAccount('House Fund', 'savings', 0);

  await move('Rainy Day', 'House Fund', 1000);
  check(
    'moving between two savings accounts is not money saved',
    (await figure()) === 'AED 0',
    await savingsTile().textContent(),
  );

  // And the other direction, which the card could not say at all before.
  await move('Rainy Day', 'Main Account', 2000);
  check(
    'taking money out of savings says so',
    (await savingsTile().textContent()).includes('From savings'),
    await savingsTile().textContent(),
  );
  check('and shows it as a positive figure', (await figure()).includes('2,000'), await figure());

  // --- and it is hidden again next time --------------------------------------
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.hero', { timeout: 15000 });
  check(
    'a reload hides the amounts again',
    (await page.locator('.hero .value').textContent()).includes('•'),
  );

  finish();
  await browser.close();
})();

function finish() {
  console.log([...ok, ...bad].join('\n'));
  console.log(`\n${ok.length} passed, ${bad.length} failed`);
  process.exit(bad.length ? 1 : 0);
}

process.on('uncaughtException', (err) => {
  console.log([...ok, ...bad].join('\n'));
  console.log('\nSTOPPED: ' + err.message.split('\n')[0]);
  process.exit(1);
});
