import { defineConfig } from '@playwright/test';
import lab from './testlab.config';

const environments: Record<string,{baseURL:string}> = lab.environments;
const selected = process.env.TESTLAB_ENV || 'local';
const baseURL = Object.hasOwn(environments, selected) ? environments[selected].baseURL : undefined;
if (!baseURL && process.argv.some((arg,i)=>arg==='--project=api'||arg==='api'&&process.argv[i-1]==='--project')) {
  throw Error('接口环境未配置：'+selected);
}

export default defineConfig({
  timeout: 180000,
  workers: 1,
  use: { baseURL },
  projects: [
    { name: 'api', testDir: './tests/api' },
    { name: 'ios', testDir: './tests/mobile', workers: 1 },
    { name: 'android', testDir: './tests/mobile', workers: 1 },
  ],
});
