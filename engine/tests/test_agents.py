"""The agents: what they are shown, what counts as a signal, and when they stop.

No test here calls a model or a broker. The provider is a fake that returns
canned text, because the things worth pinning are the rules around the model:
a bad verdict must become WAIT, and the loop must stop spending on its own.
"""
from __future__ import annotations

import json
import threading
import time
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from engine.agents import debate
from engine.agents.llm import Chain, LLMError, Reply, chain_from_keys
from engine.agents.runner import AgentRunner, AlreadyRunning, MarketView, RunConfig
from engine.agents.server import GUARD_HEADER, make_handler
from engine.agents.snapshot import build_snapshot

DAY_MS = 86_400_000
#: 09:15 IST on Mon 21 Dec 2026, in epoch milliseconds.
OPEN_MS = 1_797_824_700_000


def bars(n: int = 60, start: float = 25_000.0, step: float = 2.0, day0: int = OPEN_MS) -> list[dict]:
    """Two sessions of 5-minute bars: 30 on the first day, the rest on the next."""
    out = []
    for i in range(n):
        base = day0 if i < 30 else day0 + DAY_MS
        k = i if i < 30 else i - 30
        ts = base + k * 300_000
        c = start + i * step
        mins = 9 * 60 + 15 + k * 5
        out.append({"ts": ts, "o": c - 1, "h": c + 3, "l": c - 4, "c": c, "vol": 0,
                    "t": f"{mins // 60:02d}:{mins % 60:02d}"})
    return out


# -- snapshot ---------------------------------------------------------------

def test_snapshot_reports_price_levels_and_recent_bars():
    rows = bars()
    text = build_snapshot("NIFTY", "5m", rows, vix=13.6)
    assert "Price: 25118.00" in text
    assert "India VIX: 13.60" in text
    # Previous session: bars 0..29, highs c+3, lows c-4.
    assert "Previous session: high 25061.00, low 24996.00, close 25058.00" in text
    assert "Today: open 25059.00" in text
    assert "Opening range (first 15 min): 25056.00 to 25067.00" in text
    assert text.count("\n09:") + text.count("\n10:") + text.count("\n11:") >= 12


def test_snapshot_never_mentions_the_dashboard_strategy():
    text = build_snapshot("NIFTY", "5m", bars()).lower()
    for word in ("suggestion", "confidence", "signal", "buy", "sell"):
        assert word not in text


def test_snapshot_needs_bars():
    with pytest.raises(ValueError):
        build_snapshot("NIFTY", "5m", bars(1))


# -- verdict rules ----------------------------------------------------------

def judge(**fields) -> str:
    return json.dumps({"action": "BUY", "confidence": 80, "entry": 25000, "stop": 24970,
                       "target": 25060, "reason": "Trend and breakout agree.", **fields})


def test_sound_buy_is_a_signal():
    v = debate.parse_verdict(judge(), price=25000)
    assert v.signal and v.action == "BUY" and v.reward_to_risk == 2.0


def test_sound_sell_is_a_signal():
    v = debate.parse_verdict(judge(action="SELL", stop=25030, target=24940), price=25000)
    assert v.signal and v.action == "SELL" and v.reward_to_risk == 2.0


@pytest.mark.parametrize("fields,fragment", [
    ({"confidence": 60}, "below your 70% bar"),
    ({"target": 25020}, "reward is only"),
    ({"stop": 25010}, "wrong sides"),
    ({"entry": 25400, "stop": 25370, "target": 25460}, "away from the price"),
    ({"stop": None}, "without usable levels"),
    ({"entry": "soon"}, "without usable levels"),
])
def test_unsound_calls_become_wait(fields, fragment):
    v = debate.parse_verdict(judge(**fields), price=25000)
    assert v.action == "WAIT" and not v.signal and v.entry is None
    assert fragment in v.reason


def test_wait_and_garbage_are_wait():
    assert debate.parse_verdict(judge(action="WAIT"), 25000).action == "WAIT"
    assert debate.parse_verdict(judge(action="STRONG BUY"), 25000).action == "WAIT"
    for text in ("", "I think buy", "[1, 2]", "{not json}"):
        v = debate.parse_verdict(text, 25000)
        assert v.action == "WAIT" and not v.signal


