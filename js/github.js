/* ═══ GITHUB ═══ */

// Traccia quali layer sono stati caricati da GH in questa sessione.
const _layersLoaded = new Set();

// Override architecture per importatori (file da 29 MB):
// contatti.json  = read-only base, aggiornato solo da BWI sync (GitHub Actions)
// contatti-overrides.json = solo modifiche utente (status/notes/log/brevoEvents), < 50 KB
const OVERRIDES_PATH = 'data/contatti-overrides.json';
// Dal 30/12/2026 le analisi della Ricerca AI (24 MB su 33) stanno in un file a parte: il CRM lo legge
// e non lo riscrive mai. Negli override finisce 'research' solo se corretta a mano dal CRM.
const RESEARCH_PATH = 'data/contatti-research.json';
let _baseSnap = {}; // {id: {status, notes, log_s, brevoEvents_s}} — snapshot prima degli override
// true solo se _loadImportatoriOverrides è andato a buon fine in questa sessione (anche se il file non esiste ancora).
// Se resta false (errore di rete/HTTP/parsing) il push degli override viene bloccato: altrimenti il diff
// contro _baseSnap risulterebbe vuoto per tutti i contatti già in override e li azzererebbe su GitHub.
let _overridesLoadOk = false;
let _overridesLoadedCount = 0; // numero di override presenti su GitHub all'ultimo caricamento riuscito
// true solo durante l'azione esplicita "svuota database importatori" — l'unico caso in cui un crollo
// del numero di override è intenzionale e va permesso.
let _allowOverridesShrink = false;
// Override come letti da GitHub all'ultimo caricamento/salvataggio (copia separata, mai toccata
// dall'interfaccia): la "versione comune" per il merge a 3 vie in _pushImportatoriOverrides.
// Serve perché anche il SERVER scrive in questo file (sblocco BWI, Ricerca AI, invii, follow-up):
// prima il CRM riscriveva tutto con la sua copia in memoria e cancellava quelle modifiche
// (24/9/2026: 3 email ALDI Australia sbloccate e pagate, sparite un minuto dopo).
let _ovLoaded = {};

function ghPathTemplates(){ return 'data/templates.json'; }

async function loadTemplatesFromGH(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo) return;
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${ghPathTemplates()}`;
  try{
    const r=await fetch(url,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}});
    if(r.status===404){ return; } // file non esiste ancora — usa default
    if(!r.ok) return;
    const d=await r.json();
    ghSha.templates=d.sha;
    const raw=d.content.replace(/\n/g,'');
    let jsonStr;
    try{ jsonStr=decodeURIComponent(Array.from(atob(raw),c=>'%'+c.charCodeAt(0).toString(16).padStart(2,'0')).join('')); }
    catch(e){ jsonStr=atob(raw); }
    const parsed=JSON.parse(jsonStr);
    if(Array.isArray(parsed)&&parsed.length){
      db.templates=parsed;
      dbC.templates=parsed.filter(t=>t.id&&t.id.startsWith('c'));
      console.log(`✓ ${parsed.length} template caricati da GitHub`);
    }
  }catch(e){ console.warn('loadTemplatesFromGH error:',e); }
}

async function saveTemplatesToGH(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo) return;
  // Salva tutti i template (importatori + clienti) in un unico file
  const allTemplates=[...db.templates,...dbC.templates];
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${ghPathTemplates()}`;
  const hd={'Authorization':`token ${token}`,'Content-Type':'application/json','Accept':'application/vnd.github.v3+json'};
  try{
    // Recupera SHA se non ce l'abbiamo
    if(!ghSha.templates){
      const r=await fetch(url,{headers:hd});
      if(r.ok){ const d=await r.json(); ghSha.templates=d.sha; }
    }
    const jsonStr=JSON.stringify(allTemplates,null,2);
    const b64=btoa(Array.from(new TextEncoder().encode(jsonStr),b=>String.fromCharCode(b)).join(''));
    const body={message:'Update templates',content:b64};
    if(ghSha.templates) body.sha=ghSha.templates;
    const res=await fetch(url,{method:'PUT',headers:hd,body:JSON.stringify(body)});
    if(res.ok){ const d=await res.json(); ghSha.templates=d.content?.sha||ghSha.templates; toast('📁 templates.json salvato su GitHub ✓'); }
    else { const err=await res.json().catch(()=>({})); console.error('saveTemplatesToGH:',res.status,err); toast('⚠ Errore salvataggio templates: '+res.status); }
  }catch(e){ console.warn('saveTemplatesToGH error:',e); }
}

/* ── LAYER HELPERS ── */

function activeDB(){ return layer==='clienti'?dbC:db; }

function ghPath(){ return layer==='clienti'?'data/clienti.json':'data/contatti.json'; }

function isClienti(){ return layer==='clienti'; }

function getActiveDB(){ return isClienti()?dbC:db; }

function setActiveContacts(arr){ if(isClienti()) dbC.contacts=arr; else db.contacts=arr; }

/* File > 1 MB: la Contents API non restituisce il contenuto. Si usa download_url; nei repo PRIVATI quel link è temporaneo
   (token a scadenza) e il browser può riusare una risposta in cache con il link scaduto → 404. In quel caso si rilegge
   lo stesso file dall'API in formato raw, autenticata e senza cache (v214). */
