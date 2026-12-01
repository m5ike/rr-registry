'use strict';
// Ownership of items inside docker and generic repositories (npm packages use their `maintainers`,
// git repositories their own owner / collaborators):
//   docker   one record per image name ("team/app")       <data>/repos/<repo>/_owners.json
//   generic  one record per top-level entry of the tree   <data>/repos/<repo>/.rr-owners.json
//            ("/myapp/1.0/a.tgz" -> "myapp", "/readme.txt" -> "readme.txt"; the file is hidden from clients)
// Record: { owner, maintainers: [names], created, updated }. The first publisher of a new item becomes its
// owner; items without a record (older than ownership) belong to administrators. Owners and maintainers
// may write the item; owners and administrators manage the record. The names of the built-in admin and
// of the api_token never grant ownership to other accounts (Auth.isOwner).
const path = require('path');
const { HttpError } = require('./util/http');
const { readJsonFile, writeAtomic } = require('./util/store');

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,99}$/;

function cleanNames(list, field = 'maintainers') {
  const arr = Array.isArray(list) ? list : String(list || '').split(',');
  const out = [];
  for (const raw of arr) {
    const n = String(raw && typeof raw === 'object' ? raw.name : raw || '').trim();
    if (!n) continue;
    if (!NAME_RE.test(n)) throw new HttpError(422, `invalid user name in ${field}: ${n}`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

class OwnerStore {
  constructor(file) {
    this.file = file;
  }

  all() {
    try {
      const d = readJsonFile(this.file, {});
      return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch {
      return {};
    }
  }

  get(item) {
    const r = this.all()[item];
    return r ? { owner: r.owner || null, maintainers: r.maintainers || [], created: r.created || null, updated: r.updated || null } : null;
  }

  /** Names allowed to write the item ([] = administrators only). */
  owners(item) {
    const r = this.get(item);
    return r ? [r.owner, ...r.maintainers].filter(Boolean) : [];
  }

  save(data) {
    writeAtomic(this.file, JSON.stringify(data, null, 2) + '\n');
  }

  /** Record the first publisher of a new item (no-op when it already has a record). */
  claim(item, identity, auth) {
    if (!auth.recordable(identity)) return;
    const d = this.all();
    if (d[item]) return;
    const now = new Date().toISOString();
    d[item] = { owner: identity.name, maintainers: [], created: now, updated: now };
    this.save(d);
  }

  /** Set owner and/or maintainers; an empty owner and no maintainers drops the record (administrators only). */
  set(item, { owner, maintainers } = {}) {
    const d = this.all();
    const cur = d[item] || { owner: null, maintainers: [], created: new Date().toISOString() };
    if (owner !== undefined) {
      const o = String(owner || '').trim();
      if (o && !NAME_RE.test(o)) throw new HttpError(422, `invalid owner ${o}`);
      cur.owner = o || null;
    }
    if (maintainers !== undefined) cur.maintainers = cleanNames(maintainers).filter((n) => n !== cur.owner);
    cur.updated = new Date().toISOString();
    if (!cur.owner && !cur.maintainers.length) delete d[item];
    else d[item] = cur;
    this.save(d);
    return d[item] ? this.get(item) : null;
  }

  remove(item) {
    const d = this.all();
    if (!d[item]) return;
    delete d[item];
    this.save(d);
  }

  /** Drop records of items that no longer exist. */
  prune(exists) {
    const d = this.all();
    let changed = false;
    for (const k of Object.keys(d)) if (!exists(k)) { delete d[k]; changed = true; }
    if (changed) this.save(d);
  }
}

/** Top-level entry of a generic repository path ("/a/b/c.txt" -> "a"); null for the root. */
function topEntry(rel) {
  const segs = String(rel || '').replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  return segs.length ? segs[0] : null;
}

const GENERIC_OWNERS_FILE = '.rr-owners.json';
const DOCKER_OWNERS_FILE = '_owners.json';

function genericOwners(dir) {
  return new OwnerStore(path.join(dir, GENERIC_OWNERS_FILE));
}
function dockerOwners(dir) {
  return new OwnerStore(path.join(dir, DOCKER_OWNERS_FILE));
}

module.exports = { OwnerStore, cleanNames, topEntry, genericOwners, dockerOwners, GENERIC_OWNERS_FILE, DOCKER_OWNERS_FILE, NAME_RE };
