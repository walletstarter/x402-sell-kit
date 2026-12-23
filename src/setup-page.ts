// Sell kit v3.1 (v3.2: the CDP key is tried, and your own paying wallets are saved here; v3.3: how far it may grow): GET /machine/setup,
// the machine's setup page (README, step 9). Served by YOUR Worker
// to YOUR browser: the setup token you type goes from this page to this Worker and nowhere else. No
// outside script, font or image; the script runs under a one-time nonce. Everything it shows comes
// from this Worker's own /machine/setup/* routes and is written as text, never as markup.

const STARTER = 'crypto-market-pulse:market_data:pulse|trending,crypto-fear-greed:market_data:fear-greed,crypto-news-digest:research:news';

const STYLE = `
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1c1b19;--dim:#6b675f;--line:#d9d5cc;--ok:#1f7a3d;--bad:#b3261e;--card:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#141412;--fg:#f1efe9;--dim:#a39f95;--line:#3a3833;--ok:#6fcf8f;--bad:#ff8a80;--card:#1d1c1a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:720px;margin:0 auto;padding:24px 16px 120px}
h1{font-size:28px;line-height:1.2;margin:0 0 8px}
h2{font-size:18px;margin:0 0 8px}
p{margin:0 0 10px}
.dim{color:var(--dim);font-size:14px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:16px 0}
input,select,button{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:9px 10px;max-width:100%}
input[type=checkbox]{width:auto;padding:0;margin-right:6px}
button{cursor:pointer;font-weight:600}
button.go{background:var(--fg);color:var(--bg);border-color:var(--fg)}
button:disabled{opacity:.5;cursor:default}
.row{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 8px;align-items:center}
.row.topic{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1.3fr) minmax(0,2fr) auto;padding:0 0 10px;margin:0 0 10px;border-bottom:1px solid var(--line)}
.row.topic input,.row.topic select{width:100%;min-width:0}
@media (max-width:560px){.row.topic{display:flex;flex-wrap:wrap}.row.topic input.name{flex:1 1 calc(100% - 110px)}.row.topic button{order:1;flex:0 0 auto}.row.topic select{order:2;flex:1 1 45%}.row.topic input.words{order:3;flex:1 1 45%}}
#makebox{margin-top:14px}
#msg{position:fixed;left:12px;right:12px;bottom:12px;z-index:5;max-width:696px;margin:0 auto;padding:10px 14px;border-radius:10px;background:var(--fg);color:var(--bg);font-size:14px;box-shadow:0 6px 24px rgba(0,0,0,.25);cursor:pointer}
#msg.bad{background:var(--bad);color:var(--bg)}
#msg:empty{display:none}
#token,#own{width:100%}
code{font:14px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all}
a{color:inherit}
.ok{color:var(--ok)}.bad{color:var(--bad)}
ul{margin:0 0 10px;padding-left:20px}
table{width:100%;border-collapse:collapse;font-size:14px}
td,th{text-align:left;padding:6px 8px 6px 0;border-top:1px solid var(--line);vertical-align:top}
[hidden]{display:none!important}
`;

