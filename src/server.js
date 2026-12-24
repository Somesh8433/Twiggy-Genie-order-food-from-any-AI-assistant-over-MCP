import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { openDb, root } from './db.js';
import { Commerce, Fault } from './commerce.js';
import { makeMcp, definitions } from './mcp.js';
import { chat } from './agent.js';

const cookieToken=req=>req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith('twiggy_session='))?.slice(15);
const bearer=req=>/^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
function cookie(res,token) {
  res.cookie('twiggy_session',token,{httpOnly:true,sameSite:'lax',secure:process.env.COOKIE_SECURE==='true',maxAge:30*86400000,path:'/'});
}
export function createApp({dbPath,model=true,fast=false}={}) {
  const db=openDb(dbPath), c=new Commerce(db), app=express();
  if (process.env.TRUST_PROXY==='true') app.set('trust proxy',1);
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
  const auth=(req,res,next)=>{
    try { req.uid=c.authenticate(req.path==='/mcp'?bearer(req):(bearer(req) || cookieToken(req))); next(); }
    catch(e) { next(e); }
  };
  const attempts=new Map();
  const rate=(max)=>(req,res,next)=>{
    const key=req.ip+' '+req.path, now=Date.now(), row=attempts.get(key);
    if (!row || now-row.start>60000) attempts.set(key,{start:now,n:1});
    else if (++row.n>max) return res.status(429).json({error:'RATE_LIMIT',message:'Try again in a minute.'});
    if (attempts.size>10000) for (const [k,v] of attempts) if (now-v.start>60000) attempts.delete(k);
    next();
  };
  app.get('/health',(_req,res)=>res.json({ok:true}));
  app.post('/api/eval/token',rate(600),(req,res)=>{
    if (process.env.DISABLE_EVAL_TOKEN==='true') throw new Fault('DISABLED','Evaluation tokens are disabled.',403);
    const {token}=c.createUser(req.body || {});
    res.json({token});
  });
  app.post('/api/auth/signup',rate(25),(req,res)=>{
    const {email,password,profile}=req.body || {};
    const normalized=String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length>254 ||
      typeof password!=='string' || password.length<10 || password.length>128)
      throw new Fault('INPUT','Use a valid email and a password of 10–128 characters.');
    const result=c.createUser(profile,normalized,password);
    cookie(res,result.token); res.status(201).json({profile:result.profile});
  });
  app.post('/api/auth/login',rate(25),(req,res)=>{
    const {email,password}=req.body || {};
    if (typeof password!=='string' || password.length>128) throw new Fault('AUTH','Invalid email or password.',401);
    const result=c.login(String(email || '').trim().toLowerCase(),password);
    cookie(res,result.token); res.json({profile:result.profile});
  });
  app.post('/api/auth/logout',auth,(req,res)=>{
    const token=bearer(req) || cookieToken(req);
    if (token) {
      const {hash}=dbHelpers;
      db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(token));
    }
    res.clearCookie('twiggy_session',{path:'/'}); res.json({ok:true});
  });
  app.get('/api/profile',auth,(req,res)=>res.json(c.profile(req.uid)));
  app.put('/api/profile',auth,(req,res)=>res.json(c.updateProfile(req.uid,req.body || {})));
  const api=(name,params=req=>req.body || ({}))=>(req,res)=>{
    const d=definitions(c,req.uid)[name];
    res.json(d.run(d.input.parse(params(req))));
  };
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
  app.get('/api/orders',auth,(req,res)=>res.json({orders:c.history(req.uid)}));
  app.get('/api/orders/:id',auth,api('track_order',req=>({order_id:req.params.id})));
  app.post('/api/orders/:id/cancel',auth,api('cancel_order',req=>({order_id:req.params.id})));
  app.get('/api/orders/:id/events',auth,(req,res)=>{
    c.track(req.uid,req.params.id);
    res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive','X-Accel-Buffering':'no'});
    let last='';
    const tick=()=>{
      const order=c.track(req.uid,req.params.id);
      if (order.status!==last) { res.write('data: '+JSON.stringify(order)+'\n\n'); last=order.status; }
      if (['DELIVERED','CANCELLED'].includes(last)) { clearInterval(timer); res.end(); }
    };
    const timer=setInterval(tick,1000);
    tick(); req.on('close',()=>clearInterval(timer));
  });
  app.post('/mcp',auth,asyncRoute(async(req,res)=>{
    const server=makeMcp(c,req.uid);
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
    res.on('close',()=>{ transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  }));
  app.all('/mcp',auth,(_req,res)=>res.status(405).json({error:'METHOD',message:'Use POST for stateless MCP.'}));
  const busy=new Set();
  app.post('/api/chat',auth,asyncRoute(async(req,res)=>{
    const message=req.body?.message;
    if (typeof message!=='string' || !message.trim() || message.length>3000) throw new Fault('INPUT','Enter a message of up to 3000 characters.');
    if (busy.has(req.uid)) throw new Fault('BUSY','Wait for the previous reply.',409);
    busy.add(req.uid);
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
    } finally { busy.delete(req.uid); res.end(); }
  }));
  app.use(express.static(resolve(root,'public')));
  app.use((err,_req,res,_next)=>{
    if (res.headersSent) return res.end();
    if (err instanceof Fault) return res.status(err.status).json({error:err.code,message:err.message});
    if (err.name==='ZodError' || err.type==='entity.parse.failed') return res.status(400).json({error:'INPUT',message:'Invalid request fields.'});
    console.error(err); res.status(500).json({error:'INTERNAL',message:'Internal server error.'});
  });
  return {app,db,commerce:c};
}
import * as dbHelpers from './db.js';
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const {app}=createApp();
  app.listen(Number(process.env.PORT || 3000),'0.0.0.0',()=>console.log('Twiggy Genie listening on port '+(process.env.PORT || 3000)));
}
