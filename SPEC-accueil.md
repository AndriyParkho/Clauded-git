# Clauded GIT : page Accueil (brouillon v0.1)

Ce document complète `SPEC.md` (§5). Il décrit une page **Accueil** qui répond à une seule question :
**qu'est-ce que j'ai à faire, et sur quoi je travaille en ce moment ?**

## 1. Le besoin

- **Noter vite.** Une ligne en vrac (« spec projet export CSV », « investigation <logs> ») devient
  une tâche sur laquelle on peut cliquer.
- **Voir le travail qui vient des autres.** Les PR qui attendent ma review, et les issues que Claude
  a fini d'implémenter et que je dois recetter.
- **Voir ce qui est en cours.** Ce sont les chats que j'ai lancés, mieux présentés que dans le rail.
- **Fermer les tâches sans effort.** Elles passent en « fait » toutes seules quand c'est
  vérifiable : PR mergée, issue fermée, spec livrée. Sinon je les ferme à la main.
- **Regrouper par projet.** Une spec, son issue parente et ses sous-issues forment un même projet.

## 2. Vocabulaire

| Terme | Définition |
|---|---|
| **Élément** | Une ligne du tableau de bord. Il a un genre (§4), une colonne (§3), un projet ou aucun, et un onglet (`run`) ou aucun. |
| **Note** | Un élément créé à partir d'un texte que je tape. Toutes les autres sources sont automatiques. |
| **Colonne** | À faire, En cours ou Fait. |
| **Projet** | Un regroupement d'éléments : spec, issue parente, sous-issues, chats liés, notes (§7). |

## 3. La page

C'est une nouvelle `Page = 'home'`, et elle devient la page par défaut à la place de `issues`
(`store.ts:268` et `:320`). Elle a une entrée en tête de `NAV` dans le rail, une entrée dans la palette
de commandes, et ses composants vont dans `web/src/components/home/`.

```
┌ Accueil ────────────────────────────────────────────────────────────────────────┐
│ [ betting-api ▾ ] [ Noter quelque chose…  (spec, inv, #123, PR 45…)  ✎  ⏎ ]   │
├─────────────────────────────┬──────────────────────────────┬────────────────────┤
│ À FAIRE                     │ EN COURS                     │ FAIT (7 j) ▸       │
│ ▾ Export CSV  (projet) 3/7  │ ▾ Export CSV                 │                    │
│   ◇ Recetter #212  PR #230  │   ● Implémenter #214 running │                    │
│   ▸ #200 parente  2 prêtes  │   ◐ Spec : v12, 5 issues     │                    │
│ ▾ Reviews demandées (2)     │ ▾ Sans projet                │                    │
│   ◇ PR #88 front/login  ✕   │   ⏸ Investigation prelive    │                    │
│ ▾ Notes                     │     « 502 sur /bet » attend  │                    │
│   ◇ Spec « projet nanani »  │                              │                    │
│   ? « voir avec Paul » à    │                              │                    │
│     préciser                │                              │                    │
└─────────────────────────────┴──────────────────────────────┴────────────────────┘
```

- **Champ de saisie** en haut. La touche Entrée crée la note tout de suite, en état « analyse… »,
  puis la classe (§5). Le raccourci `g h` ou la palette mène à la page.
- **Choix du dépôt** à gauche du champ.
  - Par défaut, c'est le dernier dépôt utilisé (gardé dans `ui.ts`).
  - On peut en cocher **plusieurs**, pour une tâche multi-dépôts, ou choisir **Aucun** pour un
    `todo` personnel.
  - Le modèle ne devine plus le dépôt. Il peut seulement signaler une incohérence (« #214 n'existe
    pas dans betting-api ») et proposer un autre dépôt.
- **Brouillon de premier message** (✎). Ce bouton déplie une zone de texte sous le champ : la note
  garde sa phrase courte comme titre, et le brouillon (logs, contexte) est stocké avec elle. Le
  brouillon reste modifiable depuis le menu de la ligne (§4.1).
- **Trois colonnes.**
  - Dans À faire et En cours, les éléments sont regroupés par projet, puis viennent les groupes
    « Reviews demandées », « Notes » et « Sans projet ».
  - Fait ne montre que les 7 derniers jours et reste repliée par défaut.
