const $=s=>document.querySelector(s);
const el=(tag,cls,text)=>{
  const e=document.createElement(tag);
  if(cls) e.className=cls;
  if(text!=null) e.textContent=text;
  return e;
};
const button=(text,cls,fn)=>{
  const b=el('button',cls,text); b.type='button'; b.onclick=()=>Promise.resolve(fn()).catch(e=>toast(e.message)); return b;
};
let guest=localStorage.getItem('twiggy_guest') || '', profile, currentPage='genie', activeStream, toastTimer;
function toast(msg) {
  const t=$('#toast'); t.textContent=msg; t.style.display='block';
  clearTimeout(toastTimer); toastTimer=setTimeout(()=>t.style.display='none',3500);
}
function headers() { return {'Content-Type':'application/json',...(guest?{Authorization:'Bearer '+guest}:{})}; }
async function api(path,method='GET',body) {
  const r=await fetch(path,{method,headers:headers(),...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const data=await r.json();
  if (!r.ok) { const e=new Error(data.message || 'Request failed.'); e.code=data.error; throw e; }
  return data;
}
async function stream(path,body,onEvent,signal) {
  const r=await fetch(path,{method:body?'POST':'GET',headers:headers(),...(body?{body:JSON.stringify(body)}:{}),signal});
  if (!r.ok) { const d=await r.json(); throw new Error(d.message || 'Stream failed.'); }
  const reader=r.body.getReader(), decoder=new TextDecoder(); let buffer='';
  while(true) {
    const {value,done}=await reader.read(); if(done) break;
    buffer+=decoder.decode(value,{stream:true});
    let i;
    while((i=buffer.indexOf('\n\n'))>=0) {
      const block=buffer.slice(0,i); buffer=buffer.slice(i+2);
      let event='message',data='';
      for(const line of block.split('\n')) {
        if(line.startsWith('event: ')) event=line.slice(7);
        if(line.startsWith('data: ')) data+=line.slice(6);
      }
      if(data) onEvent(event,JSON.parse(data));
    }
  }
}
async function init() {
  try { profile=await api('/api/profile'); }
  catch {
    guest=''; localStorage.removeItem('twiggy_guest');
    const r=await fetch('/api/eval/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({diet:'veg',city:'Bengaluru',allergens:[],budget:500})});
    if(!r.ok) { toast('Sign in to start.'); openAccount(); return; }
    guest=(await r.json()).token; localStorage.setItem('twiggy_guest',guest);
    profile=await api('/api/profile');
  }
  renderProfile(); await refreshCart();
}
function renderProfile() {
  if(!profile) return;
  $('#cityLabel').textContent=profile.city;
  const body=$('#prefBody'); body.replaceChildren();
  for(const [k,v] of [['Diet',({veg:'Vegetarian',jain:'Jain',eggetarian:'Eggetarian',nonveg:'Non-vegetarian'})[profile.diet]],
    ['Allergens',profile.allergens.join(', ').replaceAll('_',' ') || 'None'],['Budget','₹'+profile.budget]]) {
    const row=el('div','pref-row'); row.append(el('span','',k),el('b','',v)); body.append(row);
  }
}
async function refreshCart() {
  const c=await api('/api/cart'), body=$('#cartBody'); body.replaceChildren();
  $('#count').textContent=c.items.reduce((n,x)=>n+x.quantity,0);
  if(!c.items.length) {
    const box=el('div','empty-cart'); box.append(el('div','basket','▤'),el('strong','','Your cart is empty'),el('p','','Ask Genie to find a meal or explore the menu.'));
    body.append(box); return;
  }
  for(const x of c.items) {
    const row=el('div','cart-line'), desc=el('div'); desc.append(el('b','',x.name),el('small','','₹'+x.price+' each'+(x.eligible?'':' · No longer eligible')));
    const q=el('div','qty');
    const change=async n=>{await api('/api/cart/items','PUT',{dish_id:x.dish_id,quantity:n}); await refreshCart();};
    q.append(button('−','',()=>change(x.quantity-1)),el('span','',x.quantity),button('+','',()=>change(x.quantity+1)));
    row.append(desc,q); body.append(row);
  }
  const total=el('div','total-row'); total.append(el('span','','Total'),el('span','','₹'+c.total)); body.append(total);
  body.append(el('small','', 'Estimated delivery: '+c.eta_minutes+' min'));
  body.append(button('Preview order ↗','send side-action',checkout),button('Clear cart','outline',async()=>{await api('/api/cart','DELETE'); await refreshCart();}));
}
function modal(title,content,actions=[]) {
  const d=$('#modal'), m=$('#modalContent'); m.replaceChildren(el('h2','',title),content);
  const a=el('div','modal-actions');
  for(const b of actions) a.append(b);
  a.append(button('Close','outline',()=>d.close())); m.append(a);
  if(!d.open) d.showModal();
}
async function checkout() {
  let flags={}, p;
  try { p=await api('/api/orders/preview','POST',flags); }
  catch(e) {
    if(!['HIGH_VALUE','BUDGET'].includes(e.code)) throw e;
    const content=el('p','',e.message+' Approve the amount to continue to the final preview.');
    modal('Approve order amount',content,[button('Approve amount','send',async()=>{
      flags={acknowledge_high_value:true,override_budget:true};
      p=await api('/api/orders/preview','POST',flags); showPreview(p);
    })]); return;
  }
  showPreview(p);
}
function showPreview(p) {
  const content=el('div');
  for(const x of p.cart.items) content.append(el('p','',x.quantity+' × '+x.name+' · ₹'+x.line_total));
  content.append(el('div','total-row','Total ₹'+p.cart.total),el('p','','Estimated delivery: '+p.cart.eta_minutes+' minutes'));
  modal('Confirm your order',content,[button('Yes, place order','send',async()=>{
    const order=await api('/api/orders','POST',{confirmation_id:p.confirmation_id});
    $('#modal').close(); await refreshCart(); toast('Order placed'); showPage('orders'); watch(order.order_id);
  })]);
}
function bubble(text,user=false) {
  const b=el('div','bubble'+(user?' user':'')), p=el('p','',text); b.append(p); $('#messages').append(b);
  $('#messages').scrollTop=$('#messages').scrollHeight; return p;
}
async function send(text) {
  if(!text.trim()) return;
  const submit=$('#chatForm button'); if(submit.disabled) return;
  submit.disabled=true; $('#message').value=''; $('#suggestions').classList.add('hidden');
  bubble(text,true);
  let reply,trace;
  try {
    await stream('/api/chat',{message:text},(event,d)=>{
      if(event==='tool') {
        if(!trace) {
          trace=el('details','trace'); trace.append(el('summary','','Genie tool activity')); $('#messages').append(trace);
        }
        trace.append(el('pre','',d.name+' '+JSON.stringify(d.args)));
      }
      if(event==='tool_result' && !d.ok && trace) trace.append(el('div','',d.message));
      if(event==='delta') { if(!reply) reply=bubble(''); reply.textContent+=d.text; }
      if(event==='reply' && d.order) watch(d.order.order_id);
      $('#messages').scrollTop=$('#messages').scrollHeight;
    });
    profile=await api('/api/profile'); renderProfile(); await refreshCart();
  } catch(e) { bubble(e.message); }
  finally { submit.disabled=false; }
}
$('#chatForm').onsubmit=e=>{e.preventDefault(); send($('#message').value);};
$('#message').onkeydown=e=>{if(e.key==='Enter' && !e.shiftKey){e.preventDefault(); send(e.target.value);}};
document.querySelectorAll('.chips button').forEach(b=>b.onclick=()=>send(b.textContent));
async function showPage(page) {
  currentPage=page;
  for(const p of ['genie','explore','orders']) $('#'+p+'Page').classList.toggle('hidden',p!==page);
  document.querySelectorAll('.nav').forEach(b=>b.classList.toggle('active',b.dataset.page===page));
  if(page==='explore') await explore();
  if(page==='orders') await orders();
}
document.querySelectorAll('.nav').forEach(b=>b.onclick=()=>showPage(b.dataset.page).catch(e=>toast(e.message)));
async function explore() {
  const {restaurants}=await api('/api/restaurants?limit=120&query='+encodeURIComponent($('#search').value));
  const list=$('#restaurantList'); list.replaceChildren();
  if(!restaurants.length) list.append(el('p','','No matching restaurants.'));
  for(const r of restaurants) {
    const card=el('div','list-card'); card.append(el('h3','',r.name),el('p','',r.cuisine+' · ★ '+r.rating+' · from ₹'+r.min_price+' · '+r.min_eta_minutes+' min'),
      button('View menu','outline',()=>menu(r.id))); list.append(card);
  }
}
$('#searchForm').onsubmit=e=>{e.preventDefault(); explore().catch(e=>toast(e.message));};
async function menu(id) {
  const {restaurant,dishes}=await api('/api/menus/'+id);
  const content=el('div','list'); content.style.maxHeight='55vh'; content.style.overflow='auto';
  if(!dishes.length) content.append(el('p','','No eligible dishes.'));
  for(const d of dishes) {
    const row=el('div','list-card'); row.append(el('h3','',d.name),el('p','','₹'+d.price+' · spice '+d.spice_level+'/5 · '+d.eta_minutes+' min'),
      button('Add to cart','outline',async()=>{await api('/api/cart/items','POST',{dish_id:d.id,quantity:1}); await refreshCart(); toast('Added to cart');}));
    content.append(row);
  }
  modal(restaurant.name,content);
}
async function orders() {
  const {orders}=await api('/api/orders'), list=$('#orderList'); list.replaceChildren();
  if(!orders.length) list.append(el('p','','No orders yet.'));
  for(const o of orders) {
    const card=el('div','list-card'); card.append(el('span','status',o.status.replaceAll('_',' ')),el('h3','',o.cart.items.map(x=>x.quantity+' × '+x.name).join(', ')),
      el('p','','₹'+o.cart.total+' · '+new Date(o.created).toLocaleString()),button('Live tracking','outline',()=>watch(o.order_id)));
    if(['PLACED','ACCEPTED'].includes(o.status)) card.append(button('Cancel order','outline',()=>{
      modal('Cancel this order?',el('p','','This action cannot be undone.'),[button('Confirm cancellation','send',async()=>{
        await api('/api/orders/'+o.order_id+'/cancel','POST',{}); $('#modal').close(); await orders();
      })]);
    }));
    list.append(card);
  }
}
function watch(id) {
  activeStream?.abort(); activeStream=new AbortController();
  const content=el('div'), status=el('p','','Connecting to tracking…'); content.append(status);
  modal('Live order tracking',content);
  stream('/api/orders/'+id+'/events',null,(_event,o)=>{
    status.textContent=o.status.replaceAll('_',' '); if(currentPage==='orders') orders().catch(()=>{});
  },activeStream.signal).catch(e=>{if(e.name!=='AbortError') status.textContent=e.message;});
}
$('#modal').addEventListener('close',()=>{activeStream?.abort();});
const cityNames=['Bengaluru','Mumbai','Delhi','Hyderabad','Chennai','Pune'];
function field(form,label,type,value='',options) {
  const wrap=el('label','',label), input=el(options?'select':'input');
  if(options) for(const v of options) {const opt=el('option','',v);opt.value=v; input.append(opt);}
  else input.type=type;
  input.value=value; wrap.append(input); form.append(wrap); return input;
}
function prefsForm(form,p) {
  const city=field(form,'City','',p.city || 'Bengaluru',cityNames);
  const address=field(form,'Delivery address','text',p.address || '');
  const lat=field(form,'Delivery latitude (optional)','number',p.lat ?? '');
  const lng=field(form,'Delivery longitude (optional)','number',p.lng ?? '');
  lat.step='any'; lng.step='any';
  city.onchange=()=>{lat.value='';lng.value='';};
  const diet=field(form,'Diet','',p.diet || 'veg',['veg','jain','eggetarian','nonveg']);
  const allerg=field(form,'Allergens (comma separated)','text',(p.allergens || []).join(', '));
  const budget=field(form,'Default budget (₹)','number',p.budget || 500);
  return ()=>({city:city.value,address:address.value,diet:diet.value,allergens:allerg.value.split(',').map(x=>x.trim()).filter(Boolean),budget:Number(budget.value),
    lat:lat.value===''?null:Number(lat.value),lng:lng.value===''?null:Number(lng.value)});
}
function openPrefs() {
  if(!profile) return openAccount();
  const form=el('div'), get=prefsForm(form,profile);
  modal('Food preferences',form,[button('Save preferences','send',async()=>{
    const p=get();
    profile=await api('/api/profile','PUT',p); renderProfile(); await refreshCart(); $('#modal').close(); toast('Preferences saved');
  })]);
}
function openAccount() {
  const box=el('div'); box.append(el('p','','Use a personal account to keep your orders across devices. You can also edit your current food preferences.'));
  modal('Your account',box,[button('Sign in','send',()=>authForm(false)),button('Sign up','outline',()=>authForm(true)),button('Preferences','outline',openPrefs),
    button('Sign out','outline',async()=>{await api('/api/auth/logout','POST',{}); guest='';localStorage.removeItem('twiggy_guest');$('#modal').close();location.reload();})]);
}
function authForm(signup) {
  const form=el('div'), email=field(form,'Email','email'), password=field(form,'Password','password');
  const get=signup?prefsForm(form,profile || {}):null;
  modal(signup?'Create account':'Sign in',form,[button(signup?'Create account':'Sign in','send',async()=>{
    await api('/api/auth/'+(signup?'signup':'login'),'POST',{email:email.value,password:password.value,...(get?{profile:get()}: {})});
    guest='';localStorage.removeItem('twiggy_guest');profile=await api('/api/profile');renderProfile();await refreshCart();$('#modal').close();toast('Signed in');
  })]);
}
$('#profileBtn').onclick=openAccount;
$('#editPrefs').onclick=openPrefs;
init().catch(e=>toast(e.message));
