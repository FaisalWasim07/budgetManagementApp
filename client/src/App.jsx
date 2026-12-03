import { useCallback, useEffect, useRef, useState } from 'react';
import Dashboard from './pages/Dashboard';
import Stats from './pages/Stats';
import Recurring from './pages/Recurring';
import Statements from './pages/Statements';
import { takeSharedFile } from './utils/sharedFile';
import { useToast } from './utils/toast';
import Activity from './pages/Activity';
import Account from './pages/Account';
import HouseholdSetup from './pages/HouseholdSetup';
import MonthSelector from './components/MonthSelector';
import SettingsModal from './components/SettingsModal';
import HouseholdMenu from './components/HouseholdMenu';
import Sidebar from './components/Sidebar';
import HouseholdModal from './components/HouseholdModal';
import OverflowMenu from './components/OverflowMenu';
import GooeyAdd from './components/GooeyAdd';
import AddSheet from './components/AddSheet';
import Splash from './components/Splash';
import TransferModal from './components/TransferModal';
import PasskeyNudge from './components/PasskeyNudge';
import { Bars, Doc, Eye, EyeOff, Home, List, Mark, Refresh, Repeat } from './components/icons';
import { getSummary, getTrend, getCategories } from './api/summary';
import { logout } from './api/auth';
import { listHouseholds } from './api/households';
import { setActiveHousehold } from './api/client';
import { currentMonth } from './utils/month';
import { usePullToRefresh } from './utils/gestures';
import { DisplayContext } from './utils/display';
import { clearLiveCache, useLiveData } from './utils/live';
import { proveItIsYou, UNLOCK_MINUTES } from './utils/lock';
import { applyTheme, loadTheme, saveTheme, nextTheme } from './utils/theme';

// Five destinations, the same five on both shells. Activity was the tail of
// Home, which is why Home was the longest screen in the app. Statements is the
// odd one out and deliberately so: the other four are views of the ledger, and
// that one is the documents a bank printed, which the ledger never sees.
const PAGES = [
  ['dashboard', 'Home', Home],
  ['activity', 'Activity', List],
  ['stats', 'Stats', Bars],
  ['recurring', 'Recurring', Repeat],
  ['statements', 'Statements', Doc],
];
// Activity is still a page, but it is reached from the month card on Home
// (and Latest's "See all") rather than the navigation: it is the detail behind
// the month's figures, so it opens from them, and while it is open Home stays
// the lit destination.
const NAV = PAGES.filter(([key]) => key !== 'activity');
const navKey = (page) => (page === 'activity' ? 'dashboard' : page);

const LAST_HOUSEHOLD = 'budget.householdId';
const NAV_COLLAPSED = 'budget.navCollapsed';

const PHONE = '(max-width: 700px)';

const isPhone = () => typeof window !== 'undefined' && window.matchMedia(PHONE).matches;

