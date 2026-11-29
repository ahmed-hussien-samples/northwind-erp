// End-to-end smoke test: starts the server on a temp DB and walks the main flows.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const PORT = 3999, base = `http://localhost:${PORT}/api`;
const p = spawn('node', ['--no-warnings', 'server.js'], { env: { ...process.env, PORT, DB_FILE: ':memory:' }, stdio: 'inherit' });
const wait = ms => new Promise(r => setTimeout(r, ms));
const call = async (tok, m, path, body) => { const r = await fetch(base + path, { method: m, headers: { 'content-type': 'application/json', ...(tok && { authorization: 'Bearer ' + tok }) }, body: body && JSON.stringify(body) }); return { s: r.status, j: await r.json() }; };
try {
  await wait(2500);
  assert.equal((await call(null, 'POST', '/login', { username: 'admin', password: 'bad' })).s, 401);
  const A = (await call(null, 'POST', '/login', { username: 'admin', password: 'demo123' })).j.token;
  const S = (await call(null, 'POST', '/login', { username: 'sales', password: 'demo123' })).j.token;
  assert.equal((await call(null, 'GET', '/products')).s, 401);
  assert.equal((await call(S, 'GET', '/employees')).s, 403, 'sales cannot read HR');
  assert.equal((await call(S, 'POST', '/products', { sku: 'X', name: 'X' })).s, 403, 'sales cannot write inventory');
  const prod = (await call(A, 'POST', '/products', { sku: 'T-1', name: 'Test item', price: 10, cost: 4, reorder: 2 })).j.id;
  assert.equal((await call(A, 'POST', '/products/' + prod + '/adjust', { qty: 5 })).s, 200);
  const cust = (await call(A, 'GET', '/customers')).j[0].id;
  const so = (await call(S, 'POST', '/sales', { customer_id: cust, lines: [{ product_id: prod, qty: 8, price: 10 }] })).j.id;
  assert.equal((await call(S, 'POST', `/sales/${so}/confirm`)).s, 409, 'insufficient stock blocked');
  await call(A, 'POST', '/products/' + prod + '/adjust', { qty: 10 });
  const c = await call(S, 'POST', `/sales/${so}/confirm`); assert.equal(c.s, 200);
  assert.equal((await call(A, 'GET', '/products')).j.find(x => x.id === prod).stock, 7);
  assert.equal((await call(S, 'POST', `/sales/${so}/confirm`)).s, 409, 'no double confirm');
  const inv = c.j.invoice_id;
  assert.equal((await call(A, 'POST', `/invoices/${inv}/pay`, { amount: 100 })).s, 409, 'overpay blocked');
  assert.equal((await call(A, 'POST', `/invoices/${inv}/pay`, { amount: 80 })).s, 200);
  assert.equal((await call(A, 'GET', `/invoices/${inv}`)).j.status, 'paid');
  const sup = (await call(A, 'GET', '/suppliers')).j[0].id;
  const po = (await call(A, 'POST', '/purchases', { supplier_id: sup, lines: [{ product_id: prod, qty: 20, cost: 5 }] })).j.id;
  await call(A, 'POST', `/purchases/${po}/receive`);
  assert.equal((await call(A, 'GET', '/products')).j.find(x => x.id === prod).stock, 27);
  assert.equal((await call(A, 'POST', `/purchases/${po}/receive`)).s, 409, 'no double receive');
  const r = (await call(A, 'GET', '/reports')).j; assert.ok(r.kpis.revenue_total > 0 && r.monthly.length === 6);
  assert.equal((await call(A, 'GET', '/users')).s, 200);
  assert.equal((await call(S, 'GET', '/users')).s, 403);
  console.log('ALL SMOKE TESTS PASSED');
} catch (e) { console.error('FAILED', e); process.exitCode = 1; } finally { p.kill(); }
