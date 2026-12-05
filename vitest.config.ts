import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
const quietChildProcessesPath = fileURLToPath(new URL('./scripts/test-setup/quiet-child-processes.cjs', import.meta.url));
const { withRequire } = require(quietChildProcessesPath);

export default defineConfig({
  test: {
    environment: 'node',
    // The pristine temp dir, read here in the main process before any test can
    // repoint TEMP: the boundary scripts/test-setup/forbid-writes-outside-tmp.mjs enforces.
    // SB_DEPLOY_LOCK_FILE points at a path that never exists, so a test never reads the
    // host's real deploy lock, which the EC2 touched-test gate itself holds (2026-11-09).
    env: {
      TEST_WRITE_GUARD_TMP_ROOTS: JSON.stringify([os.tmpdir()]),
      SB_DEPLOY_LOCK_FILE: path.join(os.tmpdir(), 'vitest-never-a-deploy-lock'),
      // The repo root a test resolves is the tree under test, never the host's. The EC2
      // worker lands with SECONDBRAIN_ROOT on the live release, so a test read that
      // night's real board in place of its fixture and refused an owner task (2026-11-21).
      SECONDBRAIN_ROOT: path.dirname(fileURLToPath(import.meta.url)),
      // A test never reaches the live Quo line. The EC2 Quo worker lands its People-file
      // projection through this gate with the service environment loaded, so two worker
      // tests read the live key, called the real Quo API and failed the land (2026-11-24).
      // Blank, not deleted, so the Quo env loader never refills them from the host's file.
      QUO_API_KEY: '',
      QUO_WEBHOOK_KEY: '',
      QUO_EXPECTED_ORGANIZATION_ID: '',
      QUO_EXPECTED_PHONE_NUMBER_ID: '',
      QUO_EXPECTED_PHONE_E164: '',
      QUO_ENV_FILE: path.join(os.tmpdir(), 'vitest-never-a-quo-env'),
    },
    setupFiles: [
      // Background tests and Node descendants must never open console windows.
      'scripts/test-setup/quiet-child-processes.cjs',
      'scripts/test-setup/clear-model-rung-marker.js',
      // Tests may write only under the OS temp dir (Oct 23 audit M3).
      'scripts/test-setup/forbid-writes-outside-tmp.mjs',
      // Default runtime-state paths land in a per-file temp dir (Oct 23 audit M3).
      'scripts/test-setup/redirect-runtime-state.mjs',
      // Temp dirs a test makes with mkdtemp are removed when its file finishes (2026-11-05).
      'scripts/test-setup/remove-test-temp-dirs.mjs',
      // Paid model APIs (Jev, OpenAI, Anthropic, Bedrock) are off and refuse network in tests (Oct 29).
      'scripts/test-setup/block-paid-model-apis.mjs',
    ],
    globals: true,
    include: [
      'src/**/__tests__/**/*.test.ts',
      'tests/**/*.spec.ts',
      'scripts/__tests__/**/*.test.js',
    ],
    exclude: [
      '**/node_modules/**',
      '**/.git/**',
      'tests/**/*.pw.spec.ts',
      'tests/projects.spec.ts',
    ],
    // Timeouts sized for the shared box, NOT for speed. owner decision:
    // compute/dev/box time is free (this is an agent fleet, seconds or overnight
    // to him), so optimize for correctness, never for cycle count. The recurring
    // red-trunk freezes were load-induced TIMEOUTS, not real failures: tests that
    // run in 2-5s alone tip over under 14-session contention. The fix is to keep
    // the FULL-suite gate (maximally safe, no regression slips from scoping the
    // gate down) and give it large headroom plus one retry so contention can
    // never freeze the shared trunk. A genuinely slow/hung test just takes its
    // full window to surface, which is fine because time is not the constraint.
    testTimeout: 180000,
    hookTimeout: 180000,
    // One retry absorbs a load-induced flake (a second pass under lighter
    // contention) without heavily masking a truly broken test.
    retry: 1,
    execArgv: withRequire(process.execArgv, quietChildProcessesPath),
  },
});
