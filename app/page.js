"use client";

import { useState, useEffect, useRef, useMemo, useCallback, memo } from "react";
import {
  AreaChart, Area, BarChart, Bar, Cell, YAxis,
  ResponsiveContainer, ReferenceLine,
} from "recharts";
import {
  Settings, ChevronRight, MessageCircle, X, Send, Newspaper,
  Briefcase, Home, ArrowUp, ArrowDown, Zap, RefreshCw,
  Plus, Trash2, Bell, Sun, Moon, ScrollText, Info, PieChart,
} from "lucide-react";
import {
  fetchAllMarketData, fetchRealMarketData, fetchEngineDecision, fetchCandles, fetchStockCandles, fetchNews, fetchStockQuote, fetchStockFundamentals, genFallbackCandles, SYMBOL_MAP,
} from "./lib/marketData";
import { vwapSeries, supertrendSeries } from "./lib/chartIndicators";
import { ETFS, isETF, etfMeta } from "./lib/etf";
import { resolveSector, normalizeSector, UNKNOWN_SECTOR, sortSectors } from "./lib/sectors";
import { analyzeFromCandles, calcEMA } from "./lib/indicators";
import { generateIndexSignals, generatePortfolioSignals } from "./lib/signals";
import { buildUnifiedSuggestion, getPortfolioSuggestion } from "./lib/suggestion";
import { runStrategies, STRATEGIES } from "./lib/strategies";
import { preOpenTrend, postOpenTrend } from "./lib/trend";
import { annotateStructure } from "./lib/smc";
import { vwapCrossSignal } from "./lib/vwapCross";
import { loadPersisted, savePersisted } from "./lib/storage";
import { ALLOCATION, BAND, BACKTEST, allocationPlan } from "./lib/allocation";
import { DAY_INDICES, dayOptionsVerdict, isExpiryDay, settleEntry, atmStrike } from "./lib/dayOptions";
import DAY_MODEL from "./lib/dayOptionsModel.json";
import { AI_PROVIDERS, maskKey } from "./lib/aiProviders";
import { loadAiKeys, loadAiKeyMeta, saveAiKey, clearAiKey } from "./lib/aiKeys";
import { loadAdminToken, saveAdminToken, adminHeaders } from "./lib/adminToken";
import { MIN_SCALP_POINTS, gateScalp } from "./lib/scalpGate";
import {
  buildNiftySignalLogEntry,
  applyNiftyLogUpdate,
  applyOutcomeToLogs,
  summarizeOutcomes,
  mergeNiftyLogLists,
  isLoggableNiftySignal,
  OUTCOME_LABELS,
  NIFTY_LOG_MIN_CONFIDENCE,
  NIFTY_MIN_PASS_POINTS,
  evaluateSignalOutcome,
  buildPortfolioSignalLogEntry,
  applyPortfolioLogUpdate,
  PORTFOLIO_LOG_MIN_CONFIDENCE,
  PORTFOLIO_EVAL_WINDOW_MS,
} from "./lib/signalLog";
import { getMarketStatus } from "./lib/marketHours";
import { THEMES, cardStyle, glassStyle } from "./lib/themes";
import { GEMINI_CHAT_MODELS, DEFAULT_GEMINI_MODEL } from "./lib/geminiModels";
import { GROQ_CHAT_MODELS } from "./lib/groqModels";
import AgentsPanel from "./AgentsPanel";

const INSTRUMENTS = {
  "NIFTY":  { base: 25000, vol: 0.0012, lot: 50 },
  "SENSEX": { base: 82000, vol: 0.0011, lot: 10 },
  "GOLD":   { base: 124,   vol: 0.0015, lot: 1 },
  "SILVER": { base: 228,   vol: 0.0020, lot: 1 },
};


/** Bounds of the price refresh interval, in seconds — the Settings slider's. */
const REFRESH_MIN_S = 3;
const REFRESH_MAX_S = 60;
/** Tabs the assistant may switch to; matches the bottom bar. */
const CHAT_TABS = ["dashboard", "portfolio", "news", "niftylog", "settings"];

/** A refresh interval within bounds, or null for anything that is not a number. */
function clampRefresh(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(REFRESH_MAX_S, Math.max(REFRESH_MIN_S, Math.round(n)));
}

/** How often intraday candles are re-fetched while the market is open. */
const CANDLE_POLL_MS = 60_000;

const INSTRUMENT_KEYS = Object.keys(INSTRUMENTS);

// Indices the engine archives, and therefore the ones it can be asked for a
// verdict on. Gold and silver are Yahoo-sourced swing tracks with no paper
// equivalent, so they keep their own call.
const ENGINE_SCALP_KEYS = ["NIFTY", "SENSEX"];

const INSTRUMENT_SUB = {
  NIFTY: "Scalping · NSE Index",
  SENSEX: "Scalping · BSE Index",
  GOLD: "NSE · GOLDBEES ETF",
  SILVER: "NSE · SILVERBEES ETF",
};

// The dashboard's own macro instruments. These are followed on Home, not held,
// so they are refused as portfolio rows rather than filtered out after the fact.
//
// This used to be one set that also contained GOLDBEES and SILVERBEES, which is
// the bug that made the tab look broken: those are ordinary NSE funds and were
// addable, but the same set excluded them from every quote, candle and
// fundamentals fetch, so a fund sat on "Analyzing…" for as long as you left it
// there. A symbol that cannot be analysed must not be addable, and a symbol
// that is addable must be analysed.
const INDEX_ALIASES = new Set(["NIFTY", "SENSEX", "BANKNIFTY", "GOLD", "SILVER"]);

const DEFAULT_PORTFOLIO = [];

// Holding ids only have to be unique within a session, but `Date.now()` alone
// is not: two adds inside the same millisecond produced identical ids, which
// collided as React keys and made "remove" delete both rows.
let holdingSeq = 0;
function nextHoldingId() {
  holdingSeq += 1;
  return Date.now() * 1000 + (holdingSeq % 1000);
}

// The only two kinds of holding there are. A stored row can name a third —
// "Other" was written by the add button for as long as its argument list was
// one slot out — and an unrecognised type has to collapse to "stock" rather
// than be preserved, or the repair below cannot pair the duplicate it created.
function holdingType(value) {
  return value === "mf" ? "mf" : "stock";
}

/**
 * Collapse duplicate holdings (same name + type), keeping the most complete row.
 *
 * Also the one chokepoint where a stored row is brought up to date, which is
 * why the repairs live here rather than at each call site: every holding passes
 * through on load, so a load-and-save cycle is enough to clean a portfolio
 * saved by any older version.
 *
 *   - `qty` is dropped. Quantity is no longer tracked, and every saved
 *     portfolio predates that, so without stripping it the field would survive
 *     for ever and keep turning up in anything that reads a holding.
 *   - `type` is narrowed to the two that exist, which is what pairs the
 *     duplicate rows the add button's argument bug left behind: the same
 *     symbol stored once as "Other" and once as "stock" keyed as two holdings
 *     and showed as two rows, one of them unsectored.
 *   - `sector` is screened, so the placeholders ("Other", "Stock", the number
 *     0) do not reach the chip row dressed as sectors. Dropping the key rather
 *     than rewriting it lets the sector table answer instead.
 */
function dedupePortfolio(list = []) {
  const byKey = new Map();
  for (const s of list) {
    if (!s?.name) continue;
    const { qty, ...rest } = s;
    const sector = normalizeSector(rest.sector);
    const row = { ...rest, type: holdingType(rest.type) };
    if (sector) row.sector = sector; else delete row.sector;
    const key = `${row.type}:${String(row.name).toUpperCase()}`;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, row); continue; }
    // Prefer the row carrying a real cost over a bare watchlist entry.
    const score = (x) => (x.buy > 0 ? 1 : 0);
    if (score(row) > score(prev)) byKey.set(key, row);
  }
  // Repair ids on the way through. Saved lists predate unique ids, so a stored
  // portfolio can already hold collisions — and a collision means the delete
  // button removes a row the user did not point at.
  const seen = new Set();
  return [...byKey.values()].map((s) => {
    if (s.id == null || seen.has(s.id)) return { ...s, id: nextHoldingId() };
    seen.add(s.id);
    return s;
  });
}

const NIFTY50_SAMPLE = [
  "RELIANCE","TCS","HDFCBANK","INFY","ICICIBANK","HINDUNILVR","ITC","SBIN","BHARTIARTL",
  "KOTAKBANK","LT","AXISBANK","ASIANPAINT","MARUTI","TITAN","BAJFINANCE","SUNPHARMA","WIPRO",
  "ULTRACEMCO","NESTLEIND","POWERGRID","NTPC","ONGC","M&M","TATASTEEL","ADANIENT","JSWSTEEL",
  "HCLTECH","TECHM","INDUSINDBK","BAJAJFINSV","CIPLA","DRREDDY","GRASIM","APOLLOHOSP","EICHERMOT",
  "HEROMOTOCO","BRITANNIA","DIVISLAB","COALINDIA","BPCL","HINDALCO","TATACONSUM","SBILIFE",
  "HDFCLIFE","SHREECEM","TATAMOTORS","ADANIPORTS","UPL",
];

const DEFAULT_WATCHLISTS = {
  "My Watchlist": ["RELIANCE", "TCS", "HDFCBANK"],
  "NIFTY Heavyweights": ["RELIANCE", "HDFCBANK", "INFY", "ICICIBANK", "TCS"],
  "NIFTY 50": NIFTY50_SAMPLE,
};

// Everything the add box will offer. The funds come from the shared registry so
// the picker cannot suggest one the ETF section does not know about, and the
// index aliases are deliberately absent: they were offered here while being
// unanalysable, which is how you could add NIFTY and watch it never resolve.
const STOCK_UNIVERSE = [...new Set([
  ...NIFTY50_SAMPLE,
  ...Object.values(DEFAULT_WATCHLISTS).flat(),
  ...Object.keys(ETFS),
])].sort();

function filterStockSuggestions(query, exclude = [], limit = 8) {
  const q = query.trim().toUpperCase();
  if (!q) return [];
  const excluded = new Set(exclude.map((s) => s.toUpperCase()));
  return STOCK_UNIVERSE
    .filter((s) => !excluded.has(s) && s.includes(q))
    .sort((a, b) => {
      const aPrefix = a.startsWith(q) ? 0 : 1;
      const bPrefix = b.startsWith(q) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      return a.localeCompare(b);
    })
    .slice(0, limit);
}

function sortPortfolioSuggestions(items) {
  const group = (action) => (action === "BUY" ? 0 : action === "SELL" ? 1 : 2);
  return [...items].sort((a, b) => {
    const g = group(a.action) - group(b.action);
    if (g !== 0) return g;
    return (b.confidence || 0) - (a.confidence || 0);
  });
}

/**
 * Whether a headline is about a symbol.
 *
 * Tagged items match on the tag. Otherwise the symbol must appear as a whole
 * word: a substring test attached "RESULT" to LT, "SWITCH" to ITC and
 * "WATCHES" to TCS, and those stories then fed each holding's suggestion.
 */