def test_judge_json_is_found_inside_surrounding_text():
    v = debate.parse_verdict("Here you go:\n```json\n" + judge() + "\n```", 25000)
    assert v.signal


def test_user_strategies_reach_both_prompts_and_are_capped():
    p = debate.advocate_prompt("SNAP", "  buy dips to EMA21  ")
    assert "SNAP" in p and "buy dips to EMA21" in p
    assert debate.advocate_prompt("SNAP", "") == "SNAP"
    assert len(debate.clean_strategies("x" * 5000)) == debate.MAX_STRATEGY_CHARS
    j = debate.judge_prompt("SNAP", "BULL", "BEAR", "fade gaps")
    assert all(s in j for s in ("SNAP", "BULL", "BEAR", "fade gaps"))


# -- request validation -----------------------------------------------------

def test_run_config_defaults_and_limits():
    c = RunConfig.from_request({})
    assert (c.symbol, c.interval, c.min_confidence, c.max_rounds) == ("NIFTY", "5m", 70, 60)
    for bad in ({"symbol": "TSLA"}, {"interval": "2m"}, {"minConfidence": 10},
                {"maxRounds": 0}, {"maxRounds": 100000}, {"maxRounds": "many"}):
        with pytest.raises(ValueError):
            RunConfig.from_request(bad)


# -- provider chain ---------------------------------------------------------

def test_chain_falls_back_and_reports_every_failure():
    def broken(*_):
        raise LLMError("quota")

    def works(system, prompt, max_tokens, as_json):
        return Reply("ok", "groq", "m", 5, 7)

    assert Chain([("gemini", broken), ("groq", works)]).complete("s", "p").text == "ok"
    with pytest.raises(LLMError, match="gemini: quota"):
        Chain([("gemini", broken)]).complete("s", "p")


def test_chain_needs_a_key(monkeypatch):
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY"):
        monkeypatch.setenv(name, "")
    with pytest.raises(LLMError, match="No AI key"):
        chain_from_keys({"gemini": "your_gemini_api_key_here"})
    assert chain_from_keys({"groq": "gsk_abc"}).names == ["groq"]


# -- the loop ---------------------------------------------------------------

class FakeChain(Chain):
    def __init__(self, judge_text: str = judge(entry=25118, stop=25088, target=25178), fail: bool = False):
        self.calls: list[str] = []
        self.judge_text = judge_text
        self.fail = fail

    @property
    def names(self):
        return ["fake"]

    def complete(self, system, prompt, max_tokens=1200, as_json=False):
        self.calls.append("judge" if as_json else "advocate")
        if self.fail:
            raise LLMError("provider down")
        return Reply(self.judge_text if as_json else "A case. Strength: 6/10", "fake", "m", 100, 20)


class FakeMarket:
    def __init__(self, market_open: bool = True, stale: bool = False, n: int = 60):
        self.rows = bars(n)
        self.market_open = market_open
        self.stale = stale

    def add_bar(self):
        last = self.rows[-1]
        self.rows.append({**last, "ts": last["ts"] + 300_000, "c": last["c"] + 2})

    def __call__(self, symbol, interval):
        return MarketView(list(self.rows), [], 13.5, self.stale, self.market_open)


def wait_for(cond, timeout: float = 5.0):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.01)
    return False


def make(market, tmp_path, age_days: float = 0.1):
    """A runner whose clock sits `age_days` after the market's newest bar."""
    now = lambda: market.rows[-1]["ts"] / 1000 + age_days * 86_400
    return AgentRunner(market, log_path=tmp_path / "v.jsonl", poll_seconds=0.01, now=now)


def test_old_archive_is_refused_when_the_market_is_closed(tmp_path):
    chain = FakeChain()
    runner = make(FakeMarket(market_open=False), tmp_path, age_days=120)
    runner.start(RunConfig(), chain)
    runner.join(5)
    status = runner.state()["status"]
    assert "is from 22 Dec 2026" in status and "./start.sh sync" in status
    assert chain.calls == []


