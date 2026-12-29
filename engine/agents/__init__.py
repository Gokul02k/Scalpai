"""AI agents that watch a live index and argue about it.

Three roles per round: one builds the case for buying, one the case for
selling, and a judge reads both and answers BUY, SELL or WAIT. They reason from
raw bars and plain indicators, not from the dashboard's own strategy vote.
The loop runs on this machine; each role's answer comes from the Claude API.

This is its own service, separate from the read-only `engine.api`, because it
can be started and stopped and spends AI credit while it runs.
"""
