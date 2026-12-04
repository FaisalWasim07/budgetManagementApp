import { useCallback, useEffect, useState } from 'react';
import { listTransactions } from '../api/transactions';
import { listSubscriptions } from '../api/subscriptions';
import { Money, useDisplay } from '../utils/display';
import { Check, ChevronLeft, Pencil, Trash } from './../components/icons';
import GooeyAdd from '../components/GooeyAdd';
import { iconForAccount, iconForEntry, toneForEntry } from '../utils/categoryIcon';
import TransactionEditModal from '../components/TransactionEditModal';
import AccountFormModal from '../components/AccountFormModal';
import CheckBankModal from '../components/CheckBankModal';
import ToolbarSlot from '../components/ToolbarSlot';
import { useLive } from '../utils/live';
import { useEntryDelete } from '../utils/deleteEntry';
import { currentMonth, shortMonth } from '../utils/month';
import { KIND_LABEL, isCredit, isMove } from '../utils/kinds';

function whenOf(entry) {
  const date = entry.entry_date || entry.created_at;
  if (!date) return null;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// Your words first, as in Activity and on Home, so an entry is called the same
// thing wherever you meet it. Category-first hid the description entirely on
// any entry that had both.
const checkedDay = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
};

const describe = (entry) => entry.description || entry.category || KIND_LABEL[entry.kind];

