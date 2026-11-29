import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, tx, seed, verify } from './db.js';

seed();
const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const today = () => new Date().toISOString().slice(0, 10);
const pad = (p, n) => p + '-' + String(n).padStart(4, '0');

// ---- roles: module -> 'r' (read) | 'w' (read + write) ----
export const ROLES = {
  admin: { inventory: 'w', customers: 'w', suppliers: 'w', sales: 'w', purchasing: 'w', invoicing: 'w', hr: 'w', reports: 'r', admin: 'w' },
  sales: { inventory: 'r', customers: 'w', suppliers: '', sales: 'w', purchasing: '', invoicing: 'r', hr: '', reports: 'r', admin: '' },
  purchasing: { inventory: 'r', customers: '', suppliers: 'w', sales: '', purchasing: 'w', invoicing: '', hr: '', reports: 'r', admin: '' },
  warehouse: { inventory: 'w', customers: '', suppliers: 'r', sales: 'r', purchasing: 'w', invoicing: '', hr: '', reports: 'r', admin: '' },
  hr: { inventory: '', customers: '', suppliers: '', sales: '', purchasing: '', invoicing: '', hr: 'w', reports: 'r', admin: '' },
  accountant: { inventory: 'r', customers: 'r', suppliers: 'r', sales: 'r', purchasing: 'r', invoicing: 'w', hr: 'r', reports: 'r', admin: '' },
};
const can = (u, mod, write) => { const p = ROLES[u.role]?.[mod] || ''; return write ? p === 'w' : p !== ''; };

// ---- tokens (stateless, signed) ----
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const issue = u => { const b = Buffer.from(JSON.stringify({ id: u.id, exp: Date.now() + 12 * 3600e3 })).toString('base64url'); return b + '.' + sign(b); };
function auth(req) {
  const [b, s] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (!b || !s || sign(b) !== s) return null;
  const d = JSON.parse(Buffer.from(b, 'base64url').toString());
  if (d.exp < Date.now()) return null;
  return db.prepare('SELECT id,username,name,role FROM users WHERE id=?').get(d.id) || null;
}

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (m) => new HttpError(400, m);
const num = (v, name, min = 0) => { const n = Number(v); if (!Number.isFinite(n) || n < min) throw bad(`${name} must be a number >= ${min}`); return n; };
const str = (v, name, req = false) => { v = String(v ?? '').trim(); if (req && !v) throw bad(`${name} is required`); return v.slice(0, 200); };
const round = n => Math.round(n * 100) / 100;

// ---- generic master data ----
const MASTER = {
  products: { mod: 'inventory', list: 'SELECT * FROM products ORDER BY name',
    clean: b => ({ sku: str(b.sku, 'sku', true), name: str(b.name, 'name', true), category: str(b.category), unit: str(b.unit) || 'pcs', price: num(b.price, 'price'), cost: num(b.cost, 'cost'), reorder: num(b.reorder, 'reorder') }) },
  customers: { mod: 'customers', list: 'SELECT * FROM customers ORDER BY name',
    clean: b => ({ name: str(b.name, 'name', true), email: str(b.email), phone: str(b.phone), city: str(b.city), credit_limit: num(b.credit_limit || 0, 'credit_limit') }) },
  suppliers: { mod: 'suppliers', list: 'SELECT * FROM suppliers ORDER BY name',
    clean: b => ({ name: str(b.name, 'name', true), email: str(b.email), phone: str(b.phone), city: str(b.city), terms: str(b.terms) }) },
  employees: { mod: 'hr', list: 'SELECT e.*, d.name AS department FROM employees e LEFT JOIN departments d ON d.id=e.department_id ORDER BY e.name',
    clean: b => ({ name: str(b.name, 'name', true), email: str(b.email), phone: str(b.phone), department_id: b.department_id ? num(b.department_id, 'department') : null, title: str(b.title), salary: num(b.salary || 0, 'salary'), hired: str(b.hired) || today(), status: ['active', 'on_leave', 'left'].includes(b.status) ? b.status : 'active' }) },
};
function crud(name, M, method, id, body, user) {
  if (!can(user, M.mod, method !== 'GET')) throw new HttpError(403, 'Not allowed for your role');
  if (method === 'GET') return db.prepare(M.list).all();
  if (method === 'POST') {
    const c = M.clean(body), k = Object.keys(c);
    const r = db.prepare(`INSERT INTO ${name}(${k}) VALUES(${k.map(() => '?')})`).run(...k.map(x => c[x]));
    return { id: Number(r.lastInsertRowid) };
  }
  if (method === 'PUT') {
    const c = M.clean(body), k = Object.keys(c);
    db.prepare(`UPDATE ${name} SET ${k.map(x => x + '=?')} WHERE id=?`).run(...k.map(x => c[x]), id);
    return { ok: true };
  }
  if (method === 'DELETE') { db.prepare(`DELETE FROM ${name} WHERE id=?`).run(id); return { ok: true }; }
}

