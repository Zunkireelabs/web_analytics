// GET /api/health. Plain = liveness (a database blip must not make the orchestrator restart the app). ?deep=1 also pings the database (503 if down).
export const healthHandler = (pool) => async (req, res) => {
  if (req.query.deep !== '1') return res.json({ ok: true });
  try { await pool.query('select 1'); return res.json({ ok: true, db: 'up' }); }
  catch { return res.status(503).json({ ok: false, db: 'down' }); }
};
