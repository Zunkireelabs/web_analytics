import { AsyncLocalStorage } from 'node:async_hooks';

// What the Claude worker should see while it writes ONE item: screenshots of the client's real page, and why the last attempt was refused.
// Carried through the async call chain so the generators need no new parameter. llm.js reads it for content calls only.
const store = new AsyncLocalStorage();
export const withWorkerContext = (ctx, fn) => store.run(ctx, fn);
export const workerContext = () => store.getStore() || null;
