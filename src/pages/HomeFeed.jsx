// src/pages/HomeFeed.jsx — /
// One timeframe, the last 7 days, in two parts:
//   1. Your stocks and people. Anything with filings this week gets a full
//      row (anything filed since your last visit is tagged New); the
//      quiet ones share one line.
//   2. This week across the market: the week's totals, the featured filing,
//      more buying, Congress, the largest sales, and the leaderboard's top name.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApi } from '../lib/api.js';
import { StockLink, InsiderLink, Link, stockPath, insiderPath, go } from '../lib/nav.jsx';
import { money, congressRange, congressSpan, ago, plural, roleText, isEntityName } from '../lib/text.js';
import { Card, Chip, Skeleton, ErrorNote, Icon, Freshness, RoleTag, Segmented, usePublicView, useNarrow } from '../components/ui.jsx';
import { LatestPostPill, NewsRail, TopBuyTile } from './PublicPages.jsx';
import '../home.css';
import WatchButton from '../components/WatchButton.jsx';
import { visitSince, etDate } from '../lib/visit.js';

const HOME_DAYS = 7; // matches "This week across the market"
const range = congressSpan;
import { SearchBox } from '../components/Search.jsx';

const STARTERS = ['NVDA', 'AAPL', 'TSLA', 'MSFT', 'AMZN', 'JPM'];

// Tags that are Seli's own reads (not plain facts) get the brand purple.
const seliRead = t => /^(Reversal|First buy)/.test(t);

