import { Component } from 'react';

// A render crash or a failed lazy page (a stale chunk after a deploy) used to leave a blank white page: Suspense does not catch errors and
// <Routes> has no errorElement. This catches them where they happen, keeps everything OUTSIDE the boundary (the sidebar and top bar) alive,
// and says what to do.
//
// It deliberately uses plain elements, not Button/Card: the outermost boundary sits outside the providers those need.
// Not caught (React does not route these to a boundary): errors in event handlers, in async code, and on the server.

const CHUNK_RE = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading chunk [\w-]+ failed|ChunkLoadError/i;
export const isChunkError = (error) => Boolean(error) && (error.name === 'ChunkLoadError' || CHUNK_RE.test(String(error.message || error)));

const RELOAD_FLAG = 'sr-chunk-reload';

export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) { return { error }; }

  componentDidCatch(error, info) {
    console.error('[ui] render error:', error, info?.componentStack);
    // After a deploy the old page asks for files that no longer exist: one automatic reload fetches the new build. Once per session, so a page that
    // is genuinely broken cannot reload in a loop.
    if (isChunkError(error)) {
      try {
        if (!sessionStorage.getItem(RELOAD_FLAG)) { sessionStorage.setItem(RELOAD_FLAG, '1'); (this.props.reload || (() => window.location.reload()))(); }
      } catch { /* storage blocked: the Reload button is still shown */ }
    }
  }

  componentDidUpdate(prev) {
    // Navigating to another page clears the error, so one broken page does not poison the rest of the app.
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const chunk = isChunkError(error);
    const reload = this.props.reload || (() => window.location.reload());
    const box = (
      <div role="alert" className="mx-auto max-w-md p-8 text-center">
        <h2 className="text-lg font-semibold text-ink">{chunk ? 'A new version is available' : 'This page ran into a problem'}</h2>
        <p className="mt-2 text-sm text-faint">
          {chunk ? 'SuperRank was updated while this page was open. Reload to continue.' : 'The rest of the app still works. You can try again, or open another page from the menu.'}
        </p>
        <div className="mt-4 flex justify-center gap-2">
          {chunk
            ? <button type="button" className="btn btn--dark" onClick={reload}>Reload</button>
            : <>
                <button type="button" className="btn btn--dark" onClick={this.reset}>Try again</button>
                <button type="button" className="btn btn--light" onClick={reload}>Reload page</button>
              </>}
        </div>
      </div>
    );
    return this.props.fullScreen ? <div className="flex min-h-screen items-center justify-center bg-canvas">{box}</div> : box;
  }
}
