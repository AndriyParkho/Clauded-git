import type {
    ArtifactFile,
    BatchAnalysis,
    BatchEdits,
    BatchItem,
    BatchResult,
    BrunoState,
    CleanupList,
    WorktreeStats,
    ExistingBranch,
    HomeGithubStatus,
    HomeItem,
    HomeItemPatch,
    HomeOpenResult,
    NewHomeNote,
    RunLinks,
    InvestigationEnv,
    InvestigationReport,
    MemoryInfo,
    IssueDependency,
    IssueDetailResponse,
    IssueFilter,
    IssueState,
    JobInfo,
    OpenApp,
    PullDetail,
    PullDetailResponse,
    PullFilter,
    Repo,
    RepoIssues,
    RepoPulls,
    ReviewDraft,
    ReviewEvent,
    ReviewState,
    Run,
    RunIntent,
    GuideState,
    NewStyleFeedback,
    StyleFeedback,
    RunType,
    SessionHistoryItem,
    SkillInfo,
    FalsePositiveSuggestion,
    FalsePositivesInfo,
    SpecFile,
    SpecIssue,
    SpecPlan,
    WorktreeInfo,
} from '../../shared/protocol';

/** GET en cours, partagés : plusieurs composants qui demandent la même chose ne font qu'un appel. */
const inflight = new Map<string, Promise<unknown>>();
/**
 * Lectures qui changent rarement, gardées un moment côté navigateur (profil du dépôt lu par l'en-tête,
 * le menu Commandes, la palette et les boutons de merge ; skills ; sessions passées).
 */
const KEEP: Array<[RegExp, number]> = [
    [/^\/api\/repos\/\d+\/profile$/, 60_000],
    [/^\/api\/repos\/\d+\/skills$/, 60_000],
    [/^\/api\/repos\/\d+\/sessions$/, 15_000],
];
const kept = new Map<string, { at: number; value: unknown }>();
/** Incrémenté à chaque écriture : une lecture partie avant ne doit ni être partagée ni gardée. */
let generation = 0;

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
    if (method !== 'GET') {
        // Une écriture peut rendre fausse n'importe quelle lecture gardée ou en cours : on repart de zéro.
        generation++;
        kept.clear();
        inflight.clear();
        return send<T>(method, url, body);
    }
    const started = generation;
    const ttl = KEEP.find(([pattern]) => pattern.test(url))?.[1];
    const hit = kept.get(url);
    if (ttl !== undefined && hit && Date.now() - hit.at < ttl) return hit.value as T;
    const pending = inflight.get(url);
    if (pending) return pending as Promise<T>;
    const promise = send<T>(method, url)
        .then((value) => {
            if (ttl !== undefined && generation === started) kept.set(url, { at: Date.now(), value });
            return value;
        })
        .finally(() => {
            if (inflight.get(url) === promise) inflight.delete(url);
        });
    inflight.set(url, promise);
    return promise;
}

/** Erreur d'un appel à l'API ; `protectedBranch` : commit & push refusé sur la branche de base ou d'intégration. */
export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly protectedBranch?: string,
    ) {
        super(message);
    }
}

