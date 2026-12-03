import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  getKeptStatements,
  getKeptStatement,
  compareKeptStatements,
  forgetStatement,
} from '../api/statements';
import { DisplayContext, Money } from '../utils/display';
import { SkeletonRows } from '../components/Skeleton';
import ConfirmDialog from '../components/ConfirmDialog';
import Modal from '../components/Modal';
import StatementReport from '../components/StatementReport';
import ToolbarSlot from '../components/ToolbarSlot';
import { Search } from '../components/icons';
import { toCsv } from '../utils/statementCsv';
import { rank } from '../utils/statementRanking';
import { categoryKey, groupCategories } from '../utils/statementCategories';
import { useToast } from '../utils/toast';

// Loaded when someone actually scans something. It carries pdf.js, which is
// half a megabyte — a weight every visit would otherwise pay for a thing done
// once a month.
const StatementScanner = lazy(() => import('../components/StatementScanner'));

// The statements somebody kept, one at a time, with what can only be said once
// there are two.
//
// The page answers first and shows its working after: one sentence saying what
// was spent, against the statement before, and whether the bill adds up; then
// the statements as a strip of months to move between; then the figures behind
// the sentence — the bill, the trend, the few things worth knowing, where it
// went and the lines — and last, what changed and what keeps coming back.
//
// This page reads nothing from the ledger and writes nothing to it. A
// statement is a document a bank printed; the ledger is what the household
// decided to record. They disagree constantly and on purpose — a card payment
// is one line here and a transfer there, cash spent is in the ledger and
// invisible to the bank — so putting them on one screen would force an answer
// to a question nobody has asked yet.
//
// Every figure here is arithmetic over stored rows, worked out on the server
// by the same code that produced each report when it was read. Nothing on this
// page calls the model, so none of it costs anything and none of it can be
// wrong about an amount.

// A period said the way a person would say it. Two dates where the statement
// straddles months, which card statements nearly always do, and one month
// where it sits inside one — because "August 2026" is what you would call it,
// and "1 Aug — 31 Aug" is the same fact spelled out to no one's benefit.
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const asDate = (iso) => new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);

function periodName(start, end) {
  const from = asDate(start);
  const to = asDate(end);
  if (Number.isNaN(from.valueOf()) || Number.isNaN(to.valueOf())) return `${start} — ${end}`;

  const sameMonth =
    from.getUTCFullYear() === to.getUTCFullYear() && from.getUTCMonth() === to.getUTCMonth();
  if (sameMonth) return `${MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`;

  const day = (d) => d.getUTCDate();
  const short = (d) => MONTHS[d.getUTCMonth()].slice(0, 3);
  const sameYear = from.getUTCFullYear() === to.getUTCFullYear();
  return sameYear
    ? `${day(from)} ${short(from)} — ${day(to)} ${short(to)} ${to.getUTCFullYear()}`
    : `${day(from)} ${short(from)} ${from.getUTCFullYear()} — ${day(to)} ${short(to)} ${to.getUTCFullYear()}`;
}

// The same period said in a sentence, where the year is understood: "in
// November", "than October". A statement that straddles months keeps its dates.
function periodInSentence(statement) {
  const from = asDate(statement.periodStart);
  const to = asDate(statement.periodEnd);
  if (Number.isNaN(from.valueOf()) || Number.isNaN(to.valueOf())) return 'this statement';
  const sameMonth =
    from.getUTCFullYear() === to.getUTCFullYear() && from.getUTCMonth() === to.getUTCMonth();
  return sameMonth ? MONTHS[from.getUTCMonth()] : periodName(statement.periodStart, statement.periodEnd);
}

// The label under a bar in the trend: the month the statement ends in.
const monthTag = (statement) => {
  const d = asDate(statement.periodEnd);
  return Number.isNaN(d.valueOf()) ? '' : MONTHS[d.getUTCMonth()].slice(0, 3);
};

