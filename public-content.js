(() => {
 const cfg=window.supabase, url=window.LEADERSHIP_SUPABASE_URL, key=window.LEADERSHIP_SUPABASE_PUBLISHABLE_KEY;
 if(!cfg||!url||url.includes('PASTE_')||!key||key.includes('PASTE_'))return;
 const db=cfg.createClient(url,key), esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const date=s=>s?new Date(s+'T00:00:00').toLocaleDateString(undefined,{day:'numeric',month:'long',year:'numeric'}):'Date to be announced';
 async function boot(){
  const [{data:ed},{data:ev},{data:an}]=await Promise.all([db.from('editions').select('*').eq('status','published').order('sort_order'),db.from('events').select('*').eq('status','published').order('event_date'),db.from('announcements').select('*').eq('status','published').order('created_at',{ascending:false}).limit(3)]);
  if(ed?.length){const grid=document.querySelector('.edition-grid');if(grid)grid.innerHTML=ed.map((x,i)=>`<article class="edition reveal"><div><div class="edition-label">Edition ${String(i+1).padStart(2,'0')} / ${esc(date(x.event_date))}</div><h3>${esc(x.title)}</h3><p>${esc(x.description)}</p></div><div class="edition-foot"><span>Leadership Room conversation</span><b>↗</b></div></article>`).join('');}
  const campus=(ev||[]).find(x=>/campus/i.test((x.title||'')+' '+(x.slug||'')));if(campus){const section=document.querySelector('#campus');if(section){const p=section.querySelector('.campus-copy p');if(p&&campus.description&&campus.description.trim())p.textContent=campus.description;const btn=section.querySelector('.campus-copy .button');if(btn){if(campus.registration_type==='external'&&campus.registration_url){btn.textContent='Register / express interest ↗';btn.href=campus.registration_url;btn.target='_blank';btn.rel='noopener noreferrer';}else if(campus.registration_type==='built_in'&&campus.registration_open&&!(campus.registration_deadline&&Date.now()>Date.parse(campus.registration_deadline))){const reg=document.createElement('a');reg.className='button';reg.href='#register';reg.id='campusRegisterBtn';reg.style.cssText='margin:0 12px 12px 0';reg.innerHTML='Register & pay <span>↗</span>';reg.addEventListener('click',e=>{e.preventDefault();openRegistration('event',campus.id);});btn.before(reg);}}const img=section.querySelector('.campus-flyer img');if(img&&campus.flyer_url)img.src=campus.flyer_url;}}
  if(an?.length){const footer=document.querySelector('footer');const sec=document.createElement('section');sec.className='section';sec.innerHTML=`<div class="wrap"><div class="section-head"><div><div class="section-index">LATEST / FROM THE ROOM</div><h2 class="section-title">Updates & <em>announcements.</em></h2></div></div><div class="edition-grid">${an.map(a=>`<article class="edition"><div><div class="edition-label">ANNOUNCEMENT</div><h3>${esc(a.title)}</h3><p>${esc(a.content)}</p></div>${a.link_url?`<a class="text-link" href="${esc(a.link_url)}" target="_blank" rel="noopener noreferrer">Learn more ↗</a>`:''}</article>`).join('')}</div></div>`;footer?.before(sec);}
  const live=x=>x.registration_type==='built_in'&&x.registration_open&&!(x.registration_deadline&&Date.now()>Date.parse(x.registration_deadline));
  const mk=(type,x)=>({type,id:x.id,title:x.title,when:date(x.event_date),venue:x.venue||'',theme:x.theme||'',min:x.min_amount_ngn,mode:x.pricing_mode||'minimum',form:x.form_config||{}});
  openItems=[...(ed||[]).filter(live).map(x=>mk('edition',x)),...(ev||[]).filter(live).map(x=>mk('event',x))];
 }
 /* ---- Built-in registration + Paystack payment (all secrets stay on the server in /api) ---- */
 let openItems=[],modalEl=null;
 const naira=n=>'₦'+Number(n).toLocaleString('en-NG');
 /* The form shown for a programme comes from its settings (set in the admin dashboard). The server re-checks everything. */
 const DEFAULT_FIELDS={phone:{show:true,required:true},institution:{show:true,required:false},department:{show:true,required:false},reason:{show:true,required:false}};
 const STD={phone:{label:'Phone number',type:'tel',max:25,auto:'tel',ph:'Phone number'},institution:{label:'Institution',type:'text',max:200,auto:'organization',ph:'University / organisation'},department:{label:'Department / course',type:'text',max:200,auto:'off',ph:'Department / course'},reason:{label:'What are you hoping to gain?',type:'textarea',max:1000,auto:'off',ph:''}};
 const AREA='width:100%;margin-top:6px;padding:13px 14px;border:1px solid #d9d9e1;border-radius:10px;font:14px \'DM Sans\',sans-serif;min-height:70px;resize:vertical';
 function resolveForm(c){const cfg=c&&typeof c==='object'&&!Array.isArray(c)?c:{};const builtin={};Object.keys(DEFAULT_FIELDS).forEach(k=>{const o=cfg.builtin&&cfg.builtin[k]&&typeof cfg.builtin[k]==='object'?cfg.builtin[k]:{};const show=typeof o.show==='boolean'?o.show:DEFAULT_FIELDS[k].show;builtin[k]={show,required:show&&(typeof o.required==='boolean'?o.required:DEFAULT_FIELDS[k].required)};});const fields=Array.isArray(cfg.fields)?cfg.fields.filter(f=>f&&typeof f.key==='string'&&typeof f.label==='string'&&['text','textarea','select','checkbox'].includes(f.type)):[];return{builtin,fields};}
 function fieldsHTML(form){
  let h='';
  Object.keys(STD).forEach(k=>{const r=form.builtin[k];if(!r.show)return;const d=STD[k],req=r.required?' required':'',lab=esc(d.label)+(r.required?'':' (optional)');
   h+=d.type==='textarea'?`<label>${lab}<textarea name="${k}" maxlength="${d.max}"${req} placeholder="${esc(d.ph)}" style="${AREA}"></textarea></label>`:`<label>${lab}<input name="${k}" type="${d.type}" maxlength="${d.max}"${req} autocomplete="${d.auto}" placeholder="${esc(d.ph)}"></label>`;});
  form.fields.forEach(f=>{const n='a_'+esc(f.key),req=f.required?' required':'',lab=esc(f.label)+(f.required||f.type==='checkbox'?'':' (optional)');
   if(f.type==='textarea')h+=`<label>${lab}<textarea name="${n}" maxlength="1000"${req} style="${AREA}"></textarea></label>`;
   else if(f.type==='select')h+=`<label>${lab}<select name="${n}"${req}><option value="">Choose…</option>${(f.options||[]).map(o=>`<option value="${esc(o)}">${esc(o)}</option>`).join('')}</select></label>`;
   else if(f.type==='checkbox')h+=`<label style="display:flex;gap:10px;align-items:flex-start"><input name="${n}" type="checkbox"${req} style="width:auto;margin-top:3px"><span>${esc(f.label)}</span></label>`;
   else h+=`<label>${lab}<input name="${n}" type="text" maxlength="200"${req}></label>`;});
  return h;
 }
 function buildModal(){
  if(modalEl)return modalEl;
  const m=document.createElement('div');m.className='modal';m.id='payRegisterModal';m.setAttribute('role','dialog');m.setAttribute('aria-modal','true');m.setAttribute('aria-labelledby','payRegTitle');
  m.innerHTML=`<div class="modal-box" style="max-height:92vh;overflow:auto"><button class="modal-close" type="button" id="payRegClose" aria-label="Close">✕</button><div id="payRegMain"><small>LEADERSHIP ROOM / REGISTRATION</small><h3 id="payRegTitle" style="font-size:30px">Secure your place.</h3><p id="payRegDetails" style="margin:0 0 6px;font-size:14px"></p><form class="interest-form" id="payRegForm"><label id="payRegProgLabel">Programme<select name="programme"></select></label><label>Your full name<input name="full_name" required minlength="2" maxlength="120" autocomplete="name" placeholder="Full name"></label><label>Email address<input name="email" type="email" required maxlength="254" autocomplete="email" placeholder="you@example.com"></label><div id="payRegFields"></div><label id="payRegAmountLabel">Amount you would like to pay (₦)<input name="amount_ngn" type="number" inputmode="numeric" step="1"></label><p id="payRegFixed" style="display:none;margin:4px 0 0;font-size:15px"></p><div aria-hidden="true" style="position:absolute;left:-9999px;height:0;overflow:hidden"><label>Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label></div><button class="button" type="submit" id="payRegSubmit">Continue to secure payment ↗</button><p class="form-note" id="payRegNote"></p></form></div><div id="payRegDone" style="display:none"><small>LEADERSHIP ROOM / REGISTRATION</small><h3 style="font-size:30px">You are registered.</h3><p id="payRegDoneText" style="font-size:15px"></p><a class="button" id="payRegTicket" href="#" style="display:none;margin-right:10px">View my ticket ↗</a><button class="button" type="button" id="payRegDoneClose">Close</button><p class="form-note" style="margin-top:14px"><a href="/ticket.html">Lost your ticket? Find it here.</a></p></div></div>`;
  document.body.append(m);modalEl=m;
  const close=()=>m.classList.remove('open');
  m.querySelector('#payRegClose').addEventListener('click',close);m.querySelector('#payRegDoneClose').addEventListener('click',close);m.addEventListener('click',e=>{if(e.target===m)close();});document.addEventListener('keydown',e=>{if(e.key==='Escape')close();});
  const form=m.querySelector('#payRegForm'),sel=form.elements.programme,amount=form.elements.amount_ngn,note=m.querySelector('#payRegNote'),btn=m.querySelector('#payRegSubmit');
  const current=()=>openItems.find(x=>x.type+':'+x.id===sel.value)||openItems[0];
  function refresh(){const it=current();if(!it)return;const keep={};['full_name','email'].forEach(n=>keep[n]=form.elements[n].value);
   m.querySelector('#payRegDetails').innerHTML=`<strong>${esc(it.title)}</strong><br>${[esc(it.venue),esc(it.when)].filter(Boolean).join(' · ')}${it.theme?`<br>Theme: ${esc(it.theme)}`:''}`;
   m.querySelector('#payRegFields').innerHTML=fieldsHTML(resolveForm(it.form));
   const unit=Number(it.min)>0?Number(it.min):1500,lab=m.querySelector('#payRegAmountLabel'),fixed=m.querySelector('#payRegFixed');
   note.style.color='';
   if(it.mode==='free'){lab.style.display='none';amount.required=false;amount.value='';fixed.style.display='none';btn.textContent='Complete registration';note.textContent='This programme is free. No payment is needed.';}
   else if(it.mode==='fixed'){lab.style.display='none';amount.required=false;amount.value='';fixed.style.display='';fixed.innerHTML=`Registration fee: <strong>${naira(unit)}</strong>`;btn.textContent='Continue to secure payment ↗';note.textContent='You will be taken to Paystack to pay securely.';}
   else{lab.style.display='';fixed.style.display='none';amount.required=true;lab.firstChild.textContent=`Amount you would like to pay (₦) — minimum ${naira(unit)}`;amount.min=String(unit);if(!amount.value||Number(amount.value)<unit)amount.value=String(unit);btn.textContent='Continue to secure payment ↗';note.textContent='You will be taken to Paystack to pay securely. You may pay more than the minimum if you wish.';}
   Object.keys(keep).forEach(n=>{form.elements[n].value=keep[n];});}
  m.refresh=()=>{sel.innerHTML='';openItems.forEach(x=>{const o=document.createElement('option');o.value=x.type+':'+x.id;o.textContent=x.title;sel.append(o);});m.querySelector('#payRegProgLabel').style.display=openItems.length>1?'':'none';m.querySelector('#payRegMain').style.display='';m.querySelector('#payRegDone').style.display='none';btn.disabled=false;refresh();};
  sel.addEventListener('change',()=>{amount.value='';refresh();});
  form.addEventListener('submit',async e=>{e.preventDefault();const it=current();if(!it)return;const f=new FormData(form);
   const payload={item_type:it.type,item_id:it.id,full_name:f.get('full_name'),email:f.get('email'),amount_ngn:it.mode==='minimum'?Number(f.get('amount_ngn')):undefined,website:f.get('website'),answers:{}};
   ['phone','institution','department','reason'].forEach(k=>{if(form.elements[k])payload[k]=f.get(k);});
   resolveForm(it.form).fields.forEach(q=>{const el=form.elements['a_'+q.key];if(el)payload.answers[q.key]=q.type==='checkbox'?el.checked:f.get('a_'+q.key);});
   btn.disabled=true;note.style.color='';note.textContent=it.mode==='free'?'Saving your registration…':'Preparing your secure payment…';
   try{const r=await fetch('/api/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});let j=null;try{j=await r.json();}catch(_){}
    if(r.ok&&j&&j.ok&&j.confirmed){m.querySelector('#payRegDoneText').innerHTML=`Your registration number is <strong>${esc(j.registration_number)}</strong> for <strong>${esc(j.programme||it.title)}</strong>.<br><br>${j.emailed?'We have also emailed your ticket to you (check your spam folder if you cannot see it).':'Open your ticket below to see your QR code, and keep this number safe — you will need it at the event.'}`;const tk=m.querySelector('#payRegTicket');if(j.ticket_url&&/^https?:\/\//.test(j.ticket_url)){tk.href=j.ticket_url;tk.style.display='';}else{tk.style.display='none';}m.querySelector('#payRegMain').style.display='none';m.querySelector('#payRegDone').style.display='';return;}
    if(r.ok&&j&&j.ok&&j.authorization_url){note.textContent='Taking you to Paystack…';window.location.href=j.authorization_url;return;}
    note.style.color='#a51d25';note.textContent=(j&&j.message)||'We could not start your registration. Please try again or contact the team.';
   }catch(_){note.style.color='#a51d25';note.textContent='We could not reach the registration service. Please check your connection and try again.';}
   btn.disabled=false;});
  return m;
 }
 window.openRegistration=(type,id)=>{if(!openItems.length)return;const m=buildModal();m.refresh();if(type&&id){const sel=m.querySelector('select[name=programme]');const want=type+':'+id;if([...sel.options].some(o=>o.value===want)){sel.value=want;sel.dispatchEvent(new Event('change'));}}m.classList.add('open');setTimeout(()=>m.querySelector('input[name=full_name]')?.focus(),50);};
 boot().catch(err=>console.warn('Leadership Room content sync:',err));
})();
