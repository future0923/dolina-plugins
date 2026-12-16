import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test as base, expect } from '@playwright/test';
import type { APIResponse, TestInfo, TestStepInfo } from '@playwright/test';

interface Check {
  label: string;
  rule?: string;
  expected: unknown;
  actual: unknown;
  unit?: string;
}

// Callers select the business fields recorded in the report. Never collect transport headers or bodies wholesale.
interface HttpEvidence {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  response: APIResponse;
  startedAt: number; // performance.now() before sending the request
  requestFields?: Record<string, string | number | boolean | null>;
  responseFields?: Record<string, string | number | boolean | null>;
}

function fields(input: HttpEvidence['requestFields']) {
  return Object.fromEntries(Object.entries(input ?? {}).slice(0, 12).map(([key, value]) => [
    key.slice(0, 64), /authorization|cookie|password|secret|token|api.?key/i.test(key) ? '[已隐藏]' :
      typeof value === 'string' ? value.slice(0, 128) : value,
  ]));
}

function evidence(info: TestInfo, kind: string, data: unknown) {
  return info.attach(kind, { body: Buffer.from(JSON.stringify(data)), contentType: 'application/vnd.dolina.testlab+json' });
}

export const test = base.extend<{ lab: {
  step<T>(title: string, body: () => Promise<T>): Promise<T>;
  http(entry: HttpEvidence): Promise<void>;
  check(check: Check, attach?: (step: TestStepInfo) => Promise<void>): Promise<void>;
  observe(label: string, value: unknown, source: 'ui' | 'api' | 'db' | 'log'): Promise<void>;
} }>({
  lab: async ({}, use, info) => {
    await use({
      step: (title, body) => base.step(title, body),
      async http(entry) {
        const path = new URL(entry.response.url()).pathname.slice(0, 512);
        const traceId = entry.response.headers()['x-trace-id']?.slice(0, 128);
        await evidence(info, 'http', { label:entry.method + ' ' + path, method:entry.method, path,
          status:entry.response.status(), durationMs:Math.max(0,Math.round(performance.now() - entry.startedAt)),
          traceId, request:fields(entry.requestFields), response:fields(entry.responseFields) });
      },
      async check(check, attach) {
        await base.step(check.label, async step => {
          // Attach to this step before expect can throw.
          await attach?.(step);
          await evidence(info, 'check', check);
          expect(check.actual, check.label).toEqual(check.expected);
        });
      },
      observe: (label, value, source) => evidence(info, 'observe', { label, value, source }),
    });
  },
});
export { expect };

// Local emulator only. Re-check the mapping on every attempt, including retries
// after a cold boot. Do not replace or remove another process's forwarding rule.
export async function withAndroidBackend<T>(
  devicePort: number, hostPort: number, run: () => Promise<T>,
): Promise<T> {
  const serial = process.env.TESTLAB_ANDROID_SERIAL;
  if (!serial || !/^emulator-[0-9]+$/.test(serial)) throw Error('请指定本次测试的 Android 模拟器');
  for (const port of [devicePort, hostPort]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('本地后端端口无效');
  }
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  const adb = sdk ? join(sdk, 'platform-tools', 'adb') : 'adb';
  const reverse = async (...args: string[]) => {
    const {stdout} = await promisify(execFile)(adb, ['-s', serial, 'reverse', ...args],
      {encoding: 'utf8', timeout: 5000, maxBuffer: 65536});
    return stdout;
  };
  const device = 'tcp:' + devicePort, host = 'tcp:' + hostPort;
  const lookup = async () => (await reverse('--list')).split('\n')
    .map(row => row.trim().split(/\s+/)).find(row => row[1] === device)?.[2];
  const existing = await lookup();
  if (existing === host) return run();
  if (existing) throw Error('模拟器端口 ' + devicePort + ' 已映射到其他服务，已保留原映射');
  await reverse('--no-rebind', device, host);
  let completed = false;
  try {
    const result = await run();
    completed = true;
    return result;
  } finally {
    try {
      if (await lookup() === host) await reverse('--remove', device);
    } catch (error) {
      // Preserve the original test failure if the device went away.
      if (completed) throw error;
    }
  }
}
export { openDevice, type Device, type Locator } from './device.mjs';
