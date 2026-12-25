import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/electron',
  timeout: 90000,
  workers: 1,
  fullyParallel: false,
  reporter: 'list',
});
