const crypto = require('crypto');
const express = require('express');
const db = require('../db/pool');
const summaryService = require('../services/summaryService');
const notifyService = require('../services/notifyService');
const exchangeRateService = require('../services/exchangeRateService');
const settingsService = require('../services/settingsService');
const { h } = require('../util/route');

const router = express.Router();
const ENTRY_KINDS = ['income', 'expense'];

// A description is a line, not a document: long enough for "Weekly shop at
// Carrefour, split with Noor", short enough that a row can still show it.
// Trimmed so a stray space does not read as something written, and blank is
// stored as nothing rather than as an empty string that every reader then has
// to treat as missing.
const DESCRIPTION_MAX = 200;
function cleanDescription(value) {
  if (value == null) return null;
  const text = String(value).trim().slice(0, DESCRIPTION_MAX);
  return text || null;
}

// Every category this household has used, for the add sheet's dropdown, most
// used first. Per kind, because "Salary" in a list of places you spend money
// is noise. Counted over entries and recurring items both, so a category that
// only a subscription carries is still offered.
router.get(
  '/categories',
  h(async (req, res) => {
    const rows = await db.all(
      `SELECT kind, category, SUM(uses)::int AS uses, MAX(last_used) AS last_used FROM (
         SELECT t.kind, TRIM(t.category) AS category, COUNT(*) AS uses, MAX(t.month) AS last_used
           FROM transactions t JOIN accounts a ON a.id = t.account_id
          WHERE a.household_id = ? AND t.kind IN ('income', 'expense')
            AND t.category IS NOT NULL AND TRIM(t.category) <> ''
          GROUP BY t.kind, TRIM(t.category)
         UNION ALL
         SELECT CASE WHEN s.direction = 'income' THEN 'income' ELSE 'expense' END, TRIM(s.category), COUNT(*), MAX(s.start_month)
           FROM subscriptions s JOIN accounts a ON a.id = s.account_id
          WHERE a.household_id = ? AND s.category IS NOT NULL AND TRIM(s.category) <> ''
          GROUP BY 1, 2
       ) used
       GROUP BY kind, category
       ORDER BY uses DESC, last_used DESC, category`,
      [req.household.id, req.household.id]
    );
    res.json({
      expense: rows.filter((r) => r.kind === 'expense').map((r) => r.category),
      income: rows.filter((r) => r.kind === 'income').map((r) => r.category),
    });
  })
);

// The rates you actually got on moves from one currency to another, most
// recent first, each beside the market rate at the time. A move made before
// the market rate was kept borrows the rate the app recorded for its month,
// and says so; a month with nothing recorded has no comparison rather than a
// made-up one. Rates are in units of `to` per one `from`.
const RATES_GOT_LIMIT = 6;
router.get(
  '/rates-got',
  h(async (req, res) => {
    const from = String(req.query.from || '').toUpperCase();
    const to = String(req.query.to || '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to) || from === to) {
      return res.status(400).json({ error: 'from and to must be two different currency codes' });
    }
    const rows = await db.all(
      // The day it was entered stands for the day of the move only when it
      // falls in the move's own month; a move filed under November and typed
      // in on the third of December has its month and no day.
      `SELECT o.month,
              COALESCE(o.entry_date,
                CASE WHEN to_char(o.created_at, 'YYYY-MM') = o.month
                     THEN to_char(o.created_at, 'YYYY-MM-DD') END) AS date,
              o.amount AS sent, i.amount AS arrived, i.market_rate
         FROM transactions o
         JOIN transactions i ON i.transfer_id = o.transfer_id AND i.kind = 'transfer_in'
         JOIN accounts oa ON oa.id = o.account_id
         JOIN accounts ia ON ia.id = i.account_id
        WHERE o.kind = 'transfer_out' AND oa.household_id = ? AND ia.household_id = ?
          AND oa.currency = ? AND ia.currency = ? AND o.amount > 0 AND i.amount > 0
        ORDER BY o.month DESC, date DESC NULLS LAST, o.id DESC
        LIMIT ?`,
      [req.household.id, req.household.id, from, to, RATES_GOT_LIMIT]
    );

    const missing = [...new Set(rows.filter((r) => r.market_rate == null).map((r) => r.month))];
    let maps = {};
    if (missing.length) {
      const primary = await settingsService.primaryCurrency(req.household.id);
      maps = await exchangeRateService.getRateMaps([from, to], primary, missing, {
        householdId: req.household.id,
      });
    }
    // Only a rate that belongs to that month: a recorded one, or the live one
    // for the month still running. Today's rate standing in for last spring's
    // would make a comparison out of nothing.
    const fromMonth = (month) => {
      const map = maps[month];
      const ok = (info) =>
        info && info.rate > 0 && ['historical', 'live', 'same', 'cache'].includes(info.source);
      if (!map || !ok(map[from]) || !ok(map[to])) return null;
      return map[from].rate / map[to].rate;
    };

    res.json({
      from,
      to,
      moves: rows.map((r) => {
        const stored = r.market_rate != null;
        const market = stored ? r.market_rate : fromMonth(r.month);
        return {
          date: r.date,
          month: r.month,
          sent: r.sent,
          arrived: r.arrived,
          rate: r.arrived / r.sent,
          market,
          marketFrom: market == null ? null : stored ? 'day' : 'month',
        };
      }),
    });
  })
);

