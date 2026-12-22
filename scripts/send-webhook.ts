// Sends a signed payment.succeeded webhook, exactly like the mock provider.
// Usage: npm run webhook -- <orderId> <amount> [baseUrl]
// Example: npm run webhook -- 86548fb8-e7ad-4e5d-beb4-51e2b4fa37fa 240 https://tomato-live.onrender.com
import { randomUUID } from 'node:crypto';
import { computeSignature } from '../src/modules/payments/signature.js';

const [orderId, amount, baseUrl = 'http://localhost:3000'] = process.argv.slice(2);
if (!orderId || !amount) {
  console.error('Usage: npm run webhook -- <orderId> <amount> [baseUrl]');
  process.exit(1);
}
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const raw = JSON.stringify({
  id: `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: Number(amount) },
});
const t = Math.floor(Date.now() / 1000);
const res = await fetch(`${baseUrl}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${computeSignature(secret, t, raw)}` },
  body: raw,
});
console.log(res.status, JSON.stringify(await res.json(), null, 2));