async function _ghBigText(apiUrl,token,d){
  try{
    const r=await fetch(d.download_url,{cache:'no-store'});
    if(r.ok) return await r.text();
    console.warn('download_url HTTP',r.status,'— provo con API raw');
  }catch(e){ console.warn('download_url errore:',e); }
  const r2=await fetch(apiUrl,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.raw+json'},cache:'no-store'});
  if(!r2.ok) throw new Error(`Download diretto: ${r2.status}`);
  return await r2.text();
}


function updGh(s){
  const d=document.getElementById('gh-dot'),l=document.getElementById('gh-lbl');
  if(!d)return;
  d.className='gh-dot '+(s==='loading'?'saving':s);
  const cfg=ghs.token&&ghs.owner&&ghs.repo;
  l.textContent={
    idle: cfg?`${ghs.owner}/${ghs.repo}`:'⚠ GitHub non configurato',
    loading:'Caricamento…',
    pending:'Salvataggio…',
    saving:'Salvataggio…',
    saved:'✓ Salvato',
    error:'✗ Errore — verifica token'
  }[s]||s;
}

function _fetchOverridesFile(token,owner,repo){
  return fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${OVERRIDES_PATH}`,
    {headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'},cache:'no-store'});
}

async function _loadImportatoriOverrides(token,owner,repo,contacts,richiesta){
  _overridesLoadOk=false;
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${OVERRIDES_PATH}`;
  try{
    const r=await (richiesta||_fetchOverridesFile(token,owner,repo));
    if(r.status===404){ghSha.overrides=null;_ovLoaded={};_overridesLoadOk=true;return;} // nessun override ancora
    if(!r.ok){ console.warn('_loadImportatoriOverrides: HTTP',r.status); return; }
    const d=await r.json();
    ghSha.overrides=d.sha;
    const raw=(d.content||'').replace(/\n/g,'');
    let jsonStr;
    if(!raw&&d.download_url){
      // File > 1 MB: GitHub Contents API restituisce content vuoto — usa download_url (stesso pattern di loadFromGH)
      jsonStr=await _ghBigText(url,token,d);
    } else if(!raw){
      _overridesLoadOk=true; return; // file davvero vuoto
    } else {
      try{ jsonStr=decodeURIComponent(Array.from(atob(raw),c=>'%'+c.charCodeAt(0).toString(16).padStart(2,'0')).join('')); }
      catch(e){ jsonStr=atob(raw); }
    }
    const overrides=JSON.parse(jsonStr);
    _ovLoaded=JSON.parse(jsonStr);
    _overridesLoadedCount=Object.keys(overrides).length;
    const byId=Object.fromEntries(contacts.map(c=>[c.id,c]));
    let applied=0;
    for(const [id,changes] of Object.entries(overrides)){
      if(byId[id]){ Object.assign(byId[id],changes); applied++; }
    }
    if(applied) console.log(`Override applicati: ${applied} contatti`);
    _overridesLoadOk=true;
  }catch(e){ console.warn('_loadImportatoriOverrides:',e); }
}

// Le analisi (23 MB) arrivano DOPO che la pagina è già visibile (v218). Finché non ci sono, per il salvataggio
// valgono "non cambiate": c.research e lo snapshot sono entrambi vuoti, quindi non possono essere cancellate.
let _ricercaPronta=false;
let _numCaricamento=0; // un ricaricamento nel frattempo rende vecchia la risposta in volo

function _fetchRicerca(token,owner,repo){
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${RESEARCH_PATH}`;
  return fetch(url,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.raw+json'},cache:'no-store'})
    .then(r=>{ if(!r.ok) throw new Error('HTTP '+r.status); return r.json(); });
}

// Aggiunge le analisi ai contatti senza toccare quelle corrette a mano (negli override o in questa sessione).
function _applicaRicerca(contacts,ric){
  for(const c of contacts){
    const base=ric[c.id]?.research;
    const snap=_baseSnap[c.id];
    if(!base||!snap) continue;
    const toccata=(_ovLoaded[c.id]&&'research' in _ovLoaded[c.id]) || JSON.stringify(c.research||null)!==snap.research;
    if(!toccata) c.research=base;
    snap.research=JSON.stringify(base);
  }
}

async function _caricaRicerca(richiesta,numero){
  try{
    const ric=await richiesta;
    if(numero!==_numCaricamento) return;
    _applicaRicerca(db.contacts,ric);
    _ricercaPronta=true;
    refreshAll();
  }catch(e){ console.warn('_caricaRicerca:',e); toast('⚠ Analisi Ricerca AI non caricate: ricarica la pagina'); }
}

async function pushGH(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo)return;
  // Guard: blocca solo se il layer NON è ancora stato caricato da GH E i contatti sono vuoti.
  const activeContacts=(isClienti()?dbC:db).contacts;
  if(!_layersLoaded.has(layer)&&(!activeContacts||activeContacts.length===0)){
    console.warn('pushGH: skip — layer non ancora caricato');
    updGh('saved');return;
  }
  // Importatori: salva solo le differenze utente in contatti-overrides.json (< 50KB invece di 29MB)
  if(!isClienti()){
    return await _pushImportatoriOverrides(token,owner,repo);
  }
  // Clienti / altri layer: salva file completo
  const path=ghPath();
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  const hd={'Authorization':`token ${token}`,'Content-Type':'application/json','Accept':'application/vnd.github.v3+json'};
  updGh('saving');
  try{
    if(!ghSha[layer]){
      const r=await fetch(url,{headers:hd});
      if(r.ok) ghSha[layer]=(await r.json()).sha;
    }
    const jsonStr=JSON.stringify(isClienti()?dbC:db,null,2);
    const bytes=new TextEncoder().encode(jsonStr);
    const CHUNK=65536; let binary='';
    for(let i=0;i<bytes.length;i+=CHUNK)
      binary+=String.fromCharCode.apply(null,bytes.subarray(i,Math.min(i+CHUNK,bytes.length)));
    const b64=btoa(binary);
    const body={message:`CRM update — ${new Date().toLocaleString('it-IT')}`,content:b64};
    if(ghSha[layer]) body.sha=ghSha[layer];
    const res=await fetch(url,{method:'PUT',headers:hd,body:JSON.stringify(body)});
    if(res.ok){
      ghSha[layer]=(await res.json()).content.sha;
      updGh('saved');
    } else if(res.status===409||res.status===422){
      ghSha={importatori:null,clienti:null,templates:null,ordini:null,overrides:null,researchConfig:null};
      setTimeout(pushGH,1000);
    } else {
      const err=await res.json().catch(()=>({}));
      console.error('pushGH error:',res.status,err.message);
      updGh('error');
    }
  }catch(e){updGh('error');console.error('pushGH exception:',e);}
}

// Legge contatti-overrides.json com'è ADESSO su GitHub: {sha, data}. `data` è null se la versione
// è la stessa già nota (knownSha): niente download di 13 MB quando il server non ha scritto nulla.
async function _fetchOverridesNow(token,owner,repo,knownSha){
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${OVERRIDES_PATH}`;
  const r=await fetch(url,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'},cache:'no-store'});
  if(r.status===404) return {sha:null,data:{}};
  if(!r.ok) throw new Error('lettura override HTTP '+r.status);
  const d=await r.json();
  if(knownSha && d.sha===knownSha) return {sha:d.sha,data:null};
  const raw=(d.content||'').replace(/\n/g,'');
  let jsonStr;
  if(!raw&&d.download_url){
    jsonStr=await _ghBigText(url,token,d);
  } else {
    try{ jsonStr=decodeURIComponent(Array.from(atob(raw),c=>'%'+c.charCodeAt(0).toString(16).padStart(2,'0')).join('')); }
    catch(e){ jsonStr=atob(raw); }
  }
  return {sha:d.sha,data:jsonStr.trim()?JSON.parse(jsonStr):{}};
}

// Chiavi per unire le liste che crescono da entrambe le parti (il server aggiunge log/eventi,
// il CRM anche): stessa voce = stessa chiave.
const _OV_LIST_KEY={
  log: e=>`${e.ts}|${e.msg}`,
  brevoEvents: e=>e.messageId?`m|${e.messageId}`:`${e.sentAt}|${e.toEmail||''}|${e.subject||''}`,
};
const _js=v=>JSON.stringify(v===undefined?null:v);

// Merge a 3 vie per campo: local = override calcolati dal CRM, loaded = versione comune,
// server = versione attuale su GitHub. Vince chi ha cambiato il campo; se l'hanno cambiato
// entrambi, log/brevoEvents si uniscono voce per voce, gli altri campi tengono quello del CRM.
// Ritorna {merged, fromServer:[[id,campo,valore]]} — i cambi del server da riportare in memoria.
function _mergeOverrides(local, loaded, server){
  const merged={}, fromServer=[];
  const ids=new Set([...Object.keys(local),...Object.keys(server)]);
  for(const id of ids){
    const L=local[id]||{}, O=loaded[id]||{}, S=server[id]||{};
    const m={};
    for(const f of new Set([...Object.keys(L),...Object.keys(O),...Object.keys(S)])){
      const lc=_js(L[f])!==_js(O[f]);
      const sc=_js(S[f])!==_js(O[f]);
      let v;
      if(lc&&sc&&_OV_LIST_KEY[f]&&Array.isArray(L[f])&&Array.isArray(S[f])){
        const key=_OV_LIST_KEY[f];
        const oMap=new Map((Array.isArray(O[f])?O[f]:[]).map(e=>[key(e),e]));
        const lMap=new Map(L[f].map(e=>[key(e),e]));
        const sMap=new Map(S[f].map(e=>[key(e),e]));
        v=[];
        for(const k of new Set([...sMap.keys(),...lMap.keys()])){
          const l=lMap.get(k), sv=sMap.get(k), o=oMap.get(k);
          if(l&&sv) v.push(_js(l)===_js(o)?sv:(_js(sv)===_js(o)?l:{...sv,...l}));
          else v.push(l||sv);
        }
        const tk=f==='log'?'ts':'sentAt';
        v.sort((a,b)=>(a[tk]||0)-(b[tk]||0));
        fromServer.push([id,f,v]);
      } else if(lc){
        v=L[f];
      } else {
        v=S[f];
        if(sc) fromServer.push([id,f,v]);
      }
      if(v!==undefined) m[f]=v;
    }
    if(Object.keys(m).length) merged[id]=m;
  }
  return {merged, fromServer};
}

// Override calcolati dal CRM: differenze di ogni contatto rispetto al base (contatti.json).
function _computeLocalOverrides(){
  // Calcola solo le differenze rispetto al base caricato da GitHub
  const newOv={};
  for(const c of db.contacts){
    const snap=_baseSnap[c.id];
    if(!snap) continue;
    const diff={};
    if((c.status||'')!==(snap.status||''))                    diff.status=c.status;
    if((c.notes||'')!==(snap.notes||''))                     diff.notes=c.notes;
    if(JSON.stringify(c.log||[])!==snap.log)                 diff.log=c.log||[];
    if(JSON.stringify(c.brevoEvents||[])!==snap.brevoEvents) diff.brevoEvents=c.brevoEvents||[];
    if(JSON.stringify(c.research||null)!==snap.research)     diff.research=c.research||null;
    // Standby follow-up (fuori sede rilevato in js/risposte.js) — vedi fuIndicator() in js/brevo.js
    // e should_send_followup() in scripts/send_importatori_followup.py.
    if((c.snoozeUntil||null)!==(snap.snoozeUntil||null))     diff.snoozeUntil=c.snoozeUntil||null;
    // Ripartenza da zero della sequenza (restartAt, 13/11/2026): vedi seq_events() in scripts/send_importatori_followup.py
    if((c.restartAt||null)!==(snap.restartAt||null))         diff.restartAt=c.restartAt||null;
    // "Casella sbagliata" (js/risposte.js → provaAltraCasella()): cambio email di contatto +
    // lista indirizzi da non riprovare più per questo contatto.
    if((c.contactEmail||'')!==(snap.contactEmail||''))       diff.contactEmail=c.contactEmail||'';
    if((c.contactName||'')!==(snap.contactName||''))         diff.contactName=c.contactName||'';
    // Persona sbloccata via BWI (scripts/unlock_leads_bulk.py) scritta in contacts[] con email.
    if(snap.contacts!==undefined && JSON.stringify(c.contacts||[])!==snap.contacts) diff.contacts=c.contacts||[];
    if((c.contactTitle||'')!==(snap.contactTitle||''))       diff.contactTitle=c.contactTitle||'';
    // Confronto simmetrico: snap.emailBloccate non esiste mai nello snapshot base (solo
    // log/brevoEvents/research ce l'hanno), quindi senza normalizzare anche il lato destro il
    // confronto risultava SEMPRE diverso — scriveva "emailBloccate: []" su ogni contatto ad ogni
    // salvataggio qualsiasi, anche senza che nessuno avesse mai bloccato una casella (bug 22/9/2026).
    if(JSON.stringify(c.emailBloccate||[])!==JSON.stringify(snap.emailBloccate||[])) diff.emailBloccate=c.emailBloccate||[];
    if((c.phone||'')!==(snap.phone||''))                     diff.phone=c.phone||'';
    if(Object.keys(diff).length) newOv[c.id]=diff;
  }
  return newOv;
}

// Porta nel CRM aperto le modifiche scritte dal server (es. email sbloccate) SENZA salvare e
// senza ricaricare i 29 MB: unisce con le modifiche locali non ancora salvate, che restano da salvare.
async function syncOverridesFromServer(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo||!_overridesLoadOk||!Object.keys(_baseSnap).length) return 0;
  const now=await _fetchOverridesNow(token,owner,repo,ghSha.overrides);
  if(!now.data) return 0;
  const {fromServer}=_mergeOverrides(_computeLocalOverrides(),_ovLoaded,now.data);
  const byId=Object.fromEntries(db.contacts.map(c=>[c.id,c]));
  for(const [id,f,v] of fromServer){ if(byId[id]) byId[id][f]=JSON.parse(_js(v)); }
  _ovLoaded=now.data;
  ghSha.overrides=now.sha;
  if(fromServer.length){ try{ refreshAll(); }catch(e){} }
  return fromServer.length;
}

async function _pushImportatoriOverrides(token,owner,repo,_tentativo=0){
  // Guard: non salvare se il base non è stato caricato (evita di azzerare overrides)
  if(Object.keys(_baseSnap).length===0){
    console.warn('_pushImportatoriOverrides: skip — _baseSnap vuoto, contatti non ancora caricati');
    updGh('saved'); return false;
  }
  // Guard: non salvare se il caricamento degli override da GitHub non è andato a buon fine in questa
  // sessione (errore di rete/HTTP/parsing) — altrimenti il diff contro _baseSnap risulterebbe vuoto
  // per tutti i contatti già in override e li azzererebbe su GitHub.
  if(!_overridesLoadOk){
    console.warn('_pushImportatoriOverrides: skip — override non caricati correttamente in questa sessione');
    updGh('error'); return false;
  }
  updGh('saving');
  const newOv=_computeLocalOverrides();
  // Guard: blocca se il file crollerebbe drasticamente rispetto a quanto caricato da GitHub —
  // sintomo di un bug (sessione con override non applicati), non di un'edit legittima.
  // Bypassato solo dall'azione esplicita "svuota database importatori".
  const newCount=Object.keys(newOv).length;
  if(!_allowOverridesShrink && _overridesLoadedCount>=10 && newCount<_overridesLoadedCount*0.5){
    console.warn(`_pushImportatoriOverrides: skip — crollo sospetto ${_overridesLoadedCount} → ${newCount} override`);
    updGh('error'); return false;
  }
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${OVERRIDES_PATH}`;
  const hd={'Authorization':`token ${token}`,'Content-Type':'application/json','Accept':'application/vnd.github.v3+json'};
  try{
    // Il server ha scritto qualcosa dopo il nostro ultimo caricamento/salvataggio? Allora si unisce
    // (merge a 3 vie) invece di sovrascrivere, e i suoi cambi tornano anche nel CRM aperto.
    let daSalvare=newOv;
    const now=await _fetchOverridesNow(token,owner,repo,ghSha.overrides);
    if(now.data){
      const {merged, fromServer}=_mergeOverrides(newOv,_ovLoaded,now.data);
      daSalvare=merged;
      if(fromServer.length){
        const byId=Object.fromEntries(db.contacts.map(c=>[c.id,c]));
        for(const [id,f,v] of fromServer){ if(byId[id]) byId[id][f]=JSON.parse(_js(v)); }
        console.log(`override: ${fromServer.length} modifiche del server unite a quelle del CRM`);
        try{ refreshAll(); }catch(e){}
      }
    }
    ghSha.overrides=now.sha;
    const jsonStr=JSON.stringify(daSalvare);
    const bytes=new TextEncoder().encode(jsonStr);
    const CHUNK=65536; let binary='';
    for(let i=0;i<bytes.length;i+=CHUNK)
      binary+=String.fromCharCode.apply(null,bytes.subarray(i,Math.min(i+CHUNK,bytes.length)));
    const b64=btoa(binary);
    const body={message:`CRM overrides — ${new Date().toLocaleString('it-IT')}`,content:b64};
    if(ghSha.overrides) body.sha=ghSha.overrides;
    const res=await fetch(url,{method:'PUT',headers:hd,body:JSON.stringify(body)});
    if(res.ok){
      ghSha.overrides=(await res.json()).content.sha;
      _ovLoaded=JSON.parse(jsonStr);
      _overridesLoadedCount=Object.keys(daSalvare).length;
      updGh('saved');
      console.log(`overrides salvati: ${Object.keys(daSalvare).length} contatti modificati`);
      return true;
    } else if((res.status===409||res.status===422)&&_tentativo<3){
      // Il server ha scritto proprio adesso: si rilegge e si riunisce (non si sovrascrive).
      await new Promise(ok=>setTimeout(ok,1500));
      return await _pushImportatoriOverrides(token,owner,repo,_tentativo+1);
    } else {
      const err=await res.json().catch(()=>({}));
      console.error('pushGH overrides error:',res.status,err.message); updGh('error');
    }
  }catch(e){updGh('error');console.error('_pushImportatoriOverrides:',e);}
  return false;
}

async function loadFromGH(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo){updGh('error');return;}
  const path=ghPath();
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  updGh('loading');
  const numero=++_numCaricamento;
  // Importatori: i tre file si scaricano insieme invece che uno dopo l'altro
  let ricercaP=null, overridesP=null;
  if(!isClienti()){
    _ricercaPronta=false;
    ricercaP=_fetchRicerca(token,owner,repo); ricercaP.catch(()=>{});
    overridesP=_fetchOverridesFile(token,owner,repo); overridesP.catch(()=>{});
  }
  try{
    const r=await fetch(url,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'},cache:'no-store'});
    if(r.status===404){updGh('saved');refreshAll();_layersLoaded.add(layer);toast('GitHub connesso — database vuoto, pronto per import');return;}
    if(!r.ok){
      const err=await r.json().catch(()=>({}));
      throw new Error(`GitHub API: ${r.status} — ${err.message||'errore sconosciuto'}`);
    }
    const d=await r.json();
    ghSha[layer]=d.sha;
    // File > 1 MB: GitHub Contents API restituisce content vuoto — usa download_url
    let jsonStr;
    const raw=(d.content||'').replace(/\n/g,'');
    if(!raw&&d.download_url){
      // download_url non vuole Authorization: causa CORS preflight su raw.githubusercontent.com
      // I repo privati hanno già il token embedded nella URL; i pubblici non ne hanno bisogno
      jsonStr=await _ghBigText(url,token,d);
    } else {
      try{
        jsonStr=decodeURIComponent(Array.from(atob(raw),c=>'%'+c.charCodeAt(0).toString(16).padStart(2,'0')).join(''));
      }catch(e){jsonStr=atob(raw);}
    }
    if(!jsonStr||!jsonStr.trim()||jsonStr.trim()==='{}'){
      updGh('saved');refreshAll();_layersLoaded.add(layer);
      toast('GitHub connesso — database vuoto, pronto per import');return;
    }
    const parsed=JSON.parse(jsonStr);
    const contacts=parsed.contacts||parsed;
    if(!Array.isArray(contacts))throw new Error('Formato contatti non valido');
    // Popola il db del layer attivo
    if(isClienti()){
      // Normalizza codici ISO → nomi leggibili, poi assegna region
      contacts.forEach(c=>{
        if(c.country && ISO2NAME[c.country.trim()]) c.country=ISO2NAME[c.country.trim()];
        if(!c.region) c.region=regionFromCountry(c.country||'');
      });
      dbC.contacts=contacts;
      if(parsed.templates&&parsed.templates.length)dbC.templates=parsed.templates;
      _layersLoaded.add(layer);
      refreshAll();updGh('saved');
      toast(`✓ ${contacts.length} clienti caricati`);
    } else {
      // Importatori: snapshot base → carica override → applica
      _baseSnap={};
      for(const c of contacts){
        _baseSnap[c.id]={
          status:c.status||'',
          notes:c.notes||'',
          log:JSON.stringify(c.log||[]),
          brevoEvents:JSON.stringify(c.brevoEvents||[]),
          research:JSON.stringify(c.research||null),
          contacts:JSON.stringify(c.contacts||[]),
          // Senza questi, ogni salvataggio li riscriveva per tutti i contatti anche se invariati
          contactName:c.contactName||'',
          contactTitle:c.contactTitle||'',
          contactEmail:c.contactEmail||'',
          emailBloccate:[...(c.emailBloccate||[])],
          snoozeUntil:c.snoozeUntil||null,
          restartAt:c.restartAt||null,
          phone:c.phone||''
        };
      }
      db.contacts=contacts;
      if(parsed.templates&&parsed.templates.length)db.templates=parsed.templates;
      // Carica e applica override (file piccolo, < 50KB)
      await _loadImportatoriOverrides(token,owner,repo,contacts,overridesP);
      _layersLoaded.add(layer);
      refreshAll();updGh('saved');
      toast(`✓ ${contacts.length} importatori caricati`);
      _caricaRicerca(ricercaP||_fetchRicerca(token,owner,repo),numero);  // senza await: la pagina è già usabile
    }
  }catch(e){
    updGh('error');toast('Errore: '+e.message);console.error('loadFromGH error:',e);refreshAll();
  }
}

/* ── BWI SYNC TRIGGER ── */

async function triggerBwiSync(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo){ toast('⚙ Configura GitHub nelle Impostazioni'); openSettings(); return; }

  const btn=document.getElementById('bwi-sync-btn');
  if(btn){ btn.disabled=true; btn.textContent='⏳ Avvio…'; }

  const dispatchUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/workflows/bwi_weekly.yml/dispatches`;
  try{
    const r=await fetch(dispatchUrl,{
      method:'POST',
      headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json','Content-Type':'application/json'},
      body:JSON.stringify({ref:'main'})
    });
    if(r.ok||r.status===204){
      toast('🔄 BWI Sync avviato — attendo completamento…');
      _pollBwiWorkflow(btn);
    } else {
      const err=await r.json().catch(()=>({}));
      toast('⚠ Errore avvio: '+(err.message||r.status));
      if(btn){ btn.disabled=false; btn.textContent='🔄 BWI Sync'; }
    }
  }catch(e){
    toast('⚠ '+e.message);
    if(btn){ btn.disabled=false; btn.textContent='🔄 BWI Sync'; }
  }
}

async function _pollBwiWorkflow(btn, maxAttempts=20){
  const{token,owner,repo}=ghs;
  const runsUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/runs?workflow_id=bwi_weekly.yml&per_page=1`;
  let elapsed=0;

  for(let i=0;i<maxAttempts;i++){
    // Prima attesa (workflow ha bisogno di qualche secondo per comparire)
    const wait = i===0 ? 8000 : 30000;
    await new Promise(r=>setTimeout(r,wait));
    elapsed += wait;
    const mins = Math.floor(elapsed/60000);
    const secs = Math.floor((elapsed%60000)/1000);
    if(btn) btn.textContent=`⏳ ${mins>0?mins+'m ':''
}${secs}s…`;

    try{
      const r=await fetch(runsUrl,{
        headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}
      });
      if(!r.ok) continue;
      const data=await r.json();
      const run=data.workflow_runs?.[0];
      if(!run) continue;

      if(run.status==='completed'){
        if(run.conclusion==='success'){
          toast('✓ BWI Sync completato — premi ↻ per aggiornare i contatti');
        } else {
          toast('⚠ BWI Sync terminato con errore: '+run.conclusion);
        }
        if(btn){ btn.disabled=false; btn.textContent='🔄 BWI Sync'; }
        return;
      }
    }catch(e){ console.warn('BWI poll error:',e); }
  }
  // Timeout
  toast('⏱ BWI Sync ancora in corso — ricarica manualmente tra qualche minuto');
  if(btn){ btn.disabled=false; btn.textContent='🔄 BWI Sync'; }
}

/* ── CLIENTI WAVE TRIGGER ── */

async function triggerClientiWave(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo){ toast('⚙ Configura GitHub nelle Impostazioni'); openSettings(); return; }

  const btn=document.getElementById('cli-wave-btn');
  if(btn){ btn.disabled=true; btn.textContent='⏳ Avvio…'; }

  const dispatchUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/workflows/spotty_weekly.yml/dispatches`;
  try{
    const r=await fetch(dispatchUrl,{
      method:'POST',
      headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json','Content-Type':'application/json'},
      body:JSON.stringify({ref:'main'})
    });
    if(r.ok||r.status===204){
      toast('🔄 Invio wave1 clienti avviato — attendo completamento…');
      _pollClientiWaveWorkflow(btn);
    } else {
      const err=await r.json().catch(()=>({}));
      toast('⚠ Errore avvio: '+(err.message||r.status));
      if(btn){ btn.disabled=false; btn.textContent='📤 Invia ora'; }
    }
  }catch(e){
    toast('⚠ '+e.message);
    if(btn){ btn.disabled=false; btn.textContent='📤 Invia ora'; }
  }
}

async function _pollClientiWaveWorkflow(btn, maxAttempts=20){
  const{token,owner,repo}=ghs;
  const runsUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/runs?workflow_id=spotty_weekly.yml&per_page=1`;
  let elapsed=0;

  for(let i=0;i<maxAttempts;i++){
    const wait = i===0 ? 8000 : 30000;
    await new Promise(r=>setTimeout(r,wait));
    elapsed += wait;
    const mins = Math.floor(elapsed/60000);
    const secs = Math.floor((elapsed%60000)/1000);
    if(btn) btn.textContent=`⏳ ${mins>0?mins+'m ':''
}${secs}s…`;

    try{
      const r=await fetch(runsUrl,{
        headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}
      });
      if(!r.ok) continue;
      const data=await r.json();
      const run=data.workflow_runs?.[0];
      if(!run) continue;

      if(run.status==='completed'){
        if(run.conclusion==='success'){
          toast('✓ Wave clienti completata — premi ↻ per aggiornare i contatti');
        } else {
          toast('⚠ Wave clienti terminata con errore: '+run.conclusion);
        }
        if(btn){ btn.disabled=false; btn.textContent='📤 Invia ora'; }
        return;
      }
    }catch(e){ console.warn('Clienti wave poll error:',e); }
  }
  // Timeout
  toast('⏱ Wave clienti ancora in corso — ricarica manualmente tra qualche minuto');
  if(btn){ btn.disabled=false; btn.textContent='📤 Invia ora'; }
}

/* ── BULK IMPORTATORI — invio server-side (GitHub Actions) ── */
// Sostituisce il vecchio invio dal browser (loop in js/bulk.js): qui il browser
// scrive solo il "job" su GitHub e lancia il workflow, che gira interamente
// server-side. Vedi scripts/send_importatori_bulk.py per la logica di invio.

const BULK_JOB_PATH_IMPORTATORI = 'data/bulk-job-importatori.json';

async function pushBulkJobImportatori(job){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo) throw new Error('GitHub non configurato');
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${BULK_JOB_PATH_IMPORTATORI}`;
  const hd={'Authorization':`token ${token}`,'Content-Type':'application/json','Accept':'application/vnd.github.v3+json'};
  let sha=null;
  const r=await fetch(url,{headers:hd});
  if(r.ok) sha=(await r.json()).sha;
  const jsonStr=JSON.stringify(job,null,2);
  const bytes=new TextEncoder().encode(jsonStr);
  const CHUNK=65536; let binary='';
  for(let i=0;i<bytes.length;i+=CHUNK)
    binary+=String.fromCharCode.apply(null,bytes.subarray(i,Math.min(i+CHUNK,bytes.length)));
  const b64=btoa(binary);
  const body={message:`Bulk importatori — job creato (${job.contactIds.length} contatti)`,content:b64};
  if(sha) body.sha=sha;
  const res=await fetch(url,{method:'PUT',headers:hd,body:JSON.stringify(body)});
  if(!res.ok){
    const err=await res.json().catch(()=>({}));
    throw new Error('Salvataggio job fallito: '+(err.message||res.status));
  }
}

async function _fetchBulkJobImportatori(){
  const{token,owner,repo}=ghs;
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${BULK_JOB_PATH_IMPORTATORI}`;
  const r=await fetch(url,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}});
  if(!r.ok) return null;
  const d=await r.json();
  const raw=(d.content||'').replace(/\n/g,'');
  if(!raw) return null;
  try{
    const jsonStr=decodeURIComponent(Array.from(atob(raw),c=>'%'+c.charCodeAt(0).toString(16).padStart(2,'0')).join(''));
    return JSON.parse(jsonStr);
  }catch(e){ return null; }
}

async function triggerImportatoriBulkWorkflow(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo){ toast('⚙ Configura GitHub nelle Impostazioni'); return false; }
  const dispatchUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/workflows/send_importatori_bulk.yml/dispatches`;
  try{
    const r=await fetch(dispatchUrl,{
      method:'POST',
      headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json','Content-Type':'application/json'},
      body:JSON.stringify({ref:'main'})
    });
    return r.ok||r.status===204;
  }catch(e){ console.warn('triggerImportatoriBulkWorkflow:',e); return false; }
}

// Polling: controlla sia lo stato del run GitHub Actions sia il file di job
// (per il conteggio "in corso"). Ritorna il job finale quando il run è
// completato, o null se scade maxAttempts (il workflow continua comunque sul
// server — non è un errore, solo un timeout del polling lato browser).
async function pollImportatoriBulkWorkflow(onProgress, maxAttempts=80){
  const{token,owner,repo}=ghs;
  const runsUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/runs?workflow_id=send_importatori_bulk.yml&per_page=1`;

  for(let i=0;i<maxAttempts;i++){
    const wait = i===0 ? 8000 : 15000;
    await new Promise(r=>setTimeout(r,wait));

    try{
      const job=await _fetchBulkJobImportatori();
      if(job && typeof onProgress==='function') onProgress(job.progress);

      const r=await fetch(runsUrl,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}});
      if(!r.ok) continue;
      const data=await r.json();
      const run=data.workflow_runs?.[0];
      if(!run) continue;

      if(run.status==='completed'){
        const finalJob=await _fetchBulkJobImportatori();
        return finalJob;
      }
    }catch(e){ console.warn('pollImportatoriBulkWorkflow error:',e); }
  }
  return null; // timeout polling — il workflow prosegue comunque sul server
}

/* ── SBLOCCO EMAIL BWI (bulk) ── */
// Stesso schema di BULK_JOB_PATH_IMPORTATORI: il browser scrive il job (categoria+stelle+budget
// crediti, già calcolati lato client per l'anteprima — vedi js/unlock.js), lancia il workflow, e
// fa polling leggendo lo stesso file per il progresso. Vedi scripts/unlock_leads_bulk.py.

const UNLOCK_JOB_PATH = 'data/unlock-leads-job.json';

async function pushUnlockJob(job){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo) throw new Error('GitHub non configurato');
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${UNLOCK_JOB_PATH}`;
  const hd={'Authorization':`token ${token}`,'Content-Type':'application/json','Accept':'application/vnd.github.v3+json'};
  let sha=null;
  const r=await fetch(url,{headers:hd});
  if(r.ok) sha=(await r.json()).sha;
  const desc=job.companyId?`scheda ${job.company||job.companyId}`:`${job.raccomandato}, ${(job.stelle||[]).join('/')}⭐`;
  const body={message:`Sblocco email BWI — job creato (${desc}, budget ${job.maxCredits})`,content:btoa(unescape(encodeURIComponent(JSON.stringify(job,null,2))))};
  if(sha) body.sha=sha;
  const res=await fetch(url,{method:'PUT',headers:hd,body:JSON.stringify(body)});
  if(!res.ok){
    const err=await res.json().catch(()=>({}));
    throw new Error('Salvataggio job fallito: '+(err.message||res.status));
  }
}

async function _fetchUnlockJob(){
  const{token,owner,repo}=ghs;
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${UNLOCK_JOB_PATH}`;
  const r=await fetch(url,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'},cache:'no-store'});
  if(!r.ok) return null;
  const d=await r.json();
  const raw=(d.content||'').replace(/\n/g,'');
  if(!raw) return null;
  try{ return JSON.parse(decodeURIComponent(escape(atob(raw)))); }catch(e){ return null; }
}

async function triggerUnlockWorkflow(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo){ toast('⚙ Configura GitHub nelle Impostazioni'); return false; }
  const dispatchUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/workflows/unlock_leads_bulk.yml/dispatches`;
  try{
    const r=await fetch(dispatchUrl,{
      method:'POST',
      headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json','Content-Type':'application/json'},
      body:JSON.stringify({ref:'main'})
    });
    return r.ok||r.status===204;
  }catch(e){ console.warn('triggerUnlockWorkflow:',e); return false; }
}

// Polling: controlla lo stato del run GitHub Actions. Ritorna il job finale ('done') o null se
// scade maxAttempts (il workflow continua comunque sul server, può girare a lungo su tanti sblocchi).
async function pollUnlockWorkflow(maxAttempts=200){
  const{token,owner,repo}=ghs;
  const runsUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/runs?workflow_id=unlock_leads_bulk.yml&per_page=1`;

  for(let i=0;i<maxAttempts;i++){
    const wait = i===0 ? 10000 : 15000;
    await new Promise(r=>setTimeout(r,wait));
    try{
      const r=await fetch(runsUrl,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}});
      if(!r.ok) continue;
      const data=await r.json();
      const run=data.workflow_runs?.[0];
      if(!run) continue;
      if(run.status==='completed'){
        return await _fetchUnlockJob();
      }
    }catch(e){ console.warn('pollUnlockWorkflow error:',e); }
  }
  return null;
}

/* ── RISPOSTE IMPORTATORI (inbox) ── */
// Stesso schema di lettura/scrittura di BULK_JOB_PATH_IMPORTATORI: lo script server-side
// (scripts/check_importatori_replies.py, gira ogni giorno via GitHub Actions) scrive qui le
// email nuove da rivedere; il CRM le legge e, quando Luca conferma/corregge una classificazione
// in js/risposte.js, riscrive il file per toglierla da "pending" e aggiungerla a "risolte".

const INBOX_RISPOSTE_PATH = 'data/inbox-risposte.json';
let ghShaInboxRisposte = null;

async function fetchInboxRisposte(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo) return null;
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${INBOX_RISPOSTE_PATH}`;
  try{
    const r=await fetch(url,{headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}});
    if(r.status===404) return null; // il job server-side non ha ancora girato una volta
    if(!r.ok) return null;
    const d=await r.json();
    ghShaInboxRisposte=d.sha;
    const raw=(d.content||'').replace(/\n/g,'');
    if(!raw) return null;
    const jsonStr=decodeURIComponent(Array.from(atob(raw),c=>'%'+c.charCodeAt(0).toString(16).padStart(2,'0')).join(''));
    return JSON.parse(jsonStr);
  }catch(e){ console.warn('fetchInboxRisposte:',e); return null; }
}

