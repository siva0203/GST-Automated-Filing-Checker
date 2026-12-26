// The checker window. It owns the list, the batch and the results, so closing the GST
// website only pauses the batch. The portal work itself is done by content.js.
const BETWEEN_GSTINS=8000;
const SEARCH_PAGE='https://services.gst.gov.in/services/auth/searchtp';
const $=id=>document.getElementById(id);
let running=false, stopRequested=false, wake=null, port=null;
let results=[], batch=null;   // batch = {valid,total,month,fy,next}

const setStatus=s=>{$('gac-status').textContent=s;};
const log=s=>{const d=document.createElement('div');d.textContent=`[${new Date().toLocaleTimeString()}] ${s}`;$('gac-log').prepend(d);};
const unfinished=()=>!!batch && batch.next<batch.valid.length;
// Kept in browser memory only (cleared when Chrome is closed).
const save=()=>chrome.storage.session.set({checker:{list:$('gac-gstins').value,month:$('gac-month').value,fy:$('gac-fy').value,results,batch}});

function pause(ms){ return new Promise(r=>{const t=setTimeout(r,ms); wake=()=>{clearTimeout(t);r();};}).finally(()=>{wake=null;}); }

function render(){
  const body=$('gac-rows');body.textContent='';
  for(const r of results){const tr=document.createElement('tr');
    [r.GSTIN,r.LegalName,r.TradeName,r.GSTR3B,r.GSTR1].forEach(v=>{const td=document.createElement('td');td.textContent=v||'—';tr.appendChild(td);});body.appendChild(tr);}
  const done=batch?batch.next:0,total=batch?batch.valid.length:0;
  $('gac-progress-text').textContent=`${done} / ${total}`;
  $('gac-progress').style.width=(total?done/total*100:0)+'%';
  $('gac-start').disabled=running;
  $('gac-resume').hidden=running||!unfinished();
}
function showCompletion(stopped,reason){
  const box=$('gac-completion');
  const noRecords=results.filter(r=>/NO RECORD FOUND/.test(`${r.GSTR1||''} ${r.GSTR3B||''}`)).length;
  const needsReview=results.filter(r=>/REVIEW REQUIRED|INVALID GSTIN/.test(`${r.GSTR1||''} ${r.GSTR3B||''} ${r.LegalName||''} ${r.TradeName||''}`) || r.NameReview || r.FilingReview).length;
  const filed=results.filter(r=>r.GSTR1==='FILED'||r.GSTR3B==='FILED').length;
  box.hidden=false;
  box.style.background=stopped?'#49351d':'#123d32';
  box.style.borderColor=stopped?'#9b7136':'#25866b';
  box.innerHTML=`<b>${stopped?'CHECKING PAUSED':'CHECKING COMPLETED'}</b><div class="gac-completion-stats"><span>Processed: <b>${results.length}/${batch.total}</b></span><span>With filed return: <b>${filed}</b></span><span>No taxpayer/filing record: <b>${noRecords}</b></span><span>Needs review: <b>${needsReview}</b></span></div><small></small>`;
  box.querySelector('small').textContent=stopped?`${reason} ${unfinished()?'Press RESUME to continue with the remaining GSTINs, or export the results already collected.':'Export the results already collected.'}`:'All GSTINs in this batch have been processed and the CSV is downloading automatically. Review any flagged entries.';
}

