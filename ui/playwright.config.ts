import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  use: {
    baseURL: process.env.SAMANTHA_UI_URL || 'http://127.0.0.1:3000',
    viewport: { width: 1440, height: 960 },
  },
});
