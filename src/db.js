import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, scryptSync, timingSafeEqual } from 'node:crypto';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const cities = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777],
  Delhi: [28.6139, 77.209], Hyderabad: [17.385, 78.4867],
  Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567]
};
export const id = () => randomBytes(18).toString('base64url');
export const hash = s => createHash('sha256').update(s).digest('hex');
export function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}
export function verifyPassword(password, stored) {
  if (!stored) return false;
  const [salt, key] = stored.split(':');
  const expected = Buffer.from(key, 'hex');
  return timingSafeEqual(expected, scryptSync(password, salt, 64));
}
export function openDb(path = process.env.TWIGGY_DB || resolve(root, 'var/twiggy.sqlite')) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS restaurants(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dishes(id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, profile TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS carts(user_id TEXT PRIMARY KEY REFERENCES users(id), version INTEGER NOT NULL DEFAULT 0, items TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS confirmations(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), version INTEGER NOT NULL, snapshot TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), snapshot TEXT NOT NULL, created INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id);
    CREATE TABLE IF NOT EXISTS chats(user_id TEXT PRIMARY KEY REFERENCES users(id), state TEXT NOT NULL);
  `);
  if (!db.prepare('SELECT id FROM restaurants LIMIT 1').get()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = db.prepare('INSERT OR IGNORE INTO restaurants VALUES (?,?)');
      const d = db.prepare('INSERT OR IGNORE INTO dishes VALUES (?,?,?)');
      for (const x of JSON.parse(readFileSync(resolve(root, 'data/restaurants.json'), 'utf8'))) r.run(x.id, JSON.stringify(x));
      for (const x of JSON.parse(readFileSync(resolve(root, 'data/dishes.json'), 'utf8'))) d.run(x.id, x.restaurant_id, JSON.stringify(x));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return db;
}
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const value = fn(); db.exec('COMMIT'); return value; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
