import { defineConfig } from '@playwright/test';
import lab from './testlab.config';

export default defineConfig({
  timeout: 180000,
  workers: 1,
  use: { baseURL: lab.environments.local.baseURL },
  projects: [
    { name: 'api', testDir: './tests/api' },
    { name: 'ios', testDir: './tests/mobile', workers: 1 },
    { name: 'android', testDir: './tests/mobile', workers: 1 },
  ],
});
