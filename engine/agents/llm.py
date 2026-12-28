"""Model providers for the agents: Gemini first, Groq as the fallback.

The same two providers, endpoints and default models as the dashboard's
`app/lib/gemini.js` and `app/lib/groq.js`, reached with `requests` so the
engine gains no new dependency. Keys come from the request that started the
agents, or from `.env.local`.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Callable

import requests

from ..config import load_env

GEMINI_API = "https://generativelanguage.googleapis.com/v1beta"
GROQ_API = "https://api.groq.com/openai/v1"
DEFAULT_GEMINI_MODEL = "gemini-3.8-flash"
DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b"
TIMEOUT_SECONDS = 45


class LLMError(Exception):
    pass


@dataclass(frozen=True)
class Reply:
    text: str
    provider: str
    model: str
    tokens_in: int = 0
    tokens_out: int = 0


def _placeholder(key: str | None) -> bool:
    k = (key or "").strip()
    return not k or (k.lower().startswith("your_") and k.lower().endswith("_here"))


def _post(url: str, headers: dict, body: dict) -> dict:
    try:
        res = requests.post(url, headers=headers, json=body, timeout=TIMEOUT_SECONDS)
    except requests.RequestException as e:
        raise LLMError(f"network error: {type(e).__name__}") from e
    try:
        data = res.json()
    except ValueError:
        data = {}
    if not res.ok:
        err = data.get("error")
        msg = err.get("message") if isinstance(err, dict) else err
        raise LLMError(str(msg or f"HTTP {res.status_code}")[:300])
    return data


def gemini_complete(key: str, model: str, system: str, prompt: str,
                    max_tokens: int, as_json: bool = False) -> Reply:
    config: dict = {"temperature": 0.3, "maxOutputTokens": max_tokens}
    if as_json:
        config["responseMimeType"] = "application/json"
    data = _post(
        f"{GEMINI_API}/models/{model}:generateContent",
        {"Content-Type": "application/json", "x-goog-api-key": key},
        {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "systemInstruction": {"parts": [{"text": system}]},
            "generationConfig": config,
        },
    )
    cand = (data.get("candidates") or [{}])[0]
    parts = (cand.get("content") or {}).get("parts") or []
    text = "".join(p.get("text", "") for p in parts).strip()
    if not text:
        raise LLMError(f"Gemini returned no text ({cand.get('finishReason', 'empty')})")
    usage = data.get("usageMetadata") or {}
    out = (usage.get("candidatesTokenCount") or 0) + (usage.get("thoughtsTokenCount") or 0)
    return Reply(text, "gemini", model, usage.get("promptTokenCount") or 0, out)


def groq_complete(key: str, model: str, system: str, prompt: str,
                  max_tokens: int, as_json: bool = False) -> Reply:
    body: dict = {
        "model": model,
        "temperature": 0.3,
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": prompt},
        ],
    }
    if as_json:
        body["response_format"] = {"type": "json_object"}
    data = _post(
        f"{GROQ_API}/chat/completions",
        {"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
        body,
    )
    choice = (data.get("choices") or [{}])[0]
    text = ((choice.get("message") or {}).get("content") or "").strip()
    if not text:
        raise LLMError("Groq returned no text")
    usage = data.get("usage") or {}
    return Reply(text, "groq", model, usage.get("prompt_tokens") or 0,
                 usage.get("completion_tokens") or 0)


Complete = Callable[[str, str, int, bool], Reply]


class Chain:
    """Tries each provider in order and returns the first answer."""

    def __init__(self, providers: list[tuple[str, Complete]]) -> None:
        self.providers = providers

    @property
    def names(self) -> list[str]:
        return [name for name, _ in self.providers]

    def complete(self, system: str, prompt: str, max_tokens: int = 1200,
                 as_json: bool = False) -> Reply:
        errors = []
        for name, fn in self.providers:
            try:
                return fn(system, prompt, max_tokens, as_json)
            except LLMError as e:
                errors.append(f"{name}: {e}")
        raise LLMError(" | ".join(errors) or "no AI provider is configured")


def chain_from_keys(keys: dict | None = None) -> Chain:
    """Build the provider chain. A key sent with the start request wins over
    the one in `.env.local`. Raises when neither provider has a key."""
    load_env()
    keys = keys or {}

    def pick(name: str, *env_names: str) -> str | None:
        supplied = keys.get(name)
        if isinstance(supplied, str) and not _placeholder(supplied):
            return supplied.strip()
        for env in env_names:
            value = os.environ.get(env)
            if not _placeholder(value):
                return value.strip()
        return None

    providers: list[tuple[str, Complete]] = []
    gemini = pick("gemini", "GEMINI_API_KEY", "GOOGLE_API_KEY")
    if gemini:
        model = os.environ.get("AGENTS_GEMINI_MODEL") or DEFAULT_GEMINI_MODEL
        providers.append(("gemini", lambda s, p, m, j: gemini_complete(gemini, model, s, p, m, j)))
    groq = pick("groq", "GROQ_API_KEY")
    if groq:
        model = os.environ.get("AGENTS_GROQ_MODEL") or DEFAULT_GROQ_MODEL
        providers.append(("groq", lambda s, p, m, j: groq_complete(groq, model, s, p, m, j)))
    if not providers:
        raise LLMError(
            "No AI key found. Add a Gemini or Groq key in Settings → Assistant, "
            "or set GEMINI_API_KEY or GROQ_API_KEY in .env.local."
        )
    return Chain(providers)
