/**
 * Preload for the compiled-service test of the default-upgrade step
 * (test/config-defaults-service.test.ts): the test's own registry replaces
 * the shipped one in the module instance dist/main.js then imports.
 *
 * It also moves workspace_root to GRU_TEST_NEW_WORKSPACE, a value the
 * service reports in its boot line: seeing it there proves the step ran
 * before the first config load.
 */
import process from 'node:process';
import { DEFAULT_UPGRADES } from '../../dist/config-defaults.js';

DEFAULT_UPGRADES.splice(0, DEFAULT_UPGRADES.length, {
  version: 1,
  description: 'Routine follow-through now runs in code by default',
  when: [
    { key: 'silas.autopilot.enabled', oldDefaults: [false] },
    { key: 'silas.autopilot.default_mode', oldDefaults: ['dry-run'] },
    { key: 'workspace_root', oldDefaults: [process.env.GRU_TEST_OLD_WORKSPACE ?? '/nonexistent/workspace'] },
  ],
  set: [
    { key: 'silas.autopilot.enabled', newValue: true },
    { key: 'silas.autopilot.default_mode', newValue: 'enforce' },
    { key: 'workspace_root', newValue: process.env.GRU_TEST_NEW_WORKSPACE ?? '/nonexistent/workspace' },
  ],
});