- **Une ligne** affiche : une icône de genre, un titre court, le dépôt, une pastille d'état d'onglet
  (reprise du rail), un avancement si le genre en a un (§6), et des actions au survol.
- **Actions d'une ligne.**
  - **Clic** : l'action principale du genre (§4), en général ouvrir ou créer l'onglet.
  - **Menu** : marquer fait, masquer, changer de genre, changer de projet, modifier le texte.
- **Rechargement.** Les mises à jour arrivent par le WebSocket (message `home`). Un bouton
  « Rafraîchir GitHub » force la relecture (§8).

## 4. Les genres d'élément

### 4.1 Créés à partir d'une note

| Genre | Exemple de note | Clic | Passe en cours quand | Fait automatiquement quand |
|---|---|---|---|---|
| `spec` | « spec projet export CSV » | Ouvre la spec du même nom si elle existe, sinon crée l'onglet spec avec le titre prérempli | L'onglet spec a une session (§6) | L'issue parente du plan est fermée, ou passe dans un Status « livré » du Project (§9) |
| `investigation` | « investigation prelive 502 sur /bet » (+ logs en brouillon) | Crée un chat d'investigation (`startIntentChat`) avec l'environnement détecté | Premier message envoyé | Jamais, je la ferme à la main |
| `question` | « question : comment marche le cache des cotes ? » | Crée un chat question | Premier message envoyé | Jamais |
| `issue` | « faire #214 », « implémenter l'issue du login » | Ouvre le détail de l'issue, avec le bouton Implémenter | Un onglet `implement` existe pour l'issue | L'issue est fermée |
| `batch` | « implémenter les sous-issues de #200 » | Ouvre l'analyse de lot sur la parente | Le lot est lancé | Toutes les sous-issues sont fermées |
| `pr` | « relire la PR 88 », « reprendre ma PR 230 » | Ouvre l'onglet PR (`findPrRun`, sinon le crée) | L'onglet a une session | La PR est mergée ou fermée |
| `chat` | « chat : refacto du store » | Crée un chat libre | Premier message envoyé | Jamais |
| `todo` | « appeler Paul pour les quotas » | Rien, c'est une simple case à cocher | Jamais | Jamais |

- **Repli.** Si la note ne correspond à rien, son genre est `todo`.
- **Note incomplète.** Une info manque (issue ou PR introuvable dans le dépôt choisi) : l'élément
  reste dans À faire avec un badge « à préciser » et des puces de choix (les issues proches).
- **Brouillon de premier message.** Quand la note crée un chat, son brouillon va dans le
  mécanisme de brouillon qui existe déjà (`store.drafts[runId]`, consommé par `Composer`). Le chat
  s'ouvre avec le champ de saisie prérempli, et **rien n'est envoyé** tant que je n'appuie pas sur
  Entrée. Sans brouillon, le champ est vide.
  - Pour une `spec`, le brouillon sert de premier message à l'onglet spec.
  - Pour une `issue` ou une `pr`, il sert de premier message si l'action crée un onglet.
- **Note multi-dépôts.** Le clic demande d'abord dans quel dépôt ouvrir le chat. Le chat s'ouvre
  dans ce dépôt, et le brouillon cite les autres dépôts.
- **Changement d'avis.** Le genre se change dans le menu de la ligne.

### 4.2 Sources automatiques

| Genre | Source | Clic | En cours quand | Fait automatiquement quand |
|---|---|---|---|---|
| `review` | PR ouvertes, hors brouillons et hors mes propres PR, dont une **issue associée** (`closingIssuesReferences`) a le **Status** `Review` dans le GitHub Project. Le Status de la PR elle-même n'est pas lu. S'y ajoutent les rares `review-requested:@me` | Ouvre l'onglet PR (crée-le si besoin) | L'onglet PR a une session, ou un brouillon de review existe | La PR est mergée ou fermée, ou le Status de l'issue quitte `Review` |
| `recette` | Issue avec un onglet `implement`, un `prUrl` ouvert et un onglet au repos (`idle` ou `closed`, pas `running`) | Ouvre le fil de l'issue (`findImplementRun`) | Un message est envoyé dans ce fil après la fin de l'implémentation | La PR est mergée dans la branche de base (`master`) |
| `run` | Tout onglet avec une session (`sessionId`), non archivé, qui n'est rattaché à aucun autre élément | Ouvre l'onglet | Toujours | L'onglet est archivé et je confirme « fait » (§6.3) |

