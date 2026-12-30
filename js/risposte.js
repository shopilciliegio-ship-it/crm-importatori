/* ═══ RISPOSTE IMPORTATORI — revisione delle email in arrivo ═══ */
// Lo script server-side (scripts/check_importatori_replies.py, gira ogni giorno via GitHub
// Actions) legge la casella luca@sienawine.it, abbina le risposte ai contatti importatori
// contattati e le classifica (bounce/non interessato/risposta/cliente/fuori sede). Qui le
// mostriamo una alla volta in un popup: Luca conferma o corregge con lo stesso stato manuale
// già usato altrove nel CRM (setManualStatus, in js/brevo.js) — non aggiungo una tassonomia
// nuova. Ogni conferma/correzione alimenta il pattern-learning del prossimo run server-side
// (vedi rebuild_pattern in check_importatori_replies.py).

let _irData = null;  // {lastUid, pending, risolte, pattern} — cache in memoria di data/inbox-risposte.json
let _irIndex = 0;

const IR_STATUS_LABEL = { replied:'💬 Risposto', client:'🤝 Cliente', cold:'❌ Non interessato', blacklisted:'🚫 Blacklist', snoozed:'⏸ Standby (già visto altre volte)' };
const IR_CONF_LABEL   = { pattern:'🔁 stesso mittente già rivisto', regola:'⚙ bounce tecnico', ai:'🤖 lettura AI' };

async function refreshRisposteBanner(){
  const el=document.getElementById('risposte-review-banner');
  if(!el) return;
  if(isClienti()){ el.innerHTML=''; return; }
  _irData = await fetchInboxRisposte();
  renderRisposteBanner();
}

function renderRisposteBanner(){
  const el=document.getElementById('risposte-review-banner');
  if(!el) return;
  if(isClienti() || !_irData){ el.innerHTML=''; return; }
  const n=(_irData.pending||[]).length;
  if(!n){ el.innerHTML=''; return; }
  el.innerHTML=`<div class="card" style="padding:10px 16px;margin-bottom:10px;background:var(--amber-bg);cursor:pointer" onclick="apriRevisioneRisposte()">
    <div style="display:flex;align-items:center;justify-content:space-between;color:var(--amber-tx);font-size:13px;font-weight:600">
      <span>📬 ${n} rispost${n===1?'a':'e'} da rivedere</span>
      <span>Rivedi →</span>
    </div>
  </div>`;
}

async function apriRevisioneRisposte(){
  // Rilegge sempre la coda all'apertura: il CRM può restare aperto per ore mentre il controllo
  // automatico aggiunge email nuove (e cambia la versione del file su GitHub).
  const fresh=await fetchInboxRisposte();
  if(fresh) _irData=fresh;
  if(!_irData || !(_irData.pending||[]).length){ renderRisposteBanner(); toast('Nessuna risposta da rivedere'); return; }
  // Riprende da dove Luca aveva lasciato l'ultima volta, non sempre da capo.
  if(_irIndex>=_irData.pending.length) _irIndex=0;
  mostraItemRevisione();
}

