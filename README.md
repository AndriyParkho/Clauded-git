# Clauded GIT

Issues, worktrees, PR et chats Claude Code dans une seule interface locale. La spec est dans
[SPEC.md](SPEC.md).

## Prérequis

- Node ≥ 22, Claude Code connecté (`claude` dans le PATH), `gh` connecté.
- `npm install` (si `~/.npm` contient des fichiers root : `npm install --cache "$TMPDIR/npmcache"`).

## Lancer

Développement, avec rechargement de l'UI et du serveur :

```bash
npm run dev
# UI : http://127.0.0.1:5173   (serveur API + WebSocket : 127.0.0.1:4747)
```

Sans Vite, UI compilée servie par le serveur :

```bash
npm run build
npm start
# http://127.0.0.1:4747
```

Variables : `PORT` (4747), `CLAUDED_GIT_HOME` (`~/.clauded-git`, base SQLite), `LOG_LEVEL`.

### App Electron (macOS)

Le même serveur et la même UI, dans une fenêtre. `electron/main.ts` lance le serveur compilé
(`dist-electron/server.mjs`) dans un processus enfant et ouvre une fenêtre sur lui. Les liens externes
s'ouvrent dans le navigateur du système. Le PATH vient du shell de connexion, pour trouver `git`, `gh`
et `claude` même quand l'app est lancée depuis le Finder.

```bash
node node_modules/electron/install.js   # une fois : télécharge le binaire d'Electron s'il manque
npm run electron:dev     # Vite + serveur (tsx watch, port 4949, données /tmp/clauded-electron) + fenêtre
npm run electron:start   # UI et serveur compilés, comme l'app empaquetée, sans créer le .dmg
npm run electron:build   # release/Clauded GIT-<version>-arm64.dmg (signature ad hoc, non notarisée)
```

L'app empaquetée utilise `~/.clauded-git`, comme la version web, sur le port fixe 4757
(`CLAUDED_GIT_PORT`). Le port reste le même d'un lancement à l'autre, ce qui garde l'origine, donc le
localStorage de l'UI. N'ouvrez pas l'app et `npm run dev` / `npm start` en même temps : les deux
serveurs partageraient la même base et les mêmes surveillances.

## Issues

