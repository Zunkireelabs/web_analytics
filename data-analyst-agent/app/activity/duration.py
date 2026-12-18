"""A duration for ai_activity_log.took_ms, which is a 32-bit INTEGER column (about 24.8 days at most).

A row a dead process left "running" can be months old: its length overflows the column and the UPDATE that closes it raises
DataError, which aborted the whole nightly pass (every night since 11-26). A length the column cannot hold is stored as NULL
("unknown"), never as a capped number that would read as a real duration."""
INT32_MAX = 2**31 - 1


def elapsed_ms(seconds: float) -> int | None:
    ms = int(max(seconds, 0) * 1000)
    return ms if ms <= INT32_MAX else None
