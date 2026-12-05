// Run with node --test importer.test.cjs (Node 22+). All Google services are local fakes.
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync, openAsBlob} = require('node:fs');
const {basename} = require('node:path');
const {createHash} = require('node:crypto');
const {build} = require('./build.cjs');
const source = readFileSync(__dirname + '/Code.gs', 'utf8');
const archive = {digest:'d'.repeat(64), name:'user_example_test_2024-Jan-01_Archive_2020_TEST.zip', count:2};

function importer({mailbox = 'owner@example.test', active = mailbox, code = source} = {}) {
  const store = new Map(), elements = {}, calls = [], labels = [];
  const properties = {
    getProperty:key => store.get(key),
    getProperties:() => Object.fromEntries(store),
    setProperty:(key, value) => store.set(key, value),
    deleteProperty:key => store.delete(key)
  };
  const api = {
    list:() => ({}),
    insert:() => ({id:'inserted'}),
    import:() => ({id:'imported'})
  };
  const services = {
    Session:{
      getEffectiveUser:() => ({getEmail:() => mailbox}),
      getActiveUser:() => ({getEmail:() => active})
    },
    HtmlService:{createTemplate:html => ({
      evaluate() { return {setTitle:() => html.replace('<?= mailbox ?>', this.mailbox)}; }
    })},
    PropertiesService:{getUserProperties:() => properties},
    LockService:{getUserLock:() => ({waitLock(){},releaseLock(){}})},
    Gmail:{Users:{Messages:api, Labels:{
      list:() => ({labels}),
      get:(_, id) => labels.find(x => x.id === id),
      create:({name}) => {
        const label = {name, id:'label:' + name, type:'user'};
        labels.push(label);
        return label;
      }
    }}},
    ScriptApp:{getOAuthToken:() => 'test-only', requireAllScopes(){}, AuthMode:{FULL:'FULL'}},
    Utilities:{base64Decode:raw => Buffer.from(raw, 'base64')},
    UrlFetchApp:{fetch:(url, request) => {
      calls.push({url, request});
      return env.fetch(url, request);
    }}
  };
  const server = new Function(...Object.keys(services), code +
    '\nreturn {doGet, folder_, prepareArchiveLabels, errors, importBatch, importChunk, status, IMPORT_PAGE, CHUNK_BYTES, MAX_MESSAGE_BYTES};')(...Object.values(services));
  const script = server.IMPORT_PAGE.split('<script>')[1].split('</script>')[0];
  const document = {getElementById:id => elements[id] ||= {}};
  const client = new Function('document','rpc',script + `
    waitToRetry = async () => {};
    call = rpc;
    return {entries, message, uploadLarge, importNext};
  `)(document, async (name,...args) => JSON.parse(JSON.stringify(server[name](...args))));
  const env = {store, api, calls, server, client, elements, labels, fetch:() => { throw Error('Unexpected request'); }};
  return env;
}

test('the private importer displays the deploying mailbox for different Google accounts', () => {
  for (const mailbox of ['owner@example.test', 'another+user@example.org']) {
    const {server} = importer({mailbox, active:mailbox.toUpperCase()});
    assert.ok(server.doGet().includes('<strong>' + mailbox + '</strong>'));
    assert.equal(server.status(archive).next, 0);
  }
});

test('unidentified or mismatched users cannot read progress or change mail', () => {
  for (const user of [{mailbox:''}, {active:''}, {active:'other@example.test'}]) {
    const {server, store, calls, labels} = importer(user);
    for (const run of [server.doGet, server.errors, server.prepareArchiveLabels,
      () => server.status(archive), () => server.importBatch(archive, 0, [{raw:'mail'}]),
      () => server.importChunk(archive, 0, item, null, null)]) {
      assert.throws(run, /Sign in/);
    }
    assert.equal(store.size + calls.length + labels.length, 0);
  }
});

test('the example settings work as-is and keep deployments private', () => {
  const {code, manifest} = build(readFileSync(__dirname + '/.env.example', 'utf8'));
  assert.deepEqual(manifest.webapp, {access:'MYSELF', executeAs:'USER_DEPLOYING'});
  assert.equal(manifest.timeZone, 'Etc/UTC');
  assert.equal(importer({code}).server.status(archive).next, 0);
});

