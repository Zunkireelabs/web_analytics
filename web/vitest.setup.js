import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// Testing Library only unmounts between tests on its own when the runner exposes global hooks; ours does not.
afterEach(() => cleanup());
