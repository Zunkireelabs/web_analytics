import { lazy, Suspense } from 'react';
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Link, useLocation } from 'react-router-dom';
import ErrorBoundary, { isChunkError } from './ErrorBoundary.jsx';

const Boom = ({ message = 'kaboom' }) => { throw new Error(message); };
let broken = true;
const Flaky = () => { if (broken) throw new Error('flaky'); return <p>recovered</p>; };

beforeEach(() => { sessionStorage.clear(); broken = true; vi.spyOn(console, 'error').mockImplementation(() => {}); });

describe('ErrorBoundary', () => {
  test('a page that throws shows a fallback with role=alert while the shell outside the boundary stays', () => {
    render(<div><nav>sidebar</nav><ErrorBoundary><Boom /></ErrorBoundary></div>);
    expect(screen.getByRole('alert').textContent).toMatch(/ran into a problem/i);
    expect(screen.getByText('sidebar')).toBeTruthy();
  });

  test('the outermost (fullScreen) boundary catches a shell crash: a message and a reload, never a blank page', async () => {
    const reload = vi.fn();
    render(<ErrorBoundary fullScreen reload={reload}><Boom /></ErrorBoundary>);
    await userEvent.click(screen.getByRole('button', { name: /reload page/i }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test('a chunk-load error offers Reload ("new version"), and reloads automatically only once per session', async () => {
    const reload = vi.fn();
    const chunk = () => { throw new TypeError('Failed to fetch dynamically imported module: https://x/assets/Page-abc.js'); };
    const C = () => chunk();
    const { unmount } = render(<ErrorBoundary reload={reload}><C /></ErrorBoundary>);
    expect(screen.getByRole('alert').textContent).toMatch(/new version is available/i);
    expect(reload).toHaveBeenCalledTimes(1); // the automatic one
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(2); // the button
    unmount();
    render(<ErrorBoundary reload={reload}><C /></ErrorBoundary>);
    expect(reload).toHaveBeenCalledTimes(2); // no second automatic reload in the same session: no loop
  });

  test('"Try again" re-renders the child once it stops throwing', async () => {
    render(<ErrorBoundary><Flaky /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toBeTruthy();
    broken = false;
    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(screen.getByText('recovered')).toBeTruthy();
  });

  test('navigating from a crashed page to a healthy one resets the boundary', async () => {
    const Shell = () => {
      const { pathname } = useLocation();
      return (
        <div>
          <nav><Link to="/ok">go ok</Link></nav>
          <ErrorBoundary resetKey={pathname}>
            <Routes><Route path="/bad" element={<Boom />} /><Route path="/ok" element={<p>healthy page</p>} /></Routes>
          </ErrorBoundary>
        </div>
      );
    };
    render(<MemoryRouter initialEntries={['/bad']}><Shell /></MemoryRouter>);
    expect(screen.getByRole('alert')).toBeTruthy();
    await userEvent.click(screen.getByText('go ok'));
    expect(screen.getByText('healthy page')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a lazy page whose chunk fails to load is caught (Suspense alone would leave a blank page)', async () => {
    const Lazy = lazy(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /a.js')));
    render(<ErrorBoundary reload={() => {}}><Suspense fallback={<p>Loading…</p>}><Lazy /></Suspense></ErrorBoundary>);
    expect((await screen.findByRole('alert')).textContent).toMatch(/new version/i);
  });

  test('healthy children render untouched', () => {
    render(<ErrorBoundary><p>fine</p></ErrorBoundary>);
    expect(screen.getByText('fine')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('isChunkError', () => {
  test.each([
    ['Failed to fetch dynamically imported module: x', true],
    ['error loading dynamically imported module', true],
    ['Importing a module script failed.', true],
    ['Loading chunk 12 failed.', true],
    ['Cannot read properties of undefined', false],
  ])('%s', (msg, expected) => expect(isChunkError(new Error(msg))).toBe(expected));
  test('by name, and null-safe', () => {
    expect(isChunkError(Object.assign(new Error('x'), { name: 'ChunkLoadError' }))).toBe(true);
    expect(isChunkError(null)).toBe(false);
  });
});