const SCRIPT = `
(function(){
var $=function(id){return document.getElementById(id)};
var token='';var uses=[];var busy=false;var replaceWith=null;
function say(text,bad){var m=$('msg');m.textContent=text||'';m.className=bad?'bad':'dim'}
function when(iso){var d=new Date(iso);return isNaN(d.getTime())?String(iso):d.toLocaleString()}
function el(tag,text,cls){var e=document.createElement(tag);if(text!==undefined&&text!==null)e.textContent=String(text);if(cls)e.className=cls;return e}
function call(method,path,body){
  return fetch(path,{method:method,headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',credentials:'omit'})
    .then(function(res){return res.json().catch(function(){return {}}).then(function(json){return {status:res.status,json:json}})});
}
function lock(on){busy=on;var b=document.querySelectorAll('button');for(var i=0;i<b.length;i++)b[i].disabled=on}
function check(list,ok,text){var li=el('li',(ok?'OK: ':'To do: ')+text,ok?'ok':'bad');list.appendChild(li)}
function topicRow(t){
  var row=el('div',null,'row topic');
  var name=el('input',null,'name');name.placeholder='topic-name';name.value=t&&t.topic||'';name.maxLength=64;name.autocapitalize='off';name.spellcheck=false;
  var use=el('select');for(var i=0;i<uses.length;i++){var o=el('option',uses[i]);o.value=uses[i];use.appendChild(o)}
  if(t&&t.use)use.value=t.use;
  var words=el('input',null,'words');words.placeholder='words, optional';words.value=t&&t.match?t.match.join(' '):'';words.autocapitalize='off';words.spellcheck=false;
  var gone=el('button','Remove');gone.type='button';gone.addEventListener('click',function(){row.remove()});
  row.appendChild(name);row.appendChild(use);row.appendChild(words);row.appendChild(gone);
  return row;
}
function fillTopics(list){var box=$('rows');box.textContent='';for(var i=0;i<list.length;i++)box.appendChild(topicRow(list[i]));if(!list.length)box.appendChild(topicRow(null))}
function topicsText(){
  var rows=$('rows').children;var out=[];
  for(var i=0;i<rows.length;i++){
    var f=rows[i].querySelectorAll('input,select');var name=f[0].value.trim().toLowerCase();if(!name)continue;
    var words=f[2].value.toLowerCase().split(/[\\s,|]+/).filter(Boolean);
    out.push(name+':'+f[1].value+(words.length?':'+words.join('|'):''));
  }
  return out.join(',');
}
function parseStarter(text){return text.split(',').map(function(e){var p=e.split(':');return {topic:p[0],use:p[1],match:p[2]?p[2].split('|'):[]}})}
function show(s){
  uses=s.uses||[];
  $('gate').hidden=true;
  var list=$('checklist');list.textContent='';
  check(list,!s.checks.config,s.checks.config||'The kit\\'s settings are in order.');
  var keyHow='make an API key in your Coinbase Developer Platform account and add its two parts as secrets, CDP_API_KEY_ID and CDP_API_KEY_SECRET: Cloudflare dashboard, Workers & Pages, this Worker, Settings, Variables and Secrets, Add (type Secret), then Deploy.';
  if(s.checks.real_money){
    check(list,true,'This kit is on Base (real money).');
    if(!s.checks.cdp_keys)check(list,false,'It has no CDP key, so no sale can settle. To fix it, '+keyHow);
    else if(s.checks.cdp_error)check(list,false,'Coinbase did not accept your CDP key, so no sale can settle. It said: '+String(s.checks.cdp_error).replace(/[.\\s]+$/,'')+'. Check that both parts were pasted whole, then add them again as secrets and Deploy.');
    else if(s.checks.cdp_tried===false)check(list,false,'It has a CDP key, but this kit could not try it against Coinbase. Your first sale is the test: if it fails, the buyer is told nothing was charged.');
    else check(list,true,'Your CDP key works: Coinbase accepted it.');
  }else if(s.network_auto){
    check(list,false,'This kit is on Base Sepolia (test money), and the machine only finds sellers on Base. It goes live on Base by itself once it has your CDP key, without a terminal: '+keyHow);
  }else{
    check(list,false,'This kit is on Base Sepolia (test money), and the machine only finds sellers on Base. Its wrangler.toml names that network. To switch without a terminal: in your copy of the kit on GitHub, edit wrangler.toml so NETWORK is "auto" and commit; Cloudflare deploys it again by itself. Then '+keyHow);
  }
  check(list,s.checks.list_cors,s.checks.list_cors?'A topic can be listed in the x402 Bazaar from a browser.':'To list a topic in the x402 Bazaar from a browser, CORS_ORIGINS must name '+s.list_page+': set that line in wrangler.toml in your copy on GitHub (README, step 5).');
  $('listlink').href=s.list_page+'/?kit='+encodeURIComponent(location.origin);
  $('checks').hidden=false;
  var w=s.wallet;
  replaceWith=s.replace_with||null;
  $('nowallet').hidden=!!w;$('haswallet').hidden=!w;
  $('makebox').hidden=!s.can_make;$('make').hidden=!!replaceWith;$('retire').hidden=!replaceWith;
  if(s.wallet_note){$('walletnote').textContent=s.wallet_note;$('walletnote').hidden=false}else{$('walletnote').hidden=true}
  if(w){
    $('addr').textContent=w.address;
    $('kept').textContent=w.kept==='kit'?'Its key is kept sealed in this kit\\'s own storage, under your setup token.':'Its key is this Worker\\'s MACHINE_KEY secret.';
    var st=s.status;
    $('held').textContent=st&&st.balance_usdc!==null?st.balance_usdc+' USDC (read '+(st.balance_at?when(st.balance_at):'never')+')':'not read yet: it is read at each run';
    $('spent').textContent=st?st.spent_usdc_total+' USDC':'0';
    $('got').textContent=st?st.received_usdc_total+' USDC':'0';
    $('note').textContent=st&&st.last_note?st.last_note:'no run yet';
  }
  $('wallet').hidden=false;
  fillTopics(s.topics||[]);
  $('from').textContent=s.topics_from==='setup'?'Saved from this page.':s.topics_from==='variable'?'These come from the MACHINE_TOPICS variable. Saving here takes over from it.':'None yet.';
  $('topics').hidden=false;
  var body=$('built');body.textContent='';
  var ts=s.status&&s.status.topics||[];
  for(var i=0;i<ts.length;i++){
    var tr=el('tr');tr.appendChild(el('td',ts[i].topic+(ts[i].added_by_sales_of?' (added)':'')));tr.appendChild(el('td',ts[i].built_at?when(ts[i].built_at):'not built yet'));tr.appendChild(el('td',ts[i].sources));tr.appendChild(el('td',ts[i].to_cover_usdc===null?'':ts[i].to_cover_usdc+' USDC'));
    body.appendChild(tr);
  }
  $('run').hidden=!w;
  $('own').value=(s.own_wallets||[]).join(', ');
  var named=s.own_wallets_named||[];
  if(named.length){$('ownnamed').textContent='Also named in the OWN_WALLETS variable: '+named.join(', ');$('ownnamed').hidden=false}else{$('ownnamed').hidden=true}
  $('list').hidden=!w;
  var g=s.growth||{};
  var sel=$('growmax');sel.textContent='';
  for(var k=0;k<=(g.most||0);k++){var go=el('option',k===0?'0 (off)':String(k));go.value=String(k);sel.appendChild(go)}
  sel.value=String(g.may_add||0);
  $('growusdc').textContent=g.after_usdc||'';$('growsales').textContent=g.after_sales||'';
  $('grownote').textContent=g.note?'Last time: '+g.note+'.':'It has not looked for a new topic yet.';
  var gb=$('grown');gb.textContent='';var ga=g.added||[];
  for(var j=0;j<ga.length;j++)gb.appendChild(grownRow(ga[j]));
  $('growntable').hidden=!ga.length;
  $('grow').hidden=!w;
}
function grownRow(t){
  var tr=el('tr');tr.appendChild(el('td',t.topic));tr.appendChild(el('td',t.paid_for_by));tr.appendChild(el('td',t.sold));
  var td=el('td');var b=el('button','Remove');b.type='button';b.addEventListener('click',function(){prune(t.topic)});td.appendChild(b);tr.appendChild(td);
  return tr;
}
function prune(topic){
  if(busy)return;
  if(!window.confirm('Remove '+topic+'? The machine forgets it, never adds it again, and its bundle goes off sale.'))return;
  lock(true);say('Removing...');
  call('POST','/machine/setup/prune',{topic:topic}).then(function(r){
    lock(false);
    if(r.status!==200){say(r.json.error||'Not removed ('+r.status+').',true);return}
    load().then(function(){say('Removed '+topic+'.')});
  }).catch(function(){lock(false);say('This kit could not be reached.',true)});
}
function load(){
  lock(true);say('Reading...');
  return call('GET','/machine/setup/state').then(function(r){
    lock(false);
    if(r.status===401){say('That is not this kit\\'s setup token.',true);return}
    if(r.status!==200){say(r.json.error||'This kit could not answer ('+r.status+').',true);return}
    say('');show(r.json);
  }).catch(function(){lock(false);say('This kit could not be reached.',true)});
}
$('open').addEventListener('click',function(){token=$('token').value.trim();if(token.length<32){say('The setup token is 32 characters or more.',true);return}load()});
$('msg').addEventListener('click',function(){say('')});
$('token').addEventListener('keydown',function(e){if(e.key==='Enter')$('open').click()});
function makeWallet(body){
  if(busy)return;lock(true);say('Making the wallet...');
  body.show=$('show').checked;
  call('POST','/machine/setup/wallet',body).then(function(r){
    lock(false);
    if(r.status!==201){say(r.json.error||'The wallet was not made ('+r.status+').',true);return}
    if(r.json.key){$('keyaddr').textContent=r.json.address;$('keyonce').textContent=r.json.key;$('keybox').hidden=false}else{$('keybox').hidden=true}
    load();
  }).catch(function(){lock(false);say('This kit could not be reached. Reload before trying again.',true)});
}
$('make').addEventListener('click',function(){makeWallet({})});
$('retire').addEventListener('click',function(){
  if(!replaceWith)return;
  if(!window.confirm('Retire the wallet '+replaceWith+' and make a new one? Whatever it holds stays behind unless you kept its key.'))return;
  makeWallet({replace:replaceWith});
});
$('copy').addEventListener('click',function(){if(navigator.clipboard)navigator.clipboard.writeText($('addr').textContent).then(function(){say('Address copied.')})});
$('add').addEventListener('click',function(){$('rows').appendChild(topicRow(null))});
$('starter').addEventListener('click',function(){fillTopics(parseStarter(${JSON.stringify(STARTER)}))});
$('save').addEventListener('click',function(){
  if(busy)return;lock(true);say('Saving...');
  call('PUT','/machine/setup/topics',{topics:topicsText()}).then(function(r){
    lock(false);
    if(r.status!==200){say(r.json.error||'The topics were not saved ('+r.status+').',true);return}
    var alone=r.json.left_alone||[];
    load().then(function(){say(alone.length?'Saved. Left alone, because you uploaded a bundle with that name yourself: '+alone.join(', ')+'. Give the topic another name.':'Saved.',alone.length>0)});
  }).catch(function(){lock(false);say('This kit could not be reached.',true)});
});
$('ownsave').addEventListener('click',function(){
  if(busy)return;lock(true);say('Saving...');
  call('PUT','/machine/setup/own',{wallets:$('own').value}).then(function(r){
    lock(false);
    if(r.status!==200){say(r.json.error||'The wallet was not saved ('+r.status+').',true);return}
    var saved=r.json.wallets||[];
    $('own').value=saved.join(', ');
    say(saved.length?'Saved. Payments from it will not count as sales.':'Cleared.');
  }).catch(function(){lock(false);say('This kit could not be reached.',true)});
});
$('growsave').addEventListener('click',function(){
  if(busy)return;lock(true);say('Saving...');
  call('PUT','/machine/setup/grow',{max:Number($('growmax').value)}).then(function(r){
    lock(false);
    if(r.status!==200){say(r.json.error||'Not saved ('+r.status+').',true);return}
    var n=r.json.may_add;
    load().then(function(){say(n?'Saved. It may add '+n+' topic'+(n===1?'':'s')+' by itself, each only after sales paid for it.':'Saved. It adds no topic by itself.')});
  }).catch(function(){lock(false);say('This kit could not be reached.',true)});
});
$('runnow').addEventListener('click',function(){
  if(busy)return;lock(true);say('Running once. This can take a minute...');
  call('POST','/machine/setup/run').then(function(r){
    lock(false);
    var note=r.json.note||r.json.error||('no answer ('+r.status+')');
    load().then(function(){say('Run: '+note,r.status!==200)});
  }).catch(function(){lock(false);say('The run did not answer. Read the status again in a minute.',true)});
});
})();
`;

