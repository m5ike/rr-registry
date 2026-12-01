'use strict';
// SSH public keys of users (git over SSH). Stored in <data>/config/sshkeys.json:
//   [{ id, user, source, role, title, type, key, fingerprint, created, expires, lastUsed }]
// `source` (builtin | local | portal) binds the key to one kind of account, so a portal account never gets
// the role of a same-named local user or of the built-in admin. Local users always get their current role;
// keys of portal accounts keep the role snapshot taken when they were added (never more) and expire after
// RR_PORTAL_CREDENTIAL_TTL_DAYS (default 30) - see Auth.credentialIdentity().
const crypto = require('crypto');
const path = require('path');
const { HttpError } = require('../util/http');
const { JsonStore } = require('../util/store');

const KEY_TYPES = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521'];

/** Read an SSH "string" (uint32 length + bytes) at offset; returns [Buffer, nextOffset]. */
function readString(buf, off) {
  if (off + 4 > buf.length) throw new Error('truncated key');
  const n = buf.readUInt32BE(off);
  if (off + 4 + n > buf.length) throw new Error('truncated key');
  return [buf.subarray(off + 4, off + 4 + n), off + 4 + n];
}

/** "ssh-ed25519 AAAA... comment" -> { type, blob, comment, fingerprint }. */
function parsePublicKey(line) {
  const parts = String(line || '').trim().split(/\s+/);
  // authorized_keys lines may start with options; find the type token
  const i = parts.findIndex((p) => KEY_TYPES.includes(p));
  if (i < 0 || !parts[i + 1]) throw new HttpError(422, `unsupported or invalid SSH key (supported: ${KEY_TYPES.slice(0, 5).join(', ')})`);
  const type = parts[i];
  let blob;
  try { blob = Buffer.from(parts[i + 1], 'base64'); } catch { throw new HttpError(422, 'invalid key data'); }
  let inner;
  try { [inner] = readString(blob, 0); } catch { throw new HttpError(422, 'invalid key data'); }
  if (inner.toString() !== type) throw new HttpError(422, 'key type does not match the key data');
  if (type === 'ssh-rsa') {
    const [, o1] = readString(blob, 0);
    const [, o2] = readString(blob, o1);
    const [n] = readString(blob, o2);
    if ((n.length - (n[0] === 0 ? 1 : 0)) * 8 < 2048) throw new HttpError(422, 'RSA keys must have at least 2048 bits');
  }
  return { type, blob, key: `${type} ${blob.toString('base64')}`, comment: parts.slice(i + 2).join(' '), fingerprint: fingerprint(blob) };
}

function fingerprint(blob) {
  return `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

class SshKeys {
  constructor(app) {
    this.app = app;
    this.store = new JsonStore(path.join(app.config.dataDir, 'config', 'sshkeys.json'), []);
  }

  view(k) {
    const auth = this.app.auth;
    const exp = auth.credentialExpires(k);
    return {
      id: k.id, user: k.user, source: auth.sourceOf(k), title: k.title, type: k.type, fingerprint: k.fingerprint, key: k.key,
      created: k.created, expires: Number.isFinite(exp) ? new Date(exp).toISOString() : null, lastUsed: k.lastUsed || null,
    };
  }

  /** Own keys; admins may list another user's keys (?user=name) or all (?user=*). */
  list(identity, user) {
    const all = this.store.get();
    if (user && user !== identity.name) {
      if (identity.role !== 'admin') throw new HttpError(403, 'only admin can list keys of other users');
      return all.filter((k) => user === '*' || k.user === user).map((k) => this.view(k));
    }
    return all.filter((k) => this.app.auth.owns(identity, k)).map((k) => this.view(k));
  }

  add(identity, body = {}) {
    if (identity.readonly) throw new HttpError(403, 'read-only tokens cannot add keys');
    const c = this.app.config;
    const own = !body.user || body.user === identity.name;
    const owner = own ? identity.name : body.user;
    if (!own && identity.role !== 'admin') throw new HttpError(403, 'only admin can add keys for other users');
    // keys for other accounts: the built-in admin or a local user (portal users add their own keys)
    if (!own && owner !== c.adminUser && !this.app.stores.users.get()[owner]) throw new HttpError(404, `user ${owner} not found (portal accounts add their own keys)`);
    const source = own ? identity.source || 'local' : owner === c.adminUser ? 'builtin' : 'local';
    if (source === 'api_token') throw new HttpError(403, 'the api_token cannot own SSH keys - add the key for a user');
    const k = parsePublicKey(body.key);
    if (this.store.get().some((x) => x.fingerprint === k.fingerprint)) throw new HttpError(422, 'key is already in use');
    const now = Date.now();
    const rec = {
      id: crypto.randomBytes(6).toString('hex'),
      user: owner,
      source,
      // role snapshot: the ceiling for portal accounts (local accounts always use their current role)
      role: own ? identity.role : undefined,
      title: String(body.title || k.comment || k.type).slice(0, 100),
      type: k.type,
      key: k.key,
      fingerprint: k.fingerprint,
      created: new Date(now).toISOString(),
      // portal accounts: at most RR_PORTAL_CREDENTIAL_TTL_DAYS, and never longer than the token used to add the key
      expires: source === 'portal' ? new Date(Math.min(now + this.app.auth.portalCredentialTtl() * 1000, own ? this.app.auth.parentExpiry(identity) : Infinity)).toISOString() : null,
    };
    this.store.update((l) => { l.push(rec); });
    this.app.audit(identity, 'ssh-key-add', `${owner} ${rec.fingerprint}`);
    return this.view(rec);
  }

  remove(identity, id) {
    const rec = this.store.get().find((k) => k.id === id);
    if (!rec || (!this.app.auth.owns(identity, rec) && identity.role !== 'admin')) throw new HttpError(404, `key ${id} not found`);
    this.store.update((l) => l.filter((k) => k.id !== id));
    this.app.audit(identity, 'ssh-key-delete', `${rec.user} ${rec.fingerprint}`);
    return { ok: true };
  }

  /** The record of a public key blob, or null. */
  find(blob) {
    const fp = fingerprint(blob);
    return this.store.get().find((k) => k.fingerprint === fp) || null;
  }

  /** Identity of the key owner, null when the key expired or grants nothing (see Auth.credentialIdentity). */
  identity(rec) {
    const id = this.app.auth.credentialIdentity(rec);
    if (!id) return null;
    return { ...id, via: 'ssh-key', keyId: rec.id };
  }

  touch(rec) {
    if (rec.lastUsed && Date.now() - Date.parse(rec.lastUsed) < 60000) return;
    this.store.update((l) => { const k = l.find((x) => x.id === rec.id); if (k) k.lastUsed = new Date().toISOString(); });
  }
}

module.exports = { SshKeys, parsePublicKey, fingerprint, readString };
