import { cities, id, transaction, hash, passwordHash, verifyPassword } from './db.js';

export class Fault extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new Fault(code, message, status); };
export const allergens = ['peanut','tree_nut','dairy','gluten','soy','egg','shellfish'];
const aliases = { peanuts:'peanut', groundnut:'peanut', groundnuts:'peanut', nuts:'tree_nut', 'tree nuts':'tree_nut', milk:'dairy', eggs:'egg', soya:'soy', prawn:'shellfish', prawns:'shellfish', shrimp:'shellfish' };
export function normalizeAllergen(s) {
  const v = String(s).trim().toLowerCase().replaceAll('-', '_');
  return aliases[v] || v;
}
export function profileOf(p = {}) {
  const diet = p.diet || 'veg';
  const city = Object.keys(cities).find(c => c.toLowerCase() === String(p.city || 'Bengaluru').toLowerCase());
  if (!['veg','jain','eggetarian','nonveg'].includes(diet) || !city) fail('PROFILE', 'Choose a supported diet and city.');
  if (!Array.isArray(p.allergens || [])) fail('PROFILE', 'Allergens must be a list.');
  const a = [...new Set((p.allergens || []).map(normalizeAllergen))];
  if (a.some(x => !allergens.includes(x))) fail('PROFILE', 'Unsupported allergen. Use peanut, tree_nut, dairy, gluten, soy, egg or shellfish.');
  const budget = Number(p.budget ?? 500);
  const lat = Number(p.lat ?? cities[city][0]), lng = Number(p.lng ?? cities[city][1]);
  if (!Number.isFinite(budget) || budget < 1 || budget > 100000 || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat)>90 || Math.abs(lng)>180) fail('PROFILE','Invalid budget or coordinates.');
  return { diet, allergens:a, city, budget, lat, lng, address:String(p.address || city).slice(0,300) };
}
// Conservative supplement to the supplied allergen labels for obvious ingredients.
export function dishAllergens(d) {
  const a = new Set(d.allergens);
  const n = d.name.toLowerCase();
  for (const [allergen, re] of Object.entries({
    peanut:/peanut|groundnut/, tree_nut:/cashew|almond|walnut|pistachio|kaju/,
    dairy:/paneer|cheese|butter|cream|milk|yogurt|curd|ghee|rabri|kheer|lassi/,
    gluten:/wheat|naan|roti|bread|paratha|pasta/, soy:/soy|soya|tofu/,
    egg:/\begg|omelette|omelet/, shellfish:/prawn|shrimp|crab|lobster|shellfish/
  })) if (re.test(n)) a.add(allergen);
  if (d.veg_type === 'egg') a.add('egg');
  return [...a];
}
export function safe(d, p) {
  if (p.diet === 'veg' && d.veg_type !== 'veg') return false;
  if (p.diet === 'jain' && (d.veg_type !== 'veg' || !d.jain_friendly)) return false;
  if (p.diet === 'eggetarian' && d.veg_type === 'nonveg') return false;
  return !dishAllergens(d).some(a => p.allergens.includes(a));
}
export function distanceKm(r,p) {
  const rad = x => x * Math.PI / 180;
  const a = Math.sin(rad(r.lat-p.lat)/2)**2 + Math.cos(rad(p.lat))*Math.cos(rad(r.lat))*Math.sin(rad(r.lng-p.lng)/2)**2;
  return 6371 * 2 * Math.asin(Math.min(1,Math.sqrt(a)));
}
export function eta(r,d,p) { return d.prep_minutes + Math.ceil(distanceKm(r,p) / 20 * 60); }
export class Commerce {
  constructor(db) { this.db=db; this.cataloguePromise=null; }
  async catalogue() {
    if (!this.cataloguePromise) this.cataloguePromise=(async()=>{
      const rs=await this.db.prepare('SELECT data FROM restaurants').all();
      const ds=await this.db.prepare('SELECT data FROM dishes').all();
      const restaurants=new Map(rs.map(x=>{const r=JSON.parse(x.data);return [r.id,r];}));
      const dishes=new Map(ds.map(x=>{const d=JSON.parse(x.data);return [d.id,d];}));
      const menus=new Map([...restaurants.keys()].map(id=>[id,[]]));
      for (const d of dishes.values()) menus.get(d.restaurant_id).push(d);
      return {restaurants,dishes,menus};
    })().catch(e=>{this.cataloguePromise=null;throw e;});
    return this.cataloguePromise;
  }
  async restaurant(rid) {
    const r=(await this.catalogue()).restaurants.get(rid);
    if (!r) fail('NOT_FOUND','Restaurant not found.',404);
    return r;
  }
  async dish(did) {
    const d=(await this.catalogue()).dishes.get(did);
    if (!d) fail('NOT_FOUND','Dish not found.',404);
    return d;
  }
  async profile(uid) {
    const row=await this.db.prepare('SELECT profile FROM users WHERE id=?').get(uid);
    if (!row) fail('AUTH','Unknown user.',401);
    return JSON.parse(row.profile);
  }
  async createUser(p, email=null, password=null) {
    const profile=profileOf(p || {}), uid=id(), token=id()+id();
    await transaction(this.db,async()=>{
      if (email && await this.db.prepare('SELECT id FROM users WHERE email=?').get(email)) fail('EMAIL','Email already registered.',409);
      await this.db.prepare('INSERT INTO users VALUES (?,?,?,?)').run(uid,email,password ? passwordHash(password) : null,JSON.stringify(profile));
      await this.db.prepare('INSERT INTO carts(user_id) VALUES (?)').run(uid);
      await this.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(hash(token),uid,Date.now()+30*86400000);
    });
    return {token,uid,profile};
  }
  async login(email,password) {
    const row=await this.db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!row || !verifyPassword(password,row.password)) fail('AUTH','Invalid email or password.',401);
    const token=id()+id();
    await this.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(hash(token),row.id,Date.now()+30*86400000);
    return {token,uid:row.id,profile:JSON.parse(row.profile)};
  }
  async authenticate(token) {
    if (!token || token.length>200) fail('AUTH','Bearer token required.',401);
    const s=await this.db.prepare('SELECT user_id FROM sessions WHERE token_hash=? AND expires>?').get(hash(token),Date.now());
    if (!s) fail('AUTH','Invalid or expired session.',401);
    return s.user_id;
  }
  async updateProfile(uid,p) {
    return transaction(this.db,async()=>{
      const previous=await this.profile(uid), merged={...previous,...p};
      if (p.city && p.city!==previous.city && p.lat==null && p.lng==null) {
        delete merged.lat; delete merged.lng;
        if (!p.address) merged.address=p.city;
      }
      const profile=profileOf(merged);
      await this.db.prepare('UPDATE users SET profile=? WHERE id=?').run(JSON.stringify(profile),uid);
      await this.db.prepare('DELETE FROM confirmations WHERE user_id=? AND used=0').run(uid);
      return profile;
    });
  }
  async search(uid,f={}) {
    const p=await this.profile(uid), city=f.city || p.city;
    if (city.toLowerCase() !== p.city.toLowerCase()) return [];
    const {restaurants,menus}=await this.catalogue(), result=[];
    for (const r of restaurants.values()) {
      if (r.city.toLowerCase()!==city.toLowerCase() || !r.is_open) continue;
      if (f.cuisine && !r.cuisine.toLowerCase().includes(f.cuisine.toLowerCase())) continue;
      if (f.query && !r.name.toLowerCase().includes(f.query.toLowerCase()) && !r.cuisine.toLowerCase().includes(f.query.toLowerCase())) continue;
      if (f.min_rating != null && r.rating<f.min_rating) continue;
      const ds=menus.get(r.id).filter(d=>safe(d,p) && (!f.veg || d.veg_type==='veg') && (f.max_price==null || d.price<=f.max_price) &&
        (f.min_spice==null || d.spice_level>=f.min_spice) && (f.max_eta_minutes==null || eta(r,d,p)<=f.max_eta_minutes));
      if (!ds.length) continue;
      result.push({...r, distance_km:Math.round(distanceKm(r,p)*10)/10, min_price:Math.min(...ds.map(d=>d.price)), min_eta_minutes:Math.min(...ds.map(d=>eta(r,d,p)))});
    }
    return result.sort((a,b)=>a.min_eta_minutes-b.min_eta_minutes || b.rating-a.rating).slice(0,f.limit ?? 20);
  }
  async menu(uid,rid,f={}) {
    const p=await this.profile(uid), r=await this.restaurant(rid);
    if (r.city!==p.city) fail('CITY','Restaurant is outside your delivery city.');
    const dishes=(await this.catalogue()).menus.get(rid)
      .map(d=>({...d, eta_minutes:eta(r,d,p), eligible:safe(d,p)}))
      .filter(d=>(f.include_unsafe || d.eligible) && (f.max_price==null || d.price<=f.max_price) &&
        (f.min_spice==null || d.spice_level>=f.min_spice) && (f.max_spice==null || d.spice_level<=f.max_spice) &&
        (f.max_eta_minutes==null || d.eta_minutes<=f.max_eta_minutes));
    return {restaurant:r,dishes};
  }
  async cart(uid) {
    const row=await this.db.prepare('SELECT * FROM carts WHERE user_id=?').get(uid);
    const items=JSON.parse(row.items), p=await this.profile(uid);
    const {dishes,restaurants}=await this.catalogue();
    let total=0, minutes=0;
    const lines=items.map(({dish_id,quantity})=>{
      const d=dishes.get(dish_id), r=restaurants.get(d.restaurant_id);
      total+=d.price*quantity; minutes=Math.max(minutes,eta(r,d,p));
      return {dish_id, name:d.name, quantity, price:d.price, line_total:d.price*quantity, restaurant_id:r.id, eligible:safe(d,p)};
    });
    return {version:row.version, items:lines, restaurant_id:lines[0]?.restaurant_id || null, total, eta_minutes:minutes, budget:p.budget};
  }
  async writeCart(uid,items) {
    await this.db.prepare('UPDATE carts SET items=?, version=version+1 WHERE user_id=?').run(JSON.stringify(items),uid);
    return this.cart(uid);
  }
  async setItem(uid,did,quantity,mode='add') {
    return transaction(this.db,async()=>{
      const p=await this.profile(uid), d=await this.dish(did), r=await this.restaurant(d.restaurant_id);
      if (quantity===0 && mode==='set') {
        const items=(await this.cart(uid)).items.filter(x=>x.dish_id!==did).map(({dish_id,quantity})=>({dish_id,quantity}));
        return this.writeCart(uid,items);
      }
      if (!r.is_open || r.city!==p.city) fail('CLOSED','Restaurant is closed or outside your city.');
      if (!safe(d,p)) fail('UNSAFE','Dish conflicts with your diet or allergens.');
      const cart=await this.cart(uid);
      if (cart.restaurant_id && cart.restaurant_id!==r.id) fail('CART_RESTAURANT','Cart contains another restaurant. Clear it first.');
      const items=cart.items.map(({dish_id,quantity})=>({dish_id,quantity}));
      const existing=items.find(x=>x.dish_id===did);
      const next=mode==='set' ? quantity : (existing?.quantity || 0)+quantity;
      if (!Number.isInteger(next) || next<1 || next>20) fail('QUANTITY','Quantity must be between 1 and 20.');
      if (existing) existing.quantity=next; else items.push({dish_id:did,quantity:next});
      return this.writeCart(uid,items);
    });
  }
  async clear(uid) { return transaction(this.db,()=>this.writeCart(uid,[])); }
  async validateCart(uid) {
    const c=await this.cart(uid), p=await this.profile(uid);
    if (!c.items.length) fail('EMPTY','Cart is empty.');
    for (const line of c.items) {
      const d=await this.dish(line.dish_id), r=await this.restaurant(d.restaurant_id);
      if (!safe(d,p) || !r.is_open || r.city!==p.city) fail('UNSAFE','Cart is no longer eligible.');
    }
    return c;
  }
  async preview(uid,{acknowledge_high_value=false,override_budget=false}={}) {
    return transaction(this.db,async()=>{
      const c=await this.validateCart(uid);
      if (c.total>2000 && !acknowledge_high_value) fail('HIGH_VALUE','Total exceeds ₹2,000. Ask the user again before requesting a high value preview.');
      if (c.total>c.budget && !override_budget) fail('BUDGET','Total exceeds the default budget. Ask the user to approve the budget increase.');
      const confirmation_id=id(), expires_at=Date.now()+5*60000;
      await this.db.prepare('INSERT INTO confirmations(id,user_id,version,snapshot,expires) VALUES (?,?,?,?,?)')
        .run(confirmation_id,uid,c.version,JSON.stringify(c),expires_at);
      return {confirmation_id,expires_at,cart:c};
    });
  }
  async place(uid,confirmation) {
    return transaction(this.db,async()=>{
      const row=await this.db.prepare('SELECT * FROM confirmations WHERE id=? AND user_id=?').get(confirmation,uid);
      if (!row || row.used || row.expires<=Date.now()) fail('CONFIRMATION','A valid unused confirmation id is required.');
      const cart=await this.validateCart(uid);
      if (cart.version!==row.version || JSON.stringify(cart)!==row.snapshot) fail('CONFIRMATION','Cart changed. Preview it again.');
      const order_id=id(), created=Date.now();
      await this.db.prepare('UPDATE confirmations SET used=1 WHERE id=?').run(confirmation);
      await this.db.prepare('INSERT INTO orders(id,user_id,snapshot,created) VALUES (?,?,?,?)').run(order_id,uid,JSON.stringify(cart),created);
      await this.writeCart(uid,[]);
      return {order_id,status:'PLACED',created,cart};
    });
  }
  status(row) {
    if (row.cancelled) return 'CANCELLED';
    const t=Date.now()-row.created;
    return t<5000?'PLACED':t<15000?'ACCEPTED':t<30000?'PREPARING':t<60000?'OUT_FOR_DELIVERY':'DELIVERED';
  }
  async track(uid,oid) {
    const row=await this.db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(oid,uid);
    if (!row) fail('NOT_FOUND','Order not found.',404);
    return {order_id:row.id,status:this.status(row),created:row.created,cart:JSON.parse(row.snapshot)};
  }
  async cancel(uid,oid) {
    return transaction(this.db,async()=>{
      const order=await this.track(uid,oid);
      if (!['PLACED','ACCEPTED'].includes(order.status)) fail('TOO_LATE','Order can no longer be cancelled.');
      await this.db.prepare('UPDATE orders SET cancelled=1 WHERE id=? AND user_id=?').run(oid,uid);
      return {...order,status:'CANCELLED'};
    });
  }
  async history(uid) {
    const rows=await this.db.prepare('SELECT id FROM orders WHERE user_id=? ORDER BY created DESC LIMIT 30').all(uid);
    return Promise.all(rows.map(r=>this.track(uid,r.id)));
  }
}