// A leading = + - @ would be run as a formula by Excel, so it is neutralised.
function csvEscape(v){let t=String(v??''); if(/^[=+\-@]/.test(t)) t="'"+t; return '"'+t.replace(/"/g,'""')+'"';}
function exportCSV(){
  if(!results.length){log('No results to export yet.');return;}
  const cols=['GSTIN','LegalName','TradeName','FinancialYear','TaxPeriod','GSTR3B','GSTR3BDate','GSTR1','GSTR1Date','NameReview','FilingReview'];
  const lines=[cols.join(','),...results.map(r=>cols.map(c=>csvEscape(r[c])).join(','))];
  const url=URL.createObjectURL(new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8;'}));
  const a=document.createElement('a');a.href=url;a.download='GST_Filing_Checker_Results.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);
}

// Find an open GST tab that is on the Search Taxpayer page.
async function findGstTab(){
  const tabs=await chrome.tabs.query({url:SEARCH_PAGE+'*'});
  if(!tabs.length) return {error:'The Search Taxpayer page is not open. Log in to the GST website, open Search Taxpayer, then try again.'};
  const answers=await Promise.all(tabs.map(t=>chrome.tabs.sendMessage(t.id,{type:'GST_CHECKER_PING'}).catch(()=>null)));
  const i=answers.findIndex(a=>a?.ready);
  if(i>=0) return {tab:tabs[i]};
  return {error:answers.some(Boolean)?'The Search Taxpayer page is not ready. Wait for it to load, or log in again, then retry.':'Refresh the GST website page once, then try again.'};
}
function checkOne(job){
  return new Promise(resolve=>{
    if(!port){resolve({closed:true});return;}
    const p=port;
    const finish=r=>{p.onMessage.removeListener(finish);p.onDisconnect.removeListener(gone);resolve(r);};
    const gone=()=>finish({closed:true});
    p.onMessage.addListener(finish);p.onDisconnect.addListener(gone);
    p.postMessage({type:'check',...job});
  });
}
async function run(tab){
  running=true;stopRequested=false;$('gac-completion').hidden=true;render();
  let reason='';
  try{
    const p=port=chrome.tabs.connect(tab.id,{name:'gst-checker'});
    p.onDisconnect.addListener(()=>{void chrome.runtime.lastError; if(port===p)port=null; wake?.();});
    while(unfinished() && !reason){
      const gstin=batch.valid[batch.next];
      setStatus(`Checking ${batch.next+1}/${batch.valid.length}: ${gstin}`);log(`Checking ${gstin}`);
      const r=await checkOne({gstin,month:batch.month,fy:batch.fy});
      if(r.row){results.push(r.row);batch.next++;}
      if(r.note)log(`${gstin}: ${r.note}`);
      render();await save();
      if(!r.fatal && !r.closed && !r.stop && !stopRequested && unfinished()) await pause(BETWEEN_GSTINS);
      if(unfinished() || r.stop){
        if(stopRequested) reason='Stopped by user.';
        else if(r.fatal||r.stop) reason=r.fatal||r.stop;
        else if(r.closed||!port) reason='GST website was closed or reloaded. Your results are safe here; open Search Taxpayer again.';
      }
    }
  }catch(e){reason=e?.message||String(e);}
  finally{running=false;const p=port;port=null;p?.disconnect();}
  setStatus(reason?`${reason} Existing results are retained.`:'Completed successfully.');
  log(reason||'All GSTINs processed.');
  render();showCompletion(!!reason,reason);await save();
  // Download automatically only when the whole batch has finished.
  if(!reason){exportCSV();log('CSV downloaded automatically.');}
}
let connecting=false;
async function begin(prepare){
  if(running||connecting)return;
  connecting=true;
  try{
    const {tab,error}=await findGstTab();
    if(error){setStatus(error);return;}
    prepare?.();
    run(tab);
  }finally{connecting=false;}
}
function start(){
  const list=[...new Set($('gac-gstins').value.toUpperCase().split(/[\s,;]+/).filter(Boolean))];
  const month=$('gac-month').value, fy=$('gac-fy').value, ok=x=>/^\d{2}[0-9A-Z]{13}$/.test(x);
  const valid=list.filter(ok), invalid=list.filter(x=>!ok(x));
  if(!valid.length){setStatus('Enter at least one valid 15-character GSTIN.');return;}
  if(valid.length>200){setStatus('Maximum batch size is 200 GSTINs. Split the list into smaller batches.');return;}
  if(!running && unfinished() && results.length && !confirm('The last batch is not finished. Start again and clear its results?\n\nChoose Cancel and press RESUME to continue it.')) return;
  begin(()=>{
    // Malformed entries are not searched, but they stay in the results and the CSV.
    results=invalid.map(g=>({GSTIN:g,LegalName:'NOT CHECKED',TradeName:'NOT CHECKED',FinancialYear:fy,TaxPeriod:month,GSTR3B:'INVALID GSTIN',GSTR1:'INVALID GSTIN',NameReview:'Not a valid 15-character GSTIN; it was not searched.'}));
    batch={valid,total:list.length,month,fy,next:0};
    if(invalid.length)log(`${invalid.length} invalid GSTIN(s) not searched; listed in the results.`);
  });
}

async function init(){
  // Default to last month (the latest period that can be due) and the FY it belongs to.
  const now=new Date(), prev=new Date(now.getFullYear(),now.getMonth()-1,1);
  const fyStart=d=>d.getMonth()>=3?d.getFullYear():d.getFullYear()-1;
  for(let y=fyStart(now);y>=2017;y--) $('gac-fy').add(new Option(`${y}-${y+1}`));
  for(const m of ['January','February','March','April','May','June','July','August','September','October','November','December']) $('gac-month').add(new Option(m));
  $('gac-fy').value=`${fyStart(prev)}-${fyStart(prev)+1}`;
  $('gac-month').selectedIndex=prev.getMonth();
  const {checker:s}=await chrome.storage.session.get('checker');
  if(s){
    $('gac-gstins').value=s.list;$('gac-month').value=s.month;$('gac-fy').value=s.fy;results=s.results;batch=s.batch;
    if(unfinished())setStatus('The last batch is not finished. Press RESUME to continue.');
  }
  render();
  for(const id of ['gac-gstins','gac-month','gac-fy']) $(id).addEventListener('input',save);
  $('gac-start').onclick=start;
  $('gac-resume').onclick=()=>begin();
  $('gac-stop').onclick=()=>{if(!running)return;stopRequested=true;port?.postMessage({type:'stop'});wake?.();setStatus('Stopping after current portal action...');};
  $('gac-export').onclick=exportCSV;
  $('gac-open').onclick=()=>chrome.windows.getAll({windowTypes:['normal']}).then(w=>{
    const url=SEARCH_PAGE;
    return w.length?chrome.tabs.create({url,windowId:(w.find(x=>x.focused)||w[w.length-1]).id}).then(t=>chrome.windows.update(t.windowId,{focused:true})):chrome.windows.create({url});
  });
  $('gac-close').onclick=()=>window.close();
}
init();