test('optional settings restrict both mailboxes and omit unrelated variables', () => {
  const {code, manifest} = build('GMAIL_MAILBOX=OWNER@example.test\nFASTMAIL_ZIP_PREFIX=user_example_test\nTIME_ZONE=Europe/Paris\nOTHER=unrelated');
  assert.equal(manifest.timeZone, 'Europe/Paris');
  assert.ok(!code.includes('unrelated'));
  const {server} = importer({code});
  assert.equal(server.status(archive).next, 0);
  assert.throws(() => server.status({...archive, name:'other_user_example_test_2024-Jan-01_INBOX_ABCD.zip'}), /prefix/);
  const other = importer({code, mailbox:'other@example.test'});
  assert.throws(() => other.server.doGet(), /destination mailbox/);
  assert.throws(() => other.server.importBatch(archive, 0, [{raw:'mail'}]), /destination mailbox/);
});

test('different account prefixes and folder names map to the intended Gmail labels', () => {
  const {server} = importer();
  assert.equal(server.folder_(archive.name), 'Fastmail Archive/2020');
  for (const [folder, label] of [
    ['Archive', 'Fastmail Archive'], ['Archive_1998', 'Fastmail Archive/1998'],
    ['Inbox', 'INBOX'], ['Sent_Items', 'SENT'], ['Sent', 'SENT'], ['Trash', 'TRASH'],
    ['Project_Notes', 'Project_Notes'], ['Café receipts', 'Café receipts']
  ]) {
    assert.equal(server.folder_('first_last+mail_example_org_2025-Mar-03_' + folder + '_A1b2 (1).ZIP'), label);
  }
  for (const name of ['unrelated.zip', 'user_2025-Mar-03__ABCD.zip', 'user_2025-Mar-03_../Inbox_ABCD.zip',
    'user_2025-Mar-03_Inbox_ABCD.eml', 'user_2025-Mar-03_Trash.zip']) {
    assert.throws(() => server.status({...archive, name}), /Unrecognized Fastmail ZIP/);
  }
});

test('label preparation creates only the parent and import adds the actual year', () => {
  const {server, labels} = importer();
  server.prepareArchiveLabels();
  assert.deepEqual(labels.map(x => x.name), ['Fastmail Archive']);
  server.importBatch(archive, 0, [{raw:'mail'}]);
  assert.deepEqual(labels.map(x => x.name), ['Fastmail Archive', 'Fastmail Archive/2020']);
});

test('a custom folder cannot accidentally apply another Gmail system label', () => {
  const {server, labels, api} = importer();
  labels.push({type:'system', name:'SPAM', id:'SPAM'});
  api.import = (message, user) => {
    assert.equal(user, 'me');
    assert.deepEqual(message.labelIds, [labels[1].id]);
    return {id:'saved'};
  };
  const a = {...archive, name:'user_example_test_2024-Jan-01_Spam_TEST.zip'};
  assert.equal(server.importBatch(a, 0, [{raw:'mail'}]).added, 1);
  assert.equal(labels[1].name, 'Fastmail Spam');
});

const location = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/import?upload_id=test';
function response(code, headers = {}, content = {}) {
  return {getResponseCode:() => code, getHeaders:() => headers, getContentText:() => JSON.stringify(content)};
}
function simulateGmail(env, size, fault, folder = 'Fastmail Archive/2020') {
  const hash = createHash('sha256');
  let confirmed = 0;
  const stats = {chunks:0, probes:0, posts:0, hash};
  env.fetch = (url, request) => {
    assert.equal(request.headers.Authorization, 'Bearer test-only');
    assert.equal(request.followRedirects, false);
    if (request.method === 'post') {
      stats.posts++;
      assert.equal(+request.headers['X-Upload-Content-Length'], size);
      assert.equal(request.headers['X-Upload-Content-Type'], 'message/rfc822');
      const label = ['SENT', 'INBOX', 'TRASH'].includes(folder) ? folder : 'label:' + folder;
      assert.deepEqual(JSON.parse(request.payload), {labelIds:[label]});
      if (folder === 'SENT') {
        assert.match(url, /messages\?uploadType=resumable&internalDateSource=dateHeader$/);
      } else {
        assert.match(url, /messages\/import\?uploadType=resumable&internalDateSource=dateHeader&neverMarkSpam=true&processForCalendar=false/);
      }
      return response(200, {Location:location});
    }
    assert.equal(request.method, 'put');
    assert.equal(url, location);
    const range = request.headers['Content-Range'];
    if (request.payload.length === 0) {
      assert.equal(range, 'bytes */' + size);
      stats.probes++;
    } else {
      const length = Math.min(size - confirmed, env.server.CHUNK_BYTES);
      assert.equal(range, 'bytes ' + confirmed + '-' + (confirmed + length - 1) + '/' + size);
      assert.equal(request.payload.length, length);
      hash.update(request.payload);
      confirmed += length;
      stats.chunks++;
      if (fault && fault(confirmed, stats)) return response(503);
    }
    if (confirmed === size) return response(201, {}, {id:'saved'});
    return response(308, confirmed ? {Range:'bytes=0-' + (confirmed - 1)} : {});
  };
  return stats;
}

