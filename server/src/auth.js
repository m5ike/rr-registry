'use strict';
// Users, tokens and permission checks.
const crypto = require('crypto');
const { HttpError } = require('./util/http');

const ROLES = ['admin', 'publisher', 'reader'];
const LEVELS = { read: 1, publish: 2, admin: 3 };
const ROLE_LEVEL = { reader: 1, publisher: 2, admin: 3 };
const ACL_LEVEL = { none: 0, read: 1, publish: 2 };
/**
 * Where an identity comes from. Credentials (tokens, SSH keys) remember it, so an account of one
 * source never inherits the role of a same-named account of another source:
 *   builtin    the built-in administrator (RR_ADMIN_USER)
 *   local      a user stored in the registry (users.json)
 *   portal     an AI Tools Portal account (signed header / portal password)
 *   api_token  the RR_API_TOKEN
 */
const SOURCES = ['builtin', 'local', 'portal', 'api_token'];
const DEFAULT_PORTAL_CREDENTIAL_DAYS = 30;

/** The lower of two roles (unknown roles count as no access). */
function minRole(a, b) {
  if (!a || !b) return null;
  return (ROLE_LEVEL[a] || 0) <= (ROLE_LEVEL[b] || 0) ? a : b;
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

class Auth {
  constructor(app) {
    this.app = app;
  }

  get users() { return this.app.stores.users; }
  get tokens() { return this.app.stores.tokens; }

  hashPassword(pw) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(pw), salt, 32).toString('hex');
    return `scrypt$${salt}$${hash}`;
  }

  verifyPassword(pw, stored) {
    const [, salt, hash] = String(stored || '').split('$');
    if (!salt || !hash) return false;
    return safeEqual(crypto.scryptSync(String(pw), salt, 32).toString('hex'), hash);
  }

  publicUser(u) {
    return { name: u.name, email: u.email || '', role: u.role, created: u.created };
  }

  listUsers() {
    const list = Object.values(this.users.get()).map((u) => this.publicUser(u));
    list.unshift({ name: this.app.config.adminUser, email: '', role: 'admin', builtin: true });
    return list;
  }

  validateUserName(name) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(String(name || ''))) throw new HttpError(400, 'invalid user name');
  }

  createUser({ name, password, email = '', role = 'publisher' }) {
    this.validateUserName(name);
    if (!password || String(password).length < 4) throw new HttpError(400, 'password must have at least 4 characters');
    if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
    if (name === this.app.config.adminUser || this.users.get()[name]) throw new HttpError(409, `user ${name} already exists`);
    const u = { name, email, role, hash: this.hashPassword(password), created: new Date().toISOString() };
    this.users.update((d) => { d[name] = u; });
    return this.publicUser(u);
  }

  updateUser(name, { password, email, role }) {
    const u = this.users.get()[name];
    if (!u) throw new HttpError(404, `user ${name} not found`);
    if (role !== undefined) {
      if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
      u.role = role;
    }
    if (email !== undefined) u.email = email;
    if (password !== undefined) {
      if (String(password).length < 4) throw new HttpError(400, 'password must have at least 4 characters');
      u.hash = this.hashPassword(password);
    }
    this.users.save();
    return this.publicUser(u);
  }

  deleteUser(name) {
    if (!this.users.get()[name]) throw new HttpError(404, `user ${name} not found`);
    // only the local account's tokens - a portal account of the same name keeps its own
    this.tokens.update((list) => list.filter((t) => t.user !== name || this.sourceOf(t) !== 'local'));
    this.users.update((d) => { delete d[name]; });
  }

  /** Check credentials of the built-in admin or a stored user. Returns identity or null. */
  /**
   * Local users first, then (when attached to the AI Tools Portal) the portal account
   * with the role the portal granted in this app.
   */
  async checkCredentialsAsync(name, password) {
    const local = this.checkCredentials(name, password);
    if (local) return local;
    const portal = this.app.portal;
    return portal && portal.enabled ? portal.verifyPassword(name, password) : null;
  }

  /** Basic auth with portal credentials (docker/git/npm CLI): resolved before the synchronous checks. */
  async portalPreauth(req) {
    const portal = this.app.portal;
    if (!portal || !portal.enabled || req._identity !== undefined) return;
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (!basic) return;
    const raw = Buffer.from(basic[1], 'base64').toString('utf8');
    const i = raw.indexOf(':');
    if (i < 0) return;
    const user = raw.slice(0, i);
    const pass = raw.slice(i + 1);
    if (this.checkCredentials(user, pass) || this.tokenIdentity(pass)) return; // local accounts and tokens win
    const id = await portal.verifyPassword(user, pass);
    if (id) {
      this.syncPortalRole(id.name, id.role);
      req._identity = id;
    }
  }

  checkCredentials(name, password) {
    const c = this.app.config;
    if (name === c.adminUser && safeEqual(password, c.adminPassword)) return { name, role: 'admin', source: 'builtin' };
    const u = this.users.get()[name];
    if (u && this.verifyPassword(password, u.hash)) return { name, role: u.role, source: 'local' };
    return null;
  }

  /** Longest lifetime (seconds) of tokens and SSH keys of portal accounts (RR_PORTAL_CREDENTIAL_TTL_DAYS, default 30). */
  portalCredentialTtl() {
    const days = Number(this.app.config.portalCredentialTtlDays);
    return Math.round((days > 0 ? days : DEFAULT_PORTAL_CREDENTIAL_DAYS) * 86400);
  }

  /**
   * Source of a stored credential (token / SSH key). Older records have none: the built-in admin
   * name, then a local user of that name, otherwise a portal account.
   */
  sourceOf(rec) {
    if (rec.source && SOURCES.includes(rec.source)) return rec.source;
    if (rec.user === this.app.config.adminUser) return 'builtin';
    if (rec.user === 'api-token' && rec.role === 'admin' && !this.users.get()[rec.user]) return 'api_token';
    return this.users.get()[rec.user] ? 'local' : 'portal';
  }

  /** Does a stored credential belong to the caller (same name and the same kind of account)? */
  owns(identity, rec) {
    return !!identity && rec.user === identity.name && this.sourceOf(rec) === (identity.source || 'local');
  }

  /**
   * Effective role of a stored credential, or null when it no longer grants anything.
   *   builtin   admin while the name is still the built-in administrator
   *   local     the user's current role (deleted users get nothing)
   *   portal    the role snapshot taken when it was issued - never more
   *   legacy    (no source) the lower of the snapshot and the role its name resolves to today
   */
  credentialRole(rec) {
    const c = this.app.config;
    const u = this.users.get()[rec.user];
    if (rec.source === 'builtin') return rec.user === c.adminUser ? 'admin' : null;
    if (rec.source === 'local') return u ? u.role : null;
    if (rec.source === 'portal' || rec.source === 'api_token') return ROLES.includes(rec.role) ? rec.role : null;
    const current = rec.user === c.adminUser ? 'admin' : u ? u.role : rec.role;
    if (!current) return null;
    return rec.role ? minRole(rec.role, current) : current;
  }

  /** Expiry of a stored credential; portal credentials never live longer than portalCredentialTtl(). */
  credentialExpires(rec) {
    let exp = rec.expires ? Date.parse(rec.expires) : Infinity;
    if (this.sourceOf(rec) === 'portal') exp = Math.min(exp, Date.parse(rec.created || 0) + this.portalCredentialTtl() * 1000);
    return exp;
  }

  /** Identity of a stored credential (token / SSH key record), null when expired or without a role. */
  credentialIdentity(rec) {
    if (this.credentialExpires(rec) <= Date.now()) return null;
    const role = this.credentialRole(rec);
    if (!role) return null;
    return { name: rec.user, role, source: this.sourceOf(rec) };
  }

  /**
   * A portal account was seen with `role` (signed header or portal password): its tokens and SSH keys
   * with a higher role snapshot are lowered, so a demotion in the portal reaches stored credentials.
   */
  syncPortalRole(name, role) {
    if (!this._portalRoles) this._portalRoles = new Map();
    if (this._portalRoles.get(name) === role) return;
    this._portalRoles.set(name, role);
    if (this._portalRoles.size > 5000) this._portalRoles.clear();
    const lower = (list) => {
      let changed = false;
      for (const r of list) {
        if (r.user !== name || this.sourceOf(r) !== 'portal' || !r.role) continue;
        if ((ROLE_LEVEL[r.role] || 0) > (ROLE_LEVEL[role] || 0)) { r.role = role; r.source = 'portal'; changed = true; }
      }
      return changed;
    };
    if (lower(this.tokens.get())) this.tokens.save();
    const keys = this.app.sshKeys && this.app.sshKeys.store;
    if (keys && lower(keys.get())) keys.save();
  }

  /**
   * Latest expiry (ms) of credentials the caller may mint: a portal credential used to create another one never
   * extends its own lifetime (no endless chain of 30-day tokens). Infinity when unbounded.
   */
  parentExpiry(identity) {
    if (!identity || identity.source !== 'portal' || !identity.tokenId) return Infinity;
    const rec = this.tokens.get().find((t) => t.id === identity.tokenId);
    return rec ? this.credentialExpires(rec) : Date.now();
  }

  issueToken({ user, role, source = 'local', name = '', readonly = false, ttlSeconds = 0, kind = 'token', notAfter = Infinity }) {
    if (!SOURCES.includes(source)) throw new HttpError(400, `invalid identity source ${source}`);
    // portal accounts live outside the registry: their tokens always expire
    if (source === 'portal') {
      const max = this.portalCredentialTtl();
      ttlSeconds = ttlSeconds > 0 ? Math.min(ttlSeconds, max) : max;
    }
    if (Number.isFinite(notAfter)) {
      const left = Math.floor((notAfter - Date.now()) / 1000);
      if (left <= 0) throw new HttpError(401, 'credential expired');
      ttlSeconds = ttlSeconds > 0 ? Math.min(ttlSeconds, left) : left;
    }
    const token = `rr_${crypto.randomBytes(24).toString('base64url')}`;
    const rec = {
      id: crypto.randomBytes(6).toString('hex'),
      name: name || kind,
      kind,
      user,
      source,
      role,
      readonly: !!readonly,
      hash: sha256(token),
      preview: `${token.slice(0, 7)}…${token.slice(-4)}`,
      created: new Date().toISOString(),
      expires: ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null,
      lastUsed: null,
    };
    this.tokens.update((list) => {
      const now = Date.now();
      const alive = list.filter((t) => !t.expires || Date.parse(t.expires) > now);
      alive.push(rec);
      return alive;
    });
    return { token, ...this.publicToken(rec) };
  }

  publicToken(t) {
    const { hash, ...rest } = t;
    rest.source = this.sourceOf(t);
    const exp = this.credentialExpires(t);
    rest.expires = Number.isFinite(exp) ? new Date(exp).toISOString() : null;
    return rest;
  }

  /** Tokens of the caller (null = all, admins). */
  listTokens(identity) {
    return this.tokens.get().filter((t) => !identity || this.owns(identity, t)).map((t) => this.publicToken(t));
  }

  /** Stored token record by id or by the token itself. */
  findToken(idOrToken) {
    const h = sha256(idOrToken);
    return this.tokens.get().find((t) => t.id === idOrToken || t.hash === h) || null;
  }

  revokeToken(idOrToken) {
    const h = sha256(idOrToken);
    const before = this.tokens.get().length;
    this.tokens.update((list) => list.filter((t) => t.id !== idOrToken && t.hash !== h));
    return before !== this.tokens.get().length;
  }

  /** Identity of an access token (or the api_token); null when unknown / expired. */
  tokenIdentity(tok, { touch = false } = {}) {
    const c = this.app.config;
    if (!tok) return null;
    if (c.apiToken && safeEqual(tok, c.apiToken)) return { name: 'api-token', role: 'admin', source: 'api_token', via: 'api_token' };
    const rec = this.tokens.get().find((t) => t.hash === sha256(tok));
    if (!rec) return null;
    const id = this.credentialIdentity(rec);
    if (!id) return null;
    // Avoid writing the token file on every request.
    if (touch && (!rec.lastUsed || Date.now() - Date.parse(rec.lastUsed) > 60000)) {
      rec.lastUsed = new Date().toISOString();
      this.tokens.save();
    }
    return { ...id, readonly: !!rec.readonly, tokenId: rec.id, via: 'token' };
  }

  /** Identify the caller of a request (Bearer token, Basic auth) - null when anonymous. */
  authenticate(req) {
    if (req._identity !== undefined) return req._identity;
    let id = null;
    const h = req.headers.authorization || '';
    const c = this.app.config;
    const bearer = /^Bearer\s+(.+)$/i.exec(h);
    const basic = /^Basic\s+(.+)$/i.exec(h);
    if (bearer) {
      id = this.tokenIdentity(bearer[1].trim(), { touch: true });
      if (!id) throw new HttpError(401, 'invalid or expired token');
    } else if (basic) {
      const raw = Buffer.from(basic[1], 'base64').toString('utf8');
      const i = raw.indexOf(':');
      const user = raw.slice(0, i);
      const pass = raw.slice(i + 1);
      id = this.checkCredentials(user, pass);
      if (id) id.via = 'basic';
      // `docker login -u <user> -p <token>`: a token (or the api_token) as the password
      else id = this.tokenIdentity(pass);
      if (!id) throw new HttpError(401, 'invalid credentials');
    } else if (this.app.portal && this.app.portal.enabled) {
      // signed identity of a user logged in to the AI Tools Portal (single sign-on)
      id = this.app.portal.identityFromHeader(req);
    }
    if (id && id.source === 'portal' && id.via !== 'token') this.syncPortalRole(id.name, id.role);
    req._identity = id;
    return id;
  }

  can(identity, level, repo) {
    const need = LEVELS[level] || 3;
    if (!identity) {
      const s = this.app.stores.settings.get();
      return need === 1 && s.anonymousRead !== false && (!repo || repo.public !== false);
    }
    let have = identity.readonly ? 1 : ROLE_LEVEL[identity.role] || 0;
    // per-repository access list overrides the global role (admins are never restricted)
    if (repo && repo.acl && identity.role !== 'admin' && Object.prototype.hasOwnProperty.call(repo.acl, identity.name)) {
      const lvl = ACL_LEVEL[repo.acl[identity.name]] ?? 0;
      have = identity.readonly ? Math.min(1, lvl) : lvl;
    } else if (repo && repo.public === false && repo.acl && Object.keys(repo.acl).length && identity.role !== 'admin') {
      // private repository with an access list: users not on the list get nothing
      have = 0;
    }
    return have >= need;
  }

  /** Can the identity be recorded as the owner of a new item? */
  recordable(identity) {
    return !!identity && !!identity.name;
  }

  /**
   * Is the identity one of `owners`? The names of the built-in admin and of the api_token never make anybody
   * else an owner (a portal or local account with such a name gets nothing from items they created).
   */
  isOwner(identity, owners) {
    if (!identity || !identity.name) return false;
    if ((identity.name === this.app.config.adminUser && identity.source !== 'builtin') || (identity.name === 'api-token' && identity.source !== 'api_token')) return false;
    return (owners || []).includes(identity.name);
  }

  /**
   * May `identity` change an item (package, image, file tree, ...) of `repo` owned by `owners`?
   * Administrators may change everything; publishers only items they own or maintain. Items without owners
   * (created before ownership was recorded) belong to administrators.
   */
  canModify(identity, repo, owners) {
    if (!identity || !this.can(identity, 'publish', repo)) return false;
    if (identity.role === 'admin') return true;
    return this.isOwner(identity, owners);
  }

  /** Throw 403 unless canModify(). */
  requireOwner(identity, repo, owners, what) {
    if (this.canModify(identity, repo, owners)) return;
    if (!identity) throw new HttpError(401, 'authentication required');
    const list = (owners || []).length ? owners.join(', ') : 'administrators';
    throw new HttpError(403, `forbidden: ${what} is owned by ${list}`, { owners: owners || [] });
  }

  /** Throw 401/403 unless the request may perform `level` (none|user|read|publish|admin). */
  require(req, level, repo) {
    const id = this.authenticate(req);
    if (level === 'none') return id;
    if (level === 'user') {
      if (!id) throw new HttpError(401, 'authentication required', { hint: 'use Bearer token or Basic auth' });
      return id;
    }
    if (!this.can(id, level, repo)) {
      if (!id) throw new HttpError(401, 'authentication required');
      throw new HttpError(403, `forbidden: ${level} permission required`);
    }
    return id;
  }
}

module.exports = { Auth, ROLES, SOURCES, sha256, minRole };