function mostraItemRevisione(){
  const pending=(_irData&&_irData.pending)||[];
  if(_irIndex>=pending.length){
    closeModal();
    renderRisposteBanner();
    toast('✅ Revisione completata');
    return;
  }
  const it=pending[_irIndex];
  const c=it.contactId?db.contacts.find(x=>x.id===it.contactId):null;
  const suggestedLabel = it.suggestedStatus ? (IR_STATUS_LABEL[it.suggestedStatus]||it.suggestedStatus) : 'Nessuno — solo informativo';
  const confLabel = IR_CONF_LABEL[it.confidence]||'';
  const rientro = it.dataRientro ? `<div style="margin-top:4px;font-size:12px;color:var(--text2)">📅 Rientro indicato: ${esc(it.dataRientro)}</div>` : '';
  const campo='padding:6px 8px;border-radius:var(--r);border:0.5px solid var(--brd2);background:var(--bg);color:var(--text);font-size:13px';
  const riquadro='margin-bottom:8px;padding:10px 12px;border-radius:var(--r);border:0.5px dashed var(--brd2)';

  // Mail non agganciata (trascinata a mano in SWI, o risposta da un indirizzo diverso): si cerca il contatto.
  const collegaBox = c ? '' : `
    <div style="${riquadro}">
      <div style="font-size:12px;color:var(--text2);margin-bottom:6px">🔗 Non è collegata a un contatto. Cerca l'azienda per poter aggiornare il CRM:</div>
      <input type="text" id="ir-cerca" placeholder="nome azienda, sito o email" oninput="cercaContattoRevisione(this.value)" style="${campo};width:100%">
      <div id="ir-cerca-esito" style="margin-top:6px"></div>
    </div>`;

  let azioni='';
  if(c){
    const badEmail=_ultimoToEmail(c)||it.from;
    const alternative=_altreCaselle(c, badEmail);
    const persone=c.contacts||[];
    const personeBox = persone.length ? `
      <details style="margin-top:8px">
        <summary style="font-size:12px;color:var(--text3);cursor:pointer">👥 Persone note in azienda (${persone.length})</summary>
        <div style="margin-top:6px">${persone.map(p=>`
          <div style="display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:0.5px solid var(--brd);font-size:12px">
            <div style="flex:1;min-width:0"><div style="font-weight:600">${esc(p.name||'—')}</div>
              <div style="color:var(--text2)">${esc(p.title||'')}${p.email?` · ${esc(p.email)}`:' · nessuna email nota'}</div></div>
            ${p.linkedin?`<a href="${esc(p.linkedin)}" target="_blank" style="font-size:11px;color:var(--blue-tx)">LinkedIn ↗</a>`:''}
          </div>`).join('')}
        </div>
      </details>` : '';
    const senzaEmail=persone.filter(p=>!(p.email||'').trim()&&!(p.emailSospetta||'').trim()).length;
    const sbloccaBox = c.bwiCompId ? `
      <div id="ir-sblocca-box" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;font-size:12px;color:var(--text2)">
        <button class="btn btp bts" id="ir-sblocca-btn" onclick="sbloccaEmailScheda()">🔓 Sblocca le email di questa scheda (BWI)</button>
        <span>${senzaEmail?`${senzaEmail} senza email in scheda · `:''}1 credito per ogni email bloccata su BWI (max ${IR_UNLOCK_MAX})</span>
      </div>` : '';
    azioni=`
    <div style="font-size:12px;color:var(--text2);margin-bottom:6px">Nel CRM: <strong>${esc(c.company)}</strong> · stato attuale: <strong>${esc(IR_STATO_CRM[c.status]||c.status||'Da contattare')}</strong></div>
    <div style="${riquadro}">
      <div style="font-size:12px;color:var(--text2);margin-bottom:6px">✏️ Anagrafica e nota (si salvano insieme alla scelta qui sotto; i campi vuoti non cambiano nulla)</div>
      ${alternative.length?`
      <select onchange="const o=this.selectedOptions[0];document.getElementById('ir-alt-email').value=o.dataset.email||'';document.getElementById('ir-alt-name').value=o.dataset.name||'';" style="${campo};width:100%;margin-bottom:6px">
        <option value="">— scegli tra i contatti già noti in azienda —</option>
        ${alternative.map(a=>`<option data-email="${esc(a.email)}" data-name="${esc(a.name)}">${esc(a.name||'(nome sconosciuto)')}${a.title?` — ${esc(a.title)}`:''} · ${esc(a.email)}</option>`).join('')}
      </select>`:''}
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px">
        <input type="text" id="ir-alt-name" placeholder="referente: ${esc(c.contactName||'nome')}" style="${campo};width:170px">
        <input type="email" id="ir-alt-email" placeholder="nuova email" value="${esc(it.emailAlternativa||'')}" style="${campo};flex:1;min-width:180px">
        <input type="text" id="ir-phone" placeholder="telefono: ${esc(c.phone||'—')}" style="${campo};width:170px">
      </div>
      <textarea id="ir-nota" rows="2" placeholder="nota da lasciare nello storico" style="${campo};width:100%"></textarea>
      ${sbloccaBox}
      ${personeBox}
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px">
      <button class="btn btp bts" onclick="risolviRevisione('replied')">💬 Risposto</button>
      <button class="btn btp bts" onclick="risolviRevisione('client')">🤝 Cliente</button>
      <button class="btn btp bts" onclick="risolviRevisione('cold')">❌ Non interessato</button>
      <button class="btn btd bts" onclick="risolviRevisione('blacklisted')">🚫 Blacklist</button>
      <button class="btn btp bts" onclick="provaAltraCasella('${esc(badEmail)}')" title="La casella ${esc(badEmail)} non va: usa la nuova email">↻ Da ricontattare alla nuova email</button>
    </div>
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
      <input type="date" id="ir-standby-date" value="${esc(it.dataRientro||'')}" style="${campo}">
      <button class="btn btp bts" onclick="risolviStandby()">⏸ Standby fino a qui</button>
    </div>`;
  }

  showModal(`
    <div class="mt">📬 Revisione risposte — ${_irIndex+1} di ${pending.length}</div>
    <div class="card" style="padding:12px 14px;margin-bottom:12px;background:var(--bg2)">
      <div style="font-weight:700">${esc(it.company||'')}</div>
      <div style="font-size:12px;color:var(--text2);margin-top:2px">👤 ${esc(it.mittenteNome||it.from||'')}${it.mittenteNome?` — ${esc(it.from||'')}`:''} · ${fmtDate(new Date(it.date).getTime())}</div>
      <div style="font-weight:600;margin-top:10px">${esc(it.subject||'(senza oggetto)')}</div>
      <div style="font-size:13px;margin-top:8px;padding:8px 10px;border-radius:var(--r);background:var(--bg);color:var(--text)">📝 ${esc(it.riassunto||'(nessun riassunto disponibile)')}</div>
      <details style="margin-top:6px"><summary style="font-size:11px;color:var(--text3);cursor:pointer">Testo originale</summary>
        <div style="font-size:12px;color:var(--text2);margin-top:4px;white-space:pre-wrap;max-height:150px;overflow:auto">${esc(it.snippet||'')}</div>
      </details>
    </div>
    <div style="margin-bottom:10px;font-size:13px">
      <div><strong>Proposta:</strong> ${esc(suggestedLabel)}${confLabel?`<span style="font-size:11px;color:var(--text3);margin-left:6px">${confLabel}</span>`:''}</div>
      <div style="color:var(--text2);margin-top:2px">${esc(it.reason||'')}</div>
      ${rientro}
    </div>
    ${collegaBox}
    ${azioni}
    <div style="display:flex;gap:8px">
      <button class="btn btg bts" onclick="risolviRevisione(null)">✔ ${c?'Ok, nessun cambio di stato':'Non è un importatore: togli'}</button>
      <button class="btn btg bts" onclick="saltaRevisione()">⏭ Salta per ora</button>
    </div>
  `);
}