function newsMentions(n, symbol) {
  const sym = String(symbol || "").toUpperCase();
  if (!sym) return false;
  if ((n.stocks || []).some((s) => String(s).toUpperCase() === sym)) return true;
  const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Z0-9])${escaped}([^A-Z0-9]|$)`).test((n.headline || "").toUpperCase());
}

function latestNewsHeadline(name, newsList = []) {
  const item = newsList.find((n) => newsMentions(n, name));
  return item?.headline || null;
}

function pushSuggestionItem(items, { id, name, mode, call, priceData, newsHeadline }) {
  if (!call || call.action === "WAIT" || !call.confidence) return;
  const dayPct = priceData?.prev
    ? +(((priceData.cur - priceData.prev) / priceData.prev) * 100).toFixed(2)
    : 0;
  const reason = call.factors?.[0]?.reason
    || call.reason?.split(" · ")[0]
    || call.label;
  items.push({
    id,
    name,
    mode,
    action: call.action,
    label: call.label,
    confidence: call.confidence,
    reason,
    price: priceData?.cur,
    dayPct,
    entry: call.entry,
    target: call.target,
    stopLoss: call.stopLoss,
    rr: call.rr,
    newsHeadline: (call.action === "BUY" || call.action === "SELL") ? newsHeadline : null,
  });
}

const fmt  = (n, d = 2) => n?.toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d }) ?? "—";
// Deterministic on purpose. The page is prerendered, and a random previous
// close made the server's HTML and the browser's first render disagree, which
// React reports as a hydration error (#418) and recovers from by throwing the
// server render away. Real or simulated prices replace these within a tick.
function initPrices() {
  const p = {};
  Object.entries(INSTRUMENTS).forEach(([k, v]) => {
    const prev = v.base;
    p[k] = { cur: v.base, open: +(v.base * 0.999).toFixed(2), high: +(v.base * 1.007).toFixed(2), low: +(v.base * 0.993).toFixed(2), prev };
  });
  return p;
}

// One context for the page's lifetime. A new one per beep was never closed,
// and browsers cap how many can exist. Mobile starts it suspended until a
// user gesture, so it is resumed on the first tap anywhere.
let beepCtx = null;
function audioCtx() {
  if (typeof window === "undefined") return null;
  if (!beepCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    beepCtx = new Ctx();
    const unlock = () => { beepCtx.resume?.().catch(() => {}); };
    window.addEventListener("pointerdown", unlock, { once: true, capture: true });
  }
  return beepCtx;
}

function playBeep() {
  try {
    const ctx = audioCtx();
    if (!ctx) return;
    if (ctx.state === "suspended") ctx.resume?.().catch(() => {});
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 880;
    gain.gain.value = 0.15;
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
  } catch (_) {}
}

/** Stable identity for an index signal, without the live numbers in its text. */
function signalKey(s) {
  const what = s.tag || String(s.reason || "").replace(/[-+]?[\d.,]+%?/g, "#");
  return `${s.instrument}|${s.type}|${what}`;
}

/**
 * Show a system notification without ever throwing.
 *
 * `new Notification()` throws "Illegal constructor" on Android Chrome, where
 * only a service worker may show one — and thrown inside an effect with no
 * error boundary, that took the whole app down on the first new signal.
 */
function notify(title, body) {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const direct = () => { try { new Notification(title, { body }); } catch (_) {} };
    // getRegistration, not `ready`: `ready` never settles when no worker was
    // registered (plain HTTP), and the notification would silently vanish.
    if (!navigator.serviceWorker?.getRegistration) return direct();
    navigator.serviceWorker.getRegistration()
      .then((reg) => (reg ? reg.showNotification(title, { body, icon: "/icons/icon-192.png" }) : direct()))
      .catch(direct);
  } catch (_) {}
}

/** Rolling Bollinger Bands series aligned 1:1 with closes (null until warm-up done). */
function bollingerSeries(closes, period = 20, mult = 2) {
  const out = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) { out.push(null); continue; }
    const w = closes.slice(i - period + 1, i + 1);
    const mid = w.reduce((a, b) => a + b, 0) / period;
    const std = Math.sqrt(w.reduce((s, v) => s + (v - mid) ** 2, 0) / period);
    out.push({ upper: mid + mult * std, mid, lower: mid - mult * std });
  }
  return out;
}

function niceTicks(min, max, count = 5) {
  const span = max - min;
  if (!(span > 0)) return [min];
  const raw = span / (count - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 5 : norm >= 2 ? 2 : norm >= 1 ? 1 : 0.5) * mag;
  const start = Math.ceil(min / step) * step;
  const ticks = [];
  for (let v = start; v <= max + step * 0.001; v += step) ticks.push(v);
  return ticks;
}

/**
 * Interactive price chart: candle/line/area, EMA overlays, Bollinger shading,
 * support/resistance, volume sub-panel, price/time axes, and a touch crosshair.
 */
const MIN_VISIBLE_BARS = 20;

// How long a finger has to stay put before it reads the chart instead of
// dragging it. Short enough not to feel broken, long enough that a flick to
// scroll the page never plants a crosshair.
const HOLD_TO_READ_MS = 320;

// Movement that cancels the hold. A finger is never perfectly still, so a few
// pixels of tremor must not count as a drag.
const HOLD_SLOP_PX = 8;

//: IST day number for a timestamp. Cheap enough to call per bar on every
//: render, unlike Intl, and exact because IST has no daylight saving.
const IST_DAY = (ts) => Math.floor((ts + 19_800_000) / 86_400_000);

function PriceChart({
  candles = [], view = 120, height = 300, C, overlays = null, decimals = 2,
  chartType = "candle", showEMA = true, showBB = false, sym = "",
  fvgs = null, showFVG = false, smc = null, showSMC = false,
  showVWAP = true, showST = false, crosses = null, showCross = false,
}) {
  const wrapRef = useRef(null);
  const svgRef = useRef(null);
  const [W, setW] = useState(360);
  const [hover, setHover] = useState(null);
  const [zoom, setZoom] = useState(view);
  // Bars hidden off the right edge. Zero means pinned to the latest bar, which
  // is where a chart should sit until someone drags it away.
  const [scroll, setScroll] = useState(0);
  const dragRef = useRef(null);
  // Every pointer currently down, because a pinch is only recognisable by
  // watching two of them at once.
  const pointersRef = useRef(new Map());
  const pinchRef = useRef(null);
  const holdRef = useRef(null);
  // Reading the chart rather than moving it. Touch only: a mouse has hover for
  // this and never needs the mode.
  const [reading, setReading] = useState(false);

  useEffect(() => () => clearTimeout(holdRef.current), []);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (w) setW(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Switching instrument or timeframe should show the latest bars again.
  useEffect(() => { setZoom(view); setScroll(0); }, [view, sym, candles.length]);

  // Registered by hand because React's onWheel is passive, and a passive
  // listener cannot stop the page scrolling while you zoom the chart.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e) => {
      e.preventDefault();
      setZoom((z) => {
        const next = Math.round(e.deltaY > 0 ? z * 1.15 : z / 1.15);
        return Math.max(MIN_VISIBLE_BARS, Math.min(candles.length, next));
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [candles.length]);

  if (!candles.length) return null;

  const H = height;
  const mL = 6, mR = 54, mT = 10, axisB = 18;
  const volH = Math.round(H * 0.18);
  const volGap = 8;
  const priceH = H - mT - axisB - volH - volGap;
  const plotW = Math.max(40, W - mL - mR);

  const n = Math.max(MIN_VISIBLE_BARS, Math.min(zoom, candles.length));
  const maxScroll = Math.max(0, candles.length - n);
  const offset = Math.min(scroll, maxScroll);
  const end = candles.length - offset;
  const start = Math.max(0, end - n);
  const disp = candles.slice(start, end);
  const closesFull = candles.map((c) => c.c);

  const ema9 = showEMA ? calcEMA(closesFull, 9).slice(start, end) : [];
  const bb = showBB ? bollingerSeries(closesFull, 20).slice(start, end) : [];
  const vwap = showVWAP ? vwapSeries(candles).slice(start, end) : [];
  const st = showST ? supertrendSeries(candles).slice(start, end) : [];

  let hi = Math.max(...disp.map((c) => c.h));
  let lo = Math.min(...disp.map((c) => c.l));
  for (const v of [...(showEMA ? ema9 : []), ...(showVWAP ? vwap : [])]) {
    if (Number.isFinite(v)) { hi = Math.max(hi, v); lo = Math.min(lo, v); }
  }
  if (showST) {
    for (const s of st) { if (s) { hi = Math.max(hi, s.value); lo = Math.min(lo, s.value); } }
  }
  if (showBB) {
    for (const b of bb) { if (b) { hi = Math.max(hi, b.upper); lo = Math.min(lo, b.lower); } }
  }
  if (overlays) {
    for (const v of [overlays.support, overlays.resistance]) {
      if (Number.isFinite(v) && v > 0) { hi = Math.max(hi, v); lo = Math.min(lo, v); }
    }
  }
  const pad = (hi - lo || 1) * 0.06;
  hi += pad; lo -= pad;
  const range = hi - lo || 1;

  const step = plotW / n;
  const bw = Math.max(2, Math.min(14, step * 0.62));
  const x = (i) => mL + (i + 0.5) * step;
  const yP = (p) => mT + ((hi - p) / range) * priceH;
  const priceBottom = mT + priceH;
  const volTop = priceBottom + axisB + volGap;
  const maxVol = Math.max(...disp.map((c) => c.vol || 0), 1);
  const yV = (v) => volTop + (1 - v / maxVol) * volH;

  const lineFrom = (arr, xf, yf) => {
    let d = "", on = false;
    arr.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) { on = false; return; }
      d += `${on ? "L" : "M"} ${xf(i).toFixed(1)},${yf(v).toFixed(1)} `;
      on = true;
    });
    return d.trim();
  };

  const closeLine = disp.map((c, i) => `${i ? "L" : "M"} ${x(i).toFixed(1)},${yP(c.c).toFixed(1)}`).join(" ");
  const areaPath = `${closeLine} L ${x(n - 1).toFixed(1)},${priceBottom.toFixed(1)} L ${x(0).toFixed(1)},${priceBottom.toFixed(1)} Z`;

  let bbArea = "";
  if (showBB) {
    const up = [], low = [];
    bb.forEach((b, i) => { if (b) { up.push(`${x(i).toFixed(1)},${yP(b.upper).toFixed(1)}`); low.push(`${x(i).toFixed(1)},${yP(b.lower).toFixed(1)}`); } });
    if (up.length) bbArea = `M ${up.join(" L ")} L ${low.reverse().join(" L ")} Z`;
  }

  const vwapRuns = [];
  if (showVWAP) {
    let run = "";
    disp.forEach((c, i) => {
      const v = vwap[i];
      const newSession = i > 0 && c.ts && disp[i - 1].ts && IST_DAY(c.ts) !== IST_DAY(disp[i - 1].ts);
      if (newSession && run) { vwapRuns.push(run.trim()); run = ""; }
      if (v == null || !Number.isFinite(v)) return;
      run += `${run ? "L" : "M"} ${x(i).toFixed(1)},${yP(v).toFixed(1)} `;
    });
    if (run) vwapRuns.push(run.trim());
  }

  const ticks = niceTicks(lo + pad, hi - pad, 5);
  const timeIdx = [];
  const tCount = Math.min(5, n);
  const tDenom = Math.max(1, tCount - 1);
  for (let k = 0; k < tCount; k++) timeIdx.push(Math.round((k / tDenom) * (n - 1)));

  // A window spanning several sessions repeats the same clock times, so the
  // first tick of each new day carries the date instead.
  const axisLabel = (idx) => {
    const c = disp[idx];
    if (!c.ts) return c.t;
    const prevTick = timeIdx[timeIdx.indexOf(idx) - 1];
    const dayChanged = prevTick == null
      ? IST_DAY(c.ts) !== IST_DAY(disp[0].ts)
      : IST_DAY(c.ts) !== IST_DAY(disp[prevTick].ts);
    if (!dayChanged) return c.t;
    return new Date(c.ts).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short" });
  };

  const last = disp[disp.length - 1];
  const lastUp = last.c >= last.o;
  const lastClr = lastUp ? C.green : C.red;
  const h = hover ? disp[hover.idx] : null;
  // The corner readout describes the hovered bar, or the latest one when the
  // pointer is away — a legend that empties when you look elsewhere is worse
  // than one that tells you where the market closed.
  const readout = h || last;
  const rChg = +(readout.c - readout.o).toFixed(decimals);
  const rPct = readout.o ? +(((readout.c - readout.o) / readout.o) * 100).toFixed(2) : 0;
  const crossPrice = hover ? hi - ((hover.py - mT) / priceH) * range : null;

  const srLines = overlays
    ? [
        { v: overlays.support, c: C.green, label: "S" },
        { v: overlays.resistance, c: C.red, label: "R" },
      ].filter((l) => Number.isFinite(l.v) && l.v >= lo && l.v <= hi)
    : [];

  // Resting liquidity, thinned out newest first: on a 260px panel two labels
  // landing in the same few pixels say less than one of them would.
  const restingPools = [];
  if (showSMC && smc) {
    for (const p of smc.pools.filter((z) => z.resting).reverse()) {
      const py = yP(p.price);
      if (py < mT || py > priceBottom) continue;
      if (restingPools.some((q) => Math.abs(yP(q.price) - py) < 9)) continue;
      restingPools.push(p);
      if (restingPools.length >= 4) break;
    }
  }

  const localPoint = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      px: ((e.clientX - rect.left) / rect.width) * W,
      py: ((e.clientY - rect.top) / rect.height) * H,
    };
  };

  const barAt = (px) => Math.max(0, Math.min(n - 1, Math.round((px - mL) / step - 0.5)));
  const cancelHold = () => { clearTimeout(holdRef.current); holdRef.current = null; };
  const spread = () => {
    const [a, b] = [...pointersRef.current.values()];
    return Math.hypot(a.px - b.px, a.py - b.py) || 1;
  };

  const onMove = (e) => {
    const { px, py } = localPoint(e);
    const tracked = pointersRef.current.get(e.pointerId);
    if (tracked) { tracked.px = px; tracked.py = py; }

    // Pinch outranks everything: two fingers on a chart mean zoom, whatever the
    // first one had started doing.
    if (pinchRef.current && pointersRef.current.size >= 2) {
      const { dist, zoom: from } = pinchRef.current;
      const next = Math.round(from * (dist / spread()));
      setZoom(Math.max(MIN_VISIBLE_BARS, Math.min(candles.length, next)));
      return;
    }

    const drag = dragRef.current;
    if (drag) {
      if (Math.abs(px - drag.px) > HOLD_SLOP_PX) cancelHold();
      // Pan by whole bars, measured from where the drag started rather than
      // accumulated per event, so a slow drag cannot round its way to a stop.
      const bars = Math.round((px - drag.px) / step);
      if (bars !== 0) drag.moved = true;
      setScroll(Math.max(0, Math.min(maxScroll, drag.scroll + bars)));
      return;
    }
    if (e.pointerType === "mouse" || reading) setHover({ idx: barAt(px), py });
  };

  const onDown = (e) => {
    const { px, py } = localPoint(e);
    pointersRef.current.set(e.pointerId, { px, py });
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) {}

    if (pointersRef.current.size === 2) {
      pinchRef.current = { dist: spread(), zoom };
      dragRef.current = null;
      cancelHold();
      setReading(false);
      setHover(null);
      return;
    }

    if (e.pointerType === "mouse") {
      dragRef.current = { px, scroll: offset, moved: false };
      return;
    }

    // One finger drags by default and reads only after holding still. Showing
    // the crosshair immediately, as this used to, meant every attempt to pan
    // left a readout behind and the value under the finger was the one place
    // it could not be seen.
    dragRef.current = { px, scroll: offset, moved: false };
    holdRef.current = setTimeout(() => {
      dragRef.current = null;
      setReading(true);
      setHover({ idx: barAt(px), py });
    }, HOLD_TO_READ_MS);
  };

  const release = (e) => {
    pointersRef.current.delete(e.pointerId);
    cancelHold();
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (pointersRef.current.size === 0) {
      dragRef.current = null;
      if (reading) { setReading(false); setHover(null); }
    }
  };

  const onLeave = (e) => {
    release(e);
    dragRef.current = null;
    setHover(null);
  };

  return (
    <div ref={wrapRef} style={{ position: "relative", width: "100%", userSelect: "none" }}>
      <svg
        ref={svgRef}
        width="100%" height={H} viewBox={`0 0 ${W} ${H}`}
        style={{
          display: "block",
          // Vertical page scroll stays available until a finger is actually
          // reading the chart, at which point it would fight the crosshair.
          touchAction: reading ? "none" : "pan-y",
          cursor: dragRef.current ? "grabbing" : "crosshair",
        }}
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={release}
        onPointerLeave={onLeave} onPointerCancel={release}
      >
        <defs>
          <linearGradient id="pcArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={lastClr} stopOpacity={0.28} />
            <stop offset="100%" stopColor={lastClr} stopOpacity={0.02} />
          </linearGradient>
        </defs>

        {ticks.map((t) => (
          <g key={`gy-${t}`}>
            <line x1={mL} y1={yP(t)} x2={mL + plotW} y2={yP(t)} stroke={C.border} strokeWidth={0.5} opacity={0.5} />
            <text x={W - mR + 5} y={yP(t) + 3} fill={C.muted} fontSize={9}>{fmt(t, decimals)}</text>
          </g>
        ))}

        {showBB && bbArea && (
          <>
            <path d={bbArea} fill={`${C.blue}14`} stroke="none" />
            <path d={lineFrom(bb.map((b) => b?.upper ?? null), x, yP)} fill="none" stroke={`${C.blue}66`} strokeWidth={1} />
            <path d={lineFrom(bb.map((b) => b?.lower ?? null), x, yP)} fill="none" stroke={`${C.blue}66`} strokeWidth={1} />
            <path d={lineFrom(bb.map((b) => b?.mid ?? null), x, yP)} fill="none" stroke={`${C.yellow}55`} strokeWidth={1} strokeDasharray="3 3" />
          </>
        )}

        {srLines.map((l) => (
          <g key={`sr-${l.label}`}>
            <line x1={mL} y1={yP(l.v)} x2={mL + plotW} y2={yP(l.v)} stroke={l.c} strokeWidth={1} strokeDasharray="2 4" opacity={0.65} />
            <text x={mL + 2} y={yP(l.v) - 3} fill={l.c} fontSize={8} fontWeight={700}>{l.label} {fmt(l.v, decimals)}</text>
          </g>
        ))}

        {showFVG && fvgs && fvgs.map((z, i) => {
          const di = z.index - start;
          const x0 = Math.max(mL, Math.min(mL + plotW - 2, x(Math.max(0, di - 1))));
          const yT = yP(z.top), yB = yP(z.bottom);
          const top = Math.min(yT, yB), boxH = Math.max(1.5, Math.abs(yB - yT));
          if (top > priceBottom || top + boxH < mT) return null;
          const clr = z.type === "bullish" ? C.green : C.red;
          const fresh = !z.filled;
          return (
            <g key={`fvg-${i}`} pointerEvents="none">
              <rect
                x={x0} y={top} width={Math.max(2, mL + plotW - x0)} height={boxH}
                fill={clr} opacity={fresh ? 0.14 : 0.05}
                stroke={clr} strokeOpacity={fresh ? 0.5 : 0.18} strokeWidth={0.6}
                strokeDasharray={fresh ? "" : "3 3"}
              />
              {fresh && boxH > 9 && (
                <text x={x0 + 3} y={top + 9} fill={clr} fontSize={7.5} fontWeight={700}>
                  FVG {z.type === "bullish" ? "▲" : "▼"}
                </text>
              )}
            </g>
          );
        })}

        {/* Only blocks price has not already traded back into: a mitigated one
            has done its job and is chart noise. */}
        {showSMC && smc && smc.blocks.filter((b) => !b.mitigated).slice(-3).map((b, i) => {
          const di = b.index - start;
          const x0 = Math.max(mL, x(Math.max(0, di)) - bw);
          const yT = yP(b.hi), yB = yP(b.lo);
          const top = Math.min(yT, yB), boxH = Math.max(1.5, Math.abs(yB - yT));
          if (top > priceBottom || top + boxH < mT) return null;
          const clr = b.direction === "short" ? C.red : C.green;
          return (
            <g key={`ob-${i}`} pointerEvents="none">
              <rect
                x={x0} y={top} width={Math.max(2, mL + plotW - x0)} height={boxH}
                fill={clr} opacity={0.13} stroke={clr} strokeOpacity={0.45} strokeWidth={0.6}
              />
              {boxH > 9 && <text x={x0 + 3} y={top + 9} fill={clr} fontSize={7.5} fontWeight={700}>OB</text>}
            </g>
          );
        })}

        {showSMC && smc && restingPools.map((p, i) => {
          const py = yP(p.price);
          const x0 = Math.max(mL, x(Math.max(0, p.index - start)));
          return (
            <g key={`pool-${i}`} pointerEvents="none">
              <line x1={x0} y1={py} x2={mL + plotW} y2={py} stroke={C.yellow} strokeWidth={0.7} strokeDasharray="1 3" opacity={0.55} />
              <text x={mL + plotW - 2} y={py - 2} fill={C.yellow} fontSize={7} fontWeight={700} textAnchor="end" opacity={0.8}>
                {p.side === "buyside" ? "BSL" : "SSL"}
              </text>
            </g>
          );
        })}

        {showSMC && smc && smc.breaks.slice(-3).map((b, i) => {
          const from = Math.max(0, b.fromIndex - start);
          const to = b.index - start;
          if (to < 0) return null;
          const py = yP(b.level);
          if (py < mT || py > priceBottom) return null;
          const clr = b.kind === "CHoCH" ? C.blue : C.muted;
          return (
            <g key={`brk-${i}`} pointerEvents="none">
              <line x1={x(from)} y1={py} x2={x(Math.min(n - 1, to))} y2={py} stroke={clr} strokeWidth={0.9} strokeDasharray="4 2" opacity={0.85} />
              <text x={x(Math.min(n - 1, to)) - 2} y={py - 3} fill={clr} fontSize={7} fontWeight={800} textAnchor="end">{b.kind}</text>
            </g>
          );
        })}

        {chartType === "area" && <path d={areaPath} fill="url(#pcArea)" stroke="none" />}
        {(chartType === "area" || chartType === "line") && (
          <path d={closeLine} fill="none" stroke={lastClr} strokeWidth={1.8} strokeLinejoin="round" strokeLinecap="round" />
        )}

        {chartType === "candle" && disp.map((c, i) => {
          const up = c.c >= c.o, clr = up ? C.green : C.red;
          const cx = x(i);
          const bt = yP(Math.max(c.o, c.c)), bbtm = yP(Math.min(c.o, c.c));
          return (
            <g key={i}>
              <line x1={cx} y1={yP(c.h)} x2={cx} y2={yP(c.l)} stroke={clr} strokeWidth={1} opacity={0.75} />
              <rect x={cx - bw / 2} y={bt} width={bw} height={Math.max(1, bbtm - bt)} fill={clr} opacity={up ? 0.95 : 0.85} rx={1} />
            </g>
          );
        })}

        {showEMA && <path d={lineFrom(ema9, x, yP)} fill="none" stroke={C.blue} strokeWidth={1.4} opacity={0.9} />}

        {/* Broken at each session, because VWAP restarts at the bell and a
            stroke joining yesterday's close to today's open is not a level. */}
        {showVWAP && vwapRuns.map((run, i) => (
          <path key={`vwap-${i}`} d={run} fill="none" stroke={C.yellow} strokeWidth={1.3}
                strokeDasharray="5 3" opacity={0.85} />
        ))}

        {/* Where EMA 9 changed sides against VWAP. Hollow rather than filled,
            and without a BUY/SELL word, because the replay of this rule loses
            9.71 points a trade after costs — the marker says a cross printed
            here, which is a fact, not that it was worth taking. */}
        {showCross && crosses && crosses.map((k, i) => {
          const di = k.index - start;
          if (di < 0 || di > n - 1) return null;
          const cx = x(di);
          const up = k.direction === "long";
          const py = yP(up ? k.price : k.price);
          if (py < mT || py > priceBottom) return null;
          const clr = up ? C.green : C.red;
          const dy = up ? 13 : -13;
          return (
            <g key={`xc-${i}`} pointerEvents="none">
              <circle cx={cx} cy={py} r={3.2} fill="none" stroke={clr} strokeWidth={1.3} opacity={0.95} />
              <text x={cx} y={py + dy} fill={clr} fontSize={7.5} fontWeight={800} textAnchor="middle" opacity={0.9}>
                {up ? "▲" : "▼"}
              </text>
            </g>
          );
        })}

        {/* Drawn as one path per run of the same trend, so the colour flips at
            the bar that flipped rather than sloping between the two sides. */}
        {showST && st.map((s, i) => {
          const prev = st[i - 1];
          if (!s || !prev || prev.up !== s.up) return null;
          return (
            <line
              key={`st-${i}`} x1={x(i - 1)} y1={yP(prev.value)} x2={x(i)} y2={yP(s.value)}
              stroke={s.up ? C.green : C.red} strokeWidth={1.6} opacity={0.9} strokeLinecap="round"
            />
          );
        })}

        {showFVG && fvgs && fvgs.filter((z) => !z.filled).map((z, i) => {
          const di = (z.index + 1) - start;
          if (di < 0 || di >= n) return null;
          const buy = z.type === "bullish";
          const cx = x(di);
          const clr = buy ? C.green : C.red;
          const my = buy
            ? Math.min(priceBottom - 2, yP(z.bottom) + 13)
            : Math.max(mT + 9, yP(z.top) - 5);
          return (
            <g key={`fvgm-${i}`} pointerEvents="none">
              <text x={cx} y={my} fill={clr} fontSize={8} fontWeight={800} textAnchor="middle">
                {buy ? "▲ BUY" : "▼ SELL"}
              </text>
            </g>
          );
        })}

        {showSMC && smc && smc.sweeps.map((s, i) => {
          const di = s.index - start;
          if (di < 0 || di >= n) return null;
          const buy = s.side === "buyside";
          const cx = x(di);
          const sy = buy ? Math.max(mT + 7, yP(s.extreme) - 6) : Math.min(priceBottom - 2, yP(s.extreme) + 11);
          return (
            <g key={`sw-${i}`} pointerEvents="none">
              <circle cx={cx} cy={yP(s.extreme)} r={2} fill={C.yellow} opacity={0.9} />
              <text x={cx} y={sy} fill={C.yellow} fontSize={7} fontWeight={800} textAnchor="middle">
                {buy ? "↑sweep" : "↓sweep"}
              </text>
            </g>
          );
        })}

        <line x1={mL} y1={yP(last.c)} x2={mL + plotW} y2={yP(last.c)} stroke={lastClr} strokeWidth={0.8} strokeDasharray="4 3" opacity={0.7} />
        <g>
          <rect x={W - mR + 1} y={yP(last.c) - 8} width={mR - 2} height={16} rx={3} fill={lastClr} />
          <text x={W - mR + (mR - 2) / 2} y={yP(last.c) + 3} fill={"#04060c"} fontSize={9} fontWeight={800} textAnchor="middle">{fmt(last.c, decimals)}</text>
        </g>

        {disp.map((c, i) => {
          const up = c.c >= c.o;
          const vy = yV(c.vol || 0);
          return <rect key={`v-${i}`} x={x(i) - bw / 2} y={vy} width={bw} height={Math.max(0.5, volTop + volH - vy)} fill={up ? C.green : C.red} opacity={0.4} rx={0.5} />;
        })}

        {timeIdx.map((idx) => (
          <text
            key={`tx-${idx}`} x={x(idx)} y={priceBottom + 13} fill={C.muted} fontSize={8.5}
            textAnchor={idx === 0 ? "start" : idx === n - 1 ? "end" : "middle"}
          >{axisLabel(idx)}</text>
        ))}

        {/* Crosshair: the horizontal follows the pointer rather than the
            hovered close, so it can be used to read a level off the axis. */}
        {hover && h && (() => {
          const hx = x(hover.idx);
          const cy = Math.max(mT, Math.min(priceBottom, hover.py));
          return (
            <g pointerEvents="none">
              <line x1={hx} y1={mT} x2={hx} y2={priceBottom} stroke={C.muted} strokeWidth={0.8} strokeDasharray="3 3" opacity={0.8} />
              <line x1={hx} y1={volTop} x2={hx} y2={volTop + volH} stroke={C.muted} strokeWidth={0.8} strokeDasharray="3 3" opacity={0.6} />
              <line x1={mL} y1={cy} x2={mL + plotW} y2={cy} stroke={C.muted} strokeWidth={0.6} strokeDasharray="3 3" opacity={0.7} />
              <circle cx={hx} cy={yP(h.c)} r={3} fill={h.c >= h.o ? C.green : C.red} stroke={C.card} strokeWidth={1} />

              <rect x={W - mR + 1} y={cy - 8} width={mR - 2} height={16} rx={3} fill={C.muted} />
              <text x={W - mR + (mR - 2) / 2} y={cy + 3} fill="#04060c" fontSize={9} fontWeight={800} textAnchor="middle">
                {fmt(crossPrice, decimals)}
              </text>

              <rect x={hx - 26} y={priceBottom + 2} width={52} height={14} rx={3} fill={C.muted} />
              <text x={hx} y={priceBottom + 12} fill="#04060c" fontSize={8.5} fontWeight={800} textAnchor="middle">{h.t}</text>
            </g>
          );
        })()}

        {/* Pinned readout. Stays put instead of chasing the pointer, which on
            a panel this size spent half its life covering the candles. */}
        <g pointerEvents="none">
          <text x={mL + 2} y={mT + 1} fontSize={9.5} fontWeight={700}>
            <tspan fill={C.text}>{sym || ""}</tspan>
            <tspan fill={C.muted} dx={6}>{readout.t}</tspan>
            <tspan fill={C.muted} dx={8}>O</tspan>
            <tspan fill={C.text} dx={3}>{fmt(readout.o, decimals)}</tspan>
            <tspan fill={C.muted} dx={6}>H</tspan>
            <tspan fill={C.text} dx={3}>{fmt(readout.h, decimals)}</tspan>
            <tspan fill={C.muted} dx={6}>L</tspan>
            <tspan fill={C.text} dx={3}>{fmt(readout.l, decimals)}</tspan>
            <tspan fill={C.muted} dx={6}>C</tspan>
            <tspan fill={C.text} dx={3}>{fmt(readout.c, decimals)}</tspan>
            <tspan fill={rChg >= 0 ? C.green : C.red} dx={7} fontWeight={800}>
              {rChg >= 0 ? "+" : ""}{fmt(rChg, decimals)} ({rPct >= 0 ? "+" : ""}{rPct}%)
            </tspan>
          </text>
        </g>
      </svg>
    </div>
  );
}

function ChartLegend({ overlays, decimals, C }) {
  if (!overlays) return null;
  const items = [
    { l: "Price", v: overlays.price, c: overlays.priceUp ? C.green : C.red },
    { l: "EMA9", v: overlays.ema9, c: C.blue },
    { l: "VWAP", v: overlays.vwap, c: C.yellow },
    { l: "Support", v: overlays.support, c: C.green },
    { l: "Resistance", v: overlays.resistance, c: C.red },
  ].filter((x) => x.v != null);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 10 }}>
      {items.map((x) => (
        <div key={x.l} style={{ display: "flex", alignItems: "center", gap: 5 }}>
          <span style={{ width: 14, height: 3, borderRadius: 2, background: x.c, display: "inline-block" }} />
          <span style={{ color: C.muted, fontSize: 10 }}>{x.l}</span>
          <span style={{ color: C.text, fontSize: 11, fontWeight: 700 }}>{fmt(x.v, decimals)}</span>
        </div>
      ))}
    </div>
  );
}

function NewsCard({ n, onClick, C }) {
  const sc = n.sentiment === "positive" ? C.green : n.sentiment === "negative" ? C.red : C.yellow;
  // The `⚡HIGH`/`⚡MEDIUM` badge that used to sit here was `headline.length > 80`
  // — a longer headline was ranked a bigger event. Nothing else about the item
  // fed it. A made-up severity next to a real headline is worse than no
  // severity, because it is the part a reader scans for.
  return (
    <div onClick={() => onClick(n)} style={{ ...cardStyle(C), cursor: "pointer", padding: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 6 }}>
        <span style={{ background: `${sc}22`, color: sc, fontSize: 10, padding: "2px 7px", borderRadius: 4, fontWeight: 700 }}>{n.cat}</span>
        <span style={{ color: C.muted, fontSize: 10, flexShrink: 0 }}>
          {n.source ? `${n.source} · ` : ""}{n.time}
        </span>
      </div>
      <p style={{ color: C.text, fontSize: 13, lineHeight: 1.45, margin: "0 0 8px" }}>{n.headline}</p>
      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
        {(n.stocks || []).slice(0, 3).map((s) => (
          <span key={s} style={{ background: C.dim, color: C.muted, fontSize: 10, padding: "2px 6px", borderRadius: 4 }}>{s}</span>
        ))}
      </div>
    </div>
  );
}

/**
 * How current the brief is, said plainly.
 *
 * The three states are genuinely different products and the difference is not
 * visible in the prose: a searched brief is about today, an unsearched one from
 * a search-capable model is the model's own knowledge, and a headlines-only one
 * is the page's own feed reorganised. Only the first is worth refreshing during
 * a session, so the reader has to be able to tell which they are looking at.
 */
function BriefProvenance({ brief, C }) {
  const GROUNDING = {
    web: { label: "Searched the web", color: C.green },
    model: { label: "From the model's own knowledge — it did not search", color: C.yellow },
    headlines: { label: "Organised from the headlines below — no web search", color: C.yellow },
  };
  const g = GROUNDING[brief.grounding] || GROUNDING.headlines;
  const when = brief.generatedAt
    ? new Date(brief.generatedAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })
    : null;
  const model = brief.model || brief.provider;

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
      <span style={{ fontSize: 10, fontWeight: 800, color: g.color, background: `${g.color}18`, border: `1px solid ${g.color}44`, borderRadius: 999, padding: "3px 9px" }}>
        {g.label}
      </span>
      {model && (
        <span style={{ fontSize: 10, color: C.muted, background: C.dim, borderRadius: 999, padding: "3px 9px" }}>{model}</span>
      )}
      {when && <span style={{ fontSize: 10, color: C.muted }}>· {when} IST</span>}
    </div>
  );
}

function BriefSection({ section, C, S }) {
  return (
    <div style={{ ...S.card, padding: 12, marginBottom: 8 }}>
      <div style={{ color: C.muted, fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: section.empty ? 0 : 8 }}>
        {section.label}
      </div>
      {section.empty ? (
        <div style={{ color: C.muted, fontSize: 12, marginTop: 6 }}>Nothing notable.</div>
      ) : (
        section.points.map((p, i) => (
          <div key={i} style={{ display: "flex", gap: 8, marginBottom: i < section.points.length - 1 ? 7 : 0 }}>
            <span style={{ color: C.green, fontSize: 12, lineHeight: 1.55, flexShrink: 0 }}>•</span>
            <span style={{ color: C.text, fontSize: 13, lineHeight: 1.55 }}>{p}</span>
          </div>
        ))
      )}
    </div>
  );
}

function Toggle({ on, onToggle, label, disabled = false, C }) {
  return (
    <button type="button" role="switch" aria-checked={Boolean(on)} aria-label={label} disabled={disabled} onClick={onToggle} style={{ opacity: disabled ? 0.45 : 1, width: 46, height: 26, borderRadius: 13, background: on ? C.green : C.dim, border: "none", cursor: disabled ? "default" : "pointer", position: "relative", flexShrink: 0 }}>
      <div style={{ width: 20, height: 20, borderRadius: "50%", background: "#fff", position: "absolute", top: 3, left: on ? 23 : 3, transition: "left .2s", boxShadow: "0 1px 4px rgba(0,0,0,.4)" }} />
    </button>
  );
}

/** RSI / MACD / Volume + BB / EMA — memoized so live price ticks don't remount charts. */
const ChartIndicatorPanels = memo(function ChartIndicatorPanels({ analysis, instCandles, sett, C, S }) {
  const rsiData = analysis?.rsiHist ?? [];
  const macdData = analysis?.macdHist ?? [];
  const volData = useMemo(() => instCandles.slice(-20), [instCandles]);
  const chartBox = { width: "100%", height: 80, minHeight: 80 };

  return (
    <>
      {sett.ind.rsi && (
        <div style={S.card}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>
            RSI (14) — {analysis?.rsi ?? "—"}
          </div>
          <div style={chartBox}>
            {rsiData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={rsiData} margin={{ top: 5, right: 0, left: -30, bottom: 0 }}>
                  <YAxis domain={[0, 100]} tick={{ fill: C.muted, fontSize: 10 }} />
                  <ReferenceLine y={70} stroke={C.red} strokeDasharray="3 3" />
                  <ReferenceLine y={30} stroke={C.green} strokeDasharray="3 3" />
                  <Area type="monotone" dataKey="rsi" stroke={C.yellow} fill={`${C.yellow}22`} dot={false} strokeWidth={1.5} isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: C.muted, fontSize: 11 }}>Loading RSI…</div>
            )}
          </div>
        </div>
      )}

      {sett.ind.macd && (
        <div style={S.card}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>
            MACD — <span style={{ color: (analysis?.macd?.h ?? 0) >= 0 ? C.green : C.red }}>{analysis?.macd?.h ?? "—"}</span>
            {analysis?.macd && (
              <span style={{ color: C.muted, fontWeight: 400, fontSize: 11 }}> ({analysis.macd.h >= 0 ? "bullish" : "bearish"})</span>
            )}
          </div>
          <div style={{ ...chartBox, height: 70, minHeight: 70 }}>
            {macdData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={macdData} margin={{ top: 0, right: 0, left: -30, bottom: 0 }}>
                  <ReferenceLine y={0} stroke={C.border} />
                  <Bar dataKey="h" radius={[2, 2, 0, 0]} isAnimationActive={false}>
                    {macdData.map((d, i) => (
                      <Cell key={i} fill={d.h >= 0 ? C.green : C.red} opacity={0.7} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: C.muted, fontSize: 11 }}>Loading MACD…</div>
            )}
          </div>
        </div>
      )}

      {sett.ind.vol && (
        <div style={S.card}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Volume</div>
          <div style={{ ...chartBox, height: 70, minHeight: 70 }}>
            {volData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={volData} margin={{ top: 0, right: 0, left: -30, bottom: 0 }}>
                  <Bar dataKey="vol" fill={C.blue} opacity={0.65} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: C.muted, fontSize: 11 }}>Loading volume…</div>
            )}
          </div>
        </div>
      )}

      {sett.ind.bb && analysis && (
        <div style={S.card}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Bollinger Bands</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, textAlign: "center" }}>
            {[{ l: "Upper", v: analysis.bb.upper, c: C.red }, { l: "Mid", v: analysis.bb.mid, c: C.yellow }, { l: "Lower", v: analysis.bb.lower, c: C.green }].map((x) => (
              <div key={x.l} style={{ background: C.dim, borderRadius: 8, padding: 10 }}>
                <div style={{ color: C.muted, fontSize: 10 }}>{x.l}</div>
                <div style={{ color: x.c, fontWeight: 800, fontSize: 14 }}>{fmt(x.v)}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {(sett.ind.ema20 || sett.ind.ema50) && analysis && (
        <div style={S.card}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>EMA Values</div>
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
            {sett.ind.ema20 && <span style={{ color: C.muted, fontSize: 12 }}>EMA 20: <b style={{ color: C.blue }}>{fmt(analysis.ema20)}</b></span>}
            {sett.ind.ema50 && <span style={{ color: C.muted, fontSize: 12 }}>EMA 50: <b style={{ color: C.yellow }}>{fmt(analysis.ema50)}</b></span>}
          </div>
        </div>
      )}

      {analysis && (
        <div style={S.card}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 10 }}>Technical Summary</div>
          {analysis.summary.map((row) => (
            <div key={row.n} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "9px 0", borderBottom: `1px solid ${C.dim}` }}>
              <div>
                <div style={{ color: C.text, fontSize: 12, fontWeight: 600 }}>{row.n}</div>
                <div style={{ color: C.muted, fontSize: 10 }}>{row.sig}</div>
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <span style={{ color: C.muted, fontSize: 11 }}>{row.v}</span>
                <span style={{ background: row.t === "BUY" ? `${C.green}22` : row.t === "SELL" ? `${C.red}22` : `${C.muted}22`, color: row.t === "BUY" ? C.green : row.t === "SELL" ? C.red : C.muted, padding: "2px 9px", borderRadius: 4, fontSize: 10, fontWeight: 800 }}>{row.t}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
});

function SignalFactorRow({ factor, C }) {
  const clr = factor.type === "BUY" ? C.green : factor.type === "SELL" ? C.red : C.muted;
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "8px 0", borderBottom: `1px solid ${C.dim}` }}>
      <span style={{ background: `${clr}22`, color: clr, fontSize: 9, fontWeight: 800, padding: "2px 7px", borderRadius: 4, flexShrink: 0, minWidth: 36, textAlign: "center" }}>
        {factor.type}
      </span>
      <div style={{ minWidth: 0 }}>
        <div style={{ color: C.text, fontSize: 12, fontWeight: 600 }}>{factor.name}</div>
        <div style={{ color: C.muted, fontSize: 11, lineHeight: 1.4 }}>{factor.reason}</div>
      </div>
    </div>
  );
}

function OutcomeBadge({ outcome, C }) {
  const status = outcome?.status || "pending";
  const map = {
    target: { c: C.green, txt: `✓ ${OUTCOME_LABELS.target}` },
    stop: { c: C.red, txt: `✗ ${OUTCOME_LABELS.stop}` },
    expired: { c: C.muted, txt: OUTCOME_LABELS.expired },
    pending: { c: C.yellow, txt: `● ${OUTCOME_LABELS.pending}` },
  };
  const o = map[status] || map.pending;
  return (
    <span style={{ background: `${o.c}22`, color: o.c, fontSize: 10, fontWeight: 800, padding: "3px 8px", borderRadius: 4, border: `1px solid ${o.c}55` }}>
      {o.txt}
    </span>
  );
}

function NiftySignalLogRow({ entry, C, S }) {
  const [open, setOpen] = useState(false);
  const clr = entry.action === "BUY" ? C.green : C.red;
  const strengthClr = entry.strengthTier >= 3 ? C.green : entry.strengthTier >= 2 ? C.yellow : C.muted;
  const outcome = entry.outcome;
  const resultClr = outcome ? (outcome.resultPct > 0 ? C.green : outcome.resultPct < 0 ? C.red : C.muted) : C.muted;

  return (
    <div style={{ ...S.card, borderColor: `${clr}44`, marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, marginBottom: 8 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 4 }}>
            <span style={{ background: clr, color: "#000", fontSize: 10, fontWeight: 800, padding: "3px 10px", borderRadius: 4 }}>{entry.action}</span>
            <OutcomeBadge outcome={outcome} C={C} />
            <span style={{ background: `${strengthClr}22`, color: strengthClr, fontSize: 10, fontWeight: 800, padding: "3px 8px", borderRadius: 4 }}>{entry.strength}</span>
            <span style={{ color: C.text, fontSize: 12, fontWeight: 800 }}>{entry.confidence}%</span>
            {entry.peakConfidence > entry.confidence && (
              <span style={{ color: C.muted, fontSize: 10, fontWeight: 700 }}>peak {entry.peakConfidence}%</span>
            )}
          </div>
          <div style={{ color: C.muted, fontSize: 11 }}>
            {entry.date} · {entry.firstTime && entry.firstTime !== entry.time ? `${entry.firstTime}–${entry.time}` : entry.time}
            {entry.updates > 1 && ` · ${entry.updates}×`}
          </div>
        </div>
        <div style={{ textAlign: "right" }}>
          <div style={{ color: C.text, fontWeight: 800, fontSize: 15 }}>₹{fmt(entry.price, 0)}</div>
          <div style={{ color: entry.chgPct >= 0 ? C.green : C.red, fontSize: 11, fontWeight: 700 }}>
            {entry.chgPct >= 0 ? "+" : ""}{entry.chgPct}%
          </div>
        </div>
      </div>

      {outcome && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, background: `${resultClr}12`, borderRadius: 8, padding: "7px 10px", marginBottom: 8 }}>
          <span style={{ color: C.muted, fontSize: 11 }}>
            {outcome.status === "target" && "Target hit"}
            {outcome.status === "stop" && "Stopped out"}
            {outcome.status === "expired" && "Expired (no target/stop)"}
            {outcome.status === "pending" && "Tracking live"}
          </span>
          <span style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <span style={{ color: C.muted, fontSize: 10 }}>peak {outcome.mfePct >= 0 ? "+" : ""}{outcome.mfePct}% / dd {outcome.maePct}%</span>
            <span style={{ color: resultClr, fontSize: 13, fontWeight: 800 }}>{outcome.resultPct >= 0 ? "+" : ""}{outcome.resultPct}%</span>
          </span>
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6, marginBottom: 8 }}>
        {[
          { l: "Entry", v: entry.entry },
          { l: "Target", v: entry.target },
          { l: "Stop", v: entry.stopLoss },
          { l: "R:R", v: entry.rr ? `1:${entry.rr}` : "—" },
        ].map(({ l, v }) => (
          <div key={l} style={{ background: C.dim, borderRadius: 6, padding: "6px 8px" }}>
            <div style={{ color: C.muted, fontSize: 9, textTransform: "uppercase" }}>{l}</div>
            <div style={{ color: C.text, fontSize: 11, fontWeight: 700 }}>{v != null ? (l === "R:R" ? v : `₹${fmt(v, 0)}`) : "—"}</div>
          </div>
        ))}
      </div>

      <div style={{ color: C.muted, fontSize: 11, marginBottom: 8 }}>
        Score · Buy {entry.scores.buyW} vs Sell {entry.scores.sellW} (margin {entry.scores.margin >= 0 ? "+" : ""}{entry.scores.margin})
      </div>

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{ width: "100%", padding: 8, borderRadius: 8, background: C.dim, border: `1px solid ${C.border}`, color: C.muted, fontSize: 11, fontWeight: 700, cursor: "pointer" }}
      >
        {open ? "Hide details" : "Show signal metadata"}
      </button>

      {open && (
        <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px solid ${C.dim}` }}>
          {entry.technical && (
            <div style={{ marginBottom: 10 }}>
              <div style={{ color: C.muted, fontSize: 10, fontWeight: 700, textTransform: "uppercase", marginBottom: 6 }}>Technical snapshot</div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 11 }}>
                <div style={{ color: C.text }}>RSI: {entry.technical.rsi?.toFixed?.(1) ?? entry.technical.rsi ?? "—"}</div>
                <div style={{ color: C.text }}>MACD hist: {entry.technical.macdHist?.toFixed?.(2) ?? entry.technical.macdHist ?? "—"}</div>
                <div style={{ color: C.text }}>EMA20: ₹{fmt(entry.technical.ema20, 0)}</div>
                <div style={{ color: C.text }}>EMA50: ₹{fmt(entry.technical.ema50, 0)}</div>
                <div style={{ color: C.text }}>Support: ₹{fmt(entry.technical.support, 0)}</div>
                <div style={{ color: C.text }}>Resistance: ₹{fmt(entry.technical.resistance, 0)}</div>
                <div style={{ color: C.text, gridColumn: "1 / -1" }}>Liquidity: {entry.technical.liquidity ?? "—"} ({Math.round((entry.technical.liquidityRatio ?? 1) * 100)}% avg vol)</div>
              </div>
            </div>
          )}
          {entry.factors?.length > 0 && (
            <div>
              <div style={{ color: C.muted, fontSize: 10, fontWeight: 700, textTransform: "uppercase", marginBottom: 4 }}>Signal factors</div>
              {entry.factors.map((f, i) => <SignalFactorRow key={i} factor={f} C={C} />)}
            </div>
          )}
          {entry.marketStatus && (
            <div style={{ color: C.muted, fontSize: 11, marginTop: 8 }}>
              Market: {entry.marketStatus.label} · {entry.marketStatus.detail}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function FinalCallHeader({ label, confidence, action, C }) {
  const clr = action === "BUY" ? C.green : action === "SELL" ? C.red : C.yellow;
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 12 }}>
      <div style={{
        background: clr,
        color: action === "HOLD" || action === "WAIT" ? C.text : "#000",
        fontWeight: 900,
        fontSize: 18,
        padding: "10px 18px",
        borderRadius: 10,
        letterSpacing: 0.5,
        boxShadow: `0 0 20px ${clr}44`,
      }}>
        {label}
      </div>
      <div style={{
        textAlign: "center",
        background: `${clr}18`,
        border: `2px solid ${clr}`,
        borderRadius: 12,
        padding: "8px 14px",
        minWidth: 88,
      }}>
        <div style={{ color: C.muted, fontSize: 9, fontWeight: 700, textTransform: "uppercase", marginBottom: 2 }}>Confidence</div>
        <div style={{ color: clr, fontWeight: 900, fontSize: 22, lineHeight: 1 }}>{confidence}%</div>
      </div>
    </div>
  );
}

