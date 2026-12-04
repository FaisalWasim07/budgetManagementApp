const express = require('express');
const db = require('../db/pool');
const summaryService = require('../services/summaryService');
const { h } = require('../util/route');

const router = express.Router();
const VALID_TYPES = ['current', 'savings', 'credit'];

router.get(
  '/',
  h(async (req, res) => {
    const { personId } = req.query;
    const accounts = personId
      ? await db.all(
          'SELECT * FROM accounts WHERE household_id = ? AND person_id = ? ORDER BY sort_order, id',
          [req.household.id, personId]
        )
      : await db.all(
          'SELECT * FROM accounts WHERE household_id = ? ORDER BY person_id, sort_order, id',
          [req.household.id]
        );
    res.json(accounts);
  })
);

router.post(
  '/',
  h(async (req, res) => {
    const {
      person_id: personId,
      name,
      currency,
      type = 'current',
      opening_balance: openingBalance = 0,
    } = req.body;

    if (!personId || !name || !currency) {
      return res.status(400).json({ error: 'person_id, name and currency are required' });
    }
    if (!VALID_TYPES.includes(type)) {
      return res.status(400).json({ error: `type must be one of ${VALID_TYPES.join(', ')}` });
    }
    if (typeof openingBalance !== 'number' || Number.isNaN(openingBalance)) {
      return res.status(400).json({ error: 'opening_balance must be a number' });
    }
    // Checked within the household, so an id from another one reads as absent
    // rather than letting an account be attached across the boundary.
    if (
      !(await db.get('SELECT id FROM persons WHERE id = ? AND household_id = ?', [
        personId,
        req.household.id,
      ]))
    ) {
      return res.status(404).json({ error: 'person not found' });
    }

    const { next } = await db.get(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM accounts WHERE person_id = ?',
      [personId]
    );

    const account = await db.get(
      `INSERT INTO accounts (household_id, person_id, name, currency, type, opening_balance, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [
        req.household.id,
        personId,
        name.trim(),
        currency.trim().toUpperCase(),
        type,
        openingBalance,
        next,
      ]
    );

    res.status(201).json(account);
  })
);

router.patch(
  '/:id',
  h(async (req, res) => {
    const existing = await db.get('SELECT * FROM accounts WHERE id = ? AND household_id = ?', [
      req.params.id,
      req.household.id,
    ]);
    if (!existing) return res.status(404).json({ error: 'account not found' });

    const { name, currency, type, opening_balance: openingBalance, is_active: isActive } = req.body;
    if (type != null && !VALID_TYPES.includes(type)) {
      return res.status(400).json({ error: `type must be one of ${VALID_TYPES.join(', ')}` });
    }

    const account = await db.get(
      `UPDATE accounts SET name = ?, currency = ?, type = ?, opening_balance = ?, is_active = ?
       WHERE id = ? AND household_id = ? RETURNING *`,
      [
        name != null ? name.trim() : existing.name,
        currency != null ? currency.trim().toUpperCase() : existing.currency,
        type != null ? type : existing.type,
        typeof openingBalance === 'number' ? openingBalance : existing.opening_balance,
        isActive != null ? (isActive ? 1 : 0) : existing.is_active,
        req.params.id,
        req.household.id,
      ]
    );

    res.json(account);
  })
);

// Does this match my bank? The figure the bank shows, against what bayt has
// for the month. If they agree, the account is marked checked and nothing
// else happens. If they do not, the difference is written as one correction
// entry, dated the day of the check: income-shaped if the bank has more,
// expense-shaped if it has less, but counted as neither — only the balance
// moves. An entry rather than a quiet edit to the opening balance, so every
// month before stays as it was and the correction can be seen and undone.
//
// `bank_balance` is in the account's own currency. A card's balance is
// negative when money is owed, so the dialog sends what is owed as a negative.
const round2 = (n) => Math.round(n * 100) / 100;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
router.post(
  '/:id/check',
  h(async (req, res) => {
    const account = await db.get(
      'SELECT * FROM accounts WHERE id = ? AND household_id = ? AND is_active = 1',
      [req.params.id, req.household.id]
    );
    if (!account) return res.status(404).json({ error: 'account not found' });

    const { bank_balance: bank, month: monthRaw, date: dateRaw } = req.body;
    if (typeof bank !== 'number' || !Number.isFinite(bank)) {
      return res.status(400).json({ error: 'bank_balance must be a number' });
    }
    const today = new Date().toISOString().slice(0, 10);
    const date = typeof dateRaw === 'string' && DAY.test(dateRaw) ? dateRaw : today;
    const month = typeof monthRaw === 'string' && MONTH.test(monthRaw) ? monthRaw : date.slice(0, 7);

    const balance = round2(await summaryService.accountBalance(account, month));
    const difference = round2(bank - balance);

    const result = await db.tx(async (t) => {
      let entry = null;
      if (Math.abs(difference) >= 0.01) {
        entry = await t.get(
          `INSERT INTO transactions (account_id, month, kind, amount, description, entry_date, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          [
            account.id,
            month,
            difference > 0 ? 'correction_in' : 'correction_out',
            Math.abs(difference),
            'Balance correction',
            date,
            req.user.id,
          ]
        );
      }
      await t.run('UPDATE accounts SET checked_on = ? WHERE id = ? AND household_id = ?', [
        date,
        account.id,
        req.household.id,
      ]);
      return entry;
    });

    res.status(result ? 201 : 200).json({
      matched: !result,
      balance,
      bank: round2(bank),
      difference,
      checked_on: date,
      entry: result,
    });
  })
);

// Deleting an account would orphan its ledger rows, so an account that has any
// history is deactivated instead and simply stops appearing.
router.delete(
  '/:id',
  h(async (req, res) => {
    const account = await db.get('SELECT * FROM accounts WHERE id = ? AND household_id = ?', [
      req.params.id,
      req.household.id,
    ]);
    if (!account) return res.status(404).json({ error: 'account not found' });

    const [tx, sub] = await Promise.all([
      db.get('SELECT COUNT(*) AS count FROM transactions WHERE account_id = ?', [req.params.id]),
      db.get('SELECT COUNT(*) AS count FROM subscriptions WHERE account_id = ?', [req.params.id]),
    ]);

    if (tx.count > 0 || sub.count > 0) {
      await db.run('UPDATE accounts SET is_active = 0 WHERE id = ? AND household_id = ?', [
        req.params.id,
        req.household.id,
      ]);
      return res.json({
        deleted: false,
        deactivated: true,
        transactions: tx.count,
        subscriptions: sub.count,
      });
    }

    await db.run('DELETE FROM accounts WHERE id = ? AND household_id = ?', [
      req.params.id,
      req.household.id,
    ]);
    res.json({ deleted: true, deactivated: false });
  })
);

module.exports = router;