function cercaContattoRevisione(testo){
  const out=document.getElementById('ir-cerca-esito');
  if(!out) return;
  const q=(testo||'').trim().toLowerCase();
  if(q.length<3){ out.innerHTML=''; return; }
  const trovati=[];
  for(const c of db.contacts){
    if([c.company,c.brandName,c.email,c.contactEmail,c.website].some(v=>(v||'').toLowerCase().includes(q))){
      trovati.push(c);
      if(trovati.length===8) break;
    }
  }
  out.innerHTML=trovati.length
    ? trovati.map(c=>`<button class="btn btg bts" style="display:block;width:100%;text-align:left;margin-bottom:4px" onclick="collegaContattoRevisione('${esc(c.id)}')">${esc(c.company)} · ${esc(c.country||'')}</button>`).join('')
    : '<span style="font-size:12px;color:var(--text3)">Nessun contatto trovato</span>';
}

function collegaContattoRevisione(id){
  const it=(_irData.pending||[])[_irIndex];
  const c=db.contacts.find(x=>x.id===id);
  if(!it||!c) return;
  it.contactId=id; it.nonCollegato=false; it.company=c.company;
  mostraItemRevisione();
}

// L'indirizzo a cui abbiamo scritto per davvero l'ultima volta (non necessariamente c.contactEmail,
// che potrebbe essere stato cambiato dopo l'invio) — quello da bloccare se risulta sbagliato.
function _ultimoToEmail(c){
  const evs=[...(c.brevoEvents||[])].sort((a,b)=>(a.sentAt||0)-(b.sentAt||0));
  const lastEv=evs[evs.length-1];
  return (lastEv&&lastEv.toEmail)||'';
}

