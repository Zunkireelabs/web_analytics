import asyncio
import unittest

from app.ingestion.deadline import DeadlineExceeded, run_with_deadline


class RunWithDeadline(unittest.IsolatedAsyncioTestCase):
    async def test_a_job_that_finishes_returns_its_result(self):
        async def job():
            return "done"
        self.assertEqual(await run_with_deadline(job(), 5, "job"), "done")

    async def test_a_job_that_never_finishes_is_cancelled_and_reported(self):
        cancelled = []

        async def hung():
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                cancelled.append(True)
                raise

        with self.assertRaises(DeadlineExceeded):
            await run_with_deadline(hung(), 0.05, "hung job")
        self.assertEqual(cancelled, [True])

    async def test_no_deadline_when_zero(self):
        async def job():
            await asyncio.sleep(0.01)
            return 7
        self.assertEqual(await run_with_deadline(job(), 0, "job"), 7)

    async def test_an_error_in_the_job_is_not_swallowed(self):
        async def boom():
            raise ValueError("x")
        with self.assertRaises(ValueError):
            await run_with_deadline(boom(), 5, "job")


if __name__ == "__main__":
    unittest.main()
