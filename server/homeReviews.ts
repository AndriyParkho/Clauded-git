import { deleteHomeRow, findImplementRun, getHomeRow, insertHomeRow, listHomeRows, listRepos, setHomePayload, updateHomeRow, type HomeRow } from './db.js';
import { graphqlPartial } from './github.js';
import { doneByUser, homeChanged, homeEvents } from './home.js';
import { loadProfile, saveProfile } from './profiles.js';
import type { HomeAssigned, HomeGithubStatus, HomeReview, HomeReviewIssue, Repo } from '../shared/protocol.js';

/**
 * Second volet du relevé : les issues qui me sont assignées, au Status « prête » ou « en cours »
 * (`profile.readyStatuses`), sans travail commencé (branche liée, PR ouverte, onglet d'implémentation).
 * Lignes `assigned:<repo>:<issue>`.
 *
 * Relevé GitHub de l'accueil (SPEC-accueil.md §4.2 et §8), à la demande : les PR ouvertes des autres
 * dont une issue associée a un Status de review (`profile.reviewStatuses`) dans le GitHub Project,
 * plus celles où une review m'est demandée. Elles sont écrites dans `home_item` (`review:<repo>:<pr>`)
 * pour que le masquage et la colonne choisie à la main survivent aux passages suivants.
 */

/** PR lues par dépôt ; divisé par deux pour un second essai si GitHub expire (502/504). */
const SEARCH_SIZE = 50;
const RETRY_SIZE = 20;
const MIN_REMAINING = 500;

const PR_FIELDS = `
    number title url state isDraft
    author { login }
    closingIssuesReferences(first: 3) {
        nodes {
            number title
            repository { nameWithOwner }
            projectItems(first: 3) { nodes { fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } }
        }
    }
    reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } } } }
    timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 5) {
        nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { login } } } }
    }
`;

interface PrNode {
    number: number;
    title: string;
    url: string;
    state: 'OPEN' | 'CLOSED' | 'MERGED';
    isDraft: boolean;
    author: { login: string } | null;
    closingIssuesReferences: {
        nodes: Array<{
            number: number;
            title: string;
            repository: { nameWithOwner: string };
            projectItems: { nodes: Array<{ fieldValueByName: { name?: string } | null }> };
        }>;
    };
    reviewRequests: { nodes: Array<{ requestedReviewer: { login?: string } | null }> };
    timelineItems: { nodes: Array<{ createdAt?: string; requestedReviewer?: { login?: string } | null }> };
}

type SearchResult = { nodes: Array<PrNode | Record<string, never>> } | null;
type RateLimit = { remaining: number; resetAt: string };

const isPr = (node: PrNode | Record<string, never>): node is PrNode => 'number' in node;
const slugOf = (repo: Repo): string => `${repo.owner}/${repo.name}`;
export const reviewKey = (repoId: number, prNumber: number): string => `review:${repoId}:${prNumber}`;

// ---------------------------------------------------------------------------------------------
// État du relevé
// ---------------------------------------------------------------------------------------------

let status: HomeGithubStatus = { at: null, running: false, remaining: null, errors: [], repoIds: [] };
let current: Promise<HomeGithubStatus> | undefined;

/** Dépôts dont les reviews sont relevées : ceux dont le profil a `homeReviews: true`. */
async function reviewRepos(): Promise<Repo[]> {
    const repos = listRepos().filter((r) => r.enabled && r.owner && r.name);
    const chosen = await Promise.all(repos.map(async (repo) => ((await loadProfile(repo)).homeReviews ? repo : null)));
    return chosen.filter((r): r is Repo => r !== null);
}

export async function githubStatus(): Promise<HomeGithubStatus> {
    const repoIds = (await reviewRepos()).map((r) => r.id);
    if (JSON.stringify(repoIds) !== JSON.stringify(status.repoIds)) setStatus({ repoIds });
    return status;
}

/** Choix des dépôts relevés. Un dépôt retiré perd ses reviews pas encore faites. */
export async function setReviewRepos(repoIds: number[]): Promise<HomeGithubStatus> {
    const wantedIds = new Set(repoIds);
    let removed = false;
    for (const repo of listRepos()) {
        const profile = await loadProfile(repo);
        const on = wantedIds.has(repo.id);
        if (Boolean(profile.homeReviews) !== on) await saveProfile(repo, { ...profile, homeReviews: on });
        if (on) continue;
        for (const row of listHomeRows()) {
            if ((row.source === 'review' || row.source === 'assigned') && row.repoIds[0] === repo.id) {
                deleteHomeRow(row.key);
                removed = true;
            }
        }
    }
    if (removed) homeChanged();
    await githubStatus();
    return status;
}