// Altre PERSONE già note per l'azienda (c.contacts[], più c.contactEmail/c.email), esclusa quella
// appena usata e quelle già bloccate in passato — con nome/ruolo, non solo l'indirizzo nudo: senza
// un nome il template di invio non sa chi salutare (vedi provaAltraCasella).
function _altreCaselle(c, escludi){
  const bloccate=new Set((c.emailBloccate||[]).map(e=>(e||'').trim().toLowerCase()));
  const escLower=(escludi||'').trim().toLowerCase();
  const visti=new Set();
  const out=[];
  const add=(email, name, title)=>{
    const e=(email||'').trim().toLowerCase();
    if(!e || e===escLower || bloccate.has(e) || visti.has(e)) return;
    visti.add(e);
    out.push({email:e, name:(name||'').trim(), title:(title||'').trim()});
  };
  (c.contacts||[]).forEach(p=>add(p.email, p.name, p.title));
  add(c.contactEmail, c.contactName, c.contactTitle);
  add(c.email, '', '');
  return out;
}

const IR_STATO_CRM = { new:'Da contattare', sent:'Email inviata', followup:'Follow-up', replied:'Risposto', client:'Cliente', cold:'Non interessato', blacklisted:'Blacklist' };
let _irSalvo = false;  // evita il doppio clic mentre salva

// Ogni scelta passa da qui: scrive sul contatto (stato, anagrafica, nota), aspetta che il CRM sia
// salvato su GitHub e solo allora toglie la mail dalla coda. Se il salvataggio fallisce la mail resta.
async function _irApplica(esito, cambia){
  const it=(_irData.pending||[])[_irIndex];
  if(!it || _irSalvo) return;
  const c=it.contactId?db.contacts.find(x=>x.id===it.contactId):null;
  if(it.contactId && !c){ toast('⚠ Contatto non trovato nel CRM: ricarica la pagina'); return; }
  const val=id=>(document.getElementById(id)?.value||'').trim();
  const dati={nome:val('ir-alt-name'), email:val('ir-alt-email'), telefono:val('ir-phone'), nota:val('ir-nota')};

  _irSalvo=true;
  try{
    if(c){
      c.log=c.log||[];
      if(dati.nome) c.contactName=dati.nome;
      if(dati.telefono) c.phone=dati.telefono;
      // Una email scritta a mano diventa il destinatario; quella solo proposta dall'AI no, se non si cambia nulla.
      if(dati.email && (esito!==null || dati.email!==it.emailAlternativa)) _irNuovoDestinatario(c, dati.email, dati.nome);
      if(cambia) cambia(c, dati);
      c.log.push({ts:Date.now(), msg:`📬 Risposta da ${it.from}: ${it.riassunto||it.subject||''}${dati.nota?' — Nota: '+dati.nota:''}`});
      clearTimeout(saveTimer);
      toast('💾 Salvataggio nel CRM…');
      if(!await pushGH()){ toast('⚠ CRM non salvato: la risposta resta in coda, riprova'); return; }
      try{ refreshAll(); }catch(e){ console.warn(e); }
    }
    // Da "pending" a "risolte": al giro successivo il controllo sposta la mail in SWI/Gestite.
    _togliDallaCoda(it);
    _irData.risolte=_irData.risolte||[];
    _irData.risolte.push({id:it.id, msgId:it.msgId, contactId:it.contactId, from:it.from, subject:it.subject, suggestedStatus:it.suggestedStatus, finalStatus:esito, at:Date.now()});
    try{
      await pushInboxRisposte(_irData, `Revisione risposta — ${it.company||it.from} → ${esito||'nessun cambio'}`);
      if(c) toast('✓ CRM aggiornato');
    }catch(e){
      console.warn('pushInboxRisposte:',e);
      toast('⚠ Coda risposte non salvata (il CRM è comunque aggiornato)');
    }
    mostraItemRevisione();
  }finally{ _irSalvo=false; }
}

