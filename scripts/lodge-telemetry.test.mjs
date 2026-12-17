import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './lodge-telemetry.mjs';
const host = 'api.invalid';
const entry = { kind: 'entry', method: 'GET', requestId: 'a', url: `https://${host}/v1/dedicated-rental` };
const run = (...events) => summarize({ host, events });

test('only own exact route boundaries and entry host', () => {
  const r = run(entry, ...['/?next=/v1/billing', '/v1/billing-other', '/x/v1/billing', '/'].map(path => ({ ...entry, url: `https://${host}${path}`, status: 503 })),
    { ...entry, url: 'https://other.invalid/v1/billing' }, { ...entry, kind: 'log' });
  assert.equal(r.excluded, 6);
  assert.deepEqual(r.entry['GET dedicated'].statuses, { unknown: 1 });
});
test('outbound failures never replace entry; repeated spans collapse', () => {
  const child = { ...entry, kind: 'upstream', spanId: 's', status: 500 };
  const r = run(entry, { ...entry, status: 200 }, child, child, { ...child, spanId: 't' });
  assert.equal(r.duplicates, 2);
  assert.deepEqual(r.entry['GET dedicated'].statuses, { 200: 1 });
  assert.equal(r.upstream['GET dedicated'].total, 2);
  assert.equal(run(child, { ...child, status: 201 }).conflicts, 1);
});
test('observations are not purchases or extrapolated population', () => {
  const checkout = { ...entry, method: 'POST', status: 200, url: `https://${host}/v1/billing/waffo/together-home/checkout` };
  const r = summarize({ host, sampled: true, limit: 2, events: [checkout, checkout] });
  assert.equal(r.checkoutPostAttempts, 1);
  assert.equal(r.conversions, null);
  assert.equal(r.truncated, 'possible');
  assert.equal(r.sampled, true);
  assert.equal(run({ ...entry, requestId: null }).unidentified, 1);
});

test('payment routes are separate observations without share codes or sales', () => {
  const paths = ['webhooks/waffo', 'public/dedicated-funding/example-code/orders/',
    'billing/waffo/dedicated/starter-pack', 'billing/orders',
    'public/dedicated-funding/example-code/orders/other'];
  const r = run(...paths.map((path, i) => ({ ...entry, requestId: String(i),
    method: 'POST', status: 200, url: `https://${host}/v1/${path}` })));
  for (const name of ['waffoWebhook', 'fundingOrder', 'starterPack', 'billing']) {
    assert.equal(r.entry[`POST ${name}`].total, 1);
  }
  assert.equal(r.excluded, 1);
  assert.equal(r.checkoutPostAttempts, 0);
  assert.equal(r.conversions, null);
  assert.doesNotMatch(JSON.stringify(r), /example-code/);
});
