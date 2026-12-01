'use strict';
// Portal roles and ownership: administrator = everything, publisher = only its own packages, images,
// files and git repositories (or where it is a maintainer / collaborator), reader = read only; identities
// of tokens and SSH keys are typed (builtin | local | portal); anonymous visitors see public data only.
// Run: node --test tests/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { App } = require('../server/src/server');
const { Portal } = require('../server/src/portal');
const tar = require('../server/src/util/tar');

const TOKEN = 'roles-test-token-1234567890';
const KEY = crypto.randomBytes(32).toString('hex');
const hasGit = spawnSync('git', ['--version']).status === 0;
let app;
let base;
let dataDir;

const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
const AS = {
  admin: TOKEN,
  alice: basic('alice', 'alicepass'),
  bob: basic('bob', 'bobpass'),
  rd: basic('rd', 'rdpass'),
  carol: basic('carol', 'carolpass'),
};
function portalId(user, role, ts = Math.floor(Date.now() / 1000)) {
  const data = `${user}|${role}|${ts}`;
  return `${data}|${crypto.createHmac('sha256', KEY).update(data).digest('hex')}`;
}

/** auth: a key of AS, a raw Authorization header value, { portal: [user, role] } or null (anonymous). */
async function req(method, p, { body, auth = 'admin', headers = {} } = {}) {
  const h = { ...headers };
  if (auth && typeof auth === 'object' && auth.portal) h['x-portal-identity'] = portalId(...auth.portal);
  else if (auth) {
    const v = AS[auth] || auth;
    h.authorization = v.startsWith('Basic ') || v.startsWith('Bearer ') ? v : `Bearer ${v}`;
  }
  let b = body;
  if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') { b = JSON.stringify(body); h['content-type'] = 'application/json'; }
  const r = await fetch(base + p, { method, headers: h, body: b, redirect: 'manual' });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString()); } catch { /* not json */ }
  return { status: r.status, json, text: buf.toString(), headers: r.headers };
}

function npmBody(name, version) {
  const tgz = tar.create([
    { name: 'package/package.json', data: JSON.stringify({ name, version, description: `${name} desc` }) },
    { name: 'package/README.md', data: `# ${name}\n` },
  ]);
  const file = `${name.split('/').pop()}-${version}.tgz`;
  return {
    _id: name, name, 'dist-tags': { latest: version },
    versions: { [version]: { name, version, dist: { tarball: `http://x/${name}/-/${file}` } } },
    _attachments: { [file]: { content_type: 'application/octet-stream', data: tgz.toString('base64'), length: tgz.length } },
  };
}

const digestOf = (buf) => `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
/** Push a tiny image (monolithic blob uploads + manifest); returns the manifest PUT response. */
async function pushImage(name, tag, auth) {
  const layer = crypto.randomBytes(64);
  const config = Buffer.from(JSON.stringify({ os: 'linux', n: crypto.randomBytes(4).toString('hex') }));
  for (const blob of [layer, config]) {
    const r = await req('POST', `/v2/${name}/blobs/uploads/?digest=${digestOf(blob)}`, { body: blob, auth, headers: { 'content-type': 'application/octet-stream' } });
    if (r.status !== 201) return r;
  }
  const m = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: { mediaType: 'application/vnd.docker.container.image.v1+json', size: config.length, digest: digestOf(config) },
    layers: [{ mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip', size: layer.length, digest: digestOf(layer) }],
  }));
  return req('PUT', `/v2/${name}/manifests/${tag}`, { body: m, auth, headers: { 'content-type': 'application/vnd.docker.distribution.manifest.v2+json' } });
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-roles-'));
  app = new App({ dataDir, apiToken: TOKEN, adminPassword: 'adminpass', upstream: '', quiet: true, logRequests: false, scheduler: false, publicUrl: '' });
  app.portal = new Portal({ PORTAL_IDENTITY_KEY: KEY, PORTAL_APP_ID: 'registry' });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${app.port}`;
  for (const [name, role] of [['alice', 'publisher'], ['bob', 'publisher'], ['rd', 'reader'], ['carol', 'admin']]) {
    assert.strictEqual((await req('POST', '/api/v1/users', { body: { name, password: `${name}pass`, role } })).status, 201);
  }
});