// La nuova email (e persona) diventa il destinatario degli invii: gli script mettono per prima la
// persona con "sbloccato", a prescindere dal ruolo.
function _irNuovoDestinatario(c, email, nome){
  c.contactEmail=email;
  c.contactName=nome;  // vuoto se non noto: meglio un saluto generico che il nome sbagliato di prima
  const low=email.toLowerCase();
  c.contacts=(c.contacts||[]).map(p=>{
    const q={...p};
    if((q.email||'').trim().toLowerCase()===low){ q.sbloccato=true; if(!q.name&&nome) q.name=nome; }
    else delete q.sbloccato;
    return q;
  });
  if(!c.contacts.some(p=>(p.email||'').trim().toLowerCase()===low)) c.contacts.push({name:nome, title:'', email, sbloccato:true});
}

function risolviRevisione(status){
  return _irApplica(status, status ? c=>{
    c.status=status;
    const ultimo=[...(c.brevoEvents||[])].sort((a,b)=>(a.sentAt||0)-(b.sentAt||0)).pop();
    if(ultimo) ultimo.manualStatus=status;
    c.log.push({ts:Date.now(), msg:`Stato → ${IR_STATO_CRM[status]}`});
  } : null);
}

function provaAltraCasella(badEmail){
  const email=document.getElementById('ir-alt-email')?.value?.trim();
  if(!email){ toast('Scegli o scrivi la nuova email prima di continuare'); return; }
  return _irApplica('altra_casella', c=>{
    c.emailBloccate=c.emailBloccate||[];
    const bad=(badEmail||'').trim().toLowerCase();
    if(bad && bad!==email.toLowerCase() && !c.emailBloccate.includes(bad)) c.emailBloccate.push(bad);
    c.status='new';
    c.log.push({ts:Date.now(), msg:`📭 Casella "${badEmail}" sbagliata o non monitorata — rimesso "da contattare" con ${email}`});
  });
}

// Fuori sede: ferma i follow-up fino alla data indicata.
function risolviStandby(){
  const data=document.getElementById('ir-standby-date')?.value;
  const ts=data?new Date(data+'T12:00:00').getTime():NaN;
  if(isNaN(ts)){ toast('Scegli una data prima di mettere in standby'); return; }
  return _irApplica('snoozed', c=>{
    c.snoozeUntil=ts;
    c.log.push({ts:Date.now(), msg:`⏸ Standby fino al ${new Date(ts).toLocaleDateString('it-IT')}`});
  });
}

// Toglie dalla coda la risposta corrente e le sue copie (stesso mittente e stesso oggetto: la
// stessa persona che scrive più volte sullo stesso filo, es. 3 risposte identiche) — una revisione
// vale per tutte, altrimenti le copie ricomparivano dopo "Ok". Le copie finiscono in "risolte" con
// il loro id, così un salvataggio in conflitto (_mergeInboxRisposte) non le riporta indietro.
function _togliDallaCoda(it){
  const chiave=x=>`${(x.from||'').toLowerCase()}|${x.subject||''}`;
  const k=chiave(it);
  const copie=_irData.pending.filter(p=>p!==it&&chiave(p)===k);
  const primaDellIndice=_irData.pending.slice(0,_irIndex).filter(p=>p!==it&&chiave(p)===k).length;
  _irData.pending=_irData.pending.filter(p=>p!==it&&chiave(p)!==k);
  _irData.risolte=_irData.risolte||[];
  copie.forEach(p=>_irData.risolte.push({id:p.id, msgId:p.msgId, contactId:p.contactId, from:p.from, subject:p.subject, suggestedStatus:p.suggestedStatus, finalStatus:'copia', at:Date.now()}));
  if(copie.length) toast(`Tolte anche ${copie.length} copi${copie.length===1?'a':'e'} della stessa email`);
  // Le copie potevano stare prima dell'indice corrente: riallinea per non saltare la prossima.
  _irIndex=Math.max(0,Math.min(_irIndex-primaDellIndice,_irData.pending.length));
}