function TradeLevelsRow({ entry, target, stopLoss, rr, action, decimals, C }) {
  if (action === "HOLD" || action === "WAIT" || !target) {
    return (
      <p style={{ color: C.muted, fontSize: 11, margin: "0 0 12px", fontStyle: "italic" }}>
        No entry levels — wait for a clear BUY or SELL signal.
      </p>
    );
  }
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 6, marginBottom: 12 }}>
      {[
        { l: "Entry", v: fmt(entry, decimals), c: C.blue },
        { l: "Target", v: fmt(target, decimals), c: C.green },
        { l: "Stop Loss", v: fmt(stopLoss, decimals), c: C.red },
        { l: "R:R", v: rr ? `1:${rr}` : "—", c: C.yellow },
      ].map((x) => (
        <div key={x.l} style={{ background: C.dim, borderRadius: 8, padding: "8px 4px", textAlign: "center" }}>
          <div style={{ color: C.muted, fontSize: 9, marginBottom: 3, textTransform: "uppercase" }}>{x.l}</div>
          <div style={{ color: x.c, fontWeight: 800, fontSize: 11 }}>{x.v}</div>
        </div>
      ))}
    </div>
  );
}

function AskEASection({ eaKey, instrument, mode, finalCall, priceData, eaState, onAskEA, C }) {
  const state = eaState?.[eaKey] || {};
  if (!finalCall || finalCall.action === "WAIT") return null;

  const cp = priceData?.cur ?? 0;
  const chgPct = priceData?.prev ? +(((cp - priceData.prev) / priceData.prev) * 100).toFixed(2) : 0;
  const isHighConfBuy = finalCall.action === "BUY" && (finalCall.confidence ?? 0) >= 55;

  return (
    <div style={{ marginBottom: 10 }}>
      <button
        type="button"
        onClick={() => onAskEA(eaKey, { instrument, mode, price: { cur: cp, chgPct }, finalCall })}
        disabled={state.loading}
        style={{
          width: "100%",
          padding: "10px 14px",
          borderRadius: 8,
          background: state.loading ? C.dim : isHighConfBuy ? `${C.blue}28` : `${C.blue}14`,
          border: `1px solid ${C.blue}77`,
          color: C.blue,
          fontSize: 12,
          fontWeight: 800,
          cursor: state.loading ? "wait" : "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
        }}
      >
        <MessageCircle size={14} />
        {state.loading ? "Asking EA…" : "Ask EA — get AI second opinion"}
      </button>
      {(state.text || state.error) && (
        <div style={{
          marginTop: 8,
          background: `${C.blue}10`,
          border: `1px solid ${state.error ? C.red : C.blue}44`,
          borderRadius: 10,
          padding: 12,
        }}>
          <div style={{ color: C.blue, fontSize: 10, fontWeight: 800, marginBottom: 6, textTransform: "uppercase" }}>EA opinion</div>
          <p style={{ color: state.error ? C.red : C.text, fontSize: 12, lineHeight: 1.55, margin: 0, whiteSpace: "pre-wrap" }}>
            {state.error ? `⚠️ ${state.error}` : state.text}
          </p>
        </div>
      )}
    </div>
  );
}

function SwingStatusCard({ name, call, priceData, decimals = 2, badge = "Swing", onOpenDetail, C, S }) {
  const action = call?.action || "WAIT";
  const clr = action === "BUY" ? C.green : action === "SELL" ? C.red : C.yellow;
  const cp = priceData?.cur ?? 0;
  const chg = priceData?.prev ? +(cp - priceData.prev).toFixed(2) : 0;
  const pct = priceData?.prev ? +((chg / priceData.prev) * 100).toFixed(2) : 0;
  const reason = call?.factors?.[0]?.reason || null;
  return (
    <div onClick={onOpenDetail} style={{ ...S.card, borderColor: `${clr}44`, padding: 12, marginBottom: 10, cursor: onOpenDetail ? "pointer" : "default" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ color: C.text, fontWeight: 800, fontSize: 15 }}>{name}</span>
            <span style={{ fontSize: 9, fontWeight: 800, padding: "2px 6px", borderRadius: 4, background: `${C.blue}22`, color: C.blue }}>{badge}</span>
          </div>
          <div style={{ color: C.muted, fontSize: 11, marginTop: 3 }}>
            ₹{fmt(cp, decimals)} · today {pct >= 0 ? "+" : ""}{pct}%
          </div>
        </div>
        <div style={{ textAlign: "right", flexShrink: 0 }}>
          <span style={{ background: clr, color: action === "HOLD" || action === "WAIT" ? C.text : "#000", fontSize: 11, fontWeight: 800, padding: "3px 10px", borderRadius: 5 }}>
            {call?.label || "Analyzing…"}
          </span>
          {call?.confidence != null && <div style={{ color: clr, fontWeight: 900, fontSize: 13, marginTop: 4 }}>{call.confidence}%</div>}
        </div>
      </div>
      {reason && <p style={{ color: C.muted, fontSize: 11, margin: "8px 0 0", lineHeight: 1.4 }}>{reason}</p>}
    </div>
  );
}

function PortfolioSuggestionCard({ item, onSelect, C, S }) {
  const clr = item.action === "BUY" ? C.green : item.action === "SELL" ? C.red : C.yellow;
  const decimals = item.name === "NIFTY" ? 0 : 2;
  return (
    <div onClick={onSelect} style={{ ...S.card, borderColor: `${clr}44`, padding: 12, marginBottom: 10, cursor: onSelect ? "pointer" : "default" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ color: C.text, fontWeight: 800, fontSize: 15 }}>{item.name}</span>
            <span style={{ fontSize: 9, fontWeight: 800, padding: "2px 6px", borderRadius: 4, background: `${C.blue}28`, color: C.blue }}>{item.mode}</span>
          </div>
          {item.price != null && (
            <div style={{ color: C.muted, fontSize: 11, marginTop: 3 }}>
              ₹{fmt(item.price, decimals)} · today {item.dayPct >= 0 ? "+" : ""}{item.dayPct}%
            </div>
          )}
        </div>
        <div style={{ textAlign: "right", flexShrink: 0 }}>
          <span style={{ background: clr, color: item.action === "HOLD" || item.action === "WAIT" ? C.text : "#000", fontSize: 10, fontWeight: 800, padding: "3px 8px", borderRadius: 4 }}>
            {item.label}
          </span>
          <div style={{ color: clr, fontWeight: 900, fontSize: 13, marginTop: 4 }}>{item.confidence}%</div>
        </div>
      </div>
      <p style={{ color: C.text, fontSize: 12, lineHeight: 1.45, margin: 0 }}>{item.reason}</p>
      {item.newsHeadline && (
        <p style={{ color: C.muted, fontSize: 11, margin: "8px 0 0", lineHeight: 1.4 }}>
          📰 {item.newsHeadline}
        </p>
      )}
      {onSelect && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 2, color: C.blue, fontSize: 11, fontWeight: 700, marginTop: 8 }}>
          Chart, technicals & fundamentals <ChevronRight size={13} />
        </div>
      )}
    </div>
  );
}

// Plain English for one call, shown inside the suggestion card rather than as a
// box of its own.
//
// This used to reconcile a swing call against a positional one. Two cards on the
// same stock disagreed about as often as they agreed, neither matched the list
// row -- which showed the positional call -- and the reader was left to arbitrate
// between three verdicts the app could not choose between itself.
function callSummary(call) {
  if (!call) return null;
  const strong = (call.confidence || 0) >= 75;
  if (call.action === "BUY") {
    return strong
      ? { text: "Indicators, fundamentals and recent news line up on the buy side.", tone: "green" }
      : { text: "Leaning buy, but not emphatically — worth sizing accordingly.", tone: "blue" };
  }
  if (call.action === "SELL") {
    return strong
      ? { text: "Weak on the numbers and on the tape — consider trimming or staying out.", tone: "red" }
      : { text: "Leaning sell, though the case is not a strong one.", tone: "yellow" };
  }
  return { text: "No clear edge either way right now. Waiting costs nothing.", tone: "muted" };
}

function HorizonCallCard({ title, subtitle, call, note, noteColor, priceData, eaKey, symbol, mode, decimals = 2, eaState, onAskEA, C }) {
  if (!call) {
    return (
      <div style={{ background: C.dim, borderRadius: 12, padding: 14, marginBottom: 10, textAlign: "center", color: C.muted, fontSize: 12 }}>
        {title} — loading…
      </div>
    );
  }
  const clr = call.action === "BUY" ? C.green : call.action === "SELL" ? C.red : C.yellow;
  return (
    <div style={{ background: C.card, border: `1px solid ${clr}44`, borderRadius: 12, padding: 14, marginBottom: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10 }}>
        <div>
          <div style={{ color: C.text, fontWeight: 800, fontSize: 14 }}>{title}</div>
          <div style={{ color: C.muted, fontSize: 10 }}>{subtitle}</div>
        </div>
        {call.fundamentalScore != null && (
          <span style={{ fontSize: 9, fontWeight: 800, padding: "3px 8px", borderRadius: 5, background: call.fundamentalScore >= 1 ? `${C.green}22` : call.fundamentalScore <= -1 ? `${C.red}22` : `${C.muted}22`, color: call.fundamentalScore >= 1 ? C.green : call.fundamentalScore <= -1 ? C.red : C.muted }}>
            Fundamentals {call.fundamentalScore > 0 ? "+" : ""}{call.fundamentalScore}
          </span>
        )}
      </div>
      <FinalCallHeader label={call.label} confidence={call.confidence} action={call.action} C={C} />
      {note && (
        <p style={{ color: C.text, fontSize: 12, lineHeight: 1.5, margin: "0 0 10px", paddingLeft: 8, borderLeft: `2px solid ${noteColor || C.muted}` }}>
          {note}
        </p>
      )}
      <TradeLevelsRow entry={call.entry} target={call.target} stopLoss={call.stopLoss} rr={call.rr} action={call.action} decimals={decimals} C={C} />
      {call.factors?.length > 0 && (
        <div style={{ borderTop: `1px solid ${C.dim}`, paddingTop: 8, marginBottom: 4 }}>
          {call.factors.slice(0, 4).map((f, i) => <SignalFactorRow key={i} factor={f} C={C} />)}
        </div>
      )}
      <AskEASection
        eaKey={eaKey}
        instrument={symbol}
        mode={mode}
        finalCall={call}
        priceData={priceData}
        eaState={eaState}
        onAskEA={onAskEA}
        C={C}
      />
    </div>
  );
}

// Directional bias for the day: one call before the open, one after.
//
// Deliberately not a HorizonCallCard. That card carries entry, target, stop and
// "Ask EA", and this has none of those on purpose — measured across 2,676
// sessions the bias does not predict direction (-0.032% a day acting on the
// pre-open call, -0.005% over the scalp window against a 0.025% round trip),
// so anything that invites a trade off it would be misleading. It reads the
// tape; it does not call it.
function TrendPanel({ preOpen, postOpen, marketOpen, C }) {
  const live = marketOpen ? postOpen : null;
  const call = live || preOpen;
  if (!call) return null;

  const clr = call.action === "UP" ? C.green : call.action === "DOWN" ? C.red : C.yellow;
  const arrow = call.action === "UP" ? "▲" : call.action === "DOWN" ? "▼" : "•";
  const total = (call.up || 0) + (call.down || 0) + (call.flat || 0);

  return (
    <div style={{ background: C.card, border: `1px solid ${clr}44`, borderRadius: 12, padding: 14, marginBottom: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10 }}>
        <div>
          <div style={{ color: C.text, fontWeight: 800, fontSize: 14 }}>Trend</div>
          <div style={{ color: C.muted, fontSize: 10 }}>
            {live ? "Since the open" : "Before the open"} · {call.note}
          </div>
        </div>
        <span style={{ fontSize: 9, fontWeight: 800, padding: "3px 8px", borderRadius: 5, background: `${C.muted}22`, color: C.muted }}>
          {live ? "LIVE" : "PRE-OPEN"}
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
        <span style={{ color: clr, fontSize: 22, fontWeight: 900 }}>{arrow}</span>
        <div style={{ minWidth: 0 }}>
          <div style={{ color: clr, fontSize: 16, fontWeight: 800 }}>{call.label}</div>
          {/* "Agreement", not confidence. Measured over nine years this number
              does not sort outcomes -- the 70+ bucket hits 51.1% -- so calling
              it confidence would imply a calibration it does not have. */}
          <div style={{ color: C.muted, fontSize: 10 }}>
            {call.confidence}% factor agreement · {call.up}↑ {call.down}↓ {call.flat}– of {total}
          </div>
        </div>
      </div>

      {call.factors?.length > 0 && (
        <div style={{ borderTop: `1px solid ${C.dim}`, paddingTop: 8 }}>
          {call.factors.slice(0, 6).map((f, i) => (
            <SignalFactorRow
              key={i}
              factor={{ type: f.t === "UP" ? "BUY" : f.t === "DOWN" ? "SELL" : "HOLD", name: f.n, reason: f.v }}
              C={C}
            />
          ))}
        </div>
      )}

      <div style={{ color: C.muted, fontSize: 10, lineHeight: 1.5, paddingTop: 8 }}>
        Context only. Tested over 2,676 sessions this bias does not predict
        direction well enough to trade on its own — it is here to describe the
        tape, not to call it.
      </div>
    </div>
  );
}

