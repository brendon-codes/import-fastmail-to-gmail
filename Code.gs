// build.cjs supplies optional restrictions. The source also runs directly in Apps Script.
const SETTINGS = typeof IMPORT_SETTINGS === 'undefined' ? {} : IMPORT_SETTINGS;
const ARCHIVE_LABEL = 'Fastmail Archive';

function checkUser_() {
  const mailbox = Session.getEffectiveUser().getEmail();
  const active = Session.getActiveUser().getEmail();
  if (!mailbox || !active || active.toLowerCase() !== mailbox.toLowerCase()) {
    throw new Error('Sign in with the Google account that deployed this importer.');
  }
  if (SETTINGS.GMAIL_MAILBOX && mailbox.toLowerCase() !== SETTINGS.GMAIL_MAILBOX.toLowerCase()) {
    throw new Error('This Google account does not match the configured destination mailbox.');
  }
  return mailbox;
}

function doGet() {
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  const page = HtmlService.createTemplate(IMPORT_PAGE);
  page.mailbox = checkUser_();
  return page.evaluate().setTitle('Fastmail archive import');
}

function folder_(name) {
  // The date separates the source account from the folder. Both can contain underscores.
  const match = typeof name === 'string' && /^([^/\\\x00-\x1f]+?)_\d{4}-[a-z]{3}-\d{2}_([^/\\\x00-\x1f]+)_[a-z0-9]+(?: \(\d+\))?\.zip$/i.exec(name);
  const folder = match && match[2].trim();
  if (!folder || folder === '.' || folder === '..') throw new Error('Unrecognized Fastmail ZIP: ' + name);
  if (SETTINGS.FASTMAIL_ZIP_PREFIX && match[1].toLowerCase() !== SETTINGS.FASTMAIL_ZIP_PREFIX.toLowerCase()) {
    throw new Error('ZIP does not match the configured Fastmail account prefix.');
  }
  const archive = /^Archive(?:_(\d{4}))?$/i.exec(folder);
  if (archive) return archive[1] ? ARCHIVE_LABEL + '/' + archive[1] : ARCHIVE_LABEL;
  if (/^Sent(?:[ _]Items)?$/i.test(folder)) return 'SENT';
  if (/^(Inbox|Trash)$/i.test(folder)) return folder.toUpperCase();
  return folder;
}
function key_(a) { folder_(a.name); if (!/^[a-f0-9]{64}$/.test(a.digest) || !Number.isSafeInteger(a.count) || a.count < 1) throw new Error('Invalid archive manifest'); return 'zip:' + a.digest; }
function status(a) { checkUser_(); return JSON.parse(PropertiesService.getUserProperties().getProperty(key_(a)) || '{"next":0,"added":0,"existing":0,"failed":0}'); }
function labelId_(folder) {
  if (['INBOX','SENT','TRASH'].includes(folder)) return folder;
  const labels = Gmail.Users.Labels.list('me').labels || [];
  // A custom folder matching another system label must not change the message's state.
  if (labels.some(x => x.type === 'system' && x.name.toLowerCase() === folder.toLowerCase())) {
    folder = 'Fastmail ' + folder;
  }
  let id; let path = '';
  for (const part of folder.split('/')) {
    path = path ? path + '/' + part : part;
    const known = labels.find(x => x.name.toLowerCase() === path.toLowerCase());
    id = known ? known.id : Gmail.Users.Labels.create({name:path}, 'me').id;
  }
  return id;
}
function cleanId_(value) { return /^[^\s<>"{}\\]{1,400}$/.test(value || '') ? value : ''; }
function findExisting_(items) {
  const ids = [...new Set(items.map(x=>cleanId_(x.mid)).filter(Boolean))]; const found = Object.create(null);
  if (!ids.length) return found;
  let token;
  do { const options={q:'{'+ids.map(x=>'rfc822msgid:'+x).join(' ')+'}',includeSpamTrash:true,maxResults:100};if(token)options.pageToken=token;const res=Gmail.Users.Messages.list('me',options);
    for(const row of res.messages||[]) {const m=Gmail.Users.Messages.get('me',row.id,{format:'metadata',metadataHeaders:['Message-ID']});const h=(m.payload.headers||[]).find(x=>x.name.toLowerCase()==='message-id'); if(h){const id=h.value.trim().replace(/^<|>$/g,'');if(ids.includes(id))found[id]=m;}}
    token=res.nextPageToken;
  } while(token);return found;
}
// Each non-final Gmail upload chunk must be a multiple of 256 KiB.
const CHUNK_BYTES = 3 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 150 * 1024 * 1024;

function withArchive_(a, offset, work) {
  checkUser_();
  const lock = LockService.getUserLock();
  lock.waitLock(25000);
  try {
    const key = key_(a), props = PropertiesService.getUserProperties(), s = status(a);
    if (offset !== s.next) return s; // A previous request may already have committed.
    if (offset >= a.count) throw new Error('Invalid archive offset');
    function advance(outcome) {
      s[outcome]++;
      s.next++;
      props.setProperty(key, JSON.stringify(s));
      return s;
    }
    return work(s, props, advance);
  } finally {
    lock.releaseLock();
  }
}

function applyLabel_(existing, label) {
  const current = existing.labelIds || [];
  if (current.includes(label)) return;
  const target = label === 'SENT' ? labelId_('Fastmail Sent') : label;
  if (!current.includes(target)) {
    Gmail.Users.Messages.modify({addLabelIds:[target]}, 'me', existing.id);
    existing.labelIds = current.concat(target);
  }
}

function recordRejection_(props, a, index, item, error) {
  const reason = String(error.message || error);
  if (!/expected a single 'from' header|invalid argument|invalidArgument|virus|invalid attachment|attachment problem|header.{0,70}(exceed|limit)|message too large|invalid RFC/i.test(reason)) throw error;
  props.setProperty('error:' + a.digest + ':' + index, JSON.stringify({
    file: a.name, index, entry: item.entry, reason: reason.slice(0, 450)
  }));
}

function importBatch(a, offset, items) {
  return withArchive_(a, offset, (s, props, advance) => {
    if (!Array.isArray(items) || !items.length || items.length > 20 || offset + items.length > a.count) throw new Error('Invalid batch');
    const label = labelId_(folder_(a.name)), found = findExisting_(items);
    for (const item of items) {
      const mid = cleanId_(item.mid), existing = mid && found[mid];
      if (existing) {
        applyLabel_(existing, label);
        advance('existing');
        continue;
      }
      try {
        const message = {raw:item.raw, labelIds:[label]};
        const saved = label === 'SENT'
          ? Gmail.Users.Messages.insert(message, 'me', null, {internalDateSource:'dateHeader'})
          : Gmail.Users.Messages['import'](message, 'me', null, {internalDateSource:'dateHeader',neverMarkSpam:true,processForCalendar:false});
        if (!saved.id) throw new Error('Missing Gmail confirmation');
        if (mid) found[mid] = {id:saved.id, labelIds:saved.labelIds || [label]};
      } catch (error) {
        recordRejection_(props, a, s.next, item, error);
        advance('failed');
        continue;
      }
      advance('added');
    }
    return s;
  });
}

function header_(response, name) {
  const headers = response.getHeaders();
  const key = Object.keys(headers).find(k => k.toLowerCase() === name);
  return key ? String(headers[key]) : '';
}

// The OAuth token and resumable session URL never leave Apps Script.
function gmailUpload_(url, method, headers, contentType, payload) {
  if (!/^https:\/\/(?:gmail|www)\.googleapis\.com\/upload\/gmail\/v1\/users\/[^/?]+\/messages(?:\/import)?\?/.test(url)) {
    throw new Error('Unexpected Gmail upload address');
  }
  headers.Authorization = 'Bearer ' + ScriptApp.getOAuthToken();
  let response;
  try {
    response = UrlFetchApp.fetch(url, {
      method, headers, contentType, payload, muteHttpExceptions:true, followRedirects:false, escaping:false
    });
  } catch (error) {
    // UrlFetch errors may include the private session URL.
    const detail = String(error.message || error).replace(/https?:\/\/\S+/gi, '[Gmail]').slice(0, 200);
    if (/timeout|timed out|socket|connection|unavailable|network|address unreachable/i.test(detail)) {
      throw new Error('NetworkError contacting Gmail. ' + detail);
    }
    throw new Error('Gmail upload failed. ' + detail);
  }
  const code = response.getResponseCode();
  if (code === 200 || code === 201 || (method === 'put' && [308,404,410].includes(code))) return response;
  if (code === 413) throw new Error('Message too large for Gmail');
  let reason = '';
  try { reason = JSON.parse(response.getContentText()).error.message || ''; } catch (_) {}
  throw new Error('Gmail upload HTTP ' + code + ' ' + reason.slice(0, 250));
}

function beginUpload_(label, size) {
  const sent = label === 'SENT';
  const url = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages' +
    (sent ? '' : '/import') + '?uploadType=resumable&internalDateSource=dateHeader' +
    (sent ? '' : '&neverMarkSpam=true&processForCalendar=false');
  const response = gmailUpload_(url, 'post', {
    'X-Upload-Content-Type':'message/rfc822', 'X-Upload-Content-Length':String(size)
  }, 'application/json', JSON.stringify({labelIds:[label]}));
  const location = header_(response, 'location');
  if (!location) throw new Error('Gmail did not return an upload session');
  return location;
}

// A null start opens a session or queries Gmail after a lost response or page reload.
function importChunk(a, offset, item, start, raw) {
  return withArchive_(a, offset, (s, props, advance) => {
    const {entry, mid, size} = item;
    if (typeof entry !== 'string' || !Number.isSafeInteger(size) || size < 1) throw new Error('Invalid upload metadata');
    const key = 'upload:' + a.digest;
    let session = JSON.parse(props.getProperty(key) || 'null');
    if (session && session.offset !== offset) session = null;
    if (session && (session.mid !== mid || session.size !== size || session.entry !== entry)) {
      throw new Error('Upload does not match the message in progress');
    }
    function finish(outcome) {
      const progress = advance(outcome);
      props.deleteProperty(key);
      return progress;
    }
    if (!session) {
      if (start !== null) return {restart:true};
      const existing = findExisting_([item])[cleanId_(mid)];
      if (existing) {
        applyLabel_(existing, labelId_(folder_(a.name)));
        return finish('existing');
      }
      if (size > MAX_MESSAGE_BYTES) {
        recordRejection_(props, a, offset, item, new Error('Message too large for Gmail (' + size + ' bytes)'));
        return finish('failed');
      }
      const url = beginUpload_(labelId_(folder_(a.name)), size);
      session = {offset, mid, entry, size, url, uploaded:0};
      props.setProperty(key, JSON.stringify(session));
      return {uploaded:0};
    }

    let bytes = [], range = 'bytes */' + size;
    if (start !== null) {
      if (start !== session.uploaded) return {uploaded:session.uploaded};
      bytes = Utilities.base64Decode(raw);
      if (bytes.length !== Math.min(CHUNK_BYTES, size - start)) throw new Error('Incorrect chunk size');
      range = 'bytes ' + start + '-' + (start + bytes.length - 1) + '/' + size;
    }
    let response;
    try {
      response = gmailUpload_(session.url, 'put', {'Content-Range':range}, 'message/rfc822', bytes);
    } catch (error) {
      // A rejected status check says nothing about the message itself.
      if (start === null && /^Gmail upload HTTP 400\b/.test(error.message) && cleanId_(mid)) {
        props.deleteProperty(key);
        return {restart:true}; // Recheck Message-ID before uploading again.
      }
      if (start === null || !/^Gmail upload HTTP 400 |^Message too large/.test(error.message)) throw error;
      recordRejection_(props, a, offset, item, error);
      return finish('failed');
    }
    const code = response.getResponseCode();
    if (code === 404 || code === 410) {
      props.deleteProperty(key);
      return {restart:true}; // Recheck Message-ID before opening a replacement session.
    }
    if (code === 308) {
      const range = header_(response, 'range');
      const match = /^(?:bytes=)?0-(\d+)$/i.exec(range);
      const uploaded = match ? Number(match[1]) + 1 : 0;
      if ((range && !match) || uploaded >= size || uploaded < session.uploaded) throw new Error('Invalid Gmail upload range');
      if (start !== null && uploaded === start) throw new Error('NetworkError: Gmail confirmed no new bytes');
      session.uploaded = uploaded;
      props.setProperty(key, JSON.stringify(session));
      return {uploaded};
    }
    if (!JSON.parse(response.getContentText()).id) throw new Error('Missing Gmail confirmation');
    return finish('added');
  });
}

function errors() { checkUser_(); const p=PropertiesService.getUserProperties().getProperties();return Object.keys(p).filter(k=>k.startsWith('error:')).map(k=>JSON.parse(p[k])); }

function prepareArchiveLabels() {
  checkUser_();
  const id = labelId_(ARCHIVE_LABEL);
  const verified = Gmail.Users.Labels.get('me', id);
  if (verified.name.toLowerCase() !== ARCHIVE_LABEL.toLowerCase()) throw new Error('Unexpected destination label: '+verified.name);
  console.log('Verified Gmail label: '+verified.name+'; messages: '+(verified.messagesTotal||0));
}

const IMPORT_PAGE = String.raw`<!doctype html><html><head><base target="_top"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{max-width:900px;margin:42px auto;padding:0 24px;color:#172c3d;font:16px/1.5 system-ui,sans-serif}h1{font-size:30px}button,input{font:inherit}button{padding:7px 14px;margin:8px 8px 8px 0}progress{width:100%;height:18px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.5 monospace}</style></head><body><h1>Fastmail archive import</h1><p>Choose Fastmail ZIP files to import into <strong><?= mailbox ?></strong>. Keep this tab open. Large emails upload in chunks. Temporary connection errors retry automatically. To resume, select the same ZIPs again.</p><input type="file" multiple accept=".zip" id="files"><p><button id="go">Start or resume import</button><button id="stop" disabled>Pause</button><button id="errors">Show failed messages</button></p><progress id="meter" value="0" max="1"></progress><pre id="live" role="status"></pre><pre id="results"></pre><script>
const CHUNK_BYTES = ${CHUNK_BYTES}, MAX_MESSAGE_BYTES = ${MAX_MESSAGE_BYTES};
const $=id=>document.getElementById(id); let paused=false;
function call(name,...args){return new Promise((ok,no)=>google.script.run.withSuccessHandler(ok).withFailureHandler(e=>no(new Error(e.message||String(e))))[name](...args));}
function isTransient(error) {
  const detail = String(error.message || error).split(/<!doctype|<html/i)[0];
  return /\bNetworkError\b|connection failure|failed to fetch|\b(?:HTTP(?: status)?|response code|returned code)\s*[:=]?\s*(?:0|408|429|500|502|503|504)\b|lock timeout|timed out waiting for (?:the )?lock|service invoked too many times in a short time/i.test(detail);
}
async function waitToRetry(seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (!paused && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(500, deadline - Date.now())));
  }
}
async function retry(error, attempts, progress) {
  const detail = String(error.message || error).split(/<!doctype|<html/i)[0].slice(0, 220);
  if (!isTransient(error) || attempts >= 6) throw new Error(progress + '\n' + detail);
  const seconds = Math.min(2 ** (attempts + 1), 60);
  $('live').textContent = progress + '\n' + detail + '\nRetrying in ' + seconds + ' seconds. You can pause at any time.';
  await waitToRetry(seconds);
}

async function callWithRecovery(name, archive, ...args) {
  let attempts = 0;
  while (!paused) {
    try {
      return await call(name, archive, ...args);
    } catch (error) {
      const progress = name === 'importBatch' ? ' (last confirmed: ' + args[0] + '/' + archive.count + ')' : '';
      await retry(error, attempts++, archive.name + progress);
    }
  }
  throw new Error('Paused by user');
}
const read=async(f,pos,n)=>new Uint8Array(await f.slice(pos,pos+n).arrayBuffer());const dv=b=>new DataView(b.buffer,b.byteOffset,b.byteLength);
const text=new TextDecoder(); const hex=b=>[...new Uint8Array(b)].map(v=>v.toString(16).padStart(2,'0')).join('');
function safe64(view,pos){const n=view.getBigUint64(pos,true);if(n>BigInt(Number.MAX_SAFE_INTEGER))throw Error('ZIP offset exceeds the supported file size');return Number(n);}
async function entries(f){
 const tailStart=Math.max(0,f.size-65557);const tail=await read(f,tailStart,65557);const t=dv(tail);let pos=tail.length-22;
 while(pos>=0&&(t.getUint32(pos,true)!==0x06054b50||pos+22+t.getUint16(pos+20,true)!==tail.length))pos--;if(pos<0)throw Error('Incomplete ZIP: '+f.name);
 let size=t.getUint32(pos+12,true),start=t.getUint32(pos+16,true),count=t.getUint16(pos+10,true);
 if(size===0xffffffff||start===0xffffffff||count===0xffff){const at=tailStart+pos-20;if(at<0)throw Error('Missing ZIP64 locator');const loc=dv(await read(f,at,20));if(loc.getUint32(0,true)!==0x07064b50||loc.getUint32(4,true)!==0||loc.getUint32(16,true)!==1)throw Error('Unsupported multi-part ZIP64 archive');const p=safe64(loc,8);if(p+56>at)throw Error('Invalid ZIP64 offset');const end=dv(await read(f,p,56));if(end.getUint32(0,true)!==0x06064b50||end.getUint32(16,true)!==0||end.getUint32(20,true)!==0)throw Error('Invalid ZIP64 end record');count=safe64(end,32);size=safe64(end,40);start=safe64(end,48);}
 if(start+size>f.size)throw Error('Incomplete ZIP directory: '+f.name);
 const b=await read(f,start,size),v=dv(b),rows=[];let p=0,seen=0;
 while(p<b.length){if(p+46>b.length||v.getUint32(p,true)!==0x02014b50)throw Error('Invalid ZIP directory');const nl=v.getUint16(p+28,true),xl=v.getUint16(p+30,true),cl=v.getUint16(p+32,true),end=p+46+nl+xl+cl;if(end>b.length)throw Error('Truncated ZIP entry');const name=text.decode(b.slice(p+46,p+46+nl));let bytes=v.getUint32(p+24,true),compressed=v.getUint32(p+20,true),offset=v.getUint32(p+42,true);
 if([bytes,compressed,offset].includes(0xffffffff)){let q=p+46+nl,last=q+xl,found=false;while(q+4<=last){let tag=v.getUint16(q,true),len=v.getUint16(q+2,true);q+=4;if(q+len>last)throw Error('Truncated ZIP extra field');if(tag===1){let k=q;function next(){if(k+8>q+len)throw Error('Truncated ZIP64 entry');const n=safe64(v,k);k+=8;return n;}if(bytes===0xffffffff)bytes=next();if(compressed===0xffffffff)compressed=next();if(offset===0xffffffff)offset=next();found=true;break;}q+=len;}if(!found)throw Error('Missing ZIP64 entry');}
 if(/\.eml$/i.test(name))rows.push({name,crc:v.getUint32(p+16,true),method:v.getUint16(p+10,true),compressed,size:bytes,offset});p=end;seen++;}
 if(seen!==count)throw Error('Incomplete ZIP entry list');return {a:{name:f.name,count:rows.length,digest:hex(await crypto.subtle.digest('SHA-256',b))},rows};}
const crcTable=Uint32Array.from({length:256},(_,i)=>{let c=i;for(let j=0;j<8;j++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
async function message(f,e){const head=await read(f,e.offset,30),v=dv(head);if(v.getUint32(0,true)!==0x04034b50)throw Error('Invalid message offset');const begin=e.offset+30+v.getUint16(26,true)+v.getUint16(28,true);let stream=f.slice(begin,begin+e.compressed).stream();if(e.method===8)stream=stream.pipeThrough(new DecompressionStream('deflate-raw'));else if(e.method!==0)throw Error('Unsupported ZIP compression');let b=new Uint8Array(await new Response(stream).arrayBuffer());let c=0xffffffff;for(const x of b)c=crcTable[(c^x)&255]^(c>>>8);if(b.length!==e.size||((c^0xffffffff)>>>0)!==e.crc)throw Error('ZIP integrity check failed for '+e.name);
 const hdr=new TextDecoder('latin1').decode(b.subarray(0,Math.min(b.length,524288))).split(/\r?\n\r?\n/,1)[0].replace(/\r?\n[ \t]+/g,' ');let mid=(hdr.match(/^message-id:\s*<([^<>\s]+)>/im)||[])[1]||'';
 if(!mid&&!/^message-id:/im.test(hdr)){mid=hex(await crypto.subtle.digest('SHA-256',b))+'@fastmail-import.invalid';const prefix=new TextEncoder().encode('Message-ID: <'+mid+'>\r\n');const joined=new Uint8Array(prefix.length+b.length);joined.set(prefix);joined.set(b,prefix.length);b=joined;}
 return {mid, entry:e.name, bytes:b};
}

function base64(bytes) {
  const parts = [];
  for (let p = 0; p < bytes.length; p += 24576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(p, p + 24576))));
  }
  return parts.join('');
}

function describe(f,s,n){return f.name+'\n'+s.next+' / '+n+' processed. '+s.added+' imported, '+s.existing+' already present, '+s.failed+' failed.';}

async function uploadLarge(a, s, item, bytes) {
  let start = null, confirmed = 0, retries = 0, restarts = 0;
  const prefix = describe(a, s, a.count) + '\nMessage ' + (s.next + 1) + ' of ' + a.count;
  while (!paused) {
    const progress = prefix + ' • ' + (confirmed / 1048576).toFixed(1) + ' of ' + (item.size / 1048576).toFixed(1) + ' MiB uploaded';
    $('live').textContent = progress;
    const raw = start === null ? null : base64(bytes.subarray(start, start + CHUNK_BYTES));
    let result;
    try {
      result = await call('importChunk', a, s.next, item, start, raw);
    } catch (error) {
      await retry(error, retries++, progress);
      start = null; // Ask Gmail how much it received before sending more.
      continue;
    }
    if (result.next !== undefined) return result;
    if (result.restart) {
      if (++restarts > 2) throw new Error(prefix + ' could not keep a Gmail upload session open.');
      start = null;
      confirmed = 0;
      continue;
    }
    if (!Number.isSafeInteger(result.uploaded) || result.uploaded < confirmed || result.uploaded >= item.size) {
      throw new Error('Invalid upload progress');
    }
    if (result.uploaded > confirmed) retries = 0;
    start = confirmed = result.uploaded;
  }
  throw new Error('Paused by user');
}

async function importNext(f, a, rows, s) {
  const first = rows[s.next];
  if (first.size > MAX_MESSAGE_BYTES) {
    return uploadLarge(a, s, {entry:first.name, mid:'', size:first.size}, null);
  }
  if (first.size > CHUNK_BYTES) {
    const {entry, mid, bytes} = await message(f, first);
    return uploadLarge(a, s, {entry, mid, size:bytes.length}, bytes);
  }
  const batch = [];
  let total = 0;
  for (let i = s.next; i < rows.length && batch.length < 15; i++) {
    if (batch.length && total + rows[i].size > 1800000) break;
    const {entry, mid, bytes} = await message(f, rows[i]);
    const raw = base64(bytes).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    batch.push({entry, mid, raw});
    total += bytes.length;
  }
  return callWithRecovery('importBatch', a, s.next, batch);
}

$('go').onclick = async () => {
  const files = [...$('files').files];
  if (!files.length) {
    $('live').textContent = 'Choose one or more Fastmail ZIPs.';
    return;
  }
  paused = false;
  $('go').disabled = $('files').disabled = true;
  $('stop').disabled = false;
  $('results').textContent = '';
  try {
    for (const f of files) {
      const {a, rows} = await entries(f);
      let s = await callWithRecovery('status', a);
      $('meter').max = rows.length;
      while (s.next < rows.length && !paused) {
        $('meter').value = s.next;
        $('live').textContent = describe(f, s, rows.length);
        s = await importNext(f, a, rows, s);
      }
      $('meter').value = s.next;
      $('results').textContent += describe(f, s, rows.length) + '\n';
      if (paused) break;
    }
    $('live').textContent = paused ? 'Paused. Select Start or resume to continue.' : 'Finished processing selected archives. Review any failed messages.';
  } catch (e) {
    $('live').textContent = paused ? 'Paused. Select Start or resume to continue.' : 'Stopped. Progress is saved. ' + e.message;
  } finally {
    $('go').disabled = $('files').disabled = false;
    $('stop').disabled = true;
  }
};
$('stop').onclick=()=>{paused=true;$('stop').disabled=true;};$('errors').onclick=async()=>{try{const list=await call('errors');$('results').textContent=list.length?list.map(x=>x.file+' #'+(x.index+1)+' '+x.entry+' '+x.reason).join('\n'):'No failed messages recorded.';}catch(e){$('results').textContent=e.message;}};
</script></body></html>`;