// "25 Nov" for a day heading over the lines.
function dayName(iso) {
  const d = asDate(iso);
  if (Number.isNaN(d.valueOf())) return String(iso || '');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`;
}

// One colour per category, in the order the categories are listed, so a
// category is the same colour in the bar, its row and its lines' tiles. Mid
// tones that read on both themes; what could not be placed is grey, because it
// is not a kind of spending.
const SERIES = ['#14b8a6', '#6366f1', '#f0b429', '#ec4899', '#0ea5e9', '#84cc16', '#a78bfa', '#f97316', '#22c55e', '#e11d48'];
const UNPLACED_COLOUR = 'var(--ink-3)';

// A change, coloured by what it means rather than by its sign. Spending more
// is the bad direction, which is the opposite of everywhere else in the app,
// so it is said here rather than assumed.
function Change({ amount, pct, currency }) {
  if (!amount) return <span className="stmt-flat">no change</span>;
  const up = amount > 0;
  return (
    <span className={`stmt-change ${up ? 'up' : 'down'}`}>
      {up ? '▲' : '▼'} <Money amount={Math.abs(amount)} currency={currency} compact />
      {pct == null ? null : <small> ({up ? '+' : ''}{pct}%)</small>}
    </span>
  );
}

// What each finding is in a line, and the figure that goes with it. The
// figure is the money involved — the charge, the pair, the cycle, the habit —
// as the full report shows it; the ranking is by what is at stake, which is a
// different number on purpose (see ../utils/statementRanking.js).
const INSIGHT = {
  duplicates: {
    tone: 'bad',
    figure: (f) => f.total ?? f.amount * f.times,
    say: (f) =>
      `${f.merchant} took the same amount ${f.times === 2 ? 'twice' : `${f.times} times`} on ${dayName(f.date)}.`,
  },
  outliers: {
    tone: 'warn',
    figure: (f) => f.amount,
    say: (f, money) => (
      <>
        {f.merchant}. {f.category} is usually about {money(f.typical)} a line.
      </>
    ),
  },
  repeats: {
    tone: 'info',
    figure: (f) => f.amount,
    say: (f) => `${f.merchant}, charging on a monthly cycle, ${f.times} times.`,
  },
  frequent: {
    tone: 'plain',
    figure: (f) => f.total,
    say: (f) => `${f.merchant}, ${f.times} times. Small enough that no single line stands out.`,
  },
};

// The filters over the short list of lines. The full table has more; these are
// the three somebody reaches for before deciding to open it.
const LINE_FILTERS = [
  ['all', 'All', () => true],
  ['out', 'Out', (r) => r.direction === 'out'],
  ['in', 'In', (r) => r.direction === 'in'],
  ['refund', 'Refunds', (r) => r.kind === 'refund' || r.kind === 'cashback'],
];

// How many lines the page shows before the table takes over. Enough to see a
// week or so; a hundred and fifteen is what the table is for.
const LINES_ON_PAGE = 8;

export default function Statements({ phone, readOnly, accounts = [], sharedFile = null, onSharedTaken }) {
  const [kept, setKept] = useState(null);
  const [error, setError] = useState(null);
  const [scanning, setScanning] = useState(false);
  // A file shared to bayt from another app, handed to the scanner as it opens.
  const [startFile, setStartFile] = useState(null);
  useEffect(() => {
    if (!sharedFile) return;
    onSharedTaken?.();
    if (readOnly) return;
    setStartFile(sharedFile);
    setScanning(true);
  }, [sharedFile, readOnly, onSharedTaken]);
  // The statement the page is about. Null means the newest, which is what
  // somebody opening this page wants without choosing anything first.
  const [selectedId, setSelectedId] = useState(null);
  // Statements already fetched in full, by id, so moving back to one is
  // instant rather than another round trip.
  const [details, setDetails] = useState({});
  // The selected statement against the one before it: drives the sentence and
  // the change beside each category. Never overridden by the pickers below.
  const [baseline, setBaseline] = useState(null);
  // Two statements chosen in "What changed", when somebody picks other than
  // the default pair.
  const [chosen, setChosen] = useState(null);
  const [pair, setPair] = useState(null);
  const [forgetting, setForgetting] = useState(null);
  // The full report, opened over the page: which statement, and where in it.
  const [open, setOpen] = useState(null);
  const [lineQuery, setLineQuery] = useState('');
  const [lineFilter, setLineFilter] = useState('all');
  const { show } = useToast();

  // Amounts show inside an opened report, exactly as they do inside a scan.
  // The eye hides the page because the page simply sits there; opening a
  // report is the opposite — you picked a document and asked for it. This is a
  // smaller scope than the toggle, not an override of it.
  const display = useContext(DisplayContext);
  const shownInReport = useMemo(() => ({ ...display, amountsHidden: false }), [display]);

  const load = useCallback(async () => {
    try {
      setError(null);
      setKept(await getKeptStatements());
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const statements = useMemo(() => kept?.statements ?? [], [kept]);
  // Oldest first, as the server orders the trend: a trend is read left to right.
  const trend = useMemo(() => kept?.trend ?? [], [kept]);
  // Newest first, as the strip is read from the left.
  const newestFirst = useMemo(
    () => [...statements].sort((a, b) => String(b.periodStart).localeCompare(String(a.periodStart))),
    [statements],
  );

  const selected =
    newestFirst.find((s) => String(s.id) === String(selectedId)) ?? newestFirst[0] ?? null;
  const currency = selected?.currency ?? statements[0]?.currency ?? '';
  const at = selected ? trend.findIndex((t) => String(t.id) === String(selected.id)) : -1;
  const figures = at >= 0 ? trend[at] : null;
  const previous = at > 0 ? statements.find((s) => String(s.id) === String(trend[at - 1].id)) : null;
  const detail = selected ? details[selected.id] : null;

  // The selected statement in full: its rows and the analysis worked out from
  // them. Fetched on selection and kept.
  useEffect(() => {
    if (!selected || details[selected.id]) return undefined;
    let live = true;
    getKeptStatement(selected.id)
      .then((full) => live && setDetails((held) => ({ ...held, [selected.id]: full })))
      .catch((err) => live && setError(err.message));
    return () => {
      live = false;
    };
  }, [selected, details]);

  // Against the statement before. The server already worked out the newest
  // pair; any other is asked for.
  useEffect(() => {
    setChosen(null);
    setPair(null);
    if (!selected || !previous) {
      setBaseline(null);
      return undefined;
    }
    const latest = kept?.latest;
    if (latest && String(latest.afterId) === String(selected.id) && String(latest.beforeId) === String(previous.id)) {
      setBaseline(latest);
      return undefined;
    }
    let live = true;
    setBaseline(null);
    compareKeptStatements(previous.id, selected.id)
      .then((answer) => live && setBaseline(answer))
      .catch((err) => live && setError(err.message));
    return () => {
      live = false;
    };
    // The ids are what matter; the objects are rebuilt on every load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, previous?.id, kept]);

  const comparison = pair ?? baseline;
  const comparedIds = {
    before: chosen?.before ?? comparison?.beforeId ?? comparison?.before?.id ?? previous?.id ?? '',
    after: chosen?.after ?? comparison?.afterId ?? comparison?.after?.id ?? selected?.id ?? '',
  };
  const beforeStatement = statements.find((s) => String(s.id) === String(comparedIds.before));

  async function choose(beforeId, afterId) {
    if (!beforeId || !afterId || String(beforeId) === String(afterId)) return;
    setChosen({ before: beforeId, after: afterId });
    try {
      setPair(await compareKeptStatements(beforeId, afterId));
    } catch (err) {
      setError(err.message);
    }
  }

  // Where it went, grouped by the same rules as the report, each with its
  // colour and its change against the statement before.
  const categories = useMemo(() => {
    if (!detail) return [];
    const change = new Map((baseline?.categories ?? []).map((row) => [categoryKey(row.name), row]));
    let colour = 0;
    return groupCategories(detail.rows).map((cat) => ({
      ...cat,
      colour: cat.unplaced ? UNPLACED_COLOUR : SERIES[colour++ % SERIES.length],
      move: change.get(categoryKey(cat.category)) ?? null,
    }));
  }, [detail, baseline]);
  const colourOf = useMemo(
    () => new Map(categories.map((cat) => [categoryKey(cat.category), cat.colour])),
    [categories],
  );

  const insights = useMemo(() => (detail ? rank(detail.findings).slice(0, 3) : []), [detail]);

  // The short list of lines: newest first, filtered and searched, grouped by
  // day like Activity.
  const lineView = useMemo(() => {
    if (!detail) return { days: [], shown: 0, matched: 0 };
    const match = LINE_FILTERS.find(([key]) => key === lineFilter)?.[2] ?? (() => true);
    const needle = lineQuery.trim().toLowerCase();
    const matched = detail.rows
      .filter(match)
      .filter(
        (row) =>
          !needle ||
          [row.merchant, row.raw, row.category, row.what].some((field) =>
            String(field ?? '').toLowerCase().includes(needle),
          ),
      )
      .map((row, i) => ({ row, i }))
      .sort((a, b) => String(b.row.date).localeCompare(String(a.row.date)) || a.i - b.i)
      .map(({ row }) => row);
    const days = [];
    for (const row of matched.slice(0, LINES_ON_PAGE)) {
      const last = days[days.length - 1];
      if (last && last.date === row.date) last.rows.push(row);
      else days.push({ date: row.date, rows: [row] });
    }
    return { days, shown: Math.min(LINES_ON_PAGE, matched.length), matched: matched.length };
  }, [detail, lineFilter, lineQuery]);

  const openReport = (start) => detail && setOpen({ report: detail, start });

  // The same file a scan offers, built from the stored rows. Named for the
  // period rather than the file it came from: the original file name was never
  // stored, and "August 2026" is what somebody looking for this later would
  // call it anyway.
  function downloadCsv(report = open?.report ?? detail) {
    if (!report) return;
    const blob = new Blob([toCsv(report.rows, report.currency)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${periodName(report.periodStart, report.periodEnd).replace(/[^\w]+/g, '-')}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Released on the next turn rather than immediately: revoking it in the
    // same tick cancels the download in some browsers before it has started.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function forget(statement) {
    try {
      await forgetStatement(statement.id);
      setSelectedId(null);
      setDetails((held) => {
        const next = { ...held };
        delete next[statement.id];
        return next;
      });
      await load();
      show(`${periodName(statement.periodStart, statement.periodEnd)} forgotten`);
    } catch (err) {
      setError(err.message);
    } finally {
      setForgetting(null);
    }
  }

  // Reading a statement starts here. It opens as a dialog rather than a screen
  // of its own: a reading you did not keep is gone the moment it closes.
  const scanButton = readOnly ? null : (
    <button onClick={() => setScanning(true)}>
      <Search size={14} /> Scan a statement
    </button>
  );

  // Above every early return below. The state where nothing is kept yet is
  // exactly the state where somebody most needs the button.
  const chrome = (
    <>
      {/* At a desk the action sits in the top bar; a phone's bar has no room,
          so there it stays on the page — the same arrangement Recurring uses. */}
      {scanButton ? (
        phone ? (
          <div className="section-head">
            <span />
            {scanButton}
          </div>
        ) : (
          <ToolbarSlot>{scanButton}</ToolbarSlot>
        )
      ) : null}

      {/* A kept statement, opened into the document it was read as —
          deliberately the same component a scan renders, so there is one way
          of reading a statement rather than two to keep in agreement. */}
      {open && (
        <DisplayContext.Provider value={shownInReport}>
          <Modal
            title={periodName(open.report.periodStart, open.report.periodEnd)}
            onClose={() => setOpen(null)}
            className="scanner room"
            bare
          >
            <StatementReport
              report={open.report}
              currency={open.report.currency}
              account={open.report.accountName ? { name: open.report.accountName } : null}
              fileName={periodName(open.report.periodStart, open.report.periodEnd)}
              keptOn={open.report.keptAt}
              onDownloadCsv={() => downloadCsv(open.report)}
              onClose={() => setOpen(null)}
              start={open.start}
            />
          </Modal>
        </DisplayContext.Provider>
      )}

      {scanning && (
        <Suspense fallback={null}>
          <StatementScanner
            onClose={() => {
              setScanning(false);
              setStartFile(null);
            }}
            accounts={accounts}
            initialFile={startFile}
            // Keeping one is the only thing in that dialog this page can see
            // the result of, so the page fills in without waiting for the
            // dialog to close.
            onKept={load}
          />
        </Suspense>
      )}
    </>
  );

  if (error) {
    return (
      <>
        {chrome}
        <div className="card">
          <p className="error-text">{error}</p>
        </div>
      </>
    );
  }

  if (!kept) {
    return (
      <>
        {chrome}
        <SkeletonRows count={4} />
      </>
    );
  }

  // Nothing kept yet. The page says what it is for and where the button is,
  // rather than showing an empty frame for a table that has no rows.
  if (statements.length === 0) {
    return (
      <>
        {chrome}
        <div className="card stmt-empty">
          <h3>No statements kept yet</h3>
          <p className="muted">
            Scanning a statement reads it and then forgets it — the rows are gone when you close
            the dialog, which is the promise the scanner has always made. Press <b>Keep</b> on a
            report and it stays here instead, so the next one has something to be compared against.
          </p>
          <p className="muted">
            Statements live on their own. Nothing kept here is written to your accounts, and
            nothing in your accounts is read to produce any of it.
          </p>
          <p className="muted">
            {readOnly
              ? 'You have view-only access to this household, so scanning and keeping are not yours to do here.'
              : 'Scan a statement to start.'}
          </p>
        </div>
      </>
    );
  }

  const rec = detail?.reconciliation ?? {};
  const spent = figures?.spent ?? detail?.overview?.spent ?? 0;
  const spentBefore = previous ? trend[at - 1]?.spent : null;
  const diff = spentBefore == null ? null : Math.round((spent - spentBefore) * 100) / 100;
  const trendShown = trend.slice(-6);
  const trendMax = Math.max(1, ...trendShown.map((t) => t.spent));
  const credits = detail
    ? [
        ['Paid off', detail.overview.credits?.payments, 'not income'],
        ['Came in', detail.overview.credits?.income, null],
        ['Refunded', detail.overview.credits?.refunds, null],
        ['Cashback', detail.overview.credits?.cashback, null],
      ].filter(([, amount]) => amount > 0)
    : [];
  const money = (n) => <Money amount={n} currency={currency} />;

  // The written half of "What changed": the largest move each way, said in a
  // sentence, before the lists that back it up.
  const movedUp = (comparison?.categories ?? []).filter((r) => r.change > 0).sort((a, b) => b.change - a.change)[0];
  const movedDown = (comparison?.categories ?? []).filter((r) => r.change < 0).sort((a, b) => a.change - b.change)[0];
  const moveMax = Math.max(1, ...(comparison?.categories ?? []).slice(0, 6).flatMap((r) => [r.before, r.after]));

  // The dialogs first and at the same place as in every early return above,
  // with the page as their sibling. Keeping the first statement turns the empty
  // state into this page while the scanner is still open; had the page been
  // the parent, React would have seen a new tree and closed the scanner in the
  // middle of keeping.
  return (
    <>
      {chrome}
      <div className="stmt-page">

      {/* The answer, first. */}
      <p className="stmt-answer" aria-live="polite">
        You spent <b>{money(spent)}</b> in {periodInSentence(selected)}
        {diff == null || !previous ? (
          ''
        ) : diff === 0 ? (
          <>, the same as {periodInSentence(previous)}</>
        ) : (
          <>
            ,{' '}
            <span className={diff > 0 ? 'up' : 'down'}>
              <Money amount={Math.abs(diff)} currency={currency} compact /> {diff > 0 ? 'more' : 'less'}
            </span>{' '}
            than {periodInSentence(previous)}
          </>
        )}
        .
        {rec.closing != null ? (
          <>
            {' '}
            {rec.reads === 'card' ? 'You owe' : 'It closed at'} <b>{money(rec.closing)}</b>
            {rec.status === 'ok'
              ? ', and the lines add up to it.'
              : rec.status === 'mismatch'
                ? ', but the lines do not add up to it.'
                : '.'}
          </>
        ) : null}
      </p>

      {/* The statements, as months to move between. Newest on the left. */}
      <nav className="stmt-list" aria-label="Kept statements">
        <ul>
          {newestFirst.map((statement) => {
            const t = trend.find((x) => String(x.id) === String(statement.id));
            const on = String(statement.id) === String(selected.id);
            return (
              <li key={statement.id} className={on ? 'on' : ''}>
                <button
                  className="stmt-month"
                  aria-pressed={on}
                  onClick={() => setSelectedId(statement.id)}
                >
                  <span className="n">{periodName(statement.periodStart, statement.periodEnd)}</span>
                  <small>
                    <Money amount={t?.spent ?? 0} currency={statement.currency || currency} compact />
                    {phone ? '' : ` spent · ${statement.lines} lines`}
                  </small>
                </button>
              </li>
            );
          })}
        </ul>
        {/* Beside the months rather than among them: it is an action, not a
            statement, and the list counts statements. */}
        {readOnly ? null : (
          <button className="stmt-month stmt-add" onClick={() => setScanning(true)}>
            + Add
          </button>
        )}
      </nav>

      {!detail ? (
        <SkeletonRows count={4} />
      ) : (
        <>
          <div className="stmt-row stmt-row-top">
            {/* The bill, and whether the reading adds up to it. */}
            <section className="card stmt-bill">
              <span className="stmt-eyebrow">
                {rec.closing == null
                  ? 'What these lines moved'
                  : rec.reads === 'card'
                    ? 'Owed at the end of this statement'
                    : 'Balance at the end of this statement'}
              </span>
              <b className="stmt-big">
                <Money
                  amount={rec.closing ?? Math.abs(detail.overview.spent - detail.overview.credited)}
                  currency={currency}
                />
              </b>
              <span className="stmt-bill-line">
                {rec.status === 'ok' ? (
                  <span className="stmt-chip ok">✓ Adds up</span>
                ) : rec.status === 'mismatch' ? (
                  <span className="stmt-chip bad">Does not add up</span>
                ) : (
                  <span className="stmt-chip plain">Not checked</span>
                )}
                <span className="muted">
                  {rec.opening != null ? <>opened at {money(rec.opening)} · </> : null}
                  {periodName(selected.periodStart, selected.periodEnd)}
                </span>
              </span>
              <span className="stmt-credits">
                <span>
                  Spent <b>{money(detail.overview.spent)}</b>
                </span>
                {credits.map(([label, amount, note]) => (
                  <span key={label}>
                    {label} <b className={label === 'Paid off' ? '' : 'in'}>{money(amount)}</b>
                    {note ? <small> {note}</small> : null}
                  </span>
                ))}
              </span>
              <span className="stmt-bill-actions">
                <button className="link stmt-open" onClick={() => openReport({ at: 'bill' })}>
                  Open the full report
                </button>
                <button className="link" onClick={() => downloadCsv(detail)}>
                  Download CSV
                </button>
                {readOnly ? null : (
                  <button className="link stmt-forget" onClick={() => setForgetting(selected)}>
                    Forget
                  </button>
                )}
              </span>
            </section>

            {/* Spent per statement, the selected one marked. Each bar is a way
                to that statement. */}
            <section className="card stmt-trend">
              <div className="stmt-card-head">
                <h3>Spent per statement</h3>
                {diff != null && spentBefore > 0 ? (
                  <small>
                    {monthTag(selected)} is {Math.abs(Math.round((diff / spentBefore) * 100))}%{' '}
                    {diff > 0 ? 'above' : 'below'} {monthTag(previous)}
                  </small>
                ) : null}
              </div>
              <div className="stmt-bars" role="list">
                {trendShown.map((t) => {
                  const on = String(t.id) === String(selected.id);
                  const s = statements.find((x) => String(x.id) === String(t.id));
                  return (
                    <button
                      key={t.id}
                      role="listitem"
                      className={`stmt-barcol${on ? ' on' : ''}`}
                      onClick={() => setSelectedId(t.id)}
                      aria-label={`${s ? periodName(s.periodStart, s.periodEnd) : ''}`}
                    >
                      <span className="v">
                        <Money amount={t.spent} currency={currency} compact />
                      </span>
                      <i style={{ height: `${Math.max(4, (t.spent / trendMax) * 100)}%` }} />
                      <span className="m">{s ? monthTag(s) : ''}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          </div>

          {/* The three things worth knowing, worst first. */}
          {insights.length > 0 && (
            <div className="stmt-insights">
              {insights.map((f) => {
                const kind = INSIGHT[f.kind];
                return (
                  <button key={f.id} className="stmt-insight" onClick={() => openReport({ at: 'stands' })}>
                    <span className={`stmt-chip ${kind.tone}`}>{f.label}</span>
                    <b>{money(kind.figure(f))}</b>
                    <span>{kind.say(f, money)}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="stmt-row">
            {/* Where it went, each category with its change against the
                statement before. A row is the way to its lines. */}
            <section className="card stmt-where">
              <div className="stmt-card-head">
                <h3>Where it went</h3>
                <small>{previous ? `change against ${monthTag(previous)}` : `${categories.length} categories`}</small>
              </div>
              <div className="stmt-stack" aria-hidden="true">
                {categories.map((cat) => (
                  <i key={cat.key} style={{ flex: cat.total, background: cat.colour }} />
                ))}
              </div>
              <ul className="stmt-cats">
                {categories.map((cat) => (
                  <li key={cat.key} className={cat.unplaced ? 'unplaced' : ''}>
                    <button
                      onClick={() =>
                        openReport({ at: 'lines', only: cat.category, sort: { by: 'amount', dir: -1 } })
                      }
                    >
                      <i className="dot" style={{ background: cat.colour }} />
                      <span className="n">
                        {cat.category}
                        <small>
                          {cat.count} line{cat.count === 1 ? '' : 's'}
                        </small>
                      </span>
                      <span className="bar">
                        <i style={{ width: `${cat.share}%`, background: cat.colour }} />
                      </span>
                      <span className="a">{money(cat.total)}</span>
                      <span className="d">
                        {previous ? (
                          // Only categories that moved are compared; one that is
                          // missing from the comparison spent the same both times.
                          cat.move ? (
                            <Change amount={cat.move.change} currency={currency} />
                          ) : (
                            <span className="stmt-flat">same</span>
                          )
                        ) : (
                          `${cat.share}%`
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            {/* The lines, by day, newest first. The full table, sortable,
                is one press away. */}
            <section className="card stmt-lines">
              <div className="stmt-card-head">
                <h3>The lines</h3>
                <button
                  className="link"
                  onClick={() =>
                    openReport({ at: 'lines', query: lineQuery, filter: lineFilter })
                  }
                >
                  Open the table
                </button>
              </div>
              <div className="stmt-line-tools">
                <input
                  className="stmt-line-search"
                  type="search"
                  value={lineQuery}
                  onChange={(e) => setLineQuery(e.target.value)}
                  placeholder={`Search ${detail.rows.length} lines`}
                  aria-label={`Search ${detail.rows.length} lines`}
                />
                <span className="stmt-line-chips">
                  {LINE_FILTERS.map(([key, label]) => (
                    <button
                      key={key}
                      className={`scan-chip${lineFilter === key ? ' on' : ''}`}
                      onClick={() => setLineFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </span>
              </div>
              {lineView.days.length === 0 ? (
                <p className="muted">No line here matches that.</p>
              ) : (
                <div className="stmt-day-lines">
                  {lineView.days.map((day) =>
                    day.rows.map((row, i) => (
                      <div
                        className={`stmt-line${row.confidence === 'low' ? ' unsure' : ''}${i === 0 ? ' first' : ''}`}
                        key={`${day.date}-${row.raw}-${i}`}
                      >
                        {/* The day once, on its first line: the lines of one day
                            read as a group without a heading row each. */}
                        <span className="when">{i === 0 ? dayName(day.date) : ''}</span>
                        <span
                          className="tile"
                          aria-hidden="true"
                          style={{
                            background:
                              row.direction === 'in'
                                ? 'var(--pos)'
                                : colourOf.get(categoryKey(row.category)) ?? UNPLACED_COLOUR,
                          }}
                        >
                          {String(row.merchant || row.raw || '?').slice(0, 2).toUpperCase()}
                        </span>
                        <span className="w">
                          <b>{row.merchant}</b>
                          <small>
                            {row.what}
                            {row.confidence === 'low' ? ' · not sure' : ''}
                          </small>
                        </span>
                        <span className={`a${row.direction === 'in' ? ' in' : ''}`}>
                          {row.direction === 'in' ? '+' : ''}
                          {money(row.amount)}
                        </span>
                      </div>
                    )),
                  )}
                </div>
              )}
              {lineView.matched > lineView.shown ? (
                <p className="stmt-lines-more">
                  <span className="muted">
                    {lineView.shown} of {lineView.matched}
                  </span>
                  <button
                    className="link"
                    onClick={() => openReport({ at: 'lines', query: lineQuery, filter: lineFilter })}
                  >
                    See all {lineView.matched} in the table
                  </button>
                </p>
              ) : null}
            </section>
          </div>
        </>
      )}

      {/* What changed: the selected statement against the one before, or any
          two somebody picks. Written first, then the lists that back it up. */}
      <section className="card stmt-compare">
        <div className="stmt-card-head">
          <h3>
            {beforeStatement && !chosen ? `What changed since ${periodInSentence(beforeStatement)}` : 'What changed'}
          </h3>
          {statements.length >= 2 && (
            <div className="stmt-pick">
              <select
                aria-label="Earlier statement"
                value={comparedIds.before}
                onChange={(e) => choose(e.target.value, comparedIds.after)}
              >
                {newestFirst.map((s) => (
                  <option key={s.id} value={s.id}>
                    {periodName(s.periodStart, s.periodEnd)}
                  </option>
                ))}
              </select>
              <span className="stmt-vs">against</span>
              <select
                aria-label="Later statement"
                value={comparedIds.after}
                onChange={(e) => choose(comparedIds.before, e.target.value)}
              >
                {newestFirst.map((s) => (
                  <option key={s.id} value={s.id}>
                    {periodName(s.periodStart, s.periodEnd)}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {statements.length < 2 ? (
          <p className="muted">
            One statement cannot be compared with anything. Keep a second and this fills in.
          </p>
        ) : !previous && !chosen ? (
          <p className="muted">
            This is the earliest statement kept, so there is nothing before it. Pick two above to
            compare any pair.
          </p>
        ) : !comparison ? (
          <SkeletonRows count={2} />
        ) : (
          <>
            <p className="stmt-headline">
              Spending{' '}
              <Change amount={comparison.spent.change} pct={comparison.spent.pct} currency={currency} />
              .
              {movedUp || movedDown ? (
                <span className="stmt-headline-why">
                  {movedUp ? (
                    <>
                      {' '}
                      {movedUp.name} went up by{' '}
                      <b className="up">
                        <Money amount={movedUp.change} currency={currency} compact />
                      </b>
                    </>
                  ) : null}
                  {movedUp && movedDown ? ';' : ''}
                  {movedDown ? (
                    <>
                      {' '}
                      {movedDown.name} came down by{' '}
                      <b className="down">
                        <Money amount={Math.abs(movedDown.change)} currency={currency} compact />
                      </b>
                    </>
                  ) : null}
                  .
                </span>
              ) : null}
            </p>

            {/* Before the category list, not after it: this is the one thing
                that can make every figure under it misleading, and a caveat
                printed below the claim it qualifies is a caveat nobody reads. */}
            {comparison.recategorised?.length > 0 && (
              <div className="stmt-caveat">
                <b>Read the categories with this in mind.</b> The reading filed{' '}
                {comparison.recategorised.length === 1 ? 'a merchant' : 'some merchants'}{' '}
                differently in the two statements, so part of what looks like a category moving is
                the same spending wearing another name.
                <ul>
                  {comparison.recategorised.map((r) => (
                    <li key={r.merchant}>
                      <b>{r.merchant}</b> — {r.was} then {r.now},{' '}
                      <Money amount={r.amount} currency={currency} compact /> of it
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="stmt-compare-cols">
              <div>
                <h4>Categories</h4>
                {comparison.categories.length === 0 ? (
                  <p className="muted">Nothing moved between categories.</p>
                ) : (
                  <ul className="stmt-moves">
                    {comparison.categories.slice(0, 6).map((row) => (
                      <li key={row.name}>
                        <span className="n">{row.name}</span>
                        <span className="pair" aria-hidden="true">
                          <i className="b" style={{ width: `${(row.before / moveMax) * 100}%` }} />
                          <i className="a" style={{ width: `${(row.after / moveMax) * 100}%` }} />
                        </span>
                        <Change amount={row.change} currency={currency} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <h4>Merchants</h4>
                {[
                  ['New this statement', comparison.merchants.appeared, (r) => money(r.after)],
                  ['Gone since the last one', comparison.merchants.stopped, (r) => <span className="muted">{money(r.before)}</span>],
                  [
                    'Charging something different',
                    comparison.merchants.moved,
                    (r) => (
                      <>
                        <s>{money(r.before)}</s>{money(r.after)}
                      </>
                    ),
                  ],
                ]
                  .filter(([, list]) => list.length > 0)
                  .map(([title, list, figure]) => (
                    <div key={title} className="stmt-merchants">
                      <p className="stmt-sub">{title}</p>
                      <ul>
                        {list.slice(0, 5).map((row) => (
                          <li key={row.name}>
                            <span>{row.name}</span>
                            <span className="a">{figure(row)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                {comparison.merchants.appeared.length +
                  comparison.merchants.stopped.length +
                  comparison.merchants.moved.length ===
                0 ? (
                  <p className="muted">The same merchants, charging the same.</p>
                ) : null}
              </div>
            </div>
          </>
        )}
      </section>

      {/* The finding a single statement structurally cannot produce. A monthly
          subscription appears exactly once in a one-month statement; across
          kept statements it appears once per statement, which is the rhythm
          the repeat-finder was always looking for. */}
      {kept.recurring.length > 0 && (
        <section className="card stmt-recurring">
          <div className="stmt-card-head">
            <h3>Charging you every statement</h3>
            <small>found by comparing the statements you kept</small>
          </div>
          <ul className="stmt-movers">
            {kept.recurring.slice(0, 12).map((item) => (
              <li className="stmt-mover" key={item.merchant}>
                <span className="n">
                  {item.merchant}
                  <small>
                    {item.statements} statements
                    {item.priceMove ? ` · was ${item.priceMove.before}` : ''}
                  </small>
                </span>
                <span className="a">
                  <Money amount={item.latest} currency={currency} compact />
                </span>
                {item.priceMove ? (
                  <Change amount={item.priceMove.change} pct={item.priceMove.pct} currency={currency} />
                ) : (
                  <span className="stmt-flat">same each time</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      </div>

      {forgetting && (
        <ConfirmDialog
          title="Forget this statement?"
          detail={`${periodName(
            forgetting.periodStart,
            forgetting.periodEnd,
          )} and its ${forgetting.lines} lines are removed. Nothing in your accounts changes.`}
          confirmLabel="Forget it"
          onConfirm={() => forget(forgetting)}
          onCancel={() => setForgetting(null)}
        />
      )}
    </>
  );
}