def test_a_weekend_old_bar_is_still_analysed(tmp_path):
    chain = FakeChain()
    runner = make(FakeMarket(market_open=False), tmp_path, age_days=3)
    runner.start(RunConfig(), chain)
    runner.join(5)
    assert runner.state()["rounds"] == 1 and runner.state()["latest"]["barDate"] == "22 Dec"


def test_closed_market_runs_one_round_then_stops(tmp_path):
    chain = FakeChain()
    runner = make(FakeMarket(market_open=False), tmp_path)
    runner.start(RunConfig(), chain)
    runner.join(5)
    s = runner.state()
    assert not s["running"] and "market is closed" in s["status"]
    assert s["rounds"] == 1 and s["calls"] == 3
    assert sorted(chain.calls) == ["advocate", "advocate", "judge"]
    assert s["tokensIn"] == 300 and s["tokensOut"] == 60
    assert s["latest"]["action"] == "BUY" and s["latest"]["signal"] is True
    assert s["latest"]["buyCase"] and "buyCase" not in s["history"][0]
    logged = [json.loads(line) for line in (tmp_path / "v.jsonl").read_text().splitlines()]
    assert len(logged) == 1 and logged[0]["price"] == s["latest"]["price"]


def test_one_round_per_bar_and_stops_at_the_round_limit(tmp_path):
    market, chain = FakeMarket(), FakeChain()
    runner = make(market, tmp_path)
    runner.start(RunConfig(max_rounds=2), chain)
    assert wait_for(lambda: runner.state()["rounds"] == 1)
    time.sleep(0.1)  # many polls on the same bar
    assert runner.state()["rounds"] == 1 and len(chain.calls) == 3
    assert "Waiting for the next 5m bar" in runner.state()["status"]
    market.add_bar()
    runner.join(5)
    s = runner.state()
    assert s["rounds"] == 2 and not s["running"] and "limit of 2 rounds" in s["status"]


def test_stale_data_spends_nothing(tmp_path):
    chain = FakeChain()
    runner = make(FakeMarket(stale=True), tmp_path)
    runner.start(RunConfig(), chain)
    assert wait_for(lambda: "behind the live market" in runner.state()["status"])
    time.sleep(0.05)
    runner.stop()
    runner.join(5)
    assert chain.calls == []


def test_repeated_provider_failures_stop_the_loop(tmp_path):
    chain = FakeChain(fail=True)
    runner = make(FakeMarket(), tmp_path)
    runner.start(RunConfig(), chain)
    runner.join(5)
    s = runner.state()
    assert not s["running"] and "failed 3 times in a row" in s["status"]
    assert s["rounds"] == 0 and s["lastError"]


def test_too_little_history_stops_with_the_fix(tmp_path):
    runner = make(FakeMarket(n=10), tmp_path)
    runner.start(RunConfig(), FakeChain())
    runner.join(5)
    assert "./start.sh sync" in runner.state()["status"]


def test_cannot_start_twice_and_stop_is_reported(tmp_path):
    runner = make(FakeMarket(), tmp_path)
    runner.start(RunConfig(), FakeChain())
    with pytest.raises(AlreadyRunning):
        runner.start(RunConfig(), FakeChain())
    runner.stop("Stopped by you.")
    runner.join(5)
    assert runner.state()["status"] == "Stopped by you." and not runner.state()["running"]


# -- the HTTP service -------------------------------------------------------

@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.setattr("engine.agents.server.chain_from_keys", lambda keys: FakeChain())
    runner = make(FakeMarket(), tmp_path)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(runner))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}", runner
    finally:
        runner.stop()
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def call(base, path, body=None, guard=True):
    headers = {"Content-Type": "application/json"}
    if guard:
        headers[GUARD_HEADER] = "1"
    data = json.dumps(body).encode() if body is not None else None
    req = Request(f"{base}{path}", data=data, headers=headers, method="POST" if data is not None else "GET")
    try:
        with urlopen(req, timeout=10) as res:
            return res.status, json.loads(res.read())
    except HTTPError as e:
        return e.code, json.loads(e.read())