// The two shells hold the same controls in different places, so only one of
// them may exist at a time. Hiding the spare with CSS leaves a second "Menu"
// button in the page for anything that reads it rather than looks at it.
function usePhone() {
  const [phone, setPhone] = useState(isPhone);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const sync = () => setPhone(query.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return phone;
}

export default function App({ user, onSignedOut, onUserChange }) {
  const [page, setPage] = useState('dashboard');
  // Which account's screen is open. Held as an id rather than the account
  // itself so it survives a reload of the summary — balances change under it.
  const [accountId, setAccountId] = useState(null);
  const [month, setMonth] = useState(currentMonth());
  const [households, setHouseholds] = useState(null);
  const [householdId, setHouseholdId] = useState(() => {
    const saved = Number(localStorage.getItem(LAST_HOUSEHOLD));
    return Number.isFinite(saved) && saved > 0 ? saved : null;
  });
  const [addingHousehold, setAddingHousehold] = useState(false);
  const [showHousehold, setShowHousehold] = useState(false);
  const [summary, setSummary] = useState(null);
  const [trend, setTrend] = useState([]);
  const [categories, setCategories] = useState([]);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState(undefined);
  const [settingsSection, setSettingsSection] = useState(undefined);
  // Waved away for this session only. Not stored: a passkey is worth asking
  // for again next time, and a flag in one browser saying otherwise is the
  // thing this whole area moved away from.
  const [nudgeDismissed, setNudgeDismissed] = useState(false);
  const [sheet, setSheet] = useState(null);
  const [showTransfer, setShowTransfer] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // Always on when the app opens. Anyone can be looking over your shoulder on a
  // phone, and a setting that remembers "shown" is a setting that shows your
  // balance to the room the moment you unlock it.
  const [amountsHidden, setAmountsHidden] = useState(true);
  // Whether the current hide was asked for or imposed. A tap gets the dust; the
  // app hiding itself does not have a second to spend on an animation.
  const [instantHide, setInstantHide] = useState(false);
  // Set when this device is asking for a passkey and the prompt is up, so the
  // eye can say it is waiting rather than looking broken.
  const [proving, setProving] = useState(false);
  const [lockError, setLockError] = useState(null);
  // The account's answer, carried on the session so the first render already
  // knows — rather than showing the figures and then deciding to hide them.
  //
  // Two halves, because the setting is on for everyone by default and only
  // means something once there is a passkey to answer with. Registering the
  // first one is what makes the eye start asking; removing the last one lets it
  // go back to being just an eye, rather than stranding somebody outside their
  // own figures.
  const [wantsLock, setWantsLock] = useState(Boolean(user.lock_amounts));
  // The sidebar folded to a rail of icons. Per device, like light and dark: a
  // laptop screen and a wide monitor want different answers, and neither is
  // something the account should carry to the other.
  const [navCollapsed, setNavCollapsed] = useState(() => {
    try {
      return localStorage.getItem(NAV_COLLAPSED) === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(NAV_COLLAPSED, navCollapsed ? '1' : '0');
    } catch {
      // Private browsing: it still folds, it just is not remembered.
    }
  }, [navCollapsed]);

  // Who this login is in the household being looked at: the person it is
  // linked to, by name. Held across the moment a household switch empties the
  // summary, so the sidebar does not blink to the username and back. A login
  // linked to nobody here — a viewer, say — falls back to the username.
  const lastName = useRef(null);
  const linkedName = summary?.persons?.find((p) => p.userId === user.id)?.name ?? null;
  if (summary) lastName.current = linkedName;
  const myName = summary ? linkedName : lastName.current;
  const [hasPasskeys, setHasPasskeys] = useState(Boolean(user.has_passkeys));
  const locked = wantsLock && hasPasskeys;
  const [theme, setTheme] = useState(loadTheme);
  const phone = usePhone();
  // Every list on screen registers its own reload here, so one button can
  // refresh whichever screen you happen to be on without the bar knowing which
  // screen that is.
  const { refreshAll, busy, register } = useLiveData();

  // Refresh is buried in the overflow menu on a phone, because the top bar has
  // no width for it — so a pull from the top puts it back under the thumb.
  const { pull, armed } = usePullToRefresh(phone, refreshAll);

  const household = households?.find((h) => h.id === householdId) ?? null;
  const readOnly = household?.role === 'viewer';

  useEffect(() => {
    applyTheme(theme);
    saveTheme(theme);
  }, [theme]);

  // ...and again the moment the app stops being the thing on screen. Revealing
  // a balance is a decision about the room you are in, and leaving the app
  // takes you out of that room: switching apps, locking the phone, or handing
  // it to someone to look at a photo. The reveal was for you, at that moment,
  // and it does not survive the moment.
  //
  // visibilitychange rather than window blur, which also fires for a click on
  // another window while the page is still in plain view — re-masking then is
  // just the figures flickering at you. pagehide covers the iOS case where a
  // page goes into the back/forward cache without a visibility change first.
  useEffect(() => {
    const hide = () => {
      if (document.visibilityState !== 'hidden') return;
      setInstantHide(true);
      setAmountsHidden(true);
    };
    const hideNow = () => {
      setInstantHide(true);
      setAmountsHidden(true);
    };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', hideNow);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', hideNow);
    };
  }, []);

  // A reveal is good for a few minutes and then closes itself. Backgrounding
  // the app already hides it; this covers the phone left face-up on a table,
  // which is the same exposure with nobody there to notice.
  useEffect(() => {
    if (amountsHidden || !locked) return undefined;
    const timer = setTimeout(() => {
      setInstantHide(true);
      setAmountsHidden(true);
    }, UNLOCK_MINUTES * 60 * 1000);
    return () => clearTimeout(timer);
  }, [amountsHidden, locked]);

  // Which household the API talks to has to be set before any data request, so
  // it is pushed into the client rather than passed through every call.
  useEffect(() => {
    setActiveHousehold(householdId);
    if (householdId) localStorage.setItem(LAST_HOUSEHOLD, String(householdId));
  }, [householdId]);

  const loadHouseholds = useCallback(async () => {
    const list = await listHouseholds();
    setHouseholds(list);
    // A remembered household that has since been left falls back to the first
    // one they still belong to, rather than to an error.
    setHouseholdId((current) => {
      if (current && list.some((h) => h.id === current)) return current;
      return list[0]?.id ?? null;
    });
    return list;
  }, []);

  useEffect(() => {
    loadHouseholds().catch((err) => setError(err.message));
  }, [loadHouseholds]);

  // The summary is what every page reads, so it loads first and the heavier
  // chart queries follow — the dashboard is usable without waiting for them.
  const load = useCallback(async () => {
    if (!householdId) return;
    setActiveHousehold(householdId);
    setLoading(true);
    try {
      setSummary(await getSummary(month));
      setError(null);
      const [t, c] = await Promise.all([getTrend(12, month), getCategories(month)]);
      setTrend(t);
      setCategories(c);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [month, householdId]);

  useEffect(() => {
    load();
  }, [load]);

  // The refresh button re-reads the household's figures as well as the lists.
  useEffect(() => register(load), [register, load]);

  const accounts =
    summary?.persons.flatMap((p) => p.accounts.map((a) => ({ ...a, personName: p.name }))) ?? [];
  const openAccount = accountId ? accounts.find((a) => a.id === accountId) : null;

  const goTo = (key) => {
    setAccountId(null);
    setPage(key);
  };

  // A statement shared to bayt from another app opens Statements with the
  // scanner already reading it. See utils/sharedFile.js.
  const [sharedFile, setSharedFile] = useState(null);
  const { show: showToast } = useToast();
  useEffect(() => {
    takeSharedFile().then((shared) => {
      if (!shared) return;
      setAccountId(null);
      setPage('statements');
      if (shared.file) setSharedFile(shared.file);
      // The share reached bayt but its file did not: bayt had not been opened
      // since it was installed, so nothing on the phone was there to catch it.
      else showToast('That share did not come through. Share it again, or choose the file in the scanner.');
    });
    // Once per load; the toast function is stable for the app's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pages that fill the toolbar slot with their own primary action: a second
  // generic "+ Add" beside it would be two add buttons in one row.
  const ownsAction = page === 'recurring' || Boolean(openAccount);

  // N for new. There is one way to record money now — the sheet — so the
  // shortcut opens that rather than reaching for a strip that is no longer on
  // the page.
  useEffect(() => {
    if (readOnly) return undefined;
    const shortcut = (e) => {
      if (e.key?.toLowerCase() !== 'n' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '')) return;
      if (accounts.length > 0) setSheet({ accountId: null, kind: 'expense' });
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [readOnly, accounts.length]);

  // Same screen the auth check was already showing, so a cold open is one
  // unbroken splash rather than two that swap.
  if (households === null) return <Splash />;

  // No household at all, or they asked to add one. Either way the budget can't
  // be shown, so this takes over the screen rather than hiding in a corner.
  if (households.length === 0 || addingHousehold) {
    return (
      <HouseholdSetup
        onCancel={households.length > 0 ? () => setAddingHousehold(false) : null}
        onReady={async (id) => {
          setAddingHousehold(false);
          setSummary(null);
          await loadHouseholds();
          setHouseholdId(id);
        }}
      />
    );
  }

  const empty = summary && summary.persons.length === 0;

  return (
    <DisplayContext.Provider value={{ amountsHidden, instant: instantHide }}>
      <div className={navCollapsed && !phone ? 'shell nav-collapsed' : 'shell'}>
        {/* Follows the finger down from the top edge, and spins once the pull
            is far enough to have meant it. Never rendered on a desktop, where
            the bar has room for a real button. */}
        {pull > 0 && (
          <div
            className={armed ? 'pull-hint armed' : 'pull-hint'}
            style={{ transform: `translate(-50%, ${pull}px)` }}
            aria-hidden="true"
          >
            <Refresh size={17} />
          </div>
        )}

        {/* On a phone the same controls live in the top bar and the bottom
            bar, because there is no width for a column. */}
        {!phone && (
        <Sidebar
          pages={NAV}
          page={navKey(page)}
          onPage={goTo}
          households={households}
          household={household}
          onSwitchHousehold={(id) => {
            clearLiveCache();
            setSummary(null);
            setHouseholdId(id);
          }}
          onAddHousehold={() => setAddingHousehold(true)}
          onManageHousehold={() => setShowHousehold(true)}
          theme={theme}
          username={user.username}
          displayName={myName}
          role={household?.role ?? ''}
          collapsed={navCollapsed}
          onToggleCollapsed={() => setNavCollapsed((c) => !c)}
          onCycleTheme={() => setTheme(nextTheme)}
          onSettings={() => setShowSettings(true)}
          onSharing={() => setShowHousehold(true)}
          onSignOut={async () => {
            await logout().catch(() => {});
            onSignedOut();
          }}
        />
        )}

        <div className="pane">
          <header className="topbar">
            <div className="topbar-inner">
              {/* The mark alone on a phone: the wordmark is the first thing
                  worth giving up when the bar has a household and a month to
                  fit. At a desk both live in the sidebar instead. */}
              {phone ? (
                <>
                  <span className="brand">
                    <Mark size={24} />
                  </span>
                  <HouseholdMenu
                    households={households}
                    current={household}
                    onSwitch={(id) => {
                      clearLiveCache();
                      setSummary(null);
                      setHouseholdId(id);
                    }}
                    onAdd={() => setAddingHousehold(true)}
                    onManage={() => setShowHousehold(true)}
                  />
                </>
              ) : (
                <h1 className="page-title">
                  {/* An account is a screen you came to from somewhere, so the
                      bar says where from rather than making the page carry a
                      back button in a row of its own. */}
                  {openAccount ? (
                    <>
                      <button className="crumb" onClick={() => setAccountId(null)}>
                        Home
                      </button>
                      <span className="crumb-sep" aria-hidden="true">
                        ›
                      </span>
                      {openAccount.name}
                    </>
                  ) : page === 'activity' ? (
                    <>
                      <button className="crumb" onClick={() => goTo('dashboard')}>
                        Home
                      </button>
                      <span className="crumb-sep" aria-hidden="true">
                        ›
                      </span>
                      Activity
                    </>
                  ) : (
                    PAGES.find(([key]) => key === page)?.[1]
                  )}
                </h1>
              )}

              <span className="spacer" />

              {/* A phone's bar has no refresh button to turn, so it keeps the
                  spinner; at a desk the refresh icon itself spins instead. */}
              {phone && (loading || busy) && <span className="spinner" aria-label="Updating" />}

              {/* Nothing here goes stale on its own — the other person in the
                  household is what changes it — so refreshing is a thing you
                  ask for rather than something that happens on a timer. A
                  phone's bar has no room for it; there it is in the ⋮ menu. */}
              {!phone && (
                <button
                  className={loading || busy ? 'icon-button refresh spinning' : 'icon-button refresh'}
                  onClick={refreshAll}
                  disabled={loading || busy}
                  title={loading || busy ? 'Updating' : 'Refresh'}
                  aria-label={loading || busy ? 'Updating' : 'Refresh'}
                  aria-busy={loading || busy}
                >
                  <Refresh />
                </button>
              )}

              <MonthSelector month={month} onChange={setMonth} />

              <button
                className="icon-button"
                disabled={proving}
                onClick={async () => {
                  setInstantHide(false);
                  // Hiding never asks for anything. Only showing.
                  if (!amountsHidden) {
                    setAmountsHidden(true);
                    return;
                  }
                  if (!locked) {
                    setAmountsHidden(false);
                    return;
                  }
                  setLockError(null);
                  setProving(true);
                  try {
                    if (await proveItIsYou()) setAmountsHidden(false);
                  } catch (err) {
                    setLockError(err.message);
                  } finally {
                    setProving(false);
                  }
                }}
                title={amountsHidden ? 'Show amounts' : 'Hide amounts'}
                aria-label={amountsHidden ? 'Show amounts' : 'Hide amounts'}
                aria-pressed={amountsHidden}
              >
                {amountsHidden ? <EyeOff /> : <Eye />}
              </button>

              {/* Where a page puts its own action, so the bar stays one row.
                  Recurring adds an item here rather than in a strip of its
                  own below the bar. */}
              <span id="tool-slot" className="tool-slot" />

              {!phone && !readOnly && !ownsAction && (
                <GooeyAdd
                  variant="desk"
                  disabled={accounts.length === 0}
                  canMove={accounts.length > 1}
                  onPick={(kind) => setSheet({ accountId: null, kind })}
                />
              )}

              {phone && (
                <OverflowMenu
                  theme={theme}
                  username={user.username}
                  onRefresh={refreshAll}
                  busy={loading || busy}
                  onCycleTheme={() => setTheme(nextTheme)}
                  onSettings={() => setShowSettings(true)}
                  onSharing={() => setShowHousehold(true)}
                  onSignOut={async () => {
                    await logout().catch(() => {});
                    onSignedOut();
                  }}
                />
              )}
            </div>
          </header>

          <main className="stack">
        {readOnly && (
          <div className="warn-banner">
            You have view-only access to {household.name}. You can see everything here but not
            change it.
          </div>
        )}

        {/* Offered until it is taken or waved away, and never in the way of
            anything: a password on its own opens this account from anywhere,
            and a passkey is what stops that. */}
        {!hasPasskeys && !nudgeDismissed && (
          <PasskeyNudge
            onAdd={() => {
              setSettingsTab('account');
              // Named, so pressing "Add a passkey" arrives at the passkey
              // controls rather than at the tab that contains them.
              setSettingsSection('signing-in');
              setShowSettings(true);
            }}
            onDismiss={() => setNudgeDismissed(true)}
          />
        )}

        {error && <div className="card error-text">Couldn’t load: {error}</div>}

        {lockError && (
          <div className="card error-text">
            Couldn’t check it was you: {lockError} You can turn this off under
            Settings → Passkeys.
          </div>
        )}

        {/* The top bar is already up by now, so this is a placeholder for the
            page under it rather than a screen of its own — no words needed. */}
        {!summary && !error && (
          <div className="card row-tight" style={{ justifyContent: 'center', padding: 28 }}>
            <span className="spinner" role="status" aria-label="Loading" />
          </div>
        )}

        {empty && (
          <div className="card stack-sm">
            <h2>Nobody in this household yet</h2>
            <span className="secondary">
              Add the people whose money you are tracking. Each one starts with a main account you
              can record income and spending against.
            </span>
            <button
              className="primary"
              style={{ alignSelf: 'flex-start' }}
              onClick={() => setShowHousehold(true)}
            >
              Add a person
            </button>
          </div>
        )}

        {summary && !empty && page === 'dashboard' && openAccount && (
          <Account
            account={openAccount}
            personName={openAccount.personName}
            month={month}
            primaryCurrency={summary.primaryCurrency}
            onBack={() => setAccountId(null)}
            onChanged={load}
            onAddEntry={(account, kind) => setSheet({ accountId: account.id, kind })}
            readOnly={readOnly}
            phone={phone}
          />
        )}

        {summary && !empty && page === 'dashboard' && !openAccount && (
          <Dashboard
            summary={summary}
            trend={trend}
            categories={categories}
            month={month}
            onChanged={load}
            onOpenAccount={(account) => setAccountId(account.id)}
            onSeeActivity={() => goTo('activity')}
            userId={user.id}
            readOnly={readOnly}
          />
        )}

        {summary && !empty && page === 'stats' && (
          <Stats summary={summary} trend={trend} categories={categories} month={month} />
        )}

        {summary && !empty && page === 'activity' && (
          <Activity
            summary={summary}
            month={month}
            onChanged={load}
            readOnly={readOnly}
            phone={phone}
          />
        )}

        {summary && !empty && page === 'recurring' && (
          <Recurring
            summary={summary}
            month={month}
            onChanged={load}
            readOnly={readOnly}
            phone={phone}
          />
        )}

        {/* No `summary` in its props, and not because it was forgotten: this
            page reads statements and nothing else. It loads what it needs
            itself, so the ledger being empty is no reason for it to be.

            `accounts` is the exception, and it is not ledger data being read
            into a statement: the scanner asks which account a statement was
            printed for, so its amounts can be read in that account's own
            currency. */}
        {page === 'statements' && (
          <Statements
            phone={phone}
            readOnly={readOnly}
            accounts={accounts}
            sharedFile={sharedFile}
            onSharedTaken={() => setSharedFile(null)}
          />
        )}
          </main>
        </div>
      </div>

      {/* Phone only. Adding money is the middle of the bar because it is the
          one thing you do standing at a till, and the two destinations either
          side of it are the two you open most. */}
      <nav className="tabbar" aria-label="Sections">
        {NAV.slice(0, 2).map(([key, label, Icon]) => (
          <button
            key={key}
            className={navKey(page) === key ? 'active' : ''}
            aria-current={navKey(page) === key ? 'page' : undefined}
            onClick={() => goTo(key)}
          >
            <Icon />
            {label}
          </button>
        ))}
        {!readOnly && (
          // On an account's page it starts on that account, the way the
          // desk's + on that page does.
          <GooeyAdd
            variant="phone"
            disabled={accounts.length === 0}
            canMove={accounts.length > 1}
            onPick={(kind) => setSheet({ accountId: openAccount?.id ?? null, kind })}
          />
        )}
        {NAV.slice(2).map(([key, label, Icon]) => (
          <button
            key={key}
            className={navKey(page) === key ? 'active' : ''}
            aria-current={navKey(page) === key ? 'page' : undefined}
            onClick={() => goTo(key)}
          >
            <Icon />
            {label}
          </button>
        ))}
      </nav>

      {accounts.length > 0 && (
        <AddSheet
          open={Boolean(sheet)}
          kind={sheet?.kind ?? 'expense'}
          accounts={accounts}
          month={month}
          defaultAccountId={sheet?.accountId}
          onClose={() => setSheet(null)}
          // Everything on screen, not only the totals. Home's latest entries
          // and Activity hold the month's list in the live cache, and `load`
          // never touched it — so a new entry changed every figure on Home and
          // was missing from the list right beside them until something else
          // happened to refresh. refreshAll reruns every mounted source,
          // `load` included.
          onSaved={refreshAll}
          onMove={(options) => setShowTransfer(options?.repeat ? 'repeat' : true)}
        />
      )}

      {showTransfer && (
        <TransferModal
          accounts={accounts}
          month={month}
          repeatOnOpen={showTransfer === 'repeat'}
          onClose={() => setShowTransfer(false)}
          onSaved={refreshAll}
        />
      )}

      {showSettings && summary && (
        <SettingsModal
          locked={wantsLock}
          onLockedChange={setWantsLock}
          accent={user.accent}
          onAccentChange={(accent) => onUserChange({ accent })}
          onPasskeysChange={setHasPasskeys}
          initialTab={settingsTab}
          openSection={settingsSection}
          primaryCurrency={summary.primaryCurrency}
          rates={summary.rates}
          user={user}
          readOnly={readOnly}
          onSignedOut={onSignedOut}
          onClose={() => setShowSettings(false)}
          onSaved={load}
        />
      )}

      {showHousehold && household && (
        <HouseholdModal
          household={household}
          user={user}
          persons={summary?.persons ?? []}
          onClose={() => setShowHousehold(false)}
          onChanged={async (result) => {
            if (result?.left) {
              setShowHousehold(false);
              setSummary(null);
              setHouseholdId(null);
            }
            await loadHouseholds();
            await load();
          }}
        />
      )}
    </DisplayContext.Provider>
  );
}
