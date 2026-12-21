"""Time helpers. Everything internal is epoch milliseconds UTC; IST is only
applied at display and market-hours boundaries."""
from __future__ import annotations

import logging

from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

IST = ZoneInfo("Asia/Kolkata")
UTC = timezone.utc

MARKET_OPEN = (9, 15)
MARKET_CLOSE = (15, 30)
#: Intraday positions are squared off here, ahead of the close.
SQUARE_OFF = (15, 20)


def to_epoch_ms(dt: datetime) -> int:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=IST)
    return int(dt.timestamp() * 1000)


def from_epoch_ms(ms: int) -> datetime:
    return datetime.fromtimestamp(ms / 1000, tz=UTC)


def now_ist() -> datetime:
    return datetime.now(IST)


def ist_minutes(dt: datetime) -> int:
    d = dt.astimezone(IST)
    return d.hour * 60 + d.minute


def _hm(pair: tuple[int, int]) -> int:
    return pair[0] * 60 + pair[1]


# NSE trading holidays, mirrored in `app/lib/marketHours.js` and diffed by
# `test_market_hours_parity.py`.
#
# NSE circular NSE/CMTR/71775 (12 Dec 2025), amended by NSE/CMTR/72260
# (12 Jan 2026) to add 15 Jan. Weekday holidays only: Mahashivratri (15 Feb),
# Id-Ul-Fitr (21 Mar), Independence Day (15 Aug) and Diwali Laxmi Pujan
# (8 Nov, muhurat session) fall on weekends and need no entry.
#
# Add each year from the NSE circular, normally issued in mid-December. An
# unknown year raises `HolidayCalendarMissing` rather than being guessed.
NSE_HOLIDAYS: dict[int, set[str]] = {
    2026: {
        "2026-01-15",  # Maharashtra municipal elections (NSE/CMTR/72260)
        "2026-01-26",  # Republic Day
        "2026-03-03",  # Holi
        "2026-03-26",  # Shri Ram Navami
        "2026-03-31",  # Shri Mahavir Jayanti
        "2026-04-03",  # Good Friday
        "2026-04-14",  # Dr. Baba Saheb Ambedkar Jayanti
        "2026-05-01",  # Maharashtra Day
        "2026-05-28",  # Bakri Id
        "2026-06-26",  # Muharram
        "2026-09-14",  # Ganesh Chaturthi
        "2026-10-02",  # Mahatma Gandhi Jayanti
        "2026-10-20",  # Dussehra
        "2026-11-10",  # Diwali Balipratipada
        "2026-11-24",  # Prakash Gurpurb Sri Guru Nanak Dev
        "2026-12-25",  # Christmas
    },
}


# A year whose circular is not out yet. Only the holidays that fall on a fixed
# calendar date are listed; the lunar ones (Holi, Ram Navami, Id, Diwali...)
# are unknown until NSE publishes. A provisional year does not raise, so the
# engine keeps running into January, but it logs a warning and is reported as
# not known. Move the year into NSE_HOLIDAYS once the circular is issued.
NSE_HOLIDAYS_PROVISIONAL: dict[int, set[str]] = {
    2027: {
        "2027-01-26",  # Republic Day (NSE has already moved January expiries to the 25th)
        "2027-03-26",  # Good Friday
        "2027-04-14",  # Dr. Baba Saheb Ambedkar Jayanti
    },
}

_warned_provisional: set[int] = set()


class HolidayCalendarMissing(RuntimeError):
    """Raised rather than guessing. An unknown year must not silently be
    treated as holiday-free while real money is at stake."""


def is_trading_holiday(d: date, *, strict: bool = True) -> bool:
    year = d.year
    if year not in NSE_HOLIDAYS and year in NSE_HOLIDAYS_PROVISIONAL:
        if year not in _warned_provisional:
            _warned_provisional.add(year)
            logging.getLogger(__name__).warning(
                "NSE holiday list for %d is provisional (fixed-date holidays only). "
                "Add the full list from the NSE circular to engine/data/timeutil.py.", year)
        return d.isoformat() in NSE_HOLIDAYS_PROVISIONAL[year]
    if year not in NSE_HOLIDAYS:
        if strict:
            raise HolidayCalendarMissing(
                f"No NSE holiday list for {year}. Add it to NSE_HOLIDAYS in "
                f"engine/data/timeutil.py before trading in that year."
            )
        return False
    return d.isoformat() in NSE_HOLIDAYS[year]


def is_trading_day(d: date, *, strict: bool = True) -> bool:
    if d.weekday() >= 5:
        return False
    return not is_trading_holiday(d, strict=strict)


def market_status(now: datetime | None = None, *, strict: bool = True) -> dict:
    """Mirrors `app/lib/marketHours.js` plus the holiday calendar it lacks."""
    now = (now or now_ist()).astimezone(IST)
    today = now.date()

    if today.weekday() >= 5:
        return {"open": False, "label": "Market Closed (Weekend)", "reason": "weekend"}
    if is_trading_holiday(today, strict=strict):
        return {"open": False, "label": "Market Closed (Holiday)", "reason": "holiday"}

    mins = ist_minutes(now)
    if mins < _hm(MARKET_OPEN):
        return {"open": False, "label": "Pre-Market", "reason": "pre_open"}
    if mins >= _hm(MARKET_CLOSE):
        return {"open": False, "label": "Market Closed", "reason": "post_close"}
    return {
        "open": True,
        "label": "Market Open",
        "reason": "open",
        "past_square_off": mins >= _hm(SQUARE_OFF),
    }

