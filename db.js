import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const file = process.env.DB_FILE || path.join(process.cwd(), 'data', 'erp.db');
if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
export const db = new DatabaseSync(file);
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');

export function hash(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
export function verify(pw, stored) {
  const [salt, h] = stored.split(':');
  const a = Buffer.from(crypto.scryptSync(pw, salt, 32).toString('hex'));
  return a.length === Buffer.from(h).length && crypto.timingSafeEqual(a, Buffer.from(h));
}
export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, pass TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, sku TEXT UNIQUE NOT NULL, name TEXT NOT NULL, category TEXT DEFAULT '', unit TEXT DEFAULT 'pcs', price REAL NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, stock INTEGER NOT NULL DEFAULT 0, reorder INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS stock_moves(id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), qty INTEGER NOT NULL, reason TEXT NOT NULL, ref TEXT DEFAULT '', at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT DEFAULT '', phone TEXT DEFAULT '', city TEXT DEFAULT '', credit_limit REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT DEFAULT '', phone TEXT DEFAULT '', city TEXT DEFAULT '', terms TEXT DEFAULT 'Net 30');
CREATE TABLE IF NOT EXISTS sales(id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', total REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sale_lines(id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE, product_id INTEGER NOT NULL REFERENCES products(id), qty INTEGER NOT NULL, price REAL NOT NULL);
CREATE TABLE IF NOT EXISTS purchases(id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL REFERENCES suppliers(id), date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ordered', total REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS purchase_lines(id INTEGER PRIMARY KEY, purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE, product_id INTEGER NOT NULL REFERENCES products(id), qty INTEGER NOT NULL, cost REAL NOT NULL);
CREATE TABLE IF NOT EXISTS invoices(id INTEGER PRIMARY KEY, sale_id INTEGER UNIQUE NOT NULL REFERENCES sales(id), customer_id INTEGER NOT NULL REFERENCES customers(id), date TEXT NOT NULL, due TEXT NOT NULL, total REAL NOT NULL);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, amount REAL NOT NULL, date TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS departments(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS employees(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT DEFAULT '', phone TEXT DEFAULT '', department_id INTEGER REFERENCES departments(id), title TEXT DEFAULT '', salary REAL DEFAULT 0, hired TEXT, status TEXT DEFAULT 'active');
CREATE TABLE IF NOT EXISTS leaves(id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE, type TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
`);

// ---- demo data ----
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return d.toISOString().slice(0, 10); };

export function seed() {
  if (db.prepare('SELECT COUNT(*) n FROM users').get().n) return;
  const r = rng(42), pick = a => a[Math.floor(r() * a.length)], int = (a, b) => a + Math.floor(r() * (b - a + 1));
  tx(() => {
    const pw = process.env.DEMO_PASSWORD || 'demo123';
    for (const [u, n, role] of [['admin', 'Amira Hassan', 'admin'], ['sales', 'Omar Said', 'sales'], ['purchasing', 'Layla Nasser', 'purchasing'], ['warehouse', 'Karim Fouad', 'warehouse'], ['hr', 'Salma Adel', 'hr'], ['accountant', 'Youssef Mourad', 'accountant']])
      db.prepare('INSERT INTO users(username,name,role,pass) VALUES(?,?,?,?)').run(u, n, role, hash(pw));
    const cats = { Office: ['Notebook A5', 'Ballpoint Pens (box)', 'Desk Organizer', 'Stapler', 'Printer Paper (ream)', 'Whiteboard Markers'], Electronics: ['USB-C Cable', 'Wireless Mouse', 'Mechanical Keyboard', 'Webcam HD', 'Laptop Stand', 'Power Bank 10k'], Furniture: ['Office Chair', 'Standing Desk', 'Bookshelf', 'Filing Cabinet'], Kitchen: ['Coffee Beans 1kg', 'Electric Kettle', 'Mug Set', 'Water Bottle'], Safety: ['First Aid Kit', 'Fire Extinguisher', 'Safety Gloves', 'Hi-Vis Vest'] };
    let sku = 1000; const prods = [];
    for (const [cat, names] of Object.entries(cats)) for (const n of names) {
      const cost = +(int(3, 120) + r()).toFixed(2), price = +(cost * (1.25 + r() * .5)).toFixed(2);
      const p = db.prepare('INSERT INTO products(sku,name,category,price,cost,stock,reorder) VALUES(?,?,?,?,?,?,?)').run('SKU-' + (sku++), n, cat, price, cost, 0, int(10, 40));
      prods.push({ id: Number(p.lastInsertRowid), price, cost });
    }
    const cn = ['Nile Trading Co.', 'Delta Supplies', 'Alexandria Printworks', 'Cairo Tech Hub', 'Giza Logistics', 'Red Sea Offices', 'Luxor Hospitality', 'Sinai Builders', 'Mediterranean Foods', 'Aswan Clinics', 'Pyramid Studios', 'Suez Marine', 'Oasis Schools', 'Horus Retail', 'Sahara Energy'];
    const cities = ['Cairo', 'Alexandria', 'Giza', 'Luxor', 'Aswan', 'Suez'];
    const custs = cn.map((n, i) => Number(db.prepare('INSERT INTO customers(name,email,phone,city,credit_limit) VALUES(?,?,?,?,?)').run(n, `buyer${i + 1}@example.com`, '+20 10 0000 ' + (1000 + i), pick(cities), int(2, 20) * 1000).lastInsertRowid));
    const sn = ['Orient Wholesale', 'Karnak Imports', 'Memphis Paper Mills', 'Zamalek Electronics', 'Fayoum Furniture', 'Safe & Sound Ltd', 'Bean Origin Co.', 'Mokattam Metals'];
    const sups = sn.map((n, i) => Number(db.prepare('INSERT INTO suppliers(name,email,phone,city,terms) VALUES(?,?,?,?,?)').run(n, `sales${i + 1}@example.org`, '+20 12 0000 ' + (2000 + i), pick(cities), pick(['Net 15', 'Net 30', 'Net 45', 'Prepaid'])).lastInsertRowid));
    // purchases (received) give opening stock
    const move = (pid, qty, reason, ref, at) => db.prepare('INSERT INTO stock_moves(product_id,qty,reason,ref,at) VALUES(?,?,?,?,?)').run(pid, qty, reason, ref, at);
    const addStock = (pid, q) => db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(q, pid);
    for (let i = 0; i < 14; i++) {
      const date = day(-int(30, 200)), lines = prods.slice().sort(() => r() - .5).slice(0, int(3, 7)).map(p => ({ p, q: int(40, 200) }));
      const total = +lines.reduce((s, l) => s + l.q * l.p.cost, 0).toFixed(2);
      const id = Number(db.prepare('INSERT INTO purchases(supplier_id,date,status,total) VALUES(?,?,?,?)').run(pick(sups), date, 'received', total).lastInsertRowid);
      for (const l of lines) { db.prepare('INSERT INTO purchase_lines(purchase_id,product_id,qty,cost) VALUES(?,?,?,?)').run(id, l.p.id, l.q, l.p.cost); addStock(l.p.id, l.q); move(l.p.id, l.q, 'purchase', 'PO-' + String(id).padStart(4, '0'), date); }
    }
    for (let i = 0; i < 3; i++) {
      const lines = prods.slice(i * 4, i * 4 + 4).map(p => ({ p, q: int(20, 60) }));
      const id = Number(db.prepare('INSERT INTO purchases(supplier_id,date,status,total) VALUES(?,?,?,?)').run(pick(sups), day(-int(1, 8)), 'ordered', +lines.reduce((s, l) => s + l.q * l.p.cost, 0).toFixed(2)).lastInsertRowid);
      for (const l of lines) db.prepare('INSERT INTO purchase_lines(purchase_id,product_id,qty,cost) VALUES(?,?,?,?)').run(id, l.p.id, l.q, l.p.cost);
    }
    // sales over ~6 months, mostly confirmed + invoiced
    const sales = [];
    for (let i = 0; i < 70; i++) {
      const date = day(-Math.floor(Math.pow(r(), 1.3) * 180)), lines = prods.slice().sort(() => r() - .5).slice(0, int(1, 4)).map(p => ({ p, q: int(2, 14) }));
      const total = +lines.reduce((s, l) => s + l.q * l.p.price, 0).toFixed(2);
      const status = i < 66 ? 'confirmed' : 'draft';
      const id = Number(db.prepare('INSERT INTO sales(customer_id,date,status,total) VALUES(?,?,?,?)').run(pick(custs), date, status, total).lastInsertRowid);
      for (const l of lines) db.prepare('INSERT INTO sale_lines(sale_id,product_id,qty,price) VALUES(?,?,?,?)').run(id, l.p.id, l.q, l.p.price);
      if (status === 'confirmed') {
        for (const l of lines) { addStock(l.p.id, -l.q); move(l.p.id, -l.q, 'sale', 'SO-' + String(id).padStart(4, '0'), date); }
        const cust = db.prepare('SELECT customer_id FROM sales WHERE id=?').get(id).customer_id;
        const d = new Date(date); d.setDate(d.getDate() + 30);
        const inv = Number(db.prepare('INSERT INTO invoices(sale_id,customer_id,date,due,total) VALUES(?,?,?,?,?)').run(id, cust, date, d.toISOString().slice(0, 10), total).lastInsertRowid);
        const age = (Date.now() - new Date(date)) / 864e5, x = r();
        if (age > 45 ? x < .85 : x < .35) db.prepare('INSERT INTO payments(invoice_id,amount,date) VALUES(?,?,?)').run(inv, total, day(-Math.max(0, Math.floor(age) - int(3, 25))));
        else if (x < .5) db.prepare('INSERT INTO payments(invoice_id,amount,date) VALUES(?,?,?)').run(inv, +(total * .4).toFixed(2), day(-Math.max(0, Math.floor(age) - 5)));
      }
    }
    // keep stock non-negative and healthy: top up with an adjustment, leave a few low
    for (const p of db.prepare('SELECT id,stock,reorder FROM products').all()) {
      if (p.stock < 0) { addStock(p.id, -p.stock + int(5, 60)); move(p.id, -p.stock + 0, 'adjustment', 'Opening count', day(-1)); }
    }
    db.exec('UPDATE products SET stock=reorder-3 WHERE id IN (2,9,17)');
    const depts = ['Management', 'Sales', 'Purchasing', 'Warehouse', 'Finance', 'HR'].map(n => Number(db.prepare('INSERT INTO departments(name) VALUES(?)').run(n).lastInsertRowid));
    const emps = [['Amira Hassan', 0, 'General Manager', 4200], ['Omar Said', 1, 'Sales Lead', 2100], ['Nour Khaled', 1, 'Sales Representative', 1400], ['Hana Mostafa', 1, 'Sales Representative', 1350], ['Layla Nasser', 2, 'Purchasing Manager', 1900], ['Tarek Samir', 2, 'Buyer', 1300], ['Karim Fouad', 3, 'Warehouse Supervisor', 1600], ['Mina Girgis', 3, 'Warehouse Clerk', 950], ['Rana Ali', 3, 'Driver', 900], ['Youssef Mourad', 4, 'Accountant', 1700], ['Dina Farid', 4, 'Accounts Clerk', 1100], ['Salma Adel', 5, 'HR Officer', 1500]];
    const eids = emps.map(([n, d, t, s], i) => Number(db.prepare('INSERT INTO employees(name,email,phone,department_id,title,salary,hired,status) VALUES(?,?,?,?,?,?,?,?)').run(n, n.toLowerCase().replace(' ', '.') + '@example.com', '+20 11 0000 ' + (3000 + i), depts[d], t, s, day(-int(100, 1800)), i === 8 ? 'on_leave' : 'active').lastInsertRowid));
    [[2, 'annual', 5, 9, 'approved'], [8, 'sick', -3, 2, 'approved'], [3, 'annual', 12, 18, 'pending'], [7, 'unpaid', 20, 22, 'pending'], [5, 'annual', -30, -26, 'approved'], [10, 'sick', -10, -9, 'rejected']].forEach(([e, t, a, b, s]) => db.prepare('INSERT INTO leaves(employee_id,type,start,end,status) VALUES(?,?,?,?,?)').run(eids[e], t, day(a), day(b), s));
  });
}