- **Valeurs du Status.** Elles se règlent dans le profil du dépôt : `profile.reviewStatuses`, par
  défaut `["Review"]`.
- **Masquer une review.** Le bouton ✕ masque une review que je ne compte pas faire, et elle reste
  masquée. Seule une demande de review explicite à mon nom, postérieure au masquage, la fait revenir.
  La section a un lien « Voir les masquées ».
- **Recette d'une issue parente.** Une parente n'apparaît pas comme une ligne simple. Elle devient
  un **accordéon** qui reprend l'arbre des sous-issues, imbrication comprise :
  - chaque sous-issue prête est une ligne `recette` ;
  - les autres sous-issues sont visibles mais grisées, avec leur état (en cours, en attente d'une
    dépendance, pas commencée) ;
  - l'en-tête indique « 3 prêtes / 2 en cours / 7 en tout » ;
  - un niveau intermédiaire n'apparaît que si au moins une de ses descendantes est prête ;
  - avec des PR empilées, l'en-tête propose aussi « Ouvrir le haut de la pile », la dernière PR qui
    contient tout le travail.

### 4.3 Ne pas compter deux fois

Une note qui a lancé un onglet garde le lien `runId`. L'onglet n'apparaît donc pas une seconde fois
comme élément `run`. De même, une issue `recette` déjà couverte par une note `issue` fusionne avec
elle. **Clé de dédoublonnage** : `repo + issue`, `repo + pr`, ou `run`.

## 5. Classer une note avec un modèle léger

### 5.1 Choix du modèle