router.get(
  '/',
  h(async (req, res) => {
    const { accountId, month, personId } = req.query;
    // The household filter is not optional and is applied first, so no
    // combination of query parameters can widen the result past it.
    const where = ['a.household_id = ?'];
    const params = [req.household.id];

    if (accountId) {
      where.push('t.account_id = ?');
      params.push(accountId);
    }
    if (month) {
      where.push('t.month = ?');
      params.push(month);
    }
    if (personId) {
      where.push('a.person_id = ?');
      params.push(personId);
    }

    const sql = `SELECT t.*, a.name AS account_name, a.currency, a.person_id,
                        u.username AS created_by_username
                 FROM transactions t
                 JOIN accounts a ON a.id = t.account_id
                 LEFT JOIN users u ON u.id = t.created_by
                 WHERE ${where.join(' AND ')}
                 ORDER BY t.id DESC`;
    res.json(await db.all(sql, params));
  })
);

// Single-account entries only. Transfers go through POST /transfer so both
// legs are always written together.
router.post(
  '/',
  h(async (req, res) => {
    const {
      account_id: accountId,
      month,
      kind,
      amount,
      category = null,
      description = null,
      entry_date: entryDate = null,
    } = req.body;

    if (!accountId || !month || !ENTRY_KINDS.includes(kind)) {
      return res
        .status(400)
        .json({ error: `account_id, month and kind (${ENTRY_KINDS.join(' or ')}) are required` });
    }
    if (typeof amount !== 'number' || !(amount > 0)) {
      return res.status(400).json({ error: 'amount must be a positive number' });
    }
    if (
      !(await db.get('SELECT id FROM accounts WHERE id = ? AND household_id = ?', [
        accountId,
        req.household.id,
      ]))
    ) {
      return res.status(404).json({ error: 'account not found' });
    }

    const row = await db.get(
      `INSERT INTO transactions (account_id, month, kind, amount, category, description, entry_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [accountId, month, kind, amount, category, cleanDescription(description), entryDate, req.user.id]
    );

    res.status(201).json(row);
  })
);

// A transfer is two linked rows sharing a transfer_id. Cross-currency transfers
// take a separate to_amount, since the receiving account is denominated
// differently.
//
// One source, one or many destinations. Splitting a salary across four accounts
// is four ordinary transfers, each with its own id, exactly as making them one
// at a time would produce — the only thing the batch adds is that they are
// checked and written together.
//
// Which matters, because the check is the reason this is one request. Four
// separate calls each pass their own "is there enough?" against the same
// starting balance, so four times five thousand leaves an account holding six
// thousand and every one of them is allowed. The sum is what has to fit, and
// either all of them are written or none are.
router.post(
  '/transfer',
  h(async (req, res) => {
    const {
      from_account_id: fromId,
      to_account_id: toId,
      month,
      amount,
      to_amount: toAmountRaw,
      to: toList,
      description = null,
    } = req.body;

    // The single-destination shape is the many-destination shape with one in
    // it, so there is one code path below rather than two that must agree.
    const destinations = Array.isArray(toList)
      ? toList
      : [{ account_id: toId, amount, to_amount: toAmountRaw }];

    if (!fromId || !month) {
      return res.status(400).json({ error: 'from_account_id and month are required' });
    }
    if (destinations.length === 0) {
      return res.status(400).json({ error: 'send to at least one account' });
    }
    if (destinations.some((d) => !d.account_id)) {
      return res.status(400).json({ error: 'every destination needs an account_id' });
    }
    if (destinations.some((d) => Number(d.account_id) === Number(fromId))) {
      return res.status(400).json({ error: 'cannot transfer to the same account' });
    }
    // Two rows pointing at one account is two transfers into it, which is never
    // what was meant and reads as a duplicate in the ledger.
    const ids = destinations.map((d) => Number(d.account_id));
    if (new Set(ids).size !== ids.length) {
      return res.status(400).json({ error: 'each account can only appear once' });
    }
    if (destinations.some((d) => typeof d.amount !== 'number' || !(d.amount > 0))) {
      return res.status(400).json({ error: 'amount must be a positive number' });
    }

    const [from, ...tos] = await Promise.all([
      db.get('SELECT * FROM accounts WHERE id = ? AND household_id = ?', [fromId, req.household.id]),
      ...ids.map((id) =>
        db.get('SELECT * FROM accounts WHERE id = ? AND household_id = ?', [id, req.household.id])
      ),
    ]);
    if (!from || tos.some((t) => !t)) return res.status(404).json({ error: 'account not found' });

    const legs = destinations.map((d, i) => {
      const to = tos[i];
      // `given` is what the caller actually sent, kept apart from the value
      // used: a same-currency transfer defaults the arriving amount to the
      // leaving one, and checking the defaulted value would mean the
      // cross-currency guard below could never fire.
      const given = typeof d.to_amount === 'number' ? d.to_amount : null;
      return {
        to,
        amount: d.amount,
        given,
        toAmount: given ?? d.amount,
        sameCurrency: from.currency === to.currency,
      };
    });

    for (const leg of legs) {
      if (!leg.sameCurrency && leg.given == null) {
        return res.status(400).json({
          error: `accounts use different currencies (${from.currency} -> ${leg.to.currency}); send to_amount for the receiving side`,
        });
      }
      if (!(leg.toAmount > 0)) {
        return res.status(400).json({ error: 'to_amount must be a positive number' });
      }
    }

    // You can only move money you actually have, and it is the total that has
    // to fit. A credit card is exempt: going negative there is borrowing, which
    // is what a card is for.
    const total = legs.reduce((sum, leg) => sum + leg.amount, 0);
    if (from.type !== 'credit') {
      const available = await summaryService.accountBalance(from, month);
      if (total > available) {
        return res.status(400).json({
          error:
            legs.length > 1
              ? `That comes to ${total.toFixed(2)} ${from.currency}, and ${from.name} only has ${available.toFixed(2)} ${from.currency} available in this month.`
              : `${from.name} only has ${available.toFixed(2)} ${from.currency} available in this month.`,
          available,
          total,
          currency: from.currency,
        });
      }
    }

    // What the market said at the moment of a move between currencies, so the
    // rate the bank gave can be judged against it later. Through the primary
    // currency, the same way the dialog estimated it. Best effort: a rate the
    // app cannot get, or one somebody typed in Settings, is not the market, and
    // the move goes ahead without one.
    const foreign = legs.filter((leg) => !leg.sameCurrency);
    if (foreign.length) {
      const primary = await settingsService.primaryCurrency(req.household.id);
      const rates = await exchangeRateService.getRateMap(
        [from.currency, ...foreign.map((leg) => leg.to.currency)],
        primary,
        { householdId: req.household.id }
      );
      const usable = (info) => (info && info.rate > 0 && info.source !== 'manual' ? info.rate : null);
      for (const leg of foreign) {
        const sending = usable(rates[from.currency]);
        const receiving = usable(rates[leg.to.currency]);
        leg.marketRate = sending && receiving ? sending / receiving : null;
      }
    }

    const rows = await db.tx(async (t) => {
      const insert = (accountId, kind, value, transferId, marketRate = null) =>
        t.get(
          `INSERT INTO transactions (account_id, month, kind, amount, description, transfer_id, created_by, market_rate)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          [accountId, month, kind, value, cleanDescription(description), transferId, req.user.id, marketRate]
        );

      const written = [];
      for (const leg of legs) {
        // Its own id per destination: each pair is an ordinary transfer that
        // edits, stops and deletes on its own, and nothing downstream has to
        // learn about batches.
        const transferId = crypto.randomUUID();
        written.push(await insert(fromId, 'transfer_out', leg.amount, transferId));
        written.push(await insert(leg.to.id, 'transfer_in', leg.toAmount, transferId, leg.marketRate ?? null));
      }
      return written;
    });

    // Tell whoever it landed with. Awaited rather than left running after the
    // response: on a serverless host the function can be frozen the moment it
    // replies, and work started but not finished simply never happens. It costs
    // the sender a moment and it cannot fail the transfer — announceTransfer
    // swallows everything, because money that has already moved must not be
    // reported as an error over a notification.
    const recipients = await db.all(
      `SELECT a.id, a.name, p.user_id
       FROM accounts a JOIN persons p ON p.id = a.person_id
       WHERE a.id = ANY(?)`,
      [legs.map((leg) => leg.to.id)]
    );
    const owner = new Map(recipients.map((row) => [row.id, row]));
    const sender = await db.get(
      `SELECT COALESCE(p.name, u.username) AS name
       FROM users u
       LEFT JOIN persons p ON p.user_id = u.id AND p.household_id = ?
       WHERE u.id = ?`,
      [req.household.id, req.user.id]
    );
    await notifyService.announceTransfer({
      byUserId: req.user.id,
      senderName: sender?.name ?? 'Someone',
      legs: legs.map((leg) => ({
        accountName: leg.to.name,
        userId: owner.get(leg.to.id)?.user_id ?? null,
      })),
    });

    res.status(201).json(rows);
  })
);

