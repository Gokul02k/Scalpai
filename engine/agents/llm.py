"""The model behind the agents: Claude, through Anthropic's official SDK.

The agents themselves run here, on this machine: this module only sends each
role's prompt to the Claude API and reads the answer back. Credentials are
resolved by the SDK, so either `ANTHROPIC_API_KEY` (in the environment or
`.env.local`) or an `ant auth login` profile works, and no key ever passes
through the dashboard.
"""
from __future__ import annotations

import os
from dataclasses import dataclass

import anthropic

from ..config import load_env

DEFAULT_MODEL = "claude-opus-5-5"
#: Refused requests are retried on another Claude model by the API itself.
FALLBACK_BETA = "server-side-fallback-2026-07-01"
TIMEOUT_SECONDS = 90.0
#: Thinking counts towards this, so it is generous; replies are short.
MAX_TOKENS = 8000

#: The judge must answer in exactly this shape. `parse_verdict` still checks
#: the values, because a well-formed answer can hold unsound levels.
VERDICT_SCHEMA = {
    "type": "object",
    "properties": {
        "action": {"type": "string", "enum": ["BUY", "SELL", "WAIT"]},
        "confidence": {"type": "integer"},
        "entry": {"type": ["number", "null"]},
        "stop": {"type": ["number", "null"]},
        "target": {"type": ["number", "null"]},
        "reason": {"type": "string"},
    },
    "required": ["action", "confidence", "entry", "stop", "target", "reason"],
    "additionalProperties": False,
}


#: Shown on the dashboard, so it says what to do rather than what failed.
NO_CREDENTIALS = (
    "No Claude API key found. Add ANTHROPIC_API_KEY=<your key> to .env.local "
    "(create a key at https://platform.claude.com), or run `ant auth login`. "
    "Then restart ./start.sh agents."
)


class LLMError(Exception):
    pass


@dataclass(frozen=True)
class Reply:
    text: str
    provider: str
    model: str
    tokens_in: int = 0
    tokens_out: int = 0


class Claude:
    """One Claude client shared by the three roles.

    The two analysts and the judge may use different models and effort: the
    analysts do a narrow job, the judge is where the reasoning matters.
    """

    def __init__(self, client, advocate_model: str = DEFAULT_MODEL,
                 judge_model: str = DEFAULT_MODEL,
                 advocate_effort: str = "low", judge_effort: str = "medium") -> None:
        self._client = client
        self.advocate_model = advocate_model
        self.judge_model = judge_model
        self.advocate_effort = advocate_effort
        self.judge_effort = judge_effort

    @property
    def names(self) -> list[str]:
        models = [self.advocate_model]
        if self.judge_model != self.advocate_model:
            models.append(self.judge_model)
        return models

    def complete(self, system: str, prompt: str, as_json: bool = False) -> Reply:
        """Ask one role. `as_json` is the judge: its answer follows VERDICT_SCHEMA."""
        model = self.judge_model if as_json else self.advocate_model
        output: dict = {"effort": self.judge_effort if as_json else self.advocate_effort}
        if as_json:
            output["format"] = {"type": "json_schema", "schema": VERDICT_SCHEMA}
        try:
            response = self._client.beta.messages.create(
                model=model,
                max_tokens=MAX_TOKENS,
                system=system,
                messages=[{"role": "user", "content": prompt}],
                output_config=output,
                betas=[FALLBACK_BETA],
                fallbacks="default",
            )
        except anthropic.AuthenticationError as e:
            raise LLMError("Claude rejected the API key. Check ANTHROPIC_API_KEY, "
                           "or run `ant auth login`.") from e
        except anthropic.PermissionDeniedError as e:
            raise LLMError(f"This Claude key may not use {model}.") from e
        except anthropic.NotFoundError as e:
            raise LLMError(f"Claude does not know the model {model!r}.") from e
        except anthropic.RateLimitError as e:
            raise LLMError("Claude rate limit reached.") from e
        except anthropic.APIStatusError as e:
            raise LLMError(f"Claude API error {e.status_code}: {str(e.message)[:200]}") from e
        except anthropic.APIConnectionError as e:
            raise LLMError("Could not reach the Claude API.") from e
        except TypeError as e:
            # The SDK builds a client without credentials happily and raises a
            # bare TypeError on the first request instead.
            if "authentication method" in str(e):
                raise LLMError(NO_CREDENTIALS) from e
            raise

        if response.stop_reason == "refusal":
            raise LLMError("Claude declined to answer this request.")
        text = "".join(b.text for b in response.content if b.type == "text").strip()
        if not text:
            raise LLMError(f"Claude returned no text ({response.stop_reason}).")
        usage = response.usage
        return Reply(text, "claude", response.model or model,
                     usage.input_tokens or 0, usage.output_tokens or 0)


def claude_from_env() -> Claude:
    """Build the client from this machine's credentials. Raises LLMError with
    what to do when there are none."""
    load_env()
    # An empty value in .env.local would shadow an `ant auth login` profile.
    if not (os.environ.get("ANTHROPIC_API_KEY") or "").strip():
        os.environ.pop("ANTHROPIC_API_KEY", None)
    try:
        client = anthropic.Anthropic(timeout=TIMEOUT_SECONDS, max_retries=1)
    except anthropic.AnthropicError as e:
        raise LLMError(NO_CREDENTIALS) from e
    # Constructing never fails for a missing key, so check here: Start should
    # refuse with what to do, not begin a loop whose every call will fail.
    if not (client.api_key or client.auth_token or client.credentials):
        raise LLMError(NO_CREDENTIALS)
    # Keys issued by Anthropic start with "sk-ant-". Anything else sent to
    # Anthropic's own endpoint is rejected on every call, so say so at Start
    # instead of after three failed rounds. A custom ANTHROPIC_BASE_URL is a
    # gateway with its own key format, and is left alone.
    if (client.api_key and not client.api_key.startswith("sk-ant-")
            and not os.environ.get("ANTHROPIC_BASE_URL")):
        raise LLMError(
            "The ANTHROPIC_API_KEY in .env.local is not a Claude API key: those "
            "start with sk-ant-. Create one at https://platform.claude.com, "
            "replace the value, then restart ./start.sh agents."
        )
    model = os.environ.get("AGENTS_MODEL") or DEFAULT_MODEL
    return Claude(
        client,
        advocate_model=os.environ.get("AGENTS_ADVOCATE_MODEL") or model,
        judge_model=os.environ.get("AGENTS_JUDGE_MODEL") or model,
    )