// An account expanded in place used to push the whole page down and could only
// afford a list. On its own screen it can carry the balance, what moved this
// month, the recurring items that charge it — the answer to "did rent actually
// go out" — and a ledger you can reconcile against a statement.
export default function Account({
  account,
  personName,
  month,
  primaryCurrency,
  onBack,
  onChanged,
  onAddEntry,
  readOnly = false,
  phone = false,
}) {
  const [editing, setEditing] = useState(null);
  const [editingAccount, setEditingAccount] = useState(false);
  const [checking, setChecking] = useState(false);
  const { money } = useDisplay();

  // Its own ledger, and the recurring list shared with every other screen.
  // Both survive going back to Home and opening this account again.
  const { data: entries0, reload: loadEntries } = useLive(
    `ledger:${account.id}:${month}`,
    () => listTransactions({ accountId: account.id, month })
  );
  // The month across every account, purely to pair up a transfer. This ledger
  // holds one account's side of one; the editor needs both, because a transfer
  // is edited as a pair — and the other side is, by definition, in a different
  // account. Same key Activity uses, so it is one request between them.
  const { data: monthRows } = useLive(`transactions:${month}`, () =>
    listTransactions({ month })
  );
  const { data: subs, reload: loadSubs } = useLive(`subscriptions:${month}`, () =>
    listSubscriptions(month)
  );
  const entries = entries0 ?? [];
  const loading = entries0 === undefined;
  const recurring = (subs ?? []).filter(
    (s) => s.account_id === account.id && s.is_active && s.dueThisMonth
  );

  const load = useCallback(() => {
    loadEntries();
    loadSubs();
  }, [loadEntries, loadSubs]);

  // Deleting from here works as it does on Home and in Activity: an entry goes
  // with an undo, a transfer asks first, a balance correction undoes its check.
  const { request: remove, dialog: deleteDialog } = useEntryDelete({
    reload: load,
    onChanged,
    afterDelete: () => setEditing(null),
  });

  const card = account.type === 'credit';
  const owed = card && account.balance < 0;
  const foreign = account.currency !== primaryCurrency;
  const TypeIcon = iconForAccount(account.type);

  const signed = (entry) => (isCredit(entry.kind) ? entry.amount : -entry.amount);
  const inTotal = entries.filter((e) => e.kind === 'income').reduce((s, e) => s + e.amount, 0);
  const outTotal = entries.filter((e) => e.kind === 'expense').reduce((s, e) => s + e.amount, 0);
  const movedTotal = entries.filter((e) => isMove(e.kind)).reduce((s, e) => s + signed(e), 0);

  const recurringNet = recurring.reduce(
    (sum, item) => sum + (item.direction === 'income' ? item.amount : -item.amount),
    0
  );

  // Walked backwards from the month's closing balance, because that is the
  // figure the rest of the app agrees on. Recurring charges are left out of
  // the walk: they belong to the month rather than to a day, so there is no
  // honest place to slot them between two entries. The note below says so.
  let running = account.balance - recurringNet;
  const ledger = entries.map((entry) => {
    const after = running;
    running -= signed(entry);
    return { entry, after };
  });
  const opening = running;

  // A transfer is edited as a pair, so it is opened as one.
  const withLegs = (entry) => ({
    ...entry,
    legs: entry.transfer_id
      ? (monthRows ?? []).filter((r) => r.transfer_id === entry.transfer_id)
      : null,
  });

  const acts = (entry, label) =>
    !readOnly && (
      <span className="txn-acts" onClick={(e) => e.stopPropagation()}>
        <button
          className="icon-button small"
          title="Edit"
          aria-label={`Edit ${label}`}
          onClick={() => setEditing(withLegs(entry))}
        >
          <Pencil />
        </button>
      </span>
    );

  const actions = !readOnly && (
    <>
      <button className="tiny subtle" onClick={() => setEditingAccount(true)}>
        Edit account
      </button>
      {/* The same gooey + as the top bar, already on this account. On a phone
          the + in the tab bar does this, so it is not drawn twice. */}
      {!phone && <GooeyAdd variant="desk" onPick={(kind) => onAddEntry(account, kind)} />}
    </>
  );

  return (
    <section className="account-page">
      {/* At a desk the bar already carries "Home › ADCB Current", so the
          actions join it there rather than making a row of their own. A phone's
          bar has neither, so the row stays. */}
      {phone ? (
        <div className="account-top">
          <button className="tiny subtle back" onClick={onBack}>
            <ChevronLeft /> Home
          </button>
          {!readOnly && <span className="row-tight">{actions}</span>}
        </div>
      ) : (
        <ToolbarSlot>{actions}</ToolbarSlot>
      )}

      <div className="account-cols">
      <div className="account-side">
      <div className="hero account-hero">
        <div>
          {/* The bar already says which account this is, so the card says
              whose it is and what it is counted in. */}
          <p className="label">
            <span className={card ? 'tile card' : 'tile'}>
              <TypeIcon />
            </span>
            Balance · {personName} · {account.currency}
          </p>
          <p className="value">
            <Money
              amount={owed ? -account.balance : account.balance}
              currency={account.currency}
              compact
            />
            {owed && <span className="per"> owed</span>}
          </p>
          {/* The account's starting balance used to sit here, and it was the
              one figure on this card that was not about the month on screen:
              it is what was in the account before anything was recorded, set
              once when the account was made and never moving again. Beside a
              balance, an In/Out/Moved row and a ledger that all follow the
              month picker, a number that ignores it reads as one that has gone
              stale — and the ledger's own "Opening balance" row, a hand's width
              away, is a different figure under nearly the same word. It is set
              and shown in Edit account, which is where a setup value belongs.

              So this line is now only the conversion, and only when there is
              one to make. Rendered conditionally rather than left empty: an
              empty <p> still takes its line, and the separators that used to
              join these to the opening would have dangled. */}
          {/* Does this match my bank? The day it last did, and the way to
              ask again. Viewers see when it was checked but cannot correct. */}
          <p className="checked-line">
            {account.checkedOn ? (
              <span className="checked-on">
                <Check size={14} /> Matched the bank {checkedDay(account.checkedOn)}
              </span>
            ) : (
              <span className="muted">Not checked against the bank yet</span>
            )}
            {/* Only on this month: the bank's figure is today's, and checking
                it against a past month's closing balance would correct the
                wrong thing. */}
            {!readOnly && month === currentMonth() && (
              <button type="button" className="tiny subtle check-bank-open" onClick={() => setChecking(true)}>
                Check against bank
              </button>
            )}
          </p>
          {foreign && (
            <p className="secondary" style={{ margin: 0, fontSize: '.85rem' }}>
              {account.balancePrimary != null ? (
                <>
                  ≈ <Money amount={account.balancePrimary} currency={primaryCurrency} compact />
                </>
              ) : (
                <span className="error-text">
                  no {account.currency}→{primaryCurrency} rate for this month
                </span>
              )}
            </p>
          )}
        </div>
      </div>

      <div className="card account-figures">
        <div>
          <span className="k">In</span>
          <span className="v in">
            <Money amount={inTotal} currency={account.currency} compact />
          </span>
        </div>
        <div>
          <span className="k">Out</span>
          <span className="v">
            <Money amount={outTotal} currency={account.currency} compact />
          </span>
        </div>
        <div>
          <span className="k">Moved</span>
          <span className="v moved">
            <Money amount={Math.abs(movedTotal)} currency={account.currency} compact />
          </span>
        </div>
      </div>

      {recurring.length > 0 && (
        <section className="txn-list">
          <div className="panel-h">
            Charges every month
            <small>Listed here so “did rent go out?” needs no arithmetic</small>
          </div>
          <div>
            {recurring.map((item) => (
              <div className="txn" key={`sub-${item.id}`}>
                <span className={`tile ${item.direction === 'income' ? 'in' : ''}`}>
                  {(() => {
                    const Icon = iconForEntry({ category: item.category, description: item.name });
                    return <Icon />;
                  })()}
                </span>
                <span className="what">
                  <b>{item.name}</b>
                  <small>
                    {[item.category, item.cycle === 'yearly' ? 'once a year' : 'every month']
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </span>
                <span className={item.direction === 'income' ? 'amt in' : 'amt'}>
                  <Money
                    amount={item.amount}
                    currency={account.currency}
                    prefix={item.direction === 'income' ? '+' : '−'}
                  />
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      </div>

      <section className="account-ledger card">
        <div className="panel-h">
          This month
          {/* Said once, in the card's own heading, on both shells — it used
              to be a note above the list at a desk and a second one below it
              on a phone. */}
          <small>
            {recurringNet === 0
              ? 'Every entry that touched this account, newest first'
              : 'Recurring charges are in the balance above but not in the running column — they belong to the month, not to a day'}
          </small>
        </div>

        <div className={phone ? 'txn-list flat' : 'txn-list flat ledger-table'}>
          {!phone && (
            <div className="txn-head" role="row">
              <span>Date</span>
              <span>What</span>
              <span className="r">Amount</span>
              <span className="r">Running</span>
              <span />
            </div>
          )}

          {ledger.map(({ entry, after }) => {
            const label = describe(entry);
            const Icon = iconForEntry(entry);
            const open = () => !readOnly && setEditing(withLegs(entry));
            const rowProps = readOnly
              ? { className: 'txn' }
              : {
                  className: 'txn tappable',
                  onClick: open,
                  role: 'button',
                  tabIndex: 0,
                  'aria-label': `Edit ${label}`,
                  onKeyDown: (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      open();
                    }
                  },
                };
            return phone ? (
              <div key={entry.id} {...rowProps}>
                <span className={`tile ${toneForEntry(entry.kind)}`}>
                  <Icon />
                </span>
                <span className="what">
                  <b>{label}</b>
                  <small>
                    {[
                      entry.description ? entry.category : null,
                      label === KIND_LABEL[entry.kind] ? null : KIND_LABEL[entry.kind],
                      whenOf(entry),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </span>
                <span className={isCredit(entry.kind) ? 'amt in' : 'amt'}>
                  <Money
                    amount={entry.amount}
                    currency={account.currency}
                    prefix={isCredit(entry.kind) ? '+' : '−'}
                  />
                </span>
              </div>
            ) : (
              <div key={entry.id} {...rowProps}>
                <span className="on">{whenOf(entry)}</span>
                <span className="what">
                  <span className={`tile ${toneForEntry(entry.kind)}`}>
                    <Icon />
                  </span>
                  <span className="what-text">
                    <b title={label}>{label}</b>
                    {entry.description && entry.category && <small>{entry.category}</small>}
                  </span>
                </span>
                <span className={isCredit(entry.kind) ? 'amt in' : 'amt'}>
                  <Money
                    amount={entry.amount}
                    currency={account.currency}
                    prefix={isCredit(entry.kind) ? '+' : '−'}
                  />
                </span>
                <span className="amt running">
                  <Money amount={after} currency={account.currency} compact />
                </span>
                {acts(entry, label)}
              </div>
            );
          })}

          {/* Where the month started. Without it the column is a list of
              differences with nothing to difference from. */}
          {!loading && (
            <div className="txn opening">
              {!phone && <span className="on" />}
              <span className="what">
                {/* Named for the month it belongs to, rather than "Opening
                    balance" with a phone-only note underneath explaining
                    which opening was meant. The note could not simply be
                    shown on a desktop too: no other row there carries a
                    <small>, so it would have been the one subtitle on the
                    screen. Putting the month in the label itself says the
                    same thing in both layouts and in one line — and it
                    changes as you page through months, which is exactly the
                    property that was being explained. */}
                <b>Started {shortMonth(month)} at</b>
              </span>
              {!phone && <span className="amt muted">—</span>}
              <span className={phone ? 'amt' : 'amt running'}>
                <Money amount={opening} currency={account.currency} compact />
              </span>
              {!phone && <span />}
            </div>
          )}

          {loading && (
            <div className="txn empty">
              <span className="what muted">Loading…</span>
            </div>
          )}
        </div>

      </section>
      </div>

      {editing && (
        <TransactionEditModal
          entry={editing}
          accountsById={{ [account.id]: account }}
          month={month}
          onClose={() => setEditing(null)}
          onDelete={async (row) => {
            if (await remove(row, monthRows ?? [])) setEditing(null);
          }}
          onSaved={async () => {
            load();
            await onChanged();
          }}
        />
      )}
      {deleteDialog}

      {checking && (
        <CheckBankModal
          account={account}
          month={month}
          onClose={() => setChecking(false)}
          onSaved={async () => {
            load();
            await onChanged();
          }}
        />
      )}
      {editingAccount && (
        <AccountFormModal
          account={account}
          onClose={() => setEditingAccount(false)}
          onSaved={async () => {
            setEditingAccount(false);
            await onChanged();
          }}
        />
      )}
    </section>
  );
}