const item = {entry:'large.eml', mid:'large@example.test', size:3145733};
test('lost first and final responses resume without duplicate uploads or checkpoint jumps', async () => {
  const env = importer(), bytes = Buffer.alloc(item.size, 23);
  const stats = simulateGmail(env, bytes.length, () => true);
  const state = await env.client.uploadLarge(archive, {next:0}, item, bytes);
  assert.deepEqual(state, {next:1, added:1, existing:0, failed:0});
  assert.deepEqual(env.server.importChunk(archive, 0, item, null, null), state);
  assert.equal(stats.probes, 2);
  assert.equal(stats.posts, 1);
  assert.equal(stats.chunks, 2);
  assert.equal(env.store.has('upload:' + archive.digest), false);
});
test('reload resumes at the confirmed range and stale chunk calls are harmless', async () => {
  const env = importer(), bytes = Buffer.alloc(item.size);
  const stats = simulateGmail(env, bytes.length);
  const send = (...args) => env.server.importChunk(archive, 0, item, ...args);
  const first = bytes.subarray(0, env.server.CHUNK_BYTES).toString('base64');
  assert.deepEqual(send(null, null), {uploaded:0});
  assert.deepEqual(send(0, first), {uploaded:env.server.CHUNK_BYTES});
  assert.deepEqual(send(0, first), {uploaded:env.server.CHUNK_BYTES});
  assert.equal(env.server.status(archive).next, 0);
  await env.client.uploadLarge(archive, {next:0}, item, bytes);
  assert.equal(stats.posts, 1);
  assert.equal(stats.probes, 1);
  assert.equal(stats.chunks, 2);
});
test('expired sessions check Message-ID again before restarting', async () => {
  const env = importer();
  env.fetch = (_, req) => req.method === 'post' ? response(200,{location}) : response(410);
  env.server.importChunk(archive, 0, item, null, null);
  env.api.list = () => ({messages:[{id:'existing'}]});
  env.api.get = () => ({id:'existing', labelIds:['label:Fastmail Archive/2020'], payload:{headers:[{name:'Message-ID',value:'<'+item.mid+'>'}]}});
  const state = await env.client.uploadLarge(archive, {next:0}, item, Buffer.alloc(item.size));
  assert.deepEqual(state, {next:1,added:0,existing:1,failed:0});
  assert.equal(env.calls.length, 2);
});
test('HTTP 400 on a saved session probe restarts only that message from byte zero', async () => {
  const env = importer(), bytes = Buffer.alloc(item.size, 7);
  const stats = simulateGmail(env, bytes.length);
  const checkpoint = {next:1,added:1,existing:0,failed:0};
  env.store.set('zip:'+archive.digest, JSON.stringify(checkpoint));
  env.server.importChunk(archive, 1, item, null, null);
  const gmail = env.fetch;
  let checks = 0;
  env.api.list = () => {
    checks++;
    assert.deepEqual(env.server.status(archive), checkpoint);
    return {};
  };
  env.fetch = (url,req) => req.headers['Content-Range'] === 'bytes */'+item.size
    ? response(400) : gmail(url,req);
  const state = await env.client.uploadLarge(archive, checkpoint, item, bytes);
  assert.deepEqual(state, {next:2,added:2,existing:0,failed:0});
  assert.equal(checks, 1);
  assert.equal(stats.posts, 2);
  assert.equal(stats.chunks, 2);
  assert.equal(stats.hash.digest('hex'), createHash('sha256').update(bytes).digest('hex'));
});
test('HTTP 400 on a probe after a lost confirmation finds the saved copy', async () => {
  const env = importer();
  env.fetch = (_,req) => req.method === 'post' ? response(200,{location}) : response(400);
  env.server.importChunk(archive, 0, item, null, null);
  env.api.list = () => ({messages:[{id:'saved'}]});
  env.api.get = () => ({id:'saved',labelIds:['label:Fastmail Archive/2020'],payload:{headers:[{name:'Message-ID',value:'<'+item.mid+'>'}]}});
  const state = await env.client.uploadLarge(archive, {next:0}, item, Buffer.alloc(item.size));
  assert.deepEqual(state, {next:1,added:0,existing:1,failed:0});
  assert.equal(env.calls.length, 2);
});
test('an ambiguous 400 cannot restart without a usable Message-ID or during a data PUT', () => {
  for (const probe of [true,false]) {
    const env = importer(), message = probe ? {...item,mid:''} : item;
    env.fetch = (_,req) => req.method === 'post' ? response(200,{location}) : response(400);
    const send = (...args) => env.server.importChunk(archive, 0, message, ...args);
    send(null, null);
    assert.throws(() => probe ? send(null,null) : send(0,Buffer.alloc(env.server.CHUNK_BYTES).toString('base64')), /HTTP 400/);
    assert.equal(env.server.status(archive).next, 0);
    assert.ok(env.store.has('upload:'+archive.digest));
  }
});
test('ordinary batches still deduplicate and log individual failures', () => {
  const env = importer();
  let imported = 0;
  env.api.import = message => {
    imported++;
    if (message.raw === 'bad') throw Error('Invalid attachment');
    return {id:'saved'};
  };
  const first = {entry:'example.eml',mid:'x@example.test',raw:'mail'};
  const a = {...archive,count:3};
  const result = env.server.importBatch(a, 0, [first,first,{entry:'bad.eml',raw:'bad'}]);
  assert.deepEqual(result, {next:3,added:1,existing:1,failed:1});
  assert.equal(imported,2);
  assert.equal(JSON.parse(env.store.get('error:'+a.digest+':2')).entry,'bad.eml');
});
test('oversize messages are recorded and never uploaded', () => {
  const env = importer();
  const s = env.server.importChunk(archive,0,{...item,size:env.server.MAX_MESSAGE_BYTES+1},null,null);
  assert.deepEqual(s, {next:1,added:0,existing:0,failed:1});
  assert.match(env.store.get('error:'+archive.digest+':0'), /too large/);
  assert.equal(env.calls.length,0);
});
test('persistent errors stop with the checkpoint intact', async () => {
  const env = importer();
  env.fetch = (_,req) => req.method === 'post' ? response(200,{location}) :
    req.payload.length ? response(503) : response(308);
  await assert.rejects(env.client.uploadLarge(archive,{next:0},item,Buffer.alloc(item.size)), /HTTP 503/);
  assert.equal(env.server.status(archive).next,0);
  assert.equal(env.calls.filter(c => c.request.method === 'put' && c.request.payload.length).length,7);
});

