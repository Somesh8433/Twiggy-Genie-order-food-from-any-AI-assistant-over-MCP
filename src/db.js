import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, scryptSync, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import restaurants from '../data/restaurants.json' with { type: 'json' };
import dishes from '../data/dishes.json' with { type: 'json' };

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

const schema = [
  'CREATE TABLE IF NOT EXISTS restaurants(id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS dishes(id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), data TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id)',
  'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, profile TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires BIGINT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS carts(user_id TEXT PRIMARY KEY REFERENCES users(id), version INTEGER NOT NULL DEFAULT 0, items TEXT NOT NULL DEFAULT '[]')",
  'CREATE TABLE IF NOT EXISTS confirmations(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), version INTEGER NOT NULL, snapshot TEXT NOT NULL, expires BIGINT NOT NULL, used INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), snapshot TEXT NOT NULL, created BIGINT NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0)',
  'CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id)',
  'CREATE TABLE IF NOT EXISTS chats(user_id TEXT PRIMARY KEY REFERENCES users(id), state TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS chat_locks(user_id TEXT PRIMARY KEY REFERENCES users(id), owner TEXT NOT NULL, expires BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rate_limits(key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires BIGINT NOT NULL)'
];

// A common asynchronous interface keeps transaction boundaries identical on both databases.
class Store {
  constructor(sqlitePath, url, DatabaseSync) {
    this.context = new AsyncLocalStorage();
    this.tail = Promise.resolve();
    if (url) {
      pg.types.setTypeParser(20, Number);
      this.pool = new pg.Pool({ connectionString:url, max:3, idleTimeoutMillis:10000, connectionTimeoutMillis:15000 });
    } else {
      if (sqlitePath !== ':memory:') mkdirSync(dirname(sqlitePath), {recursive:true});
      this.sqlite = new DatabaseSync(sqlitePath);
      this.sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    }
  }
  async serial(fn) {
    const previous=this.tail;
    let release;
    this.tail=new Promise(r=>{release=r;});
    await previous;
    try { return await fn(); } finally { release(); }
  }
  async query(sql, args, mode) {
    const active=this.context.getStore();
    if (this.pool) {
      let i=0;
      const result=await (active || this.pool).query(sql.replace(/\?/g,()=>'$'+(++i)),args);
      return mode==='get'?result.rows[0]:mode==='all'?result.rows:{changes:result.rowCount};
    }
    const execute=()=>{
      const stmt=this.sqlite.prepare(sql);
      return stmt[mode](...args);
    };
    return active ? execute() : this.serial(execute);
  }
  prepare(sql) {
    return Object.fromEntries(['get','all','run'].map(mode=>[mode,(...args)=>this.query(sql,args,mode)]));
  }
  async transaction(fn) {
    if (this.context.getStore()) throw new Error('Nested transactions are not supported.');
    if (this.pool) {
      const client=await this.pool.connect();
      try {
        await client.query('BEGIN');
        // Serialize commerce mutations across function instances.
        await client.query('SELECT pg_advisory_xact_lock(72418031)');
        const result=await this.context.run(client,fn);
        await client.query('COMMIT');
        return result;
      } catch(e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
    }
    return this.serial(async()=>{
      this.sqlite.exec('BEGIN IMMEDIATE');
      try {
        const result=await this.context.run(true,fn);
        this.sqlite.exec('COMMIT');
        return result;
      } catch(e) { this.sqlite.exec('ROLLBACK'); throw e; }
    });
  }
  async close() { if (this.pool) await this.pool.end(); else this.sqlite.close(); }
}
export const transaction = (db, fn) => db.transaction(fn);

export async function openDb(path = process.env.TWIGGY_DB || resolve(root, 'var/twiggy.sqlite')) {
  const url = path === ':memory:' ? undefined : (process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_POSTGRES_URL);
  if (process.env.VERCEL && !url && path !== ':memory:') {
    const error=new Error('Set DATABASE_URL to a Postgres connection string in Vercel project settings, then redeploy.');
    error.code='DATABASE_NOT_CONFIGURED';
    throw error;
  }
  const DatabaseSync=url ? undefined : (await import('node:sqlite')).DatabaseSync;
  const db=new Store(path,url,DatabaseSync);
  try { await db.transaction(async()=>{
    for (const sql of schema) await db.prepare(sql).run();
    const seeded=await db.prepare('SELECT id FROM restaurants LIMIT 1').get();
    if (seeded) return;
    for (const [table,columns,rows] of [
      ['restaurants',['id','data'],restaurants.map(r=>[r.id,JSON.stringify(r)])],
      ['dishes',['id','restaurant_id','data'],dishes.map(d=>[d.id,d.restaurant_id,JSON.stringify(d)])]
    ]) {
      for (let i=0;i<rows.length;i+=200) {
        const batch=rows.slice(i,i+200);
        const values=batch.map(()=> '('+columns.map(()=>'?').join(',')+')').join(',');
        await db.prepare('INSERT INTO '+table+'('+columns.join(',')+') VALUES '+values+' ON CONFLICT(id) DO NOTHING').run(...batch.flat());
      }
    }
  }); } catch(error) {
    await db.close().catch(()=>{});
    throw error;
  }
  return db;
}