// Shown only inside the index detail view (not Home). The scalp card above is
// the one tradeable call; this breaks the same vote into four families so you
// can see which kind of edge is talking when they disagree.
function StrategyPanel({ result, blended, source, C }) {
  const rows = result?.strategies || [];
  const [showWorkflow, setShowWorkflow] = useState(false);
  const [openKey, setOpenKey] = useState(null);

  if (!rows.length) return null;

  const live = rows.filter((r) => r.available);
  const buy = live.filter((r) => r.action === "BUY").length;
  const sell = live.filter((r) => r.action === "SELL").length;
  const conflict = buy > 0 && sell > 0;

  const metaByKey = Object.fromEntries(STRATEGIES.map((m) => [m.key, m]));

  return (
    <div style={{ background: C.card, border: `1px solid ${C.dim}`, borderRadius: 12, padding: 12, marginBottom: 10 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <div style={{ color: C.text, fontWeight: 800, fontSize: 13 }}>Strategy breakdown</div>
          <button
            type="button"
            onClick={() => setShowWorkflow((v) => !v)}
            aria-label="How the strategy breakdown works"
            aria-expanded={showWorkflow}
            style={{ background: "none", border: "none", padding: 2, cursor: "pointer", color: C.muted, display: "flex", flexShrink: 0 }}
          >
            <Info size={14} />
          </button>
        </div>
        <div style={{ color: conflict ? C.yellow : C.muted, fontSize: 10, fontWeight: 700, textAlign: "right" }}>
          {conflict
            ? `split — ${buy} buy, ${sell} sell`
            : `${buy || sell || live.length} of ${live.length} ${buy ? "buying" : sell ? "selling" : "neutral"}`}
        </div>
      </div>

      {showWorkflow && (
        <div style={{ color: C.muted, fontSize: 11, lineHeight: 1.55, background: C.dim, borderRadius: 8, padding: 10, marginBottom: 10 }}>
          <div style={{ color: C.text, fontWeight: 700, marginBottom: 6 }}>How this works</div>
          <p style={{ margin: "0 0 8px" }}>
            The scalp call above blends every indicator into one BUY/SELL/HOLD. Here the same math runs four times — once per family — on its own subset only.
          </p>
          <p style={{ margin: "0 0 8px" }}>
            Tap <Info size={11} style={{ display: "inline", verticalAlign: "middle" }} /> on a row to see which indicators it uses and what is voting right now.
          </p>
          <p style={{ margin: 0 }}>
            The % is <strong style={{ color: C.text }}>factor agreement</strong>, not win probability — it reads higher when a strategy has fewer factors. Only the blended call above uses the VIX gate and learned filter.
          </p>
        </div>
      )}

      {rows.map((r) => {
        const clr = r.action === "BUY" ? C.green : r.action === "SELL" ? C.red : C.muted;
        const meta = metaByKey[r.key];
        const expanded = openKey === r.key;

        return (
          <div key={r.key} style={{ borderTop: `1px solid ${C.dim}`, paddingTop: 6, marginTop: 2 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 0" }}>
              <div style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 4 }}>
                <div style={{ color: C.text, fontSize: 12, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {r.name}
                </div>
                <button
                  type="button"
                  onClick={() => setOpenKey(expanded ? null : r.key)}
                  aria-label={`About ${r.name}`}
                  aria-expanded={expanded}
                  style={{
                    background: expanded ? `${C.blue}22` : "none",
                    border: "none",
                    padding: 3,
                    borderRadius: 4,
                    cursor: "pointer",
                    color: expanded ? C.blue : C.muted,
                    display: "flex",
                    flexShrink: 0,
                  }}
                >
                  <Info size={13} />
                </button>
              </div>
              {r.available ? (
                <>
                  <span style={{ background: `${clr}22`, color: clr, fontSize: 9, fontWeight: 800, padding: "2px 7px", borderRadius: 4, minWidth: 38, textAlign: "center" }}>
                    {r.action}
                  </span>
                  <span style={{ color: clr, fontSize: 13, fontWeight: 900, minWidth: 38, textAlign: "right" }}>
                    {r.confidence}%
                  </span>
                </>
              ) : (
                <span style={{ color: C.muted, fontSize: 10, fontWeight: 700 }}>no signal yet</span>
              )}
            </div>

            {expanded && meta && (
              <div style={{ fontSize: 11, lineHeight: 1.5, padding: "6px 0 8px 2px" }}>
                <div style={{ color: C.muted, fontSize: 10, fontWeight: 700, textTransform: "uppercase", marginBottom: 4 }}>Indicators</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 }}>
                  {(meta.indicators || []).map((label) => (
                    <span key={label} style={{ background: C.dim, color: C.text, fontSize: 10, fontWeight: 600, padding: "3px 8px", borderRadius: 4 }}>
                      {label}
                    </span>
                  ))}
                </div>
                <div style={{ color: C.muted, fontSize: 10, fontWeight: 700, textTransform: "uppercase", marginBottom: 4 }}>Logic</div>
                <p style={{ color: C.muted, margin: "0 0 8px" }}>{meta.howItWorks}</p>
                {r.available && r.factors?.length > 0 ? (
                  <>
                    <div style={{ color: C.muted, fontSize: 10, fontWeight: 700, textTransform: "uppercase", marginBottom: 4 }}>Voting now</div>
                    {r.factors.map((f, i) => (
                      <SignalFactorRow key={i} factor={f} C={C} />
                    ))}
                  </>
                ) : r.available ? (
                  <p style={{ color: C.muted, margin: 0, fontSize: 11 }}>No factors active on this bar.</p>
                ) : (
                  <p style={{ color: C.muted, margin: 0, fontSize: 11 }}>
                    Waiting for session data — e.g. VWAP and opening range need today&apos;s bars.
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })}

      <div style={{ color: C.muted, fontSize: 10, lineHeight: 1.5, borderTop: `1px solid ${C.dim}`, paddingTop: 8, marginTop: 4 }}>
        For reading the tape only. Tradeable call:{" "}
        <strong style={{ color: C.text }}>
          {blended?.label || blended?.action || "—"} {blended?.confidence != null ? `${blended.confidence}%` : ""}
        </strong>
        {source === "engine" ? "" : " · computed locally (engine offline)"}
      </div>
    </div>
  );
}

// The EMA 9 / VWAP cross, shown inside the index view because it is the setup
// people ask about most — and shown with its measurement attached, because
// `engine/backtest/vwap_cross.py` replayed it over every archived session that
// carries volume and it returns -3.71 index points a trade before costs and
// -9.71 after, at a 25.4% win rate, with neither year positive.
//
// So this is deliberately not a HorizonCallCard: no "Ask EA", no confidence
// percentage, and the reward:risk verdict is given equal billing to the
// direction. On the measured sample that test refuses 66% of crosses, and a
// panel that printed BUY CE without it would be showing the losing half of the
// rule and calling it a signal.
function VwapCrossPanel({ signal, C }) {
  const [showWorkflow, setShowWorkflow] = useState(false);
  if (!signal) return null;

  // No volume, no VWAP. Index feeds frequently carry none, and the honest
  // answer is to say the line cannot be computed rather than to average
  // closes into something VWAP-shaped.
  if (!signal.available) {
    return (
      <div style={{ background: C.card, border: `1px solid ${C.dim}`, borderRadius: 12, padding: 12, marginBottom: 10 }}>
        <div style={{ color: C.text, fontWeight: 800, fontSize: 13, marginBottom: 4 }}>EMA 9 × VWAP</div>
        <div style={{ color: C.muted, fontSize: 11, lineHeight: 1.5 }}>
          {signal.label === "NO VWAP"
            ? "This feed reports no volume for today, and VWAP is a volume-weighted average — so there is no line to cross. Averaging closes instead would draw a “VWAP” identical to price."
            : signal.reason || "Waiting for bars."}
        </div>
      </div>
    );
  }

  const bullish = signal.bias === "long";
  const biasClr = bullish ? C.green : C.red;
  const gatePasses = signal.gate?.passes;
  // The cross colour, but only when one actually fired on the last bar. A
  // standing bias is not a signal and must not be dressed as one.
  const clr = signal.fresh ? (signal.action === "BUY" ? C.green : C.red) : C.muted;
  const lv = signal.levels;

  return (
    <div style={{ background: C.card, border: `1px solid ${signal.fresh ? `${clr}44` : C.dim}`, borderRadius: 12, padding: 12, marginBottom: 10 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <div style={{ color: C.text, fontWeight: 800, fontSize: 13 }}>EMA 9 × VWAP</div>
          <button
            type="button"
            onClick={() => setShowWorkflow((v) => !v)}
            aria-label="How the EMA 9 / VWAP cross works"
            aria-expanded={showWorkflow}
            style={{ background: "none", border: "none", padding: 2, cursor: "pointer", color: C.muted, display: "flex", flexShrink: 0 }}
          >
            <Info size={14} />
          </button>
        </div>
        <span style={{ fontSize: 9, fontWeight: 800, padding: "3px 8px", borderRadius: 5, background: `${C.muted}22`, color: C.muted }}>
          {signal.crossesToday} {signal.crossesToday === 1 ? "CROSS" : "CROSSES"} TODAY
        </span>
      </div>

      {showWorkflow && (
        <div style={{ color: C.muted, fontSize: 11, lineHeight: 1.55, background: C.dim, borderRadius: 8, padding: 10, marginBottom: 10 }}>
          <div style={{ color: C.text, fontWeight: 700, marginBottom: 6 }}>How this works</div>
          <p style={{ margin: "0 0 8px" }}>
            EMA 9 crossing above session VWAP is read as bullish (buy a call), crossing below as bearish (buy a put). Target the nearest support or resistance; stop at ₹800 on one lot, which is about {lv?.stopPts} index points at an at-the-money delta of 0.52.
          </p>
          <p style={{ margin: "0 0 8px" }}>
            The cross is read on a <strong style={{ color: C.text }}>completed</strong> bar. The last bar here ({signal.lastBarTime}) may still be printing, so a fresh cross can un-fire before the bar closes.
          </p>
          <p style={{ margin: 0 }}>
            Replayed over every archived session with volume this rule loses <strong style={{ color: C.text }}>9.71 points a trade</strong> after costs, and its reward:risk test refuses 66% of crosses because the nearest level sits closer than the stop. That test is the <em>R:R</em> row below.
          </p>
        </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
        <span style={{ color: clr, fontSize: 22, fontWeight: 900 }}>
          {signal.fresh ? (signal.action === "BUY" ? "▲" : "▼") : "•"}
        </span>
        <div style={{ minWidth: 0 }}>
          <div style={{ color: clr, fontSize: 16, fontWeight: 800 }}>{signal.label}</div>
          <div style={{ color: C.muted, fontSize: 10 }}>
            EMA {signal.ema} {bullish ? "above" : "below"} VWAP {signal.vwap} by {Math.abs(signal.gapPts)} pts
            {signal.lastCross ? ` · last cross ${signal.lastCross.time}` : " · no cross yet today"}
          </div>
        </div>
      </div>

      {/* Direction and permission, side by side. The whole finding of the
          backtest is that these disagree most of the time. */}
      <div style={{ borderTop: `1px solid ${C.dim}`, paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span style={{ color: C.muted, fontSize: 11 }}>Bias</span>
          <span style={{ color: biasClr, fontSize: 11, fontWeight: 700 }}>
            {bullish ? "bullish — EMA above VWAP" : "bearish — EMA below VWAP"}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span style={{ color: C.muted, fontSize: 11 }}>R:R</span>
          <span style={{ color: gatePasses ? C.green : C.yellow, fontSize: 11, fontWeight: 700, textAlign: "right" }}>
            {gatePasses ? "clears" : "refused"} · {signal.gate?.reason}
          </span>
        </div>
        {lv && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", paddingTop: 2 }}>
            {[
              { l: "Entry", v: lv.entry },
              { l: "Target", v: lv.target },
              { l: "Stop", v: lv.stop },
              { l: "R:R", v: lv.rr != null ? `${lv.rr}:1` : "—" },
            ].map((f) => (
              <div key={f.l} style={{ flex: "1 1 60px", background: C.dim, borderRadius: 6, padding: "5px 7px" }}>
                <div style={{ color: C.muted, fontSize: 9, fontWeight: 700, textTransform: "uppercase" }}>{f.l}</div>
                <div style={{ color: C.text, fontSize: 12, fontWeight: 700 }}>{f.v}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div style={{ color: C.muted, fontSize: 10, lineHeight: 1.5, borderTop: `1px solid ${C.dim}`, paddingTop: 8, marginTop: 8 }}>
        Context only, and a measured loser: replayed over 246 sessions this rule
        returns <strong style={{ color: C.text }}>−9.71 points a trade</strong> after
        costs at a 25.4% win rate, positive in neither year. It is here so you can
        see the cross the chart is making, not to trade off it.
      </div>
    </div>
  );
}

function StockDetailModal({ stock, news = [], sett, macroCalls, strategySplits, eaState, onAskEA, onRefreshInstrument, onClose, C, S }) {
  const sym = (stock?.name || "").toUpperCase();
  const dataSym = SYMBOL_MAP[sym] || sym;
  // The two index scalps share this view: intraday chart, one scalp call, and
  // no swing or long-term card. GOLD and SILVER are macro but not scalped.
  const isScalpIndex = sym === "NIFTY" || sym === "SENSEX";
  const isMacro = isScalpIndex || sym === "GOLD" || sym === "SILVER";
  const dec = isScalpIndex ? 0 : 2;
  const minScalpPts = MIN_SCALP_POINTS[sym] ?? NIFTY_MIN_PASS_POINTS;
  const [quote, setQuote] = useState(null);
  const [fund, setFund] = useState(null);
  const [candlesByTf, setCandlesByTf] = useState({});
  const [chartTf, setChartTf] = useState(sym === "NIFTY" ? "5m" : "1d");
  const [loading, setLoading] = useState(true);
  const [showSummary, setShowSummary] = useState(false);
  const [chartType, setChartType] = useState("candle");
  // VWAP and a fast EMA are what an intraday chart is read against; everything
  // else is opt-in, because five overlays at once is a chart nobody can read.
  const [chartOv, setChartOv] = useState({ ema: true, vwap: true, st: false, bb: false, fvg: false, smc: false, cross: false });
  const [chartBusy, setChartBusy] = useState(false);

  const TIMEFRAMES = [
    { tf: "1m", label: "1m" },
    { tf: "5m", label: "5m" },
    { tf: "15m", label: "15m" },
    { tf: "1h", label: "1h" },
    { tf: "1d", label: "1D" },
  ];

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setQuote(null);
    setFund(null);
    setCandlesByTf({});
    (async () => {
      const tfA = isScalpIndex ? "5m" : "1h";
      const [q, f, cA, d1] = await Promise.all([
        fetchStockQuote(dataSym),
        fetchStockFundamentals(dataSym),
        fetchStockCandles(dataSym, tfA),
        fetchStockCandles(dataSym, "1d"),
      ]);
      if (cancelled) return;
      setQuote(q);
      setFund(f);
      setCandlesByTf({ [tfA]: cA || [], "1d": d1 || [] });
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [dataSym, isScalpIndex]);

  useEffect(() => {
    if (candlesByTf[chartTf]) return;
    let cancelled = false;
    (async () => {
      const c = await fetchStockCandles(dataSym, chartTf);
      if (!cancelled) setCandlesByTf((p) => ({ ...p, [chartTf]: c || [] }));
    })();
    return () => { cancelled = true; };
  }, [chartTf, dataSym, candlesByTf]);

  // Refreshes this chart and the call beside it, and nothing else in the app.
  const refreshChart = useCallback(async () => {
    setChartBusy(true);
    try {
      const [c, q] = await Promise.all([
        fetchStockCandles(dataSym, chartTf),
        fetchStockQuote(dataSym),
        isMacro ? onRefreshInstrument?.(sym) : Promise.resolve(),
      ]);
      if (c?.length) setCandlesByTf((p) => ({ ...p, [chartTf]: c }));
      if (q) setQuote(q);
    } finally {
      setChartBusy(false);
    }
  }, [dataSym, chartTf, isMacro, onRefreshInstrument, sym]);

  const analysisByTf = useMemo(() => {
    const out = {};
    for (const [k, c] of Object.entries(candlesByTf)) out[k] = c?.length ? analyzeFromCandles(c) : null;
    return out;
  }, [candlesByTf]);

  const price = quote?.current ?? stock?.cur ?? fund?.keyStats?.price ?? 0;
  const prev = quote?.previousClose ?? fund?.keyStats?.previousClose ?? stock?.buy ?? price;
  const chg = +(price - prev).toFixed(2);
  const chgPct = prev ? +((chg / prev) * 100).toFixed(2) : 0;
  const isUp = chg >= 0;
  const priceData = { cur: price, prev };

  const stockNews = useMemo(
    () => news.filter((n) => newsMentions(n, sym)).slice(0, 6),
    [news, sym]
  );

  // NIFTY = scalping only. Use the app-computed (gated) scalp call so Home and this
  // view always agree.
  const scalpCall = isScalpIndex ? (macroCalls?.[sym] ?? null) : null;
  const sessionStats = isScalpIndex ? (analysisByTf["5m"]?.session ?? null) : null;
  // Read off the 5-minute series regardless of which timeframe the chart is
  // showing, because that is the series the rule was measured on. Reading it
  // off a 1-hour chart would be a different strategy wearing the same numbers.
  const crossSignal = useMemo(
    () => (isScalpIndex && candlesByTf["5m"]?.length ? vwapCrossSignal(candlesByTf["5m"]) : null),
    [isScalpIndex, candlesByTf]
  );
  // Handed down rather than recomputed here, so this view and Home cannot show
  // the same instrument a different split.
  const scalpSplit = isScalpIndex ? (strategySplits?.[sym] ?? null) : null;

  // One call per instrument, and deliberately the same one the card you tapped
  // to get here was showing: the positional call for a stock, which is what the
  // portfolio row and the Home list both use, and the swing call for GOLD and
  // SILVER, which is the card Home renders for them.
  const stockCall = useMemo(() => {
    if (isScalpIndex) return null;
    if (isMacro) return macroCalls?.[`${sym}_swing`] ?? null;
    const a = analysisByTf["1d"];
    if (!a || !price) return null;
    return getPortfolioSuggestion({ stock, analysis: a, newsItems: stockNews, quote: { current: price, changePercent: chgPct }, fundamentals: fund?.fundamentals, settings: sett, mode: "longterm" });
  }, [isScalpIndex, isMacro, macroCalls, sym, analysisByTf, price, chgPct, stock, stockNews, fund, sett]);

  const summary = isScalpIndex ? null : callSummary(stockCall);
  const summaryClr = summary ? { green: C.green, blue: C.blue, yellow: C.yellow, red: C.red, muted: C.muted }[summary.tone] : C.muted;

  const chartCandles = candlesByTf[chartTf] || [];
  // Overlay only. The setup it draws was replayed over nine years and loses
  // money after costs, so it informs the eye and nothing else.
  const smcMarks = useMemo(
    () => (chartOv.smc ? annotateStructure(chartCandles, { minSweepPts: 2 }) : null),
    [chartOv.smc, chartCandles]
  );
  // Computed against the displayed series, not the 5-minute one the panel
  // reads, because the marker positions are indices into these candles. On a
  // daily chart there is no session VWAP and this comes back empty.
  const chartCrosses = useMemo(
    () => (chartOv.cross && chartCandles.length
      ? vwapCrossSignal(chartCandles).crosses
      : null),
    [chartOv.cross, chartCandles]
  );
  const chartAnalysis = analysisByTf[chartTf];
  const overlays = chartAnalysis ? {
    ema9: chartCandles.length ? calcEMA(chartCandles.map((c) => c.c), 9).at(-1) : null,
    vwap: chartAnalysis.session?.vwap ?? null,
    support: chartAnalysis.sr?.support,
    resistance: chartAnalysis.sr?.resistance,
    price,
    priceUp: isUp,
  } : null;

  const ks = fund?.keyStats || {};
  const f = fund?.fundamentals || null;
  const range52 = (ks.fiftyTwoWeekHigh && ks.fiftyTwoWeekLow && ks.fiftyTwoWeekHigh > ks.fiftyTwoWeekLow)
    ? Math.min(100, Math.max(0, ((price - ks.fiftyTwoWeekLow) / (ks.fiftyTwoWeekHigh - ks.fiftyTwoWeekLow)) * 100))
    : null;

  const compact = (n) => {
    if (n == null || isNaN(n)) return "—";
    const a = Math.abs(n);
    if (a >= 1e7) return (n / 1e7).toFixed(2) + " Cr";
    if (a >= 1e5) return (n / 1e5).toFixed(2) + " L";
    if (a >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  };
  const crore = (n) => (n == null ? "—" : `₹${(n / 1e7).toLocaleString("en-IN", { maximumFractionDigits: 0 })} Cr`);

  const statBox = (label, value, valueColor) => (
    <div style={{ background: C.dim, borderRadius: 8, padding: "8px 10px" }}>
      <div style={{ color: C.muted, fontSize: 9, textTransform: "uppercase", marginBottom: 2 }}>{label}</div>
      <div style={{ color: valueColor || C.text, fontSize: 12, fontWeight: 700 }}>{value}</div>
    </div>
  );

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 210, display: "flex", flexDirection: "column", background: C.bg, backgroundImage: C.bgGrad }}>
      <div style={{ ...glassStyle(C), borderTop: "none", borderLeft: "none", borderRight: "none", padding: "12px 16px", paddingTop: "max(12px, env(safe-area-inset-top))", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, position: "sticky", top: 0, zIndex: 5 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ color: C.text, fontWeight: 900, fontSize: 18 }}>{sym}</span>
            <span style={{ color: isUp ? C.green : C.red, fontSize: 12, fontWeight: 700 }}>
              {isUp ? <ArrowUp size={11} style={{ verticalAlign: "middle" }} /> : <ArrowDown size={11} style={{ verticalAlign: "middle" }} />}
              {" "}₹{fmt(price, dec)} ({chgPct >= 0 ? "+" : ""}{chgPct}%)
            </span>
          </div>
          <div style={{ color: C.muted, fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {fund?.name || "Loading…"}{fund?.exchange ? ` · ${fund.exchange}` : ""}
          </div>
        </div>
        <button onClick={onClose} aria-label="Close" style={{ background: C.dim, border: "none", color: C.muted, cursor: "pointer", borderRadius: 8, padding: 6, flexShrink: 0 }}><X size={18} /></button>
      </div>

      <div style={{ flex: 1, overflowY: "auto", padding: "12px 16px max(24px, env(safe-area-inset-bottom))" }}>
        {isScalpIndex ? (
          <>
            <HorizonCallCard
              title="Scalping"
              subtitle={scalpCall?.source === "engine"
                ? "5-min chart · intraday · the paper trader's own call"
                : `5-min chart · intraday · engine offline, v1 call · targets a ≥${minScalpPts}-pt move`}
              call={scalpCall}
              priceData={priceData}
              eaKey={`DETAIL_${sym}_scalp`}
              symbol={sym}
              mode="scalp"
              decimals={dec}
              eaState={eaState}
              onAskEA={onAskEA}
              C={C}
            />
            {scalpCall?.gatedReason && (
              <div style={{ ...S.card, marginTop: -2, marginBottom: 10, color: C.muted, fontSize: 12, lineHeight: 1.5 }}>
                {scalpCall.gatedReason}
              </div>
            )}
            <StrategyPanel
              result={scalpSplit?.result}
              source={scalpSplit?.source}
              blended={scalpCall}
              C={C}
            />
            <VwapCrossPanel signal={crossSignal} C={C} />
            {sessionStats && (
              <div style={{ ...S.card }}>
                <div style={{ color: C.muted, fontSize: 10, fontWeight: 700, textTransform: "uppercase", marginBottom: 8 }}>Intraday levels</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
                  <div style={{ background: C.dim, borderRadius: 8, padding: "8px 10px" }}>
                    <div style={{ color: C.muted, fontSize: 9, textTransform: "uppercase" }}>VWAP</div>
                    <div style={{ color: price >= sessionStats.vwap ? C.green : C.red, fontSize: 13, fontWeight: 800 }}>₹{fmt(sessionStats.vwap, dec)}</div>
                    <div style={{ color: C.muted, fontSize: 9 }}>{price >= sessionStats.vwap ? "above · long bias" : "below · short bias"}</div>
                  </div>
                  <div style={{ background: C.dim, borderRadius: 8, padding: "8px 10px" }}>
                    <div style={{ color: C.muted, fontSize: 9, textTransform: "uppercase" }}>Open high (15m)</div>
                    <div style={{ color: C.text, fontSize: 13, fontWeight: 800 }}>₹{fmt(sessionStats.orHigh, dec)}</div>
                  </div>
                  <div style={{ background: C.dim, borderRadius: 8, padding: "8px 10px" }}>
                    <div style={{ color: C.muted, fontSize: 9, textTransform: "uppercase" }}>Open low (15m)</div>
                    <div style={{ color: C.text, fontSize: 13, fontWeight: 800 }}>₹{fmt(sessionStats.orLow, dec)}</div>
                  </div>
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <HorizonCallCard
              title="Suggestion"
              subtitle={isMacro
                ? "Swing · days to a few weeks"
                : "Weeks to months · fundamentals-weighted · same call as your list"}
              call={stockCall}
              note={summary?.text}
              noteColor={summaryClr}
              priceData={priceData}
              eaKey={`DETAIL_${sym}_call`}
              symbol={sym}
              mode={isMacro ? "swing" : "longterm"}
              decimals={dec}
              eaState={eaState}
              onAskEA={onAskEA}
              C={C}
            />
            <p style={{ color: C.muted, fontSize: 10, margin: "-4px 2px 12px" }}>
              Based on live chart indicators, fundamentals and recent news. Not investment advice.
            </p>
          </>
        )}

        <div style={{ ...S.card }}>
          <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
              {TIMEFRAMES.map((h) => (
                <button key={h.tf} type="button" onClick={() => setChartTf(h.tf)} style={{ padding: "6px 12px", borderRadius: 8, background: chartTf === h.tf ? C.green : C.dim, color: chartTf === h.tf ? "#000" : C.muted, border: `1px solid ${C.border}`, fontSize: 11, cursor: "pointer", fontWeight: 700 }}>
                  {h.label}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <button
                type="button" onClick={refreshChart} disabled={chartBusy} aria-label="Refresh chart"
                title="Refresh this chart and its call"
                style={{
                  display: "flex", alignItems: "center", gap: 5, padding: "5px 10px", borderRadius: 8,
                  background: C.dim, border: `1px solid ${C.border}`, color: chartBusy ? C.muted : C.text,
                  fontSize: 10, fontWeight: 700, cursor: chartBusy ? "default" : "pointer",
                }}
              >
                <RefreshCw size={11} style={chartBusy ? { animation: "saSpin 1s linear infinite" } : undefined} />
                {chartBusy ? "Refreshing" : "Refresh"}
              </button>
              <div style={{ display: "flex", gap: 3, background: C.dim, borderRadius: 8, padding: 3 }}>
                {[{ k: "candle", l: "Candle" }, { k: "line", l: "Line" }, { k: "area", l: "Area" }].map((t) => (
                  <button key={t.k} type="button" onClick={() => setChartType(t.k)} style={{ padding: "5px 9px", borderRadius: 6, background: chartType === t.k ? C.blue : "transparent", color: chartType === t.k ? "#fff" : C.muted, border: "none", fontSize: 10, cursor: "pointer", fontWeight: 700 }}>
                    {t.l}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
            {[{ k: "ema", l: "EMA 9" }, { k: "vwap", l: "VWAP" }, { k: "cross", l: "Crosses" }, { k: "st", l: "Supertrend" }, { k: "bb", l: "Bollinger" }, { k: "fvg", l: "FVG" }, { k: "smc", l: "Structure" }].map((o) => (
              <button
                key={o.k}
                type="button"
                onClick={() => setChartOv((p) => ({ ...p, [o.k]: !p[o.k] }))}
                style={{
                  padding: "4px 10px", borderRadius: 999, fontSize: 10, fontWeight: 700, cursor: "pointer",
                  background: chartOv[o.k] ? `${C.blue}22` : "transparent",
                  border: `1px solid ${chartOv[o.k] ? `${C.blue}77` : C.border}`,
                  color: chartOv[o.k] ? C.blue : C.muted,
                }}
              >
                {o.l}
              </button>
            ))}
          </div>

          {chartCandles.length > 0 ? (
            <>
              <PriceChart
                candles={chartCandles}
                view={chartTf === "1d" ? 90 : 120}
                height={300}
                C={C}
                overlays={overlays}
                decimals={dec}
                chartType={chartType}
                showEMA={chartOv.ema}
                showVWAP={chartOv.vwap}
                showST={chartOv.st}
                showBB={chartOv.bb}
                showFVG={chartOv.fvg}
                fvgs={chartAnalysis?.fvg?.zones}
                showSMC={chartOv.smc}
                smc={smcMarks}
                showCross={chartOv.cross}
                crosses={chartCrosses}
                sym={sym}
              />
              <div style={{ color: C.muted, fontSize: 9.5, marginTop: 6 }}>
                Scroll to zoom · drag to pan
              </div>
              <ChartLegend overlays={overlays} decimals={dec} C={C} />
            </>
          ) : (
            <div style={{ height: 180, display: "flex", alignItems: "center", justifyContent: "center", color: C.muted, fontSize: 12 }}>
              {loading ? "Loading chart…" : "Chart data unavailable"}
            </div>
          )}
        </div>

        <div style={{ ...S.card }}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 10 }}>Key stats</div>
          {range52 != null && (
            <div style={{ marginBottom: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: C.muted, marginBottom: 4 }}>
                <span>52W low ₹{fmt(ks.fiftyTwoWeekLow, dec)}</span>
                <span>52W high ₹{fmt(ks.fiftyTwoWeekHigh, dec)}</span>
              </div>
              <div style={{ position: "relative", height: 6, borderRadius: 3, background: C.dim }}>
                <div style={{ position: "absolute", top: -3, left: `calc(${range52}% - 6px)`, width: 12, height: 12, borderRadius: "50%", background: C.blue, border: `2px solid ${C.bg}` }} />
              </div>
              <div style={{ textAlign: "center", color: C.muted, fontSize: 10, marginTop: 4 }}>Currently {range52.toFixed(0)}% of 52-week range</div>
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
            {statBox("Day range", ks.dayLow && ks.dayHigh ? `₹${fmt(ks.dayLow, dec)}–${fmt(ks.dayHigh, dec)}` : "—")}
            {statBox("Volume", compact(ks.volume))}
            {statBox("Prev close", ks.previousClose != null ? `₹${fmt(ks.previousClose, dec)}` : "—")}
            {statBox("50-day avg", ks.fiftyDayAverage != null ? `₹${fmt(ks.fiftyDayAverage, dec)}` : "—", ks.fiftyDayAverage && price >= ks.fiftyDayAverage ? C.green : C.red)}
            {statBox("200-day avg", ks.twoHundredDayAverage != null ? `₹${fmt(ks.twoHundredDayAverage, dec)}` : "—", ks.twoHundredDayAverage && price >= ks.twoHundredDayAverage ? C.green : C.red)}
            {statBox("Market cap", f?.marketCap ? crore(f.marketCap) : "—")}
          </div>
        </div>

        <div style={{ ...S.card }}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 10 }}>Fundamentals</div>
          {f ? (
            <>
              {(f.sector || f.industry) && (
                <div style={{ color: C.muted, fontSize: 11, marginBottom: 10 }}>
                  {[f.sector, f.industry].filter(Boolean).join(" · ")}
                </div>
              )}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
                {statBox("P/E (TTM)", f.trailingPE != null ? f.trailingPE.toFixed(1) : "—")}
                {statBox("Fwd P/E", f.forwardPE != null ? f.forwardPE.toFixed(1) : "—")}
                {statBox("EPS (TTM)", f.trailingEps != null ? `₹${fmt(f.trailingEps)}` : "—")}
                {statBox("P/B", f.priceToBook != null ? f.priceToBook.toFixed(2) : "—")}
                {statBox("Div yield", f.dividendYield != null ? `${f.dividendYield}%` : "—")}
                {statBox("Beta", f.beta != null ? f.beta.toFixed(2) : "—")}
                {statBox("ROE", f.returnOnEquity != null ? `${f.returnOnEquity}%` : "—", f.returnOnEquity >= 15 ? C.green : undefined)}
                {statBox("Profit margin", f.profitMargins != null ? `${f.profitMargins}%` : "—", f.profitMargins >= 0 ? C.green : C.red)}
                {statBox("Rev growth", f.revenueGrowth != null ? `${f.revenueGrowth}%` : "—", f.revenueGrowth >= 0 ? C.green : C.red)}
                {statBox("Debt/Equity", f.debtToEquity != null ? f.debtToEquity.toFixed(0) : "—")}
                {statBox("PEG", f.pegRatio != null ? f.pegRatio.toFixed(2) : "—")}
                {statBox("Analysts", f.numberOfAnalystOpinions != null ? String(f.numberOfAnalystOpinions) : "—")}
              </div>

              {(f.targetMeanPrice != null || f.recommendationKey) && (
                <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: C.dim }}>
                  {f.recommendationKey && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: f.targetMeanPrice != null ? 6 : 0 }}>
                      <span style={{ color: C.muted, fontSize: 11 }}>Analyst rating</span>
                      <span style={{ color: /buy/.test(f.recommendationKey) ? C.green : /sell|underperform/.test(f.recommendationKey) ? C.red : C.yellow, fontSize: 12, fontWeight: 800, textTransform: "uppercase" }}>
                        {f.recommendationKey.replace(/_/g, " ")}
                      </span>
                    </div>
                  )}
                  {f.targetMeanPrice != null && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ color: C.muted, fontSize: 11 }}>Avg target</span>
                      <span style={{ color: C.text, fontSize: 12, fontWeight: 700 }}>
                        ₹{fmt(f.targetMeanPrice)}{price ? <span style={{ color: f.targetMeanPrice >= price ? C.green : C.red }}> ({f.targetMeanPrice >= price ? "+" : ""}{(((f.targetMeanPrice - price) / price) * 100).toFixed(1)}%)</span> : null}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {f.summary && (
                <div style={{ marginTop: 12 }}>
                  <p style={{ color: C.muted, fontSize: 12, lineHeight: 1.55, margin: 0, maxHeight: showSummary ? "none" : 62, overflow: "hidden" }}>{f.summary}</p>
                  <button type="button" onClick={() => setShowSummary((v) => !v)} style={{ marginTop: 6, background: "none", border: "none", color: C.blue, fontSize: 11, fontWeight: 700, cursor: "pointer", padding: 0 }}>
                    {showSummary ? "Show less" : "Read more"}
                  </button>
                </div>
              )}
            </>
          ) : (
            <div style={{ color: C.muted, fontSize: 12, lineHeight: 1.5 }}>
              {loading ? "Loading fundamentals…" : "Detailed fundamentals aren't available for this symbol right now. Key stats above and the technical view still apply."}
            </div>
          )}
        </div>

        <div style={{ ...S.card }}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Technical indicators · {TIMEFRAMES.find((h) => h.tf === chartTf)?.label}</div>
          {chartAnalysis ? (
            <ChartIndicatorPanels analysis={chartAnalysis} instCandles={chartCandles} sett={sett} C={C} S={S} />
          ) : (
            <div style={{ color: C.muted, fontSize: 12 }}>{loading ? "Loading indicators…" : "Indicators unavailable"}</div>
          )}
        </div>

        <div style={{ ...S.card, marginBottom: 0 }}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Latest news</div>
          {stockNews.length ? (
            stockNews.map((n) => (
              <div key={n.id} style={{ padding: "8px 0", borderBottom: `1px solid ${C.dim}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 2 }}>
                  <span style={{ color: n.sentiment === "positive" ? C.green : n.sentiment === "negative" ? C.red : C.yellow, fontSize: 9, fontWeight: 700, textTransform: "uppercase" }}>{n.sentiment || "neutral"}</span>
                  <span style={{ color: C.muted, fontSize: 10 }}>{n.time}</span>
                </div>
                <p style={{ color: C.text, fontSize: 12, lineHeight: 1.45, margin: 0 }}>{n.headline}</p>
              </div>
            ))
          ) : (
            <div style={{ color: C.muted, fontSize: 12 }}>No recent news for {sym}.</div>
          )}
        </div>
      </div>
    </div>
  );
}

function StockPredictionRow({ entry, C, S }) {
  const clr = entry.action === "BUY" ? C.green : C.red;
  const o = entry.outcome;
  const resultClr = o ? (o.resultPct > 0 ? C.green : o.resultPct < 0 ? C.red : C.muted) : C.muted;
  return (
    <div style={{ ...S.card, borderColor: `${clr}33`, padding: 12, marginBottom: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, marginBottom: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 3 }}>
            <span style={{ color: C.text, fontWeight: 800, fontSize: 14 }}>{entry.symbol}</span>
            <span style={{ background: clr, color: "#000", fontSize: 9, fontWeight: 800, padding: "2px 7px", borderRadius: 4 }}>{entry.action}</span>
            <OutcomeBadge outcome={o} C={C} />
            <span style={{ color: C.text, fontSize: 11, fontWeight: 700 }}>{entry.confidence}%</span>
          </div>
          <div style={{ color: C.muted, fontSize: 10 }}>
            {entry.date} · {entry.firstTime && entry.firstTime !== entry.time ? `${entry.firstTime}–${entry.time}` : entry.time}
          </div>
        </div>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, fontSize: 11, marginBottom: o ? 8 : 0 }}>
        <span style={{ color: C.muted }}>Entry <b style={{ color: C.blue }}>₹{fmt(entry.entry)}</b></span>
        <span style={{ color: C.muted }}>Target <b style={{ color: C.green }}>₹{fmt(entry.target)}</b></span>
        <span style={{ color: C.muted }}>SL <b style={{ color: C.red }}>₹{fmt(entry.stopLoss)}</b></span>
      </div>
      {o && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, background: `${resultClr}12`, borderRadius: 8, padding: "6px 10px" }}>
          <span style={{ color: C.muted, fontSize: 11 }}>
            {o.status === "target" ? "Target hit" : o.status === "stop" ? "Stopped out" : o.status === "expired" ? "Expired" : "Tracking"} · peak {o.mfePct >= 0 ? "+" : ""}{o.mfePct}%
          </span>
          <span style={{ color: resultClr, fontSize: 13, fontWeight: 800 }}>{o.resultPct >= 0 ? "+" : ""}{o.resultPct}%</span>
        </div>
      )}
    </div>
  );
}

const LOG_OUTCOME = (e) => {
  const s = e.outcome?.status;
  if (s === "target") return "passed";
  if (s === "stop") return "failed";
  if (s === "expired") return "expired";
  return "active";
};

/**
 * Collapse repeat predictions for the same stock+direction into a single row.
 * A resolved outcome (target/stop) is kept over an expired/pending one; ties break
 * to the most recent. This removes the periodic re-logs of a still-open signal.
 */
function dedupePortfolioLog(log = []) {
  const rank = (e) => {
    const s = e.outcome?.status;
    if (s === "target" || s === "stop") return 3;
    if (s === "expired") return 2;
    return 1;
  };
  const byKey = new Map();
  for (const e of log) {
    const key = `${e.symbol}|${e.action}`;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, e); continue; }
    const better = rank(e) > rank(prev) || (rank(e) === rank(prev) && new Date(e.ts) > new Date(prev.ts));
    if (better) byKey.set(key, e);
  }
  return [...byKey.values()].sort((a, b) => new Date(b.ts) - new Date(a.ts));
}

function PortfolioLogView({ log = [], onClear, C, S }) {
  const [filter, setFilter] = useState("all");
  const entries = useMemo(() => dedupePortfolioLog(log), [log]);
  const stats = summarizeOutcomes(entries);
  const filtered = filter === "all" ? entries : entries.filter((e) => LOG_OUTCOME(e) === filter);

  const boxes = [
    { key: "passed", l: "Passed", v: stats.passed, c: C.green },
    { key: "failed", l: "Failed", v: stats.failed, c: C.red },
    { key: "active", l: "Active", v: stats.active, c: C.yellow },
    { key: "expired", l: "Expired", v: stats.expired, c: C.muted },
  ];

  return (
    <>
      <div style={{ ...S.card, marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <ScrollText size={15} color={C.green} />
          <span style={{ color: C.text, fontWeight: 800, fontSize: 14 }}>Stock prediction track record</span>
        </div>
        <p style={{ color: C.muted, fontSize: 11, lineHeight: 1.5, margin: "0 0 10px" }}>
          Every BUY/SELL the app issues for your stocks (≥{PORTFOLIO_LOG_MIN_CONFIDENCE}% confidence) is graded against the real price path — passed = target hit before the stop-loss.
        </p>
        {entries.length > 0 && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 10 }}>
              <span style={{ color: C.muted, fontSize: 12 }}>Win rate</span>
              <span style={{ color: stats.winRate == null ? C.muted : stats.winRate >= 50 ? C.green : C.red, fontWeight: 900, fontSize: 18 }}>{stats.winRate == null ? "—" : `${stats.winRate}%`}</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6 }}>
              {boxes.map((s) => {
                const on = filter === s.key;
                return (
                  <button
                    key={s.key}
                    type="button"
                    onClick={() => setFilter((f) => (f === s.key ? "all" : s.key))}
                    aria-pressed={on}
                    style={{
                      background: on ? `${s.c}22` : C.dim,
                      border: `1px solid ${on ? s.c : "transparent"}`,
                      borderRadius: 8, padding: "8px 4px", textAlign: "center", cursor: "pointer",
                    }}
                  >
                    <div style={{ color: s.c, fontWeight: 900, fontSize: 17 }}>{s.v}</div>
                    <div style={{ color: on ? s.c : C.muted, fontSize: 9, textTransform: "uppercase", fontWeight: 700 }}>{s.l}</div>
                  </button>
                );
              })}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10 }}>
              {filter === "all" ? (
                <span style={{ color: C.muted, fontSize: 10 }}>Tap a stat to filter trades</span>
              ) : (
                <button type="button" onClick={() => setFilter("all")} style={{ padding: "5px 10px", borderRadius: 6, background: C.dim, border: `1px solid ${C.border}`, color: C.text, fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
                  Show all
                </button>
              )}
              <button type="button" onClick={onClear} style={{ padding: "6px 10px", borderRadius: 6, background: `${C.red}18`, border: `1px solid ${C.red}44`, color: C.red, fontSize: 11, fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", gap: 4 }}><Trash2 size={12} /> Clear</button>
            </div>
          </>
        )}
      </div>
      {entries.length === 0 ? (
        <div style={{ ...S.card, textAlign: "center", color: C.muted, padding: 20 }}>
          No stock predictions logged yet. When a watchlist stock gets a strong BUY/SELL, it's tracked here automatically.
        </div>
      ) : filtered.length === 0 ? (
        <div style={{ ...S.card, textAlign: "center", color: C.muted, padding: 20 }}>
          No {filter} trades yet.
        </div>
      ) : (
        filtered.map((e) => <StockPredictionRow key={e.id} entry={e} C={C} S={S} />)
      )}
    </>
  );
}

function PortfolioTab({
  portfolio,
  suggestionItems,
  analysisSettled = false,
  analysedSymbols = {},
  portfolioFundamentals,
  portfolioSignalLog,
  onSelectStock,
  onAddSymbol,
  onRemoveStock,
  onClearLog,
  C,
  S,
}) {
  const [view, setView] = useState("stocks");
  const [query, setQuery] = useState("");
  const [sortMode, setSortMode] = useState("suggestion");
  const [sectorFilter, setSectorFilter] = useState("all");
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [addError, setAddError] = useState(null);
  const inputRef = useRef(null);

  const heldSymbols = portfolio.map((s) => s.name);
  const q = query.trim().toUpperCase();

  const suggByName = useMemo(() => {
    const m = {};
    for (const it of suggestionItems) m[it.name.toUpperCase()] = it;
    return m;
  }, [suggestionItems]);

  const orderByName = useMemo(() => {
    const m = {};
    suggestionItems.forEach((it, i) => { m[it.name.toUpperCase()] = i; });
    return m;
  }, [suggestionItems]);

  const sectorOf = (s) => resolveSector({
    symbol: s.name,
    fundamentalsSector: portfolioFundamentals?.[s.name.toUpperCase()]?.sector,
    storedSector: s.sector,
  });

  // Why a row has no recommendation. A suggestion is withheld when there is no
  // daily analysis behind it, and that happens for good reasons — a thinly
  // traded fund has barely any daily bars — so the row has to distinguish
  // waiting from not being analysable at all.
  const pendingNote = (s) => {
    if (!analysisSettled) return "Analyzing…";
    if (!analysedSymbols[s.name.toUpperCase()]) return "No daily history to analyse yet";
    return "Not enough signal for a call";
  };

  const addMatches = q ? filterStockSuggestions(query, heldSymbols) : [];
  const alreadyHeld = q && heldSymbols.some((h) => h.toUpperCase() === q);

  // Companies, funds and mutual funds are three different things with three
  // different readouts, so they are split at the source rather than filtered
  // per-render. A fund has no sector, P/E or earnings growth; showing it beside
  // stocks under a "Sector" heading was most of why this tab read as noise.
  const holdings = useMemo(() => dedupePortfolio(portfolio), [portfolio]);
  const stockList = useMemo(
    () => holdings.filter((s) => s.type !== "mf" && !isETF(s.name)),
    [holdings]
  );
  const etfList = useMemo(
    () => holdings.filter((s) => s.type !== "mf" && isETF(s.name)),
    [holdings]
  );
  const mfEntries = useMemo(() => holdings.filter((s) => s.type === "mf"), [holdings]);

  const sectors = useMemo(
    () => sortSectors([...new Set(stockList.map(sectorOf))]),
    [stockList, portfolioFundamentals]
  );

  // A filter for a sector nothing is in any more strands the list behind an
  // empty state whose only escape, the chip row, has already unmounted.
  useEffect(() => {
    if (sectorFilter !== "all" && !sectors.includes(sectorFilter)) setSectorFilter("all");
  }, [sectors, sectorFilter]);

  const matchesQuery = (s) => !q || s.name.toUpperCase().includes(q);

  // Strongest conviction first, and stable while the data arrives. Rows still
  // being analysed sort last instead of interleaving, so the order stops
  // reshuffling under the reader as each fetch lands.
  const byConviction = (a, b) => {
    const ai = orderByName[a.name.toUpperCase()] ?? Infinity;
    const bi = orderByName[b.name.toUpperCase()] ?? Infinity;
    if (ai !== bi) return ai - bi;
    return a.name.localeCompare(b.name);
  };

  // Sector is a filter and nothing else. It was also a third sort mode, which
  // grouped the list under sector headings — two controls for one idea, and the
  // grouped one silently cost the reader the ordering the tab exists to show,
  // since headings can only be kept in order by breaking "strongest first"
  // across the portfolio. The chip row answers the same question without
  // reordering anything.
  const sectorMatch = (s) => sectorFilter === "all" || sectorOf(s) === sectorFilter;

  const visible = useMemo(() => {
    const list = stockList.filter((s) => matchesQuery(s) && sectorMatch(s));
    const cmp = sortMode === "az" ? (a, b) => a.name.localeCompare(b.name) : byConviction;
    return [...list].sort(cmp);
  }, [stockList, q, sortMode, sectorFilter, orderByName, portfolioFundamentals]);

  // Which of the two filters emptied the list. Blaming the sector was wrong
  // whenever a search was also running: the message named a sector the reader
  // had not touched since typing, and the way out of it was the chip they could
  // already see rather than the box they were typing in.
  const emptyReason = useMemo(() => {
    if (stockList.length === 0) {
      return { text: "No stocks yet. Search one above and tap Add." };
    }
    if (q && !stockList.some(matchesQuery)) {
      return { text: `Nothing matches "${q}". Tap Add to start following it.` };
    }
    if (q) {
      return { text: `"${q}" is not in ${sectorFilter}.`, clear: true };
    }
    return { text: `Nothing in ${sectorFilter} right now.`, clear: true };
  }, [stockList, q, sectorFilter]);

  const visibleEtfs = useMemo(
    () => [...etfList.filter(matchesQuery)].sort(byConviction),
    [etfList, q, orderByName]
  );
  const visibleMfs = useMemo(() => mfEntries.filter(matchesQuery), [mfEntries, q]);

  const submit = (sym) => {
    const problem = onAddSymbol(sym);
    setAddError(problem || null);
    if (!problem) {
      setQuery("");
      setSuggestOpen(false);
      // Land on the section the new row is actually in, so an add is never
      // invisible because it went to a tab you were not looking at.
      setView(isETF(sym) ? "etfs" : "stocks");
    }
  };

  const addTyped = () => { if (q && !alreadyHeld) submit(q); };
  const pick = (sym) => { submit(sym); inputRef.current?.focus(); };

  const renderRow = (s) => {
    const it = suggByName[s.name.toUpperCase()];
    const action = it?.action;
    const clr = action === "BUY" ? C.green : action === "SELL" ? C.red : C.yellow;
    // "Unsectored" is the absence of an answer, so it is drawn as one. Given
    // the same solid badge as a real sector it reads like a classification, and
    // a reader has no way to tell the rows nothing is known about from the rows
    // that genuinely sit outside the eleven.
    const sector = sectorOf(s);
    const known = sector !== UNKNOWN_SECTOR;
    return (
      <div key={s.id} style={{ ...S.card, borderColor: it ? `${clr}35` : C.border, padding: 12, marginBottom: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
          <div onClick={() => onSelectStock(s)} style={{ minWidth: 0, cursor: "pointer", flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={{ color: C.text, fontWeight: 800, fontSize: 15 }}>{s.name}</span>
              <span style={{ fontSize: 9, color: C.muted, background: known ? C.dim : "transparent", border: known ? "1px solid transparent" : `1px dashed ${C.border}`, borderRadius: 4, padding: "2px 6px" }}>{sector}</span>
              <ChevronRight size={14} color={C.muted} />
            </div>
            {it ? (
              <div style={{ marginTop: 5, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span style={{ background: clr, color: action === "HOLD" || action === "WAIT" ? C.text : "#000", fontSize: 10, fontWeight: 800, padding: "2px 8px", borderRadius: 4 }}>{it.label}</span>
                <span style={{ color: clr, fontWeight: 800, fontSize: 12 }}>{it.confidence}%</span>
                <span style={{ color: C.muted, fontSize: 11 }}>· {it.reason}</span>
              </div>
            ) : (
              <div style={{ color: C.muted, fontSize: 11, marginTop: 5 }}>{pendingNote(s)}</div>
            )}
          </div>
          <button type="button" onClick={() => onRemoveStock(s.id)} aria-label={`Remove ${s.name}`} style={{ padding: 6, borderRadius: 6, background: `${C.red}18`, border: "none", cursor: "pointer", flexShrink: 0 }}>
            <Trash2 size={14} color={C.red} />
          </button>
        </div>
      </div>
    );
  };

  const WHY_NO_FAIR_VALUE = {
    "index-unavailable": "no index feed",
    "no-spot-feed": "needs a metal price",
    "underlying-shut": "underlying market closed",
    "not-applicable": "fixed face value",
  };

  const renderEtfRow = (s) => {
    const sym = s.name.toUpperCase();
    const meta = etfMeta(sym) || {};
    const it = suggByName[sym];
    const action = it?.action;
    const clr = action === "BUY" ? C.green : action === "SELL" ? C.red : C.yellow;
    // Stated rather than left blank. A fund with no fair value and a fund
    // trading exactly at fair value look identical in an empty cell, and they
    // are opposite pieces of information.
    const fair = meta.tracks
      ? `vs ${meta.tracks}`
      : WHY_NO_FAIR_VALUE[meta.why] || "not priced";
    return (
      <div key={s.id} style={{ ...S.card, borderColor: it ? `${clr}35` : C.border, padding: 12, marginBottom: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
          <div onClick={() => onSelectStock(s)} style={{ minWidth: 0, cursor: "pointer", flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={{ color: C.text, fontWeight: 800, fontSize: 15 }}>{sym}</span>
              <span style={{ fontSize: 9, color: C.muted, background: C.dim, borderRadius: 4, padding: "2px 6px" }}>{meta.label || "Fund"}</span>
              <span style={{ fontSize: 9, color: meta.tracks ? C.blue : C.muted, background: meta.tracks ? `${C.blue}18` : C.dim, borderRadius: 4, padding: "2px 6px" }}>{fair}</span>
              <ChevronRight size={14} color={C.muted} />
            </div>
            {it ? (
              <div style={{ marginTop: 5, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span style={{ background: clr, color: action === "HOLD" || action === "WAIT" ? C.text : "#000", fontSize: 10, fontWeight: 800, padding: "2px 8px", borderRadius: 4 }}>{it.label}</span>
                <span style={{ color: clr, fontWeight: 800, fontSize: 12 }}>{it.confidence}%</span>
                <span style={{ color: C.muted, fontSize: 11 }}>· {it.reason}</span>
              </div>
            ) : (
              <div style={{ color: C.muted, fontSize: 11, marginTop: 5 }}>{pendingNote(s)}</div>
            )}
          </div>
          <button type="button" onClick={() => onRemoveStock(s.id)} aria-label={`Remove ${sym}`} style={{ padding: 6, borderRadius: 6, background: `${C.red}18`, border: "none", cursor: "pointer", flexShrink: 0 }}>
            <Trash2 size={14} color={C.red} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div style={{ padding: "0 14px 90px", position: "relative" }}>
      <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
        {[
          { id: "stocks", l: "Stocks" },
          { id: "etfs", l: "ETFs" },
          { id: "log", l: "Track record" },
        ].map((o) => (
          <button key={o.id} type="button" onClick={() => setView(o.id)} style={{ flex: 1, padding: "9px 8px", borderRadius: 8, background: view === o.id ? C.green : C.card, color: view === o.id ? "#000" : C.muted, border: `1px solid ${C.border}`, fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{o.l}</button>
        ))}
      </div>

      {view === "log" ? (
        <PortfolioLogView log={portfolioSignalLog} onClear={onClearLog} C={C} S={S} />
      ) : (
      <>
      <div style={{ position: "relative", marginBottom: 10 }}>
        <div style={{ display: "flex", gap: 6 }}>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => { setQuery(e.target.value.toUpperCase()); setSuggestOpen(true); setAddError(null); }}
            onFocus={() => setSuggestOpen(true)}
            onBlur={() => setTimeout(() => setSuggestOpen(false), 150)}
            onKeyDown={(e) => { if (e.key === "Enter") addTyped(); }}
            placeholder={view === "etfs" ? "Search or add a fund (e.g. NIFTYBEES)" : "Search or add a stock (e.g. RELIANCE)"}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            style={{ flex: 1, padding: 11, borderRadius: 10, background: C.dim, border: `1px solid ${C.border}`, color: C.text, fontSize: 16, outline: "none" }}
          />
          <button type="button" onClick={addTyped} disabled={!q || alreadyHeld} style={{ padding: "0 14px", borderRadius: 10, background: !q || alreadyHeld ? C.dim : C.green, color: !q || alreadyHeld ? C.muted : "#000", fontWeight: 800, border: "none", cursor: !q || alreadyHeld ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 4 }}>
            <Plus size={16} /> Add
          </button>
        </div>
        {suggestOpen && q && addMatches.length > 0 && (
          <div style={{ position: "absolute", left: 0, right: 0, top: 50, zIndex: 20, background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, maxHeight: 220, overflowY: "auto", boxShadow: `0 8px 24px ${C.bg}88` }}>
            {addMatches.map((sym) => (
              <button key={sym} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(sym)} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%", textAlign: "left", padding: "10px 12px", background: "transparent", border: "none", borderBottom: `1px solid ${C.dim}`, color: C.text, fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
                <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {sym}
                  {isETF(sym) && (
                    <span style={{ fontSize: 9, fontWeight: 700, color: C.blue, background: `${C.blue}18`, borderRadius: 4, padding: "2px 6px" }}>
                      ETF · {etfMeta(sym)?.label}
                    </span>
                  )}
                </span>
                <span style={{ color: C.green, fontSize: 11, fontWeight: 700 }}>+ Add</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {addError && (
        <div style={{ ...S.card, borderColor: `${C.yellow}55`, color: C.text, fontSize: 12, lineHeight: 1.5, padding: 10, marginBottom: 10 }}>
          {addError}
        </div>
      )}

      {view === "stocks" ? (
        <>
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            {[{ id: "suggestion", l: "Strongest first" }, { id: "az", l: "A–Z" }].map((o) => (
              <button key={o.id} type="button" onClick={() => setSortMode(o.id)} style={{ flex: 1, padding: "8px 6px", borderRadius: 8, background: sortMode === o.id ? C.green : C.card, color: sortMode === o.id ? "#000" : C.muted, border: `1px solid ${C.border}`, fontSize: 11, fontWeight: 700, cursor: "pointer" }}>{o.l}</button>
            ))}
          </div>

          {sectors.length > 1 && (
            <div style={{ display: "flex", gap: 6, marginBottom: 12, overflowX: "auto", paddingBottom: 2 }}>
              {["all", ...sectors].map((sec) => {
                const active = sectorFilter === sec;
                return (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => setSectorFilter((cur) => (cur === sec ? "all" : sec))}
                    style={{
                      flexShrink: 0, padding: "6px 12px", borderRadius: 999, fontSize: 11, fontWeight: 700, cursor: "pointer",
                      background: active ? `${C.blue}22` : "transparent",
                      border: `1px solid ${active ? `${C.blue}88` : C.border}`,
                      color: active ? C.blue : C.muted, whiteSpace: "nowrap",
                    }}
                  >
                    {sec === "all" ? "All sectors" : sec}
                  </button>
                );
              })}
            </div>
          )}

          {visible.length === 0 ? (
            <div style={{ ...S.card, textAlign: "center", color: C.muted, padding: 20, fontSize: 12, lineHeight: 1.6 }}>
              {emptyReason.text}
              {emptyReason.clear && (
                <div style={{ marginTop: 10 }}>
                  <button type="button" onClick={() => setSectorFilter("all")} style={{ padding: "6px 12px", borderRadius: 6, background: C.dim, border: `1px solid ${C.border}`, color: C.text, fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
                    Show all sectors
                  </button>
                </div>
              )}
            </div>
          ) : (
            visible.map(renderRow)
          )}

          {visibleMfs.length > 0 && (
            <>
              <div style={{ color: C.muted, fontSize: 10, fontWeight: 800, textTransform: "uppercase", margin: "14px 2px 8px" }}>Mutual funds</div>
              {visibleMfs.map((s) => (
                <div key={s.id} style={{ ...S.card, borderColor: `${C.blue}33`, padding: 12, marginBottom: 8, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ color: C.text, fontWeight: 700, fontSize: 14 }}>{s.name}</span>
                  <button type="button" onClick={() => onRemoveStock(s.id)} aria-label={`Remove ${s.name}`} style={{ padding: 6, borderRadius: 6, background: `${C.red}18`, border: "none", cursor: "pointer" }}>
                    <Trash2 size={14} color={C.red} />
                  </button>
                </div>
              ))}
            </>
          )}

        </>
      ) : (
        <>
          {visibleEtfs.length === 0 ? (
            <div style={{ ...S.card, color: C.muted, padding: 18, fontSize: 12, lineHeight: 1.6 }}>
              {etfList.length === 0 ? (
                <>
                  No funds yet. Try <strong style={{ color: C.text }}>NIFTYBEES</strong>,{" "}
                  <strong style={{ color: C.text }}>GOLDBEES</strong> or{" "}
                  <strong style={{ color: C.text }}>BANKBEES</strong>.
                </>
              ) : (
                <>Nothing matches &quot;{q}&quot;.</>
              )}
            </div>
          ) : (
            visibleEtfs.map(renderEtfRow)
          )}

          <div style={{ ...S.card, marginTop: 10, color: C.muted, fontSize: 11, lineHeight: 1.6 }}>
            A fund tagged with an index can be priced against it, so a premium or
            discount is measurable. The rest cannot: gold and silver need a metal
            price, and funds on foreign indices trade while that market is shut,
            which makes any gap a measure of the time difference rather than of
            value.
          </div>
        </>
      )}
      </>
      )}
    </div>
  );
}

/* `MoveCard` lived here, and rendered three cards at the top of the News tab
 * explaining why NIFTY, gold and silver had moved. The explanation was built by
 * counting keywords in headlines — "surge" and "rally" scored positive, "fall"
 * and "miss" negative — and then picking a pre-written sentence to match the
 * total. It read like analysis and was arithmetic on words. The AI brief
 * answers the same question from live prices and web results, and says which,
 * so there is no longer a reason to guess. */

/**
 * Where a key is typed in, tested and forgotten again.
 *
 * Deliberately a module-level component rendered from the root rather than a
 * card inside the Settings tab. The tab bodies are arrow functions rebuilt on
 * every render, so React remounts that whole subtree each time the five-second
 * price poll lands — which a text input cannot survive, because it loses focus
 * and its half-typed contents with it.
 */
function AiKeysSheet({ keys, meta, shared, onSave, onClear, onClose, C, S }) {
  const [drafts, setDrafts] = useState({});
  const [remember, setRemember] = useState(() => {
    const out = {};
    for (const p of AI_PROVIDERS) out[p.id] = meta[p.id]?.remembered ?? true;
    return out;
  });
  const [tests, setTests] = useState({});

  const test = async (id) => {
    const candidate = (drafts[id] ?? "").trim() || keys[id] || "";
    setTests((t) => ({ ...t, [id]: { busy: true } }));
    try {
      const res = await fetch("/api/ai-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: id, key: candidate }),
      });
      const data = await res.json();
      setTests((t) => ({
        ...t,
        [id]: { busy: false, ok: data.ok, msg: data.ok ? (data.detail || "Key works") : (data.error || "Key rejected") },
      }));
    } catch {
      setTests((t) => ({ ...t, [id]: { busy: false, ok: false, msg: "Could not reach the server" } }));
    }
  };

  const save = (id) => {
    const value = (drafts[id] ?? "").trim();
    if (!value) return;
    onSave(id, value, remember[id]);
    setDrafts((d) => ({ ...d, [id]: "" }));
    setTests((t) => ({ ...t, [id]: { busy: false, ok: true, msg: "Saved" } }));
  };

  return (
    <div
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.72)", backdropFilter: "blur(4px)", WebkitBackdropFilter: "blur(4px)", zIndex: 220, display: "flex", alignItems: "flex-end", justifyContent: "center" }}
      onClick={onClose}
    >
      <div
        style={{ ...glassStyle(C), width: "100%", maxWidth: 520, maxHeight: "86vh", overflowY: "auto", borderRadius: "20px 20px 0 0", padding: "16px 16px calc(20px + env(safe-area-inset-bottom))" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div style={{ color: C.text, fontWeight: 800, fontSize: 16 }}>Assistant keys</div>
          <button onClick={onClose} aria-label="Close" style={{ background: C.dim, border: "none", color: C.muted, cursor: "pointer", borderRadius: 8, padding: 6 }}><X size={16} /></button>
        </div>

        <p style={{ color: C.muted, fontSize: 11, lineHeight: 1.55, margin: "0 0 14px" }}>
          {shared
            ? "This deployment shares its own key, so the assistant already works. A key you add here is used instead of it."
            : "The assistant needs a key of your own. It is kept on this device and sent only with your own questions — nobody else's."}
        </p>

        {AI_PROVIDERS.map((p) => {
          const held = keys[p.id];
          const state = tests[p.id];
          const draft = drafts[p.id] ?? "";
          const odd = draft.length > 8 && !p.looksRight(draft);
          return (
            <div key={p.id} style={{ ...S.card, marginBottom: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                  <span style={{ color: C.text, fontWeight: 800, fontSize: 14 }}>{p.label}</span>
                  <span style={{ color: C.muted, fontSize: 9, border: `1px solid ${C.dim}`, borderRadius: 999, padding: "1px 6px" }}>
                    {p.order === 1 ? "tried first" : "fallback"}
                  </span>
                </div>
                {held ? (
                  <span style={{ color: C.green, fontSize: 10, fontWeight: 700, whiteSpace: "nowrap" }}>
                    {maskKey(held)} · {meta[p.id]?.remembered ? "saved" : "this session"}
                  </span>
                ) : (
                  <span style={{ color: C.muted, fontSize: 10 }}>not set</span>
                )}
              </div>

              <div style={{ display: "flex", gap: 6, marginTop: 9 }}>
                <input
                  type="password"
                  value={draft}
                  onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                  placeholder={held ? "Replace key…" : `Paste ${p.label} key`}
                  autoComplete="off"
                  spellCheck={false}
                  style={{ flex: 1, minWidth: 0, background: C.dim, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 10px", color: C.text, fontSize: 16, fontFamily: "monospace" }}
                />
                <button
                  onClick={() => save(p.id)}
                  disabled={!draft.trim()}
                  style={{ background: draft.trim() ? C.green : C.dim, border: "none", borderRadius: 8, padding: "9px 13px", color: draft.trim() ? "#04240f" : C.muted, fontWeight: 700, fontSize: 12, cursor: draft.trim() ? "pointer" : "default" }}
                >
                  Save
                </button>
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 9 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, color: C.muted, fontSize: 11, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={remember[p.id]}
                    onChange={(e) => setRemember((r) => ({ ...r, [p.id]: e.target.checked }))}
                    style={{ accentColor: C.green }}
                  />
                  Remember on this device
                </label>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    onClick={() => test(p.id)}
                    disabled={state?.busy || (!draft.trim() && !held && !shared)}
                    style={{ background: C.dim, border: `1px solid ${C.border}`, borderRadius: 8, padding: "6px 11px", color: C.text, fontSize: 11, fontWeight: 700, cursor: "pointer" }}
                  >
                    {state?.busy ? "Testing…" : "Test"}
                  </button>
                  {held && (
                    <button
                      onClick={() => { onClear(p.id); setTests((t) => ({ ...t, [p.id]: undefined })); }}
                      style={{ background: "transparent", border: `1px solid ${C.red}55`, borderRadius: 8, padding: "6px 11px", color: C.red, fontSize: 11, fontWeight: 700, cursor: "pointer" }}
                    >
                      Forget
                    </button>
                  )}
                </div>
              </div>

              {odd && (
                <div style={{ color: C.yellow, fontSize: 10, marginTop: 7 }}>
                  {p.hint} — saving anyway, in case the format changed.
                </div>
              )}
              {state?.msg && (
                <div style={{ color: state.ok ? C.green : C.red, fontSize: 10, marginTop: 7, lineHeight: 1.45 }}>
                  {state.msg}
                </div>
              )}
              <div style={{ color: C.muted, fontSize: 10, marginTop: 7 }}>
                Free key from <a href={p.keyUrl} target="_blank" rel="noreferrer" style={{ color: C.blue }}>{p.keyUrlLabel}</a>
              </div>
            </div>
          );
        })}

        <p style={{ color: C.muted, fontSize: 10, lineHeight: 1.55, margin: "12px 2px 0" }}>
          A remembered key sits in this browser&apos;s storage, so anyone with the
          device can read it — the same footing as a saved password, and the
          reason &quot;this session&quot; exists. Keys are sent to Google or Groq only,
          never to a third party, and the chat also sends your holdings; see
          docs/assistant.md.
        </p>
      </div>
    </div>
  );
}

const INVEST_KEY = "scalpai-invest-v1";

function loadInvest() {
  try {
    const raw = typeof window !== "undefined" && localStorage.getItem(INVEST_KEY);
    const v = raw ? JSON.parse(raw) : null;
    return { holdings: v?.holdings || {}, cash: v?.cash || "" };
  } catch {
    return { holdings: {}, cash: "" };
  }
}

const inr = (v) => `₹${Math.round(v).toLocaleString("en-IN")}`;
const pctFmt = (v, d = 1) => `${(v * 100).toFixed(d)}%`;

/**
 * The diversified ETF allocation, the one strategy here that beat holding
 * NIFTY after costs (engine/README.md#positional-strategies). Holdings stay in
 * this browser; nothing is sent anywhere and no order is placed.
 */
function InvestTab({ C, S }) {
  const [state, setState] = useState(() => ({ holdings: {}, cash: "" }));
  const [prices, setPrices] = useState({});
  const [loading, setLoading] = useState(true);
  const [loadedAt, setLoadedAt] = useState(null);

  useEffect(() => { setState(loadInvest()); }, []);
  useEffect(() => {
    try { localStorage.setItem(INVEST_KEY, JSON.stringify(state)); } catch { /* private mode */ }
  }, [state]);

  const refresh = useCallback(async () => {
    setLoading(true);
    const quotes = await Promise.all(ALLOCATION.map((a) => fetchStockQuote(a.yahoo)));
    const next = {};
    ALLOCATION.forEach((a, i) => { if (quotes[i]?.current > 0) next[a.symbol] = quotes[i].current; });
    setPrices(next);
    setLoadedAt(new Date());
    setLoading(false);
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  const cash = Number(state.cash) || 0;
  const plan = useMemo(() => allocationPlan({ prices, holdings: state.holdings, cash }),
    [prices, state.holdings, cash]);
  const setUnits = (sym, v) => setState((s) => ({ ...s, holdings: { ...s.holdings, [sym]: v.replace(/[^0-9]/g, "") } }));
  const placed = plan.orders.filter((o) => o.side !== "HOLD");

  const input = { background: C.dim, border: `1px solid ${C.glassBorder}`, borderRadius: 10, color: C.text, padding: "7px 9px", width: "100%", fontSize: 14, boxSizing: "border-box" };
  const stat = (label, x, color) => (
    <div style={{ flex: 1, minWidth: 0 }}>
      <div style={{ color: C.muted, fontSize: 10, textTransform: "uppercase", letterSpacing: 0.5 }}>{label}</div>
      <div style={{ color, fontWeight: 800, fontSize: 15 }}>{pctFmt(x.cagr)} <span style={{ color: C.muted, fontWeight: 600, fontSize: 11 }}>a year</span></div>
      <div style={{ color: C.muted, fontSize: 11 }}>worst fall {pctFmt(x.maxDd, 0)}</div>
    </div>
  );

  return (
    <div style={{ padding: "0 16px", display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={S.card}>
        <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 4 }}>Four ETFs, equal weight</div>
        <div style={{ color: C.muted, fontSize: 12, lineHeight: 1.5, marginBottom: 10 }}>
          {ALLOCATION.map((a) => a.label).join(" · ")}. Rebalance only when one drifts more than {pctFmt(BAND, 0)} from {pctFmt(0.25, 0)}.
          No prediction is involved: the return comes from holding things that rarely fall together.
        </div>
        <div style={{ display: "flex", gap: 12 }}>
          {stat("This mix", BACKTEST.allocation, C.green)}
          {stat("NIFTYBEES alone", BACKTEST.niftybees, C.muted)}
        </div>
        <div style={{ color: C.muted, fontSize: 10, marginTop: 8 }}>
          Backtest since {BACKTEST.since}, after costs, measured {BACKTEST.measured}. Past mixes of gold, US tech and the rupee will not repeat exactly.
        </div>
      </div>

      <div style={S.card}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
          <div style={{ fontWeight: 800, fontSize: 15 }}>What you hold</div>
          <button onClick={refresh} disabled={loading} style={{ background: "transparent", border: `1px solid ${C.glassBorder}`, borderRadius: 999, color: C.muted, padding: "4px 10px", fontSize: 11, cursor: "pointer", display: "flex", gap: 4, alignItems: "center" }}>
            <RefreshCw size={11} /> {loading ? "Loading" : loadedAt ? loadedAt.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : "Prices"}
          </button>
        </div>
        {ALLOCATION.map((a) => (
          <div key={a.symbol} style={{ display: "grid", gridTemplateColumns: "1fr 84px 64px", gap: 8, alignItems: "center", padding: "6px 0", borderTop: `1px solid ${C.glassBorder}` }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 13 }}>{a.symbol}</div>
              <div style={{ color: C.muted, fontSize: 11 }}>{prices[a.symbol] ? `₹${prices[a.symbol].toFixed(2)}` : loading ? "…" : "no price"} · {a.label}</div>
            </div>
            <input inputMode="numeric" placeholder="units" aria-label={`${a.symbol} units`} value={state.holdings[a.symbol] || ""} onChange={(e) => setUnits(a.symbol, e.target.value)} style={input} />
            <div style={{ textAlign: "right", fontSize: 12, fontWeight: 700, color: plan.value > 0 && Math.abs(plan.weightsNow[a.symbol] - a.weight) > BAND ? C.yellow : C.text }}>
              {plan.value > 0 ? pctFmt(plan.weightsNow[a.symbol]) : "—"}
            </div>
          </div>
        ))}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 148px", gap: 8, alignItems: "center", paddingTop: 8, borderTop: `1px solid ${C.glassBorder}` }}>
          <div style={{ fontSize: 12, color: C.muted }}>New money to invest</div>
          <input inputMode="numeric" placeholder="₹ 0" aria-label="New money to invest" value={state.cash} onChange={(e) => setState((s) => ({ ...s, cash: e.target.value.replace(/[^0-9]/g, "") }))} style={input} />
        </div>
        {plan.value > 0 && <div style={{ fontSize: 12, color: C.muted, marginTop: 8 }}>Holdings worth {inr(plan.value)}</div>}
      </div>

      <div style={S.card}>
        <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 6 }}>What to place</div>
        {loading && plan.missing.length > 0 ? (
          <div style={{ color: C.muted, fontSize: 12 }}>Loading prices…</div>
        ) : plan.missing.length > 0 ? (
          <div style={{ color: C.yellow, fontSize: 12 }}>No price for {plan.missing.join(", ")} yet, so no orders. Tap refresh.</div>
        ) : placed.length === 0 ? (
          <div style={{ color: C.muted, fontSize: 12, lineHeight: 1.5 }}>
            {plan.value > 0 ? "Every weight is inside the band. Nothing to do; check again next month." : "Enter your units, or an amount of new money, to see orders."}
          </div>
        ) : (
          <>
            <div style={{ color: plan.rebalance ? C.yellow : C.muted, fontSize: 12, marginBottom: 6 }}>
              {plan.rebalance ? "A weight is past the band: these orders rebalance, including sales." : "Inside the band, so new money goes to what is underweight, with no sales and no tax."}
            </div>
            {placed.map((o) => (
              <div key={o.symbol} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderTop: `1px solid ${C.glassBorder}`, fontSize: 13 }}>
                <span style={{ fontWeight: 700 }}><span style={{ color: o.side === "BUY" ? C.green : C.red }}>{o.side}</span> {o.qty} {o.symbol}</span>
                <span style={{ color: C.muted }}>{inr(o.value)}</span>
              </div>
            ))}
          </>
        )}
        <div style={{ color: C.muted, fontSize: 10, lineHeight: 1.5, marginTop: 10 }}>
          Place these yourself at your broker, as delivery (CNC) orders. Before buying MON100, check its premium to iNAV; above about 2%, use a NASDAQ 100 fund-of-fund instead.
          Units sold within a year are taxed at 20%. This is not investment advice.
        </div>
      </div>
    </div>
  );
}

const DAY_KEY = "scalpai-dayopt-v1";
const istDayKey = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const istMinutes = (d = new Date()) => {
  const [h, m] = d.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour12: false }).split(":").map(Number);
  return h * 60 + m;
};

/**
 * One-day option check. The fair price of an expiry-day ATM straddle, from
 * spot and the previous VIX close, using the multiplier the engine measured
 * (engine/README.md#one-day-options). The user types the straddle their broker
 * shows; the card says whether it is rich, cheap or fair, and keeps a journal
 * in this browser so the call can be checked against what happened.
 */
function DayOptionsCard({ C, S }) {
  const [symbol, setSymbol] = useState("NIFTY");
  const [quotes, setQuotes] = useState({});
  const [vix, setVix] = useState(null);
  const [straddle, setStraddle] = useState("");
  const [journal, setJournal] = useState([]);

  useEffect(() => {
    try { setJournal(JSON.parse(localStorage.getItem(DAY_KEY) || "[]")); } catch { /* private mode */ }
  }, []);
  const saveJournal = useCallback((next) => {
    setJournal(next);
    try { localStorage.setItem(DAY_KEY, JSON.stringify(next.slice(-200))); } catch { /* private mode */ }
  }, []);

  const load = useCallback(async () => {
    const [v, ...qs] = await Promise.all([fetchStockQuote("^INDIAVIX"), ...DAY_INDICES.map((i) => fetchStockQuote(i.yahoo))]);
    setVix(v?.previousClose > 0 ? v.previousClose : null);
    const next = {};
    DAY_INDICES.forEach((i, k) => { if (qs[k]?.current > 0) next[i.symbol] = qs[k]; });
    setQuotes(next);
  }, []);
  useEffect(() => { load(); const id = setInterval(load, 60000); return () => clearInterval(id); }, [load]);

  // Settle rows once their day has closed: today's after 15:30 from the live
  // price, the most recent earlier day from the quote's previous close.
  useEffect(() => {
    const today = istDayKey();
    const after = istMinutes() >= 15 * 60 + 30;
    let changed = false;
    const next = journal.map((e) => {
      if (e.close != null) return e;
      const q = quotes[e.symbol];
      if (!q) return e;
      const lastBefore = journal.filter((x) => x.symbol === e.symbol && x.day < today).map((x) => x.day).sort().pop();
      let close = null;
      if (e.day === today && after) close = q.current;
      else if (e.day < today && e.day === lastBefore && q.previousClose) close = q.previousClose;
      if (close == null) return e;
      changed = true;
      return { ...e, close, sellerPts: settleEntry(e, close, DAY_MODEL) };
    });
    if (changed) saveJournal(next);
  }, [quotes, journal, saveJournal]);

  const meta = DAY_INDICES.find((i) => i.symbol === symbol);
  const spot = quotes[symbol]?.current;
  const expiry = isExpiryDay(symbol, new Date());
  const v = dayOptionsVerdict({ symbol, spot, vix, straddle: Number(straddle) || 0, model: DAY_MODEL });
  const mins = istMinutes();
  const inWindow = mins >= 9 * 60 + 20 && mins <= 10 * 60;
  const strike = spot ? atmStrike(spot, meta.step) : null;
  const callColor = { rich: C.yellow, cheap: C.blue, fair: C.muted }[v?.call] || C.muted;
  const settled = journal.filter((e) => e.sellerPts != null);
  const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const richAvg = avg(settled.filter((e) => e.call === "rich").map((e) => e.sellerPts));

  const record = () => {
    if (!v || !v.straddle) return;
    const entry = { day: istDayKey(), symbol, spot, strike, vix, straddle: v.straddle, fair: v.fair, call: v.call };
    saveJournal([...journal.filter((e) => !(e.day === entry.day && e.symbol === symbol)), entry]);
  };

  const pill = (active) => ({ background: active ? `${C.green}26` : "transparent", border: `1px solid ${active ? C.green + "66" : C.glassBorder}`, color: active ? C.green : C.muted, borderRadius: 999, padding: "4px 10px", fontSize: 11, fontWeight: 700, cursor: "pointer" });
  const n0 = (x) => (x == null ? "—" : Math.round(x).toLocaleString("en-IN"));

  return (
    <div style={{ ...S.card, marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ fontWeight: 800, fontSize: 15 }}>One-day straddle check</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {DAY_INDICES.map((i) => <button key={i.symbol} onClick={() => setSymbol(i.symbol)} style={pill(symbol === i.symbol)}>{i.symbol}</button>)}
        </div>
      </div>
      <div style={{ color: C.muted, fontSize: 11, marginTop: 4 }}>
        Spot {n0(spot)} · VIX (prev close) {vix ? vix.toFixed(2) : "—"} · ATM {n0(strike)} · expiry {meta.expiry}{expiry ? " — today" : ""}
      </div>

      {v && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8, marginTop: 10 }}>
          {[["Fair straddle", v.fair, C.text], ["Sell above", v.sellerBreakeven, C.yellow], ["Buy below", v.buyerBreakeven, C.blue]].map(([l, x, col]) => (
            <div key={l} style={{ background: C.dim, borderRadius: 12, padding: "8px 10px", minWidth: 0 }}>
              <div style={{ color: C.muted, fontSize: 10, textTransform: "uppercase" }}>{l}</div>
              <div style={{ color: col, fontWeight: 800, fontSize: 16 }}>{n0(x)}</div>
            </div>
          ))}
        </div>
      )}
      {v && (
        <div style={{ color: C.muted, fontSize: 11, marginTop: 8 }}>
          Open-to-close move: half of days under {n0(v.ranges["0.5"])} pts, 19 in 20 under {n0(v.ranges["0.95"])}, 1 in 100 over {n0(v.ranges["0.99"])}.
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 8, marginTop: 10, alignItems: "center" }}>
        <input inputMode="decimal" placeholder={`ATM ${n0(strike)} CE + PE premium`} aria-label="Straddle premium" value={straddle}
          onChange={(e) => setStraddle(e.target.value.replace(/[^0-9.]/g, ""))}
          style={{ background: C.dim, border: `1px solid ${C.glassBorder}`, borderRadius: 10, color: C.text, padding: "8px 10px", fontSize: 14, minWidth: 0 }} />
        <button onClick={record} disabled={!v?.straddle} style={{ ...pill(Boolean(v?.straddle)), padding: "8px 12px" }}>Log</button>
      </div>

      {v?.straddle && (
        <div style={{ marginTop: 10, padding: "8px 10px", borderRadius: 12, border: `1px solid ${callColor}55`, background: `${callColor}14` }}>
          <div style={{ color: callColor, fontWeight: 800, fontSize: 13, textTransform: "uppercase" }}>
            {v.call === "rich" ? `Rich by ~${n0(v.edge)} pts — favours a hedged seller` : v.call === "cheap" ? `Cheap by ~${n0(v.edge)} pts — favours a buyer` : "Fair — no edge, stand aside"}
          </div>
          <div style={{ color: C.muted, fontSize: 11, marginTop: 4, lineHeight: 1.5 }}>
            {v.call === "rich" && `Sell only with wings (an iron fly): 1 day in 20 moves more than ${n0(v.ranges["0.95"])} points. `}
            {v.call === "cheap" && "A straddle buyer still loses on about half of days; the edge is in the average, not each day. "}
            {!expiry && "Not this index's expiry day: the quote includes time value for later days, so it will look rich. Compare on expiry day only. "}
            {expiry && !inWindow && "Measured from a 09:20 entry; later in the day less of the move is left, so this fair value is too high. "}
          </div>
        </div>
      )}

      <div style={{ color: C.muted, fontSize: 10, marginTop: 10, lineHeight: 1.5 }}>
        Fair = {v ? v.r.toFixed(3) : "—"} × spot × VIX / √252, measured {DAY_MODEL.measured} over {DAY_MODEL.indices[symbol]?.n} sessions; costs {DAY_MODEL.straddle_cost_pts} pts round trip.
        The fair value is measured. Whether rich quotes really pay is not yet known; the log is there to find out.
        {settled.length > 0 && ` Your log: ${settled.length} settled, seller average ${avg(settled.map((e) => e.sellerPts)).toFixed(1)} pts${richAvg != null ? `, on "rich" days ${richAvg.toFixed(1)}` : ""}.`}
      </div>
    </div>
  );
}

export default function App() {
  const [theme, setTheme] = useState("dark");
  const C = THEMES[theme];
  const S = { card: cardStyle(C) };

  const [hydrated, setHydrated] = useState(false);
  // The main analysis instrument and timeframe. Fixed: nothing in the UI
  // changes them, and the chat may no longer either.
  const instrument = "NIFTY";
  const [niftySignalLog, setNiftySignalLog] = useState([]);
  const [niftyLogFilter, setNiftyLogFilter] = useState("all");
  const [portfolioSignalLog, setPortfolioSignalLog] = useState([]);
  const [serverLogConfigured, setServerLogConfigured] = useState(false);
  const [tab, setTab] = useState("dashboard");
  const tf = "5m";
  const [refresh, setRefresh] = useState(5);

  const [prices, setPrices] = useState(initPrices);
  const [candles, setCandles] = useState({});
  const [candlesDaily, setCandlesDaily] = useState({});
  const [vixDaily, setVixDaily] = useState([]);
  const [isLive, setIsLive] = useState(false);
  const [dataSource, setDataSource] = useState(null);
  const [liveError, setLiveError] = useState(null);
  // Per-instrument verdicts from the engine, keyed by instrument. Empty until
  // the first poll answers, and empty for good when no engine is configured.
  const [engineCalls, setEngineCalls] = useState({});
  const [signals, setSignals] = useState([]);
  const prevIndexSigs = useRef([]);

  const [portfolio, setPortfolio] = useState(DEFAULT_PORTFOLIO);

  const [news, setNews] = useState([]);
  const [selNews, setSelNews] = useState(null);

  // The AI brief is asked for, never fetched on open: it costs the user's own
  // key and quota, so it happens when they press the button and not because
  // they looked at the tab. Held in memory only — a brief restored from storage
  // after an overnight reload would read as this morning's, and the whole value
  // of it is that it is current.
  const [brief, setBrief] = useState(null);
  const [briefState, setBriefState] = useState({ loading: false, error: null, needsKey: false });

  const [portfolioAnalyses, setPortfolioAnalyses] = useState({});
  // The symbol set `portfolioAnalyses` is an answer for, so a missing entry can
  // be read as "no data" rather than "not yet".
  const [analysesFor, setAnalysesFor] = useState("");
  const [stockQuotes, setStockQuotes] = useState({});
  const [portfolioFundamentals, setPortfolioFundamentals] = useState({});

  const [sett, setSett] = useState({
    riskLimit: 10000, profitPct: 1.5, slPct: 0.8,
    ind: { rsi: true, macd: true, bb: true, ema20: true, ema50: true, vol: true },
  });
  const [alerts, setAlerts] = useState({ sound: true, notification: true });
  const [bgAlerts, setBgAlerts] = useState({ enabled: false, configured: false, loaded: false, busy: false, admin: false });
  // Token that lets this device change the shared log and alerts switch.
  const [adminToken, setAdminToken] = useState("");
  const adminTokenInputRef = useRef(null);

  // Read from the clock after mount, not during render: the prerendered HTML
  // carries the build's time, and a status computed from it disagreed with the
  // browser's on first render. Closed until then, which suppresses logging and
  // polling for the one tick before the real status arrives.
  const [marketStatus, setMarketStatus] = useState({ open: false, label: "Checking market…", detail: "", reason: "unknown" });
  const [selectedStock, setSelectedStock] = useState(null);

  // Assistant keys live on this device, not on the server: see lib/aiKeys.js.
  // `aiShared` records whether the deployment will answer without one, so the
  // settings card can say "bring your own" instead of offering a chat that
  // fails on the first message.
  const [aiKeys, setAiKeys] = useState({});
  const [aiKeyMeta, setAiKeyMeta] = useState({});
  const [aiKeysOpen, setAiKeysOpen] = useState(false);
  const [aiShared, setAiShared] = useState(false);

  const [chatOpen, setChatOpen] = useState(false);
  const [msgs, setMsgs] = useState([
    { role: "assistant", content: "👋 Hi! I'm your EA assistant.\n\nTry: \"Add RELIANCE at 2850\", \"Remove TCS from portfolio\", \"Switch to light theme\", or \"What does RSI say for NIFTY?\"" },
  ]);
  const [chatInput, setChatInput] = useState("");
  const [chatModel, setChatModel] = useState(DEFAULT_GEMINI_MODEL);
  const [chatLoading, setChatLoading] = useState(false);
  const [eaState, setEaState] = useState({});
  const chatEnd = useRef(null);
  const portfolioRef = useRef(portfolio);
  const pricesRef = useRef(prices);
  const aiKeysRef = useRef({});
  const aiSharedRef = useRef(false);
  const prevNiftyLogRef = useRef(null);
  const niftyLogRef = useRef([]);
  const portfolioLogRef = useRef([]);
  const serverLogConfiguredRef = useRef(false);
  const newsRef = useRef([]);
  const marketStatusRef = useRef(null);
  portfolioRef.current = portfolio;
  pricesRef.current = prices;
  // Read by askEA, which is memoised with no dependencies so the signal cards
  // do not re-render on every tick. Without the ref it would send the keys as
  // they were on first render, which is to say none of them.
  aiKeysRef.current = aiKeys;
  aiSharedRef.current = aiShared;
  niftyLogRef.current = niftySignalLog;
  portfolioLogRef.current = portfolioSignalLog;
  serverLogConfiguredRef.current = serverLogConfigured;
  // Read inside state updaters and intervals, which would otherwise see the
  // value from whichever render created them.
  const adminRef = useRef({ token: "", ok: false });
  adminRef.current = { token: adminToken, ok: bgAlerts.admin };

  /** Send a log change to the shared server log, when this device may write. */
  const pushNiftyLog = useCallback((body) => {
    if (!serverLogConfiguredRef.current || !adminRef.current.ok) return;
    fetch("/api/nifty-log", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders(adminRef.current.token) },
      body: JSON.stringify(body),
    }).catch(() => {});
  }, []);
  // Same reason as the keys above: askNewsBrief is memoised with no
  // dependencies, so it has to read the headlines and the session state at the
  // moment the button is pressed rather than as they were on first render.
  newsRef.current = news;
  marketStatusRef.current = marketStatus;
  const stockNamesKey = portfolio.map((p) => p.name).sort().join(",");

  // ── the phone's back gesture ───────────────────────────────────────────────
  //
  // Installed as an app there is no address bar and no tab strip, so back is
  // the only way out of a screen. Every screen here is React state rather than
  // a route, which means the browser's history has exactly one entry for the
  // whole dashboard: the first press used to pop straight past it and close the
  // app from wherever the user happened to be, mid-chat or three levels into a
  // detail view.
  //
  // Rather than move the screens onto real routes - a rewrite of this file, and
  // it would put query strings in front of a user who never asked for them - a
  // placeholder history entry is parked on the stack whenever there is somewhere
  // inward to come back from. A press spends that entry, the handler closes one
  // layer, and another is parked while any layer remains, so a single entry
  // covers any depth.
  //
  // Home is the root: back from a tab returns there in one step rather than
  // retracing the tabs visited on the way. Retracing was tried and measured,
  // and flipping between two tabs left the gesture walking back and forth
  // between them instead of heading for the exit.
  //
  // Whether an entry is parked is read from `history.state` rather than tracked
  // in a ref. The two can disagree - the price poll re-rendering between a press
  // and its state flush is enough to park one against state that is about to
  // change - and reading the stack means the next render repairs it instead of
  // leaving a stray entry to swallow the press that should have left the app.

  /** Reassigned every render, so the listener never closes over stale state. */
  const goBackRef = useRef(() => false);

  const aiHeld = AI_PROVIDERS.filter((p) => aiKeys[p.id]);
  const aiConfigured = aiHeld.length > 0;
  const aiConfiguredLabel = aiHeld.map((p) => p.label).join(" and ");
  // Whether anything will answer an AI request at all — the reader's own key,
  // or the deployment's if it shares one. Asked before a request is sent rather
  // than discovered from the reply.
  const hasAiKey = aiConfigured || aiShared;

  // The picker used to list Gemini models unconditionally, which is wrong the
  // moment somebody arrives with only a Groq key: every option in it names a
  // model their key cannot reach. Offer the models of whichever provider will
  // actually answer — Gemini first, exactly as the routes try them.
  const chatProvider = aiKeys.gemini || (!aiKeys.groq && aiShared)
    ? "gemini"
    : aiKeys.groq
      ? "groq"
      : "gemini";
  const chatModelChoices = chatProvider === "groq" ? GROQ_CHAT_MODELS : GEMINI_CHAT_MODELS;
  const chatProviderLabel = chatProvider === "groq"
    ? "Powered by Groq"
    : "Powered by Google Gemini";

  // Keep the selection inside the list on offer, so switching keys cannot leave
  // a Gemini id selected while Groq is the provider being asked.
  useEffect(() => {
    if (!chatModelChoices.some((m) => m.id === chatModel)) {
      setChatModel(chatModelChoices[0]?.id);
    }
  }, [chatModelChoices, chatModel]);

  const canGoBack = Boolean(selNews) || Boolean(selectedStock) || chatOpen
    || aiKeysOpen || tab !== "dashboard";

  // Innermost layer first: a news article sits on top of the News tab, and the
  // detail sheet on top of whichever tab opened it, so closing the outer one
  // first would strand the sheet over the wrong screen.
  useEffect(() => {
    goBackRef.current = () => {
      if (aiKeysOpen) { setAiKeysOpen(false); return true; }
      if (selNews) { setSelNews(null); return true; }
      if (selectedStock) { setSelectedStock(null); return true; }
      if (chatOpen) { setChatOpen(false); return true; }
      if (tab !== "dashboard") { setTab("dashboard"); return true; }
      return false;
    };
  });

  // Deliberately runs after every render rather than keying off `canGoBack`.
  // A press that moves between two inward screens - closing the chat over the
  // Portfolio tab, say - spends the entry without changing that flag, so an
  // effect watching it would not park another and the next press would escape.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const parked = Boolean(window.history.state?.scalpaiBack);
    if (canGoBack && !parked) {
      window.history.pushState({ scalpaiBack: true }, "");
    } else if (!canGoBack && parked) {
      // Nothing left to close, so hand the entry back and let the next press
      // leave instead of spending itself on a guard with no work to do.
      window.history.back();
    }
  });

  useEffect(() => {
    const onPop = () => { goBackRef.current(); };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    setAdminToken(loadAdminToken());
    setAiKeys(loadAiKeys());
    setAiKeyMeta(loadAiKeyMeta());
    fetch("/api/ai-test", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setAiShared(Boolean(d?.available?.length)))
      .catch(() => {});
  }, []);

  const applyAiKey = useCallback((id, key, remember) => {
    saveAiKey(id, key, remember);
    setAiKeys(loadAiKeys());
    setAiKeyMeta(loadAiKeyMeta());
  }, []);

  const forgetAiKey = useCallback((id) => {
    clearAiKey(id);
    setAiKeys(loadAiKeys());
    setAiKeyMeta(loadAiKeyMeta());
  }, []);

  // Hydrate from localStorage
  useEffect(() => {
    const data = loadPersisted();
    if (data) {
      // Stored data is trusted only as far as it matches what the code knows:
      // an unknown theme made THEMES[theme] undefined and crashed the render.
      if (THEMES[data.theme]) setTheme(data.theme);
      if (data.portfolio?.length) setPortfolio(dedupePortfolio(data.portfolio));
      if (data.sett && typeof data.sett === "object") {
        // Merged, so a setting added since the blob was saved keeps its default.
        setSett((d) => ({ ...d, ...data.sett, ind: { ...d.ind, ...(data.sett.ind || {}) } }));
      }
      if (clampRefresh(data.refresh) != null) setRefresh(clampRefresh(data.refresh));
      if (data.alerts) setAlerts(data.alerts);
      if (data.chatModel && [...GEMINI_CHAT_MODELS, ...GROQ_CHAT_MODELS].some((m) => m.id === data.chatModel)) setChatModel(data.chatModel);
      if (data.niftySignalLog?.length) {
        setNiftySignalLog(data.niftySignalLog);
        prevNiftyLogRef.current = data.niftySignalLog[0];
      }
      if (data.portfolioSignalLog?.length) setPortfolioSignalLog(data.portfolioSignalLog);
    }
    setHydrated(true);
  }, []);

  const syncNiftyLogFromServer = useCallback(async () => {
    try {
      const res = await fetch("/api/nifty-log", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setServerLogConfigured(Boolean(data.configured));
      if (!data.logs?.length) return;
      setNiftySignalLog((local) => {
        const merged = mergeNiftyLogLists(data.logs, local);
        prevNiftyLogRef.current = merged[0] ?? null;
        return merged;
      });
    } catch {
      /* offline or server not configured */
    }
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    syncNiftyLogFromServer();
    const id = setInterval(syncNiftyLogFromServer, 60_000);
    return () => clearInterval(id);
  }, [hydrated, syncNiftyLogFromServer]);

  // Background alert switch lives on the server, so the cron sees it too.
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    fetch("/api/alerts", { cache: "no-store", headers: adminHeaders(adminToken) })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        setBgAlerts({ enabled: Boolean(d.enabled), configured: Boolean(d.configured), loaded: true, busy: false, admin: Boolean(d.admin) });
      })
      .catch(() => {
        if (!cancelled) setBgAlerts((p) => ({ ...p, loaded: true }));
      });
    return () => { cancelled = true; };
  }, [hydrated, adminToken]);

  const applyAdminToken = useCallback((token) => {
    saveAdminToken(token);
    setAdminToken((token || "").trim());
  }, []);

  const toggleBackgroundAlerts = useCallback(async () => {
    if (!bgAlerts.configured || bgAlerts.busy || !bgAlerts.admin) return;
    const next = !bgAlerts.enabled;
    setBgAlerts((p) => ({ ...p, enabled: next, busy: true }));

    try {
      const res = await fetch("/api/alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...adminHeaders(adminToken) },
        body: JSON.stringify({ enabled: next }),
      });
      if (res.status === 401) {
        setBgAlerts((p) => ({ ...p, enabled: !next, busy: false, admin: false }));
        return;
      }
      if (!res.ok) throw new Error("save failed");
      const data = await res.json();
      setBgAlerts((p) => ({ ...p, enabled: Boolean(data.enabled), configured: Boolean(data.configured), loaded: true, busy: false }));
    } catch {
      setBgAlerts((p) => ({ ...p, enabled: !next, busy: false }));
    }
  }, [bgAlerts.configured, bgAlerts.busy, bgAlerts.enabled, bgAlerts.admin, adminToken]);

  // Persist on change
  useEffect(() => {
    if (!hydrated) return;
    savePersisted({ theme, portfolio, sett, refresh, alerts, chatModel, niftySignalLog, portfolioSignalLog });
  }, [hydrated, theme, portfolio, sett, refresh, alerts, chatModel, niftySignalLog, portfolioSignalLog]);

  // Market status ticker
  useEffect(() => {
    setMarketStatus(getMarketStatus());
    const id = setInterval(() => setMarketStatus(getMarketStatus()), 30000);
    return () => clearInterval(id);
  }, []);

  // Live index prices
  useEffect(() => {
    let cancelled = false;
    const refreshLive = async () => {
      const result = await fetchAllMarketData();
      if (cancelled) return;
      if (result.isLive) {
        setPrices((prev) => ({ ...prev, ...result.prices }));
        setIsLive(true);
        setDataSource(result.source);
        setLiveError(result.liveCount < result.total ? `Live: ${result.liveCount}/${result.total}` : null);
      } else {
        setIsLive(false);
        setDataSource(null);
        setLiveError(result.error || "Using simulated prices");
      }
    };
    refreshLive();
    const id = setInterval(refreshLive, refresh * 1000);
    return () => { cancelled = true; clearInterval(id); };
  }, [refresh]);

  // The engine's verdict on the index scalps: the same call, gate and filter
  // the paper trader runs. Polled beside the prices rather than derived from
  // them, because it is a decision made on the engine's own archive.
  useEffect(() => {
    let cancelled = false;
    const refreshVerdicts = async () => {
      const results = await Promise.all(
        ENGINE_SCALP_KEYS.map(async (inst) => [inst, await fetchEngineDecision(inst)])
      );
      if (cancelled) return;
      setEngineCalls(Object.fromEntries(results));
    };
    refreshVerdicts();
    const id = setInterval(refreshVerdicts, refresh * 1000);
    return () => { cancelled = true; clearInterval(id); };
  }, [refresh]);

  // Simulate prices only when live fails entirely
  useEffect(() => {
    if (isLive) return;
    const id = setInterval(() => {
      setPrices((prev) => {
        const next = { ...prev };
        Object.entries(INSTRUMENTS).forEach(([k, v]) => {
          const d = (Math.random() - 0.48) * v.vol * prev[k].cur;
          const cur = +(prev[k].cur + d).toFixed(2);
          next[k] = { ...prev[k], cur, high: Math.max(prev[k].high, cur), low: Math.min(prev[k].low, cur) };
        });
        return next;
      });
    }, refresh * 1000);
    return () => clearInterval(id);
  }, [refresh, isLive]);

  // Real candles for all instruments, on timeframe change and then on a poll.
  //
  // This used to fetch once per timeframe change and never again, so every
  // analysis, scalp call, alert and log entry for the session ran on the bars
  // from page load while only the latest price moved. Polled once a minute
  // while the market is open — enough to pick up each new 5m bar promptly.
  // A failed refresh keeps the bars already held rather than swapping in
  // generated ones mid-session.
  useEffect(() => {
    let cancelled = false;
    const load = async (initial) => {
      await Promise.all(INSTRUMENT_KEYS.map(async (inst) => {
        const data = await fetchCandles(inst, tf);
        if (cancelled) return;
        if (data?.length) {
          setCandles((prev) => ({ ...prev, [inst]: data }));
        } else if (initial) {
          const base = pricesRef.current[inst]?.cur ?? INSTRUMENTS[inst].base;
          // Marked so nothing downstream mistakes generated bars for a session.
          const fake = genFallbackCandles(base, 65, INSTRUMENTS[inst].vol);
          fake.synthetic = true;
          setCandles((prev) => ({ ...prev, [inst]: fake }));
        }
      }));
    };
    load(true);
    const id = setInterval(() => {
      if (marketStatusRef.current?.open && document.visibilityState === "visible") load(false);
    }, CANDLE_POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [tf]);

  // One instrument's price and candles, for the chart's own refresh button.
  // Scoped deliberately: refreshing a chart should not restart every poll in
  // the app, and the detail view's call is only as fresh as these two.
  const refreshInstrument = useCallback(async (inst) => {
    if (!INSTRUMENTS[inst]) return;
    const [quote, data] = await Promise.all([
      fetchRealMarketData(inst),
      fetchCandles(inst, tf),
    ]);
    if (quote?.ok) {
      setPrices((prev) => ({
        ...prev,
        [inst]: { cur: quote.cur, open: quote.open, high: quote.high, low: quote.low, prev: quote.prev },
      }));
    }
    if (data?.length) setCandles((prev) => ({ ...prev, [inst]: data }));
  }, [tf]);

  // Daily candles for Gold/Silver long-term view
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await Promise.all(["GOLD", "SILVER"].map(async (inst) => {
        const data = await fetchCandles(inst, "1d");
        if (cancelled) return;
        if (data?.length) {
          setCandlesDaily((prev) => ({ ...prev, [inst]: data }));
        }
      }));
    })();
    return () => { cancelled = true; };
  }, [refresh]);

  // Portfolio live prices
  useEffect(() => {
    let cancelled = false;
    // One quote per holding per poll, feeding both the portfolio price and
    // the quote the Home cards read. The result is merged into the latest
    // portfolio rather than replacing it with the snapshot taken before the
    // fetch, which silently undid any edit made while a poll was in flight.
    const refreshPortfolio = async () => {
      const syms = [...new Set(portfolioRef.current
        .filter((s) => s.type !== "mf")
        .map((s) => s.name.toUpperCase()))];
      if (!syms.length) return;
      const entries = await Promise.all(syms.map(async (sym) => [sym, await fetchStockQuote(sym)]));
      if (cancelled) return;
      const quotes = Object.fromEntries(entries.filter(([, q]) => q?.current));
      if (!Object.keys(quotes).length) return;
      setStockQuotes((prev) => ({ ...prev, ...quotes }));
      setPortfolio((latest) => latest.map((s) => {
        const q = s.type !== "mf" && quotes[s.name.toUpperCase()];
        return q && q.current !== s.cur ? { ...s, cur: q.current } : s;
      }));
    };
    refreshPortfolio();
    const id = setInterval(refreshPortfolio, refresh * 1000 + 5000);
    return () => { cancelled = true; clearInterval(id); };
  }, [refresh, stockNamesKey]);

  // Daily candles + indicators for each portfolio holding (for chart/indicator suggestions)
  const portfolioSymbolsKey = useMemo(
    () => portfolio
      .filter((s) => s.type !== "mf" && !INDEX_ALIASES.has(s.name.toUpperCase()))
      .map((s) => s.name.toUpperCase())
      .sort()
      .join(","),
    [portfolio]
  );

  useEffect(() => {
    const syms = portfolioSymbolsKey ? portfolioSymbolsKey.split(",") : [];
    if (!syms.length) { setPortfolioAnalyses({}); setAnalysesFor(""); return; }
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(syms.map(async (sym) => {
        const c = await fetchStockCandles(sym, "1d");
        return [sym, c?.length ? analyzeFromCandles(c) : null];
      }));
      if (cancelled) return;
      setPortfolioAnalyses(Object.fromEntries(entries.filter(([, a]) => a)));
      // Record which set this answer covers. Failures are dropped above, so
      // without it a symbol whose candles never arrive is indistinguishable
      // from one still in flight — and the row waits on "Analyzing…" forever
      // instead of admitting there is no daily history to analyse.
      setAnalysesFor(portfolioSymbolsKey);
    })();
    return () => { cancelled = true; };
  }, [portfolioSymbolsKey]);

  const portfolioStockSymbols = useMemo(
    () => portfolio
      .filter((s) => s.type !== "mf" && !INDEX_ALIASES.has(s.name.toUpperCase()))
      .map((s) => s.name.toUpperCase()),
    [portfolio]
  );

  // Quotes for holdings are refreshed by the portfolio poll above, which also
  // updates the portfolio price — one request per holding per poll. They used
  // to be fetched once here and never again, leaving Home's "Your stocks"
  // cards on the opening price all session.

  // India VIX daily closes, for the volatility factor in the trend panel.
  // Fetched by symbol rather than added to SYMBOL_MAP, which is iterated to
  // build the instrument cards and would sprout a stray VIX tile.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const c = await fetchStockCandles("^INDIAVIX", "1d");
      if (!cancelled && c?.length) setVixDaily(c.map((b) => b.c).filter(Number.isFinite));
    })();
    return () => { cancelled = true; };
  }, [refresh]);

  // Fundamentals per holding — fetched when the holdings set changes (slow-moving, not every refresh).
  // Stores the fundamentals object (P/E, ROE, sector, …) keyed by symbol.
  //
  // Companies only. A fund has no sector, earnings or margin to report, so
  // every fund in the list was a round-trip whose whole answer was that none of
  // the fields apply — and the ETF section reads its label and tracked index
  // from the registry, not from here.
  useEffect(() => {
    const syms = portfolioStockSymbols.filter((s) => !isETF(s));
    if (!syms.length) { setPortfolioFundamentals({}); return; }
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(syms.map(async (s) => {
        const f = await fetchStockFundamentals(s);
        return [s, f?.fundamentals || null];
      }));
      if (!cancelled) setPortfolioFundamentals(Object.fromEntries(entries.filter(([, f]) => f)));
    })();
    return () => { cancelled = true; };
  }, [portfolioStockSymbols.join(",")]);

  // News
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const stocks = stockNamesKey ? stockNamesKey.split(",") : [];
      const data = await fetchNews(stocks);
      if (!cancelled) setNews(data.news || []);
    };
    load();
    const id = setInterval(load, 120000);
    return () => { cancelled = true; clearInterval(id); };
  }, [stockNamesKey]);

  const analyses = useMemo(() => {
    const out = {};
    for (const k of INSTRUMENT_KEYS) {
      const c = candles[k] || [];
      out[k] = c.length ? analyzeFromCandles(c) : null;
    }
    return out;
  }, [candles]);
  const analysis = analyses[instrument];

  const dailyAnalyses = useMemo(() => {
    const out = {};
    for (const k of ["GOLD", "SILVER"]) {
      const c = candlesDaily[k] || [];
      out[k] = c.length ? analyzeFromCandles(c) : null;
    }
    return out;
  }, [candlesDaily]);

  // Directional bias for the day. Two calls from different information: the
  // pre-open one knows only yesterday, the post-open one adds today's session.
  // Neither feeds signal generation — see app/lib/trend.js for why.
  const trendCalls = useMemo(() => {
    const daily = candlesDaily.NIFTY || [];
    if (daily.length < 21) return { preOpen: null, postOpen: null };

    // Today's own bar must not reach the pre-open call, or it forecasts a day
    // it has already seen.
    const todayStamp = new Date().toDateString();
    const history = daily.filter((c) => new Date(c.ts ?? c.t).toDateString() !== todayStamp);
    const base = history.length >= 21 ? history : daily.slice(0, -1);

    const session = candles.NIFTY || [];
    const vwap = analyses.NIFTY?.session?.vwap;
    return {
      preOpen: preOpenTrend(base, vixDaily),
      postOpen: session.length ? postOpenTrend(base, session, vixDaily, vwap) : null,
    };
  }, [candlesDaily, candles, analyses, vixDaily]);

  const signalsByInstrument = useMemo(() => {
    const out = {};
    for (const inst of INSTRUMENT_KEYS) {
      const a = analyses[inst];
      const cp = prices[inst]?.cur;
      out[inst] = a && cp ? generateIndexSignals(a, cp, inst, sett) : [];
    }
    return out;
  }, [analyses, prices, sett]);

  const finalCalls = useMemo(() => {
    const niftyPct = prices.NIFTY?.prev
      ? +(((prices.NIFTY.cur - prices.NIFTY.prev) / prices.NIFTY.prev) * 100).toFixed(2) : 0;
    const sensexPct = prices.SENSEX?.prev
      ? +(((prices.SENSEX.cur - prices.SENSEX.prev) / prices.SENSEX.prev) * 100).toFixed(2) : 0;
    const goldPct = prices.GOLD?.prev
      ? +(((prices.GOLD.cur - prices.GOLD.prev) / prices.GOLD.prev) * 100).toFixed(2) : 0;
    const silverPct = prices.SILVER?.prev
      ? +(((prices.SILVER.cur - prices.SILVER.prev) / prices.SILVER.prev) * 100).toFixed(2) : 0;

    return {
      NIFTY: buildUnifiedSuggestion({
        analysis: analyses.NIFTY,
        price: prices.NIFTY?.cur,
        chgPct: niftyPct,
        indexSignals: signalsByInstrument.NIFTY,
        settings: sett,
        mode: "scalp",
        instrument: "NIFTY",
      }),
      NIFTY_swing: buildUnifiedSuggestion({
        analysis: analyses.NIFTY,
        price: prices.NIFTY?.cur,
        chgPct: niftyPct,
        indexSignals: signalsByInstrument.NIFTY,
        settings: sett,
        mode: "swing",
        instrument: "NIFTY",
      }),
      SENSEX: buildUnifiedSuggestion({
        analysis: analyses.SENSEX,
        price: prices.SENSEX?.cur,
        chgPct: sensexPct,
        indexSignals: signalsByInstrument.SENSEX,
        settings: sett,
        mode: "scalp",
        instrument: "SENSEX",
      }),
      GOLD_swing: buildUnifiedSuggestion({
        analysis: analyses.GOLD,
        price: prices.GOLD?.cur,
        chgPct: goldPct,
        indexSignals: signalsByInstrument.GOLD,
        settings: sett,
        mode: "swing",
      }),
      GOLD_long: buildUnifiedSuggestion({
        analysis: dailyAnalyses.GOLD || analyses.GOLD,
        price: prices.GOLD?.cur,
        chgPct: goldPct,
        indexSignals: [],
        settings: sett,
        mode: "longterm",
      }),
      SILVER_swing: buildUnifiedSuggestion({
        analysis: analyses.SILVER,
        price: prices.SILVER?.cur,
        chgPct: silverPct,
        indexSignals: signalsByInstrument.SILVER,
        settings: sett,
        mode: "swing",
      }),
      SILVER_long: buildUnifiedSuggestion({
        analysis: dailyAnalyses.SILVER || analyses.SILVER,
        price: prices.SILVER?.cur,
        chgPct: silverPct,
        indexSignals: [],
        settings: sett,
        mode: "longterm",
      }),
    };
  }, [analyses, dailyAnalyses, prices, signalsByInstrument, sett]);

  // Fallback gate, for when the engine cannot be reached. A projected move
  // smaller than the floor is not a trade: it is inside the round trip. This
  // pairs with v1's stop floor, which is the geometry this call was computed
  // with — the engine's wider pool would need the filter to be worth taking,
  // and the filter is not something the browser can run.
  // The engine's verdict, in the shape the cards already read.
  //
  // Whatever the paper trader would do is what gets shown, including when it
  // would stand aside: a dashboard advertising a trade the runner refuses is
  // the disagreement this replaces. The two only part company when the engine
  // is unreachable, and the card says so rather than passing the fallback off
  // as the same call.
  const withEngineVerdict = useCallback((decision, fallback) => {
    if (!decision?.available || !decision.suggestion) return fallback;
    const { suggestion, verdict, policy } = decision;

    // What the engine could not apply. An unfiltered call is a weaker claim
    // than a filtered one, and most of the measured edge is in the difference.
    const missing = [];
    if (policy?.filter !== "loaded") missing.push("no fitted filter");
    if (!policy?.vixRead) missing.push("no VIX print");
    const caveat = missing.length ? ` Paper stack incomplete: ${missing.join(", ")}.` : "";

    if (verdict?.taken) {
      return { ...suggestion, source: "engine", gatedReason: caveat.trim() || null };
    }
    return {
      ...suggestion,
      action: "HOLD",
      label: "No scalp trade",
      target: null,
      stopLoss: null,
      rr: null,
      source: "engine",
      gatedReason: `Paper trader would stand aside — ${verdict?.reason || "no signal"}.${caveat}`,
    };
  }, []);

  const niftyScalpCall = useMemo(
    () => withEngineVerdict(engineCalls.NIFTY, gateScalp(finalCalls.NIFTY, MIN_SCALP_POINTS.NIFTY)),
    [engineCalls.NIFTY, finalCalls.NIFTY, withEngineVerdict]
  );
  const sensexScalpCall = useMemo(
    () => withEngineVerdict(engineCalls.SENSEX, gateScalp(finalCalls.SENSEX, MIN_SCALP_POINTS.SENSEX)),
    [engineCalls.SENSEX, finalCalls.SENSEX, withEngineVerdict]
  );

  // The vote split by strategy, for the panel under each scalp call.
  //
  // The engine's split is preferred over the browser's for the same reason its
  // verdict is: it is computed on the archive the backtest and the paper trader
  // read, so the four numbers shown belong to the same bars as the call above
  // them. The local fallback comes from the parity-tested mirror, so it is the
  // same arithmetic on different bars rather than a different method.
  // Computed only while a scalp index detail is open — not on Home.
  const strategyCalls = useMemo(() => {
    const openSym = (selectedStock?.name || "").toUpperCase();
    if (openSym !== "NIFTY" && openSym !== "SENSEX") return {};

    const inst = openSym;
    const served = engineCalls[inst]?.strategies;
    return {
      [inst]: served?.strategies?.length
        ? { result: served, source: "engine" }
        : {
            result: runStrategies({
              analysis: analyses[inst],
              price: prices[inst]?.cur,
              chgPct: prices[inst]?.prev
                ? +(((prices[inst].cur - prices[inst].prev) / prices[inst].prev) * 100).toFixed(2)
                : 0,
              indexSignals: signalsByInstrument[inst],
              mode: "scalp",
              instrument: inst,
            }),
            source: "local",
          },
    };
  }, [selectedStock, engineCalls, analyses, prices, signalsByInstrument]);

  const macroCalls = useMemo(() => ({
    NIFTY: niftyScalpCall,
    SENSEX: sensexScalpCall,
    GOLD_swing: finalCalls.GOLD_swing,
    GOLD_long: finalCalls.GOLD_long,
    SILVER_swing: finalCalls.SILVER_swing,
    SILVER_long: finalCalls.SILVER_long,
  }), [niftyScalpCall, sensexScalpCall, finalCalls]);

  useEffect(() => {
    if (!hydrated) return;
    // Only real sessions on real bars. In DEMO mode the prices are a random
    // walk, and when the candle fetch fails the bars are generated, so
    // anything logged from either is noise — and it used to be POSTed to the
    // shared server log too. The NIFTY log promises entries "during market
    // hours"; this is where that is enforced.
    // After square-off (15:20) the engine opens nothing, and a row logged now
    // would be graded through the overnight gap. Grading has its own effect.
    if (!isLive || !marketStatus.open || marketStatus.pastSquareOff || candles.NIFTY?.synthetic) return;
    // Gated exactly as the server cron gates it, so the two logs agree. The
    // engine verdict is left out on purpose: the cron cannot see the engine.
    const call = gateScalp(finalCalls.NIFTY, MIN_SCALP_POINTS.NIFTY);
    if (!isLoggableNiftySignal(call)) return;

    const niftyPct = prices.NIFTY?.prev
      ? +(((prices.NIFTY.cur - prices.NIFTY.prev) / prices.NIFTY.prev) * 100).toFixed(2)
      : 0;
    const entry = buildNiftySignalLogEntry({
      finalCall: call,
      priceData: prices.NIFTY,
      analysis: analyses.NIFTY,
      chgPct: niftyPct,
      indexSignals: signalsByInstrument.NIFTY,
      marketStatus,
    });

    // Computed from the ref, then committed, then sent. The POST used to run
    // inside the state updater, which React may call twice (it does in Strict
    // Mode) and which must not have side effects; the ref is updated at once
    // so a second update in the same tick builds on this one.
    const { logs, changed } = applyNiftyLogUpdate(niftyLogRef.current, entry);
    if (!changed) return;
    niftyLogRef.current = logs;
    prevNiftyLogRef.current = logs[0];
    setNiftySignalLog(logs);
    pushNiftyLog({ entry });
  }, [hydrated, isLive, candles.NIFTY, finalCalls.NIFTY, prices.NIFTY, analyses.NIFTY, signalsByInstrument.NIFTY, marketStatus]);

  // Grade logged predictions against the real NIFTY price path (passed/failed/expired).
  // Runs on load and every 60s; works retroactively so signals resolved while the
  // app was closed still get graded when it reopens.
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const evaluate = async () => {
      const openCount = niftyLogRef.current.filter((e) => !e.outcome || e.outcome.status === "pending").length;
      if (!openCount) return;
      const candles = await fetchCandles("NIFTY", "5m");
      if (cancelled || !candles?.length) return;
      const { logs, changed } = applyOutcomeToLogs(niftyLogRef.current, candles, Date.now());
      if (!changed) return;
      niftyLogRef.current = logs;
      prevNiftyLogRef.current = logs[0];
      setNiftySignalLog(logs);
      pushNiftyLog({ logs });
    };
    evaluate();
    const id = setInterval(evaluate, 60_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [hydrated]);


  useEffect(() => {
    setSignals([
      ...INSTRUMENT_KEYS.flatMap((inst) => signalsByInstrument[inst] || []),
      ...generatePortfolioSignals(portfolio, sett),
    ]);
  }, [signalsByInstrument, sett, portfolio]);

  useEffect(() => {
    if (!hydrated) return;
    const indexSigs = signals.filter((s) => s.scope === "index");
    const prev = prevIndexSigs.current;
    // Identity ignores the numbers in the reason ("RSI 71.3"), which change on
    // every tick and used to make the same signal alert again and again.
    const prevKeys = new Set(prev.map(signalKey));
    const fresh = indexSigs.filter((s) => !prevKeys.has(signalKey(s)));
    if (fresh.length && prev.length > 0) {
      if (alerts.sound) playBeep();
      if (alerts.notification) notify(`ScalpAI ${fresh[0].type} — ${fresh[0].instrument}`, fresh[0].reason);
    }
    prevIndexSigs.current = indexSigs;
  }, [signals, hydrated, alerts]);

  useEffect(() => { chatEnd.current?.scrollIntoView({ behavior: "smooth" }); }, [msgs]);

  const upsertPortfolioStock = useCallback((name, buy, sector = "Other", type = "stock") => {
    const kind = holdingType(type);
    const sym = kind === "mf" ? String(name).trim() : String(name).toUpperCase().replace(/\.NS$/, "");
    const price = +buy || 0;
    const sec = kind === "mf" ? "Mutual Fund" : normalizeSector(sector);
    setPortfolio((p) => {
      // Matched on the narrowed type, not the raw field. Holdings written by
      // the retired CSV importer carry no type at all, so comparing raw values
      // missed rows that are still in saved portfolios and added a second one
      // for the same symbol the next time anything touched it.
      const existing = p.find((s) => s.name.toUpperCase() === sym.toUpperCase() && holdingType(s.type) === kind);
      if (existing) {
        // Only overwrite what the caller actually supplied, so re-adding a
        // symbol you already hold cannot blank the cost you recorded for it.
        return p.map((s) => (s.id === existing.id
          ? {
            ...s,
            name: sym,
            buy: price || s.buy,
            cur: price || s.cur,
            sector: sec || s.sector,
            type: kind,
          }
          : s));
      }
      return [...p, { id: nextHoldingId(), name: sym, buy: price, cur: price, sector: sec, type: kind }];
    });
  }, []);

  const removePortfolioStock = useCallback((nameOrId) => {
    if (typeof nameOrId === "number") {
      setPortfolio((p) => p.filter((s) => s.id !== nameOrId));
      return;
    }
    const sym = String(nameOrId).toUpperCase().replace(/\.NS$/, "");
    setPortfolio((p) => p.filter((s) => s.name.toUpperCase() !== sym));
  }, []);

  const execCmd = useCallback((json) => {
    try {
      const { action, value } = JSON.parse(json);
      // Model output is untrusted input, so only the commands the prompt
      // teaches are honoured, and each is checked. An unchecked refresh of 0.1
      // or -5 set four polls running every 100ms or less and survived reloads.
      // changeInstrument, changeTimeframe, toggleIndicator and setRiskLimit
      // used to run too: never taught, with no UI to see or undo them, and the
      // timeframe one could turn every "scalp" call into a daily-bar call.
      if (action === "changeRefreshRate") {
        const secs = clampRefresh(value);
        if (secs != null) setRefresh(secs);
      }
      if (action === "setTheme") setTheme(value === "light" ? "light" : "dark");
      // A `qty` in the model's command is read past rather than rejected: the
      // older prompt taught it to send one, and a stale conversation should
      // still be able to add a holding.
      if (action === "addStock") {
        upsertPortfolioStock(value.name, value.price ?? value.buy, value.sector);
      }
      if (action === "updateStock") {
        upsertPortfolioStock(value.name, value.price ?? value.buy, value.sector);
      }
      if (action === "removeStock") {
        removePortfolioStock(value.name || value.symbol || value);
      }
      if (action === "switchTab") {
        const id = value === "watchlist" ? "portfolio" : value;
        if (CHAT_TABS.includes(id)) setTab(id);
      }
    } catch (_) {}
  }, [upsertPortfolioStock, removePortfolioStock]);

  const askEA = useCallback(async (eaKey, payload) => {
    setEaState((s) => ({ ...s, [eaKey]: { loading: true, text: "", error: null } }));
    try {
      const res = await fetch("/api/ea", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, keys: aiKeysRef.current }),
      });
      const data = await res.json();
      if (!res.ok) {
        setEaState((s) => ({ ...s, [eaKey]: { loading: false, text: "", error: data.error || "EA unavailable" } }));
        return;
      }
      setEaState((s) => ({ ...s, [eaKey]: { loading: false, text: data.text, error: null } }));
    } catch {
      setEaState((s) => ({ ...s, [eaKey]: { loading: false, text: "", error: "Connection error" } }));
    }
  }, []);

  /**
   * Ask the best available model for today's brief.
   *
   * The live prices and the headlines the page already holds go up with the
   * request rather than being re-fetched on the server. Two reasons: the model
   * is then explaining the same numbers the reader can see on this screen
   * instead of a second set fetched a moment later, and the prompt has real
   * material to work from even when the provider cannot search.
   */
  const askNewsBrief = useCallback(async () => {
    // Nothing to spend and nothing shared by the deployment: open the key sheet
    // instead of sending a request whose only possible answer is "add a key".
    // The round trip cannot tell the reader anything they are not told here,
    // and it puts a failure on screen for something they have not done wrong.
    const held = Object.values(aiKeysRef.current || {}).some((v) => v && v.trim());
    if (!held && !aiSharedRef.current) {
      setBriefState({
        loading: false,
        needsKey: true,
        error: "The brief needs an AI key of your own. Add a Gemini or Groq key — both have a free tier — and it will work from then on.",
      });
      setAiKeysOpen(true);
      return;
    }

    setBriefState({ loading: true, error: null, needsKey: false });
    try {
      const res = await fetch("/api/news/brief", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          keys: aiKeysRef.current,
          prices: {
            NIFTY: pricesRef.current.NIFTY,
            SENSEX: pricesRef.current.SENSEX,
            GOLD: pricesRef.current.GOLD,
            SILVER: pricesRef.current.SILVER,
          },
          headlines: newsRef.current.slice(0, 18).map((n) => ({
            headline: n.headline,
            time: n.time,
            source: n.source,
          })),
          marketStatus: marketStatusRef.current
            ? `${marketStatusRef.current.label} — ${marketStatusRef.current.detail}`
            : null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setBriefState({ loading: false, error: data.error || "Could not get a brief", needsKey: Boolean(data.needsKey) });
        return;
      }
      setBrief(data);
      setBriefState({ loading: false, error: null, needsKey: false });
    } catch {
      setBriefState({ loading: false, error: "Connection error", needsKey: false });
    }
  }, []);

  const sendMsg = async () => {
    if (!chatInput.trim() || chatLoading) return;
    const text = chatInput.trim();
    setChatInput("");
    setMsgs((p) => [...p, { role: "user", content: text }]);
    setChatLoading(true);
    try {
      const portSummary = portfolio.length
        ? portfolio.map((p) => (p.buy > 0 ? `${p.name} @ ₹${p.buy}` : p.name)).join(", ")
        : "empty";
      const sys = `You are EA, an investing assistant for Indian markets (NSE) inside this app.
Focus on swing and long-term investing decisions, not intraday scalping.
When asked whether to buy/sell/hold a stock, weigh BOTH fundamentals (P/E, P/B, ROE, debt, growth, margins, analyst view) AND technicals (trend, RSI, support/resistance), plus recent news. Be concise and practical; always note it is suggestion-only, not financial advice.
Context — NIFTY ₹${fmt(prices.NIFTY?.cur ?? 0)} | RSI ${analyses.NIFTY?.rsi ?? "—"} | Theme ${theme}
User portfolio: ${portSummary}

This app tracks which stocks the user holds and what to do about them, not how
many shares. Never ask for or mention a quantity.

When the user asks to add, update, or remove holdings, emit a command:
<CMD>{"action":"addStock","value":{"name":"RELIANCE","price":2850,"sector":"Energy"}}</CMD>
<CMD>{"action":"updateStock","value":{"name":"RELIANCE","price":2900}}</CMD>
<CMD>{"action":"removeStock","value":{"name":"TCS"}}</CMD>

Other commands via <CMD>{"action":"...","value":"..."}</CMD>:
changeRefreshRate (seconds, ${REFRESH_MIN_S}-${REFRESH_MAX_S}), setTheme (dark|light), switchTab
Tabs: ${CHAT_TABS.join("|")}`;
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ system: sys, messages: [...msgs.slice(-8), { role: "user", content: text }], model: chatModel, keys: aiKeys }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMsgs((p) => [...p, { role: "assistant", content: `⚠️ ${data.error || "AI unavailable"}` }]);
        return;
      }
      const full = data.text ?? "Sorry, try again.";
      for (const match of full.matchAll(/<CMD>(.*?)<\/CMD>/gs)) execCmd(match[1].trim());
      setMsgs((p) => [...p, { role: "assistant", content: full.replace(/<CMD>.*?<\/CMD>/gs, "").trim() }]);
    } catch {
      setMsgs((p) => [...p, { role: "assistant", content: "⚠️ Connection error." }]);
    } finally {
      setChatLoading(false);
    }
  };

  // Returns null on success or a sentence explaining the refusal. The caller
  // shows it: silently doing nothing is what made the add box feel broken.
  const addWatchStock = useCallback((symbol) => {
    const sym = String(symbol || "").trim().toUpperCase().replace(/\.NS$/, "");
    if (!sym) return "Type a symbol first.";
    if (!/^[A-Z0-9&.-]{2,20}$/.test(sym)) return `"${sym}" is not a symbol.`;
    if (INDEX_ALIASES.has(sym)) {
      return `${sym} is an index the dashboard already tracks on Home — it is not something you can hold. For exposure to it, add a fund like NIFTYBEES.`;
    }
    // Four arguments, not five. This carried a `qty` of 0 in the second slot
    // until quantity stopped being tracked, and losing it shifted every
    // argument left: the sector became the number 0 and the type became
    // "Other", so a stock added with this button was stored as a kind of thing
    // that does not exist. It then failed to match the same symbol added by the
    // assistant, which stores a real type, and the tab grew a second row for a
    // stock it was already showing.
    upsertPortfolioStock(sym, 0, "Other", "stock");
    return null;
  }, [upsertPortfolioStock]);

  const requestNotifPerm = () => {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      Notification.requestPermission();
    }
  };

  const portfolioStocks = portfolio.filter((s) => s.type !== "mf" && !INDEX_ALIASES.has(s.name.toUpperCase()));

  const matchesSymbol = newsMentions;
  const portfolioNewsBySymbol = useMemo(() => {
    const map = {};
    for (const s of portfolioStocks) {
      map[s.name.toUpperCase()] = news.filter((n) => matchesSymbol(n, s.name));
    }
    return map;
  }, [portfolioSymbolsKey, news]);

  const portfolioSuggestionItems = useMemo(() => {
    const items = [];
    for (const stock of portfolioStocks) {
      const sym = stock.name.toUpperCase();
      const quote = stockQuotes[sym];
      const priceData = quote
        ? { cur: quote.current ?? stock.cur, prev: quote.previousClose ?? stock.buy }
        : { cur: stock.cur, prev: stock.buy };
      const suggestion = getPortfolioSuggestion({
        stock,
        analysis: portfolioAnalyses[sym],
        newsItems: portfolioNewsBySymbol[sym] || [],
        quote,
        fundamentals: portfolioFundamentals[sym],
        settings: sett,
        mode: "longterm",
      });
      pushSuggestionItem(items, {
        id: `hold-${sym}`,
        name: sym,
        // Named for the call actually computed below. It said "Swing + long"
        // while only ever running the positional one.
        mode: "Long term",
        call: suggestion,
        priceData,
        newsHeadline: latestNewsHeadline(sym, news),
      });
    }
    return sortPortfolioSuggestions(items);
  }, [
    sett,
    news,
    portfolioStocks,
    portfolioAnalyses,
    portfolioNewsBySymbol,
    stockQuotes,
    portfolioFundamentals,
  ]);

  // Log actionable portfolio suggestions (BUY/SELL) so we can track their outcomes.
  useEffect(() => {
    if (!hydrated) return;
    setPortfolioSignalLog((prev) => {
      let logs = prev;
      let changed = false;
      for (const it of portfolioSuggestionItems) {
        if ((it.action === "BUY" || it.action === "SELL")
          && it.confidence >= PORTFOLIO_LOG_MIN_CONFIDENCE
          && it.entry != null && it.target != null && it.stopLoss != null) {
          const entry = buildPortfolioSignalLogEntry({
            symbol: it.name,
            action: it.action,
            label: it.label,
            confidence: it.confidence,
            price: it.price,
            entry: it.entry,
            target: it.target,
            stopLoss: it.stopLoss,
            rr: it.rr,
            reason: it.reason,
          });
          const res = applyPortfolioLogUpdate(logs, entry);
          if (res.changed) { logs = res.logs; changed = true; }
        }
      }
      return changed ? logs : prev;
    });
  }, [hydrated, portfolioSuggestionItems]);

  // Grade logged stock predictions against each stock's daily price path.
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const grade = async () => {
      const open = portfolioLogRef.current.filter((e) => !e.outcome || e.outcome.status === "pending");
      if (!open.length) return;
      const symbols = [...new Set(open.map((e) => e.symbol))];
      const candlesBySym = {};
      await Promise.all(symbols.map(async (s) => { candlesBySym[s] = (await fetchStockCandles(s, "1d")) || []; }));
      if (cancelled) return;
      const now = Date.now();
      setPortfolioSignalLog((prev) => {
        let changed = false;
        const next = prev.map((e) => {
          if (e.outcome && e.outcome.status !== "pending") return e;
          const candles = candlesBySym[e.symbol];
          if (!candles?.length) return e;
          const outcome = evaluateSignalOutcome(e, candles, now, { windowMs: PORTFOLIO_EVAL_WINDOW_MS });
          if (!outcome) return e;
          const p = e.outcome;
          if (!p || p.status !== outcome.status || p.resultPct !== outcome.resultPct || p.mfePct !== outcome.mfePct || p.maePct !== outcome.maePct) {
            changed = true;
            return { ...e, outcome };
          }
          return e;
        });
        return changed ? next : prev;
      });
    };
    grade();
    const id = setInterval(grade, 90_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [hydrated]);

  const clearPortfolioLog = useCallback(() => {
    if (typeof window !== "undefined" && !window.confirm("Clear all stock prediction history?")) return;
    setPortfolioSignalLog([]);
  }, []);


  // ── TAB COMPONENTS ──
  const Dashboard = () => (
    <div style={{ padding: "0 14px 90px" }}>
      <div style={{ color: C.muted, fontSize: 11, fontWeight: 800, textTransform: "uppercase", margin: "2px 2px 8px" }}>Market outlook</div>
      <TrendPanel
        preOpen={trendCalls.preOpen}
        postOpen={trendCalls.postOpen}
        marketOpen={marketStatus?.open}
        C={C}
      />
      <SwingStatusCard
        name="NIFTY"
        badge="Scalp"
        call={niftyScalpCall}
        priceData={prices.NIFTY}
        decimals={0}
        onOpenDetail={() => setSelectedStock({ name: "NIFTY", type: "index" })}
        C={C}
        S={S}
      />
      <SwingStatusCard
        name="SENSEX"
        badge="Scalp"
        call={sensexScalpCall}
        priceData={prices.SENSEX}
        decimals={0}
        onOpenDetail={() => setSelectedStock({ name: "SENSEX", type: "index" })}
        C={C}
        S={S}
      />
      <SwingStatusCard
        name="GOLD"
        call={finalCalls.GOLD_swing}
        priceData={prices.GOLD}
        decimals={2}
        onOpenDetail={() => setSelectedStock({ name: "GOLD", type: "index" })}
        C={C}
        S={S}
      />
      <SwingStatusCard
        name="SILVER"
        call={finalCalls.SILVER_swing}
        priceData={prices.SILVER}
        decimals={2}
        onOpenDetail={() => setSelectedStock({ name: "SILVER", type: "index" })}
        C={C}
        S={S}
      />

      <div style={{ color: C.muted, fontSize: 11, fontWeight: 800, textTransform: "uppercase", margin: "16px 2px 8px" }}>AI agents</div>
      <AgentsPanel C={C} S={S} />
      <div style={{ color: C.muted, fontSize: 11, fontWeight: 800, textTransform: "uppercase", margin: "16px 2px 8px" }}>One-day options</div>
      <DayOptionsCard C={C} S={S} />
      <div style={{ color: C.muted, fontSize: 11, fontWeight: 800, textTransform: "uppercase", margin: "16px 2px 8px" }}>Your stocks · strongest first</div>
      {portfolioSuggestionItems.length === 0 ? (
        <div style={{ ...S.card, textAlign: "center", color: C.muted, padding: 18 }}>
          Add stocks in the Portfolio tab to see buy/sell suggestions here.
        </div>
      ) : (
        portfolioSuggestionItems.map((item) => (
          <PortfolioSuggestionCard
            key={item.id}
            item={item}
            onSelect={() => {
              const held = portfolio.find((p) => p.name.toUpperCase() === item.name.toUpperCase() && p.type !== "mf");
              setSelectedStock(held || { name: item.name, type: "stock" });
            }}
            C={C}
            S={S}
          />
        ))
      )}
    </div>
  );

  const NewsTab = () => (
    <div style={{ padding: "0 14px 90px" }}>
      <div style={{ ...S.card, padding: 12 }}>
        <div style={{ color: C.muted, fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 8 }}>Where things stand</div>
        {INSTRUMENT_KEYS.map((name) => {
          const p = prices[name];
          if (!p) return null;
          const ch = +(p.cur - p.prev).toFixed(2);
          const pc = +((ch / p.prev) * 100).toFixed(2);
          return (
            <div key={name} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: `1px solid ${C.dim}` }}>
              <div>
                <span style={{ color: C.text, fontWeight: 700, fontSize: 13 }}>{name}</span>
                {INSTRUMENT_SUB[name] && <div style={{ color: C.muted, fontSize: 9 }}>{INSTRUMENT_SUB[name]}</div>}
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ color: C.text, fontSize: 13 }}>₹{fmt(p.cur, name === "NIFTY" ? 0 : 2)}</div>
                <div style={{ color: ch >= 0 ? C.green : C.red, fontSize: 11 }}>{ch >= 0 ? "+" : ""}{fmt(ch, name === "NIFTY" ? 0 : 2)} ({pc >= 0 ? "+" : ""}{pc}%)</div>
              </div>
            </div>
          );
        })}
      </div>

      {/* The brief is the tab's main content, and it is asked for rather than
          loaded — it spends the reader's own AI key, so nothing is sent until
          they press the button. */}
      {!brief && !briefState.loading && (
        <div style={{ ...S.card, padding: 16, textAlign: "center" }}>
          <div style={{ color: C.text, fontWeight: 800, fontSize: 15, marginBottom: 6 }}>Today&apos;s market brief</div>
          <p style={{ color: C.muted, fontSize: 12, lineHeight: 1.6, margin: "0 0 14px" }}>
            NIFTY, the India market, gold and silver — read from the live web and
            organised into one page.
          </p>
          <button
            type="button"
            onClick={askNewsBrief}
            style={{ width: "100%", padding: 13, borderRadius: 12, background: `linear-gradient(135deg, ${C.green}, ${C.blue})`, color: "#000", border: "none", fontWeight: 800, fontSize: 14, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 7, boxShadow: `${C.glow} ${C.green}44` }}
          >
            <Zap size={16} /> Ask AI
          </button>
          {/* Said before the press, not after it. Pressing a button and being
              handed a setup task is a worse introduction than knowing what the
              button needs. */}
          <div style={{ color: C.muted, fontSize: 10, marginTop: 9, lineHeight: 1.5 }}>
            {aiConfigured
              ? `Using your ${aiConfiguredLabel} key`
              : aiShared
                ? "Using this deployment's shared key"
                : "Needs a free Gemini or Groq key — tapping this will ask for one"}
          </div>
        </div>
      )}

      {briefState.loading && (
        <div style={{ ...S.card, padding: 20, textAlign: "center" }}>
          <div style={{ color: C.text, fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Reading the market…</div>
          <div style={{ color: C.muted, fontSize: 11, lineHeight: 1.5 }}>
            Searching for today&apos;s NIFTY, gold and silver news. This takes a few seconds.
          </div>
        </div>
      )}

      {briefState.error && (
        <div style={{ ...S.card, borderColor: `${C.yellow}55`, padding: 12, marginBottom: 8 }}>
          <div style={{ color: C.text, fontSize: 12, lineHeight: 1.55, marginBottom: 10 }}>{briefState.error}</div>
          {/* Offers the key sheet only while there is still no key. Once one has
              been saved the obstacle is gone, and leaving the button on "Add a
              key" would send the reader back to a sheet they have already
              filled in rather than letting them retry. */}
          {briefState.needsKey && !hasAiKey ? (
            <button type="button" onClick={() => setAiKeysOpen(true)} style={{ width: "100%", padding: 10, borderRadius: 8, background: C.green, color: "#000", border: "none", fontWeight: 800, fontSize: 12, cursor: "pointer" }}>
              Add a key
            </button>
          ) : (
            <button type="button" onClick={askNewsBrief} style={{ width: "100%", padding: 10, borderRadius: 8, background: C.dim, border: `1px solid ${C.border}`, color: C.text, fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
              Try again
            </button>
          )}
        </div>
      )}

      {brief && !briefState.loading && (
        <>
          <BriefProvenance brief={brief} C={C} />

          {brief.sections?.map((s) => <BriefSection key={s.id} section={s} C={C} S={S} />)}

          {/* A reply that did not come back in the expected shape is still the
              answer the request paid for, so it is shown as written rather than
              dropped for failing to parse. */}
          {!brief.sections?.length && brief.unstructured?.length > 0 && (
            <BriefSection section={{ id: "raw", label: "Market brief", points: brief.unstructured }} C={C} S={S} />
          )}

          {brief.sources?.length > 0 && (
            <div style={{ ...S.card, padding: 12, marginBottom: 8 }}>
              <div style={{ color: C.muted, fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 8 }}>Sources</div>
              {brief.sources.slice(0, 10).map((s, i) => (
                <a key={i} href={s.url || undefined} target="_blank" rel="noopener noreferrer" style={{ display: "block", color: s.url ? C.blue : C.muted, fontSize: 11, lineHeight: 1.5, padding: "3px 0", textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {s.url ? "↗ " : ""}{s.title}
                </a>
              ))}
            </div>
          )}

          <div style={{ display: "flex", gap: 6, marginBottom: 14 }}>
            <button type="button" onClick={askNewsBrief} style={{ flex: 1, padding: 11, borderRadius: 10, background: C.dim, border: `1px solid ${C.border}`, color: C.text, fontWeight: 700, fontSize: 12, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
              <RefreshCw size={13} /> Ask again
            </button>
          </div>

          <p style={{ color: C.muted, fontSize: 10, lineHeight: 1.5, margin: "0 0 14px", textAlign: "center" }}>
            Written by an AI model from live prices and web results. Check anything
            you would trade on. Not financial advice.
          </p>
        </>
      )}

      <div style={{ color: C.muted, fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.4, margin: "4px 2px 8px" }}>
        Latest headlines
      </div>
      {news.length ? news.map((n) => <NewsCard key={n.id} n={n} onClick={setSelNews} C={C} />)
        : <div style={{ ...S.card, textAlign: "center", color: C.muted, fontSize: 12, padding: 16 }}>No headlines available right now.</div>}
    </div>
  );

  const SettingsTab = () => (
    <div style={{ padding: "0 14px 90px" }}>
      <div style={{ ...S.card, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {theme === "dark" ? <Moon size={16} color={C.muted} /> : <Sun size={16} color={C.yellow} />}
          <span style={{ color: C.text, fontWeight: 700 }}>Theme</span>
        </div>
        <Toggle on={theme === "light"} label="Light theme" onToggle={() => setTheme(theme === "dark" ? "light" : "dark")} C={C} />
      </div>

      <div style={S.card}>
        <div style={{ color: C.text, fontWeight: 700, marginBottom: 8 }}>Refresh · <span style={{ color: C.green }}>{refresh}s</span></div>
        <input type="range" min={REFRESH_MIN_S} max={REFRESH_MAX_S} value={refresh} onChange={(e) => setRefresh(+e.target.value)} style={{ width: "100%", accentColor: C.green }} />
      </div>

      <div style={S.card}>
        <div style={{ color: C.text, fontWeight: 700, marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}><Bell size={14} /> Alerts</div>
        {[{ k: "sound", l: "Sound" }, { k: "notification", l: "Notification" }].map(({ k, l }) => (
          <div key={k} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "9px 0", borderBottom: `1px solid ${C.dim}` }}>
            <span style={{ color: C.text, fontSize: 13 }}>{l}</span>
            <Toggle on={alerts[k]} label={`${k === "sound" ? "Sound" : "Notification"} alerts`} onToggle={() => { if (k === "notification") requestNotifPerm(); setAlerts((p) => ({ ...p, [k]: !p[k] })); }} C={C} />
          </div>
        ))}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "10px 0 2px" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ color: C.text, fontSize: 13 }}>Background alerts</div>
            <div style={{ color: C.muted, fontSize: 10, lineHeight: 1.45, marginTop: 3 }}>
              {!bgAlerts.loaded
                ? "Checking…"
                : !bgAlerts.configured
                  ? "Needs Upstash Redis on Vercel — see README."
                  : bgAlerts.enabled
                    ? "On — the server tracks NIFTY and messages you on Telegram even with this app closed."
                    : "Off — no Telegram messages. The server still logs and grades signals."}
            </div>
          </div>
          <Toggle on={bgAlerts.enabled} label="Background alerts" disabled={!bgAlerts.configured || !bgAlerts.admin} onToggle={toggleBackgroundAlerts} C={C} />
        </div>
        {bgAlerts.loaded && bgAlerts.configured && (
          <div style={{ padding: "10px 0 2px", borderTop: `1px solid ${C.border}`, marginTop: 10 }}>
            <div style={{ color: C.text, fontSize: 13 }}>Admin token</div>
            <div style={{ color: C.muted, fontSize: 10, lineHeight: 1.45, margin: "3px 0 8px" }}>
              {bgAlerts.admin
                ? "This device can change the alerts switch and the shared NIFTY log."
                : adminToken
                  ? "That token was refused. Check it matches ADMIN_TOKEN on the server."
                  : "Needed to change the alerts switch or the shared log. Set ADMIN_TOKEN on the server and enter the same value here."}
            </div>
            {adminToken ? (
              <button
                type="button"
                onClick={() => applyAdminToken("")}
                style={{ padding: "8px 12px", borderRadius: 8, background: C.dim, border: `1px solid ${C.border}`, color: C.text, fontSize: 12, fontWeight: 700, cursor: "pointer" }}
              >
                Forget token on this device
              </button>
            ) : (
              <form
                onSubmit={(e) => { e.preventDefault(); applyAdminToken(adminTokenInputRef.current?.value); }}
                style={{ display: "flex", gap: 8 }}
              >
                <input
                  ref={adminTokenInputRef}
                  type="password"
                  autoComplete="off"
                  aria-label="Admin token"
                  placeholder="ADMIN_TOKEN"
                  style={{ flex: 1, minWidth: 0, background: C.dim, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 10px", color: C.text, fontSize: 16 }}
                />
                <button
                  type="submit"
                  style={{ padding: "8px 12px", borderRadius: 8, background: C.green, border: "none", color: "#04240f", fontSize: 12, fontWeight: 700, cursor: "pointer" }}
                >
                  Save
                </button>
              </form>
            )}
          </div>
        )}
      </div>

      <div style={S.card}>
        <div style={{ color: C.text, fontWeight: 700, marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
          <MessageCircle size={14} /> Assistant
        </div>
        <p style={{ color: C.muted, fontSize: 10, lineHeight: 1.5, margin: "0 0 10px" }}>
          {aiConfigured
            ? `Ready — ${aiConfiguredLabel}.`
            : aiShared
              ? "Ready on this deployment's own key. Add yours to use it instead."
              : "Needs a key of your own. Free from Google AI Studio or Groq, kept on this device."}
        </p>
        <button
          onClick={() => setAiKeysOpen(true)}
          style={{ width: "100%", background: aiConfigured || aiShared ? C.dim : C.green, border: `1px solid ${C.border}`, borderRadius: 10, padding: "10px 12px", color: aiConfigured || aiShared ? C.text : "#04240f", fontWeight: 700, fontSize: 12, cursor: "pointer" }}
        >
          {aiConfigured ? "Manage keys" : "Add a key"}
        </button>
      </div>
    </div>
  );

  const NiftyLogTab = () => (
    <div style={{ padding: "0 14px 90px" }}>
      <div style={{ ...S.card, marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <Zap size={16} color={C.yellow} />
          <span style={{ color: C.text, fontWeight: 800, fontSize: 15 }}>NIFTY signal log</span>
        </div>
        <p style={{ color: C.muted, fontSize: 11, lineHeight: 1.5, margin: "0 0 10px" }}>
          Logs only high-conviction BUY/SELL signals ({NIFTY_LOG_MIN_CONFIDENCE}%+). Each prediction is graded against the real price path — it "passes" only after NIFTY moves at least {NIFTY_MIN_PASS_POINTS} points in its favour before hitting the stop-loss.
          {serverLogConfigured
            ? " Upstash sync is on — signals save to the server while you use the app."
            : " Add Upstash Redis + CRON_SECRET on Vercel to log in the background when the app is closed."}
        </p>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ color: C.muted, fontSize: 11 }}>
            {niftySignalLog.length} entries saved
            {serverLogConfigured && <span style={{ color: C.green }}> · server sync on</span>}
          </span>
          {niftySignalLog.length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (!window.confirm("Clear all NIFTY signal log entries?")) return;
                setNiftySignalLog([]);
                prevNiftyLogRef.current = null;
                if (adminRef.current.ok) {
                  fetch("/api/nifty-log", { method: "DELETE", headers: adminHeaders(adminRef.current.token) }).catch(() => {});
                }
              }}
              style={{ padding: "6px 10px", borderRadius: 6, background: `${C.red}18`, border: `1px solid ${C.red}44`, color: C.red, fontSize: 11, fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", gap: 4 }}
            >
              <Trash2 size={12} /> Clear log
            </button>
          )}
        </div>
      </div>

      {niftySignalLog.length > 0 && (() => {
        const stats = summarizeOutcomes(niftySignalLog);
        return (
          <div style={{ ...S.card, marginBottom: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 10 }}>
              <span style={{ color: C.text, fontWeight: 800, fontSize: 14 }}>Prediction accuracy</span>
              <span style={{ color: stats.winRate == null ? C.muted : stats.winRate >= 50 ? C.green : C.red, fontWeight: 900, fontSize: 18 }}>
                {stats.winRate == null ? "—" : `${stats.winRate}%`}
              </span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6 }}>
              {[
                { key: "passed", l: "Passed", v: stats.passed, c: C.green },
                { key: "failed", l: "Failed", v: stats.failed, c: C.red },
                { key: "active", l: "Active", v: stats.active, c: C.yellow },
                { key: "expired", l: "Expired", v: stats.expired, c: C.muted },
              ].map((s) => {
                const on = niftyLogFilter === s.key;
                return (
                  <button
                    key={s.key}
                    type="button"
                    onClick={() => setNiftyLogFilter((f) => (f === s.key ? "all" : s.key))}
                    aria-pressed={on}
                    style={{ background: on ? `${s.c}22` : C.dim, border: `1px solid ${on ? s.c : "transparent"}`, borderRadius: 8, padding: "8px 4px", textAlign: "center", cursor: "pointer" }}
                  >
                    <div style={{ color: s.c, fontWeight: 900, fontSize: 17 }}>{s.v}</div>
                    <div style={{ color: on ? s.c : C.muted, fontSize: 9, textTransform: "uppercase", fontWeight: 700 }}>{s.l}</div>
                  </button>
                );
              })}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, gap: 8 }}>
              <p style={{ color: C.muted, fontSize: 10, margin: 0, lineHeight: 1.4, flex: 1 }}>
                {niftyLogFilter === "all"
                  ? `Win rate = passed ÷ (passed + failed). A signal "passes" only after NIFTY moves ≥${NIFTY_MIN_PASS_POINTS} points in its favour before the stop-loss.`
                  : `Showing ${niftyLogFilter} signals.`}
              </p>
              {niftyLogFilter !== "all" && (
                <button type="button" onClick={() => setNiftyLogFilter("all")} style={{ flexShrink: 0, padding: "5px 10px", borderRadius: 6, background: C.dim, border: `1px solid ${C.border}`, color: C.text, fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
                  Show all
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {niftySignalLog.length === 0 ? (
        <div style={{ ...S.card, textAlign: "center", color: C.muted, padding: 24 }}>
          No NIFTY BUY/SELL signals logged yet. Entries appear when confidence reaches {NIFTY_LOG_MIN_CONFIDENCE}%+ during market hours
          {serverLogConfigured ? " — logging continues on the server when the app is closed." : " — keep the app open, or enable server logging on Vercel."}
        </div>
      ) : (() => {
        const shown = niftyLogFilter === "all" ? niftySignalLog : niftySignalLog.filter((e) => LOG_OUTCOME(e) === niftyLogFilter);
        if (!shown.length) {
          return <div style={{ ...S.card, textAlign: "center", color: C.muted, padding: 24 }}>No {niftyLogFilter} signals yet.</div>;
        }
        return shown.map((entry) => <NiftySignalLogRow key={entry.id} entry={entry} C={C} S={S} />);
      })()}
    </div>
  );

  const TABS = [
    { id: "dashboard", Icon: Home, label: "Home" },
    { id: "portfolio", Icon: Briefcase, label: "Portfolio" },
    { id: "invest", Icon: PieChart, label: "Invest" },
    { id: "news", Icon: Newspaper, label: "News" },
    { id: "niftylog", Icon: ScrollText, label: "NIFTY Log" },
    { id: "settings", Icon: Settings, label: "Settings" },
  ];

  // Called as functions, never rendered as <ActiveTab />. Each is redefined on
  // every App render, so as a component type it was a new type every time and
  // React remounted the whole tab on each price tick — breaking the refresh
  // slider mid-drag and any input mid-typing. They hold no hooks, so calling
  // them inline is exactly equivalent to inlining their JSX.
  const CONTENT = { dashboard: Dashboard, news: NewsTab, niftylog: NiftyLogTab, settings: SettingsTab };
  const renderActiveTab = CONTENT[tab];

  return (
    <div style={{ background: "transparent", minHeight: "100dvh", width: "100%", maxWidth: "min(100%, 960px)", margin: "0 auto", position: "relative", fontFamily: "'SF Pro Display',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif", paddingBottom: 96, color: C.text }}>
      <div style={{ ...glassStyle(C), borderTop: "none", borderLeft: "none", borderRight: "none", padding: "12px 16px", paddingTop: "max(12px, env(safe-area-inset-top))", display: "flex", justifyContent: "space-between", alignItems: "center", position: "sticky", top: 0, zIndex: 50 }}>
        <div>
          <div style={{ fontWeight: 900, fontSize: 20, letterSpacing: -0.3, background: `linear-gradient(95deg, ${C.green}, ${C.blue})`, WebkitBackgroundClip: "text", backgroundClip: "text", WebkitTextFillColor: "transparent", display: "inline-block" }}>⚡ ScalpAI</div>
          <div style={{ color: C.muted, fontSize: 10 }}>{marketStatus.label} · {marketStatus.detail}</div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <div title={liveError || ""} style={{ display: "flex", alignItems: "center", gap: 5, background: isLive ? `${C.green}18` : `${C.yellow}18`, border: `1px solid ${isLive ? C.green : C.yellow}45`, borderRadius: 999, padding: "5px 11px", boxShadow: `${C.glow} ${isLive ? C.green : C.yellow}33` }}>
            <div style={{ width: 6, height: 6, borderRadius: "50%", background: isLive ? C.green : C.yellow }} />
            <span style={{ color: isLive ? C.green : C.yellow, fontSize: 11, fontWeight: 700 }}>{isLive ? "LIVE" : "DEMO"}</span>
          </div>
          <button onClick={() => setTab("news")} aria-label="News" style={{ background: tab === "news" ? `${C.yellow}2e` : `${C.yellow}14`, border: `1px solid ${C.yellow}55`, borderRadius: 999, padding: "6px 11px", color: C.yellow, cursor: "pointer", display: "flex", alignItems: "center", gap: 5 }}>
            <Newspaper size={14} /><span style={{ fontSize: 11, fontWeight: 700 }}>News</span>
          </button>
          <button onClick={() => setTab("niftylog")} aria-label="NIFTY Log" style={{ background: tab === "niftylog" ? `${C.green}2e` : `${C.green}14`, border: `1px solid ${C.green}55`, borderRadius: 999, padding: "6px 11px", color: C.green, cursor: "pointer", display: "flex", alignItems: "center", gap: 5 }}>
            <ScrollText size={14} /><span style={{ fontSize: 11, fontWeight: 700 }}>Log</span>
          </button>
          <button onClick={() => setChatOpen(true)} style={{ background: `linear-gradient(135deg, ${C.blue}33, ${C.blue}1a)`, border: `1px solid ${C.blue}66`, borderRadius: 999, padding: "6px 13px", color: C.blue, cursor: "pointer", display: "flex", alignItems: "center", gap: 5, boxShadow: `${C.glow} ${C.blue}33` }}>
            <MessageCircle size={14} /><span style={{ fontSize: 11, fontWeight: 700 }}>AI</span>
          </button>
        </div>
      </div>

      <div style={{ padding: "14px 16px 6px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ width: 4, height: 22, borderRadius: 4, background: `linear-gradient(180deg, ${C.green}, ${C.blue})` }} />
          <span style={{ color: C.text, fontWeight: 900, fontSize: 22, letterSpacing: -0.3 }}>{TABS.find((t) => t.id === tab)?.label}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 5, color: C.muted, fontSize: 11, background: `${C.dim}99`, border: `1px solid ${C.glassBorder}`, borderRadius: 999, padding: "4px 10px" }}><RefreshCw size={11} /> {refresh}s</div>
      </div>

      <div key={tab} style={{ paddingTop: 8, animation: "saIn .28s ease" }}>
        {tab === "portfolio" ? (
          <PortfolioTab
            portfolio={portfolio}
            suggestionItems={portfolioSuggestionItems}
            analysisSettled={analysesFor === portfolioSymbolsKey && portfolioSymbolsKey !== ""}
            analysedSymbols={portfolioAnalyses}
            portfolioFundamentals={portfolioFundamentals}
            portfolioSignalLog={portfolioSignalLog}
            onSelectStock={setSelectedStock}
            onAddSymbol={addWatchStock}
            onRemoveStock={removePortfolioStock}
            onClearLog={clearPortfolioLog}
            C={C}
            S={S}
          />
        ) : tab === "invest" ? (
          <InvestTab C={C} S={S} />
        ) : (
          renderActiveTab && renderActiveTab()
        )}
      </div>

      <div style={{ position: "fixed", bottom: "max(14px, env(safe-area-inset-bottom))", left: 0, right: 0, margin: "0 auto", width: "calc(100% - 28px)", maxWidth: "min(calc(100% - 28px), 460px)", zIndex: 50, ...glassStyle(C), borderRadius: 22, display: "flex", justifyContent: "space-around", padding: "8px 6px", boxShadow: C.shadow }}>
        {TABS.filter((t) => t.id !== "news" && t.id !== "niftylog").map(({ id, Icon, label }) => {
          const active = tab === id;
          return (
            <button key={id} onClick={() => setTab(id)} style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", gap: 3, padding: "8px 12px", borderRadius: 16, background: active ? `linear-gradient(135deg, ${C.green}26, ${C.blue}14)` : "transparent", border: active ? `1px solid ${C.green}44` : "1px solid transparent", cursor: "pointer", minWidth: 0, boxShadow: active ? `${C.glow} ${C.green}33` : "none" }}>
              <Icon size={19} color={active ? C.green : C.muted} />
              <span style={{ fontSize: 9, color: active ? C.green : C.muted, fontWeight: active ? 800 : 500 }}>{label}</span>
            </button>
          );
        })}
      </div>

      {selectedStock && (
        <StockDetailModal
          key={selectedStock.id ?? selectedStock.name}
          stock={selectedStock}
          news={news}
          sett={sett}
          macroCalls={macroCalls}
          strategySplits={strategyCalls}
          eaState={eaState}
          onAskEA={askEA}
          onRefreshInstrument={refreshInstrument}
          onClose={() => setSelectedStock(null)}
          C={C}
          S={S}
        />
      )}

      {aiKeysOpen && (
        <AiKeysSheet
          keys={aiKeys}
          meta={aiKeyMeta}
          shared={aiShared}
          onSave={applyAiKey}
          onClear={forgetAiKey}
          onClose={() => setAiKeysOpen(false)}
          C={C}
          S={S}
        />
      )}

      {selNews && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", backdropFilter: "blur(4px)", WebkitBackdropFilter: "blur(4px)", zIndex: 200, display: "flex", alignItems: "flex-end" }} onClick={() => setSelNews(null)}>
          <div onClick={(e) => e.stopPropagation()} style={{ ...glassStyle(C), borderRadius: "22px 22px 0 0", padding: 20, width: "100%", maxHeight: "72vh", overflowY: "auto", boxShadow: C.shadow }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 12 }}>
              <span style={{ color: C.green, fontSize: 11, fontWeight: 700 }}>
                {selNews.cat}{selNews.source ? ` · ${selNews.source}` : ""} · {selNews.time}
              </span>
              <button onClick={() => setSelNews(null)} style={{ background: C.dim, border: "none", color: C.muted, cursor: "pointer", borderRadius: 6, padding: 4 }}><X size={16} /></button>
            </div>
            <p style={{ color: C.text, fontWeight: 700, fontSize: 16, marginBottom: 14 }}>{selNews.headline}</p>
            {/* The feed carries a headline and no body, so the summary paragraph
                that used to sit here printed the headline a second time. The
                article itself is the thing worth offering. */}
            {selNews.link && (
              <a href={selNews.link} target="_blank" rel="noopener noreferrer" style={{ display: "block", textAlign: "center", padding: 11, borderRadius: 10, background: C.green, color: "#000", fontWeight: 800, fontSize: 13, textDecoration: "none", marginBottom: 12 }}>
                Read the full story ↗
              </a>
            )}
          </div>
        </div>
      )}

      {chatOpen && (
        <div style={{ position: "fixed", inset: 0, zIndex: 200, display: "flex", flexDirection: "column", background: C.bg, backgroundImage: C.bgGrad }}>
          <div style={{ ...glassStyle(C), borderTop: "none", borderLeft: "none", borderRight: "none", padding: "14px 16px", paddingTop: "max(14px, env(safe-area-inset-top))", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: C.text, fontWeight: 800, fontSize: 15 }}>⚡ AI Assistant</div>
              <div style={{ color: C.muted, fontSize: 10, marginBottom: 8 }}>
                {chatProviderLabel}
              </div>
              <select
                value={chatModel}
                onChange={(e) => setChatModel(e.target.value)}
                style={{ width: "100%", maxWidth: 280, padding: "6px 10px", borderRadius: 8, background: C.dim, color: C.text, border: `1px solid ${C.border}`, fontSize: 16, outline: "none" }}
              >
                {chatModelChoices.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </div>
            <button onClick={() => setChatOpen(false)} style={{ background: C.dim, border: "none", color: C.muted, cursor: "pointer", borderRadius: 8, padding: 6, flexShrink: 0 }}><X size={18} /></button>
          </div>
          <div style={{ flex: 1, overflowY: "auto", padding: 16 }}>
            {msgs.map((m, i) => (
              <div key={i} style={{ display: "flex", justifyContent: m.role === "user" ? "flex-end" : "flex-start", marginBottom: 14 }}>
                <div style={{ maxWidth: "82%", background: m.role === "user" ? `${C.blue}22` : C.card, border: `1px solid ${m.role === "user" ? C.blue + "45" : C.border}`, borderRadius: m.role === "user" ? "16px 4px 16px 16px" : "4px 16px 16px 16px", padding: "10px 14px" }}>
                  <div style={{ color: C.text, fontSize: 13, lineHeight: 1.55, whiteSpace: "pre-wrap" }}>{m.content}</div>
                </div>
              </div>
            ))}
            {chatLoading && <div style={{ color: C.muted, fontSize: 12 }}>Thinking…</div>}
            <div ref={chatEnd} />
          </div>
          <div style={{ ...glassStyle(C), borderBottom: "none", borderLeft: "none", borderRight: "none", padding: "10px 16px max(16px, env(safe-area-inset-bottom))", display: "flex", gap: 8 }}>
            <input value={chatInput} onChange={(e) => setChatInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendMsg()} placeholder="Ask or control the app…" aria-label="Message the assistant" style={{ flex: 1, padding: 12, borderRadius: 14, background: C.dim, color: C.text, border: `1px solid ${C.glassBorder}`, fontSize: 16, outline: "none" }} />
            <button onClick={sendMsg} disabled={chatLoading} style={{ padding: "12px 14px", borderRadius: 14, background: chatLoading ? C.dim : `linear-gradient(135deg, ${C.green}, ${C.blue})`, border: "none", cursor: chatLoading ? "not-allowed" : "pointer", boxShadow: chatLoading ? "none" : `${C.glow} ${C.green}44` }}><Send size={18} color={chatLoading ? C.muted : "#000"} /></button>
          </div>
        </div>
      )}

      <style>{`
        html, body { margin: 0; padding: 0; min-height: 100%; overflow-x: hidden; overflow-y: auto; -webkit-overflow-scrolling: touch; background: ${C.bg}; background-image: ${C.bgGrad}; background-attachment: fixed; background-repeat: no-repeat; color: ${C.text}; }
        * { -webkit-tap-highlight-color: transparent; box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; height: 4px; }
        ::-webkit-scrollbar-thumb { background: ${C.border}; border-radius: 4px; }
        ::-webkit-scrollbar-track { background: transparent; }
        input[type=range] { cursor: pointer; accent-color: ${C.green}; }
        button { transition: transform .12s ease, background .2s ease, border-color .2s ease, box-shadow .2s ease; }
        button:active { transform: scale(0.97); }
        @keyframes saIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes saSpin { to { transform: rotate(360deg); } }
      `}</style>
    </div>
  );
}