// ---- documents ----
const saleTotals = 'SELECT s.*, c.name AS customer FROM sales s JOIN customers c ON c.id=s.customer_id';
const invSql = `SELECT i.*, c.name AS customer, s.id AS sale_id,
  COALESCE((SELECT SUM(amount) FROM payments WHERE invoice_id=i.id),0) AS paid FROM invoices i JOIN customers c ON c.id=i.customer_id JOIN sales s ON s.id=i.sale_id`;
const withStatus = r => ({ ...r, number: pad('INV', r.id), balance: round(r.total - r.paid), status: r.paid >= r.total - 0.005 ? 'paid' : r.due < today() ? 'overdue' : 'unpaid' });

function cleanLines(lines, priceKey) {
  if (!Array.isArray(lines) || !lines.length) throw bad('Add at least one line');
  if (lines.length > 50) throw bad('Too many lines');
  return lines.map(l => {
    const p = db.prepare('SELECT id FROM products WHERE id=?').get(l.product_id);
    if (!p) throw bad('Unknown product');
    const qty = num(l.qty, 'qty', 1); if (!Number.isInteger(qty)) throw bad('qty must be a whole number');
    return { product_id: p.id, qty, [priceKey]: num(l[priceKey], priceKey) };
  });
}
const moveStock = (pid, qty, reason, ref) => {
  db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(qty, pid);
  db.prepare('INSERT INTO stock_moves(product_id,qty,reason,ref,at) VALUES(?,?,?,?,?)').run(pid, qty, reason, ref, today());
};

function sales(method, id, action, body, user) {
  if (!can(user, 'sales', method !== 'GET')) throw new HttpError(403, 'Not allowed for your role');
  if (method === 'GET' && !id) return db.prepare(saleTotals + ' ORDER BY s.date DESC, s.id DESC').all().map(r => ({ ...r, number: pad('SO', r.id) }));
  if (method === 'GET') {
    const s = db.prepare(saleTotals + ' WHERE s.id=?').get(id); if (!s) throw new HttpError(404, 'Not found');
    s.number = pad('SO', s.id);
    s.lines = db.prepare('SELECT l.*, p.name, p.sku, p.stock FROM sale_lines l JOIN products p ON p.id=l.product_id WHERE sale_id=?').all(id);
    const inv = db.prepare('SELECT id FROM invoices WHERE sale_id=?').get(id); s.invoice_id = inv?.id ?? null;
    return s;
  }
  if (method === 'POST' && !id) {
    const cust = db.prepare('SELECT id FROM customers WHERE id=?').get(body.customer_id); if (!cust) throw bad('Choose a customer');
    const lines = cleanLines(body.lines, 'price');
    return tx(() => {
      const total = round(lines.reduce((s, l) => s + l.qty * l.price, 0));
      const sid = Number(db.prepare('INSERT INTO sales(customer_id,date,status,total) VALUES(?,?,?,?)').run(cust.id, today(), 'draft', total).lastInsertRowid);
      for (const l of lines) db.prepare('INSERT INTO sale_lines(sale_id,product_id,qty,price) VALUES(?,?,?,?)').run(sid, l.product_id, l.qty, l.price);
      return { id: sid };
    });
  }
  const s = db.prepare('SELECT * FROM sales WHERE id=?').get(id); if (!s) throw new HttpError(404, 'Not found');
  if (action === 'confirm') {
    if (s.status !== 'draft') throw new HttpError(409, 'Only draft orders can be confirmed');
    return tx(() => {
      const lines = db.prepare('SELECT l.*, p.stock, p.name FROM sale_lines l JOIN products p ON p.id=l.product_id WHERE sale_id=?').all(id);
      for (const l of lines) if (l.stock < l.qty) throw new HttpError(409, `Not enough stock for ${l.name} (have ${l.stock}, need ${l.qty})`);
      for (const l of lines) moveStock(l.product_id, -l.qty, 'sale', pad('SO', id));
      db.prepare("UPDATE sales SET status='confirmed' WHERE id=?").run(id);
      const due = new Date(); due.setDate(due.getDate() + 30);
      const inv = db.prepare('INSERT INTO invoices(sale_id,customer_id,date,due,total) VALUES(?,?,?,?,?)').run(id, s.customer_id, today(), due.toISOString().slice(0, 10), s.total);
      return { invoice_id: Number(inv.lastInsertRowid) };
    });
  }
  if (action === 'cancel') {
    if (s.status !== 'draft') throw new HttpError(409, 'Only draft orders can be cancelled');
    db.prepare("UPDATE sales SET status='cancelled' WHERE id=?").run(id); return { ok: true };
  }
  throw new HttpError(404, 'Unknown action');
}

