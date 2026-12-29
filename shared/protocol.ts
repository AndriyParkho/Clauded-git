/**
 * Types partagés entre le serveur et l'UI : modèle de données et messages WebSocket.
 * Ce fichier ne doit contenir que des types (il est importé en `import type` côté web).
 */
import type { EffortLevel, PermissionMode, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

export type { EffortLevel };

export type RunType = 'chat' | 'implement' | 'pr' | 'merge' | 'spec';

/**
 * Intention d'un chat (`type: 'chat'`), qui règle son comportement : consigne, lecture seule, effort.
 * - `investigation` : comprendre un problème (logs, métriques, comportement) en prod ou en prelive,
 *   sans rien modifier ; se termine par un rapport, publié sur l'issue/la PR ou transformé en correctif.
 * - `question` : comprendre le code, en lecture seule, effort bas.
 * `null` : chat libre.
 */
/** `guide` : mise à jour du guide de code d'un dépôt à partir des commentaires de review (voir `GuideState`). */
export type RunIntent = 'investigation' | 'question' | 'guide';

/** Environnement d'une investigation : choisit les serveurs MCP utilisables (`*-prelive` ou non). */
export type InvestigationEnv = 'prod' | 'prelive';

/** Un fichier de mémoire ou d'instructions d'un onglet (fenêtre `/memory`). */
export interface MemoryFile {
    path: string;
    /** `user` : ~/.claude ; `project` : le dépôt ; `auto` : la mémoire automatique du projet. */
    scope: 'user' | 'project' | 'auto';
    exists: boolean;
    /** Chargé dans le contexte de la session, avec son poids ; absent sinon (ou session pas encore ouverte). */
    tokens?: number;
}

export interface MemoryInfo {
    runId: number;
    files: MemoryFile[];
    /** Dossier de la mémoire automatique du projet. */
    autoDir: string;
}

/** Rapport d'une investigation : fichier que la session écrit, publié ou non. */
export interface InvestigationReport {
    runId: number;
    path: string;
    /** `null` tant que la session ne l'a pas écrit. */
    content: string | null;
    updatedAt: string | null;
}

/**
 * État d'un onglet.
 * - `closed` : pas de session Claude en cours (au démarrage de l'app, ou après fermeture).
 * - `starting` : la session démarre.
 * - `idle` : prêt, en attente d'un prompt.
 * - `running` : Claude travaille.
 * - `waiting` : Claude attend une réponse (question, validation de plan).
 * - `error` : la session s'est arrêtée sur une erreur (`lastError`).
 */
export type RunState = 'closed' | 'starting' | 'idle' | 'running' | 'waiting' | 'error';

export type InstallStatus = 'pending' | 'running' | 'ok' | 'failed';

export interface Repo {
    id: number;
    path: string;
    remote: string | null;
    host: string | null;
    owner: string | null;
    name: string | null;
    enabled: boolean;
}

export interface Run {
    id: number;
    repoId: number | null;
    type: RunType;
    cwd: string;
    title: string;
    sessionId: string | null;
    state: RunState;
    model: string | null;
    permissionMode: PermissionMode | null;
    /** Niveau d'effort choisi pour l'onglet ; null : celui par défaut de l'app (`medium`). */
    effort: EffortLevel | null;
    costUsd: number;
    issueNumber: number | null;
    /** PR relue dans un onglet `pr`. */
    prNumber: number | null;
    branch: string | null;
    baseBranch: string | null;
    worktree: string | null;
    prUrl: string | null;
    installStatus: InstallStatus | null;
    lastError: string | null;
    /** Onglet fermé : plus affiché, mais gardé dans l'historique de son issue et reprenable. */
    archived: boolean;
    /** Fichier de spec (chemin absolu) d'un onglet `spec`. */
    specPath: string | null;
    /** Intention d'un chat (investigation, question) ; `null` : chat libre ou autre type d'onglet. */
    intent: RunIntent | null;
    /** Environnement d'une investigation. */
    env: InvestigationEnv | null;
    /** Où le rapport d'investigation a été publié (commentaire ou issue créée), s'il l'a été. */
    reportUrl: string | null;
    /** Premier message envoyé dans l'onglet (passe son élément de l'accueil en cours). */
    firstPromptAt: string | null;
    /** Issue parente de son issue (regroupement dans le rail), notée à la lecture de l'issue. */
    parentIssue: number | null;
    parentTitle: string | null;
    /** Auto-approbation propre à l'onglet ; `null` : suit le réglage global. */
    autoApprove: boolean | null;
    /** Tags posés à la main (« stand by », « reviewed »…). */
    tags: string[];
    /** Tags posés par l'app d'après l'avancement (PR, CI, merges), un par groupe. */
    autoTags: AutoTag[];
    createdAt: string;
    updatedAt: string;
}

/** Couleur d'un tag : neutre, en cours, réussi, à surveiller, en échec. */
export type TagTone = 'neutral' | 'progress' | 'ok' | 'warn' | 'error';

/**
 * Groupe d'un tag automatique (au plus un tag par groupe) : la PR de l'onglet, ses checks, le merge
 * dans la branche d'intégration (`develop`), le merge de la base dans la branche, et les workflows
 * GitHub Actions lancés par ses merges (déploiements).
 */
export type AutoTagGroup = 'pr' | 'ci' | 'integration' | 'base' | 'actions';

export interface AutoTag {
    group: AutoTagGroup;
    label: string;
    tone: TagTone;
    /** Explication affichée au survol (PR, branche, date). */
    detail: string;
    at: string;
    /** Commit de la branche au moment du merge dans l'intégration : un push plus récent la rend obsolète. */
    sha?: string;
    /** Branche mergée (tag `base` en échec) : quand elle est dans la branche de l'onglet, le tag part. */
    ref?: string;
}

/** Liste de départ des tags enregistrés (modifiable ensuite : ☆ pour en garder un, × pour l'oublier). */
export const SUGGESTED_TAGS = ['stand by', 'reviewed', 'blocked', 'to test', 'waiting for feedback', 'ready to merge', 'to deploy'];

/**
 * Onglet qui porte l'implémentation d'une issue : `implement`, ou l'onglet PR qu'il devient une fois
 * sa PR ouverte (il garde son issue ; un onglet de review d'une PR n'en a pas).
 */
export function isImplementation(run: Pick<Run, 'type' | 'issueNumber'>): boolean {
    return run.type === 'implement' || (run.type === 'pr' && run.issueNumber !== null);
}

// ---------------------------------------------------------------------------------------------
// Page Accueil (SPEC-accueil.md)
// ---------------------------------------------------------------------------------------------

/** Genre d'un élément de l'accueil : décide de l'action au clic. */
export type HomeKind = 'spec' | 'investigation' | 'question' | 'issue' | 'batch' | 'pr' | 'chat' | 'todo';
export type HomeColumn = 'todo' | 'doing' | 'done';

/** Issue fermée par une PR à relire, avec son Status dans le GitHub Project. */
export interface HomeReviewIssue {
    number: number;
    title: string;
    status: string | null;
    /** `owner/name` si l'issue vit dans un autre dépôt que la PR. */
    otherRepo?: string;
}

/** Détails d'une review à faire (PR d'un autre dont une issue associée est en Review). */
export interface HomeReview {
    url: string;
    author: string;
    issues: HomeReviewIssue[];
    /** Une review m'est demandée (directement ou via une équipe). */
    requested: boolean;
    /** Date de la dernière demande de review à mon nom. */
    requestedAt: string | null;
}

/** Issue qui m'est assignée, prête à commencer. */
export interface HomeAssigned {
    url: string;
    /** Status dans le GitHub Project (« 🔖 Ready », « 🏗 Doing »). */
    status: string;
}

/**
 * Ligne de l'accueil. `source: 'note'` : écrite par moi ; `run` : un onglet actif (ou fermé mais pas
 * encore fait) qu'aucune note ne couvre ; `review` : une PR à relire, relevée sur GitHub ;
 * `assigned` : une issue qui m'est assignée, prête, sans travail commencé.
 */
export interface HomeItem {
    /** `note:<id>`, `run:<id>`, `review:<repoId>:<pr>` ou `assigned:<repoId>:<issue>`. */
    key: string;
    source: 'note' | 'run' | 'review' | 'assigned';
    kind: HomeKind;
    title: string;
    /** Brouillon de premier message, placé dans la saisie du chat à son ouverture. */
    draft: string | null;
    /** Dépôts de la note : vide = aucun, plusieurs = tâche multi-dépôts. */
    repoIds: number[];
    issueNumber: number | null;
    prNumber: number | null;
    /** Spec existante que la note désigne. */
    specRunId: number | null;
    env: InvestigationEnv | null;
    /** Onglet lancé depuis l'élément (ou l'onglet lui-même). */
    runId: number | null;
    column: HomeColumn;
    /** En cours sans activité depuis plus de 3 jours. */
    stale: boolean;
    /** `analyzing` : le modèle classe la note ; `unclassified` : il a échoué ; `incomplete` : il manque l'issue ou la PR. */
    status: 'analyzing' | 'unclassified' | 'incomplete' | null;
    /** Dépôt que le modèle croit visé, différent de celui choisi. */
    otherRepoId: number | null;
    doneAt: string | null;
    doneReason: string | null;
    createdAt: string;
    /** Dernière activité (onglet ou note). */
    updatedAt: string;
    /** Issue parente (projet) de son issue : regroupement sur l'accueil. `repoId` : dépôt de la parente. */
    parent: { repoId: number; number: number; title: string | null } | null;
    /** Élément `review` : la PR et ses issues. */
    review: HomeReview | null;
    /** Élément `assigned` : l'issue et son Status. */
    assigned: HomeAssigned | null;
    /** Review ou issue masquée (✕) : hors des colonnes, visible via « Show hidden ». */
    hidden: boolean;
}

/** État du dernier relevé GitHub de l'accueil. */
export interface HomeGithubStatus {
    /** Fin du dernier passage réussi (au moins un dépôt lu). */
    at: string | null;
    running: boolean;
    /** Points GraphQL restants, lus pendant le passage. */
    remaining: number | null;
    /** Erreurs du dernier passage (dépôt illisible, rate limit trop bas…). */
    errors: string[];
    /** Dépôts dont les reviews sont relevées (choisis sur l'accueil). */
    repoIds: number[];
}

export interface NewHomeNote {
    text: string;
    draft?: string;
    repoIds: number[];
}

export interface HomeItemPatch {
    column?: HomeColumn;
    kind?: HomeKind;
    title?: string;
    draft?: string | null;
    repoIds?: number[];
    issueNumber?: number | null;
    prNumber?: number | null;
    /** Accepte le dépôt proposé par le modèle. */
    acceptOtherRepo?: boolean;
    /** Masque (ou réaffiche) une review ou une issue assignée. */
    hidden?: boolean;
}

/** Ce que fait le clic sur un élément : ouvrir un onglet (avec un brouillon) ou aller sur une page. */
export type HomeOpenResult =
    | { action: 'run'; run: Run; draft?: string }
    | { action: 'issue'; repoId: number; number: number }
    | { action: 'none' };

export type OpenApp = 'vscode' | 'finder' | 'terminal' | 'iterm';

export interface SessionHistoryItem {
    sessionId: string;
    summary: string;
    firstPrompt?: string;
    customTitle?: string;
    gitBranch?: string;
    cwd?: string;
    lastModified: number;
}

export interface SlashCommandInfo {
    name: string;
    description: string;
    argumentHint: string;
}

/**
 * Mode de permission d'un onglet qui n'en a pas choisi : « accepter les modifications », natif à
 * Claude Code (les éditions dans le dossier de travail passent sans demande ; le reste passe par
 * les règles, le bac à sable, puis les approbations de l'app).
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'acceptEdits';

/**
 * Question posée par Claude (AskUserQuestion), plan à valider (ExitPlanMode) ou demande de
 * permission d'un outil (Bash, Edit, MCP…), reconnaissable à `permission`.
 */
export interface AskRequest {
    id: string;
    runId: number;
    tool: string;
    input: Record<string, unknown>;
    createdAt: string;
    /** Demande de permission : ce que le SDK en dit (phrase, raison, chemin bloqué). */
    permission?: PermissionInfo;
    /** Approuvée toute seule à cette date (ISO) si personne ne répond avant ; absente : attend l'utilisateur. */
    autoAt?: string;
}

export interface PermissionInfo {
    /** Phrase complète (« Claude wants to read foo.txt »), quand le SDK la fournit. */
    title?: string;
    /** Nom court de l'action (« Read file »). */
    displayName?: string;
    description?: string;
    /** Pourquoi la demande est faite (règle, chemin hors du dossier…). */
    reason?: string;
    blockedPath?: string;
    /** Le SDK propose une règle « toujours autoriser » pour la session. */
    canRemember: boolean;
    /** Dossier où l'outil s'exécute (worktree de l'onglet). */
    cwd: string;
    /** Derniers mots de Claude avant la demande : pourquoi il la fait. */
    context?: string;
}

/** Auto-approbation des demandes de permission, avec un délai tiré au hasard entre deux bornes. */
export interface ApprovalSettings {
    auto: boolean;
    minSeconds: number;
    maxSeconds: number;
}

export interface ModelChoice {
    value: string;
    displayName: string;
    description: string;
    /** Niveaux d'effort acceptés par le modèle (absent : pas d'effort réglable). */
    efforts?: EffortLevel[];
}

/** Une fenêtre de limite du forfait : `utilization` en pourcentage (0-100), `resetsAt` en ISO 8601. */
export interface RateWindow {
    label: string;
    utilization: number | null;
    resetsAt: string | null;
}

/** Contexte utilisé par une session, après chaque tour. */
/** Une part du contexte : prompt système, outils, MCP, CLAUDE.md et mémoire, skills, messages… */
export interface ContextPart {
    /** `system_prompt`, `system_tools`, `mcp_tools`, `mcp_instructions`, `custom_agents`, `memory_files`, `skills`, `messages`… */
    id: string;
    name: string;
    tokens: number;
}

export interface UsageInfo {
    runId: number;
    at: string;
    context?: {
        tokens: number;
        max: number;
        percent: number;
        /** Ce qui occupe le contexte, du plus gros au plus petit (hors espace libre et réserve de compaction). */
        parts?: ContextPart[];
        /** Fichiers d'instructions chargés (CLAUDE.md, mémoire) et leur poids. */
        memoryFiles?: Array<{ path: string; tokens: number }>;
        /** Seuil où Claude Code compacte tout seul, s'il le fait. */
        autoCompactAt?: number;
    };
}

/**
 * Consommation du compte claude.ai (globale, pas liée à un onglet) : fenêtres 5 h, 7 j et par modèle.
 * `available` est faux pour une clé d'API, Bedrock ou Vertex ; `error` dit pourquoi la lecture a échoué.
 */
export interface AccountUsage {
    at: string;
    subscription: string | null;
    available: boolean;
    windows: RateWindow[];
    extra?: { used: number | null; limit: number | null; utilization: number | null; currency: string | null };
    error?: string;
}

// ---------------------------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------------------------

export type IssueFilter = 'assigned' | 'created' | 'all';
export type IssueState = 'open' | 'closed' | 'all';

export interface IssueRef {
    number: number;
    title: string;
    state: 'OPEN' | 'CLOSED';
    /** Sous-issue rangée dans un autre dépôt que sa parente (`owner/name`) : son numéro n'a pas de sens ici. */
    otherRepo?: string;
}

/** Statut de l'issue dans un GitHub Project (champ « Status ») ; `order` = position de l'option dans le projet. */
export interface IssueStatus {
    project: string;
    name: string;
    order: number;
}

export interface Issue extends IssueRef {
    url: string;
    createdAt: string;
    updatedAt: string;
    author: string;
    assignees: string[];
    labels: Array<{ name: string; color: string }>;
    comments: number;
    parent: number | null;
    parentTitle: string | null;
    subIssues: IssueRef[];
    status: IssueStatus | null;
}

export interface IssueComment {
    author: string;
    createdAt: string;
    body: string;
}

export interface IssueDetail extends Issue {
    body: string;
    commentList: IssueComment[];
    /** Branches de la section « Development » (créées par `gh issue develop`). */
    linkedBranches: string[];
    /** PR qui ferment l'issue (`Closes #n`) ; vide quand les PR ne font que la référencer. */
    pullRequests: PullRequestRef[];
}

export interface PullRequestRef {
    number: number;
    url: string;
    title: string;
    state: 'OPEN' | 'CLOSED' | 'MERGED';
    isDraft: boolean;
    baseRefName: string;
    headRefName: string;
}

export interface RepoIssues {
    repoId: number;
    issues: Issue[];
    /** Curseur GitHub de la page suivante, `null` quand tout est chargé. */
    nextCursor: string | null;
    error?: string;
    fetchedAt: string;
}

/** Worktree local d'une issue (branche liée sortie dans `.worktrees/`). */
export interface IssueWorktree {
    path: string;
    branch: string | null;
}

/** Réponse du détail d'une issue : l'issue, ses onglets (archivés compris), les sessions Claude Code de sa branche, son worktree. */
export interface IssueDetailResponse {
    issue: IssueDetail;
    runs: Run[];
    sessions: SessionHistoryItem[];
    worktree: IssueWorktree | null;
    /** Onglets des sous-issues du dépôt (fermés compris), pour l'avancement affiché sur la parente. */
    subIssueRuns: Run[];
}

// ---------------------------------------------------------------------------------------------
// Pull requests et review
// ---------------------------------------------------------------------------------------------

/** `review` : review demandée à moi ; `mine` : mes PR ; `all` : toutes les ouvertes. */
export type PullFilter = 'review' | 'mine' | 'all';

/** État agrégé des checks du dernier commit (`statusCheckRollup`). */
export type ChecksState = 'SUCCESS' | 'FAILURE' | 'ERROR' | 'PENDING' | 'EXPECTED' | null;

export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;

export interface PullSummary {
    number: number;
    title: string;
    url: string;
    state: 'OPEN' | 'CLOSED' | 'MERGED';
    isDraft: boolean;
    author: string;
    createdAt: string;
    updatedAt: string;
    baseRefName: string;
    headRefName: string;
    additions: number;
    deletions: number;
    changedFiles: number;
    reviewDecision: ReviewDecision;
    checks: ChecksState;
    labels: Array<{ name: string; color: string }>;
}

export interface CheckInfo {
    name: string;
    /** `SUCCESS`, `FAILURE`, `PENDING`, `SKIPPED`, `NEUTRAL`… (conclusion d'un check run ou état d'un statut). */
    state: string;
    url: string | null;
}

export interface ReviewThreadInfo {
    path: string;
    line: number | null;
    isResolved: boolean;
    isOutdated: boolean;
    comments: IssueComment[];
}

export interface SubmittedReview {
    author: string;
    state: string;
    submittedAt: string | null;
    body: string;
}

export interface PullDetail extends PullSummary {
    body: string;
    headRefOid: string;
    isCrossRepository: boolean;
    files: Array<{ path: string; additions: number; deletions: number }>;
    comments: IssueComment[];
    reviews: SubmittedReview[];
    threads: ReviewThreadInfo[];
    checkList: CheckInfo[];
    /** Issues liées : fermées par la PR (`Closes #n`), citées dans sa description (`Refs #n`), ou numéro de sa branche. */
    issues: IssueRef[];
}

export interface RepoPulls {
    repoId: number;
    pulls: PullSummary[];
    error?: string;
    fetchedAt: string;
}

export interface PullDetailResponse {
    pull: PullDetail;
    /** Onglets ouverts sur cette PR (archivés compris). */
    runs: Run[];
    /** Worktree local où la branche de la PR est sortie, s'il y en a un. */
    worktree: IssueWorktree | null;
}

export type DraftLabel = 'bloquant' | 'à corriger' | 'détail' | 'question';
export type DraftSide = 'LEFT' | 'RIGHT';

/** Un commentaire de review en brouillon, aux champs de l'API GitHub, plus un label de tri. */
export interface ReviewDraft {
    id: number;
    path: string;
    line: number;
    startLine: number | null;
    side: DraftSide;
    body: string;
    label: DraftLabel | null;
    /** `claude` : écrit par la review ; `me` : ajouté ou modifié à la main. */
    source: 'claude' | 'me';
}

/**
 * Commentaire de review gardé pour le guide de code du dépôt : envoyé au chat pour correction
 * (`fix`, sur le code d'un agent) ou publié sur une PR (`published`, la mienne ou celle d'un collègue).
 */
export interface StyleFeedback {
    id: number;
    repoId: number;
    runId: number | null;
    prNumber: number | null;
    path: string;
    line: number;
    startLine: number | null;
    side: DraftSide;
    body: string;
    label: DraftLabel | null;
    source: ReviewDraft['source'];
    origin: 'fix' | 'published';
    /** Lignes du diff visées (préfixées `+`, `-`, ` `), tronquées. */
    code: string;
    createdAt: string;
    /** Pris en compte par une mise à jour du guide ; null : en attente. */
    usedAt: string | null;
    /** Où en est l'agent d'après sa dernière réponse ; `sent` : pas encore de réponse. */
    status: FeedbackStatus;
    /** Fil résolu (replié dans le diff) ; une nouvelle réponse de ma part le rouvre. */
    resolvedAt: string | null;
    /** Réponses, dans l'ordre : celles de l'agent (ce qu'il a fait, sa réponse, pourquoi il n'a rien fait) et les miennes. */
    replies: CommentReply[];
}

export interface CommentReply {
    id: number;
    author: 'me' | 'agent';
    body: string;
    /** Où en est l'agent, pour ses réponses. */
    status: FeedbackStatus | null;
    createdAt: string;
}

/** `done` : fait ; `partial` : en partie ; `answered` : question ou remarque sans changement attendu ; `declined` : pas fait, avec la raison. */
export type FeedbackStatus = 'sent' | 'done' | 'partial' | 'answered' | 'declined';

export type NewStyleFeedback = Pick<StyleFeedback, 'path' | 'line' | 'startLine' | 'side' | 'body' | 'label' | 'source' | 'code'>;

/** Commentaires gardés pour les consignes d'un dépôt, que un agent range dans sa documentation (voir `guide.ts`). */
export interface GuideState {
    repoId: number;
    feedback: StyleFeedback[];
    /** Commentaires pas encore pris en compte. */
    pending: number;
    /** Dernier onglet de mise à jour des consignes encore ouvert. */
    lastRunId: number | null;
}

/** `PENDING` : review en attente sur GitHub, à soumettre là-bas ; sinon soumise avec ce verdict. */
export type ReviewEvent = 'PENDING' | 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface ReviewState {
    repoId: number;
    prNumber: number;
    /** Commit relu (celui des brouillons) ; `null` tant que la review n'a rien écrit. */
    commitId: string | null;
    body: string;
    event: ReviewEvent;
    drafts: ReviewDraft[];
    /** Fichier que la session de review écrit ; l'app l'importe dès qu'il change. */
    file: string;
    importedAt: string | null;
    publishedAt: string | null;
    publishedUrl: string | null;
}

// ---------------------------------------------------------------------------------------------
// Commandes lancées par l'app (install, tests, merges), sortie diffusée en flux
// ---------------------------------------------------------------------------------------------

export type JobStatus = 'running' | 'ok' | 'failed';

export interface JobInfo {
    id: string;
    runId: number;
    name: string;
    status: JobStatus;
    code: number | null;
    startedAt: string;
    endedAt: string | null;
    output: string;
    /** Dossier où la commande tourne, relatif au worktree (absent : sa racine). */
    dir?: string;
    /** Merge en échec : sa résolution, une fois lancée (le bouton ne la relance pas). */
    resolution?: MergeResolutionState;
}

/**
 * Résolution des conflits d'un merge : dans le chat d'un onglet (`runId`), par un agent en
 * arrière-plan (`jobId`), ou terminée (le merge n'est plus en cours et la base est dans la branche).
 */
export type MergeResolutionState = { state: 'chat'; runId: number } | { state: 'background'; jobId: string } | { state: 'resolved' };

export interface WorktreeInfo {
    branch: string | null;
    dirty: boolean;
    changedFiles: number;
    ahead: number;
    behind: number;
    hasUpstream: boolean;
    conflicted: string[];
    pr: PullRequestRef | null;
}

// ---------------------------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// MCP (résultat de `/mcp` dans l'app)
// ---------------------------------------------------------------------------------------------

export type McpServerState = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';

export interface McpServerInfo {
    name: string;
    status: McpServerState;
    scope?: string;
    source?: string;
    version?: string;
    /** `stdio`, `http`, `sse`… et l'URL ou la commande, pour situer le serveur. */
    transport?: string;
    target?: string;
    error?: string;
    tools: Array<{ name: string; description?: string }>;
}

export interface McpStatus {
    runId: number;
    at: string;
    servers: McpServerInfo[];
    /** Action qui a précédé cet état (reconnexion, activation), pour afficher son résultat. */
    lastAction?: { action: Exclude<McpAction, 'status'>; server: string; ok: boolean; error?: string };
}

export type McpAction = 'status' | 'reconnect' | 'enable' | 'disable';

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/** Image jointe à un prompt (collée, glissée ou choisie), en base64. */
export interface ImageAttachment {
    mediaType: ImageMediaType;
    data: string;
    name?: string;
}

export type ClientMessage =
    | { type: 'prompt'; runId: number; text: string; images?: ImageAttachment[] }
    | { type: 'interrupt'; runId: number }
    | { type: 'answer'; runId: number; requestId: string; allow: boolean; updatedInput?: Record<string, unknown>; message?: string; remember?: boolean }
    | { type: 'holdAsk'; runId: number; requestId: string }
    | { type: 'setApproval'; settings: ApprovalSettings; runId?: never }
    | { type: 'setRunApproval'; runId: number; auto: boolean | null }
    | { type: 'replay'; runId: number }
    | { type: 'setPermissionMode'; runId: number; mode: PermissionMode }
    | { type: 'setModel'; runId: number; model: string }
    | { type: 'setEffort'; runId: number; effort: EffortLevel }
    | { type: 'mcp'; runId: number; action: McpAction; server?: string }
    | { type: 'refreshAccount'; runId?: never };

/** Skill ou commande disponible pour les sessions d'un dépôt (lu sur le disque). */
export interface SkillInfo {
    /** Nom à appeler (`my-pr-review`, `code-review:code-review`). */
    name: string;
    description: string;
    source: 'project' | 'user' | 'plugin';
}

/** `false-positives.md` du skill de review d'un dépôt : les remarques rejetées qu'il ne doit plus faire. */
export interface FalsePositivesInfo {
    skill: string;
    path: string;
    /** Nombre de lignes `- …` du fichier. */
    count: number;
}

/** Ligne proposée pour un commentaire rejeté ; `duplicate` : elle est déjà dans le fichier. */
export interface FalsePositiveSuggestion {
    line: string;
    duplicate: boolean;
}

/** Étape d'une opération longue (ouverture d'une PR, implémentation), affichée sous le loader. */
export interface ProgressStep {
    label: string;
    state: 'pending' | 'running' | 'done' | 'failed';
    /** Commande ou précision ; le message d'erreur pour une étape en échec. */
    detail?: string;
    startedAt?: string;
}

// ---------------------------------------------------------------------------------------------
// Implémentation de plusieurs issues (lot)
// ---------------------------------------------------------------------------------------------

/** D'où vient une dépendance : relation GitHub « blocked by », texte de l'issue, parent/sous-issue, Claude, ou ajout à la main. */
export type DependencySource = 'github' | 'text' | 'subissue' | 'claude' | 'manual';

/** `issue` ne peut être faite qu'après `dependsOn`. */
export interface IssueDependency {
    issue: number;
    dependsOn: number;
    source: DependencySource;
    reason?: string;
}

/** État d'une issue (ou PR) dont dépend le lot, vu au moment de l'analyse ou du lancement. */
export interface DependencyStatus {
    number: number;
    title: string;
    kind: 'issue' | 'pr';
    state: 'OPEN' | 'CLOSED' | 'MERGED';
    /** PR ouverte sur laquelle empiler (celle de l'issue, ou la PR elle-même). */
    openPr: { number: number; branch: string } | null;
    /** Prête : fermée/mergée, ou avec une PR ouverte. Sinon, ses dépendantes attendent. */
    ready: boolean;
    /** Issue parente : nombre de sous-issues encore ouvertes (elle n'aura jamais de PR à elle). */
    openSubIssues?: number;
}

/**
 * Branche où une issue a déjà du travail (commits, PR, modifications locales) : on le signale au
 * lieu de relancer l'implémentation à l'aveugle.
 */
export interface ExistingBranch {
    branch: string;
    /** D'où elle vient : worktree déjà sorti, branche liée sur GitHub, PR ouverte, branche distante au numéro de l'issue. */
    source: 'worktree' | 'linked' | 'pr' | 'remote';
    worktree: string | null;
    pr: PullRequestRef | null;
    /** Commits par rapport à la base (`null` si illisible). */
    commits: number | null;
    /** Dernier commit : sujet et date relative. */
    lastCommit: string | null;
    /** Fichiers modifiés non commités dans le worktree. */
    uncommitted: number;
}

/** Résultat de l'analyse d'une sélection d'issues. */
export interface BatchAnalysis {
    issues: IssueRef[];
    dependencies: IssueDependency[];
    /** Issues ou PR hors sélection dont dépend une issue sélectionnée. */
    external: DependencyStatus[];
    /** Problème non bloquant (relations GitHub illisibles, analyse Claude en échec…). */
    warnings: string[];
    /**
     * Issues sélectionnées qui sont elles-mêmes parentes (sous-issues ouvertes) : écartées du lot, à
     * lancer à part. Leurs dépendances restent dans `dependencies`. `openSubIssues` ne compte que
     * celles du dépôt ; celles d'autres dépôts (`owner/name#n`) se lancent à la main, dans leur dépôt.
     */
    parents: Array<{ number: number; title: string; openSubIssues: number[]; otherRepoSubIssues: string[] }>;
    /** Implémentations en parallèle : limite et places occupées. */
    slots: { max: number; busy: number };
    /**
     * Issues qui ont déjà une branche avec du travail : écartées par défaut. `runId` : son onglet
     * d'implémentation existe (le relancer le rouvre simplement).
     */
    existing: Array<{ number: number; branch: ExistingBranch; runId?: number }>;
    /** Quand l'analyse a été faite (elle est enregistrée et resservie telle quelle). */
    analyzedAt?: string;
    /** L'analyse comprend l'avis de Claude. */
    claude?: boolean;
    /** Retouches de l'utilisateur, enregistrées avec l'analyse. */
    edits?: BatchEdits;
    /** Issues apparues depuis l'analyse enregistrée (nouvelles sous-issues) : elle a été refaite. */
    added?: number[];
}

/** Retouches du lot avant lancement : dépendances ajoutées ou ignorées, branches existantes reprises. */
export interface BatchEdits {
    manual: Array<{ issue: number; dependsOn: number }>;
    /** Clés `issue<dependsOn` des dépendances ignorées. */
    removed: string[];
    resume: number[];
}

/** Une issue d'un lot qui attend ses dépendances (ou dont le lancement a échoué). */
export interface BatchItem {
    repoId: number;
    issueNumber: number;
    title: string;
    dependsOn: number[];
    planMode: boolean;
    state: 'waiting' | 'failed';
    /** Ce qu'elle attend, ou l'erreur. */
    detail: string;
    /** Issue parente (regroupement dans le rail et sur la page de la parente). */
    parentIssue: number | null;
    parentTitle: string | null;
    createdAt: string;
}

export interface BatchResult {
    started: Run[];
    waiting: BatchItem[];
    failed: Array<{ issueNumber: number; error: string }>;
}

// ---------------------------------------------------------------------------------------------
// Nettoyage des worktrees et branches, environnement Bruno
// ---------------------------------------------------------------------------------------------

/** Un worktree (avec sa branche) ou une branche locale seule qui semble ne plus servir. */
export interface CleanupItem {
    /** `wt:<chemin>` ou `br:<branche>`. */
    id: string;
    worktree: string | null;
    branch: string | null;
    issue: { number: number; title: string; state: 'OPEN' | 'CLOSED' } | null;
    pr: { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED' } | null;
    /** Pourquoi elle semble inutile (PR mergée, issue fermée…). */
    reasons: string[];
    /** Ce qui serait perdu ou fermé : modifications non commitées, commits jamais poussés, onglet ouvert. */
    warnings: string[];
    /** Sans risque de perte : cochée d'office. */
    safe: boolean;
}

/** One correction of the English coach: `from` (exact substring of the message) → `to`. */
export interface EnglishFix {
    from: string;
    to: string;
    why: string;
}

/** English coach review of the last message typed in a tab (see server/english.ts). */
export interface EnglishReview {
    runId: number;
    at: string;
    /** `ok`: nothing to fix; `corrected`: fixes applied; `translated`: not English, translated;
     * `failed`: check failed, sent as written; `skipped`: not checked (slash command, no prose…). */
    status: 'ok' | 'corrected' | 'translated' | 'failed' | 'skipped';
    original: string;
    /** What the agent received. */
    sent: string;
    fixes: EnglishFix[];
    note?: string;
}

/** Worktrees de chaque dépôt (hors checkout principal), pour penser à nettoyer. */
export interface WorktreeStats {
    /** Seulement les dépôts qui en ont. */
    repos: { repoId: number; count: number; /** Place sur disque ; null si illisible. */ bytes: number | null }[];
    at: string;
}

export interface CleanupList {
    items: CleanupItem[];
    /** Worktrees et branches gardés (PR ouverte, issue ouverte, branches de base…). */
    kept: number;
    base: string;
}

/** Commande Bruno du profil et dossier (dépôt ou worktree) sur lequel Bruno pointe. */
export interface BrunoState {
    command: string | null;
    active: string | null;
}

// ---------------------------------------------------------------------------------------------
// Page Spec
// ---------------------------------------------------------------------------------------------

/** Une version du fichier de spec, enregistrée à chaque écriture qui en change le contenu. */
export interface SpecVersion {
    id: number;
    at: string;
    lines: number;
}

/** Fichier de spec d'un onglet `spec` : contenu actuel (`null` tant qu'il n'existe pas) et versions. */
export interface SpecFile {
    runId: number;
    path: string;
    content: string | null;
    versions: SpecVersion[];
}

/** Issue du découpage proposé par Claude, modifiable avant sa création sur GitHub. */
export interface SpecIssue {
    /** Identifiant court dans le découpage (`api`, `ui`…), référencé par `dependsOn`. */
    key: string;
    title: string;
    body: string;
    dependsOn: string[];
    /** Dépôt où créer l'issue (`owner/name`) quand ce n'est pas celui du découpage. */
    repo?: string | null;
    /** Décochée : pas créée. */
    include: boolean;
    /** Numéro et lien une fois créée sur GitHub. */
    number: number | null;
    url: string | null;
}

/** Dépôt (`owner/name`) d'une issue du découpage : celui où elle existe, sinon celui où elle sera créée. */
export function specIssueRepo(issue: SpecIssue, home: string): string {
    return /github\.[^/]+\/([^/]+\/[^/]+)\/issues\//.exec(issue.url ?? '')?.[1] ?? issue.repo ?? home;
}

export const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Découpage d'une spec en issues : une parente (facultative) et ses sous-issues. */
export interface SpecPlan {
    runId: number;
    /** Fichier JSON que la session écrit ; l'app l'importe dès qu'il change. */
    file: string;
    /** Dépôt où créer les issues. */
    repoId: number | null;
    parent: SpecIssue | null;
    issues: SpecIssue[];
    importedAt: string | null;
}

/** Passage cité (d'une réponse de Claude ou de la spec), envoyé avec le message suivant. */
export interface Quote {
    id: string;
    text: string;
    /** D'où vient le passage : `SPEC.md`, ou absent pour le fil du chat. */
    source?: string;
    /** Annotation : ce que tu en dis. */
    comment?: string;
}

/** Lien GitHub d'une issue ou d'une PR, pour l'en-tête d'un onglet. */
export interface GithubLink {
    kind: 'issue' | 'pr';
    number: number;
    title: string;
    url: string;
    state: 'OPEN' | 'CLOSED' | 'MERGED';
    isDraft?: boolean;
}

/** Workflow GitHub Actions déclenché par le merge de la branche de l'onglet dans develop ou master. */
export interface WorkflowLink {
    id: number;
    name: string;
    url: string;
    /** Branche où le merge a eu lieu (`develop`, `master`). */
    target: string;
    status: string;
    /** `success`, `failure`, `cancelled`… une fois terminé. */
    conclusion: string | null;
    createdAt: string;
}

export interface RunLinks {
    links: GithubLink[];
    workflows: WorkflowLink[];
}

/** Page écrite par une session dans son dossier d'artifacts, servie par l'app. */
export interface ArtifactFile {
    name: string;
    /** Adresse où l'app la sert (`/artifacts/<onglet>/<nom>`). */
    url: string;
    size: number;
    updatedAt: string;
}

export type ServerMessage =
    | { type: 'hello'; runs: Run[]; repos: Repo[]; account?: AccountUsage; asks: AskRequest[]; approval: ApprovalSettings; tagList: string[] }
    /** Tags enregistrés (proposés dans les menus de tags), après un changement. */
    | { type: 'tagList'; tags: string[] }
    | { type: 'approval'; settings: ApprovalSettings }
    | { type: 'spec'; spec: SpecFile }
    | { type: 'specPlan'; plan: SpecPlan }
    | { type: 'batch'; items: BatchItem[] }
    | { type: 'home'; items: HomeItem[] }
    | { type: 'homeGithub'; status: HomeGithubStatus }
    | { type: 'account'; account: AccountUsage }
    | { type: 'sdk'; runId: number; message: SDKMessage }
    | { type: 'run'; run: Run }
    | { type: 'runDeleted'; runId: number }
    | { type: 'replay'; runId: number; messages: SDKMessage[]; asks: AskRequest[]; commands: SlashCommandInfo[]; models: ModelChoice[]; usage?: UsageInfo; jobs: JobInfo[] }
    | { type: 'mcp'; status: McpStatus }
    | { type: 'ask'; ask: AskRequest }
    | { type: 'askResolved'; runId: number; requestId: string }
    | { type: 'commands'; runId: number; commands: SlashCommandInfo[] }
    | { type: 'models'; runId: number; models: ModelChoice[] }
    | { type: 'usage'; usage: UsageInfo }
    | { type: 'job'; job: JobInfo }
    /** Liens GitHub et workflows d'un onglet, relus en arrière-plan (l'en-tête les affiche sans attendre). */
    | { type: 'runLinks'; runId: number; links: RunLinks }
    | { type: 'review'; review: ReviewState }
    | { type: 'progress'; opId: string; steps: ProgressStep[] }
    | { type: 'error'; runId?: number; message: string };
