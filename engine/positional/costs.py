"""What a delivery trade on NSE costs a retail account, per side.

Delivery (CNC) at a discount broker carries no brokerage, so the bill is
statutory charges plus the spread you cross. Rates as of 2026:

  STT            0.1% on buy and on sell for stocks; 0.001% on sell only for
                 equity ETFs; nil for gold ETFs (treated here like equity ETFs)
  Stamp duty     0.015% on buy
  Exchange fee   ~0.003% each side, plus 18% GST on it
  SEBI fee       ₹10 per crore, negligible
  DP charge      ~₹15-20 per scrip sold, flat; ignored here, so on very small
                 accounts (under ~₹1 lakh) real costs are higher than modelled

Slippage is the part that is assumed, not looked up. The defaults assume the
order crosses half a typical spread plus a little impact on a NIFTY 200 stock,
and less on a liquid ETF. Both are deliberately on the pessimistic side.
"""
from __future__ import annotations

from dataclasses import dataclass

EXCHANGE_WITH_GST = 0.00297 * 1.18 / 100


@dataclass(frozen=True)
class CostModel:
    buy: float   # fraction of traded value, e.g. 0.0022 = 22 bps
    sell: float

    def charge(self, trades: dict[str, float]) -> float:
        """Cost, as a fraction of equity, of moving weights by `trades`
        (positive = buy, negative = sell)."""
        return sum(t * self.buy if t > 0 else -t * self.sell for t in trades.values())

    @property
    def round_trip(self) -> float:
        return self.buy + self.sell


def stocks(slippage: float = 0.0010) -> CostModel:
    return CostModel(
        buy=0.001 + 0.00015 + EXCHANGE_WITH_GST + slippage,
        sell=0.001 + EXCHANGE_WITH_GST + slippage,
    )


def etfs(slippage: float = 0.0008) -> CostModel:
    return CostModel(
        buy=0.00015 + EXCHANGE_WITH_GST + slippage,
        sell=0.00001 + EXCHANGE_WITH_GST + slippage,
    )
