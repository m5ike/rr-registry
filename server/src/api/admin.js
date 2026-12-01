'use strict';
// Management REST API (/api/v1). Routes are built from api/spec.json - every operation in the
// spec must have a handler here, so the generated client libraries always match the server.
const { HttpError, send, sendJson, readBody, readJson, baseUrl, mimeType } = require('../util/http');
const fs = require('fs');
const files = require('../repos/files');
const { checkQuota, assertMutable, invalidate } = require('../policies');
const { githubList } = require('../util/git');
const { publicRule, globToRegex } = require('../plugins/router');
const { EVENT_TYPES } = require('../events');
const { templates, GITIGNORE, licenseText } = require('../repos/git-templates');

/** Optional capabilities clients can detect (GET /status, GET /auth/whoami). */
const FEATURES = ['git.branches', 'git.pulls', 'git.issues', 'git.tags', 'git.releases', 'git.contents', 'git.visibility', 'git.move', 'ssh'];

function compile(spec) {
  return spec.operations
    .map((op) => {
      const keys = [];
      const re = op.path.split('/').map((seg) => {
        if (seg.startsWith(':')) { keys.push(seg.slice(1)); return '([^/]+)'; }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('/');
      return { op, keys, re: new RegExp(`^${spec.basePath}${re}/?$`) };
    })
    .sort((a, b) => a.keys.length - b.keys.length);
}

function bool(v) {
  return v === true || v === 'true' || v === '1' || v === 1 || v === 'yes';
}

const IMPORT_LIMIT = Number(process.env.RR_IMPORT_MAX_MB || 20480) * 1024 * 1024;

function createHandlers(app) {
  const dockerRepo = (name) => {
    const h = app.repoHandler(name);
    if (h.conf.type !== 'docker') throw new HttpError(400, `repository ${name} is not a docker repository`);
    return h;
  };
  const gitRepo = (name) => {
    const h = app.repoHandler(name);
    if (h.conf.type !== 'git') throw new HttpError(400, `repository ${name} is not a git repository`);
    return h;
  };
  /** [handler, canonical name] of a git repository the caller may access with `need` (read | write | admin). */
  const git = (params, identity, need) => {
    const h = gitRepo(params.repo);
    return [h, h.access(params.name, identity, need)];
  };
  /** Requests on the git type host (git-registry.<domain>) get URLs without /git. */
  const direct = (req, params) => req._typeHostType === 'git' && app.typeHosts.repoFor('git') === params.repo;
  /** Handler of a repository the caller may write files into (query.path); generic: per-entry ownership. */
  const filesWrite = (repo, p, identity) => {
    const h = app.repoHandler(repo);
    const admin = identity.role === 'admin' && !identity.readonly;
    if (h.conf.type !== 'generic') {
      if (!admin) throw new HttpError(403, 'forbidden: only administrators can change files of this repository type');
      return h;
    }
    if (!admin && h.conf.allowPublish === false) throw new HttpError(403, 'publishing disabled');
    h.requireWrite(identity, p || '/');
    return h;
  };
  /** Owner record of an item: npm package, docker image or generic top-level entry. */
  const ownersOf = (repo, item, identity) => {
    const h = app.repoHandler(repo);
    item = String(item || '').trim();
    if (!item) throw new HttpError(400, 'item is required (package, image name or top-level path)');
    if (h.conf.type === 'npm') {
      const doc = h.getPackage(item);
      const names = h.owners(doc);
      return { repo, type: 'npm', item, owner: names[0] || null, maintainers: names.slice(1), owners: names, write: h.canWrite(identity, doc) };
    }
    if (h.conf.type === 'docker') {
      const o = h.ownership(item);
      return { repo, type: 'docker', ...o, exists: h.imageExists(item), write: h.canWrite(identity, item) };
    }
    if (h.conf.type === 'generic') {
      const o = h.ownership(item);
      if (!o.item) throw new HttpError(400, 'the repository root has no owner');
      return { repo, type: 'generic', ...o, exists: h.entryExists(o.item), write: h.canWrite(identity, o.item) };
    }
    if (h.conf.type === 'git') throw new HttpError(400, 'git repositories: see GET /repos/:repo/git/:name (owner, collaborators)');
    throw new HttpError(400, `${h.conf.type} repositories have no item ownership`);
  };
  const npmRepo = (name) => {
    const h = app.repoHandler(name);
    if (h.conf.type !== 'npm') throw new HttpError(400, `repository ${name} is not an npm repository`);
    return h;
  };

  return {
    // ---- system ----
    status: ({ req, identity }) => app.status(baseUrl(req, app.config), identity),
    getSpec: () => app.spec,
    listClients: ({ req }) => app.clientList(baseUrl(req, app.config)),
    rebuildClients: async ({ identity }) => {
      const r = await app.rebuildClients();
      app.audit(identity, 'rebuild-clients', r.packages.map((p) => `${p.name}@${p.version}`).join(', '));
      return r;
    },
    getLogs: ({ query }) => {
      const limit = Math.min(Number(query.limit) || 100, 1000);
      const type = query.type || 'all';
      return {
        requests: type === 'audit' ? [] : app.logs.requests.slice(-limit).reverse(),
        audit: type === 'requests' ? [] : app.logs.audit.slice(-limit).reverse(),
      };
    },
    listPlugins: () => app.plugins.info(),
    listTasks: () => app.scheduler.list(),
    runTask: async ({ params, identity }) => {
      const t = await app.scheduler.run(params.id);
      if (!t) throw new HttpError(404, `task ${params.id} not found`);
      app.audit(identity, 'run-task', params.id);
      return t;
    },

    // ---- auth ----
    login: async ({ body }) => {
      const id = await app.auth.checkCredentialsAsync(body.username, body.password);
      if (!id) throw new HttpError(401, 'invalid username or password');
      const t = app.auth.issueToken({ user: id.name, role: id.role, source: id.source || 'local', name: body.tokenName || 'login session', kind: 'session', ttlSeconds: Number(body.ttl) || 12 * 3600 });
      app.audit(id, 'login', 'api');
      return { token: t.token, user: { name: id.name, role: id.role }, expires: t.expires };
    },
    logout: ({ identity }) => {
      if (identity.tokenId) app.auth.revokeToken(identity.tokenId);
      return { ok: true };
    },
    whoami: ({ identity }) => ({ name: identity.name, role: identity.role, readonly: !!identity.readonly, via: identity.via, source: identity.source || null, version: app.config.version, features: FEATURES }),

    // ---- repositories ----
    // public browser of a repository: design, editor options and public URLs (all three URL masks)
    getRepoBrowser: ({ req, params }) => {
      const conf = app.repoConfig(params.repo);
      const base = baseUrl(req, app.config);
      const type = conf.type === 'group' ? app.typeHosts.typeOf(conf) || 'generic' : conf.type;
      let main;
      try { main = new URL(base); } catch { main = new URL('http://localhost'); }
      const port = main.port ? `:${main.port}` : '';
      const th = app.typeHosts.list(base).find((t) => t.type === type);
      // the domain of the registry: registry.example.com -> example.com; an IP / localhost -> localhost
      const hn = main.hostname;
      const domain = /^[\d.]+$|^\[/.test(hn) || !hn.includes('.') ? 'localhost' : hn.split('.').slice(1).join('.');
      const name = app.typeHosts.appId;
      const urls = [
        { mask: '<typ>-registry.<doména>/<repozitář>/', url: th ? `${th.url}${encodeURIComponent(conf.name)}/` : `${main.protocol}//${type}-${name}.${domain}${port}/${encodeURIComponent(conf.name)}/` },
        { mask: '<repozitář>.<typ>.registry.<doména>/', url: `${main.protocol}//${conf.name.toLowerCase()}.${conf.type === 'group' ? 'group' : type}.${name}.${domain}${port}/` },
        { mask: 'registry.<doména>/<typ>/<repozitář>/', url: `${base}/${conf.type === 'group' ? 'group' : type}/${encodeURIComponent(conf.name)}/` },
      ];
      return { repo: conf.name, type, config: app.browser.config(conf), meta: app.browser.meta(), urls };
    },
    listRepos: ({ identity }) => app.listRepos().filter((r) => app.auth.can(identity, 'read', r)).map((r) => app.publicRepoInfo(app.repoInfo(r.name), identity)),
    createRepo: ({ body, identity }) => {
      const r = app.createRepo(body);
      app.audit(identity, 'create-repo', r.name);
      return r;
    },
    getRepo: ({ params, identity }) => app.publicRepoInfo(app.repoInfo(params.repo, true), identity),
    updateRepo: ({ params, body, identity }) => {
      const r = app.updateRepo(params.repo, body);
      app.audit(identity, 'update-repo', r.name);
      return r;
    },
    deleteRepo: ({ params, query, identity }) => {
      app.deleteRepo(params.repo, bool(query.purge));
      app.audit(identity, 'delete-repo', params.repo);
      return { ok: true };
    },
    runCleanup: ({ params, body, identity }) => app.runCleanup(params.repo, { dryRun: bool(body.dryRun), policy: body.policy }, identity),
    getRepoStats: ({ params, query }) => app.statsStore.get(params.repo, { top: query.top }),

    // ---- packages ----
    listPackages: ({ params, query, identity }) => app.repoHandler(params.repo).listPackages(query.q || '', identity),
    // ---- docker ----
    listImages: ({ params, identity }) => {
      const h = dockerRepo(params.repo);
      return h.images().map((i) => ({ ...i, write: h.canWrite(identity, i.name) }));
    },
    listImageTags: ({ params }) => dockerRepo(params.repo).tagDetails(params.image),
    deleteImageTag: ({ params, identity }) => {
      const h = dockerRepo(params.repo);
      h.requireWrite(identity, params.image);
      assertMutable(h.conf, 'deleting images');
      h.deleteTag(params.image, params.tag);
      app.events.emit('docker.delete', { repo: params.repo, name: params.image, ref: params.tag }, identity);
      app.audit(identity, 'docker-delete', `${params.repo}/${params.image}:${params.tag}`);
    },
    dockerGc: ({ params, body, identity }) => {
      const r = dockerRepo(params.repo).gc({ untagged: bool(body && body.untagged) });
      invalidate(dockerRepo(params.repo));
      app.audit(identity, 'docker-gc', `${params.repo}: ${r.blobs} blobs, ${r.manifests} manifests`);
      return r;
    },
    // ---- git ----
    // Every git operation checks the repository level too (private repositories, owner, collaborators):
    // read = see / clone, write = push-like changes, admin = settings, visibility, move, delete.
    listGitRepos: ({ params, query, identity }) => gitRepo(params.repo).list(query.q || '', identity),
    // names, or the content of one template (?gitignore=Node | ?license=MIT&holder=...)
    gitTemplates: ({ query }) => {
      if (query.gitignore) {
        if (!GITIGNORE[query.gitignore]) throw new HttpError(404, `unknown .gitignore template ${query.gitignore}`);
        return { name: query.gitignore, content: GITIGNORE[query.gitignore] };
      }
      if (query.license) {
        const content = licenseText(query.license, String(query.holder || 'the authors').slice(0, 100));
        if (!content) throw new HttpError(404, `unknown licence ${query.license}`);
        return { name: query.license, content };
      }
      return templates();
    },
    createGitRepo: async ({ req, params, body, identity }) => {
      const h = gitRepo(params.repo);
      if (h.conf.allowPublish === false) throw new HttpError(403, `repository ${params.repo} does not allow publishing`);
      // imports reach out to arbitrary URLs (incl. file://) - admin only
      if (body.importUrl && identity.role !== 'admin') throw new HttpError(403, 'only admin can import or mirror repositories');
      const g = await h.create(body.name, body, identity);
      return h.info(g.name, baseUrl(req, app.config), { identity, direct: direct(req, params) });
    },
    githubImport: async ({ params, body, identity }) => {
      const h = gitRepo(params.repo);
      const owner = String(body.owner || '').trim();
      const token = body.token || '';
      const kind = body.kind || (owner ? 'auto' : 'mine');
      if (!owner && kind !== 'mine') throw new HttpError(400, 'owner (GitHub user or organization) is required');
      if (kind === 'mine' && !token) throw new HttpError(400, 'token is required to list your own repositories');
      const opts = { token, apiUrl: body.apiUrl };
      const limit = Math.min(Number(body.limit) || 100, 1000);
      let list;
      if (kind === 'mine') list = await githubList('/user/repos?affiliation=owner,organization_member', opts, limit);
      else if (kind === 'org') list = await githubList(`/orgs/${encodeURIComponent(owner)}/repos?type=all`, opts, limit);
      else if (kind === 'user') list = await githubList(`/users/${encodeURIComponent(owner)}/repos?type=owner`, opts, limit);
      else {
        try { list = await githubList(`/orgs/${encodeURIComponent(owner)}/repos?type=all`, opts, limit); } catch (e) {
          if (e.status !== 404) throw e;
          list = await githubList(`/users/${encodeURIComponent(owner)}/repos?type=owner`, opts, limit);
        }
      }
      const re = body.filter ? globToRegex(body.filter) : null;
      const selected = list.filter((r) => (body.includeForks || !r.fork) && (body.includeArchived || !r.archived) && (!re || re.test(r.name)));
      const results = [];
      for (const r of selected) {
        const name = body.prefix === '' ? r.name : `${body.prefix || r.owner.login}/${r.name}`;
        if (h.exists(name)) { results.push({ name, status: 'exists' }); continue; }
        try {
          await h.create(name, {
            importUrl: r.clone_url, mirror: body.mirror !== false, interval: body.interval ?? 3600, ttl: body.ttl ?? 300,
            token: token || undefined, username: 'x-access-token', description: r.description || '',
          }, identity);
          results.push({ name, status: 'created', private: r.private, from: r.html_url });
        } catch (e) {
          results.push({ name, status: 'error', error: e.message });
        }
      }
      app.audit(identity, 'github-import', `${params.repo} <- ${owner || 'me'}: ${results.filter((x) => x.status === 'created').length} created`);
      return { owner: owner || null, found: list.length, selected: selected.length, results };
    },
    getGitRepo: ({ req, params, identity }) => {
      const [h, name] = git(params, identity, 'read');
      return h.info(name, baseUrl(req, app.config), { identity, direct: direct(req, params) });
    },
    updateGitRepo: async ({ req, params, body, identity }) => {
      const [h, name] = git(params, identity, 'admin');
      // mirrors fetch from arbitrary URLs (incl. file://) - registry administrators only
      if (body.mirror !== undefined && identity.role !== 'admin') throw new HttpError(403, 'only admin can configure mirrors');
      await h.update(name, body, identity);
      return h.info(name, baseUrl(req, app.config), { identity, direct: direct(req, params) });
    },
    deleteGitRepo: ({ params, identity }) => {
      const [h, name] = git(params, identity, 'admin');
      assertMutable(h.conf, 'deleting git repositories');
      return h.remove(name, identity);
    },
    moveGitRepo: async ({ req, params, body, identity }) => {
      const [h, name] = git(params, identity, 'admin');
      const r = await h.move(name, body, identity);
      return gitRepo(r.repo).info(r.name, baseUrl(req, app.config), { identity, direct: direct(req, { repo: r.repo }) });
    },
    setGitAccess: ({ params, body, identity }) => {
      const [h, name] = git(params, identity, 'admin');
      return h.setAccess(name, body, identity);
    },
    gitCommits: ({ params, query, identity }) => { const [h, name] = git(params, identity, 'read'); return h.commits(name, query); },
    gitCommit: ({ params, identity }) => { const [h, name] = git(params, identity, 'read'); return h.commitDetail(name, params.sha); },
    gitTree: ({ params, query, identity }) => { const [h, name] = git(params, identity, 'read'); return h.tree(name, query); },
    gitBlob: async ({ res, params, query, identity }) => {
      const [h, name] = git(params, identity, 'read');
      const data = await h.blob(name, query);
      send(res, 200, data, { 'content-type': mimeType(String(query.path || '')), 'content-disposition': `inline; filename="${String(query.path || 'file').split('/').pop()}"`, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" });
    },
    gitArchive: async ({ res, params, query, identity }) => {
      const [h, name] = git(params, identity, 'read');
      const a = await h.archive(name, query);
      app.statsStore.hit(params.repo, name);
      send(res, 200, a.data, { 'content-type': a.file.endsWith('.zip') ? 'application/zip' : 'application/gzip', 'content-disposition': `attachment; filename="${a.file}"` });
    },
    gitSync: ({ params, body, identity }) => { const [h, name] = git(params, identity, 'admin'); return h.sync(name, ['pull', 'push', 'both'].includes(body.direction) ? body.direction : 'both', identity); },
    // ---- git: branches, tags ----
    listGitBranches: ({ params, query, identity }) => {
      const [h, name] = git(params, identity, 'read');
      return bool(query.detailed) ? h.branchList(name) : h.listBranches(name);
    },
    createGitBranch: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.createBranch(name, body, identity, baseUrl(req, app.config)); },
    updateGitBranch: async ({ req, params, body, identity }) => {
      let [h, name] = git(params, identity, 'write');
      let branch = params.branch;
      if (body.name !== undefined && body.name !== branch) branch = (await h.renameBranch(name, branch, body.name, identity, baseUrl(req, app.config))).name;
      if (body.default === true || body.default === 'true' || body.protected !== undefined) {
        [h, name] = git(params, identity, 'admin');
        const m = h.meta(name);
        const upd = {};
        if (body.default === true || body.default === 'true') upd.defaultBranch = branch;
        if (body.protected !== undefined) {
          const set = new Set(m.protectedBranches || []);
          if (body.protected === true || body.protected === 'true') set.add(branch); else set.delete(branch);
          upd.protectedBranches = [...set];
        }
        await h.update(name, upd, identity);
      }
      return (await h.branchList(name)).find((b) => b.name === branch) || { name: branch };
    },
    deleteGitBranch: ({ req, params, identity }) => { const [h, name] = git(params, identity, 'write'); return h.deleteBranch(name, params.branch, identity, baseUrl(req, app.config)); },
    listGitTags: ({ params, identity }) => { const [h, name] = git(params, identity, 'read'); return h.tagList(name); },
    createGitTag: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.createTag(name, body, identity, baseUrl(req, app.config)); },
    deleteGitTag: ({ req, params, identity }) => { const [h, name] = git(params, identity, 'write'); return h.deleteTag(name, params.tag, identity, baseUrl(req, app.config)); },
    // ---- git: releases ----
    listGitReleases: ({ req, params, identity }) => {
      const [h, name] = git(params, identity, 'read');
      return h.listReleases(name, { includeDrafts: h.permissions(name, identity).write }, baseUrl(req, app.config));
    },
    createGitRelease: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.createRelease(name, body, identity, baseUrl(req, app.config)); },
    getGitRelease: ({ req, params, identity }) => {
      const [h, name] = git(params, identity, 'read');
      return h.getRelease(name, params.id, { includeDrafts: h.permissions(name, identity).write }, baseUrl(req, app.config));
    },
    getGitReleaseByTag: ({ req, params, identity }) => {
      const [h, name] = git(params, identity, 'read');
      return h.getRelease(name, null, { tag: params.tag, includeDrafts: h.permissions(name, identity).write }, baseUrl(req, app.config));
    },
    updateGitRelease: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.updateRelease(name, params.id, body, identity, baseUrl(req, app.config)); },
    deleteGitRelease: ({ params, identity }) => { const [h, name] = git(params, identity, 'write'); return h.deleteRelease(name, params.id, identity); },
    uploadGitReleaseAsset: async ({ req, params, query, identity }) => {
      const [h, name] = git(params, identity, 'write');
      const data = await readBody(req, app.config.maxBody);
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim();
      const contentType = !ct || ct === 'application/octet-stream' ? mimeType(String(query.name || '')) : ct;
      return h.uploadAsset(name, params.id, { filename: query.name, label: query.label, contentType, data }, identity, baseUrl(req, app.config));
    },
    downloadGitReleaseAsset: async ({ res, params, identity }) => {
      const [h, name] = git(params, identity, 'read');
      const a = await h.assetFile(name, params.asset);
      if (a.draft && !h.permissions(name, identity).write) throw new HttpError(404, `asset ${params.asset} not found`);
      res.writeHead(200, { 'content-type': a.contentType || 'application/octet-stream', 'content-length': a.size, 'content-disposition': `attachment; filename="${a.name.replace(/"/g, '')}"`, 'x-content-type-options': 'nosniff' });
      await new Promise((resolve, reject) => fs.createReadStream(a.file).on('error', reject).on('end', resolve).pipe(res));
    },
    deleteGitReleaseAsset: ({ params, identity }) => { const [h, name] = git(params, identity, 'write'); return h.deleteAsset(name, params.asset, identity); },
    // ---- git: files (commits from the web) ----
    putGitFile: ({ req, params, body, identity }) => {
      const [h, name] = git(params, identity, 'write');
      return h.commitFiles(name, { branch: body.branch, from: body.from, message: body.message, files: [{ path: body.path, content: body.content, encoding: body.encoding, sha: body.sha, create: body.create === true || body.create === 'true' }] }, identity, baseUrl(req, app.config));
    },
    deleteGitFile: ({ req, params, query, identity }) => {
      const [h, name] = git(params, identity, 'write');
      return h.commitFiles(name, { branch: query.branch, message: query.message, deletes: [{ path: query.path, sha: query.sha }] }, identity, baseUrl(req, app.config));
    },
    commitGitFiles: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.commitFiles(name, body, identity, baseUrl(req, app.config)); },
    // ---- git: pull requests, issues, comments (GitHub-compatible shapes) ----
    listGitPulls: ({ req, params, query, identity }) => { const [h, name] = git(params, identity, 'read'); return h.listPulls(name, query, baseUrl(req, app.config)); },
    createGitPull: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.createPull(name, body, identity, baseUrl(req, app.config)); },
    getGitPull: ({ req, params, identity }) => { const [h, name] = git(params, identity, 'read'); return h.getPull(name, params.number, baseUrl(req, app.config)); },
    updateGitPull: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.updatePull(name, params.number, body, identity, baseUrl(req, app.config)); },
    mergeGitPull: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.mergePull(name, params.number, body, identity, baseUrl(req, app.config)); },
    listGitPullComments: ({ params, identity }) => { const [h, name] = git(params, identity, 'read'); return h.listComments(name, params.number, 'pull'); },
    createGitPullComment: ({ params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.addComment(name, params.number, body, identity, 'pull'); },
    listGitIssues: ({ req, params, query, identity }) => { const [h, name] = git(params, identity, 'read'); return h.listIssues(name, query, baseUrl(req, app.config)); },
    createGitIssue: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.createIssue(name, body, identity, baseUrl(req, app.config)); },
    getGitIssue: ({ req, params, identity }) => { const [h, name] = git(params, identity, 'read'); return h.getIssue(name, params.number, baseUrl(req, app.config)); },
    updateGitIssue: ({ req, params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.updateIssue(name, params.number, body, identity, baseUrl(req, app.config)); },
    listGitIssueComments: ({ params, identity }) => { const [h, name] = git(params, identity, 'read'); return h.listComments(name, params.number); },
    createGitIssueComment: ({ params, body, identity }) => { const [h, name] = git(params, identity, 'write'); return h.addComment(name, params.number, body, identity); },
    addGitPushMirror: ({ params, body, identity }) => { const [h, name] = git(params, identity, 'admin'); return h.addPushMirror(name, body, identity); },
    deleteGitPushMirror: ({ params, identity }) => { const [h, name] = git(params, identity, 'admin'); return h.removePushMirror(name, params.id, identity); },

    // ---- SSH keys ----
    listSshKeys: ({ query, identity }) => app.sshKeys.list(identity, query.user),
    addSshKey: ({ body, identity }) => app.sshKeys.add(identity, body),
    deleteSshKey: ({ params, identity }) => app.sshKeys.remove(identity, params.id),

    uploadPackage: async ({ req, params, query, identity }) => {
      const conf = app.repoConfig(params.repo);
      if (conf.type === 'group' && !conf.deployTo) throw new HttpError(400, `group ${params.repo} has no deployTo member`);
      const repo = npmRepo(conf.type === 'group' ? conf.deployTo : params.repo);
      if (!app.auth.can(identity, 'publish', repo.conf)) throw new HttpError(403, `forbidden: publish permission required on ${repo.conf.name}`);
      const tgz = await readBody(req, app.config.maxBody);
      if (!tgz.length) throw new HttpError(400, 'empty body, send the .tgz file');
      return repo.publishTarball(tgz, identity, { tag: query.tag || 'latest' });
    },
    getPackage: ({ req, params, identity }) => {
      const repo = npmRepo(params.repo);
      const doc = repo.getPackage(params.pkg);
      const out = repo.serialize(doc, `${baseUrl(req, app.config)}${app.repoPrefix(params.repo)}`);
      // the caller's rights on this package (the web UI hides what it cannot use)
      out.access = { owners: repo.owners(doc), write: repo.canWrite(identity, doc) };
      return out;
    },
    deletePackage: ({ params, identity }) => npmRepo(params.repo).unpublish(params.pkg, identity),
    deleteVersion: ({ params, identity }) => npmRepo(params.repo).deleteVersion(params.pkg, params.version, identity),
    downloadTarball: ({ res, params }) => {
      const repo = npmRepo(params.repo);
      const doc = repo.getPackage(params.pkg);
      const v = doc['dist-tags'][params.version] || params.version;
      const m = doc.versions[v];
      if (!m) throw new HttpError(404, `version ${params.version} not found`);
      const file = m.dist.tarball.split('/').pop();
      const data = repo.tarball(params.pkg, file);
      if (!data) throw new HttpError(404, 'tarball missing');
      send(res, 200, data, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${file}"` });
    },
    deprecateVersion: ({ params, body, identity }) => npmRepo(params.repo).deprecate(params.pkg, params.version, body.message || '', identity),
    setDistTag: ({ params, body, identity }) => npmRepo(params.repo).setTag(params.pkg, params.tag, typeof body === 'string' ? body : body.version, identity),
    deleteDistTag: ({ params, identity }) => npmRepo(params.repo).deleteTag(params.pkg, params.tag, identity),

    // ---- ownership (npm packages, docker images, generic top-level entries) ----
    getOwners: ({ params, query, identity }) => ownersOf(params.repo, query.item, identity),
    setOwners: ({ params, body, identity }) => {
      const h = app.repoHandler(params.repo);
      const item = String(body.item || '').trim();
      if (!item) throw new HttpError(400, 'item is required (package, image name or top-level path)');
      const cur = ownersOf(params.repo, item, identity);
      const isAdmin = identity.role === 'admin' && !identity.readonly;
      // administrators manage everything; the owner (and for npm every maintainer, like `npm owner`) manages
      // the maintainers, only the owner or an administrator hands the item over to someone else
      if (!isAdmin) {
        if (!cur.write) app.auth.requireOwner(identity, h.conf, cur.owners, `${params.repo}/${item}`);
        if (body.owner !== undefined && String(body.owner || '') !== String(cur.owner || '') && identity.name !== cur.owner) throw new HttpError(403, 'only the owner or an administrator can transfer ownership');
        if (body.owner !== undefined && !String(body.owner || '').trim()) throw new HttpError(403, 'only an administrator can make an item administrator-owned');
      }
      if (h.conf.type === 'npm') {
        const doc = h.getPackage(item);
        const names = h.owners(doc);
        const owner = body.owner !== undefined ? String(body.owner || '').trim() : names[0] || '';
        const rest = body.maintainers !== undefined ? body.maintainers : names.slice(1);
        const list = [owner, ...(Array.isArray(rest) ? rest : String(rest).split(','))].filter(Boolean);
        if (list.length) h.setMaintainers(doc, list);
        else if (isAdmin) doc.maintainers = [];
        h.write(item, doc);
        invalidate(h);
      } else if (h.conf.type === 'docker') {
        if (!h.imageExists(item) && !h.ownerStore.get(item) && !isAdmin) throw new HttpError(404, `image ${item} not found`);
        h.ownerStore.set(item, { owner: body.owner, maintainers: body.maintainers });
      } else if (h.conf.type === 'generic') {
        const top = require('../owners').topEntry(item);
        if (!top || (!h.entryExists(top) && !isAdmin)) throw new HttpError(404, `${item} not found`);
        h.ownerStore.set(top, { owner: body.owner, maintainers: body.maintainers });
      } else {
        throw new HttpError(400, h.conf.type === 'git' ? 'git repositories: use PUT /repos/:repo/git/:name/access (owner, collaborators)' : `${h.conf.type} repositories have no item ownership`);
      }
      const r = ownersOf(params.repo, item, identity);
      app.audit(identity, 'set-owners', `${params.repo}/${r.item}: ${[r.owner, ...r.maintainers].filter(Boolean).join(', ') || 'administrators'}`);
      return r;
    },
    search: ({ query, identity }) => {
      const repos = app.listRepos().filter((r) => r.type === 'npm' && (!query.repo || r.name === query.repo) && app.auth.can(identity, 'read', r));
      const objects = [];
      for (const r of repos) objects.push(...app.repoHandler(r.name).search(query.q || '', 250, 0).objects);
      objects.sort((a, b) => b.searchScore - a.searchScore);
      return { total: objects.length, objects: objects.slice(0, Number(query.size) || 50) };
    },

    // ---- files ----
    tree: ({ params, query, identity }) => {
      const h = app.repoHandler(params.repo);
      const t = files.tree(h.dir, query.path || '/', query.depth || 1);
      // owners and the caller's write right (generic repositories: per top-level entry)
      const admin = identity && identity.role === 'admin' && !identity.readonly;
      const acc = (p) => {
        if (h.conf.type !== 'generic') return { owner: null, maintainers: [], write: !!admin };
        const o = h.ownership(p);
        return { owner: o.owner, maintainers: o.maintainers, write: h.canWrite(identity, p === '/' ? '/' : p) };
      };
      if (t.path === '/') {
        t.access = { owner: null, maintainers: [], write: h.conf.type === 'generic' ? h.app.auth.can(identity, 'publish', h.conf) : !!admin };
        for (const c of t.children || []) c.access = acc(c.path);
      } else {
        t.access = acc(t.path);
      }
      return t;
    },
    stat: ({ params, query }) => files.stat(app.repoHandler(params.repo).dir, query.path || '/'),
    readFile: ({ res, params, query }) => {
      const f = files.read(app.repoHandler(params.repo).dir, query.path);
      send(res, 200, f.data, { 'content-type': mimeType(query.path), 'content-disposition': `inline; filename="${String(query.path).split('/').pop()}"` });
    },
    // publishers may write into generic repositories (their own top-level entries); everything else is admin-only
    writeFile: async ({ req, params, query, identity }) => {
      const h = filesWrite(params.repo, query.path, identity);
      const fresh = h.isNewEntry ? h.isNewEntry(query.path) : false;
      let exists = false;
      try { exists = files.stat(h.dir, query.path).type === 'file'; } catch { /* new file */ }
      if (exists) assertMutable(h.conf, 'overwriting files');
      const data = await readBody(req, app.config.maxBody);
      checkQuota(h, data.length);
      const r = files.write(h.dir, query.path, data);
      if (fresh) h.claim(query.path, identity);
      invalidate(h);
      app.audit(identity, 'write-file', `${params.repo}${r.path}`);
      app.events.emit('file.upload', { repo: params.repo, path: r.path, size: r.size, overwritten: exists }, identity);
      return r;
    },
    deleteFile: ({ params, query, identity }) => {
      const h = filesWrite(params.repo, query.path, identity);
      assertMutable(h.conf, 'deleting files');
      files.remove(h.dir, query.path);
      if (h.pruneOwners) h.pruneOwners();
      invalidate(h);
      app.audit(identity, 'delete-file', `${params.repo}${query.path}`);
      app.events.emit('file.delete', { repo: params.repo, path: query.path }, identity);
      return { ok: true };
    },
    mkdir: ({ params, query, identity }) => {
      const h = filesWrite(params.repo, query.path, identity);
      const fresh = h.isNewEntry ? h.isNewEntry(query.path) : false;
      const r = files.mkdir(h.dir, query.path);
      if (fresh) h.claim(query.path, identity);
      return r;
    },

    // ---- routes ----
    listRoutes: () => app.router().rules().map(publicRule),
    createRoute: ({ body, identity }) => {
      const r = app.router().create(body);
      app.audit(identity, 'create-route', r.name);
      return publicRule(r);
    },
    getRoute: ({ params }) => publicRule(app.router().get(params.id)),
    updateRoute: ({ params, body, identity }) => {
      const r = app.router().update(params.id, body);
      app.audit(identity, 'update-route', r.name);
      return publicRule(r);
    },
    deleteRoute: ({ params, identity }) => {
      app.router().remove(params.id);
      app.audit(identity, 'delete-route', params.id);
      return { ok: true };
    },
    testRoute: ({ body }) => app.router().explain(body),
    listReplications: ({ query }) => app.router().listJobs({ limit: Number(query.limit) || 100, status: query.status }),
    retryReplication: ({ params, identity }) => {
      app.audit(identity, 'retry-replication', params.id);
      return app.router().retryJob(params.id);
    },

    // ---- webhooks & events ----
    listWebhooks: () => app.events.list(),
    createWebhook: ({ body, identity }) => {
      const h = app.events.create(body);
      app.audit(identity, 'create-webhook', h.name);
      return h;
    },
    updateWebhook: ({ params, body, identity }) => {
      const h = app.events.update(params.id, body);
      app.audit(identity, 'update-webhook', h.name);
      return h;
    },
    deleteWebhook: ({ params, identity }) => {
      app.events.remove(params.id);
      app.audit(identity, 'delete-webhook', params.id);
      return { ok: true };
    },
    testWebhook: ({ params }) => app.events.test(params.id),
    listWebhookDeliveries: ({ query }) => app.events.listDeliveries({ id: query.id, limit: Number(query.limit) || 100 }),
    listEvents: ({ query }) => ({
      types: EVENT_TYPES,
      events: app.events.recent.filter((e) => !query.type || e.type === query.type).slice(-(Number(query.limit) || 100)).reverse(),
    }),

    // ---- cache ----
    cacheStats: () => app.cache.stats(),
    listCache: ({ query }) => app.cache.list({ q: query.q || '', limit: Number(query.limit) || 200 }),
    purgeCache: ({ query, identity }) => {
      const removed = app.cache.purge({ expired: bool(query.expired), q: query.q || '' });
      app.audit(identity, 'purge-cache', `${removed} entries`);
      return { ok: true, removed };
    },
    deleteCacheEntry: ({ params }) => {
      if (!app.cache.delete(params.key)) throw new HttpError(404, 'cache entry not found');
      return { ok: true };
    },

    // ---- users ----
    listUsers: () => app.auth.listUsers(),
    createUser: ({ body, identity }) => {
      const u = app.auth.createUser(body);
      app.audit(identity, 'create-user', u.name);
      return u;
    },
    updateUser: ({ params, body, identity }) => {
      const u = app.auth.updateUser(params.name, body);
      app.audit(identity, 'update-user', u.name);
      return u;
    },
    deleteUser: ({ params, identity }) => {
      app.auth.deleteUser(params.name);
      app.audit(identity, 'delete-user', params.name);
      return { ok: true };
    },

    // ---- tokens ----
    listTokens: ({ identity }) => app.auth.listTokens(identity.role === 'admin' ? null : identity),
    // A token is bound to the caller's identity (name + source): it never gets the role of a same-named
    // account of another kind. Tokens of portal accounts carry the current portal role as a ceiling and
    // expire after RR_PORTAL_CREDENTIAL_TTL_DAYS (default 30).
    createToken: ({ body, identity }) => {
      let user = identity.name;
      let role = identity.role;
      let source = identity.source || 'local';
      if (body.user && body.user !== identity.name) {
        if (identity.role !== 'admin') throw new HttpError(403, 'only admin can create tokens for other users');
        const u = app.stores.users.get()[body.user];
        if (!u && body.user !== app.config.adminUser) throw new HttpError(404, `user ${body.user} not found`);
        user = body.user;
        role = u ? u.role : 'admin';
        source = u ? 'local' : 'builtin';
      }
      if (identity.readonly) throw new HttpError(403, 'read-only token cannot create tokens');
      const notAfter = user === identity.name ? app.auth.parentExpiry(identity) : Infinity;
      const t = app.auth.issueToken({ user, role, source, name: body.name || 'api', readonly: bool(body.readonly), ttlSeconds: Number(body.ttl) || 0, notAfter });
      app.audit(identity, 'create-token', `${t.name} for ${user} (${source})`);
      return t;
    },
    revokeToken: ({ params, identity }) => {
      const t = app.stores.tokens.get().find((x) => x.id === params.id);
      if (!t) throw new HttpError(404, 'token not found');
      if (identity.role !== 'admin' && !app.auth.owns(identity, t)) throw new HttpError(403, 'forbidden');
      app.auth.revokeToken(params.id);
      return { ok: true };
    },

    // ---- settings ----
    getSettings: () => app.stores.settings.get(),
    updateSettings: ({ body, identity }) => {
      const s = app.updateSettings(body);
      app.audit(identity, 'update-settings', Object.keys(body).join(', '));
      return s;
    },

    // ---- export / import ----
    transferSections: () => app.transfer.describe(),
    listExports: () => app.transfer.listExports(),
    createExport: ({ req, body, identity }) => app.transfer.createExport(body, identity, baseUrl(req, app.config)),
    downloadExport: ({ res, params }) => new Promise((resolve, reject) => {
      const m = app.transfer.exportMeta(params.id);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(m.path).size, 'content-disposition': `attachment; filename="${m.file}"` });
      fs.createReadStream(m.path).on('error', reject).pipe(res).on('finish', resolve);
    }),
    deleteExport: ({ params, identity }) => {
      app.transfer.deleteExport(params.id);
      app.audit(identity, 'delete-export', params.id);
      return { ok: true };
    },
    listImports: () => app.transfer.listImports(),
    uploadImport: ({ req, identity }) => app.transfer.receiveUpload(req, identity, IMPORT_LIMIT),
    remoteImport: ({ body, identity }) => app.transfer.receiveRemote(body, identity, IMPORT_LIMIT),
    getImport: ({ params }) => app.transfer.getImport(params.id),
    unlockImport: ({ params, body, identity }) => app.transfer.unlock(params.id, body.passphrase, identity),
    updateImport: ({ params, body, identity }) => app.transfer.updateImport(params.id, body, identity),
    runImport: ({ params, body, identity }) => app.transfer.runImport(params.id, body, identity),
    deleteImport: ({ params, identity }) => {
      app.transfer.deleteImport(params.id);
      app.audit(identity, 'delete-import', params.id);
      return { ok: true };
    },
  };
}

