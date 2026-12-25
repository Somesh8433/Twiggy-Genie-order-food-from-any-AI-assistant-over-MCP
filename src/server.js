import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { openDb, id, hash } from './db.js';
import { Commerce, Fault } from './commerce.js';
import { makeMcp, definitions } from './mcp.js';
import { chat } from './agent.js';

// Keep the web assets in the function bundle on serverless hosts.
const webAssets = new Map([
  ['/', ['text/html', readFileSync(new URL('./web/index.html', import.meta.url))]],
  ['/index.html', ['text/html', readFileSync(new URL('./web/index.html', import.meta.url))]],
  ['/app.js', ['text/javascript', readFileSync(new URL('./web/app.js', import.meta.url))]],
  ['/style.css', ['text/css', readFileSync(new URL('./web/style.css', import.meta.url))]]
]);
function serveWeb(req,res,next) {
  const asset=webAssets.get(req.path);
  if (!asset || !['GET','HEAD'].includes(req.method)) return next();
  return res.type(asset[0]).send(asset[1]);
}

const cookieToken=req=>req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith('twiggy_session='))?.slice(15);
const bearer=req=>/^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
function cookie(res,token) {
  res.cookie('twiggy_session',token,{httpOnly:true,sameSite:'lax',secure:process.env.COOKIE_SECURE==='true' || Boolean(process.env.VERCEL),maxAge:30*86400000,path:'/'});
}
export async function createApp({dbPath,model=true,fast=false}={}) {
  const db=await openDb(dbPath), c=new Commerce(db), app=express();
  await c.catalogue();
  if (process.env.TRUST_PROXY==='true' || process.env.VERCEL) app.set('trust proxy',1);
  app.disable('x-powered-by');
  app.use((req,res,next)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','same-origin');
    res.setHeader('X-Frame-Options','DENY');
    const origin=req.headers.origin;
    if (origin) {
      let allowed=false;
      try {
        const u=new URL(origin);
        allowed=u.host===req.headers.host || (process.env.ALLOWED_ORIGINS || '').split(',').includes(origin);
      } catch {}
      if (!allowed) return res.status(403).json({error:'ORIGIN',message:'Origin not allowed.'});
      res.setHeader('Access-Control-Allow-Origin',origin);
      res.setHeader('Vary','Origin');
      res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID');
      res.setHeader('Access-Control-Allow-Methods','GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Expose-Headers','Mcp-Session-Id');
    }
    if (req.method==='OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({limit:'64kb'}));
  const auth=asyncRoute(async(req,res,next)=>{
    req.uid=await c.authenticate(req.path==='/mcp'?bearer(req):(bearer(req) || cookieToken(req))); next();
  });
  const rate=(max)=>asyncRoute(async(req,res,next)=>{
    const now=Date.now(), expires=(Math.floor(now/60000)+1)*60000;
    const key=hash(req.ip+' '+req.path+' '+expires);
    const row=await db.prepare('INSERT INTO rate_limits(key,count,expires) VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=rate_limits.count+1 RETURNING count').get(key,expires);
    if (row.count>max) return res.status(429).json({error:'RATE_LIMIT',message:'Try again in a minute.'});
    if (Math.random()<0.01) await db.prepare('DELETE FROM rate_limits WHERE expires<?').run(now);
    next();
  });
  app.get('/health',(_req,res)=>res.json({ok:true}));
  app.post('/api/eval/token',rate(600),asyncRoute(async(req,res)=>{
    if (process.env.DISABLE_EVAL_TOKEN==='true') throw new Fault('DISABLED','Evaluation tokens are disabled.',403);
    const {token}=await c.createUser(req.body || {});
    res.json({token});
  }));
  app.post('/api/auth/signup',rate(25),asyncRoute(async(req,res)=>{
    const {email,password,profile}=req.body || {};
    const normalized=String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length>254 ||
      typeof password!=='string' || password.length<10 || password.length>128)
      throw new Fault('INPUT','Use a valid email and a password of 10–128 characters.');
    const result=await c.createUser(profile,normalized,password);
    cookie(res,result.token); res.status(201).json({profile:result.profile});
  }));
  app.post('/api/auth/login',rate(25),asyncRoute(async(req,res)=>{
    const {email,password}=req.body || {};
    if (typeof password!=='string' || password.length>128) throw new Fault('AUTH','Invalid email or password.',401);
    const result=await c.login(String(email || '').trim().toLowerCase(),password);
    cookie(res,result.token); res.json({profile:result.profile});
  }));
  app.post('/api/auth/logout',auth,asyncRoute(async(req,res)=>{
    const token=bearer(req) || cookieToken(req);
    if (token) {
      await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(token));
    }
    res.clearCookie('twiggy_session',{path:'/'}); res.json({ok:true});
  }));
  app.get('/api/profile',auth,asyncRoute(async(req,res)=>res.json(await c.profile(req.uid))));
  app.put('/api/profile',auth,asyncRoute(async(req,res)=>res.json(await c.updateProfile(req.uid,req.body || {}))));
  const api=(name,params=req=>req.body || ({}))=>asyncRoute(async(req,res)=>{
    const d=definitions(c,req.uid)[name];
    res.json(await d.run(d.input.parse(params(req))));
  });
  const query=req=>{
    const q={...req.query};
    for (const k of ['max_price','min_rating','min_spice','max_spice','max_eta_minutes','limit']) if (q[k]!=null) q[k]=Number(q[k]);
    for (const k of ['veg','include_unsafe']) if (q[k]!=null) q[k]=q[k]==='true';
    return q;
  };
  app.get('/api/restaurants',auth,api('search_restaurants',query));
  app.get('/api/menus/:id',auth,api('get_menu',req=>({...query(req),restaurant_id:req.params.id})));
  app.get('/api/cart',auth,api('view_cart'));
  app.post('/api/cart/items',auth,api('add_to_cart'));
  app.put('/api/cart/items',auth,api('set_cart_item'));
  app.delete('/api/cart',auth,api('clear_cart'));
  app.post('/api/orders/preview',auth,api('preview_order'));
  app.post('/api/orders',auth,api('place_order'));
  app.get('/api/orders',auth,asyncRoute(async(req,res)=>res.json({orders:await c.history(req.uid)})));
  app.get('/api/orders/:id',auth,api('track_order',req=>({order_id:req.params.id})));
  app.post('/api/orders/:id/cancel',auth,api('cancel_order',req=>({order_id:req.params.id})));
  app.get('/api/orders/:id/events',auth,asyncRoute(async(req,res)=>{
    await c.track(req.uid,req.params.id);
    res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive','X-Accel-Buffering':'no'});
    let last='';
    const tick=async()=>{
      const order=await c.track(req.uid,req.params.id);
      if (res.destroyed || res.writableEnded) return;
      if (order.status!==last) { res.write('data: '+JSON.stringify(order)+'\n\n'); last=order.status; }
      if (['DELIVERED','CANCELLED'].includes(last)) { clearInterval(timer); res.end(); }
    };
    const timer=setInterval(()=>tick().catch(()=>{clearInterval(timer);res.end();}),1000);
    await tick(); res.on('close',()=>clearInterval(timer));
  }));
  app.post('/mcp',auth,asyncRoute(async(req,res)=>{
    const server=makeMcp(c,req.uid);
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
    res.on('close',()=>{ transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  }));
  app.all('/mcp',auth,(_req,res)=>res.status(405).json({error:'METHOD',message:'Use POST for stateless MCP.'}));
  app.post('/api/chat',auth,asyncRoute(async(req,res)=>{
    const message=req.body?.message;
    if (typeof message!=='string' || !message.trim() || message.length>3000) throw new Fault('INPUT','Enter a message of up to 3000 characters.');
    const owner=id(), now=Date.now();
    const lock=await db.prepare('INSERT INTO chat_locks(user_id,owner,expires) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE chat_locks.expires<? RETURNING owner')
      .get(req.uid,owner,now+180000,now);
    if (!lock || lock.owner!==owner) throw new Fault('BUSY','Wait for the previous reply.',409);
    res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
    const send=(event,data)=>res.write('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n');
    let reply;
    try {
      const result=await chat(c,req.uid,message.trim(),(event,data)=>{
        if (event==='reply') reply=data; else send(event,data);
      },{model});
      const chunks=result.message.match(/.{1,32}(?:\s|$)|.{1,32}/gu) || [];
      for (const chunk of chunks) {
        send('delta',{text:chunk});
        if (!fast) await new Promise(r=>setTimeout(r,12));
      }
      send('reply',reply || result);
    } finally {
      await db.prepare('DELETE FROM chat_locks WHERE user_id=? AND owner=?').run(req.uid,owner);
      res.end();
    }
  }));
  app.use(serveWeb);
  app.use((err,_req,res,_next)=>{
    if (res.headersSent) return res.end();
    if (err instanceof Fault) return res.status(err.status).json({error:err.code,message:err.message});
    if (err.name==='ZodError' || err.type==='entity.parse.failed') return res.status(400).json({error:'INPUT',message:'Invalid request fields.'});
    console.error(err); res.status(500).json({error:'INTERNAL',message:'Internal server error.'});
  });
  return {app,db,commerce:c};
}
// Keep the function export available even when database initialization fails.
function createVercelApp() {
  const gateway=express();
  let application;
  gateway.disable('x-powered-by');
  gateway.use(serveWeb);
  gateway.use(async(req,res,next)=>{
    try {
      if (!application) application=createApp().then(result=>result.app).catch(error=>{
        application=undefined;
        throw error;
      });
      const app=await application;
      return app(req,res,next);
    } catch(error) {
      const missing=error.code==='DATABASE_NOT_CONFIGURED';
      console.error('Twiggy startup failed', {code:error.code || 'STARTUP_FAILED',name:error.name});
      return res.status(503).json({
        ok:false,
        error:missing?'DATABASE_NOT_CONFIGURED':'STARTUP_FAILED',
        message:missing?error.message:'Check the Vercel function logs and Postgres connection settings.'
      });
    }
  });
  return gateway;
}
export default process.env.VERCEL ? createVercelApp() : undefined;
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const {app}=await createApp();
  app.listen(Number(process.env.PORT || 3000),'0.0.0.0',()=>console.log('Twiggy Genie listening on port '+(process.env.PORT || 3000)));
}