test.after(async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('npm: the first publisher owns the package; others are refused until made maintainers', async () => {
  assert.strictEqual((await req('PUT', '/alice-lib', { body: npmBody('alice-lib', '1.0.0'), auth: 'alice' })).status, 201);
  const doc = (await req('GET', '/alice-lib')).json;
  assert.deepStrictEqual(doc.maintainers.map((m) => m.name), ['alice']);

  // bob: new version, dist-tags, deprecate, unpublish - all refused (npm protocol and management API)
  const deny = (r, what) => assert.strictEqual(r.status, 403, `${what}: ${r.text}`);
  deny(await req('PUT', '/alice-lib', { body: npmBody('alice-lib', '1.1.0'), auth: 'bob' }), 'publish');
  deny(await req('PUT', '/-/package/alice-lib/dist-tags/beta', { body: '"1.0.0"', auth: 'bob' }), 'dist-tag');
  deny(await req('DELETE', `/alice-lib/-rev/${doc._rev}`, { auth: 'bob' }), 'unpublish');
  const dep = (await req('GET', '/alice-lib')).json;
  dep.versions['1.0.0'].deprecated = 'nope';
  deny(await req('PUT', `/alice-lib/-rev/${dep._rev}`, { body: dep, auth: 'bob' }), 'deprecate');
  deny(await req('PUT', '/api/v1/repos/npm/packages/alice-lib/versions/1.0.0/deprecate', { body: { message: 'x' }, auth: 'bob' }), 'api deprecate');
  deny(await req('PUT', '/api/v1/repos/npm/packages/alice-lib/dist-tags/beta', { body: { version: '1.0.0' }, auth: 'bob' }), 'api dist-tag');
  deny(await req('DELETE', '/api/v1/repos/npm/packages/alice-lib/versions/1.0.0', { auth: 'bob' }), 'api delete version');
  deny(await req('DELETE', '/api/v1/repos/npm/packages/alice-lib', { auth: 'bob' }), 'api unpublish');
  const pkg = (await req('GET', '/api/v1/repos/npm/packages/alice-lib', { auth: 'bob' })).json;
  assert.deepStrictEqual(pkg.access, { owners: ['alice'], write: false });
  // a reader cannot publish at all
  assert.strictEqual((await req('PUT', '/rd-lib', { body: npmBody('rd-lib', '1.0.0'), auth: 'rd' })).status, 403);

  // alice can; `npm owner add bob` (maintainers in the packument) makes bob a maintainer
  assert.strictEqual((await req('PUT', '/alice-lib', { body: npmBody('alice-lib', '1.1.0'), auth: 'alice' })).status, 201);
  assert.strictEqual((await req('PUT', '/api/v1/repos/npm/packages/alice-lib/dist-tags/beta', { body: { version: '1.0.0' }, auth: 'alice' })).status, 200);
  const cur = (await req('GET', '/alice-lib')).json;
  cur.maintainers.push({ name: 'bob', email: 'bob@example.com' });
  assert.strictEqual((await req('PUT', `/alice-lib/-rev/${cur._rev}`, { body: cur, auth: 'alice' })).status, 201);
  assert.strictEqual((await req('PUT', '/alice-lib', { body: npmBody('alice-lib', '1.2.0'), auth: 'bob' })).status, 201, 'maintainer publishes');
  const own = (await req('GET', '/api/v1/repos/npm/owners?item=alice-lib', { auth: 'rd' })).json;
  assert.deepStrictEqual({ owner: own.owner, maintainers: own.maintainers, write: own.write }, { owner: 'alice', maintainers: ['bob'], write: false });
  // a maintainer cannot hand the package over, the owner can
  assert.strictEqual((await req('PUT', '/api/v1/repos/npm/owners', { body: { item: 'alice-lib', owner: 'bob' }, auth: 'bob' })).status, 403);
  assert.strictEqual((await req('PUT', '/api/v1/repos/npm/owners', { body: { item: 'alice-lib', maintainers: [] }, auth: 'alice' })).status, 200);
  assert.strictEqual((await req('PUT', '/alice-lib', { body: npmBody('alice-lib', '1.3.0'), auth: 'bob' })).status, 403, 'removed maintainer');
});

test('npm: packages without maintainers (older than ownership) belong to administrators', async () => {
  assert.strictEqual((await req('PUT', '/legacy-lib', { body: npmBody('legacy-lib', '1.0.0'), auth: 'admin' })).status, 201);
  const h = app.repoHandler('npm');
  const d = h.read('legacy-lib');
  assert.deepStrictEqual(d.maintainers.map((m) => m.name), ['api-token'], 'the api_token is recorded but grants nobody else anything');
  d.maintainers = [];
  h.write('legacy-lib', d);
  assert.strictEqual((await req('PUT', '/legacy-lib', { body: npmBody('legacy-lib', '1.1.0'), auth: 'alice' })).status, 403);
  assert.strictEqual((await req('PUT', '/legacy-lib', { body: npmBody('legacy-lib', '1.1.0'), auth: 'carol' })).status, 201, 'a local admin may');
  assert.deepStrictEqual(h.read('legacy-lib').maintainers, [], 'an admin publishing a new version does not take the package over');
  // admins transfer it
  const r = await req('PUT', '/api/v1/repos/npm/owners', { body: { item: 'legacy-lib', owner: 'alice' } });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual((await req('PUT', '/legacy-lib', { body: npmBody('legacy-lib', '1.2.0'), auth: 'alice' })).status, 201);
});

test('docker: the first pusher owns the image; pushes and deletes of others are denied', async () => {
  assert.strictEqual((await pushImage('alice/app', '1.0', AS.alice)).status, 201);
  const imgs = (await req('GET', '/api/v1/repos/docker/images', { auth: 'bob' })).json;
  const a = imgs.find((i) => i.name === 'alice/app');
  assert.strictEqual(a.owner, 'alice');
  assert.strictEqual(a.write, false);
  const denied = await pushImage('alice/app', '2.0', AS.bob);
  assert.strictEqual(denied.status, 403);
  assert.strictEqual(denied.json.errors[0].code, 'DENIED');
  assert.strictEqual((await req('DELETE', '/v2/alice/app/manifests/1.0', { auth: 'bob' })).status, 403);
  assert.strictEqual((await req('DELETE', '/api/v1/repos/docker/images/alice%2Fapp/tags/1.0', { auth: 'bob' })).status, 403);
  assert.strictEqual((await pushImage('alice/app', '2.0', AS.alice)).status, 201);
  assert.strictEqual((await pushImage('bob/tool', '1.0', AS.bob)).status, 201, 'new names are free');
  assert.strictEqual((await pushImage('rd/tool', '1.0', AS.rd)).status, 403, 'readers never push');
  assert.strictEqual((await req('DELETE', '/api/v1/repos/docker/images/alice%2Fapp/tags/1.0', { auth: 'alice' })).status, 200);
  // the owner adds bob as maintainer
  assert.strictEqual((await req('PUT', '/api/v1/repos/docker/owners', { body: { item: 'alice/app', maintainers: ['bob'] }, auth: 'alice' })).status, 200);
  assert.strictEqual((await pushImage('alice/app', '3.0', AS.bob)).status, 201);
  // images from before ownership: administrators only
  app.repoHandler('docker').ownerStore.remove('alice/app');
  assert.strictEqual((await pushImage('alice/app', '4.0', AS.alice)).status, 403);
  assert.strictEqual((await req('GET', '/api/v1/repos/docker/owners?item=alice%2Fapp', { auth: 'alice' })).json.owner, null);
  assert.strictEqual((await req('PUT', '/api/v1/repos/docker/owners', { body: { item: 'alice/app', owner: 'alice' }, auth: 'alice' })).status, 403);
  assert.strictEqual((await req('PUT', '/api/v1/repos/docker/owners', { body: { item: 'alice/app', owner: 'alice' } })).status, 200);
  assert.strictEqual((await pushImage('alice/app', '4.0', AS.alice)).status, 201);
});

test('generic: ownership per top-level entry; the owner record is hidden from clients', async () => {
  const put = (p, auth, body = 'x') => req('PUT', `/r/files${p}`, { body, auth, headers: { 'content-type': 'application/octet-stream' } });
  assert.strictEqual((await put('/alice-app/1.0/a.txt', 'alice')).status, 201);
  assert.strictEqual((await put('/alice-app/1.1/a.txt', 'alice')).status, 201, 'the owner adds to its entry');
  assert.strictEqual((await put('/alice-app/1.0/a.txt', 'bob')).status, 403, 'no overwrite by others');
  assert.strictEqual((await put('/alice-app/evil.txt', 'bob')).status, 403, 'no new files in an entry of others');
  assert.strictEqual((await req('DELETE', '/r/files/alice-app/1.0', { auth: 'bob' })).status, 403);
  assert.strictEqual((await put('/bob-app/x.txt', 'bob')).status, 201);
  assert.strictEqual((await put('/rd.txt', 'rd')).status, 403, 'readers never write');
  // management API (web UI): publishers write their own entries of generic repositories only
  assert.strictEqual((await req('PUT', '/api/v1/repos/files/files?path=/bob-app/y.txt', { body: 'y', auth: 'bob', headers: { 'content-type': 'application/octet-stream' } })).status, 200);
  assert.strictEqual((await req('PUT', '/api/v1/repos/files/files?path=/alice-app/y.txt', { body: 'y', auth: 'bob', headers: { 'content-type': 'application/octet-stream' } })).status, 403);
  assert.strictEqual((await req('DELETE', '/api/v1/repos/files/files?path=/alice-app', { auth: 'bob' })).status, 403);
  assert.strictEqual((await req('POST', '/api/v1/repos/files/dirs?path=/bob-dir', { auth: 'bob' })).status, 201);
  assert.strictEqual((await req('PUT', '/api/v1/repos/npm/files?path=/x.txt', { body: 'y', auth: 'bob', headers: { 'content-type': 'application/octet-stream' } })).status, 403, 'not into npm storage');
  const tree = (await req('GET', '/api/v1/repos/files/tree?path=/', { auth: 'bob' })).json;
  const by = Object.fromEntries(tree.children.map((c) => [c.name, c.access]));
  assert.deepStrictEqual([by['alice-app'].owner, by['alice-app'].write, by['bob-app'].owner, by['bob-app'].write, by['bob-dir'].owner], ['alice', false, 'bob', true, 'bob']);
  assert.ok(!tree.children.some((c) => c.name === '.rr-owners.json'), 'the owner record is not listed');
  assert.strictEqual((await req('GET', '/r/files/.rr-owners.json')).status, 404);
  assert.strictEqual((await put('/.rr-owners.json', 'admin', '{}')).status, 404, 'nobody overwrites the owner record');
  assert.strictEqual((await req('GET', '/api/v1/repos/files/files?path=/.rr-owners.json')).status, 404);
  // entries from before ownership: administrators only, until an administrator assigns them
  fs.mkdirSync(path.join(dataDir, 'repos', 'files', 'old-tool'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'repos', 'files', 'old-tool', 'a.txt'), 'old');
  assert.strictEqual((await put('/old-tool/b.txt', 'alice')).status, 403);
  assert.strictEqual((await put('/old-tool/b.txt', 'carol')).status, 201, 'a local admin may');
  assert.strictEqual((await req('GET', '/api/v1/repos/files/owners?item=old-tool', { auth: 'alice' })).json.owner, null, 'an admin write does not take it over');
  assert.strictEqual((await req('PUT', '/api/v1/repos/files/owners', { body: { item: '/old-tool/b.txt', owner: 'alice', maintainers: 'bob' } })).status, 200);
  assert.strictEqual((await put('/old-tool/c.txt', 'bob')).status, 201, 'maintainer');
  // deleting the whole entry releases it
  assert.strictEqual((await req('DELETE', '/r/files/bob-app', { auth: 'bob' })).status, 200);
  assert.strictEqual((await put('/bob-app/z.txt', 'alice')).status, 201, 'a deleted entry can be claimed again');
});

test('git: only the owner, collaborators and admins write; publishers create only in their own namespace', { skip: !hasGit }, async () => {
  assert.strictEqual((await req('POST', '/api/v1/repos/git/git', { body: { name: 'alice/site', readme: true }, auth: 'alice' })).status, 201);
  assert.strictEqual((await req('POST', '/api/v1/repos/git/git', { body: { name: 'alice/evil' }, auth: 'bob' })).status, 403, 'not in another namespace');
  assert.strictEqual((await req('POST', '/api/v1/repos/git/git', { body: { name: 'bob-tool' }, auth: 'bob' })).status, 201, 'no namespace is fine');
  const G = `/api/v1/repos/git/git/${encodeURIComponent('alice/site')}`;
  const pub = await req('GET', G, { auth: 'bob' });
  assert.strictEqual(pub.status, 200, 'public repositories are readable');
  assert.deepStrictEqual(pub.json.permissions, { role: 'read', read: true, write: false, admin: false });
  assert.strictEqual((await req('PUT', `${G}/contents`, { body: { path: 'x.txt', content: 'x' }, auth: 'bob' })).status, 403, 'no write into a public repository of others');
  assert.strictEqual((await req('POST', `${G}/move`, { body: { name: 'carol/site' }, auth: 'alice' })).status, 403, 'no move into another namespace');
  // a reader collaborator with "write" stays read-only
  assert.strictEqual((await req('PUT', `${G}/access`, { body: { collaborators: { rd: 'write', bob: 'write' } }, auth: 'alice' })).status, 200);
  assert.strictEqual((await req('PUT', `${G}/contents`, { body: { path: 'r.txt', content: 'r' }, auth: 'rd' })).status, 403);
  assert.strictEqual((await req('PUT', `${G}/contents`, { body: { path: 'b.txt', content: 'b' }, auth: 'bob' })).status, 200, 'collaborator');
});

test('git: the mirror webhook secret is masked for everybody but administrators', { skip: !hasGit }, async () => {
  const h = app.repoHandler('git');
  const m = h.meta('alice/site');
  m.mirror = { url: 'https://example.com/x.git', enabled: false, interval: 0, ttl: 0, webhookSecret: 'very-secret-value', status: 'ok' };
  h.saveMeta('alice/site', m);
  const G = `/api/v1/repos/git/git/${encodeURIComponent('alice/site')}`;
  assert.strictEqual((await req('GET', G, { auth: 'alice' })).json.mirror.webhookSecret, '***');
  assert.strictEqual((await req('GET', G, { auth: 'bob' })).json.mirror.webhookSecret, '***');
  assert.strictEqual((await req('GET', G, { auth: null })).json.mirror.webhookSecret, '***');
  assert.strictEqual((await req('GET', G)).json.mirror.webhookSecret, 'very-secret-value');
  delete m.mirror;
  h.saveMeta('alice/site', m);
});

test('escalation: tokens and SSH keys are bound to the kind of account (builtin / local / portal)', async () => {
  // a portal account called like the built-in admin, or like a local user, never gets their role
  for (const [name, role] of [['admin', 'reader'], ['carol', 'reader'], ['alice', 'publisher']]) {
    const t = await req('POST', '/api/v1/tokens', { body: { name: 'cli' }, auth: { portal: [name, role] } });
    assert.strictEqual(t.status, 201, t.text);
    assert.strictEqual(t.json.source, 'portal');
    const who = await req('GET', '/api/v1/auth/whoami', { auth: t.json.token });
    assert.deepStrictEqual({ name: who.json.name, role: who.json.role, source: who.json.source }, { name, role, source: 'portal' });
  }
  // ...and does not see or revoke the local account's tokens
  const local = await req('POST', '/api/v1/tokens', { body: { name: 'alice-local' }, auth: 'alice' });
  const portalList = (await req('GET', '/api/v1/tokens', { auth: { portal: ['alice', 'publisher'] } })).json;
  assert.ok(!portalList.some((t) => t.id === local.json.id));
  assert.strictEqual((await req('DELETE', `/api/v1/tokens/${local.json.id}`, { auth: { portal: ['alice', 'publisher'] } })).status, 403);
  // a portal "admin" cannot use packages the built-in admin created
  const pAdmin = { portal: ['admin', 'publisher'] };
  assert.strictEqual((await req('PUT', '/legacy-admin-pkg', { body: npmBody('legacy-admin-pkg', '1.0.0'), auth: basic('admin', 'adminpass') })).status, 201);
  assert.strictEqual((await req('PUT', '/legacy-admin-pkg', { body: npmBody('legacy-admin-pkg', '1.1.0'), auth: pAdmin })).status, 403);

  // tokens from before typed identities (no source): never more than the role snapshot
  const auth = app.auth;
  const legacy = (user, role) => {
    const t = auth.issueToken({ user, role, name: 'legacy' });
    const rec = app.stores.tokens.get().find((x) => x.id === t.id);
    delete rec.source;
    app.stores.tokens.save();
    return t.token;
  };
  assert.strictEqual(auth.tokenIdentity(legacy('admin', 'reader')).role, 'reader', 'portal "admin" token keeps its reader snapshot');
  assert.strictEqual(auth.tokenIdentity(legacy('carol', 'publisher')).role, 'publisher', 'min(snapshot, local role)');
  assert.strictEqual(auth.tokenIdentity(legacy('admin', 'admin')).role, 'admin', 'tokens of the built-in admin keep working');

  // SSH keys: the same rules
  const keys = app.sshKeys;
  const rec = { id: 'k1', user: 'admin', source: 'portal', role: 'reader', created: new Date().toISOString(), expires: null };
  assert.strictEqual(keys.identity(rec).role, 'reader');
  assert.strictEqual(keys.identity({ ...rec, source: undefined }).role, 'reader', 'legacy key of a portal "admin"');
  assert.strictEqual(keys.identity({ ...rec, source: 'builtin', role: undefined }).role, 'admin');
  assert.strictEqual(keys.identity({ ...rec, user: 'carol', source: 'local', role: undefined }).role, 'admin', 'local users: current role');
});

test('portal credentials expire (30 days by default) and never exceed the current portal role', async () => {
  const t = await req('POST', '/api/v1/tokens', { body: { name: 'forever', ttl: 0 }, auth: { portal: ['eva', 'publisher'] } });
  const days = (Date.parse(t.json.expires) - Date.now()) / 86400000;
  assert.ok(days > 29.9 && days <= 30, `expires in ${days} days`);
  const long = await req('POST', '/api/v1/tokens', { body: { name: 'long', ttl: 400 * 86400 }, auth: { portal: ['eva', 'publisher'] } });
  assert.ok(Date.parse(long.json.expires) <= Date.now() + 30 * 86400000);
  // a portal token cannot mint a longer-living one (no endless chain of 30-day tokens)
  const rec0 = app.stores.tokens.get().find((x) => x.id === t.json.id);
  rec0.expires = new Date(Date.now() + 3600 * 1000).toISOString();
  const child = await req('POST', '/api/v1/tokens', { body: { name: 'child' }, auth: t.json.token });
  assert.strictEqual(child.status, 201, child.text);
  assert.ok(Date.parse(child.json.expires) <= Date.parse(rec0.expires) + 1000, 'child token expires with its parent');
  // a local account's token may live forever
  assert.strictEqual((await req('POST', '/api/v1/tokens', { body: { name: 'ci' }, auth: 'alice' })).json.expires, null);
  // legacy portal tokens without expiry are bounded by their creation date
  const old = app.auth.issueToken({ user: 'eva-old', role: 'publisher', source: 'portal' });
  const r = app.stores.tokens.get().find((x) => x.id === old.id);
  r.created = new Date(Date.now() - 31 * 86400000).toISOString();
  r.expires = null;
  assert.strictEqual(app.auth.tokenIdentity(old.token), null);

  // SSH key of a portal account: typed, with an expiry
  const raw = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const sshStr = (b) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  const ed = `ssh-ed25519 ${Buffer.concat([sshStr(Buffer.from('ssh-ed25519')), sshStr(raw)]).toString('base64')} eva@laptop`;
  const k = await req('POST', '/api/v1/user/keys', { body: { title: 'laptop', key: ed }, auth: { portal: ['eva', 'publisher'] } });
  assert.strictEqual(k.status, 201, k.text);
  assert.strictEqual(k.json.source, 'portal');
  assert.ok(k.json.expires && Date.parse(k.json.expires) <= Date.now() + 30 * 86400000);
  assert.strictEqual((await req('GET', '/api/v1/user/keys', { auth: 'alice' })).json.length, 0);

  // demoted in the portal: the next request with the lower role lowers the stored snapshots
  assert.strictEqual((await req('GET', '/api/v1/auth/whoami', { auth: { portal: ['eva', 'reader'] } })).json.role, 'reader');
  assert.strictEqual((await req('GET', '/api/v1/auth/whoami', { auth: t.json.token })).json.role, 'reader');
  const key = app.sshKeys.store.get().find((x) => x.id === k.json.id);
  assert.strictEqual(app.sshKeys.identity(key).role, 'reader');
  // promoted again: the snapshot stays (never more than when it was issued)
  await req('GET', '/api/v1/auth/whoami', { auth: { portal: ['eva', 'admin'] } });
  assert.strictEqual((await req('GET', '/api/v1/auth/whoami', { auth: t.json.token })).json.role, 'reader');
});

test('npm token revoke needs the token owner or an admin', async () => {
  const login = await req('PUT', '/-/user/org.couchdb.user:alice', { body: { name: 'alice', password: 'alicepass' }, auth: null });
  assert.strictEqual(login.status, 201);
  const tok = login.json.token;
  const id = app.auth.findToken(tok).id;
  assert.strictEqual((await req('DELETE', `/-/user/token/${id}`, { auth: null })).status, 401, 'anonymous');
  assert.strictEqual((await req('DELETE', `/-/user/token/${tok}`, { auth: 'bob' })).status, 404, 'another user');
  assert.strictEqual((await req('GET', '/-/whoami', { auth: tok })).json.username, 'alice', 'still valid');
  assert.strictEqual((await req('DELETE', `/-/user/token/${tok}`, { auth: tok })).status, 200, 'npm logout');
  assert.strictEqual((await req('GET', '/-/whoami', { auth: tok })).status, 401);
  const t2 = (await req('PUT', '/-/user/org.couchdb.user:alice', { body: { name: 'alice', password: 'alicepass' }, auth: null })).json.token;
  assert.strictEqual((await req('DELETE', `/-/user/token/${app.auth.findToken(t2).id}`, { auth: 'admin' })).status, 200, 'admin');
});

test('anonymous visitors see public repositories only (homepage, status, repository details)', async () => {
  assert.strictEqual((await req('POST', '/api/v1/repos', { body: { name: 'hidden-stuff', type: 'generic', public: false, acl: { alice: 'publish' } } })).status, 201);
  const html = { accept: 'text/html' };
  const anon = await req('GET', '/', { auth: null, headers: html });
  assert.strictEqual(anon.status, 200);
  assert.ok(!anon.text.includes('hidden-stuff'), 'private repository on the anonymous homepage');
  assert.ok((await req('GET', '/', { auth: { portal: ['alice', 'publisher'] }, headers: html })).text.includes('hidden-stuff'), 'portal user with access sees it');
  assert.ok(!(await req('GET', '/', { auth: { portal: ['bob', 'publisher'] }, headers: html })).text.includes('hidden-stuff'));

  const all = app.listRepos().length;
  const pub = app.listRepos().filter((r) => r.public !== false).length;
  const st = (await req('GET', '/api/v1/status', { auth: null })).json;
  assert.strictEqual(st.repos, pub);
  assert.ok(!JSON.stringify(st).includes('hidden-stuff'));
  assert.strictEqual((await req('GET', '/api/v1/status')).json.repos, all, 'admins see everything');

  // repository details: no access list and no storage path for non-admins
  const asAlice = await req('GET', '/api/v1/repos/hidden-stuff', { auth: 'alice' });
  assert.strictEqual(asAlice.status, 200);
  assert.strictEqual(asAlice.json.acl, undefined);
  assert.ok(asAlice.json.storage && asAlice.json.storage.dir === undefined && typeof asAlice.json.storage.bytes === 'number');
  assert.ok(!(await req('GET', '/api/v1/repos', { auth: 'alice' })).json.some((r) => r.acl));
  const asAdmin = await req('GET', '/api/v1/repos/hidden-stuff');
  assert.deepStrictEqual(asAdmin.json.acl, { alice: 'publish' });
  assert.ok(asAdmin.json.storage.dir);
  assert.strictEqual((await req('GET', '/api/v1/repos/hidden-stuff', { auth: null })).status, 401);
});

test('portal manifest: the portal opens the app in the admin SPA', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'portal.app.json'), 'utf8'));
  assert.strictEqual(m.entry, '/admin/');
  assert.deepStrictEqual(m.auth.roles.map((r) => r.id), ['admin', 'publisher', 'reader']);
  assert.strictEqual(m.auth.defaultRole, 'reader');
});