function purchases(method, id, action, body, user) {
  if (!can(user, 'purchasing', method !== 'GET')) throw new HttpError(403, 'Not allowed for your role');
  const base = 'SELECT p.*, s.name AS supplier FROM purchases p JOIN suppliers s ON s.id=p.supplier_id';
  if (method === 'GET' && !id) return db.prepare(base + ' ORDER BY p.date DESC, p.id DESC').all().map(r => ({ ...r, number: pad('PO', r.id) }));
  if (method === 'GET') {
    const p = db.prepare(base + ' WHERE p.id=?').get(id); if (!p) throw new HttpError(404, 'Not found');
    p.number = pad('PO', p.id);
    p.lines = db.prepare('SELECT l.*, pr.name, pr.sku FROM purchase_lines l JOIN products pr ON pr.id=l.product_id WHERE purchase_id=?').all(id);
    return p;
  }
  if (method === 'POST' && !id) {
    const sup = db.prepare('SELECT id FROM suppliers WHERE id=?').get(body.supplier_id); if (!sup) throw bad('Choose a supplier');
    const lines = cleanLines(body.lines, 'cost');
    return tx(() => {
      const total = round(lines.reduce((s, l) => s + l.qty * l.cost, 0));
      const pid = Number(db.prepare('INSERT INTO purchases(supplier_id,date,status,total) VALUES(?,?,?,?)').run(sup.id, today(), 'ordered', total).lastInsertRowid);
      for (const l of lines) db.prepare('INSERT INTO purchase_lines(purchase_id,product_id,qty,cost) VALUES(?,?,?,?)').run(pid, l.product_id, l.qty, l.cost);
      return { id: pid };
    });
  }
  const p = db.prepare('SELECT * FROM purchases WHERE id=?').get(id); if (!p) throw new HttpError(404, 'Not found');
  if (p.status !== 'ordered') throw new HttpError(409, 'Order is already ' + p.status);
  if (action === 'receive') return tx(() => {
    for (const l of db.prepare('SELECT * FROM purchase_lines WHERE purchase_id=?').all(id)) {
      moveStock(l.product_id, l.qty, 'purchase', pad('PO', id));
      db.prepare('UPDATE products SET cost=? WHERE id=?').run(l.cost, l.product_id);
    }
    db.prepare("UPDATE purchases SET status='received' WHERE id=?").run(id); return { ok: true };
  });
  if (action === 'cancel') { db.prepare("UPDATE purchases SET status='cancelled' WHERE id=?").run(id); return { ok: true }; }
  throw new HttpError(404, 'Unknown action');
}

function invoices(method, id, action, body, user) {
  if (!can(user, 'invoicing', method !== 'GET')) throw new HttpError(403, 'Not allowed for your role');
  if (method === 'GET' && !id) return db.prepare(invSql + ' ORDER BY i.date DESC, i.id DESC').all().map(withStatus);
  if (method === 'GET') {
    const i = db.prepare(invSql + ' WHERE i.id=?').get(id); if (!i) throw new HttpError(404, 'Not found');
    const inv = withStatus(i);
    inv.lines = db.prepare('SELECT l.qty, l.price, p.name, p.sku FROM sale_lines l JOIN products p ON p.id=l.product_id WHERE sale_id=?').all(i.sale_id);
    inv.payments = db.prepare('SELECT * FROM payments WHERE invoice_id=? ORDER BY date').all(id);
    inv.customer_info = db.prepare('SELECT * FROM customers WHERE id=?').get(i.customer_id);
    return inv;
  }
  if (action === 'pay') {
    const i = db.prepare(invSql + ' WHERE i.id=?').get(id); if (!i) throw new HttpError(404, 'Not found');
    const bal = round(i.total - i.paid), amt = round(num(body.amount, 'amount', 0.01));
    if (amt > bal + 0.005) throw new HttpError(409, `Amount exceeds balance (${bal})`);
    db.prepare('INSERT INTO payments(invoice_id,amount,date) VALUES(?,?,?)').run(id, amt, today()); return { ok: true };
  }
  throw new HttpError(404, 'Unknown action');
}

