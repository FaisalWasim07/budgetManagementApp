import { useState } from 'react';
import Modal from './Modal';
import { Check } from './icons';
import { checkAccount } from '../api/accounts';
import { deleteTransaction } from '../api/transactions';
import { Money, useDisplay } from '../utils/display';
import { useToast } from '../utils/toast';

const round2 = (n) => Math.round(n * 100) / 100;

const dayName = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
};

// Does this match my bank?
//
// bayt's balance for the month beside the figure the bank shows, and the
// difference as you type. Saving a figure that matches marks the account
// checked and changes nothing else. A figure that does not becomes one
// correction entry, dated today, that moves the balance and is counted as
// neither spending nor income — so the month's figures stay what was really
// spent, and the correction sits in the account's activity where it can be
// seen and undone.
//
// A card is asked what is owed, as a positive number, because that is what a
// card statement prints; it is turned into the negative balance bayt keeps.
export default function CheckBankModal({ account, month, onClose, onSaved }) {
  const card = account.type === 'credit';
  const [figure, setFigure] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const { show } = useToast();
  const { money } = useDisplay();

  const balance = round2(account.balance);
  // What the bank says, as a balance: a card's "owed" is money below zero.
  const typed = figure.trim() === '' ? null : Number(figure);
  const bank = typed == null || !Number.isFinite(typed) ? null : card ? -typed : typed;
  const difference = bank == null ? null : round2(bank - balance);
  const matches = difference != null && Math.abs(difference) < 0.01;

  // A card's balance shown as what is owed, in the same terms as the box.
  const shown = card ? -balance : balance;

  async function save(e) {
    e.preventDefault();
    if (bank == null) {
      setError(card ? 'Enter what your bank says you owe.' : 'Enter the balance your bank shows.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const today = new Date();
      const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      const result = await checkAccount(account.id, { bank_balance: bank, month, date });
      onSaved();
      onClose();
      if (result.matched) {
        show(`${account.name} matches your bank`, {
          body: `Checked ${dayName(result.checked_on)}.`,
          tone: 'success',
        });
      } else {
        show(`${account.name} corrected to match your bank`, {
          body: `A balance correction of ${money(Math.abs(result.difference), account.currency)} was added. It is not counted as spending or income.`,
          tone: 'success',
          onUndo: async () => {
            await deleteTransaction(result.entry.id);
            onSaved();
          },
        });
      }
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Does this match your bank?"
      icon={<Check />}
      subtitle={`${account.name} · ${account.currency}`}
      onClose={onClose}
    >
      <form className="stack check-bank" onSubmit={save}>
        <div className="check-bank-figures">
          <div>
            <span className="k">{card ? 'bayt says you owe' : 'bayt has'}</span>
            <b>
              <Money amount={shown} currency={account.currency} />
            </b>
          </div>
          <div>
            <span className="k">Difference</span>
            <b
              className={
                difference == null ? 'muted' : matches ? 'matches' : 'differs'
              }
              aria-live="polite"
            >
              {difference == null ? (
                '—'
              ) : matches ? (
                'None'
              ) : (
                <Money
                  amount={Math.abs(card ? -difference : difference)}
                  currency={account.currency}
                  prefix={(card ? -difference : difference) > 0 ? '+' : '−'}
                />
              )}
            </b>
          </div>
        </div>

        <label className="field">
          {card ? `What your bank says you owe (${account.currency})` : `What your bank shows (${account.currency})`}
          {/* No inputMode="decimal": an overdrawn account is a negative
              balance, and that keypad has no minus key. */}
          <input
            type="number"
            step="0.01"
            value={figure}
            onChange={(e) => setFigure(e.target.value)}
            aria-label={card ? 'What your bank says you owe' : 'What your bank shows'}
            autoFocus
          />
          <span className="muted">
            {difference == null
              ? 'The balance in your banking app or on the latest statement, today.'
              : matches
                ? 'They agree. Saving marks the account as checked today.'
                : `Saving adds one balance correction of ${money(Math.abs(difference), account.currency)}, dated today. It moves the balance only — it is not spending or income — and can be undone.`}
          </span>
        </label>

        {error && <div className="error-text">{error}</div>}

        <div className="modal-actions">
          <span />
          <div className="row-tight">
            <button type="button" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy || bank == null}>
              {busy ? 'Saving…' : matches ? 'Mark as checked' : difference == null ? 'Check' : 'Correct balance'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