def test_service_start_state_stop(service):
    base, runner = service
    assert call(base, "/health")[1] == {"ok": True, "service": "agents"}
    assert call(base, "/state")[1]["running"] is False

    status, body = call(base, "/start", {"interval": "5m", "strategies": "fade gaps", "keys": {"gemini": "AIzaSECRET"}})
    assert status == 200 and body["running"] is True
    assert body["config"]["strategies"] == "fade gaps"
    assert body["config"]["maxRounds"] == 60 and body["config"]["minConfidence"] == 70
    assert "AIzaSECRET" not in json.dumps(call(base, "/state")[1])  # keys never echoed

    assert call(base, "/start", {})[0] == 409
    status, body = call(base, "/stop", {})
    assert status == 200 and body["running"] is False and body["status"] == "Stopped by you."


def test_service_rejects_posts_without_the_guard_header_and_bad_input(service):
    base, runner = service
    assert call(base, "/start", {}, guard=False)[0] == 403
    assert runner.state()["running"] is False
    assert call(base, "/start", {"symbol": "TSLA"})[0] == 400
    assert call(base, "/nope", {})[0] == 404
    assert call(base, "/nope")[0] == 404


# -- provider response shapes -------------------------------------------------

class FakeResponse:
    def __init__(self, payload, ok=True, status=200):
        self._payload, self.ok, self.status_code = payload, ok, status

    def json(self):
        return self._payload


def test_gemini_reply_is_parsed_and_asks_for_json_when_judging(monkeypatch):
    from engine.agents import llm
    sent = {}

    def post(url, headers, json, timeout):
        sent.update(url=url, headers=headers, body=json)
        return FakeResponse({
            "candidates": [{"content": {"parts": [{"text": "Hello "}, {"text": "there"}]}}],
            "usageMetadata": {"promptTokenCount": 900, "candidatesTokenCount": 80, "thoughtsTokenCount": 120},
        })

    monkeypatch.setattr(llm.requests, "post", post)
    r = llm.gemini_complete("KEY", "gemini-x", "SYS", "PROMPT", 1500, as_json=True)
    assert (r.text, r.provider, r.model, r.tokens_in, r.tokens_out) == ("Hello there", "gemini", "gemini-x", 900, 200)
    assert sent["url"].endswith("/models/gemini-x:generateContent")
    assert sent["headers"]["x-goog-api-key"] == "KEY" and "KEY" not in sent["url"]
    assert sent["body"]["generationConfig"]["responseMimeType"] == "application/json"
    assert sent["body"]["systemInstruction"]["parts"][0]["text"] == "SYS"


def test_groq_reply_is_parsed(monkeypatch):
    from engine.agents import llm
    sent = {}

    def post(url, headers, json, timeout):
        sent.update(headers=headers, body=json)
        return FakeResponse({"choices": [{"message": {"content": " hi "}}],
                             "usage": {"prompt_tokens": 50, "completion_tokens": 9}})

    monkeypatch.setattr(llm.requests, "post", post)
    r = llm.groq_complete("KEY", "m", "SYS", "PROMPT", 800)
    assert (r.text, r.provider, r.tokens_in, r.tokens_out) == ("hi", "groq", 50, 9)
    assert sent["headers"]["Authorization"] == "Bearer KEY"
    assert "response_format" not in sent["body"]
    assert sent["body"]["messages"][0] == {"role": "system", "content": "SYS"}


def test_provider_errors_and_empty_replies_raise(monkeypatch):
    from engine.agents import llm

    monkeypatch.setattr(llm.requests, "post", lambda *a, **k: FakeResponse(
        {"error": {"message": "API key not valid"}}, ok=False, status=400))
    with pytest.raises(LLMError, match="API key not valid"):
        llm.gemini_complete("KEY", "m", "s", "p", 100)

    monkeypatch.setattr(llm.requests, "post", lambda *a, **k: FakeResponse(
        {"candidates": [{"finishReason": "MAX_TOKENS"}]}))
    with pytest.raises(LLMError, match="MAX_TOKENS"):
        llm.gemini_complete("KEY", "m", "s", "p", 100)

    def boom(*a, **k):
        raise llm.requests.ConnectionError("dns")

    monkeypatch.setattr(llm.requests, "post", boom)
    with pytest.raises(LLMError, match="network error"):
        llm.groq_complete("KEY", "m", "s", "p", 100)
