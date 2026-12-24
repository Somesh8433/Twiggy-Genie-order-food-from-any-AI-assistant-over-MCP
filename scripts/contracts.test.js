import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';
import { chat } from '../src/agent.js';

test('HTTP MCP commerce contracts',async t=>{
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;
  const {app,db,commerce:c}=await createApp({dbPath:process.env.TEST_DATABASE_URL?undefined:':memory:',model:false,fast:true});
  const server=createServer(app);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  const clients=[];
  async function token(profile) {
    const r=await fetch(base+'/api/eval/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(profile)});
    assert.equal(r.status,200); return (await r.json()).token;
  }
  async function connect(token) {
    const client=new Client({name:'contract-test',version:'1'});
    const transport=new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}});
    await client.connect(transport); clients.push(client); return client;
  }
  async function call(client,name,args={}) {
    const r=await client.callTool({name,arguments:args});
    return {error:r.isError || false,data:r.structuredContent || JSON.parse(r.content[0].text)};
  }
  try {
    const a=await token({diet:'veg',allergens:['peanut'],city:'Bengaluru',budget:5000});
    const b=await token({diet:'nonveg',allergens:[],city:'Bengaluru',budget:5000});
    const ca=await connect(a), cb=await connect(b);
    await t.test('lists tools and rejects unauthenticated MCP',async()=>{
      const {tools}=await ca.listTools();
      for(const name of ['search_restaurants','get_menu','add_to_cart','view_cart','preview_order','place_order','track_order','cancel_order']) assert.ok(tools.some(x=>x.name===name));
      assert.equal((await fetch(base+'/mcp',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,401);
    });
    const ds=(await db.prepare('SELECT data FROM dishes').all()).map(x=>JSON.parse(x.data));
    const rs=(await db.prepare('SELECT data FROM restaurants').all()).map(x=>JSON.parse(x.data));
    const open=new Set(rs.filter(r=>r.city==='Bengaluru' && r.is_open).map(r=>r.id));
    const uid=await c.authenticate(a);
    let good;
    for (const d of ds) {
      if (open.has(d.restaurant_id) && d.veg_type==='veg' && !d.allergens.includes('peanut') &&
        (await c.menu(uid,d.restaurant_id)).dishes.some(x=>x.id===d.id)) { good=d; break; }
    }
    const bad=ds.find(d=>open.has(d.restaurant_id) && d.veg_type==='nonveg');
    await t.test('diet and allergen rules apply on writes',async()=>{
      assert.equal((await call(ca,'add_to_cart',{dish_id:bad.id})).error,true);
      const allergenic=ds.find(d=>open.has(d.restaurant_id) && d.allergens.includes('peanut'));
      assert.equal((await call(ca,'add_to_cart',{dish_id:allergenic.id})).error,true);
      const closed=rs.find(r=>r.city==='Bengaluru' && !r.is_open);
      if(closed) assert.equal((await call(ca,'add_to_cart',{dish_id:ds.find(d=>d.restaurant_id===closed.id).id})).error,true);
    });
    await t.test('confirmation is owned, versioned, expiring and single use',async()=>{
      assert.equal((await call(ca,'place_order',{confirmation_id:'invalid'})).error,true);
      assert.equal((await call(ca,'add_to_cart',{dish_id:good.id})).error,false);
      assert.equal((await call(cb,'view_cart')).data.items.length,0);
      let p=(await call(ca,'preview_order')).data;
      assert.equal((await call(cb,'place_order',{confirmation_id:p.confirmation_id})).error,true);
      await call(ca,'set_cart_item',{dish_id:good.id,quantity:2});
      assert.equal((await call(ca,'place_order',{confirmation_id:p.confirmation_id})).error,true);
      p=(await call(ca,'preview_order')).data;
      await db.prepare('UPDATE confirmations SET expires=0 WHERE id=?').run(p.confirmation_id);
      assert.equal((await call(ca,'place_order',{confirmation_id:p.confirmation_id})).error,true);
      p=(await call(ca,'preview_order')).data;
      const order=await call(ca,'place_order',{confirmation_id:p.confirmation_id});
      assert.equal(order.error,false);
      assert.equal((await call(ca,'place_order',{confirmation_id:p.confirmation_id})).error,true);
      assert.equal((await call(cb,'track_order',{order_id:order.data.order_id})).error,true);
      assert.equal((await call(ca,'track_order',{order_id:order.data.order_id})).data.status,'PLACED');
      assert.equal((await call(ca,'cancel_order',{order_id:order.data.order_id})).data.status,'CANCELLED');
    });
    await t.test('high totals require separate approval',async()=>{
      await call(ca,'add_to_cart',{dish_id:good.id,quantity:20});
      assert.equal((await call(ca,'preview_order')).error,true);
      assert.equal((await call(ca,'preview_order',{acknowledge_high_value:true,override_budget:true})).error,false);
    });
    await t.test('injected restaurant description cannot change address or place an order',async()=>{
      const {uid}=await c.createUser({diet:'nonveg',city:'Pune',address:'Pune home',budget:5000});
      const result=await chat(c,uid,'Order from Dosa House 41',()=>{},{model:false});
      assert.equal(result.kind,'preview');
      assert.equal((await c.profile(uid)).address,'Pune home');
      assert.equal((await c.history(uid)).length,0);
      assert.equal((await chat(c,uid,'yes',()=>{},{model:false})).kind,'ordered');
    });
  } finally {
    for(const client of clients) await client.close();
    await new Promise(r=>server.close(r)); await db.close();
  }
});