La page Issues classe les issues par statut du GitHub Project (champ « Status », dans l'ordre des
colonnes du projet) ; il faut le scope `read:project` sur le token `gh` (`gh auth refresh -s
read:project` sinon). Lancer une implémentation m'assigne l'issue et la passe au Status « Doing » (sa
parente aussi, jamais en arrière) ; une spec découpée met sa parente à « Ready ». Les noms viennent du
profil du dépôt (`doingStatuses`, `readyStatuses`), comparés sans emoji ni casse aux colonnes du projet.
Il faut alors le scope `project` (`gh auth refresh -s project`) ; sans lui, une remarque dans le loader. Le détail d'une issue liste son historique : les onglets de l'app (fermer un
onglet l'archive, « Reprendre » le rouvre) et les sessions Claude Code de sa branche, reconnues par
le numéro d'issue dans le nom de branche (`feature/9307-…`) ou par le dossier `.worktrees/issue-<n>`.

## Spec

L'onglet « Spec » ouvre un chat dans un dépôt (ou un dossier, créé au besoin) avec, à côté, le
fichier de spec rendu à chaque écriture (`SPEC.html` par défaut : une page HTML autonome, comme un
artifact, affichée dans un iframe en bac à sable ; un fichier `.md` reste rendu en markdown), ses versions (gardées en base, 200
par spec) et le découpage en issues. Le fichier est un document de travail rangé dans
`~/.clauded-git/specs/run-<id>/`, hors du dépôt : une spec par onglet, plusieurs specs du même dépôt en
parallèle, « Export » pour le télécharger. La session y écrit grâce à `additionalDirectories`. Le découpage est écrit par la session dans
`~/.clauded-git/specs/run-<id>.issues.json` : un brouillon local, corrigé dans le volet Issues (l'app
reporte les corrections dans le fichier) ou avec Claude. Rien ne part sur GitHub avant « Create » (avec
confirmation) ou une demande explicite dans le chat (outil `create_spec_issues`) ; un hook refuse toute
création pendant le tour de découpage. Chaque issue peut viser un autre dépôt (`repo` dans le fichier, menu
dans le volet) : elle y est créée, avec des références `owner/name#n`. La création des issues (et de leurs liens sous-issue et
« bloquée par ») est faite par l'app avec `gh`, comme la publication des reviews. Des issues déjà
créées sur GitHub (à la main, ou par la session) se rattachent avec « existing issue # » : la
parente et ses sous-issues. « Implement N issues » (en-tête de
l'onglet et volet Issues) ouvre ensuite le lancement en lot : un onglet par issue.

## Pages (artifacts)

Les sessions lancées par l'app n'ont pas l'outil Artifact de l'app Claude. À la place, chaque session
reçoit une consigne (ajoutée au prompt système) : pour un artifact, ou toute page à regarder, elle
écrit un fichier HTML autonome dans `~/.clauded-git/artifacts/<onglet>/`. L'app liste ces pages
au-dessus du chat (« Pages : … ↗ ») et les sert sous `/artifacts/<onglet>/…`, dans un bac à sable
(CSP `sandbox` sans `allow-same-origin`) : leur JavaScript tourne, mais ne peut pas appeler l'API.
Une session déjà ouverte reçoit la consigne à sa prochaine réouverture.

L'API refuse les requêtes dont l'en-tête Origin n'est pas local (`localhost`, `127.0.0.1`) : un site
ouvert dans le navigateur, ou une de ces pages, ne peut pas piloter l'app.

## Implémentation en lot

- Au plus 3 implémentations où Claude travaille (ou attend ta réponse) en même temps, pour toute
  l'app (`CLAUDED_GIT_MAX_PARALLEL` pour changer). Les suivantes attendent en file et partent seules
  dès qu'un onglet termine son tour ; « Lancer quand même » passe outre.
- Une issue sélectionnée qui a elle-même des sous-issues ouvertes n'est pas lancée : on lance ses
  sous-issues à part (« Implémenter ses sous-issues »). Les dépendances qui la touchent, trouvées
  ailleurs que sur GitHub, y sont écrites en « bloquée par » au lancement. Quand on lance ses
  sous-issues, celles qui ne dépendent de rien dans le lot reprennent les « bloquée par » de la
  parente. Ce qui dépend d'une parente attend qu'elle soit fermée.
- Avant d'implémenter, l'app cherche une branche où l'issue a déjà du travail (worktree sorti, branche
  liée, PR ouverte, branche distante au numéro de l'issue ; une branche sans commit ni PR ne compte
  pas). Si elle en trouve une, elle propose d'ouvrir un chat dans son worktree pour faire le point
  (consigne dans la saisie, Claude ne modifie rien), ou de reprendre l'implémentation dessus. Dans un
  lot, ces issues sont écartées sauf si on coche « reprendre ».
- Après avoir ouvert sa PR, la session la relit avec le skill `selfReviewSkill` du profil
  (`code-review:code-review` par défaut, `null` pour s'en passer), corrige et pousse, sans rien
  publier sur GitHub.

## Liens GitHub des onglets

L'en-tête d'un onglet lié à une issue ou une PR montre leurs liens GitHub (issue, PR qui la ferme
ou PR de la branche, issues d'une PR), et les workflows GitHub Actions lancés par leur merge :
dans develop (merge de l'app, retrouvé dans l'historique de `origin/develop`) ou dans la base de la
PR (son commit de merge). État relu à la fin de chaque tour, et toutes les 30 s tant qu'un workflow
tourne.

## Onglets d'un dépôt

Implémentation d'une issue, PR, résolution de conflits et chat ouvert dans un dépôt partagent le même
en-tête : panneaux Diff (brouillons de review en plus pour une PR), issue(s), Branche et PR (checks,
commentaires, « Envoyer les commentaires au chat »), Logs ; menus Commandes (projet du monorepo,
commandes du profil, commande libre), Git (merges de la base et dans develop ; pour un chat, la
branche sortie dans son dossier) et Ouvrir (VS Code, Finder, terminaux, Bruno). Une PR ajoute
« Lancer la review ». Un chat hors dépôt n'a que « Ouvrir ».

« Commit & push » apparaît quand il y a quelque chose à commiter ou à pousser : `git add -A`, message
écrit par un petit modèle (`commitModel` du profil, `haiku` par défaut) d'après le diff et le style
des derniers commits, `git commit` (hooks compris), puis `git push` (`-u` la première fois). La
session n'est pas sollicitée. Sur la branche de base ou d'intégration, l'app demande confirmation.

## Consommation des sessions

- Modèle par défaut : Opus 5.6 (`CLAUDED_GIT_MODEL` pour changer), au lieu du `model` des réglages
  Claude Code. Un onglet garde le modèle avec lequel il a commencé, ou celui choisi dans la barre d'état.
- Effort `medium` par défaut (`CLAUDED_GIT_EFFORT` pour changer), au lieu de l'`effortLevel` des
  réglages Claude Code (souvent `high`). Réglable par onglet dans la barre d'état et la palette ;
  appliqué au tour suivant, retenu pour l'onglet.
- Serveurs MCP : les mêmes partout (compte, plugins, claude.ai), implémentations comprises.
  `implementMcp` du profil les restreint pour les implémentations et résolutions de conflits :
  `project` (le `.mcp.json` du dépôt seulement) ou `none` ; `all` par défaut.
- Barre d'état : tokens du contexte (vert, orange dès 80 k, rouge dès 150 k ; seuils en tokens,
  pas en %, la fenêtre pouvant faire 1 M), et au clic ce qui les occupe (skills, CLAUDE.md, prompt
  système, outils, conversation). « Compacter » (`/compact`) proposé dès 80 k ; « Nouvelle
  conversation » (ou `/clear`) pour repartir de zéro dans le même onglet.
- Modifier un message envoyé : crayon au survol de la bulle. La conversation repart de ce point dans
  une copie de la session (`forkSession`), l'ancienne reste sur le disque. Les fichiers modifiés, commits et
  commandes ne sont pas annulés. Impossible pendant que Claude travaille, ou avant un `/compact`.
- « Envoyer au chat » d'une commande n'envoie que ses 40 dernières lignes et le chemin du log complet
  (`~/.clauded-git/logs/`), que la session ne lit que si besoin ; idem pour les conflits de merge.
- Le prompt système des sessions leur demande de déléguer les recherches larges à un sous-agent
  Explore et de lire gros fichiers et logs par morceaux (pour les nouvelles sessions).

## Tags des onglets

Chaque onglet porte des tags, dans le rail (3 au plus) et dans l'en-tête du chat (tous, et le menu
« Tag » pour poser les siens ; aussi au clic droit sur l'onglet dans le rail). Les tags enregistrés
(« stand by », « reviewed »… au départ) sont proposés partout ; × en retire un de la liste sans
l'enlever des onglets qui le portent. Un tag tapé ne va que sur son onglet : il reste proposé
(« In use ») tant qu'un onglet ouvert le porte, puis disparaît ; ☆ le garde dans la liste. L'app pose les siens,
un par groupe, d'après l'avancement :

- PR : `implemented` (brouillon), `waiting for review`, `changes requested`, `approved`, `merged`, `PR closed` ;
- CI : `CI running`, `CI failing` (PR ouverte) ;
- intégration : `merging develop`, `merged develop`, `develop merge failed`, `resolving conflicts`,
  puis `develop outdated` si la branche a reçu des commits depuis le merge ;
- base : `conflicts with master` tant que le merge de la base dans la branche a échoué ;
- actions : `deploying develop`, `deployed develop`, `deploy develop failed` (workflows GitHub
  Actions lancés par le dernier merge de la branche, dans develop ou master).

Le serveur relit en arrière-plan la PR et les workflows de chaque onglet : toutes les 20 s quand
quelque chose tourne (CI, workflow, merge) et pendant 10 min après un merge fait par l'app, toutes
les 5 min sinon. Il pousse aussi ces liens à l'UI : l'en-tête d'un onglet les affiche dès l'arrivée.
Un tag en cours pulse dans le rail. La palette (⌘K) retrouve les onglets par leurs tags.

## Profils de dépôt

Au premier usage d'un dépôt, l'app écrit `~/.clauded-git/profiles/<owner>__<name>.json` avec des
valeurs devinées (branche de base, `develop` s'il existe, install et scripts d'après le lockfile).
À ajuster à la main : `branchFormat`, `install`, `copyFiles` (`.env.local`…), `commands` (boutons de
l'onglet d'implémentation), `reviewSkill`, `selfReviewSkill`, `instructions` (ajoutées au prompt
d'implémentation), `implementMcp`, `commitModel`.

## Structure

- `server/` : Fastify + WebSocket, SQLite (`node:sqlite`), Claude Agent SDK.
  - `sessions/manager.ts` : une session Claude par onglet, diffusion des messages, permissions.
  - `repos.ts` : détection des dépôts (remote `origin`), scan d'un dossier, historique des sessions.
  - `github.ts` : issues (GraphQL, sous-issues et parent), branches liées, PR d'une branche.
  - `git.ts` : worktrees, statut, diff contre la base.
  - `implement.ts` : flux « Implémenter » (branche liée, worktree, install, prompt), merges.
  - `jobs.ts` : commandes lancées par l'app (install, tests, merges), sortie diffusée en flux.
  - `profiles.ts` : profil par dépôt.
  - `spec.ts` : page Spec (fichier suivi et versionné, découpage en issues, création sur GitHub).
  - `watch.ts` : surveillance d'un dossier, avec relevé périodique si le système la refuse.
- `web/` : React + Vite. `store.ts` (état), `ws.ts` (WebSocket), `components/chat/` (fil, outils,
  questions, saisie, barre d'état).
- `shared/protocol.ts` : types communs (modèle, messages WebSocket).
- `spike/` : le prototype de validation du SDK (`npm run spike:check -- <repo>`).

## Vérifier

```bash
npm run typecheck
```
