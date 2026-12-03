import { getRatesGot } from '../api/transactions';
import { useLive } from '../utils/live';
import { formatNumber } from '../utils/currency';
import { Money } from '../utils/display';

// The rate a bank gives on a move between currencies, read the way people say
// it: one of the bigger unit in the smaller. "1 AED = 76.20 PKR", never
// "1 PKR = 0.0131 AED", whichever way the money is going. `rate` is units of
// `to` per one `from`.
export function rateText(rate, from, to) {
  if (!(rate > 0)) return '';
  return rate >= 1
    ? `1 ${from} = ${formatNumber(rate)} ${to}`
    : `1 ${to} = ${formatNumber(1 / rate)} ${from}`;
}

// How a rate compares with the market, from the receiving side: below means
// less arrived than the market would have given. Under a tenth of a percent is
// rounding, not a difference, and is called the market rate.
export function againstMarket(rate, market) {
  if (!(rate > 0) || !(market > 0)) return null;
  const diff = rate / market - 1;
  if (Math.abs(diff) < 0.001) return { level: 'even', diff: 0 };
  return { level: diff < 0 ? 'below' : 'above', diff };
}

const percent = (diff) => `${Math.abs(diff * 100).toFixed(Math.abs(diff) < 0.1 ? 1 : 0)}%`;

// The day, when it is known; otherwise the month it was filed under.
const when = ({ date, month }) => {
  const [y, m, d] = (date || `${month}-01`).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    ...(date ? { day: 'numeric' } : {}),
    month: 'short',
    timeZone: 'UTC',
  });
};

// Under the "arriving" box of a move between currencies. Two things: how the
// figure typed compares with the market right now, and the rates this
// household actually got the last few times it made the same move — which is
// the real yardstick, since nobody gets the market rate.
//
// The comparison only appears once the arriving figure is somebody's own: the
// app's own estimate is the market rate, and comparing it with itself says
// nothing.
//
// `market` is the app's own rate for the pair. When either side of it is one
// somebody typed in Settings it is not the market, and `typedRate` says so.
export default function RateGot({ from, to, sent, arrived, market, own, typedRate = false }) {
  const yardstick = typedRate ? 'your set rate' : 'market';
  const { data } = useLive(`rates-got:${from}:${to}`, () => getRatesGot(from, to));
  const past = (data?.moves ?? []).slice(0, 4);
  const rate = sent > 0 && arrived > 0 ? arrived / sent : null;
  const now = own ? againstMarket(rate, market) : null;

  if (!now && past.length === 0) return null;

  return (
    <div className="rate-got">
      {now && (
        <p className={`rate-got-now ${now.level}`}>
          {now.level === 'even' ? (
            <>Right on {typedRate ? 'your set rate' : 'the market rate'}.</>
          ) : (
            <>
              <b>
                {percent(now.diff)} {now.level} {yardstick}
              </b>{' '}
              ({rateText(market, from, to)}):{' '}
              <Money amount={Math.abs(arrived - sent * market)} currency={to} compact />{' '}
              {now.level === 'below' ? 'less' : 'more'} than at {yardstick}.
            </>
          )}
        </p>
      )}
      {past.length > 0 && (
        <div className="rate-got-past">
          <span className="rate-got-title">Your last rates</span>
          <ul>
            {past.map((m, i) => {
              const vs = againstMarket(m.rate, m.market);
              return (
                <li key={`${m.month}-${m.date}-${i}`}>
                  <span className="when">{when(m)}</span>
                  <span className="rate">{rateText(m.rate, from, to)}</span>
                  <span
                    className={`vs ${vs?.level ?? 'none'}`}
                    title={
                      m.marketFrom === 'month'
                        ? 'Against the rate recorded for that month'
                        : m.marketFrom === 'day'
                          ? 'Against the market rate on the day'
                          : 'No market rate was recorded then'
                    }
                  >
                    {!vs
                      ? '—'
                      : vs.level === 'even'
                        ? 'at market'
                        : `${percent(vs.diff)} ${vs.level === 'below' ? 'under' : 'over'}`}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
