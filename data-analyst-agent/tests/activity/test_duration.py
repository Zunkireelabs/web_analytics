from app.activity.duration import INT32_MAX, elapsed_ms

DAY = 86400


def test_a_normal_duration_is_kept_in_milliseconds():
    assert elapsed_ms(3600) == 3_600_000
    assert elapsed_ms(0.4) == 400


def test_a_duration_the_column_cannot_hold_is_unknown_not_capped():
    assert elapsed_ms(100 * DAY) is None            # the 9.6-billion-ms case that crashed every nightly pass
    assert elapsed_ms(24.9 * DAY) is None


def test_the_boundary_and_clock_skew():
    assert elapsed_ms(INT32_MAX / 1000) == INT32_MAX
    assert elapsed_ms(INT32_MAX / 1000 + 1) is None
    assert elapsed_ms(-5) == 0