async function pushInboxRisposte(data, message, _retry){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo) throw new Error('GitHub non configurato');
  const url=`https://api.github.com/repos/${owner}/${repo}/contents/${INBOX_RISPOSTE_PATH}`;
  const hd={'Authorization':`token ${token}`,'Content-Type':'application/json','Accept':'application/vnd.github.v3+json'};
  const jsonStr=JSON.stringify(data,null,2);
  const bytes=new TextEncoder().encode(jsonStr);
  const CHUNK=65536; let binary='';
  for(let i=0;i<bytes.length;i+=CHUNK)
    binary+=String.fromCharCode.apply(null,bytes.subarray(i,Math.min(i+CHUNK,bytes.length)));
  const b64=btoa(binary);
  const body={message:message||`Revisione risposte importatori — ${new Date().toLocaleString('it-IT')}`,content:b64};
  if(ghShaInboxRisposte) body.sha=ghShaInboxRisposte;
  const res=await fetch(url,{method:'PUT',headers:hd,body:JSON.stringify(body)});
  if(!res.ok){
    // 409/422 = il file è cambiato su GitHub dopo che il CRM l'ha letto (tipico: il controllo
    // automatico delle risposte ha aggiunto email nuove mentre il CRM era aperto da ore). Invece di
    // perdere la revisione (24/9/2026: standby salvato sul contatto ma email riproposta), rilegge la
    // versione nuova, ci riapplica le revisioni fatte qui e riprova una volta.
    if((res.status===409||res.status===422) && !_retry){
      const fresh=await fetchInboxRisposte();  // aggiorna anche ghShaInboxRisposte
      if(fresh){
        _mergeInboxRisposte(data, fresh);
        return pushInboxRisposte(data, message, true);
      }
    }
    const err=await res.json().catch(()=>({}));
    throw new Error('Salvataggio inbox-risposte fallito: '+(err.message||res.status));
  }
  ghShaInboxRisposte=(await res.json()).content.sha;
}