function leaves(method, id, action, body, user) {
  if (!can(user, 'hr', method !== 'GET')) throw new HttpError(403, 'Not allowed for your role');
  if (method === 'GET') return db.prepare('SELECT l.*, e.name AS employee FROM leaves l JOIN employees e ON e.id=l.employee_id ORDER BY l.start DESC').all();
  if (method === 'POST' && !id) {
    const e = db.prepare('SELECT id FROM employees WHERE id=?').get(body.employee_id); if (!e) throw bad('Choose an employee');
    const type = ['annual', 'sick', 'unpaid'].includes(body.type) ? body.type : 'annual';
    const s = str(body.start, 'start', true), en = str(body.end, 'end', true);
    if (!/^\d{4}-\d\d-\d\d$/.test(s) || !/^\d{4}-\d\d-\d\d$/.test(en) || en < s) throw bad('Invalid dates');
    return { id: Number(db.prepare('INSERT INTO leaves(employee_id,type,start,end) VALUES(?,?,?,?)').run(e.id, type, s, en).lastInsertRowid) };
  }
  if (action === 'approve' || action === 'reject') {
    db.prepare('UPDATE leaves SET status=? WHERE id=? AND status=\'pending\'').run(action === 'approve' ? 'approved' : 'rejected', id); return { ok: true };
  }
  throw new HttpError(404, 'Unknown action');
}

function users(method, id, body, user) {
  if (!can(user, 'admin', true)) throw new HttpError(403, 'Admins only');
  if (method === 'GET') return { users: db.prepare('SELECT id,username,name,role FROM users ORDER BY id').all(), roles: ROLES };
  if (method === 'PUT') {
    if (!ROLES[body.role]) throw bad('Unknown role');
    if (id === user.id && body.role !== 'admin') throw new HttpError(409, 'You cannot remove your own admin role');
    db.prepare('UPDATE users SET role=? WHERE id=?').run(body.role, id); return { ok: true };
  }
  throw new HttpError(404, 'Unknown');
}

function adjust(id, body, user) {
  if (!can(user, 'inventory', true)) throw new HttpError(403, 'Not allowed for your role');
  const q = num(body.qty, 'qty', -1e6); if (!Number.isInteger(q) || q === 0) throw bad('qty must be a non-zero whole number');
  const p = db.prepare('SELECT * FROM products WHERE id=?').get(id); if (!p) throw new HttpError(404, 'Not found');
  if (p.stock + q < 0) throw new HttpError(409, 'Stock cannot go below zero');
  moveStock(id, q, 'adjustment', str(body.note) || 'Manual adjustment'); return { ok: true };
}

function reports() {
  const month = today().slice(0, 7);
  const one = (q, ...a) => db.prepare(q).get(...a);
  const inv = db.prepare(invSql).all().map(withStatus);
  const aging = { current: 0, d1_30: 0, d31_60: 0, d60plus: 0 };
  for (const i of inv) if (i.balance > 0.005) {
    const late = Math.floor((Date.now() - new Date(i.due)) / 864e5);
    aging[late <= 0 ? 'current' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : 'd60plus'] += i.balance;
  }
  const months = [];
  for (let k = 5; k >= 0; k--) { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - k); months.push(d.toISOString().slice(0, 7)); }
  const byMonth = Object.fromEntries(db.prepare("SELECT substr(date,1,7) m, SUM(total) t FROM sales WHERE status='confirmed' GROUP BY m").all().map(r => [r.m, r.t]));
  const buyByMonth = Object.fromEntries(db.prepare("SELECT substr(date,1,7) m, SUM(total) t FROM purchases WHERE status='received' GROUP BY m").all().map(r => [r.m, r.t]));
  return {
    kpis: {
      revenue_month: round(one("SELECT COALESCE(SUM(total),0) t FROM sales WHERE status='confirmed' AND substr(date,1,7)=?", month).t),
      revenue_total: round(one("SELECT COALESCE(SUM(total),0) t FROM sales WHERE status='confirmed'").t),
      receivable: round(inv.reduce((s, i) => s + i.balance, 0)),
      overdue: round(inv.filter(i => i.status === 'overdue').reduce((s, i) => s + i.balance, 0)),
      stock_value: round(one('SELECT COALESCE(SUM(stock*cost),0) t FROM products').t),
      low_stock: one('SELECT COUNT(*) n FROM products WHERE stock<=reorder').n,
      open_sales: one("SELECT COUNT(*) n FROM sales WHERE status='draft'").n,
      open_purchases: one("SELECT COUNT(*) n FROM purchases WHERE status='ordered'").n,
      headcount: one("SELECT COUNT(*) n FROM employees WHERE status!='left'").n,
      payroll: round(one("SELECT COALESCE(SUM(salary),0) t FROM employees WHERE status!='left'").t),
      pending_leaves: one("SELECT COUNT(*) n FROM leaves WHERE status='pending'").n,
    },
    monthly: months.map(m => ({ month: m, sales: round(byMonth[m] || 0), purchases: round(buyByMonth[m] || 0) })),
    top_products: db.prepare("SELECT p.name, SUM(l.qty) qty, SUM(l.qty*l.price) revenue FROM sale_lines l JOIN sales s ON s.id=l.sale_id JOIN products p ON p.id=l.product_id WHERE s.status='confirmed' GROUP BY p.id ORDER BY revenue DESC LIMIT 6").all().map(r => ({ ...r, revenue: round(r.revenue) })),
    top_customers: db.prepare("SELECT c.name, SUM(s.total) revenue FROM sales s JOIN customers c ON c.id=s.customer_id WHERE s.status='confirmed' GROUP BY c.id ORDER BY revenue DESC LIMIT 5").all().map(r => ({ ...r, revenue: round(r.revenue) })),
    low_stock: db.prepare('SELECT id,sku,name,stock,reorder FROM products WHERE stock<=reorder ORDER BY stock-reorder LIMIT 10').all(),
    stock_by_category: db.prepare('SELECT category, SUM(stock*cost) value, SUM(stock) units FROM products GROUP BY category ORDER BY value DESC').all().map(r => ({ ...r, value: round(r.value) })),
    aging: Object.fromEntries(Object.entries(aging).map(([k, v]) => [k, round(v)])),
    headcount_by_dept: db.prepare("SELECT d.name, COUNT(e.id) n, COALESCE(SUM(e.salary),0) payroll FROM departments d LEFT JOIN employees e ON e.department_id=d.id AND e.status!='left' GROUP BY d.id ORDER BY n DESC").all(),
  };
}