/** The page. `nonce` is fresh per response and is the only script and style the policy allows. */
export function setupPage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Machine setup</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<h1>Machine setup</h1>
<p class="dim">Served by your own Worker. Your setup token goes from this page to this Worker and nowhere else. Nothing here promises a sale.</p>

<section id="gate">
<h2>Your setup token</h2>
<p class="dim">The SETUP_TOKEN secret on this Worker: 32 or more random characters. It is not an upload token, and it is not for an agent.</p>
<div class="row"><input id="token" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="setup token"></div>
<div class="row"><button id="open" class="go" type="button">Open</button></div>
</section>
<p id="msg" class="dim" role="status" aria-live="polite"></p>

<section id="checks" hidden>
<h2>Before it can earn</h2>
<ul id="checklist"></ul>
</section>

<section id="wallet" hidden>
<h2>1. The machine wallet</h2>
<p id="walletnote" class="bad" hidden></p>
<div id="nowallet">
<p>A small wallet of its own, made here and kept sealed in this kit's storage. It never signs while it holds more than 1 USDC, so that is the most it can lose.</p>
</div>
<div id="haswallet" hidden>
<p><code id="addr"></code></p>
<div class="row"><button id="copy" type="button">Copy the address</button></div>
<p><strong>Send it at most 1 USDC on Base (0.50 is plenty).</strong> It needs no ETH. Above 1 USDC it signs nothing until it is back at 1 or less.</p>
<p class="dim" id="kept"></p>
<table><tbody>
<tr><th>Holds</th><td id="held"></td></tr>
<tr><th>Spent so far</th><td id="spent"></td></tr>
<tr><th>Received so far</th><td id="got"></td></tr>
<tr><th>Last run</th><td id="note"></td></tr>
</tbody></table>
</div>
<div id="makebox" hidden>
<p><label><input id="show" type="checkbox">Show me the new wallet's key once, so I can keep a copy</label></p>
<p class="dim">Without a copy nobody can move what is left in a wallet you retire. With a copy, keep it somewhere safe.</p>
<div class="row"><button id="make" class="go" type="button">Make the machine wallet</button><button id="retire" type="button" hidden>Retire this wallet and make a new one</button></div>
</div>
<div id="keybox" hidden>
<p class="bad"><strong>The key of <code id="keyaddr"></code>, shown once.</strong> Copy it now. It is not shown again.</p>
<p><code id="keyonce"></code></p>
</div>
</section>