function setStatus(patch: Partial<HomeGithubStatus>): void {
    status = { ...status, ...patch };
    homeEvents.emit('github', status);
}

/**
 * Lance un passage (ou rejoint celui en cours). `maxAgeMs` : ne fait rien si le dernier passage est
 * plus récent (ouverture de la page).
 */
export function refreshGithub(maxAgeMs?: number): Promise<HomeGithubStatus> {
    if (current) return current;
    if (maxAgeMs !== undefined && status.at && Date.now() - Date.parse(status.at) < maxAgeMs) return Promise.resolve(status);
    setStatus({ running: true });
    current = collect()
        .catch((error: unknown) => {
            setStatus({ errors: [String(error instanceof Error ? error.message : error)] });
        })
        .then(() => {
            setStatus({ running: false });
            return status;
        })
        .finally(() => {
            current = undefined;
        });
    return current;
}

// ---------------------------------------------------------------------------------------------
// Lecture GitHub
// ---------------------------------------------------------------------------------------------

interface RepoScan {
    repo: Repo;
    statuses: Set<string>;
    /** PR ouvertes des autres, hors brouillons (les 50 plus récentes). */
    open: PrNode[];
    /** Numéros des PR où une review m'est demandée (`review-requested:@me`). */
    requested: Set<number>;
}

interface RepoData {
    viewer: { login: string };
    rateLimit: RateLimit | null;
    open: SearchResult;
    asked: SearchResult;
}

/** Une requête par dépôt : une grosse requête pour tous fait expirer GitHub (HTTP 502). */
async function scanRepo(repo: Repo, size: number): Promise<RepoData> {
    return graphqlPartial<RepoData>(
        `query($q: String!, $r: String!) {
            viewer { login }
            rateLimit { remaining resetAt }
            open: search(query: $q, type: ISSUE, first: ${size}) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
            asked: search(query: $r, type: ISSUE, first: 20) { nodes { ... on PullRequest { number } } }
        }`,
        {
            q: `repo:${slugOf(repo)} is:pr is:open draft:false -author:@me sort:updated-desc`,
            r: `repo:${slugOf(repo)} is:pr is:open review-requested:@me`,
        },
    );
}

const timedOut = (error: unknown): boolean => /HTTP 50[234]|timeout|timed out/i.test(String(error));

async function scanRepos(repos: Repo[], errors: string[]): Promise<{ viewer: string | null; scans: RepoScan[]; remaining: number | null }> {
    let viewer: string | null = null;
    let remaining: number | null = null;
    const scans: RepoScan[] = [];
    // L'un après l'autre : on s'arrête dès que le rate limit est trop bas.
    for (const repo of repos) {
        let data: RepoData;
        try {
            data = await scanRepo(repo, SEARCH_SIZE).catch((error: unknown) => {
                if (timedOut(error)) return scanRepo(repo, RETRY_SIZE);
                throw error;
            });
        } catch (error) {
            errors.push(`${slugOf(repo)}: ${String(error instanceof Error ? error.message : error)}`);
            continue;
        }
        viewer ??= data.viewer?.login ?? null;
        if (data.rateLimit) remaining = data.rateLimit.remaining;
        if (!data.open || !data.asked) {
            errors.push(`${slugOf(repo)}: unreadable on GitHub`);
            continue;
        }
        const profile = await loadProfile(repo);
        scans.push({
            repo,
            statuses: new Set((profile.reviewStatuses ?? ['Review']).map(statusKey)),
            open: data.open.nodes.filter(isPr),
            requested: new Set(data.asked.nodes.filter(isPr).map((n) => n.number)),
        });
        if (remaining !== null && remaining < MIN_REMAINING) break;
    }
    return { viewer, scans, remaining };
}