// Riporta in `local` (l'oggetto in uso nel popup, modificato sul posto) la versione più recente
// del server: tiene le email nuove arrivate nel frattempo e toglie quelle già risolte qui.
function _mergeInboxRisposte(local, fresh){
  const risolteLocali=local.risolte||[];
  const idRisolti=new Set(risolteLocali.map(r=>r.id).filter(Boolean));
  const pending=(fresh.pending||[]).filter(p=>!idRisolti.has(p.id));
  const visti=new Set((fresh.risolte||[]).map(r=>`${r.at}|${r.from}`));
  const risolte=[...(fresh.risolte||[]), ...risolteLocali.filter(r=>!visti.has(`${r.at}|${r.from}`))];
  Object.keys(fresh).forEach(k=>{ if(k!=='pending'&&k!=='risolte') local[k]=fresh[k]; });
  local.pending=pending;
  local.risolte=risolte;
}

/* ── WAVE TRACKING SYNC TRIGGER ── */

async function triggerWaveTrackingSync(){
  const{token,owner,repo}=ghs;
  if(!token||!owner||!repo){ toast('⚙ Configura GitHub nelle Impostazioni'); openSettings(); return; }

  const btn=document.getElementById('cli-wave-sync-btn');
  if(btn){ btn.disabled=true; btn.textContent='⏳ Avvio…'; }

  const dispatchUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/workflows/sync_wave_tracking.yml/dispatches`;
  try{
    const r=await fetch(dispatchUrl,{
      method:'POST',
      headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json','Content-Type':'application/json'},
      body:JSON.stringify({ref:'main'})
    });
    if(r.ok||r.status===204){
      toast('🔄 Sync tracking wave avviato — attendo completamento…');
      _pollWaveTrackingWorkflow(btn);
    } else {
      const err=await r.json().catch(()=>({}));
      toast('⚠ Errore avvio: '+(err.message||r.status));
      if(btn){ btn.disabled=false; btn.textContent='📊 Sync tracking wave'; }
    }
  }catch(e){
    toast('⚠ '+e.message);
    if(btn){ btn.disabled=false; btn.textContent='📊 Sync tracking wave'; }
  }
}

async function _pollWaveTrackingWorkflow(btn, maxAttempts=20){
  const{token,owner,repo}=ghs;
  const runsUrl=`https://api.github.com/repos/${owner}/${WF_REPO}/actions/runs?workflow_id=sync_wave_tracking.yml&per_page=1`;
  let elapsed=0;

  for(let i=0;i<maxAttempts;i++){
    const wait = i===0 ? 8000 : 30000;
    await new Promise(r=>setTimeout(r,wait));
    elapsed += wait;
    const mins = Math.floor(elapsed/60000);
    const secs = Math.floor((elapsed%60000)/1000);
    if(btn) btn.textContent=`⏳ ${mins>0?mins+'m ':''
}${secs}s…`;

    try{
      const r=await fetch(runsUrl,{
        headers:{'Authorization':`token ${token}`,'Accept':'application/vnd.github.v3+json'}
      });
      if(!r.ok) continue;
      const data=await r.json();
      const run=data.workflow_runs?.[0];
      if(!run) continue;

      if(run.status==='completed'){
        if(run.conclusion==='success'){
          toast('✓ Sync tracking wave completato — premi ↻ per aggiornare i contatti');
        } else {
          toast('⚠ Sync tracking wave terminato con errore: '+run.conclusion);
        }
        if(btn){ btn.disabled=false; btn.textContent='📊 Sync tracking wave'; }
        return;
      }
    }catch(e){ console.warn('Wave tracking sync poll error:',e); }
  }
  // Timeout
  toast('⏱ Sync tracking wave ancora in corso — ricarica manualmente tra qualche minuto');
  if(btn){ btn.disabled=false; btn.textContent='📊 Sync tracking wave'; }
}


