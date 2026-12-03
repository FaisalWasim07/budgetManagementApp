import { useEffect, useRef, useState } from 'react';
import { createTransaction, createTransfer } from '../api/transactions';
import CategoryPicker from './CategoryPicker';
import { convertBetween, marketRate, pickRepeatSource, rateIsTyped, useLastMonthMoves } from './TransferModal';
import RateGot from './RateGot';
import { ArrowDown, ArrowUp, Cross, Exchange, Swap } from './icons';
import { useScrollLock } from '../utils/scrollLock';
import { useToast } from '../utils/toast';
import { useDisplay } from '../utils/display';

const MOVE = 'transfer';

// What each of the three popups is. The choice is made before this opens, on
// the + (Spent, Received or Moved), so each popup is only that one job: its
// own title, its own colour (the one the month card uses for it), its own
// fields and its own button. A move to one account is done here; splitting
// across several, or by share of a salary, is the full dialog, a tap away.
const KINDS = {
  expense: {
    title: 'Spent',
    subtitle: 'Money out of one of your accounts',
    sign: '−',
    go: 'Save spending',
    Icon: ArrowDown,
  },
  income: {
    title: 'Received',
    subtitle: 'Money into one of your accounts',
    sign: '+',
    go: 'Save income',
    Icon: ArrowUp,
  },
  [MOVE]: {
    title: 'Moved',
    subtitle: 'Between two of your own accounts',
    sign: '',
    go: 'Move money',
    Icon: Exchange,
  },
};