/** État de PR précises (suivies mais absentes de la recherche), en une requête par alias. */
async function readPulls(wanted: Array<{ repo: Repo; numbers: number[] }>): Promise<Map<string, PrNode>> {
    const found = new Map<string, PrNode>();
    const fields = wanted
        .filter((w) => w.numbers.length > 0)
        .map(
            ({ repo, numbers }) =>
                `r${repo.id}: repository(owner: ${JSON.stringify(repo.owner)}, name: ${JSON.stringify(repo.name)}) { ${numbers.map((n) => `p${n}: pullRequest(number: ${n}) { ${PR_FIELDS} }`).join('\n')} }`,
        );
    if (fields.length === 0) return found;
    const data = await graphqlPartial<Record<string, Record<string, PrNode | null> | null>>(`query { ${fields.join('\n')} }`, {});
    for (const { repo, numbers } of wanted) {
        for (const n of numbers) {
            const node = data[`r${repo.id}`]?.[`p${n}`];
            if (node) found.set(reviewKey(repo.id, n), node);
        }
    }
    return found;
}

// ---------------------------------------------------------------------------------------------
// Calcul
// ---------------------------------------------------------------------------------------------

function reviewOf(node: PrNode, repo: Repo, viewer: string, requestedBySearch: boolean): HomeReview {
    const me = viewer.toLowerCase();
    const mine = (login: string | undefined): boolean => login?.toLowerCase() === me;
    const issues: HomeReviewIssue[] = node.closingIssuesReferences.nodes.map((issue) => {
        const statusName = issue.projectItems.nodes.map((p) => p.fieldValueByName?.name).find((name): name is string => Boolean(name)) ?? null;
        const other = issue.repository.nameWithOwner.toLowerCase() !== slugOf(repo).toLowerCase();
        return { number: issue.number, title: issue.title, status: statusName, ...(other ? { otherRepo: issue.repository.nameWithOwner } : {}) };
    });
    const requestedAt = node.timelineItems.nodes
        .filter((e) => e.createdAt && mine(e.requestedReviewer?.login))
        .map((e) => e.createdAt as string)
        .sort()
        .pop() ?? null;
    const pending = node.reviewRequests.nodes.some((r) => mine(r.requestedReviewer?.login));
    return { url: node.url, author: node.author?.login ?? 'ghost', issues, requested: requestedBySearch || pending, requestedAt };
}

/** Nom de Status comparable : sans emoji, ponctuation ni casse (« 👀 Review » = « Review »). */
const statusKey = (name: string): string =>
    name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();

const inReview = (review: HomeReview, statuses: Set<string>): boolean => review.issues.some((i) => i.status !== null && statuses.has(statusKey(i.status)));

/** Une review à afficher : PR ouverte d'un autre, pas en brouillon, issue en Review ou review demandée. */
function wanted(node: PrNode, review: HomeReview, statuses: Set<string>, viewer: string): boolean {
    if (node.state !== 'OPEN' || node.isDraft) return false;
    if (node.author?.login.toLowerCase() === viewer.toLowerCase()) return false;
    return inReview(review, statuses) || review.requested;
}

/** Écrit (ou met à jour) la ligne d'une review à faire. */
function upsert(repo: Repo, node: PrNode, review: HomeReview): boolean {
    const key = reviewKey(repo.id, node.number);
    const row = getHomeRow(key);
    if (!row) {
        insertHomeRow({ key, source: 'review', kind: 'pr', title: node.title, repoIds: [repo.id], prNumber: node.number, payload: { review } });
        return true;
    }
    let changed = false;
    let payload = { ...row.payload, review };
    // Masquée : seule une demande de review à mon nom, postérieure au masquage, la fait revenir.
    if (row.payload.hiddenAt && review.requestedAt && review.requestedAt > row.payload.hiddenAt) payload = { ...payload, hiddenAt: null };
    if (JSON.stringify(payload) !== JSON.stringify(row.payload)) {
        setHomePayload(key, payload);
        changed = true;
    }
    // Revenue en Review (ou PR rouverte) après un passage automatique en fait : elle revient.
    const reopen = row.doneAt !== null && !doneByUser(row.doneReason);
    if (row.title !== node.title || reopen) {
        updateHomeRow(key, { title: node.title, ...(reopen ? { doneAt: null, doneReason: null } : {}) });
        changed = true;
    }
    return changed;
}

function markDone(row: HomeRow, reason: 'merged' | 'closed' | 'status'): void {
    updateHomeRow(row.key, { doneAt: new Date().toISOString(), doneReason: reason, col: null });
}

