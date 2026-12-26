// Runs inside the GST portal page. It only reads/operates the portal; the visible
// checker is panel.html, a separate window that stays open when this page is closed.
(() => {
  if (window.__GST_AUTO_CHECKER_V29__) return;
  window.__GST_AUTO_CHECKER_V29__ = true;

  const CFG = {
    poll: 200,
    inputDelay: 200,
    fySettle: 350,
    taxpayerTimeout: 25000,
    filingButtonTimeout: 15000,
    fyTimeout: 15000,
    filingTimeout: 30000
  };
  let stopRequested = false;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // The checker's own panel lives in the same page. Its text (e.g. the "Trade name"
  // column heading or "NO RECORD FOUND" cells) must never be read as portal content.
  const PANEL_ID = 'gst-auto-panel';
  const inPanel = el => !!(el && el.closest && el.closest('#'+PANEL_ID));
  const norm = s => String(s || '').replace(/\s+/g,' ').replace(/\s*:\s*$/,'').trim().toLowerCase();
  const visible = el => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length) && (!el.checkVisibility || el.checkVisibility({visibilityProperty:true})));
  const clean = s => String(s || '').replace(/\u00a0/g,' ').replace(/\s+/g,' ').trim();
  // Strict extraction: values are accepted only from an exact label/value pair.
  // Ambiguous layouts deliberately produce REVIEW REQUIRED instead of guessed names.
  function exactLabelCandidates(label) {
    const wanted = norm(label);
    return [...document.querySelectorAll('label,th,td,strong,b,span,div,p,dt')]
      .filter(el => !inPanel(el) && norm(el.textContent) === wanted && visible(el))
      .filter(el => ![...el.children].some(ch => norm(ch.textContent) === wanted));
  }
  const BLANK = /^(not available|-+|na|n\/a|nil)$/i;
  const OTHER_LABEL = /^(search result|gstin|taxpayer (details|type)|(effective )?date of|effective date|constitution of business|state jurisdiction|centre jurisdiction|center jurisdiction|principal place|administrative office|other office|nature of|aadhaar|e-?kyc|additional trade name)/i;
  // {ok:true,value} = the value position was located (value may be blank);
  // {ok:false} = whatever sits there is not a value.
  function readValue(text) {
    const value = clean(text);
    if (!value || BLANK.test(value)) return {ok:true, value:''};
    if (value.length > 180 || /legal name of business|^trade name/i.test(value) || OTHER_LABEL.test(value)) return {ok:false};
    return {ok:true, value};
  }
  // Read the value directly attached to a label. Climb while the wrapper holds only
  // the label (e.g. <p><strong>Label</strong></p>), then take the very next sibling.
  // It never skips over to a neighbouring field, so a blank Trade Name stays blank.
  const isIcon = n => n.matches('br,i,svg,img,sup') || clean(n.textContent) === ':';
  function valueNextTo(lab, label) {
    const wanted = norm(label);
    const cell = lab.closest('th,td');
    const nextCell = cell && cell.nextElementSibling, prevCell = cell && cell.previousElementSibling;
    const row = cell && cell.closest('tr');
    if (cell && cell.matches('th') && (nextCell?.matches('th') || (!nextCell && prevCell?.matches('th')))) {
      // Heading row with values underneath.
      const table = cell.closest('table');
      const rows = table ? [...table.rows] : [];
      const below = rows[rows.indexOf(row) + 1];
      const target = below && below.children[[...row.children].indexOf(cell)];
      return target ? readValue(target.innerText) : {ok:false};
    }
    let node = lab;
    while (node.parentElement && node.parentElement !== document.body && norm(node.parentElement.textContent) === wanted) {
      // The wrapper holds nothing but the label: if a sibling exists it is an empty value.
      if (node.nextElementSibling && !isIcon(node.nextElementSibling)) return {ok:true, value:''};
      node = node.parentElement;
    }
    for (let n = node.nextSibling; n; n = n.nextSibling) {
      if (n.nodeType === Node.TEXT_NODE) {
        const t = clean(n.textContent).replace(/^:\s*/, '');
        if (t) return readValue(t);
      } else if (n.nodeType === Node.ELEMENT_NODE && !isIcon(n)) {
        return readValue(n.innerText);
      }
    }
    return {ok:false};
  }
  function valueFromLabel(label) {
    const found = exactLabelCandidates(label).map(l => valueNextTo(l, label)).filter(r => r.ok);
    const values = new Set(found.map(r => r.value).filter(Boolean));
    return {value: values.size === 1 ? [...values][0] : '', blank: found.length > 0 && values.size === 0};
  }
  function getTraderNames() {
    const legal = valueFromLabel('Legal Name of Business'), trade = valueFromLabel('Trade Name');
    return { legal: legal.value, trade: trade.value, tradeBlank: trade.blank };
  }
  // Many taxpayers have no trade name, so a located-but-blank Trade Name is acceptable.
  function namesLookValid(n) { return !!n.legal && (!!n.trade || n.tradeBlank); }
  function getGSTINInput(){
    const matches=[...document.querySelectorAll('input')].filter(i=>!inPanel(i) && visible(i) && (/gstin/i.test([i.id,i.name,i.placeholder].join(' ')) || i.maxLength===15));
    return matches.length===1 ? matches[0] : null;
  }
  function waitFor(fn, timeout, description){
    return new Promise((resolve,reject)=>{
      const start=Date.now();
      const timer=setInterval(()=>{
        if(stopRequested){clearInterval(timer);reject(new Error('Stopped by user'));return;}
        try{const v=fn();if(v){clearInterval(timer);resolve(v);return;}}catch(e){clearInterval(timer);reject(e);return;}
        if(Date.now()-start>=timeout){clearInterval(timer);reject(new Error(`Timed out waiting for ${description}`));}
      },CFG.poll);
    });
  }
  function pageText(){
    return clean([...document.body.children].filter(el=>el.id!==PANEL_ID && !el.matches('script,style')).map(el=>el.innerText||'').join(' ')).toLowerCase();
  }
  function pageWarning(){
    const t=pageText();
    if(/too many requests|rate limit|temporarily blocked|captcha|enter the characters|verify you are human/.test(t)) return 'GST portal verification or rate-limit warning detected. Stopped for manual verification.';
    if(/service unavailable|gateway timeout|bad gateway|internal server error|something went wrong/.test(t)) return 'GST portal appears busy or unavailable.';
    return '';
  }
  // Find the visible section containing BOTH taxpayer name labels, widened to the whole
  // details block (jurisdiction, registration date...) but never as far as the search
  // form, the filing tables or this panel.
  function widen(section){
    const stop='input,select,textarea,#filingTable,#lotsearch,#'+PANEL_ID;
    let node=section;
    while(node.parentElement && node.parentElement!==document.body){
      const p=node.parentElement;
      if(p.querySelector(stop) || clean(p.innerText).length>5000 || filingTables().some(t=>p.contains(t))) break;
      node=p;
    }
    return node;
  }
  function taxpayerDetailsSection(){
    const legal=exactLabelCandidates('Legal Name of Business');
    const trade=exactLabelCandidates('Trade Name');
    const ancestors=el=>{const out=[]; for(let n=el;n && n!==document.body;n=n.parentElement) out.push(n); return out;};
    for(const l of legal){
      const la=ancestors(l);
      for(const t of trade){
        const ta=new Set(ancestors(t));
        const common=la.find(n=>ta.has(n));
        if(!common || !visible(common)) continue;
        const value=clean(common.innerText || common.textContent);
        // Reject overly broad containers such as the whole page/form.
        if(value && value.length<=5000 && /Legal Name of Business/i.test(value) && /Trade Name/i.test(value))
          return widen(common);
      }
    }
    return null;
  }
  function taxpayerDetailsFingerprint(){
    const section=taxpayerDetailsSection();
    return section ? clean(section.innerText || section.textContent) : '';
  }
  // Visible portal messages saying the GSTIN has no record or is invalid.
  const NO_RECORD=/no records? (were )?found|no data (available|found)|no details found|no record exists|no matching records|records? not found|no filing details available/i;
  const INVALID=/(entered|gstin|uin)[^.]{0,30} is (invalid|not valid)|invalid gstin/i;
  function portalMessages(){
    const hit=t=>t && t.length<=240 && (NO_RECORD.test(t)||INVALID.test(t));
    return [...document.body.querySelectorAll('*')]
      .filter(el=>hit(clean(el.textContent)) && !el.matches('script,style,option') && !inPanel(el) && visible(el) && ![...el.children].some(c=>hit(clean(c.textContent))))
      .map(el=>({el,text:clean(el.textContent)}));
  }
  // Records what was on screen before a click. A message/section counts as fresh if it is
  // new, changed, or was hidden/removed at any moment since the click - so the same
  // "No records found" text for two GSTINs in a row is still recognised.
  function watchPage(){
    const messages=portalMessages(), section=taxpayerDetailsSection();
    const details=section?clean(section.innerText):'';
    const gone=new Set(); let sectionGone=!section;
    const check=()=>{
      for(const m of messages) if(!gone.has(m) && (!m.el.isConnected || !visible(m.el) || clean(m.el.textContent)!==m.text)) gone.add(m);
      if(!sectionGone && (!section.isConnected || !visible(section))) sectionGone=true;
    };
    const mo=new MutationObserver(list=>{
      // The portal rewriting a message (even with identical wording) also makes it fresh.
      for(const r of list) if(r.type!=='attributes') for(const m of messages) if(m.el.contains(r.target)) gone.add(m);
      check();
    });
    mo.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','style','hidden']});
    return {
      details,
      freshMessage(){ check(); return portalMessages().find(m=>!messages.some(o=>o.el===m.el && o.text===m.text && !gone.has(o)))?.text||''; },
      sectionRebuilt(){ check(); return sectionGone; },
      staleMessage(){ return messages.some(o=>!gone.has(o)); },
      close(){ mo.disconnect(); }
    };
  }
  function setInputValue(input,value){
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
    input.focus();
    if(setter) setter.call(input,value); else input.value=value;
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new Event('change',{bubbles:true}));
  }
  function click(el){ if(!el) throw new Error('Required portal button not found'); if(el.disabled) throw new Error('Portal search button is disabled'); el.click(); }
  async function searchTaxpayer(gstin){
    const input=await waitFor(getGSTINInput,CFG.taxpayerTimeout,'a unique GSTIN input');
    setInputValue(input,''); await sleep(100); setInputValue(input,gstin);
    if(clean(input.value).toUpperCase()!==gstin) throw new Error('GSTIN input value did not verify; search cancelled.');
    await sleep(CFG.inputDelay);
    const search=await waitFor(()=>{const b=document.querySelector('#lotsearch'); return b && !b.disabled ? b : null;},CFG.filingButtonTimeout,'the taxpayer Search button');
    // Baseline is taken AFTER typing, so a page that merely echoes the typed GSTIN
    // cannot be mistaken for a new search result.
    const beforeNames=getTraderNames(), watch=watchPage();
    const sectionText=()=>{const s=taxpayerDetailsSection(); return s?clean(s.innerText):'';};
    const echoed=()=>sectionText().toUpperCase().includes(gstin);
    const echoedBefore=echoed();
    let lookup, last='', stable=0;
    try{
      click(search);
      lookup=await waitFor(()=>{
        const warn=pageWarning(); if(warn) throw new Error(warn);
        const message=watch.freshMessage();
        if(message) return {legal:'',trade:'',noRecord:true,invalid:INVALID.test(message),noRecordMessage:message};
        const n=getTraderNames(), details=sectionText();
        // Wait until the panel stops changing, so a half-updated panel is never read.
        stable=details && details===last ? stable+1 : 0; last=details;
        if(stable<2 || !namesLookValid(n) || clean(input.value).toUpperCase()!==gstin) return null;
        const confirmed=echoed() && !echoedBefore;         // portal printed this GSTIN after the search
        const rebuilt=watch.sectionRebuilt();              // panel was hidden/recreated by the search
        const sameNames=n.legal===beforeNames.legal && n.trade===beforeNames.trade;
        const changed=details!==watch.details;
        // Unchanged names with only other text changed are accepted just for a branch of
        // the same business (same PAN, characters 3-12), which shares its legal name.
        const samePAN=lastGSTIN && lastGSTIN.slice(2,12)===gstin.slice(2,12);
        if(confirmed || rebuilt || (changed && (!sameNames || samePAN))) return {...n,verified:true};
        return null;
      },CFG.taxpayerTimeout,'fresh taxpayer result matching the submitted GSTIN');
    }catch(e){
      if(/Timed out/.test(e.message) && watch.staleMessage()) throw new Error('The previous no-record message never cleared, so this GSTIN could not be confirmed; verify manually.');
      throw e;
    }finally{ watch.close(); }
    lastGSTIN=lookup.noRecord?'':gstin;
    if(lookup.noRecord) return lookup;
    try{
      const show=await waitFor(()=>{const b=document.querySelector('#filingTable'); return b && visible(b) && !b.disabled ? b : null;},CFG.filingButtonTimeout,'Show Filing Table');
      click(show);
      await waitFor(getFYSelect,CFG.fyTimeout,'Financial Year dropdown');
    }catch(e){ e.names=lookup; throw e; }
    return lookup;
  }
  let lastGSTIN='';
  const getFYSelect=()=>[...document.querySelectorAll('select[name="fin"]')].find(visible)||null;
  // "2026-2027", "2026-27" and "2026 - 27" are the same year.
  const fyKey=t=>{const m=clean(t).match(/^(\d{4})\s*-\s*(\d{2}|\d{4})$/); return m && Number(m[2])%100===(Number(m[1])+1)%100 ? m[1] : '';};
  function filingTables(){
    const hit=t=>/Financial Year/i.test(t.textContent)&&/Tax Period/i.test(t.textContent);
    return [...document.querySelectorAll('table')].filter(t=>!inPanel(t) && hit(t) && visible(t) && ![...t.querySelectorAll('table')].some(hit));
  }
  function tableFingerprint(){ return filingTables().map(t=>clean(t.innerText)).join(' || '); }
  async function chooseFY(fy){
    const select=await waitFor(getFYSelect,CFG.fyTimeout,'Financial Year dropdown');
    const option=[...select.options].find(o=>fyKey(o.textContent)===fyKey(fy));
    if(!option) throw new Error(`Financial Year ${fy} is not available in the dropdown`);
    const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')?.set;
    if(setter) setter.call(select,option.value); else select.value=option.value;
    select.dispatchEvent(new Event('input',{bubbles:true}));
    select.dispatchEvent(new Event('change',{bubbles:true}));
    await sleep(CFG.fySettle);
    if(fyKey(select.options[select.selectedIndex]?.textContent)!==fyKey(fy)) throw new Error('Financial Year selection could not be verified');
    const btn=[...document.querySelectorAll('button.srchbtn[data-ng-click*="getFilingData"],button.srchbtn[ng-click*="getFilingData"]')].find(visible);
    if(!btn) throw new Error('Filing Search button not found');
    const before=tableFingerprint();
    // Track rows as well as tables: the portal can replace the rows inside a table it keeps.
    const nodes=()=>filingTables().flatMap(t=>[t,...t.rows]);
    const beforeNodes=new Set(nodes());
    const watch=watchPage();
    let last='', stable=0;
    try{
      click(btn);
      return await waitFor(()=>{
        const warn=pageWarning(); if(warn) throw new Error(warn);
        const now=tableFingerprint();
        const message=watch.freshMessage();
        const state=now+'##'+message;
        stable=state===last ? stable+1 : 0; last=state;
        // Tables can appear one after another; wait until they settle (about 1 second).
        if(stable<5) return null;
        // Require fresh rows. Identical, untouched rows cannot be proved to belong to
        // this taxpayer, so they are never reused.
        if(now && (now!==before || nodes().some(n=>!beforeNodes.has(n)))) return {noFilings:false};
        if(!now && message) return {noFilings:true};
        return null;
      },CFG.filingTimeout,'fresh GSTR-3B and GSTR-1 filing tables');
    }finally{ watch.close(); }
  }
  function readFilingTable(month,fy){
    const tables=filingTables();
    // Which returns does this text mention? GSTR-1/IFF/GSTR-1A counts as GSTR-1.
    function types(text){
      const set=new Set([...clean(text).toLowerCase().matchAll(/gstr\s*-?\s*(3b|1a|9c|\d+)/g)].map(m=>m[1]));
      if(set.has('1')) set.delete('1a');
      return [...set];
    }
    const all=filingTables();
    function tableType(table){
      // Closest wrapper that mentions exactly one return and holds only this table.
      for(let node=table,d=0;node && node!==document.body && d<5;d++,node=node.parentElement){
        if(all.some(t=>t!==table && node.contains(t))) break;
        const found=types(node.innerText);
        if(found.length===1) return found[0];
        if(found.length>1) return '';
      }
      // Otherwise the nearest heading before the table that is outside any filing table.
      const heads=[...document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,strong,b,span,div,label,caption,legend,a')].filter(el=>
        !inPanel(el) && (el.compareDocumentPosition(table)&Node.DOCUMENT_POSITION_FOLLOWING) && !el.contains(table) &&
        !all.some(t=>t.contains(el)||el.contains(t)) && el.textContent.length<200 && types(el.textContent).length && visible(el));
      const found=heads.length?types(heads[heads.length-1].textContent):[];
      return found.length===1?found[0]:'';
    }
    // Other tables on the page (GSTR-9, GSTR-9C...) are ignored.
    const typed=tables.map(t=>({table:t,type:tableType(t)}));
    const t3=typed.filter(x=>x.type==='3b'), t1=typed.filter(x=>x.type==='1');
    if(t3.length>1 || t1.length>1 || typed.some(x=>!x.type)) return {gstr3b:null,gstr1:null,ambiguous:true};
    function readOne(table){
      const headers=[...table.querySelectorAll('tr')].find(r=>/Financial Year/i.test(r.innerText)&&/Tax Period/i.test(r.innerText));
      if(!headers) return null;
      const hs=[...headers.children].map(c=>norm(c.innerText));
      const idxFY=hs.findIndex(x=>x.includes('financial year'));
      const idxPeriod=hs.findIndex(x=>x.includes('tax period'));
      const idxDate=hs.findIndex(x=>x.includes('date of filing'));
      const idxStatus=hs.findIndex(x=>x.includes('status'));
      if(idxFY<0 || idxPeriod<0 || idxStatus<0) return null;
      const matches=[];
      for(const row of table.querySelectorAll('tr')){
        if(row===headers) continue;
        const cells=[...row.children].map(c=>clean(c.innerText));
        if(fyKey(cells[idxFY])===fyKey(fy) && (cells[idxPeriod]||'').toLowerCase()===month.toLowerCase()){
          matches.push({fy,period:cells[idxPeriod],date:idxDate>=0?cells[idxDate]:'',status:cells[idxStatus]||''});
        }
      }
      if(matches.length===0) return {noRecord:true};
      return matches.length===1 ? matches[0] : {ambiguous:true};
    }
    return {gstr3b:t3[0]?readOne(t3[0].table):null,gstr1:t1[0]?readOne(t1[0].table):null,ambiguous:false};
  }
  function statusText(item){
    if(!item) return 'REVIEW REQUIRED';
    if(item.noRecord) return 'NO RECORD FOUND';
    if(item.ambiguous) return 'REVIEW REQUIRED';
    const s=(item.status||'').toLowerCase();
    // Test negative states first: the phrase 'Not Filed' contains 'filed'.
    if(/not filed|not yet filed|pending|awaiting filing/.test(s)) return 'NOT FILED';
    if(/^filed$|filed successfully|return filed|successfully filed/.test(s)) return 'FILED';
    return 'REVIEW REQUIRED';
  }
  // Checks one GSTIN and returns {row} (plus {stop} when the batch should pause), or
  // {fatal} when nothing could be recorded and the same GSTIN must be tried again.
  async function processOne(gstin,month,fy){
    let names={legal:'',trade:''};
    try{
      names=await searchTaxpayer(gstin);
      if (names.noRecord) {
        const status=names.invalid?'INVALID GSTIN':'NO RECORD FOUND';
        return {row:{GSTIN:gstin,LegalName:'NOT AVAILABLE',TradeName:'NOT AVAILABLE',FinancialYear:fy,TaxPeriod:month,GSTR3B:status,GSTR3BDate:'',GSTR1:status,GSTR1Date:'',NameReview:`GST portal message: ${names.noRecordMessage}`},note:`${status} on taxpayer search; continuing.`};
      }
      const loaded=await chooseFY(fy);
      const none={noRecord:true};
      const filing=loaded.noFilings?{gstr3b:none,gstr1:none}:readFilingTable(month,fy);
      const row={GSTIN:gstin,LegalName:names.legal,TradeName:names.trade||'NOT AVAILABLE',FinancialYear:fy,TaxPeriod:month,GSTR3B:statusText(filing.gstr3b),GSTR3BDate:filing.gstr3b?.date||'',GSTR1:statusText(filing.gstr1),GSTR1Date:filing.gstr1?.date||''};
      if(filing?.ambiguous) row.FilingReview='Could not confidently identify both return tables; verify GSTR-1 and GSTR-3B on GST portal.';
      else if(filing?.gstr3b?.ambiguous || filing?.gstr1?.ambiguous) row.FilingReview='Multiple matching rows found for the selected period; verify manually.';
      else if(filing?.gstr3b?.noRecord || filing?.gstr1?.noRecord) row.FilingReview='NO RECORD FOUND for the selected FY/period in one or both return tables. This is not the same as a confirmed NOT FILED status; verify on the portal.';
      if(!filing?.ambiguous && (!filing?.gstr3b || !filing?.gstr1)) row.FilingReview='One or both return rows are missing or ambiguous; do not treat this as Not Filed. Verify on GST portal.';
      if(!row.FilingReview && /REVIEW REQUIRED/.test(row.GSTR3B+row.GSTR1)) row.FilingReview=`Unrecognised status on the portal (GSTR-3B: "${filing.gstr3b?.status||''}", GSTR-1: "${filing.gstr1?.status||''}"); verify manually.`;
      return {row};
    }catch(e){
      const message=e?.message||String(e);
      if(/Stopped by user|verification or rate-limit/i.test(message)) return {fatal:message};
      if(e?.names) names=e.names;
      const gotNames=!!names.legal;
      const row={GSTIN:gstin,LegalName:names.legal||'REVIEW REQUIRED',TradeName:names.trade||(gotNames?'NOT AVAILABLE':'REVIEW REQUIRED'),FinancialYear:fy,TaxPeriod:month,GSTR3B:'REVIEW REQUIRED',GSTR3BDate:'',GSTR1:'REVIEW REQUIRED',GSTR1Date:'',[gotNames?'FilingReview':'NameReview']:message};
      const stop=/busy or unavailable|Timed out/i.test(message)?`Portal was slow or unavailable at ${gstin} (marked REVIEW REQUIRED). Batch stopped to avoid repeated requests.`:'';
      return {row,stop,note:message};
    }
  }
  // The checker window asks which open GST tab is on the Search Taxpayer page.
  chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
    if(msg?.type==='GST_CHECKER_PING') reply({ready:!!getGSTINInput()});
  });
  chrome.runtime.onConnect.addListener(port=>{
    if(port.name!=='gst-checker') return;
    // Checker window closed: stop touching the portal.
    port.onDisconnect.addListener(()=>{stopRequested=true;});
    port.onMessage.addListener(async msg=>{
      if(msg.type==='stop'){stopRequested=true;return;}
      if(msg.type!=='check') return;
      stopRequested=false;
      const result=await processOne(msg.gstin,msg.month,msg.fy);
      try{port.postMessage(result);}catch(e){/* checker window was closed */}
    });
  });
})();