export default function HomeFeed({ watchlist, portfolioTickers = [], user }) {
  const h = (portfolioTickers || []).slice(0, 60).join(',');
  // Fixed for this page load: when your last visit ended (null until we know who you are).
  const since = useMemo(() => visitSince(user?.id), [user?.id]);
  const { data: d, error, reload } = useApi(user?.id ? `/api/feed?lite=1&days=${HOME_DAYS}${h ? `&h=${encodeURIComponent(h)}` : ''}` : null);
  const { data: news } = useApi('/public/blog?page=1&limit=8');
  // This week's market (featured buy, the Buys/Sells/Congress list) is the
  // same for everyone, so it comes from the public, edge-cached copy: the
  // right column shows up fast even when your own feed is slow.
  const { data: market } = useApi('/public/insider-buying');
  useEffect(() => { document.title = 'Home · Seli'; }, []);
  const watchKey = `${watchlist.tickers.join(',')}|${watchlist.insiders.join(',')}`;
  // Re-pull "yours" when the watchlist changes (e.g. after a Watch click).
  useEffect(() => { if (d) reload(); }, [watchKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const hello = `Welcome back${user?.firstName ? `, ${user.firstName}` : ''}`;
  const y = d ? visibleYours(d.yours, watchlist) : null;
  const activeN = y ? y.stocks.filter(s => s.active).length + y.people.filter(p => p.recent.length).length : 0;
  const totalN = y ? y.stocks.length + y.people.length : 0;
  const isEmpty = y && !totalN;
  const summary = !y ? 'What company insiders and members of Congress did with their own money.'
    : isEmpty ? 'Here\'s what insiders and Congress did this week. Follow a few stocks to make it personal.'
      : activeN ? `${activeN} of your ${plural(totalN, 'stock or person', 'stocks and people')} had insider activity in the last ${HOME_DAYS} days.`
        : `Nothing new on your ${plural(totalN, 'stock or person', 'stocks and people')} in the last ${HOME_DAYS} days.`;

  return (
    <div className="hx hx--in">
      <div className="hx__grid">
        <section className="hx__main">
          <LatestPostPill post={news?.posts?.[0]} />
          <h1 className="hx-h1 hx-h1--in">{hello}</h1>
          <p className="hx-sub">{summary}</p>
          <div className="hx-search"><SearchBox variant="inline" placeholder="Search stocks, CEOs, Congress" /></div>
          <Freshness className="hx-fresh" />
          {error && !d && <div style={{ marginTop: 24 }}><ErrorNote message={error} onRetry={reload} /></div>}
          {!d && !error && <div style={{ marginTop: 28 }}><Card><Skeleton lines={5} /></Card></div>}
          {/* Empty watchlist: show market data first so new users see real value,
              then the add-stocks prompt below. Every card links to a stock page. */}
          {isEmpty && market && <MarketSections d={market} watchlist={watchlist} signedIn onHome />}
          {d && <Yours d={d} watchlist={watchlist} since={since} />}
        </section>
        <aside className="hx__rail" aria-label="This week on Seli">
          {market?.featured ? <TopBuyTile c={market.featured} watchlist={watchlist} /> : !market && <Skeleton lines={6} />}
          <NewsRail posts={news ? news.posts || [] : null} limit={6} title="From the newswire" skipSlug={news?.posts?.[0]?.slug} />
        </aside>
      </div>
    </div>
  );
}

// The watchlist part of the feed, trimmed to what this browser's saved list
// actually holds (the feed is a server snapshot; a stock removed a moment ago
// shouldn't linger here while it's already gone from Watchlist).
function visibleYours(raw, watchlist) {
  // A feed without the watchlist part (an error, an old Worker) shows as empty, not a crash.
  if (!raw || !Array.isArray(raw.stocks)) return { stocks: [], people: [], watching: 0, holdings: 0, days: HOME_DAYS };
  if (!watchlist.ready) return raw;
  const t = new Set(watchlist.tickers.map(x => String(x).toUpperCase()));
  const p = new Set(watchlist.insiders);
  return {
    ...raw,
    stocks: raw.stocks.filter(s => s.held || t.has(s.ticker)),
    people: raw.people.filter(x => p.has(x.raw)),
    watching: watchlist.tickers.length + watchlist.insiders.length,
  };
}

// Right rail: this week across the market, one list at a time.
// skip: a ticker already shown above it (the featured buy), left out of Buys.
function WeekFeed({ d, skip = null }) {
  const [tab, setTab] = useState('buys');
  const buys = [d.featured, ...(d.more || [])].filter(c => c && c.ticker !== skip);
  const rows = tab === 'buys'
    ? buys.slice(0, 7).map(c => ({ key: c.ticker, ticker: c.ticker, who: <><InsiderLink raw={c.buyers[0].raw}>{c.buyers[0].name}</InsiderLink>{c.n_insiders > 1 ? ` + ${c.n_insiders - 1}` : ''}</>, sub: c.facts?.[0]?.label || c.company, amt: money(c.total), tone: 'sx-up' }))
    : tab === 'sells'
      ? (d.sells || []).map(r => ({ key: `${r.ticker}:${r.raw}`, ticker: r.ticker, who: <InsiderLink raw={r.raw}>{r.name}</InsiderLink>, sub: `${roleText(r.role)}${r.planned ? ' · planned sale' : ''}`, amt: money(r.value), tone: 'sx-down' }))
      : (d.congress || []).map(c => ({ key: c.ticker, ticker: c.ticker, who: <InsiderLink raw={c.buyers[0].raw}>{c.buyers[0].name}</InsiderLink>, sub: c.n_insiders > 1 ? `${c.company} · ${plural(c.n_insiders - 1, 'other member')}` : c.company, amt: congressRange(c.buyers[0].value), tone: '' }));
  return (
    <div className="hx-feed">
      <h2 className="hx-feed__title">This week on Seli</h2>
      <Segmented size="sm" value={tab} onChange={setTab} options={[{ value: 'buys', label: 'Buys' }, { value: 'sells', label: 'Sells' }, { value: 'congress', label: 'Congress' }]} />
      <ul className="hx-feed__rows">
        {rows.map(r => (
          <li key={r.key} className="hx-feed__row">
            <StockLink ticker={r.ticker} />
            <div className="hx-feed__who"><div>{r.who}</div><div>{r.sub}</div></div>
            <span className={`hx-feed__amt ${r.tone}`}>{r.amt}</span>
          </li>
        ))}
        {!rows.length && <li className="hx-feed__row sx-muted sx-small">Nothing filed yet this week.</li>}
      </ul>
      <Link to={tab === 'congress' ? '/congress' : `/trades?view=trades${tab === 'sells' ? '&side=sell&sort=value&dir=asc' : '&side=buy'}`} className="sx-link hx-feed__more">
        {tab === 'congress' ? 'All Congress trades' : 'Every trade'} <Icon name="arrow" size={12} /></Link>
    </div>
  );
}

// Ring gauge: a donut chart showing buy vs sell proportion for the week.
function PulseRing({ p, signedIn }) {
  const total = (p.buy_n || 0) + (p.sell_n || 0);
  const buyPct = total ? Math.round((p.buy_n / total) * 100) : 50;
  // SVG arc math: circumference of r=34 circle ≈ 213.6
  const C = 2 * Math.PI * 34;
  const buyArc = (buyPct / 100) * C;
  const sellArc = C - buyArc;
  const pulseLine = p.line ? shortPulse(p.line) : null;
  const headline = pulseLine || (buyPct > 55 ? 'Heavy buying week' : buyPct < 45 ? 'Selling outpaces buying' : 'Balanced week');
  return (
    <div className="sx-ring">
      <svg className="sx-ring__svg" width="80" height="80" viewBox="0 0 80 80" aria-hidden="true">
        <circle cx="40" cy="40" r="34" fill="none" stroke="var(--border)" strokeWidth="6" />
        <circle cx="40" cy="40" r="34" fill="none" stroke="var(--green-500, #22c55e)" strokeWidth="6"
          strokeDasharray={`${buyArc} ${sellArc}`} strokeDashoffset={C * 0.25}
          strokeLinecap="round" transform="rotate(-90 40 40)" />
        <text x="40" y="37" textAnchor="middle" fontSize="16" fontWeight="500" fill="var(--text)" fontFamily="var(--font-mono)">{buyPct}%</text>
        <text x="40" y="50" textAnchor="middle" fontSize="10" fill="var(--text-2)">buys</text>
      </svg>
      <div className="sx-ring__info">
        <div className="sx-ring__title">{headline}</div>
        <div className="sx-ring__sub">
          Insiders bought <span className="sx-up sx-mono sx-strong">{money(p.buy_v)}</span> across {plural(p.buy_n, 'filing')}.
          Sales totaled <span className="sx-down sx-mono sx-strong">{money(p.sell_v)}</span> ({plural(p.sell_n, 'filing')}).
          {signedIn && <> <Link to="/data?tab=trades" className="sx-link">See every trade <Icon name="arrow" size={12} /></Link></>}
        </div>
      </div>
    </div>
  );
}

// A single buying tile for the 2-column grid. Shows ticker, company,
// buyers, facts as tags, and amount. The featured filing gets the same
// tile shape as the others — no special hero treatment.
function BuyTile({ c, featured = false }) {
  const pub = usePublicView();
  const top = c.buyers[0];
  const facts = pub ? [] : (c.facts || []).slice(0, 3);
  const who = c.buyers.length === 1
    ? <><InsiderLink raw={top.raw}>{top.name}</InsiderLink>{top.role ? ` · ${roleText(top.role)}` : ''}</>
    : <>{top.name}{c.n_insiders > 1 ? ` and ${plural(c.n_insiders - 1, 'other')}` : ''}</>;
  return (
    <Link to={stockPath(c.ticker)} className={`sx-tile${featured ? ' sx-tile--featured' : ''}`}>
      <div className="sx-tile__head">
        <span className="sx-tile__tk">{c.ticker}</span>
        <span className="sx-tile__amt sx-up">{money(c.total)}</span>
      </div>
      <div className="sx-tile__co">{c.company}</div>
      <div className="sx-tile__who">{who}</div>
      {facts.length > 0 && (
        <div className="sx-tile__tags">
          {facts.map(f => <Chip key={f.label} tone={f.tone}>{f.label}</Chip>)}
        </div>
      )}
    </Link>
  );
}

// The market-wide part of Home: this week's buying, Congress, big sales.
// Also used by the public /insider-buying page.
// signedIn: links into the Data page (signed-in only) are shown.
// onHome: links out to the full buying page (which is this same list, so it's
// left off there) and the leaderboard teaser.
export function MarketSections({ d, watchlist, signedIn = false, onHome = false }) {
  const seeAll = (to, label) => <Link to={to} className="sx-link">{label} <Icon name="arrow" size={12} /></Link>;
  // Build the tile list: featured first, then more, capped at 4 for home.
  const allBuys = [d.featured, ...(d.more || [])].filter(Boolean);
  const tiles = onHome ? allBuys.slice(0, 4) : allBuys;
  return (
    <>
    <div className="sx-week">
      {onHome && (
        <div className="sx-section-head">
          <h2 className="sx-section-head__title">This week across the market</h2>
          <span className="sx-section-head__sub">Filed in the last 7 days</span>
        </div>
      )}
      {d.pulse && <PulseRing p={d.pulse} signedIn={signedIn} />}
    </div>

    {/* Visual buying tiles — the hook for untrained eyes */}
    {tiles.length > 0 && (
      <div className="sx-tiles">
        {tiles.map((c, i) => <BuyTile key={c.ticker} c={c} featured={i === 0} />)}
        {onHome && allBuys.length > tiles.length && (
          <Link to="/insider-buying" className="sx-tiles__more">
            + {allBuys.length - tiles.length} more <Icon name="arrow" size={12} />
          </Link>
        )}
      </div>
    )}

    {/* Reference data at the bottom: Congress and sales as compact rows */}
    <div className="sx-ref-cols">
      {d.congress?.length > 0 && (
        <div className="sx-ref">
          <div className="sx-ref__head">
            <span className="sx-ref__title">Congress</span>
            {seeAll('/congress', 'All Congress trades')}
          </div>
          {d.congress.slice(0, 3).map(c => (
            <div key={c.ticker} className="sx-ref__row">
              <StockLink ticker={c.ticker} className="sx-ref__tk" />
              <span className="sx-ref__info"><InsiderLink raw={c.buyers[0].raw}>{c.buyers[0].name}</InsiderLink></span>
              <span className="sx-ref__val sx-up">{congressRange(c.buyers[0].value)}</span>
            </div>
          ))}
        </div>
      )}
      {d.sells?.length > 0 && (
        <div className="sx-ref">
          <div className="sx-ref__head">
            <span className="sx-ref__title">Largest sales</span>
            {signedIn ? seeAll('/data?tab=trades&side=sell&sort=value', 'All sales') : null}
          </div>
          {d.sells.slice(0, 3).map(r => (
            <div key={`${r.ticker}:${r.raw}`} className="sx-ref__row">
              <StockLink ticker={r.ticker} className="sx-ref__tk" />
              <span className="sx-ref__info"><InsiderLink raw={r.raw}>{r.name}</InsiderLink> · {roleText(r.role)}{r.planned ? ' · planned' : ''}</span>
              <span className="sx-ref__val sx-down">{money(r.value)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
    {onHome && d.leader && <Leader l={d.leader} />}
    </>
  );
}


function Yours({ d, watchlist, since }) {
  // Yours only renders once the feed is in, so these never compete with it.
  const sig = useWatchSignals(watchlist); // before any early return (hooks)
  const y = visibleYours(d.yours, watchlist);
  const raw = y;
  if (!y.watching && !y.holdings) {
    return (
      <>
        <div className="hx-sechead"><h2>Make it yours</h2></div>
        <Card className="sx-yours sx-yours--empty">
          <p className="sx-lead">Follow a few stocks to get their insider activity here{watchlist.pro ? '' : ' and in your Sunday email'}.</p>
          <div className="sx-yours__search"><SearchBox mode="pick" variant="inline" watchlist={watchlist} placeholder="Add a stock or person you follow"
            onPick={it => (it.kind === 'stock' ? watchlist.toggleTicker(it.id) : watchlist.toggleInsider(it.id))} /></div>
          <div className="sx-starters">
            <span className="sx-muted">Popular:</span>
            {STARTERS.map(t => <button key={t} className="sx-starter" onClick={() => watchlist.toggleTicker(t)}><Icon name="plus" size={12} />{t}</button>)}
          </div>
        </Card>
      </>
    );
  }

  // "New": filed after the day of your last visit. (Filings from that same
  // day may be ones you already saw, so they're listed without the tag.)
  // A first visit, or one more than a week ago, would tag everything, so
  // nothing is tagged then.
  const days = raw.days || HOME_DAYS;
  const recentVisit = Number.isFinite(since) && Date.now() - since < days * 864e5;
  const sinceDay = recentVisit ? etDate(since) : null;
  const isNewStock = s => !!(sinceDay && s.last_filed && s.last_filed > sinceDay);
  const isNewPerson = p => !!(sinceDay && p.recent.some(r => r.filed && r.filed > sinceDay));

  // Anything with filings in the window gets a tile, newest first (the
  // server sorts). Everything quiet shares one line under the tiles.
  const activeAll = y.stocks.filter(s => s.active);
  const activePeopleAll = y.people.filter(p => p.recent.length);
  const activeTotal = activeAll.length + activePeopleAll.length;

  // The whole watchlist as cards or a list (see WatchStrip below).
  const items = [
    ...y.stocks.map(s => stockItem(s, isNewStock(s))),
    ...y.people.map(p => personItem(p, isNewPerson(p))),
  ];
  for (const it of items) it.signal = it.kind === 'stock' ? sig.tickers[it.label] : sig.people[it.raw];
  return (
    <>
      <div className="hx-sechead">
        <h2>Your watchlist this week</h2>
        <span className="hx-sechead__links">
          <Link to="/trades?view=trades&mine=1" className="sx-link">Their trades</Link>
          <Link to="/watchlist" className="sx-link">Edit watchlist ({y.watching})</Link>
        </span>
      </div>
      {activeTotal === 0 && <p className="sx-muted hx-wl__quiet">Nothing new in the last {days} days. Quiet is normal: most stocks see a few insider trades a year.</p>}
      <WatchStrip items={items} />
    </>
  );
}

// ── The watchlist: a grid of cards, or a list ─────────────────────────────────
// Every stock and person you watch, in the order you'd want to check them:
// signals first, then this week's activity, then the most recent. Each says
// which way insiders went (color), how much, and when.
const DAY_MS = 864e5;
const ageDays = d => (d ? (Date.now() - Date.parse(d + 'T12:00:00Z')) / DAY_MS : Infinity);
// People as "J. Sweet". Funds and companies keep their own name, minus the
// LLC/LP part, cut to fit.
const ENTITY_TAIL = /[,\s]+(inc|llc|l\.?l\.?c|l\.?p|lp|ltd|corp|co|plc|sa|ag|nv|se|gp|limited|company)\.?$/i;
const initialLast = name => {
  if (isEntityName(name)) {
    const short = String(name).replace(ENTITY_TAIL, '').replace(ENTITY_TAIL, '').trim();
    return short.length > 16 ? `${short.slice(0, 15).trim()}…` : short;
  }
  const parts = String(name || '').split(/\s+/).filter(Boolean);
  return parts.length > 1 ? `${parts[0][0]}. ${parts[parts.length - 1]}` : name;
};
// "CEO" stays as is; "Director" becomes "director".
const roleLower = r => (/^[A-Z0-9+ ]+$/.test(r) || /^[A-Z]{2,}\b/.test(r) ? r : r.toLowerCase());
// 3 this week, 2 within 30 days, 1 within a year, 0 nothing in a year.
const tierOfAge = (active, date) => (active ? 3 : ageDays(date) <= 30 ? 2 : ageDays(date) <= 365 ? 1 : 0);

function stockItem(s, isNew) {
  const b = s.recent_buys || {}, sl = s.recent_sells || {};
  const congressOnly = s.active && !b.n && !sl.n && s.recent_congress > 0;
  const lt = s.last_trade;
  const tier = tierOfAge(s.active, lt?.date);
  const side = s.active ? (congressOnly ? 'cg' : b.n && b.v >= (sl.v || 0) ? 'buy' : 'sell') : tier ? (lt.type === 'buy' ? 'buy' : 'sell') : 'none';
  const cg = s.congress;
  const amt = !s.active ? (tier ? `${lt.type === 'buy' ? '+' : '−'}${money(lt.value)}` : null)
    : congressOnly ? (cg?.buys ? `+${range(cg.buy_range)}` : `−${range(cg.sell_range)}`)
      : side === 'buy' ? `+${money(b.v)}` : `−${money(sl.v)}`;
  const detail = s.active ? (s.lines?.[0] || '')
    : tier ? `${lt.type === 'buy' ? 'Bought' : 'Sold'} ${money(lt.value)}${lt.role ? ` by the ${roleLower(roleText(lt.role))}` : ''}, ${ago(lt.date)}.`
      : 'No company insider trades in the last year.';
  const tags = [isNew && 'New', s.reversal && 'Reversal', s.held && 'You hold this', congressOnly && 'Congress'].filter(Boolean);
  const counts = [b.n && plural(b.n, 'buy'), sl.n && plural(sl.n, 'sale')].filter(Boolean).join(', ');
  const what = s.active ? (congressOnly ? `Congress ${cg?.buys ? 'bought' : 'sold'}` : `${counts} this week`)
    : tier ? `${lt.role ? `${roleText(lt.role)} ` : ''}${lt.type === 'buy' ? 'bought' : 'sold'}` : 'Quiet';
  return { key: `s:${s.ticker}`, what, kind: 'stock', group: tier ? (side === 'cg' ? (s.congress?.buys ? 'buy' : 'sell') : side) : 'quiet', label: s.ticker, mono: true, title: s.company || s.ticker, path: stockPath(s.ticker), tier, side, amt, detail, tags,
    date: s.active ? s.last_activity : lt?.date || null,
    weight: (b.v || 0) + (sl.v || 0) + (lt?.value || 0) / 1e3 };
}

function personItem(p, isNew) {
  const t = p.recent[0];
  const last = t ? { type: t.type, date: t.date, value: t.value, ticker: t.ticker, congress: t.congress } : p.last;
  const tier = tierOfAge(!!t, last?.date);
  const side = tier ? (last.type === 'buy' ? 'buy' : 'sell') : 'none';
  const val = v => (last?.congress ? congressRange(v) : money(v));
  const amt = tier ? `${side === 'buy' ? '+' : '−'}${val(last.value)}` : null;
  const detail = tier ? `${last.type === 'buy' ? 'Bought' : 'Sold'} ${val(last.value)} of ${last.ticker}, ${ago(last.date)}.${p.recent.length > 1 ? ` ${plural(p.recent.length, 'trade')} this week.` : ''}`
    : 'No open-market trades in the last year.';
  const what = tier ? `${last.type === 'buy' ? 'Bought' : 'Sold'} ${last.ticker}${p.recent.length > 1 ? `, ${plural(p.recent.length, 'trade')}` : ''}` : 'Quiet';
  return { key: `p:${p.raw}`, what, kind: 'person', raw: p.raw, group: 'people', label: initialLast(p.name), title: `${p.name} · ${isEntityName(p.raw) ? 'Fund' : roleText(p.role)}`, path: insiderPath(p.raw), tier, side, amt, detail, date: last?.date || null,
    tags: [isNew && 'New'].filter(Boolean), weight: (t?.value || 0) + (p.last?.value || 0) / 1e3 };
}


// Which watched stocks and people are in Signals right now (last 30 days),
// for the marker on their tile. Reads the shared, saved signal lists with the
// watchlist filter, so it's two small requests.
function useWatchSignals(watchlist) {
  const ready = watchlist.ready && (watchlist.tickers.length + watchlist.insiders.length) > 0;
  const q = ready ? `days=30&mine=1&mt=${encodeURIComponent(watchlist.tickers.join(','))}&mi=${encodeURIComponent(watchlist.insiders.join('|'))}` : null;
  const { data: buys } = useApi(q ? `/api/signals?side=buy&${q}` : null);
  const { data: sells } = useApi(q ? `/api/signals?side=sell&${q}` : null);
  return useMemo(() => {
    const tickers = {}, people = {};
    const watchedPeople = new Set(watchlist.insiders);
    for (const r of [...(buys?.rows || []), ...(sells?.rows || [])]) {
      const why = r.n >= 3 ? ['Cluster', ...r.why.map(w => w.label).filter(l => !/insiders (buying|selling)$/.test(l))] : r.why.map(w => w.label);
      const sig = { side: r.side, score: r.score, why: why.slice(0, 3), ticker: r.ticker };
      if (!tickers[r.ticker] || (sig.score ?? -1) > (tickers[r.ticker].score ?? -1)) tickers[r.ticker] = sig;
      for (const p of r.people || []) if (watchedPeople.has(p.raw) && !people[p.raw]) people[p.raw] = sig;
    }
    return { tickers, people };
  }, [buys, sells, watchlist.insiders]);
}

// Grid of cards or the full list, remembered in this browser. Phones always
// get the list.
const VIEW_KEY = 'seli_watch_view3';
function useWatchView() {
  const narrow = useNarrow();
  const [view, setView] = useState(() => { try { return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; } });
  const set = v => { setView(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* private mode */ } };
  return [narrow ? 'list' : view, set, narrow];
}

const sigText = s => `${s.why.join(' · ')}${s.score != null ? ` · strength ${s.score}` : ''}`;
const sigPath = s => `/trades?view=signals${s.side === 'sell' ? '&side=sell' : ''}&q=${encodeURIComponent(s.ticker)}`;

const scanOrder = (a, b) => (!!b.signal - !!a.signal) || (b.tier - a.tier) || String(b.date || '').localeCompare(String(a.date || '')) || (b.weight - a.weight);
const sideClass = it => (it.side === 'buy' ? 'sx-up' : it.side === 'sell' ? 'sx-down' : it.side === 'cg' ? 'hx-cg' : 'sx-muted');

function WatchStrip({ items }) {
  const [view, setView, narrow] = useWatchView();
  if (!items.length) return null;
  const list = items.slice().sort(scanOrder);
  // How many columns fit (same 158px minimum as the old CSS grid).
  const gridRef = useRef(null);
  const [cols, setCols] = useState(4);
  useEffect(() => {
    const el = gridRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setCols(Math.max(1, Math.floor((e.contentRect.width + 10) / 168))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [view]);
  // On desktop the watchlist stops where the newswire card ends and scrolls
  // inside itself past that, so the page doesn't run on below the rail.
  const boxRef = useRef(null);
  const [cap, setCap] = useState(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const box = boxRef.current;
    const rail = document.querySelector('.hx__rail');
    if (!box || !rail || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const last = rail.lastElementChild;
      const b = box.getBoundingClientRect();
      // Only when the rail sits beside the watchlist (not stacked under it).
      if (!last || rail.getBoundingClientRect().left < b.right) { setCap(null); return; }
      setCap(Math.max(320, Math.round(last.getBoundingClientRect().bottom - b.top)));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(rail); ro.observe(box.parentElement);
    window.addEventListener('resize', measure);
    return () => { ro.disconnect(); window.removeEventListener('resize', measure); };
  }, [view]);
  const onScroll = () => { const el = boxRef.current; if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 4); };
  useEffect(onScroll, [cap, view, list.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const nSig = list.filter(it => it.signal).length;
  const nActive = list.filter(it => it.tier === 3).length;
  return (
    <div className="hx-wl">
      <div className="hx-wl__bar">
        <span className="hx-wl__counts">
          <b>{nActive}</b> active this week
          {nSig > 0 && <> · <span className="hx-wl__sigcount"><Icon name="trend" size={11} /> {plural(nSig, 'signal')}</span></>}
          {' · '}{list.length} followed
        </span>
        {!narrow && <Segmented size="sm" value={view} onChange={setView} options={[{ value: 'grid', label: 'Grid' }, { value: 'list', label: 'List' }]} />}
      </div>
      <div className={`hx-wl__box${cap && more ? ' hx-wl__box--more' : ''}`}>
      <div className="hx-wl__scroll" ref={boxRef} onScroll={onScroll} style={cap ? { maxHeight: cap } : undefined}>
      {view === 'grid' ? (
        // Tiles are dealt into columns left to right (so the order still reads
        // across), and each column is its own stack: a hovered tile grows in
        // place and only the tiles under it slide down.
        <div className="hx-wgrid" role="list" aria-label="Your watchlist" ref={gridRef}>
          {Array.from({ length: cols }, (_, c) => (
            <div key={c} className="hx-wgrid__col">
              {list.filter((_, i) => i % cols === c).map(it => (
                <div key={it.key} role="listitem" className="hx-wgrid__cell">
                  <Link to={it.path} className={`hx-wc hx-wc--${it.side}${it.tier === 0 ? ' hx-wc--quiet' : ''}`}>
                    <span className="hx-wc__top">
                      <span className={`hx-wc__name${it.mono ? ' sx-mono' : ''}`}>{it.label}</span>
                      {it.signal ? <span className="hx-wc__sig"><Icon name="trend" size={10} />Signal</span>
                        : it.tags.includes('New') ? <span className="hx-wc__new">New</span> : null}
                    </span>
                    <span className="hx-wc__co">{it.kind === 'stock' ? it.title : it.title.split(' · ')[1] || 'Person'}</span>
                    <span className={`hx-wc__amt sx-mono ${sideClass(it)}`}>{it.amt || '—'}</span>
                    <span className="hx-wc__what">{it.what}</span>
                    <span className="hx-wc__when">{it.date && it.tier > 0 ? ago(it.date) : 'No trades in a year'}</span>
                    <span className="hx-wc__more"><span className="hx-wc__morein">
                      {it.tags.filter(t => t !== 'New').length > 0 && <span className="hx-wc__tags">{it.tags.filter(t => t !== 'New').map(t => <span key={t} className={`hx-wtable__tag${seliRead(t) ? ' hx-tag--rev' : ''}`}>{t}</span>)}</span>}
                      <span className="hx-wc__detail">{it.detail}</span>
                      {it.signal && <span className="hx-wc__sigline"><Icon name="trend" size={10} /> {it.signal.why.slice(0, 2).join(' · ')}</span>}
                      <span className="hx-wc__go">Open <Icon name="arrow" size={11} /></span>
                    </span></span>
                  </Link>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className="hx-wtable" role="table" aria-label="Your watchlist">
          <div className="hx-wtable__head" role="row">
            <span role="columnheader">Name</span><span role="columnheader">What happened</span>
            <span role="columnheader" className="sx-r">Amount</span><span role="columnheader" className="sx-r">When</span>
          </div>
          {list.map(it => (
            <Link key={it.key} to={it.path} role="row" className={`hx-wtable__row hx-wtable__row--${it.side}`}>
              <span className="hx-wtable__name" role="cell">
                <b className={it.mono ? 'sx-mono' : ''}>{it.label}</b>
                <span className="hx-wtable__co">{it.kind === 'stock' ? it.title : it.title.split(' · ')[1] || ''}</span>
              </span>
              <span className="hx-wtable__what" role="cell">
                {it.signal && <span className="hx-wc__sig" title={sigText(it.signal)}><Icon name="trend" size={10} />Signal</span>}
                {it.tags.filter(t => t !== 'New' || !it.signal).map(t => <span key={t} className={`hx-wtable__tag${seliRead(t) ? ' hx-tag--rev' : ''}`}>{t}</span>)}
                <span className="hx-wtable__detail">{it.detail}</span>
              </span>
              <span className={`hx-wtable__amt sx-mono sx-r ${sideClass(it)}`} role="cell">{it.amt || '—'}</span>
              <span className="hx-wtable__when sx-r" role="cell">{it.date && it.tier > 0 ? ago(it.date) : '—'}</span>
            </Link>
          ))}
        </div>
      )}
      </div>
      </div>
    </div>
  );
}

// "Less insider buying than usual this week: 42% below the 12-week average
// number of buys. Sales usually..." -> "Less insider buying than usual this
// week (42% below the 12-week average)".
function shortPulse(line) {
  const [head, rest] = String(line).split(': ');
  const first = s => s.split('. ')[0].replace(/\.$/, '');
  return rest ? `${head} (${first(rest).replace(' number of buys', '')})` : first(head);
}

// Every open-market buy and sale filed in the last 7 days, all stocks.
// The Data page's Signals tab only totals the stocks it groups, so the
// labels here say exactly what's counted.
function Pulse({ p, signedIn }) {
  const pub = usePublicView();
  return (
    <div className="sx-pulse">
      <div className="sx-pulse__stat"><span className="sx-pulse__label">Bought this week</span><span className="sx-pulse__val sx-up">{money(p.buy_v)}</span><span className="sx-muted">{plural(p.buy_n, 'filing')}</span></div>
      <div className="sx-pulse__stat"><span className="sx-pulse__label">Sold this week</span><span className="sx-pulse__val sx-down">{money(p.sell_v)}</span><span className="sx-muted">{plural(p.sell_n, 'filing')}</span></div>
      <div className="sx-pulse__text">
        {p.line && !pub && <p className="sx-pulse__line">{p.line}</p>}
        <p className="sx-pulse__scope">Every open-market insider and Congress trade filed in the last 7 days.{signedIn && <> <Link to="/data?tab=trades" className="sx-link">See every trade <Icon name="arrow" size={12} /></Link></>}</p>
      </div>
    </div>
  );
}

// One line pointing at the leaderboard: whose buys have done best lately.
function Leader({ l }) {
  const pts = Math.round(l.excess);
  if (!(pts > 0)) return null; // only worth a line when someone actually beat the market
  return (
    <div className="sx-leader">
      <span className="sx-leader__label">Top insider, last 12 months</span>
      <span className="sx-leader__who">
        <InsiderLink raw={l.raw} className="sx-strong">{l.name}</InsiderLink> <RoleTag role={l.role} congress={l.congress} />
        {l.tickers?.[0] && <> <StockLink ticker={l.tickers[0]} plain /></>}
      </span>
      <span className="sx-leader__stat">Their buys beat the S&amp;P 500 by <b className="sx-up">{pts} points</b> on average, across {plural(l.scored, 'scored buy')}.</span>
      <Link to="/leaderboard" className="sx-link sx-leader__link">Leaderboard <Icon name="arrow" size={12} /></Link>
    </div>
  );
}

function Featured({ c, watchlist }) {
  // Signed out: the filing itself, without Seli's read on it.
  const pub = usePublicView();
  return (
    <Card className="sx-featured" title={pub ? 'Biggest insider buying this week' : 'Featured filing'} sub={pub ? 'Open-market purchases filed in the last 7 days.' : `${c.why ? `${c.why}. ` : "The week's most notable insider buying. "}A summary of what was filed, not a recommendation.`}>
      <div className="sx-featured__head">
        <StockLink ticker={c.ticker} className="sx-tk--lg" />
        <span className="sx-featured__co">{c.company}</span>
        <span className="sx-featured__total sx-up">{money(c.total)}</span>
        <WatchButton watchlist={watchlist} kind="stock" id={c.ticker} compact />
      </div>
      {!pub && <p className="sx-featured__lead">{c.lead}</p>}
      {!pub && c.facts.length > 0 && <div className="sx-chips">{c.facts.map(f => <Chip key={f.label} tone={f.tone}>{f.label}</Chip>)}</div>}
      {/* One buyer: the summary above already says who and how much. */}
      {(pub || c.buyers.length > 1 || c.more_buyers > 0) && (
        <ul className="sx-buyers">
          {c.buyers.map(b => (
            <li key={b.raw}>
              <span><InsiderLink raw={b.raw} className="sx-strong">{b.name}</InsiderLink> <RoleTag role={b.role} name={b.raw} /></span>
              <span>{!pub && b.stake && <Chip>{b.stake}</Chip>}<b className="sx-mono sx-up">{money(b.value)}</b></span>
            </li>
          ))}
          {c.more_buyers > 0 && <li className="sx-muted">+ {plural(c.more_buyers, 'more insider')}</li>}
        </ul>
      )}
      <div className="sx-featured__foot">
        <div className="sx-featured__links">
          <Link to={stockPath(c.ticker)} className="sx-link">Every {c.ticker} insider trade <Icon name="arrow" size={12} /></Link>
          {c.buyers.length === 1 && !c.more_buyers && (
            <InsiderLink raw={c.buyers[0].raw} className="sx-link">More from {c.buyers[0].name} <Icon name="arrow" size={12} /></InsiderLink>
          )}
        </div>
        {!pub && c.context && <p className="sx-note">{c.context}</p>}
      </div>
    </Card>
  );
}

function ClusterRow({ c }) {
  const pub = usePublicView();
  const top = c.buyers[0];
  const facts = pub ? [] : c.facts.slice(0, 2).map(f => f.label);
  return (
    <li className="sx-row sx-row--cluster">
      <StockLink ticker={c.ticker} />
      <div className="sx-row__main">
        <div className="sx-row__title">{c.company}</div>
        <div className="sx-row__sub">
          {facts.length ? facts.join(' · ') : <><InsiderLink raw={top.raw}>{top.name}</InsiderLink> <RoleTag role={top.role} name={top.raw} /></>}
        </div>
      </div>
      <span className="sx-row__amt sx-up">{money(c.total)}</span>
    </li>
  );
}


function LeaderTile({ l }) {
  const pts = Math.round(l.excess);
  if (!(pts > 0)) return null;
  return (
    <section className="hx-mini">
      <div className="hx-mini__label">Top insider, last 12 months</div>
      <div className="hx-mini__head">
        <InsiderLink raw={l.raw} className="hx-mini__co sx-strong">{l.name}</InsiderLink>
        <RoleTag role={l.role} congress={l.congress} />
      </div>
      <div className="hx-mini__big sx-up">+{pts} pts</div>
      <div className="hx-mini__sub">Their buys beat the S&amp;P 500 by {pts} points on average, across {plural(l.scored, 'scored buy')}.</div>
      <Link to="/leaderboard" className="sx-link hx-mini__link">Insiders leaderboard <Icon name="arrow" size={12} /></Link>
    </section>
  );
}