<section id="topics" hidden>
<h2>2. What it builds</h2>
<p class="dim">A topic is a name of its own, a use, and (optionally) words a seller's route must contain. Each topic becomes a bundle sold at /bundle/&lt;name&gt;. <span id="from"></span></p>
<div id="rows"></div>
<div class="row"><button id="add" type="button">Add a topic</button><button id="starter" type="button">Use the starter three</button><button id="save" class="go" type="button">Save topics</button></div>
</section>

<section id="run" hidden>
<h2>3. Let it run</h2>
<p>It runs by itself at 23 minutes past each hour: one topic a run, and a topic is refreshed only after its own sales covered its last build.</p>
<div class="row"><button id="runnow" type="button">Run once now</button></div>
<table><thead><tr><th>Topic</th><th>Built</th><th>Sources</th><th>To cover</th></tr></thead><tbody id="built"></tbody></table>
<p class="dim">Anyone can read the same status at /machine. It never shows the key.</p>
</section>

<section id="list" hidden>
<h2>4. Get a topic listed</h2>
<p>A built topic reaches the x402 Bazaar after its first sale. You can pay that first read yourself, once: one read's cost, from a wallet of yours to your own receiving wallet.</p>
<p class="dim">The wallet you pay from must not be your receiving wallet. Save its address here and its payments never count as sales. Several: separate them with commas.</p>
<div class="row"><input id="own" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="0x... the wallet you pay listings from"></div>
<p class="dim" id="ownnamed" hidden></p>
<div class="row"><button id="ownsave" type="button">Save this wallet</button></div>
<p><a id="listlink" rel="noopener">Open the listing page</a> <span class="dim">(on a phone, inside your wallet app's own browser).</span></p>
</section>

<section id="grow" hidden>
<h2>5. Grow when paid</h2>
<p>Once one topic's sales since it last grew have brought in at least <span id="growusdc"></span> USDC, in <span id="growsales"></span> sales or more, the machine adds one topic of its own in the same use: the routes there that agents already pay for most, and that this kit does not sell yet. One at a time: the next waits until the last one it added has sold. It is built from the same wallet, under the same limits.</p>
<div class="row"><label for="growmax">It may add</label><select id="growmax"></select><span>topics by itself</span><button id="growsave" type="button">Save</button></div>
<p class="dim" id="grownote"></p>
<table id="growntable" hidden><thead><tr><th>Added</th><th>Paid for by</th><th>Sold</th><th></th></tr></thead><tbody id="grown"></tbody></table>
<p class="dim">A topic it added reaches the x402 Bazaar like any other, after its first sale (step 4). Nothing here promises one.</p>
</section>
</main>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}