/* ── DELETE ALL ── */

function exportData(){
  const blob=new Blob([JSON.stringify(db,null,2)],{type:'application/json'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download=`contatti-backup-${new Date().toISOString().slice(0,10)}.json`;
  a.click();toast('Export scaricato ✓');
}

/* ── MODAL ── */

function openSettings(){
  const brvOk=brv.apiKey&&brv.senderEmail;
  showModal(`
    <div class="mt">⚙ Impostazioni</div>

    <div style="font-size:13px;font-weight:700;color:var(--text2);text-transform:uppercase;letter-spacing:.5px;margin-bottom:10px">GitHub — Database</div>
    <p style="font-size:13px;color:var(--text2);margin-bottom:10px;line-height:1.6">
      I dati si caricano da GitHub all'avvio e si salvano automaticamente ad ogni modifica in <code>data/contatti.json</code>.<br>
      Token su <a href="https://github.com/settings/tokens/new" target="_blank">github.com/settings/tokens/new</a> con permesso <code>repo</code>.
    </p>
    <div class="fg2" style="margin-bottom:1.25rem">
      <div class="fg fgf"><label>Personal Access Token</label>
        <input id="gt" type="text" autocomplete="off" style="-webkit-text-security:disc;text-security:disc" placeholder="ghp_xxxx…" value="${esc(ghs.token||'')}">
      </div>
      <div class="fg"><label>Owner</label>
        <input id="go" autocomplete="off" placeholder="shopilciliegio-ship-it" value="${esc(ghs.owner||'shopilciliegio-ship-it')}">
      </div>
      <div class="fg"><label>Repository</label>
        <input id="gr" autocomplete="off" value="${esc(DATA_REPO)}" disabled title="Repo privato dei dati (fisso). Le Actions girano su crm-importatori.">
      </div>
    </div>

    <div style="height:0.5px;background:var(--brd);margin:0 0 1.25rem"></div>
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">
      <div style="font-size:13px;font-weight:700;color:var(--text2);text-transform:uppercase;letter-spacing:.5px">Brevo — Invio Email</div>
      ${brvOk?'<span style="background:var(--green-bg);color:var(--green-tx);padding:2px 8px;border-radius:12px;font-size:11px;font-weight:700">✓ Configurato</span>':'<span style="background:var(--amber-bg);color:var(--amber-tx);padding:2px 8px;border-radius:12px;font-size:11px;font-weight:700">Non configurato</span>'}
    </div>
    <p style="font-size:13px;color:var(--text2);margin-bottom:10px;line-height:1.6">
      API Key su <a href="https://app.brevo.com/settings/keys/api" target="_blank">app.brevo.com → Settings → API Keys</a>.
    </p>
    <div class="fg2">
      <div class="fg fgf"><label>API Key Brevo</label>
        <input id="bk" type="text" autocomplete="off" style="-webkit-text-security:disc;text-security:disc" placeholder="xkeysib-…" value="${esc(brv.apiKey||'')}">
      </div>
      <div class="fg"><label>Email mittente verificata</label>
        <input id="be" placeholder="luca@sienawine.it" value="${esc(brv.senderEmail||'luca@sienawine.it')}">
      </div>
      <div class="fg"><label>Nome mittente</label>
        <input id="bn" placeholder="Luca Pattaro | Siena Wine Srl" value="${esc(brv.senderName||'Luca Pattaro | Siena Wine Srl')}">
      </div>
    </div>

    <div class="mf">
      <button class="btn" onclick="closeModal()">Annulla</button>
      <button class="btn btp" onclick="saveSettings()">Salva e connetti</button>
    </div>
  `);
}

function saveSettings(){
  ghs={token:gv('gt'),owner:gv('go'),repo:DATA_REPO};
  localStorage.setItem('ghcfg_crm-importatori',JSON.stringify(ghs));
  brv={apiKey:gv('bk'),senderEmail:gv('be'),senderName:gv('bn')};
  localStorage.setItem('brvcfg_crm-importatori',JSON.stringify(brv));
  ghSha={importatori:null,clienti:null,templates:null,ordini:null,overrides:null,researchConfig:null};closeModal();
  toast('Impostazioni salvate — connessione in corso…');
  loadFromGH();
}