async function collect(): Promise<void> {
    const errors: string[] = [];
    const repos = await reviewRepos();
    setStatus({ repoIds: repos.map((r) => r.id) });
    if (repos.length === 0) {
        setStatus({ at: new Date().toISOString(), errors: [] });
        return;
    }
    const { viewer, scans, remaining } = await scanRepos(repos, errors);
    if (remaining !== null && remaining < MIN_REMAINING) {
        setStatus({ remaining, errors: [...errors, `GitHub rate limit almost reached (${remaining} points left): refresh stopped`] });
        return;
    }
    if (viewer === null) {
        setStatus({ remaining, errors });
        return;
    }

    let changed = false;
    const seen = new Set<string>();
    const scanned = new Map(scans.map((s) => [s.repo.id, s]));
    for (const scan of scans) {
        for (const node of scan.open) {
            const review = reviewOf(node, scan.repo, viewer, scan.requested.has(node.number));
            if (!wanted(node, review, scan.statuses, viewer)) continue;
            seen.add(reviewKey(scan.repo.id, node.number));
            changed = upsert(scan.repo, node, review) || changed;
        }
    }

    // Reviews suivies et pas encore faites qui n'ont pas été revues : leur PR est lue une par une.
    const openKeys = new Set(scans.flatMap((s) => s.open.map((n) => reviewKey(s.repo.id, n.number))));
    const tracked = listHomeRows().filter((r) => r.source === 'review' && r.doneAt === null && !seen.has(r.key) && r.prNumber !== null && scanned.has(r.repoIds[0] ?? -1));
    const missing = new Map<number, number[]>();
    for (const row of tracked) {
        // Dans la recherche mais plus voulue : l'issue a quitté le Status de review.
        if (openKeys.has(row.key)) {
            markDone(row, 'status');
            changed = true;
            continue;
        }
        const repoId = row.repoIds[0] as number;
        missing.set(repoId, [...(missing.get(repoId) ?? []), row.prNumber as number]);
    }
    if (missing.size > 0) {
        try {
            const pulls = await readPulls([...missing].map(([repoId, numbers]) => ({ repo: (scanned.get(repoId) as RepoScan).repo, numbers })));
            for (const row of tracked) {
                const node = pulls.get(row.key);
                const scan = scanned.get(row.repoIds[0] ?? -1);
                if (!node || !scan || openKeys.has(row.key)) continue;
                if (node.state === 'MERGED' || node.state === 'CLOSED') {
                    markDone(row, node.state === 'MERGED' ? 'merged' : 'closed');
                    changed = true;
                    continue;
                }
                // Ouverte mais hors des 50 plus récentes (ou repassée en brouillon) : on garde la ligne à jour.
                const review = reviewOf(node, scan.repo, viewer, false);
                if (!node.isDraft && !inReview(review, scan.statuses) && !review.requested) {
                    markDone(row, 'status');
                    changed = true;
                } else if (!node.isDraft) {
                    changed = upsert(scan.repo, node, review) || changed;
                }
            }
        } catch (error) {
            errors.push(`tracked PRs: ${String(error instanceof Error ? error.message : error)}`);
        }
    }

    for (const scan of scans) changed = (await collectAssigned(scan.repo, errors)) || changed;

    setStatus({ at: new Date().toISOString(), remaining, errors });
    if (changed) homeChanged();
}

// ---------------------------------------------------------------------------------------------
// Issues assignées, prêtes à commencer
// ---------------------------------------------------------------------------------------------

export const assignedKey = (repoId: number, issue: number): string => `assigned:${repoId}:${issue}`;

interface AssignedNode {
    number: number;
    title: string;
    url: string;
    state: 'OPEN' | 'CLOSED';
    parent: { number: number; title: string } | null;
    linkedBranches: { totalCount: number };
    subIssues: { totalCount: number };
    closedByPullRequestsReferences: { nodes: Array<{ state: string }> };
    projectItems: { nodes: Array<{ fieldValueByName: { name?: string } | null }> };
}

const ASSIGNED_FIELDS = `
    number title url state
    parent { number title }
    linkedBranches(first: 1) { totalCount }
    subIssues(first: 1) { totalCount }
    closedByPullRequestsReferences(first: 5, includeClosedPrs: false) { nodes { state } }
    projectItems(first: 3) { nodes { fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } }
`;

const issueStatus = (node: AssignedNode): string | null => node.projectItems.nodes.map((p) => p.fieldValueByName?.name).find((name): name is string => Boolean(name)) ?? null;