if (process.env.TEST_ZIP) test('local ZIP entry survives simulated transfer byte for byte', async () => {
  const env = importer(), path = process.env.TEST_ZIP;
  const file = await openAsBlob(path);
  Object.defineProperty(file, 'name', {value:basename(path)});
  const {a,rows} = await env.client.entries(file);
  const index = Number(process.env.TEST_ENTRY) - 1;
  const row = rows[index];
  env.store.set('zip:'+a.digest,JSON.stringify({next:index,added:index,existing:0,failed:0}));
  const original = await env.client.message(file, row);
  const stale = {...original, size:original.bytes.length, offset:index, uploaded:0, url:location+'&stale=1'};
  delete stale.bytes;
  env.store.set('upload:'+a.digest, JSON.stringify(stale));
  const stats = simulateGmail(env,original.bytes.length,(_,stats) => stats.chunks === 2,env.server.folder_(a.name));
  const gmail = env.fetch;
  env.fetch = (url,req) => {
    if (url !== stale.url) return gmail(url,req);
    assert.equal(req.headers['Content-Range'], 'bytes */'+stale.size);
    return response(400);
  };
  const state = await env.client.importNext(file,a,rows,env.server.status(a));
  assert.equal(env.calls[0].url, stale.url);
  assert.equal(stats.hash.digest('hex'),createHash('sha256').update(original.bytes).digest('hex'));
  assert.equal(state.next, index+1);
  assert.equal(state.added, index+1);
  assert.equal(stats.posts,1);
  assert.equal(stats.probes,1);
  console.log(row.size,'bytes,',stats.chunks,'chunks,',stats.probes,'recovery probe. SHA-256 matches.');
});