function createAdminApi(app) {
  const routes = compile(app.spec);
  const handlers = createHandlers(app);
  const missing = app.spec.operations.filter((o) => !handlers[o.id]).map((o) => o.id);
  if (missing.length) throw new Error(`API handlers missing for: ${missing.join(', ')}`);

  return async function handleApi(req, res, url) {
    if (req.method === 'OPTIONS') return send(res, 204, null);
    const p = url.pathname;
    let route = null;
    let m = null;
    let pathMatched = false;
    for (const r of routes) {
      const mm = r.re.exec(p);
      if (!mm) continue;
      pathMatched = true;
      if (r.op.method === req.method || (req.method === 'HEAD' && r.op.method === 'GET')) { route = r; m = mm; break; }
    }
    if (!route) throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'method not allowed' : `unknown API endpoint ${p}`);
    const params = {};
    route.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    const query = Object.fromEntries(url.searchParams);
    let repo = null;
    if (params.repo) {
      repo = app.repoConfig(params.repo);
      if (!repo) throw new HttpError(404, `repository ${params.repo} not found`);
    }
    const identity = app.auth.require(req, route.op.auth, repo);
    let body;
    if (route.op.body === 'json') body = await readJson(req, app.config.maxBody);
    const out = await handlers[route.op.id]({ req, res, params, query, body, identity, repo, op: route.op });
    if (!res.headersSent) sendJson(res, route.op.method === 'POST' ? 201 : 200, out === undefined ? { ok: true } : out);
  };
}

module.exports = { createAdminApi, compile, FEATURES };
