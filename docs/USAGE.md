# Použití registru a klientů

## Připojení správců balíčků

| Nástroj | Nastavení |
|---|---|
| npm | `npm config set registry http://HOST:4873/` |
| npm (jen scope) | `.npmrc`: `@firma:registry=http://HOST:4873/r/internal/` |
| yarn 1 | `yarn config set registry http://HOST:4873/` |
| yarn berry | `yarn config set npmRegistryServer http://HOST:4873/` (+ `unsafeHttpWhitelist` pro http) |
| pnpm | `pnpm config set registry http://HOST:4873/` |
| bun | `bunfig.toml`: `[install] registry = "http://HOST:4873/"` |
| deno | `NPM_CONFIG_REGISTRY=http://HOST:4873/ deno run …` |

Autentizace pro publikaci – token do `.npmrc`:

```
//HOST:4873/:_authToken=<token>
```

Token získáte: `npm login --auth-type=legacy` (uživatelé vytvoření administrátorem), `rr token create`,
Web GUI → Tokeny, nebo použijte `RR_API_TOKEN` z `.env`.

Konkrétní repozitář: `http://HOST:4873/r/<repo>/`, se směrovacím klíčem: `http://HOST:4873/~<klíč>/` nebo
`http://HOST:4873/~<klíč>/r/<repo>/`.

## Generic repozitáře

```bash
curl -T app-1.0.zip -H "Authorization: Bearer $TOKEN" http://HOST:4873/r/files/app/app-1.0.zip
curl -O http://HOST:4873/r/files/app/app-1.0.zip
curl http://HOST:4873/r/files/app/            # výpis adresáře (JSON, v prohlížeči HTML)
curl -X DELETE -H "Authorization: Bearer $TOKEN" http://HOST:4873/r/files/app/app-1.0.zip
```

## Git repozitáře

```bash
git remote add rr http://HOST:4873/git/tym/projekt.git
git push rr main                      # repozitář se vytvoří (publisher jen „název“ nebo „<své-jméno>/název“)
git clone http://HOST:4873/git/tym/projekt.git
rr git github git moje-org --token ghp_xxx           # zrcadla všech repozitářů organizace
rr git push-mirror add git tym/projekt https://github.com/firma/projekt.git --token ghp_xxx --create
```

Podrobnosti (zrcadla, webhook z GitHubu, chráněné větve, směrování) jsou v [GIT.md](GIT.md).
Kvóty, neměnné repozitáře, ACL, skupiny, čištění, statistiky, webhooky a úlohy popisuje [ADVANCED.md](ADVANCED.md).

## Docker image

Docker repozitář (výchozí `docker`, viz nastavení `dockerRepo`) obsluhuje Docker Registry HTTP API v2 na `/v2/`:

```bash
docker login localhost:4873 -u admin            # heslo uživatele, nebo jako heslo access token (rr_…) / api_token
docker tag moje-image localhost:4873/tym/moje-image:1.0
docker push localhost:4873/tym/moje-image:1.0
docker pull localhost:4873/tym/moje-image:1.0
curl http://localhost:4873/v2/_catalog          # seznam image
curl http://localhost:4873/v2/tym/moje-image/tags/list
```

* Čtení je anonymní, pokud je repozitář veřejný a `anonymousRead` zapnuté; push vyžaduje roli publisher nebo admin.
  Nový název image patří tomu, kdo ho pushne první; do cizích image pushuje jen vlastník, správce nebo admin.
* Docker bez TLS povolí jen `localhost` – pro jiné hosty použijte HTTPS reverse proxy nebo `insecure-registries`
  v konfiguraci Docker démona.
* Bloby (vrstvy) se ukládají jednou a sdílí mezi image. Smazání tagu data neuvolní – spusťte garbage collection
  (Web GUI → 🐳 Docker image → Garbage collection, nebo `POST /api/v1/repos/docker/gc` s `{"untagged": true}`).
* Správa: `GET /api/v1/repos/:repo/images`, `GET …/images/:image/tags` (název URL-enkódovaný, `tym%2Fmoje-image`),
  `DELETE …/images/:image/tags/:tag`.

## Klienti

Všichni klienti volají správcovské API výhradně přes knihovny generované z `api/spec.json`
(`rr-client.js` pro JS/Web, `rr-api.sh` pro bash). Instalace:

```bash
curl -fsSL http://HOST:4873/install.sh | bash                    # vše do ~/.local
curl -fsSL http://HOST:4873/install.sh | bash -s -- rr_bash-cli  # jen jeden
npm install -g @m5ike/rr_bash-cli --registry http://HOST:4873/   # nebo přes npm
```

Konfigurace (sdílená): `~/.config/rr/config` (`RR_SERVER`, `RR_TOKEN`), proměnné prostředí mají přednost.

### rr – bash CLI (`@m5ike/rr_bash-cli`)

```bash
rr config server http://HOST:4873
rr login admin
rr status
rr repo list | show <r> | create <r> [npm|generic] [popis] | update <r> public=false | delete <r> [--purge]
rr pkg list <r> [filtr] | show <r> <bal> | publish <r> <soubor.tgz> [tag] | download <r> <bal> <ver>
rr pkg tag <r> <bal> <tag> <ver> | untag … | deprecate <r> <bal> <ver> <zpráva> | delete <r> <bal> [ver]
rr search <dotaz>
rr fs tree <r> [cesta] [hloubka] | stat | cat | get | put <r> <cesta> <soubor> | rm | mkdir
rr route list | add k=v… | update <id> k=v… | enable|disable|delete <id> | test <cesta> [repo] [klíč]
rr cache stats | list | purge [--expired] [filtr] | rm <klíč>
rr user list | add <jméno> <heslo> [role] | passwd | role | delete
rr token list | create <název> [--readonly] [--user u] [--ttl s] | revoke <id>
rr settings get | set key=value…          (hodnota s == je vždy řetězec: title==Můj registr)
rr logs | plugins | clients | rebuild-clients | npmrc [repo] | api | call <operace> args…
```