**Haiku** (alias `haiku`, aujourd'hui `claude-haiku-5-5`). La tâche est de la classification
d'intention et l'extraction de champs dans une liste de candidats fournie. Ce n'est pas du
raisonnement. Haiku répond en une à deux secondes et coûte peu, et l'app l'utilise déjà pour les
messages de commit.

Sonnet n'apporterait rien ici. On le réserverait aux suggestions de projet (§7.3) si Haiku s'y
montre trop approximatif. Le modèle est réglable dans un réglage global `homeModel`, `haiku` par
défaut.

### 5.2 Appel

Même recette que `server/commit.ts` : `query()` de l'Agent SDK avec `tools: []`,
`settingSources: []`, `mcpServers: {}`, `maxTurns: 1`, `outputFormat: json_schema`, un timeout de
30 s et `env.CLAUDECODE` retiré.

**Contexte fourni au modèle** (court, sans appel GitHub supplémentaire) :

- la phrase de la note, et le début du brouillon s'il existe, coupé à 2 000 caractères. Le
  brouillon complet reste stocké tel quel ;
- les dépôts choisis, plus la liste des autres dépôts actifs (`id`, `owner/name`) pour détecter une
  incohérence ;
- les specs existantes (`runId`, titre) et les projets (`id`, nom) ;
- les issues et PR en cache des dépôts choisis (numéro, titre), 100 au plus, les plus récentes
  d'abord ;
- la date du jour.

**Sortie** (schéma JSON) :

```ts
{
  kind: 'spec' | 'investigation' | 'question' | 'issue' | 'batch' | 'pr' | 'chat' | 'todo',
  title: string,             // ≤ 60 caractères
  otherRepoId: number | null,// seulement si la note vise visiblement un autre dépôt que celui choisi
  issueNumber: number | null,
  prNumber: number | null,
  specRunId: number | null,  // spec existante qui correspond
  projectId: number | null,  // projet existant qui correspond
  projectName: string | null,// nom d'un nouveau projet à créer (cas « spec projet X »)
  env: 'prod' | 'prelive' | null,
  confidence: 'high' | 'low',
  missing: ('issue' | 'pr')[]
}
```

Si `otherRepoId` est rempli, la ligne propose « Dans <dépôt> ? ». Le dépôt n'est jamais changé sans
mon accord.

### 5.3 Raccourcis sans modèle

Ces préfixes court-circuitent le modèle : `spec:`, `inv:` / `investigation:`, `q:`, `chat:`, `todo:`,
`#123`, `PR 123` / `!123`. Le reste du texte devient le titre.

### 5.4 Échecs

Si le modèle dépasse le timeout ou renvoie du JSON invalide, l'élément devient un `todo` avec le
badge « non classée » et un bouton « Réessayer ».

**Confidentialité** : les logs collés partent vers l'API, avec le même compte que les chats.
Ce n'est pas une nouvelle exposition, mais on peut le mentionner sous le champ de saisie.

## 6. En cours et avancement

### 6.1 Passage en cours

Un élément passe **en cours** quand l'onglet qui lui est lié a envoyé au moins un message.

Aujourd'hui, rien ne l'indique de façon fiable : `sessionId` est rempli à l'`init`. On ajoute une
colonne `run.first_prompt_at`, posée dans `manager.ts` au premier prompt. Ainsi, ouvrir un onglet
sans rien envoyer ne fait pas passer l'élément en cours.

### 6.2 Avancement par genre

- **Spec.** Une barre en étapes :
  `rédaction (vN) → découpée (n issues prévues) → issues créées → implémentation (k/n PR ouvertes, m mergées) → livrée`.
  Les données viennent de `spec_version`, `spec_plan` et des onglets `implement` des issues du plan.
- **Issue parente ou lot.** `fermées / total` des descendantes, avec le nombre d'onglets `running`.
- **Chat.** La pastille d'état de l'onglet (running, waiting, idle, error) et la date de la
  dernière activité. Les onglets en `waiting` remontent en haut de la colonne, avec le même signal
  « à toi » que dans le rail.
- **Veille.** Un élément en cours sans activité depuis plus de 3 jours est grisé et rangé dans
  « En veille ».

### 6.3 Passage en fait

- **À la main** : le menu ou la touche `x` sur la ligne. On peut aussi annuler (« Rouvrir »).
- **Automatiquement** : selon les règles des tableaux du §4. On garde `doneReason`, par exemple
  `pr_merged`, `issue_closed`, `released` ou `manual`, et on l'affiche dans la colonne Fait.
- **À l'archivage d'un onglet** dont l'élément n'est pas fait, un toast demande « Marquer « … »
  comme fait ? ».
  - **Oui** : l'élément passe en Fait.
  - **Non** : il retourne dans À faire avec l'action « Reprendre », puisque la session est reprenable.

**PR mergée.** On ne compte que le merge dans la branche de base du profil (`baseBranch`, souvent
`master`). Un merge dans `integrationBranch` (develop) affiche seulement un badge « sur develop ».

### 6.4 Premier lancement

Tous les onglets non archivés qui ont une session apparaissent en cours, même les anciens. Je les
trie à la main. Les plus anciens tombent de toute façon dans « En veille » (§6.2).

## 7. Projets

### 7.1 Définition

Un projet a un nom, un dépôt principal (optionnel, il peut couvrir plusieurs dépôts) et des liens :

- `spec` → `runId` ;
- `issue` → `repoId` + `number` (racine d'un arbre) ;
- `run` → `runId` ;
- `note` → id d'élément.

Toute issue descendante d'une issue liée appartient au projet sans lien explicite. Il en va de même
pour les onglets dont l'issue, la PR ou la branche correspond.

### 7.2 Rattachement automatique, sans modèle (règles sûres)

1. **Note `spec` avec un `projectName`.** On crée le projet et on y lie la spec dès son ouverture.
2. **Spec découpée** (`createPlanIssues`). L'issue parente et les sous-issues créées sont liées au
   projet de la spec, et on en crée un, du nom de la spec, s'il n'existe pas.
3. **Arbre GitHub.** Une issue dont une ancêtre est liée appartient au projet.
4. **Onglets.** Un onglet `implement` ou `pr` appartient au projet de son issue, et la PR au projet
   des issues qu'elle ferme (`closingIssuesReferences`, déjà lu dans `PullDetail`).

### 7.3 Suggestions par le modèle (cas flous)

Pour les éléments sans projet (chat libre, investigation, issue isolée, note `todo`), Haiku reçoit
le titre et le début du texte de l'élément, plus la liste des projets avec leurs titres d'issues. Il
renvoie `{projectId | null, confidence}`.

- Si la confiance est haute, la ligne affiche une puce « → Export CSV ? » : un clic accepte, ✕ refuse.
- On ne rattache **jamais** sans confirmation. Un refus est retenu, pour ne pas reproposer le même
  projet.
- **Déclenchement** : à la création de l'élément, puis une fois par jour au plus pour ceux qui n'ont
  pas encore de projet.

### 7.4 Rattachement manuel

Depuis le menu de la ligne (« Projet… » avec recherche et « Nouveau projet »), ou en glissant la
ligne sur l'en-tête d'un projet. Un projet se renomme, s'archive, et se marque fait. Il passe aussi
en fait automatiquement quand toutes ses issues racines sont fermées.

## 8. Fraîcheur des données GitHub

Pas de relevé périodique : la relecture de GitHub se fait **à la demande**.

- **Déclenchement.**
  - Le bouton « Rafraîchir GitHub » de la page relance un **collecteur** côté serveur
    (`server/home.ts`).
  - À l'ouverture de la page, il se relance aussi tout seul, mais seulement si le dernier passage
    date de plus de 5 min.
  - Rien ne tourne en arrière-plan.
- **Ce que lit un passage.** Deux ou trois requêtes GraphQL par dépôt actif :
  1. les PR ouvertes qui ne sont pas des brouillons et dont je ne suis pas l'auteur
     (`is:pr is:open draft:false -author:@me`, 50 au plus). Pour chacune : le Status dans le
     Project des issues qu'elle ferme (`closingIssuesReferences → projectItems`), les
     demandes de review à mon nom et leur date ;
  2. l'état des issues et PR suivies par le tableau de bord (état, merge, `baseRefName`, Status),
     en une requête par alias (`repository { i214: issue(number: 214) { … } }`).
- **Coût en rate limit.** La limite GraphQL de `gh` est de 5 000 points par heure, partagée avec le
  reste de l'app. Une requête de cette taille coûte de 1 à quelques points. Un passage sur 5 dépôts
  coûte donc de l'ordre de 10 à 20 points : même un rafraîchissement par minute resterait loin de
  la limite.
  - Le collecteur lit `rateLimit { remaining resetAt }` dans la même requête.
  - Il s'arrête, avec un message, sous 500 points restants.
- **Fin d'un passage.** Le collecteur calcule les changements de colonne, écrit l'état et diffuse
  `{type: 'home', items}`. L'heure du dernier passage s'affiche à côté du bouton.
- **Sans relecture GitHub.** Les changements d'onglets (passage en cours, archivage) restent
  instantanés : ils viennent des événements `run` du WebSocket.
- **Évolution possible.** Si le bouton devient pénible, on ajoutera un relevé automatique
  optionnel, désactivé par défaut, réglé dans la page.

## 9. « Livré » pour une spec

Une spec est livrée dès que son issue parente remplit l'une de ces deux conditions :

- elle est **fermée** ;
- son **Status** dans le GitHub Project (déjà lu par l'app) vaut une des valeurs de
  `profile.releasedStatuses`, par défaut `["Released", "Done"]`.

La même règle vaut pour les éléments `issue` et `batch`, et pour un projet entier (§7.4).

## 10. Modèle de données

Ce sont de nouvelles tables dans `server/db.ts`, avec une migration additive.

```sql
project (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, repo_id INTEGER NULL,
  status TEXT NOT NULL DEFAULT 'active',      -- active | done | archived
  created_at, updated_at
)
project_link (
  project_id, kind TEXT,                      -- spec | issue | run | item
  repo_id NULL, number NULL, run_id NULL, item_id NULL,
  source TEXT                                 -- auto | manual | suggested
)
home_item (
  id INTEGER PRIMARY KEY,
  key TEXT UNIQUE,              -- note:<id> | review:<repo>:<pr> | recette:<repo>:<issue> | run:<id>
  source TEXT,                  -- note | review | recette | run
  kind TEXT,                    -- §4
  title TEXT,                   -- phrase courte de la note
  draft TEXT NULL,              -- brouillon de premier message (§3, §4.1)
  repo_ids TEXT NULL,           -- JSON : [] = aucun, [id] = un dépôt, [id, id…] = multi-dépôts
  issue_number NULL, pr_number NULL, run_id NULL, spec_run_id NULL,
  payload TEXT NULL,            -- JSON : env, missing, confidence, otherRepoId, …
  col TEXT,                     -- todo | doing | done
  hidden_at TEXT NULL,          -- review masquée ; revient si une demande à mon nom est plus récente
  done_reason TEXT NULL, done_at NULL,
  manual_column INTEGER DEFAULT 0,                    -- 1 = choisie à la main, ne pas recalculer
  suggestion TEXT NULL,         -- JSON : suggestion de projet en attente ou refusée
  sort REAL, created_at, updated_at
)
```

- La colonne `run.first_prompt_at` s'ajoute à `run` (§6.1).
- Deux réglages s'ajoutent au profil d'un dépôt : `reviewStatuses` (par défaut `["Review"]`) et
  `releasedStatuses` (par défaut `["Released", "Done"]`).
- **Les sources automatiques sont matérialisées** dans `home_item`, à la volée par le collecteur.
  Ainsi le masquage, la colonne manuelle et le projet survivent au recalcul.
- **Une colonne choisie à la main l'emporte** sur le calcul, sauf pour le passage automatique en
  fait (une PR mergée reste un fait).

**API**

- `GET /api/home` : éléments, projets, avancements.
- `POST /api/home/notes {text, draft?, repoIds}` : création d'une note.
- `PATCH /api/home/items/:id` : colonne, genre, projet, masquage, titre, brouillon, dépôts.
- `POST /api/home/items/:id/open {repoId?}` : exécute l'action principale et renvoie
  `{runId, draft?}`. Le front place `draft` dans `store.drafts[runId]` avant d'ouvrir l'onglet.
- `POST /api/home/refresh` : lance le collecteur (§8) et renvoie aussi les points de rate limit
  restants.
- `POST|PATCH /api/projects`, `POST /api/projects/:id/links` : gestion des projets.

**Types partagés** dans `shared/protocol.ts` : `HomeItem`, `HomeKind`, `HomeColumn`, `Project`,
`HomeProgress`, et le message serveur `home`.

## 11. Phasage

1. **Page et notes.** La page Accueil par défaut, le champ de saisie avec le choix du dépôt et le
   brouillon, la classification par Haiku et les raccourcis, les genres de note,
   `first_prompt_at`, l'élément `run` pour les onglets actifs, le passage en fait à la main et le
   toast à l'archivage.
2. **Sources GitHub.** Le collecteur à la demande, les reviews (Status `Review`) et leur masquage,
   la recette avec l'accordéon des parentes, et le passage en fait automatique (merge sur master,
   fermeture, livraison).
3. **Projets.** Les règles sûres du §7.2, le regroupement dans les colonnes, l'avancement des
   specs, puis les suggestions par le modèle et le glisser-déposer.

### Avancement

**Phase 1 livrée** (25 novembre 2026), avec ces choix de mise en œuvre :

- Le code est dans `server/home.ts` et `web/src/components/home/HomePage.tsx`. Les éléments
  `run` ne sont écrits dans `home_item` que lorsqu'il le faut : à la fermeture de l'onglet, ou quand
  je change sa colonne.
- **Modèle de classement** : `CLAUDED_GIT_HOME_MODEL`, `haiku` par défaut. Il n'y a pas encore de
  réglage dans l'interface.
- **Raccourcis** : ils exigent les deux-points (`spec:`, `inv:`, `q:`, `chat:`, `todo:`), sauf `#123`,
  `PR 123` et `!123`. Une note comme « investigation prelive 502 » passe donc par le modèle.
- **Nom du fichier** d'une spec créée depuis une note : `SPEC-<titre-en-slug>.md`, pour ne pas
  écraser un `SPEC.md` existant.
- **Lien d'une note `issue`** : sans onglet lancé, la note se rattache à l'onglet d'implémentation
  de son issue, s'il existe. Elle passe en cours dès que cet onglet a reçu un message.
- **Fermeture d'un onglet commencé** : il revient dans À faire, et le toast propose « C'est fait ».
  Ignorer le toast revient à répondre « Non ».

**Phase 2, partie reviews livrée** (30 novembre 2026). La recette et l'accordéon des parentes
restent à faire.

- Le collecteur est dans `server/homeReviews.ts`. Il fait une requête GraphQL par dépôt actif, l'un
  après l'autre. Une requête unique pour tous les dépôts faisait expirer GitHub (HTTP 502) ; après
  un 502 ou un 504, il refait un essai avec 20 PR au lieu de 50. Chaque requête contient deux
  recherches (`-author:@me draft:false`, 50 PR au plus, et
  `review-requested:@me`), plus `viewer` et `rateLimit`. Il fait une seconde requête par alias pour
  les reviews suivies absentes de la recherche (mergée, fermée, ou hors des 50 plus récentes).
- Clé : `review:<repoId>:<pr>`. Le masquage (`payload.hiddenAt`) et le détail de la PR
  (`payload.review`) sont dans le JSON `payload`, pas dans des colonnes.
- Passage en fait automatique : `merged`, `closed` ou `status` (l'issue a quitté la Review). Un
  élément sorti tout seul revient s'il repasse en Review. Un élément marqué fait à la main reste
  fait.
- **Dépôts relevés** : seulement ceux choisis dans le menu « Reviews » de l'accueil (profil
  `homeReviews`, `false` par défaut). Un dépôt retiré perd ses lignes de review.
- **Issues assignées, pas commencées** (ajout du 2 décembre 2026, source `assigned`, clé
  `assigned:<repoId>:<issue>`) : issues ouvertes qui me sont assignées dans les dépôts relevés,
  dont le Status est dans `profile.readyStatuses` (par défaut `["Ready", "Doing"]`, soit
  « 🔖 Ready » et « 🏗 Doing »). Elles sont écartées dès qu'un travail a commencé : branche liée sur
  GitHub (`linkedBranches`), PR ouverte qui ferme l'issue, ou onglet d'implémentation dans l'app. Les issues parentes (avec des sous-issues) sont exclues :
  ce sont leurs sous-issues qui arrivent dans « À faire ».
  Une issue fermée passe en fait. Une issue commencée, désassignée ou qui change de Status est
  effacée de l'accueil, sauf si je l'ai masquée. Le clic ouvre l'issue dans la page Issues.
- **Comparaison des Status** sans emoji, ponctuation ni casse : « 👀 Review » vaut `Review`.
- `POST /api/home/refresh {maxAgeMs?}`, `GET /api/home/github`, message WebSocket `homeGithub`. `PUT /api/home/review-repos {repoIds}`.

## 12. Décisions (25 novembre 2026)

| Sujet | Décision |
|---|---|
| Dépôt d'une note | Choisi à côté du champ de saisie : un dépôt (par défaut le dernier utilisé), plusieurs, ou aucun. Le modèle ne le devine pas (§3). |
| Reviews | Source principale : le Status `Review` de l'issue associée à la PR (le Status vaut `Review` dans tous les dépôts). Une PR sans issue associée n'apparaît que si une review m'est demandée explicitement (§4.2). |
| Relecture de GitHub | À la demande (bouton, et ouverture de la page si les données ont plus de 5 min), avec un garde-fou sur le rate limit (§8). |
| Premier message | Une note peut porter un brouillon. Il préremplit le champ de saisie du chat à son ouverture, sans être envoyé (§4.1). |
| Spec livrée | Issue parente fermée, ou Status `Released` ou `Done` (§9). |
| Fin d'une recette | Merge de la PR sur master (§4.2). |
| Premier lancement | Tous les onglets actifs apparaissent en cours (§6.4). |
| Review masquée | Elle reste masquée et ne revient que si une demande de review explicite arrive ensuite (§4.2). |

## 13. Questions ouvertes

Aucune pour l'instant. Prochaine étape : la phase 1 (§11).