// Editing an entry. A transfer is edited as one thing — both legs move
// together, with their own amounts so a cross-currency pair stays truthful —
// because updating one side alone would leave the books not balancing.
//
// What can't change: an ordinary entry cannot become a transfer, or the other
// way round. That is a delete and a re-entry, and pretending otherwise is how
// you end up with a half-formed transfer pointing at nothing.
router.patch(
  '/:id',
  h(async (req, res) => {
    const existing = await db.get(
      `SELECT t.* FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       WHERE t.id = ? AND a.household_id = ?`,
      [req.params.id, req.household.id]
    );
    if (!existing) return res.status(404).json({ error: 'transaction not found' });

    const {
      amount,
      to_amount: toAmount,
      month,
      kind,
      category,
      description,
      entry_date: entryDate,
    } = req.body;

    // A correction is the difference found on one day's check; editing it
    // would make it the difference between nothing in particular. Undo it and
    // check again instead.
    if (existing.kind === 'correction_in' || existing.kind === 'correction_out') {
      return res.status(400).json({
        error: 'A balance correction cannot be edited. Delete it and check the account again.',
      });
    }
    if (amount != null && (typeof amount !== 'number' || !(amount > 0))) {
      return res.status(400).json({ error: 'amount must be a positive number' });
    }
    if (kind != null && !ENTRY_KINDS.includes(kind)) {
      return res.status(400).json({ error: `kind must be ${ENTRY_KINDS.join(' or ')}` });
    }
    if (kind != null && existing.transfer_id) {
      return res.status(400).json({
        error: 'A transfer cannot become an income or expense entry. Delete it and add a new one.',
      });
    }

    const nextMonth = month ?? existing.month;

    // --- a transfer: both legs, one transaction --------------------------
    if (existing.transfer_id) {
      const legs = await db.all(
        `SELECT t.*, a.type AS account_type, a.name AS account_name, a.currency, a.opening_balance,
                a.household_id
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.transfer_id = ? AND a.household_id = ?`,
        [existing.transfer_id, req.household.id]
      );
      const out = legs.find((l) => l.kind === 'transfer_out');
      const into = legs.find((l) => l.kind === 'transfer_in');
      if (!out || !into) {
        return res.status(409).json({ error: 'This transfer is missing one of its two sides.' });
      }
      if (toAmount != null && (typeof toAmount !== 'number' || !(toAmount > 0))) {
        return res.status(400).json({ error: 'to_amount must be a positive number' });
      }

      const nextOut = amount ?? out.amount;
      const nextIn = toAmount ?? (amount != null && out.amount === into.amount ? amount : into.amount);

      // Raising the amount can overdraw the source just as creating it could,
      // so the same guard applies. The existing leg is excluded from the
      // balance first, or the money would be counted against itself.
      if (out.account_type !== 'credit') {
        const source = { id: out.account_id, opening_balance: out.opening_balance, household_id: req.household.id };
        const available = (await summaryService.accountBalance(source, nextMonth)) + out.amount;
        if (nextOut > available) {
          return res.status(400).json({
            error: `${out.account_name} only has ${available.toFixed(2)} ${out.currency} available in this month.`,
            available,
            currency: out.currency,
          });
        }
      }

      const updated = await db.tx(async (t) => {
        const write = (leg, value) =>
          t.get(
            `UPDATE transactions SET amount = ?, month = ?, description = ?, entry_date = ?
             WHERE id = ? RETURNING *`,
            [
              value,
              nextMonth,
              description !== undefined ? cleanDescription(description) : leg.description,
              entryDate !== undefined ? entryDate : leg.entry_date,
              leg.id,
            ]
          );
        return [await write(out, nextOut), await write(into, nextIn)];
      });

      return res.json(updated);
    }

    // --- an ordinary entry -----------------------------------------------
    const row = await db.get(
      `UPDATE transactions
       SET amount = ?, month = ?, kind = ?, category = ?, description = ?, entry_date = ?
       WHERE id = ? AND account_id IN (SELECT id FROM accounts WHERE household_id = ?)
       RETURNING *`,
      [
        amount ?? existing.amount,
        nextMonth,
        kind ?? existing.kind,
        category !== undefined ? category : existing.category,
        description !== undefined ? cleanDescription(description) : existing.description,
        entryDate !== undefined ? entryDate : existing.entry_date,
        req.params.id,
        req.household.id,
      ]
    );

    res.json(row);
  })
);