// Entering money: the amount the biggest thing on it, and one tap to save.
// Centred on a desk, a sheet from the bottom on a phone, where the thumb is.
export default function AddSheet({
  open,
  kind: initialKind = 'expense',
  accounts,
  month,
  defaultAccountId,
  onClose,
  onSaved,
  onMove,
}) {
  const [kind, setKind] = useState('expense');
  const [amount, setAmount] = useState('');
  const [accountId, setAccountId] = useState('');
  const [category, setCategory] = useState('');
  // Bumped on every opening and every switch of kind, so the category
  // dropdown starts from its list again rather than from a box left open.
  const [pickerKey, setPickerKey] = useState(0);
  const [description, setDescription] = useState('');
  // Moving: where it goes, and, between currencies, what arrives. The arriving
  // figure follows today's rate until it is typed over, because the bank's
  // number always wins over the app's guess.
  const [toId, setToId] = useState('');
  const [arriving, setArriving] = useState('');
  const [ownArriving, setOwnArriving] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const { show } = useToast();
  // Through the same formatter the screen uses, so a confirmation cannot spell
  // out a figure the eye is currently hiding.
  const { money } = useDisplay();
  const amountField = useRef(null);
  const sheetRef = useRef(null);
  // The sheet slides over the page; the page must not slide with it.
  useScrollLock(open);

  // Read through a ref, so the reset below is not rerun by the accounts list
  // being rebuilt: that happens on every render of the app, including a
  // background refresh while you are typing, and each rerun wiped the form.
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;

  // Each opening starts clean, on whichever account it was opened from.
  useEffect(() => {
    if (!open) return;
    const accounts = accountsRef.current;
    setAmount('');
    setCategory('');
    setDescription('');
    setError(null);
    setArriving('');
    setOwnArriving(false);
    setToId('');
    setKind(initialKind);
    setAccountId(String(defaultAccountId ?? accounts[0]?.id ?? ''));
    // Waited out rather than done immediately: focusing mid-slide makes some
    // browsers scroll to the element and fight the transition.
    const focus = setTimeout(() => amountField.current?.focus(), 220);
    return () => clearTimeout(focus);
  }, [open, defaultAccountId, initialKind]);

  // The category dropdown starts from its list on each opening, and only on
  // opening. Keyed off anything that changes with a render, it remounted every
  // time it loaded its categories, which rendered the app again: a loop.
  useEffect(() => {
    if (open) setPickerKey((k) => k + 1);
  }, [open]);

  // Whatever opened the sheet gets the keyboard back when it closes — usually
  // the + in the tab bar, which is where you would want to be to add another.
  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement;
    return () => opener?.focus?.({ preventScroll: true });
  }, [open]);

  // The same Tab loop the dialogs use. The sheet stays in the DOM when closed,
  // but `visibility: hidden` takes it out of the tab order, so this only ever
  // applies while it is open.
  const trapTab = (e) => {
    if (e.key !== 'Tab') return;
    const focusable = [
      ...(sheetRef.current?.querySelectorAll(
        'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'
      ) ?? []),
    ].filter((el) => !el.disabled && el.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  useEffect(() => {
    if (!open) return undefined;
    const escape = (e) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, onClose]);

  const account = accounts.find((a) => a.id === Number(accountId)) ?? accounts[0];
  const moving = kind === MOVE;
  const { lastMonthName, lastMoves, reloadLastMoves } = useLastMonthMoves(month, accounts ?? []);
  // The popup stays mounted between uses, so what it knew about last month
  // can be from before somebody else moved money. Looked at afresh each time
  // it opens as a move.
  useEffect(() => {
    if (open && moving) reloadLastMoves();
  }, [open, moving, reloadLastMoves]);
  const repeatSource = pickRepeatSource(lastMoves, accountId);
  const repeatMoves = repeatSource ? lastMoves.get(repeatSource) : null;
  const others = accounts.filter((a) => a.id !== account?.id);
  // Savings first as the place money goes, since that is where most moves go.
  const defaultTo = (others.find((a) => a.type === 'savings') ?? others[0])?.id;
  const to = others.find((a) => a.id === Number(toId)) ?? others.find((a) => a.id === defaultTo);
  const crossCurrency = Boolean(moving && account && to && account.currency !== to.currency);
  const estimate = crossCurrency ? convertBetween(Number(amount), account, to) : null;
  const arrivingValue = crossCurrency ? (ownArriving ? arriving : estimate == null ? '' : String(estimate)) : '';
  // Cards may go below zero: moving off one is borrowing, not an overdraft.
  const overdrawn = moving && account && account.type !== 'credit' && Number(amount) > account.balance;

  const meta = KINDS[kind] ?? KINDS.expense;

  // Moved: From and To change places, and the arriving figure starts again
  // from the rate in the new direction.
  const swap = () => {
    if (!to || !account) return;
    const from = account.id;
    setAccountId(String(to.id));
    setToId(String(from));
    setOwnArriving(false);
  };

  async function save() {
    setError(null);
    const value = Number(amount);
    if (!account) {
      setError('Add an account first.');
      return;
    }
    if (!(value > 0)) {
      setError('Enter an amount greater than zero.');
      return;
    }
    if (moving) {
      await move(value);
      return;
    }
    setBusy(true);
    try {
      await createTransaction({
        account_id: account.id,
        month,
        kind,
        amount: value,
        category: category.trim() || null,
        description: description.trim() || null,
      });
      // Closed as soon as the entry is recorded. Waiting for the figures to be
      // recomputed as well kept the sheet up for the length of four round
      // trips, which on a slow connection is a form that looks frozen. The
      // refresh runs behind it, with the top bar's spinner saying so.
      onClose();
      onSaved();
      // After onClose, not before: the sheet sliding away and the confirmation
      // arriving at the same moment is what makes the tap feel finished.
      show(kind === 'income' ? 'Money in, recorded' : 'Spending recorded', {
        tone: 'success',
        body: [money(value, account.currency), account.name, description.trim() || category.trim()]
          .filter(Boolean)
          .join(' · '),
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function move(value) {
    if (!to) {
      setError('Pick the account the money goes to.');
      return;
    }
    if (overdrawn) {
      setError(
        `${account.name} has ${money(account.balance, account.currency)}. ` +
          'Move less, or move money into it first.'
      );
      return;
    }
    if (crossCurrency && !(Number(arrivingValue) > 0)) {
      setError(`Enter how much arrives in ${to.name}, in ${to.currency}.`);
      return;
    }
    setBusy(true);
    try {
      await createTransfer({
        from_account_id: account.id,
        month,
        description: description.trim() || null,
        to: [
          {
            account_id: to.id,
            amount: value,
            ...(crossCurrency ? { to_amount: Number(arrivingValue) } : {}),
          },
        ],
      });
      onClose();
      onSaved();
      show('Money moved', {
        tone: 'success',
        body: [`${money(value, account.currency)} from ${account.name} to ${to.name}`, description.trim()]
          .filter(Boolean)
          .join(' · '),
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {open && <div className="sheet-scrim" onClick={onClose} />}
      <div
        className={open ? 'sheet entry-pop open' : 'sheet entry-pop'}
        data-kind={kind}
        ref={sheetRef}
        onKeyDown={trapTab}
        role="dialog"
        aria-modal="true"
        aria-label={meta.title}
        aria-hidden={!open}
      >
        <div className="grabber" />

        <div className="pop-head">
          <span className="pop-tile" aria-hidden="true">
            <meta.Icon size={20} />
          </span>
          <span className="pop-title">
            <b>{meta.title}</b>
            <small>{meta.subtitle}</small>
          </span>
          <button type="button" className="icon-button pop-x" onClick={onClose} aria-label="Close">
            <Cross size={16} />
          </button>
        </div>

        {/* The figure first, its sign before it in the popup's colour and the
            account's currency after it, the way an amount is said. The box is
            as wide as the number, so neither drifts away from it. */}
        <div className="amount-field">
          <span className="pop-figure">
            {meta.sign && (
              <span className="pop-sign" aria-hidden="true">
                {meta.sign}
              </span>
            )}
            <input
              ref={amountField}
              className="num"
              type="text"
              inputMode="decimal"
              placeholder="0"
              value={amount}
              style={{ width: amount ? `${amount.length + 0.1}ch` : '1.15ch' }}
              onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
              onKeyDown={(e) => e.key === 'Enter' && save()}
              aria-label="Amount"
            />
            <span className="cur">{account?.currency ?? ''}</span>
          </span>
        </div>

        <label className="field">
          <span className="label">{kind === 'income' ? 'Into' : 'From'}</span>
          <select
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              setOwnArriving(false);
            }}
          >
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.personName} · {a.name} ({a.currency})
                {moving ? ` — ${money(a.balance, a.currency, { compact: true })}` : ''}
              </option>
            ))}
          </select>
          {moving && account && (
            <span className={overdrawn ? 'muted over' : 'muted'}>
              {account.type === 'credit'
                ? 'Credit card: moving off it adds to what you owe.'
                : overdrawn
                  ? `More than the ${money(account.balance, account.currency)} it has`
                  : `Available: ${money(account.balance, account.currency)}`}
            </span>
          )}
        </label>

        {moving && (
          <>
            <div className="swap-row">
              <button type="button" className="swap" onClick={swap} aria-label="Swap from and to">
                <Swap size={16} />
              </button>
            </div>
            <label className="field" style={{ marginTop: 14 }}>
              <span className="label">To</span>
              <select
                value={to?.id ?? ''}
                onChange={(e) => {
                  setToId(e.target.value);
                  setOwnArriving(false);
                }}
                aria-label="To account"
              >
                {others.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.personName} · {a.name} ({a.currency})
                  </option>
                ))}
              </select>
            </label>
            {crossCurrency && (
              <label className="field" style={{ marginTop: 14 }}>
                <span className="label">Arriving in {to.currency}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={arrivingValue}
                  onChange={(e) => {
                    setArriving(e.target.value.replace(/[^\d.]/g, ''));
                    setOwnArriving(true);
                  }}
                  aria-label={`Amount arriving in ${to.name}`}
                />
                <span className="muted">
                  {estimate == null && !ownArriving
                    ? `No ${account.currency}→${to.currency} rate, so enter what actually lands.`
                    : 'At today’s rate. Change it to what your bank gave you.'}
                </span>
              </label>
            )}
            {crossCurrency && (
              <RateGot
                from={account.currency}
                to={to.currency}
                sent={Number(amount)}
                arrived={Number(arrivingValue)}
                market={marketRate(account, to)}
                typedRate={rateIsTyped(account, to)}
                own={ownArriving}
              />
            )}
          </>
        )}

        {/* A dropdown, the same shape as the account above it, rather than a
            row of six chips and a box: the chips only ever held this month's
            top six, and anything older had to be typed again from memory.
            Typing a new one is the last choice in the list. */}
        {!moving && (
          <label className="field" style={{ marginTop: 14 }}>
            <span className="label">Category</span>
            <CategoryPicker
              key={pickerKey}
              kind={kind}
              value={category}
              onChange={setCategory}
              onEnter={save}
            />
          </label>
        )}

        {/* What it was, in your words. The category groups it; this is how you
            recognise it again in Activity a month from now, so it is what
            Activity shows as the entry's name. One line, because a sheet you
            fill in at a till is no place for a paragraph. */}
        <label className="field" style={{ marginTop: 14 }}>
          <span className="label">
            Description <span className="optional">optional</span>
          </span>
          <input
            type="text"
            placeholder={
              moving ? 'e.g. November savings' : kind === 'income' ? 'e.g. November invoice' : 'e.g. Weekly shop at Carrefour'
            }
            value={description}
            maxLength={200}
            onChange={(e) => setDescription(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
            aria-label="Description"
          />
        </label>

        {error && <div className="error-text" style={{ marginTop: 12 }}>{error}</div>}

        {/* Last month's moves out of one account, offered as one press: it
            opens the full dialog with them filled in, since a month-end
            allocation is usually more than one account. */}
        {moving && repeatMoves && (
          <button
            type="button"
            className="move-split move-repeat"
            onClick={() => {
              onClose();
              onMove({ repeat: true });
            }}
          >
            <Exchange />
            <span>
              Same as {lastMonthName}
              <small>
                {repeatMoves
                  .map((m) => accounts.find((a) => a.id === m.toId)?.name)
                  .filter(Boolean)
                  .join(', ')}
              </small>
            </span>
          </button>
        )}

        {/* One account at a time here. Several at once, or by share of a
            salary, is the full dialog. */}
        {moving && (
          <button
            type="button"
            className="move-split"
            onClick={() => {
              onClose();
              onMove();
            }}
          >
            <Exchange />
            Split across several accounts
          </button>
        )}

        <div className="pop-foot">
          <button type="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="primary go" onClick={save} disabled={busy}>
            {busy ? (
              <>
                <span className="spinner on-button" aria-hidden="true" /> Saving…
              </>
            ) : (
              meta.go
            )}
          </button>
        </div>
      </div>
    </>
  );
}
