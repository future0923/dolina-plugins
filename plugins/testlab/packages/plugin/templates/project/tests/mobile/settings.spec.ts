import { test, expect, openDevice, planSteps } from '@dolina/testlab';

// Dedicated English-language simulator or emulator.
const detail = '打开设置详情';
test('系统设置 · 导航并保存证据', planSteps(detail), async ({lab}, info) => {
  test.setTimeout(240000);
  const ios = info.project.name === 'ios';
  const device = await openDevice(ios ? {platform:'ios',app:'com.apple.Preferences'}
    : {platform:'android',app:'com.android.settings',activity:'.Settings'});
  try {
    await lab.step(detail, async () => {
      await device.tap(ios ? 'com.apple.settings.general' : {strategy:'label',value:'Network & internet'});
      const marker = ios ? 'com.apple.settings.general.about' : {strategy:'label' as const,value:'Internet'};
      expect(await device.waitFor(marker)).toBeTruthy();
    });
  } finally {
    await device.close();
  }
});