/** Travail déjà commencé : branche liée sur GitHub, PR ouverte qui la ferme, ou onglet d'implémentation. */
const started = (repo: Repo, node: AssignedNode): boolean =>
    node.linkedBranches.totalCount > 0 || node.closedByPullRequestsReferences.nodes.some((pr) => pr.state === 'OPEN') || findImplementRun(repo.id, node.number) !== undefined;

/** Une requête par dépôt, séparée de celle des PR pour rester légère. Renvoie « quelque chose a changé ». */
async function collectAssigned(repo: Repo, errors: string[]): Promise<boolean> {
    let nodes: AssignedNode[];
    try {
        const data = await graphqlPartial<{ mine: { nodes: Array<AssignedNode | Record<string, never>> } | null }>(
            `query($m: String!) { mine: search(query: $m, type: ISSUE, first: 50) { nodes { ... on Issue { ${ASSIGNED_FIELDS} } } } }`,
            { m: `repo:${slugOf(repo)} is:issue is:open assignee:@me sort:updated-desc` },
        );
        if (!data.mine) throw new Error('unreadable on GitHub');
        nodes = data.mine.nodes.filter((n): n is AssignedNode => 'number' in n);
    } catch (error) {
        errors.push(`${slugOf(repo)} (assigned issues): ${String(error instanceof Error ? error.message : error)}`);
        return false;
    }
    const statuses = new Set(((await loadProfile(repo)).readyStatuses ?? ['Ready', 'Doing']).map(statusKey));
    let changed = false;
    const seen = new Set<string>();
    for (const node of nodes) {
        const statusName = issueStatus(node);
        // Une parente (projet) ne se commence pas : ce sont ses sous-issues qui arrivent ici.
        if (statusName === null || !statuses.has(statusKey(statusName)) || node.subIssues.totalCount > 0 || started(repo, node)) continue;
        const key = assignedKey(repo.id, node.number);
        seen.add(key);
        const assigned: HomeAssigned = { url: node.url, status: statusName };
        const parent = node.parent ? { number: node.parent.number, title: node.parent.title } : null;
        const row = getHomeRow(key);
        if (!row) {
            insertHomeRow({ key, source: 'assigned', kind: 'issue', title: node.title, repoIds: [repo.id], issueNumber: node.number, payload: { assigned, parent } });
            changed = true;
            continue;
        }
        const payload = { ...row.payload, assigned, parent };
        if (JSON.stringify(payload) !== JSON.stringify(row.payload)) {
            setHomePayload(key, payload);
            changed = true;
        }
        const reopen = row.doneAt !== null && !doneByUser(row.doneReason);
        if (row.title !== node.title || reopen) {
            updateHomeRow(key, { title: node.title, ...(reopen ? { doneAt: null, doneReason: null } : {}) });
            changed = true;
        }
    }

    // Lignes suivies qui ne sont plus voulues.
    const openNumbers = new Set(nodes.map((n) => n.number));
    const gone = listHomeRows().filter((r) => r.source === 'assigned' && r.doneAt === null && r.repoIds[0] === repo.id && !seen.has(r.key) && r.issueNumber !== null);
    const closedCheck = gone.filter((r) => !openNumbers.has(r.issueNumber as number)).map((r) => r.issueNumber as number);
    let states: Record<string, { state: string } | null> = {};
    if (closedCheck.length > 0) {
        try {
            const data = await graphqlPartial<{ repo: Record<string, { state: string } | null> | null }>(
                `query { repo: repository(owner: ${JSON.stringify(repo.owner)}, name: ${JSON.stringify(repo.name)}) { ${closedCheck.map((n) => `i${n}: issue(number: ${n}) { state }`).join(' ')} } }`,
                {},
            );
            states = data.repo ?? {};
        } catch (error) {
            errors.push(`${slugOf(repo)} (tracked issues): ${String(error instanceof Error ? error.message : error)}`);
            return changed;
        }
    }
    for (const row of gone) {
        if (states[`i${row.issueNumber}`]?.state === 'CLOSED') {
            markDone(row, 'closed');
        } else if (!row.payload.hiddenAt) {
            // Commencée, plus assignée, ou Status changé : la ligne s'efface (l'onglet ou la PR prend le relais).
            deleteHomeRow(row.key);
        } else continue;
        changed = true;
    }
    return changed;
}