async function send<T>(method: string, url: string, body?: unknown): Promise<T> {
    const response = await fetch(url, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = (await response.json().catch(() => ({}))) as T & { error?: string; message?: string; protected?: string };
    // Erreur levée côté serveur : Fastify met le texte dans `message` (et « Internal Server Error » dans `error`).
    if (!response.ok) throw new ApiError(payload.message ?? payload.error ?? `${method} ${url}: ${response.status}`, response.status, payload.protected);
    return payload;
}

/** Projets du worktree d'un onglet (dossiers où lancer les commandes). */
export interface ProjectsInfo {
    projects: string[];
    touched: Array<{ path: string; files: number }>;
    suggested: string;
}

export interface Profile {
    baseBranch: string;
    integrationBranch: string | null;
    branchFormat: string;
    worktreesDir: string;
    install: string | null;
    copyFiles: string[];
    commands: Record<string, string>;
    reviewSkill: string | null;
    selfReviewSkill: string | null;
    instructions: string;
    bruno: string | null;
    implementMcp: 'project' | 'none' | 'all';
    commitModel: string;
    conflictModel: string;
    reviewStatuses: string[];
    readyStatuses: string[];
    homeReviews: boolean;
}

export const api = {
    repos: () => request<Repo[]>('GET', '/api/repos'),
    addRepo: (path: string) => request<{ status: 'added' | 'exists'; repo: Repo }>('POST', '/api/repos', { path }),
    scanRepos: (root: string) => request<{ found: string[]; added: Repo[]; existing: Repo[] }>('POST', '/api/repos/scan', { root }),
    patchRepo: (id: number, patch: { enabled?: boolean }) => request<Repo>('PATCH', `/api/repos/${id}`, patch),
    deleteRepo: (id: number) => request<{ ok: true }>('DELETE', `/api/repos/${id}`),
    repoSessions: (id: number) => request<SessionHistoryItem[]>('GET', `/api/repos/${id}/sessions`),
    profile: (id: number) => request<{ path: string; profile: Profile }>('GET', `/api/repos/${id}/profile`),
    saveProfile: (id: number, profile: Profile) => request<{ path: string; profile: Profile }>('PUT', `/api/repos/${id}/profile`, profile),

    issues: (params: { repoId?: number; filter: IssueFilter; state: IssueState; refresh?: boolean; more?: boolean }) => {
        const query = new URLSearchParams({ filter: params.filter, state: params.state });
        if (params.repoId !== undefined) query.set('repoId', String(params.repoId));
        if (params.refresh) query.set('refresh', '1');
        if (params.more) query.set('more', '1');
        return request<RepoIssues[]>('GET', `/api/issues?${query}`);
    },
    issue: (repoId: number, number: number) => request<IssueDetailResponse>('GET', `/api/repos/${repoId}/issues/${number}`),
    resumeIssueSession: (repoId: number, number: number, sessionId: string) => request<Run>('POST', `/api/repos/${repoId}/issues/${number}/resume`, { sessionId }),
    openIn: (path: string, app: OpenApp) => request<{ ok: true }>('POST', '/api/open-in', { path, app }),
    issueChat: (repoId: number, number: number) => request<{ run: Run; draft: string }>('POST', `/api/repos/${repoId}/issues/${number}/chat`),
    /** Branche où l'issue a déjà du travail (null : rien, ou son onglet existe). */
    existingBranch: (repoId: number, number: number) => request<{ branch: ExistingBranch | null }>('GET', `/api/repos/${repoId}/issues/${number}/existing-branch`),
    /** Onglet sur la branche existante, sans consigne ; `draft` = question de point d'étape. */
    branchChat: (repoId: number, number: number, opId?: string) => request<{ run: Run; draft: string }>('POST', `/api/repos/${repoId}/issues/${number}/branch-chat`, { opId }),
    implement: (repoId: number, number: number, planMode: boolean, opId?: string) => request<Run>('POST', `/api/repos/${repoId}/issues/${number}/implement`, { planMode, opId }),
    /** Dépendances entre des issues (et envers des issues/PR hors sélection) ; `claude` ajoute l'avis de Claude. */
    dependencies: (repoId: number, issues: number[], options: { claude?: boolean; refresh?: boolean } = {}) => request<BatchAnalysis>('POST', `/api/repos/${repoId}/issues/dependencies`, { issues, ...options }),
    saveBatchEdits: (repoId: number, issues: number[], edits: BatchEdits) => request<{ ok: true }>('PUT', `/api/repos/${repoId}/issues/dependencies/edits`, { issues, edits }),
    batch: (repoId: number, body: { issues: number[]; dependencies: Array<Pick<IssueDependency, 'issue' | 'dependsOn'>>; links?: Array<Pick<IssueDependency, 'issue' | 'dependsOn'>>; planMode: boolean; opId?: string }) => request<BatchResult>('POST', `/api/repos/${repoId}/issues/batch`, body),
    worktrees: (fresh = false) => request<WorktreeStats>('GET', `/api/worktrees${fresh ? '?fresh=1' : ''}`),
    cleanup: (repoId: number) => request<CleanupList>('GET', `/api/repos/${repoId}/cleanup`),
    /** Lance la suppression en tâche de fond : le job rendu se suit par websocket. */
    runCleanup: (repoId: number, ids: string[]) => request<JobInfo>('POST', `/api/repos/${repoId}/cleanup`, { ids }),
    bruno: (repoId: number) => request<BrunoState>('GET', `/api/repos/${repoId}/bruno`),
    switchBruno: (repoId: number, path: string) => request<BrunoState & { output: string }>('POST', `/api/repos/${repoId}/bruno`, { path }),
    batchItems: () => request<BatchItem[]>('GET', '/api/batch'),
    startBatchItem: (repoId: number, number: number) => request<Run>('POST', `/api/repos/${repoId}/batch/${number}/start`),
    cancelBatchItem: (repoId: number, number: number) => request<{ ok: true }>('DELETE', `/api/repos/${repoId}/batch/${number}`),

    runs: () => request<Run[]>('GET', '/api/runs'),
    createRun: (body: { repoId?: number; cwd?: string; type?: RunType; title?: string; sessionId?: string }) => request<Run>('POST', '/api/runs', body),
    intentChat: (repoId: number, body: { intent: RunIntent; env?: InvestigationEnv; issueNumber?: number; prNumber?: number }) => request<{ run: Run; draft: string }>('POST', `/api/repos/${repoId}/intent-chat`, body),
    memory: (runId: number) => request<MemoryInfo>('GET', `/api/runs/${runId}/memory`),
    openMemoryFile: (runId: number, path: string) => request<{ ok: true }>('POST', `/api/runs/${runId}/memory/open`, { path }),
    report: (runId: number) => request<InvestigationReport>('GET', `/api/runs/${runId}/report`),
    publishReport: (runId: number) => request<Run>('POST', `/api/runs/${runId}/report/publish`),
    fixFromReport: (runId: number, opId?: string) => request<Run>('POST', `/api/runs/${runId}/report/fix`, { opId }),
    implementHere: (runId: number, compact: boolean, opId?: string) => request<Run>('POST', `/api/runs/${runId}/implement-here`, { compact, opId }),
    implementationToPr: (runId: number) => request<Run>('POST', `/api/runs/${runId}/to-pr`),
    openRun: (id: number) => request<Run>('POST', `/api/runs/${id}/open`),
    closeRun: (id: number) => request<Run>('POST', `/api/runs/${id}/close`),
    renameRun: (id: number, title: string) => request<Run>('PATCH', `/api/runs/${id}`, { title }),
    setTags: (id: number, tags: string[]) => request<Run>('PUT', `/api/runs/${id}/tags`, { tags }),
    setTagList: (tags: string[]) => request<{ tags: string[] }>('PUT', '/api/tags', { tags }),
    deleteRun: (id: number) => request<{ ok: true }>('DELETE', `/api/runs/${id}`),

    worktree: (id: number) => request<WorktreeInfo>('GET', `/api/runs/${id}/worktree`),
    /** Diff de l'onglet par rapport à sa base ; `local` : avec ce qui n'est pas commité (et la liste de ces fichiers). */
    diff: (id: number, local = false) => request<{ stat: string; patch: string; localFiles: string[] }>('GET', `/api/runs/${id}/diff${local ? '?local=1' : ''}`),
    jobs: (id: number) => request<JobInfo[]>('GET', `/api/runs/${id}/jobs`),
    projects: (id: number) => request<ProjectsInfo>('GET', `/api/runs/${id}/projects`),
    command: (id: number, name: string, project?: string) => request<JobInfo>('POST', `/api/runs/${id}/command`, { name, ...(project ? { project } : {}) }),
    exec: (id: number, command: string, project?: string) => request<JobInfo>('POST', `/api/runs/${id}/exec`, { command, ...(project ? { project } : {}) }),
    install: (id: number) => request<JobInfo>('POST', `/api/runs/${id}/install`),
    commitPush: (id: number, allowProtected = false) => request<JobInfo>('POST', `/api/runs/${id}/commit-push`, { allowProtected }),
    editMessage: (id: number, uuid: string, text: string) => request<Run>('POST', `/api/runs/${id}/edit-message`, { uuid, text }),
    resetRun: (id: number) => request<Run>('POST', `/api/runs/${id}/reset`),
    sendJob: (id: string) => request<{ ok: true }>('POST', `/api/jobs/${id}/send`),
    stopJob: (jobId: string) => request<{ ok: true }>('POST', `/api/jobs/${jobId}/stop`),
    mergeBase: (id: number) => request<JobInfo>('POST', `/api/runs/${id}/merge-base`),
    mergeIntegration: (id: number) => request<JobInfo>('POST', `/api/runs/${id}/merge-integration`),
    /** Merge dans develop de la branche d'une issue ou d'une PR, hors onglet. */
    mergeIntegrationFor: (repoId: number, target: { issueNumber: number } | { prNumber: number }) => request<JobInfo>('POST', `/api/repos/${repoId}/merge-integration`, target),
    /** Merge de master dans la branche d'une issue ou d'une PR, hors onglet. */
    mergeBaseFor: (repoId: number, target: { issueNumber: number } | { prNumber: number }) => request<JobInfo>('POST', `/api/repos/${repoId}/merge-base`, target),
    /** `run` : le chat qui résout ; `job` : l'agent qui résout en arrière-plan. */
    resolveMerge: (jobId: string, chat = false) => request<{ run: Run; job?: undefined } | { job: JobInfo; run?: undefined }>('POST', `/api/jobs/${jobId}/resolve-merge`, { chat }),
    runPull: (id: number) => request<{ pull: PullDetail | null }>('GET', `/api/runs/${id}/pull`),
    startReview: (id: number) => request<{ ok: true }>('POST', `/api/runs/${id}/review`),
    sendReviewComments: (id: number) => request<{ sent: number }>('POST', `/api/runs/${id}/review-comments`),

    pulls: (params: { repoId?: number; filter: PullFilter; refresh?: boolean }) => {
        const query = new URLSearchParams({ filter: params.filter });
        if (params.repoId !== undefined) query.set('repoId', String(params.repoId));
        if (params.refresh) query.set('refresh', '1');
        return request<RepoPulls[]>('GET', `/api/pulls?${query}`);
    },
    pull: (repoId: number, number: number) => request<PullDetailResponse>('GET', `/api/repos/${repoId}/pulls/${number}`),
    pullDiff: (repoId: number, number: number) => request<{ patch: string }>('GET', `/api/repos/${repoId}/pulls/${number}/diff`),
    /** `worktree` : sort la branche dans un worktree ; sans, l'onglet tourne dans le checkout principal, en lecture seule. */
    openPull: (repoId: number, number: number, review: boolean, opId?: string, worktree = false) => request<Run>('POST', `/api/repos/${repoId}/pulls/${number}/open`, { review, worktree, opId }),
    /** Consignes du dépôt : commentaires de review gardés (avec les réponses de l'agent), mise à jour de la doc par un agent. */
    guide: (repoId: number) => request<GuideState>('GET', `/api/repos/${repoId}/guide`),
    recordFeedback: (repoId: number, body: { runId?: number; prNumber: number | null; items: NewStyleFeedback[] }) => request<{ ids: Array<number | null> }>('POST', `/api/repos/${repoId}/guide/feedback`, body),
    deleteFeedback: (repoId: number, id: number) => request<GuideState>('DELETE', `/api/repos/${repoId}/guide/feedback/${id}`),
    updateGuide: (repoId: number, all: boolean, opId?: string) => request<Run>('POST', `/api/repos/${repoId}/guide/update`, { all, opId }),
    /** Commentaires envoyés au chat d'un onglet, avec la réponse de l'agent à chacun. */
    runComments: (runId: number) => request<StyleFeedback[]>('GET', `/api/runs/${runId}/comments`),
    replyToComment: (id: number, body: string) => request<StyleFeedback>('POST', `/api/comments/${id}/replies`, { body }),
    resolveComment: (id: number, resolved: boolean) => request<StyleFeedback>('PATCH', `/api/comments/${id}`, { resolved }),
    /** Donne un worktree à un onglet de PR ouvert sans ; la conversation continue dedans. */
    createPrWorktree: (runId: number, opId?: string) => request<Run>('POST', `/api/runs/${runId}/pr-worktree`, { opId }),
    skills: (repoId: number) => request<SkillInfo[]>('GET', `/api/repos/${repoId}/skills`),
    falsePositives: (repoId: number) => request<{ info: FalsePositivesInfo | null }>('GET', `/api/repos/${repoId}/false-positives`),
    suggestFalsePositive: (repoId: number, input: { comment: string; reason: string; path?: string; code?: string }) => request<FalsePositiveSuggestion>('POST', `/api/repos/${repoId}/false-positives/suggest`, input),
    addFalsePositive: (repoId: number, line: string) => request<FalsePositivesInfo>('POST', `/api/repos/${repoId}/false-positives`, { line }),
    openFalsePositives: (repoId: number) => request<{ ok: true }>('POST', `/api/repos/${repoId}/false-positives/open`),
    review: (repoId: number, number: number) => request<ReviewState>('GET', `/api/repos/${repoId}/pulls/${number}/review`),
    patchReview: (repoId: number, number: number, patch: { body?: string; event?: ReviewEvent }) => request<ReviewState>('PATCH', `/api/repos/${repoId}/pulls/${number}/review`, patch),
    addDraft: (repoId: number, number: number, draft: Omit<ReviewDraft, 'id' | 'source'>) => request<ReviewState>('POST', `/api/repos/${repoId}/pulls/${number}/review/drafts`, draft),
    patchDraft: (repoId: number, number: number, id: number, patch: Partial<Pick<ReviewDraft, 'body' | 'label' | 'line' | 'startLine' | 'side'>>) => request<ReviewState>('PATCH', `/api/repos/${repoId}/pulls/${number}/review/drafts/${id}`, patch),
    deleteDraft: (repoId: number, number: number, id: number) => request<ReviewState>('DELETE', `/api/repos/${repoId}/pulls/${number}/review/drafts/${id}`),
    deleteDrafts: (repoId: number, number: number, ids: number[]) => request<ReviewState>('POST', `/api/repos/${repoId}/pulls/${number}/review/drafts/delete`, { ids }),
    adoptDrafts: (repoId: number, number: number, runId: number) => request<ReviewState>('POST', `/api/repos/${repoId}/pulls/${number}/review/adopt`, { runId }),
    publishReview: (repoId: number, number: number) => request<ReviewState>('POST', `/api/repos/${repoId}/pulls/${number}/review/publish`),

    /** Liens GitHub d'un onglet : son issue et sa PR, ou sa PR et ses issues. */
    runLinks: (runId: number) => request<RunLinks>('GET', `/api/runs/${runId}/links`),
    artifacts: (runId: number) => request<ArtifactFile[]>('GET', `/api/runs/${runId}/artifacts`),
    specs: () => request<Run[]>('GET', '/api/specs'),
    home: () => request<HomeItem[]>('GET', '/api/home'),
    homeGithub: () => request<HomeGithubStatus>('GET', '/api/home/github'),
    setReviewRepos: (repoIds: number[]) => request<HomeGithubStatus>('PUT', '/api/home/review-repos', { repoIds }),
    refreshHome: (maxAgeMs?: number) => request<HomeGithubStatus>('POST', '/api/home/refresh', maxAgeMs === undefined ? {} : { maxAgeMs }),
    createNote: (body: NewHomeNote) => request<HomeItem>('POST', '/api/home/notes', body),
    patchHomeItem: (key: string, patch: HomeItemPatch) => request<{ ok: true }>('PATCH', `/api/home/items/${encodeURIComponent(key)}`, patch),
    deleteHomeItem: (key: string) => request<{ ok: true }>('DELETE', `/api/home/items/${encodeURIComponent(key)}`),
    classifyHomeItem: (key: string) => request<{ ok: true }>('POST', `/api/home/items/${encodeURIComponent(key)}/classify`),
    openHomeItem: (key: string, repoId?: number, opId?: string) => request<HomeOpenResult>('POST', `/api/home/items/${encodeURIComponent(key)}/open`, { ...(repoId === undefined ? {} : { repoId }), ...(opId ? { opId } : {}) }),
    /** Nouvel onglet spec dans un dépôt ou un dossier (créé au besoin) ; `draft` = consigne pour la saisie. */
    startSpec: (body: { repoId?: number; cwd?: string; file?: string }) => request<{ run: Run; draft: string }>('POST', '/api/specs', body),
    spec: (runId: number) => request<SpecFile>('GET', `/api/runs/${runId}/spec`),
    specVersion: (versionId: number) => request<{ content: string }>('GET', `/api/spec-versions/${versionId}`),
    specPlan: (runId: number) => request<SpecPlan>('GET', `/api/runs/${runId}/spec/plan`),
    saveSpecPlan: (runId: number, patch: { repoId?: number | null; parent?: SpecIssue | null; issues?: SpecIssue[] }) => request<SpecPlan>('PUT', `/api/runs/${runId}/spec/plan`, patch),
    generateSpecPlan: (runId: number) => request<{ ok: true }>('POST', `/api/runs/${runId}/spec/plan/generate`),
    linkSpecIssues: (runId: number, number: number) => request<SpecPlan>('POST', `/api/runs/${runId}/spec/plan/link`, { number }),
    createSpecIssues: (runId: number, opId?: string) => request<{ plan: SpecPlan; warnings: string[] }>('POST', `/api/runs/${runId}/spec/plan/create`, { opId }),
};