function saltaRevisione(){
  _irIndex++;
  mostraItemRevisione();
}

// ── Sblocco email BWI di una sola scheda (dal popup di revisione) ──
// Riusa job + workflow dello sblocco massivo (js/unlock.js, unlock_leads_bulk.yml) con companyId:
// lo script sblocca tutte le persone con email bloccata di quell'azienda e le aggiunge a
// contacts[] senza cambiare il destinatario. A fine giro ricarica il CRM e ridisegna questo stesso
// popup: le email nuove compaiono nella tendina "scegli tra i contatti già noti".
const IR_UNLOCK_MAX = 10;
async function sbloccaEmailScheda(){
  const it=(_irData.pending||[])[_irIndex];
  const c=it&&db.contacts.find(x=>x.id===it.contactId);
  if(!c||!c.bwiCompId){ toast('⚠ Scheda senza ID BWI: sblocco non possibile'); return; }
  const prev=await _fetchUnlockJob();
  if(prev && (prev.status==='pending'||prev.status==='running') && Date.now()-(prev.createdAt||0)<30*60*1000){
    toast("⏳ C'è già uno sblocco BWI in corso: riprova tra qualche minuto"); return;
  }
  if(!confirm(`Sbloccare le email delle persone di ${c.company} su BWI? 1 credito per ogni email bloccata, massimo ${IR_UNLOCK_MAX}. Le email già in chiaro sono gratis.`)) return;

  const btn=document.getElementById('ir-sblocca-btn');
  const box=document.getElementById('ir-sblocca-box');
  if(btn) btn.disabled=true;
  const stato=msg=>{ if(box) box.innerHTML=`<span style="font-size:12px;color:var(--text2)">${msg}</span>`; };
  stato('⏳ Avvio sblocco…');
  const job={companyId:c.id, company:c.company||'', maxCredits:IR_UNLOCK_MAX, status:'pending', createdAt:Date.now()};
  try{ await pushUnlockJob(job); }catch(e){ stato('⚠ '+esc(e.message)); if(btn) btn.disabled=false; return; }
  if(!await triggerUnlockWorkflow()){ stato('⚠ Avvio del workflow fallito'); return; }
  stato('⏳ Sblocco in corso su BWI (di solito 1-2 minuti). Puoi restare qui.');

  // Aspetta il job di QUESTA scheda (non l'ultimo run qualsiasi): controllo ogni 10 s, fino a ~8 minuti.
  let fin=null;
  for(let i=0;i<48&&!fin;i++){
    await new Promise(r=>setTimeout(r,10000));
    const j=await _fetchUnlockJob().catch(()=>null);
    if(j&&j.companyId===c.id&&j.createdAt===job.createdAt&&j.status==='done') fin=j;
  }
  if(!fin||!fin.result){ stato("⏱ Non ho ancora l'esito: riapri la revisione tra qualche minuto."); return; }
  const {unlocked, spent, stopReason}=fin.result;
  toast(`🔓 ${c.company}: ${unlocked} email nuove, ${spent} crediti spesi${stopReason?' — '+stopReason:''}`);
  // Porta nel CRM le email appena sbloccate (senza ricaricare tutto e senza perdere nulla).
  try{ await syncOverridesFromServer(); }catch(e){ console.warn('syncOverridesFromServer:',e); }
  // Ridisegna il popup solo se Luca è ancora sulla stessa risposta.
  const cur=(_irData.pending||[])[_irIndex];
  if(cur&&cur.contactId===c.id) mostraItemRevisione();
}