// Deleting either leg of a transfer removes both, so the books stay balanced.
router.delete(
  '/:id',
  h(async (req, res) => {
    const tx = await db.get(
      `SELECT t.* FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       WHERE t.id = ? AND a.household_id = ?`,
      [req.params.id, req.household.id]
    );
    if (!tx) return res.status(404).json({ error: 'transaction not found' });

    // Both legs of a transfer are in the same household by construction, but
    // the delete is still bounded by it rather than trusting that.
    if (tx.transfer_id) {
      await db.run(
        `DELETE FROM transactions WHERE transfer_id = ? AND account_id IN
           (SELECT id FROM accounts WHERE household_id = ?)`,
        [tx.transfer_id, req.household.id]
      );
    } else {
      await db.run(
        `DELETE FROM transactions WHERE id = ? AND account_id IN
           (SELECT id FROM accounts WHERE household_id = ?)`,
        [req.params.id, req.household.id]
      );
      // Undoing a correction undoes the check it came from: the account no
      // longer agrees with the bank as of that day, so it stops saying so.
      if (tx.kind === 'correction_in' || tx.kind === 'correction_out') {
        await db.run(
          'UPDATE accounts SET checked_on = NULL WHERE id = ? AND household_id = ? AND checked_on = ?',
          [tx.account_id, req.household.id, tx.entry_date]
        );
      }
    }
    res.status(204).end();
  })
);

module.exports = router;