// ---- routing ----
function route(req, body, user) {
  const url = new URL(req.url, 'http://x'); const parts = url.pathname.split('/').filter(Boolean).slice(1);
  const [res, a, b] = parts, m = req.method;
  let id = a && /^\d+$/.test(a) ? Number(a) : null, action = id ? b : a;
  if (res === 'me') return { user, perms: ROLES[user.role] };
  if (MASTER[res]) return crud(res, MASTER[res], m, id, body, user);
  if (res === 'departments') return db.prepare('SELECT * FROM departments ORDER BY name').all();
  if (res === 'sales') return sales(m, id, action, body, user);
  if (res === 'purchases') return purchases(m, id, action, body, user);
  if (res === 'invoices') return invoices(m, id, action, body, user);
  if (res === 'leaves') return leaves(m, id, action, body, user);
  if (res === 'users') return users(m, id, body, user);
  if (res === 'reports') { if (!can(user, 'reports')) throw new HttpError(403, 'Not allowed'); return reports(); }
  if (res === 'products' || res === 'moves') { /* fallthrough guard */ }
  throw new HttpError(404, 'Unknown endpoint');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e6) throw bad('Body too large'); }
      let body = {}; if (raw) try { body = JSON.parse(raw); } catch { throw bad('Invalid JSON'); }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(body.username || '').toLowerCase());
        if (!u || !verify(String(body.password || ''), u.pass)) throw new HttpError(401, 'Wrong username or password');
        return send(200, { token: issue(u), user: { id: u.id, username: u.username, name: u.name, role: u.role } });
      }
      if (url.pathname === '/api/health') return send(200, { ok: true });
      const user = auth(req); if (!user) throw new HttpError(401, 'Please sign in');
      // product-specific extras
      const pm = url.pathname.match(/^\/api\/products\/(\d+)\/(adjust|moves)$/);
      if (pm && pm[2] === 'adjust' && req.method === 'POST') return send(200, adjust(Number(pm[1]), body, user));
      if (pm && pm[2] === 'moves' && req.method === 'GET') { if (!can(user, 'inventory')) throw new HttpError(403, 'Not allowed'); return send(200, db.prepare('SELECT * FROM stock_moves WHERE product_id=? ORDER BY id DESC LIMIT 30').all(Number(pm[1]))); }
      return send(200, route(req, body, user));
    }
    // static
    let f = path.normalize(path.join(PUB, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUB, 'index.html');
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    if (e instanceof HttpError) return send(e.code, { error: e.message });
    if (String(e.message).includes('FOREIGN KEY')) return send(409, { error: 'This record is in use and cannot be deleted' });
    if (String(e.message).includes('UNIQUE')) return send(409, { error: 'That value already exists' });
    console.error(e); send(500, { error: 'Server error' });
  }
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`ERP sample running on http://localhost:${PORT}`));