### rr-gui – bash GUI (`@m5ike/rr_bash-gui`)

Spusťte `rr-gui`. Menu: stav, repozitáře (detail, úpravy, mazání), balíčky (upload .tgz, verze, tagy,
deprecate, stažení), prohlížeč souborů (zobrazení, upload, mazání, adresáře), hledání, směrování
(průvodce novým pravidlem, test, úpravy polí), cache, uživatelé, tokeny, nastavení, logy, klienti, připojení.
`RR_DIALOG=dialog rr-gui` vynutí `dialog` místo `whiptail`.

### rr-web – Web GUI + CLI (`@m5ike/rr_web-guicli`)

```bash
rr-web serve --server http://HOST:4873 --port 8090 --open    # administrace lokálně (API se proxuje)
rr-web ops                                                    # seznam operací
rr-web listRepos
rr-web createRoute --body @pravidlo.json
rr-web uploadPackage internal --data ./lib-1.0.0.tgz
rr-web downloadTarball npm lodash 4.17.21 --out lodash.tgz
```

### @m5ike/rr-client – knihovna

```js
const RRClient = require('@m5ike/rr-client');
const rr = new RRClient({ baseUrl: 'http://HOST:4873', token: process.env.RR_TOKEN });
await rr.createRepo({ name: 'internal', type: 'npm' });
```

V prohlížeči: `<script src="http://HOST:4873/static/rr-client.js"></script>` → `window.RRClient`.

## Web GUI

`http://HOST:4873/admin/` – přihlášení jménem/heslem nebo tokenem. Sekce: Přehled, Repozitáře, Balíčky,
Soubory, Hledání, Směrování (včetně testu pravidel), Cache, Uživatelé, Tokeny, Nastavení (pluginy), Logy, Klienti.
Uživatelé s rolí publisher/reader vidí jen sekce, na které mají oprávnění, a tlačítka pro změny (mazání,
deprecate, dist-tagy, nahrávání) jen u položek, které smějí měnit. Přes AI Tools Portal se aplikace otevře rovnou
v `/admin/` přihlášená účtem z portálu.

## Oprávnění

| Role | Čtení | Publikace a změny (npm, docker, generic, git) | Správa (repozitáře, pravidla, uživatelé, nastavení) |
|---|---|---|---|
| anonym | ano, pokud `anonymousRead` a repozitář `public` (úvodní stránka a `/api/v1/status` ukazují jen veřejné repozitáře) | ne | ne |
| reader / read-only token | ano | ne | ne |
| publisher | ano | **jen vlastní položky** (je vlastník, správce nebo spolupracovník) a nové položky, které tím získá | ne |
| admin, `RR_API_TOKEN` | ano | vše, včetně předání vlastnictví | ano |

**Vlastnictví.** Kdo položku vytvoří první, je její vlastník; ostatní publisheři ji jen čtou.

| Typ | Položka | Vlastník / správci |
|---|---|---|
| npm | balíček | první publikující; `maintainers` (`npm owner add/rm`) – nové verze, unpublish, smazání verze, deprecate, dist-tagy |
| docker | název image (`tym/app`) | první, kdo ho pushne – push, mazání tagů a manifestů |
| generic | **položka nejvyšší úrovně** (`/app/1.0/a.zip` patří vlastníkovi `app`) | první nahrávající – nahrání, přepis i mazání čehokoli pod ní |
| git | repozitář | vlastník (`<vlastník>/…` nebo autor) a spolupracovníci; publisher zakládá jen `název` nebo `<své-jméno>/název` |

* Položky bez vlastníka (z doby před zavedením vlastnictví) patří administrátorům; vlastníka nastaví administrátor:
  `PUT /api/v1/repos/<repo>/owners {"item": "app", "owner": "alice", "maintainers": ["bob"]}`
  (Web GUI → balíček / image / soubory → *Vlastník a správci*), `GET /api/v1/repos/<repo>/owners?item=app` ho ukáže.
* Vlastník přidává správce a může položku předat; správci npm balíčku spravují seznam jako `npm owner`.
* Správa souborů přes API (`PUT/DELETE /api/v1/repos/<repo>/files`, `POST …/dirs`) je pro publishery povolená jen
  v generic repozitářích a jen ve vlastních položkách; ostatní typy úložišť mění jen administrátor.
* Tokeny a SSH klíče jsou svázané s druhem účtu (`builtin` / `local` / `portal`): účet z portálu se jménem `admin`
  nebo jménem místního uživatele nikdy nezíská jejich roli. Tokeny a klíče účtů z portálu platí nejvýš 30 dní
  (`RR_PORTAL_CREDENTIAL_TTL_DAYS`) a nikdy nemají vyšší roli než při vydání – viz [PORTAL.md](PORTAL.md).
* Odvolání tokenu přes `npm logout` (`DELETE /-/user/token/…`) smí jen vlastník tokenu nebo admin.
