"""Database time policy: persist naive wall-clock values in Asia/Shanghai."""

from __future__ import annotations

from datetime import datetime
try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python 3.8 on Ubuntu 20.04
    from backports.zoneinfo import ZoneInfo

BEIJING_TZ = ZoneInfo("Asia/Shanghai")


def beijing_now() -> datetime:
    """Return current Beijing wall-clock time for MySQL DATETIME columns."""
    return datetime.now(BEIJING_TZ).replace(tzinfo=None)


def epoch_to_beijing(value: object) -> datetime | None:
    """Convert an upstream Unix epoch (an absolute instant) to Beijing wall time."""
    try:
        return datetime.fromtimestamp(int(value), tz=BEIJING_TZ).replace(tzinfo=None) if value else None
    except (TypeError, ValueError, OSError):
        return None
