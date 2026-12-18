import { createRateLimiter } from '../free-audit/rateLimit.js';

// Express middleware: at most `max` calls per `windowMs` per site (falls back to IP), for routes that spend AI or crawl budget.
// shortcut: per-process memory, fine for one container; move to the DB if the app is ever scaled out.
export function routeRateLimit({ windowMs = 10 * 60 * 1000, max = 20 } = {}) {
  const take = createRateLimiter({ windowMs, max });
  return (req, res, next) => {
    const wait = take(String(req.siteId ?? req.ip));
    if (!wait) return next();
    res.set('Retry-After', String(wait));
    return res.status(429).json({ error: `Too many requests. Try again in ${wait} seconds.` });
  };
}
