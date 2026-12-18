// The content-picks and design-choices routes moved to action-center-picks.js. Same paths, still behind the parent router's auth + site middleware (mounted after them).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const walk = (stack, out = []) => { for (const l of stack) { if (l.route) for (const m of Object.keys(l.route.methods)) out.push(`${m.toUpperCase()} ${l.route.path}`); else if (l.handle?.stack) walk(l.handle.stack, out); } return out; };

test('every content-pick and design-choice route is still served by the action-center router, after the auth and site middleware', async () => {
  const router = (await import('./action-center.js')).default;
  const routes = walk(router.stack);
  for (const r of ['GET /action-center/content-picks', 'PUT /action-center/content-picks', 'PUT /action-center/content-picks/:findingId', 'DELETE /action-center/content-picks/:findingId',
    'GET /action-center/content-picks/blog-preview', 'GET /action-center/content-previews', 'GET /action-center/design-choices', 'PUT /action-center/design-choices/approve',
    'PUT /action-center/design-choices/:id/choice', 'DELETE /action-center/design-choices/:id/choice', 'DELETE /action-center/drafts/:id']) assert.ok(routes.includes(r), `missing ${r}`);
  assert.equal(new Set(routes).size, routes.length, 'no route is registered twice');
  const firstRoute = router.stack.findIndex((l) => l.route || l.handle?.stack);
  assert.ok(firstRoute > 1, 'requireAuth and the site middleware come before any route');
});
