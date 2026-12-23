// Runs one HTTP request under a deadline that ALWAYS ends. Cancelling a fetch is not enough on Node 20: with ~100 requests to one site at once, some cancelled
// requests never finished (2026-12-23, zennly.io: 7 still pending after 41 s with a 5 s limit), and one of them hung every agent waiting on that page.
// `work(signal)` must do everything that waits on the network, reading the body included.
export async function withFetchDeadline(ms, work) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { reject(new DOMException('This operation was aborted', 'AbortError')); controller.abort(); }, ms);
  });
  try { return await Promise.race([work(controller.signal), deadline]); } finally { clearTimeout(timer); }
}
