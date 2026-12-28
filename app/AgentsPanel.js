"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { loadAiKeys } from "./lib/aiKeys";
import { loadAdminToken, adminHeaders } from "./lib/adminToken";
import {
  AGENT_SYMBOLS, AGENT_INTERVALS, DEFAULT_AGENT_SETTINGS,
  agentPace, cleanAgentSettings, verdictHeadline,
} from "./lib/agentsView";

const SETTINGS_KEY = "scalpai-agents-settings";
const POLL_RUNNING_MS = 4000;
const POLL_IDLE_MS = 15000;

/**
 * The AI agents card on Home.
 *
 * The agents themselves run in the Python agents server on this machine. This
 * card starts and stops them and shows what the judge last said. When that
 * server is not running, it says so and gives the command that starts it.
 */
export default function AgentsPanel({ C, S }) {
  const [state, setState] = useState(null); // null until the first answer
  const [settings, setSettings] = useState(DEFAULT_AGENT_SETTINGS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    try { setSettings(cleanAgentSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null"))); } catch { /* private mode */ }
    return () => { alive.current = false; };
  }, []);

  const update = (patch) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  };

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/agents", { cache: "no-store" });
      const body = await res.json();
      if (alive.current) setState(body);
      return body;
    } catch {
      if (alive.current) setState({ reachable: false, running: false, startCommand: "./start.sh agents", dashboardDown: true });
      return null;
    }
  }, []);

  const running = Boolean(state?.running);
  useEffect(() => {
    refresh();
    const id = setInterval(refresh, running ? POLL_RUNNING_MS : POLL_IDLE_MS);
    return () => clearInterval(id);
  }, [refresh, running]);

  const send = async (action) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...adminHeaders(loadAdminToken()) },
        body: JSON.stringify(action === "start"
          ? { action, settings: cleanAgentSettings(settings), keys: loadAiKeys() }
          : { action }),
      });
      const body = await res.json();
      if (res.ok || body.reachable === false) setState(body);
      if (!res.ok && body.reachable !== false) setError(body.error || "The request failed.");
    } catch {
      setError("Could not reach the dashboard server.");
    } finally {
      setBusy(false);
    }
  };

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(state?.startCommand || "./start.sh agents");
      setCopied(true);
      setTimeout(() => alive.current && setCopied(false), 1500);
    } catch { /* clipboard blocked: the command is on screen to type */ }
  };

  const reachable = state?.reachable === true;
  const latest = state?.latest;
  const head = verdictHeadline(latest);
  const tone = { buy: C.green, sell: C.red, wait: C.yellow, idle: C.muted }[head.tone];
  const pace = agentPace(settings.interval);
  const n2 = (x) => (x == null ? "—" : Number(x).toLocaleString("en-IN", { maximumFractionDigits: 2 }));
  const clock = (ms) => new Date(ms).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

  const pill = (active) => ({ background: active ? `${C.green}26` : "transparent", border: `1px solid ${active ? C.green + "66" : C.glassBorder}`, color: active ? C.green : C.muted, borderRadius: 999, padding: "4px 10px", fontSize: 11, fontWeight: 700, cursor: "pointer" });
  const field = { background: C.dim, border: `1px solid ${C.glassBorder}`, borderRadius: 10, color: C.text, padding: "8px 10px", fontSize: 13, minWidth: 0, width: "100%", boxSizing: "border-box", fontFamily: "inherit" };
  const label = { color: C.muted, fontSize: 10, textTransform: "uppercase", marginBottom: 4 };
  const mainColor = running ? C.red : C.green;

  return (
    <div style={{ ...S.card, marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: 999, flex: "none", background: running ? C.green : reachable ? C.yellow : C.muted, boxShadow: running ? `0 0 8px ${C.green}` : "none" }} />
          <div style={{ fontWeight: 800, fontSize: 15 }}>AI agents</div>
          <span style={{ color: C.muted, fontSize: 11 }}>{state == null ? "checking…" : running ? "running" : reachable ? "ready" : "server not running"}</span>
        </div>
        <button
          onClick={() => (reachable ? send(running ? "stop" : "start") : refresh())}
          disabled={busy || state == null}
          style={{ background: `${mainColor}26`, border: `1px solid ${mainColor}88`, color: mainColor, borderRadius: 999, padding: "8px 18px", fontSize: 13, fontWeight: 800, cursor: busy ? "wait" : "pointer", opacity: busy || state == null ? 0.6 : 1 }}
        >
          {busy ? "…" : running ? "Stop agents" : "Start agents"}
        </button>
      </div>

      {state != null && !reachable && (
        <div role="status" style={{ marginTop: 10, padding: "10px 12px", borderRadius: 12, border: `1px solid ${C.yellow}55`, background: `${C.yellow}14` }}>
          <div style={{ color: C.yellow, fontWeight: 800, fontSize: 13 }}>
            {state.dashboardDown ? "The dashboard server is not answering" : "Start the agents server first"}
          </div>
          <div style={{ color: C.muted, fontSize: 12, marginTop: 4, lineHeight: 1.5 }}>
            The agents run in a small server on this computer, and it is not running. Open a terminal in the ScalpAI folder and run:
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8, flexWrap: "wrap" }}>
            <code style={{ background: C.dim, border: `1px solid ${C.glassBorder}`, borderRadius: 8, padding: "6px 10px", fontSize: 13, color: C.text }}>{state.startCommand}</code>
            <button onClick={copyCommand} style={pill(false)}>{copied ? "Copied" : "Copy"}</button>
            <button onClick={refresh} style={pill(true)}>Check again</button>
          </div>
          <div style={{ color: C.muted, fontSize: 11, marginTop: 8 }}>Leave that terminal open, then press Start agents.</div>
        </div>
      )}

      {error && (
        <div role="alert" style={{ marginTop: 10, padding: "8px 10px", borderRadius: 12, border: `1px solid ${C.red}55`, background: `${C.red}14`, color: C.red, fontSize: 12 }}>{error}</div>
      )}

      {reachable && !running && (
        <div style={{ marginTop: 12 }}>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {AGENT_SYMBOLS.map((s) => <button key={s} onClick={() => update({ symbol: s })} style={pill(settings.symbol === s)}>{s}</button>)}
            <span style={{ width: 8 }} />
            {AGENT_INTERVALS.map((i) => <button key={i} onClick={() => update({ interval: i })} style={pill(settings.interval === i)}>{i} bars</button>)}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8, marginTop: 10 }}>
            <div>
              <div style={label}>Signal only above confidence (%)</div>
              <input inputMode="numeric" aria-label="Minimum confidence" value={settings.minConfidence} onChange={(e) => update({ minConfidence: e.target.value.replace(/\D/g, "") })} onBlur={() => update(cleanAgentSettings(settings))} style={field} />
            </div>
            <div>
              <div style={label}>Stop after rounds</div>
              <input inputMode="numeric" aria-label="Maximum rounds" value={settings.maxRounds} onChange={(e) => update({ maxRounds: e.target.value.replace(/\D/g, "") })} onBlur={() => update(cleanAgentSettings(settings))} style={field} />
            </div>
          </div>
          <div style={{ marginTop: 10 }}>
            <div style={label}>Your own strategies for the agents to check (optional)</div>
            <textarea aria-label="Your strategies" rows={3} maxLength={2000} value={settings.strategies} onChange={(e) => update({ strategies: e.target.value })} placeholder="e.g. Buy pullbacks to EMA21 in an uptrend. Fade a gap that fails in the first 30 minutes." style={{ ...field, resize: "vertical" }} />
          </div>
          <div style={{ color: C.muted, fontSize: 11, marginTop: 8, lineHeight: 1.5 }}>
            One round per closed {settings.interval} bar: about {pace.roundsPerHour} rounds and {pace.callsPerHour} AI calls an hour, on your Gemini or Groq key.
          </div>
        </div>
      )}

      {reachable && state.status && (
        <div style={{ color: C.muted, fontSize: 12, marginTop: 10, lineHeight: 1.5 }}>
          {state.status}
          {state.rounds > 0 && ` Round ${state.rounds}${state.config ? ` of ${state.config.maxRounds}` : ""} · ${state.calls} AI calls · ${(state.tokensIn + state.tokensOut).toLocaleString("en-IN")} tokens.`}
        </div>
      )}
      {reachable && state.lastError && (
        <div style={{ color: C.red, fontSize: 11, marginTop: 6 }}>Last AI error: {state.lastError}</div>
      )}

      {reachable && latest && (
        <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 12, border: `1px solid ${tone}55`, background: `${tone}14` }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "baseline" }}>
            <div style={{ color: tone, fontWeight: 900, fontSize: 16 }}>{head.title}</div>
            <div style={{ color: C.muted, fontSize: 11 }}>{latest.symbol} {n2(latest.price)} · bar {latest.barDate} {latest.barTime} · answered {clock(latest.at)}{latest.marketOpen ? "" : " · market closed"}</div>
          </div>
          {latest.signal && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8, marginTop: 8 }}>
              {[["Entry", latest.entry, C.text], ["Stop", latest.stop, C.red], ["Target", latest.target, C.green], ["Reward : risk", latest.rewardToRisk, C.text]].map(([l, x, col]) => (
                <div key={l} style={{ background: C.dim, borderRadius: 10, padding: "6px 8px", minWidth: 0 }}>
                  <div style={{ color: C.muted, fontSize: 10, textTransform: "uppercase" }}>{l}</div>
                  <div style={{ color: col, fontWeight: 800, fontSize: 14 }}>{n2(x)}</div>
                </div>
              ))}
            </div>
          )}
          <div style={{ color: C.text, fontSize: 13, marginTop: 8, lineHeight: 1.5, overflowWrap: "anywhere" }}>{latest.reason}</div>
          {[["Buy case", latest.buyCase], ["Sell case", latest.sellCase]].map(([title, text]) => text && (
            <details key={title} style={{ marginTop: 8 }}>
              <summary style={{ color: C.muted, fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{title}</summary>
              <div style={{ color: C.muted, fontSize: 12, marginTop: 6, lineHeight: 1.55, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</div>
            </details>
          ))}
          <div style={{ color: C.muted, fontSize: 10, marginTop: 8 }}>Answered by {latest.provider} · {latest.model}</div>
        </div>
      )}

      {reachable && state.history?.length > 1 && (
        <div style={{ marginTop: 10 }}>
          <div style={label}>Earlier rounds</div>
          {state.history.slice(1, 9).map((h) => {
            const t = verdictHeadline(h);
            const col = { buy: C.green, sell: C.red, wait: C.muted, idle: C.muted }[t.tone];
            return (
              <div key={h.at} style={{ display: "flex", gap: 10, fontSize: 12, padding: "4px 0", borderTop: `1px solid ${C.glassBorder}`, minWidth: 0 }}>
                <span style={{ color: C.muted, flex: "none" }}>{h.barDate} {h.barTime}</span>
                <span style={{ color: col, fontWeight: 800, flex: "none", width: 38 }}>{h.signal ? h.action : "WAIT"}</span>
                <span style={{ color: C.muted, flex: "none" }}>{n2(h.price)}</span>
                <span style={{ color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{h.reason}</span>
              </div>
            );
          })}
        </div>
      )}

      <div style={{ color: C.muted, fontSize: 10, marginTop: 10, lineHeight: 1.5 }}>
        Three AI roles per round: one argues for buying, one for selling, a judge decides. They read raw bars and plain indicators, not this app&apos;s strategy vote.
        This is an opinion, not advice, and it has not been backtested. Nothing is ordered for you. Every answer is saved to engine/var/agents/verdicts.jsonl so it can be checked later.
      </div>
    </div>
  );
}
