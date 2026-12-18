import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Dashboard (React) tests only. The server's tests run on node:test (`npm test`) and never see these files; this is a separate command
// (`npm run test:web`) so neither runner needs the other's setup. Kept out of vite.config.js, which the Express server also loads.
export default defineConfig({
  plugins: [react()],
  // Only *.test.jsx: the dashboard's older *.test.js files are node:test files and keep running under node.
  test: { environment: 'jsdom', include: ['web/src/**/*.test.jsx'], restoreMocks: true, setupFiles: ['web/vitest.setup.js'] },
});
