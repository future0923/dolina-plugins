import { test, expect, planSteps } from '@dolina/testlab';
import { readFileSync } from 'node:fs';
const rule = JSON.parse(readFileSync(new URL('../../rules/coupon.json', import.meta.url), 'utf8'));

const steps = ['准备购物车', '按规则核对试算与实付'] as const;
for (const [title, amountCents, discountCents] of [
  ['门槛以下', rule.thresholdCents - 1, 0], ['恰好满足门槛', rule.thresholdCents, rule.discountCents],
] as const) {
  test('首单券 · ' + title, planSteps(...steps), async ({ request, lab }) => {
    const create = await request.post('/test-support/users', {data: {type:'new'}});
    await expect(create).toBeOK();
    const {id} = await create.json();
    const headers = {'x-user-id':id};
    try {
      await lab.step(steps[0], async () => {
        await expect(await request.put(`/test-support/users/${id}/cart`, {data:{amountCents}})).toBeOK();
      });
      await lab.step(steps[1], async () => {
        const startedAt = performance.now();
        const quote = await request.post('/orders/quote', {headers});
        await expect(quote).toBeOK();
        const actual = await quote.json();
        await lab.http({method:'POST', response:quote, startedAt, responseFields:{discountCents:actual.discountCents}});
        await lab.check({rule:rule.id, label:'试算优惠', expected:discountCents, actual:actual.discountCents, unit:'分'});
        const order = await request.post('/orders', {headers});
        await expect(order).toBeOK();
        const detail = await request.get('/orders/' + (await order.json()).orderNo, {headers});
        await expect(detail).toBeOK();
        await lab.check({rule:'PRICE-001', label:'订单实付', expected:amountCents - discountCents, actual:(await detail.json()).payableCents, unit:'分'});
      });
    } finally {
      await expect(await request.delete(`/test-support/users/${id}`)).toBeOK();
    }
  });
}
