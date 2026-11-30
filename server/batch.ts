import { EventEmitter } from 'node:events';
import { deleteBatchItem, getBatchItem, getRepo, listBatchItems, saveBatchItem } from './db.js';
import { dependencyStatuses, launchOrder } from './dependencies.js';
import { addBlockedByLinks, getIssue } from './github.js';
import { implementIssue, reopenableImplementRun } from './implement.js';
import { forgetRunLinks } from './links.js';
import { Progress, SubProgress } from './progress.js';
import { sessions } from './sessions/manager.js';
import { occupying, queuedDetail, slotFree } from './slots.js';
import type { BatchItem, BatchResult, DependencyStatus, IssueDependency, Repo, Run } from '../shared/protocol.js';
import { isImplementation } from '../shared/protocol.js';

/** Diffuse la liste des issues en attente à chaque changement. */
export const batchEvents = new EventEmitter<{ batch: [items: BatchItem[]] }>();

function changed(): void {
    batchEvents.emit('batch', listBatchItems());
}

// Les lancements d'un même dépôt passent un par un : `git worktree add` et `git fetch` en parallèle
// sur un même dépôt se disputent les verrous. Les sessions, elles, tournent ensuite en parallèle.
const launchChains = new Map<number, Promise<unknown>>();

function serialized<T>(repoId: number, work: () => Promise<T>): Promise<T> {
    const previous = launchChains.get(repoId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    launchChains.set(repoId, next.catch(() => undefined));
    return next;
}

/** Ce qu'attend une issue, en clair : `pending` sont les dépendances elles-mêmes en attente (ou en échec). */
function waitingDetail(missing: number[], pending: Set<number>, statuses: Map<number, DependencyStatus> = new Map()): string {
    const why = (n: number): string => {
        if (pending.has(n)) return `#${n} (not started yet)`;
        const parent = statuses.get(n)?.openSubIssues;
        if (parent) return `#${n} (parent issue: waiting for it to close, ${parent} open sub-issue${parent !== 1 ? 's' : ''})`;
        return `#${n} (no PR yet)`;
    };
    return `waiting for ${missing.map(why).join(', ')}`;
}

/** Précision affichée au lancement d'une issue dépendante. */
function stackDetail(statuses: DependencyStatus[]): string | undefined {
    const stacked = statuses.find((s) => s.openPr);
    return stacked?.openPr ? `stacked on PR #${stacked.openPr.number} (${stacked.openPr.branch})` : undefined;
}

/** Lance une implémentation ; elle occupe une place dès maintenant (voir `slots.ts`). */
async function launch(repo: Repo, number: number, planMode: boolean, dependencies: DependencyStatus[], progress: Progress): Promise<Run> {
    return occupying(() => serialized(repo.id, () => implementIssue(repo, number, { planMode, dependencies }, progress)));
}

export interface BatchRequest {
    issues: number[];
    dependencies: Array<Pick<IssueDependency, 'issue' | 'dependsOn'>>;
    planMode: boolean;
    opId?: string | undefined;
    /**
     * Dépendances à écrire sur GitHub en « bloquée par » avant de lancer : celles qui touchent une
     * issue parente écartée du lot, pour qu'elles comptent quand on lancera ses sous-issues.
     */
    links?: Array<Pick<IssueDependency, 'issue' | 'dependsOn'>>;
}

/**
 * Lance l'implémentation de plusieurs issues, chacune dans son worktree et son onglet. Celles dont
 * les dépendances sont prêtes (fermées, ou avec une PR ouverte sur laquelle empiler) partent tout de
 * suite, dans la limite des places libres ; les autres sont mises en attente et partiront quand la PR
 * de leurs dépendances existera, ou quand une place se libérera.
 */
export async function startBatch(repo: Repo, request: BatchRequest): Promise<BatchResult> {
    const numbers = [...new Set(request.issues)];
    if (numbers.length === 0) throw new Error('no issue selected');
    const order = launchOrder(numbers, request.dependencies);
    const progress = new Progress(request.opId);
    const label = (n: number): string => `Issue #${n}`;
    const links = request.links ?? [];
    progress.plan([...(links.length ? ['Parent issue dependencies written to GitHub'] : []), ...order.map(label)]);
    if (links.length) {
        progress.step('Parent issue dependencies written to GitHub', links.map((l) => `#${l.issue} blocked by #${l.dependsOn}`).join(', '));
        // Un refus n'empêche pas le lot : il reste signalé dans l'étape.
        const warnings = await addBlockedByLinks(repo, links).catch((error: unknown) => [String(error)]);
        if (warnings.length) progress.detail(warnings.join('; '));
    }

    const result: BatchResult = { started: [], waiting: [], failed: [] };
    const waitingNumbers = new Set<number>();
    for (const number of order) {
        const dependsOn = [...new Set(request.dependencies.filter((d) => d.issue === number).map((d) => d.dependsOn))];
        try {
            // Une dépendance du lot encore en attente : inutile d'interroger GitHub.
            const blockedInBatch = dependsOn.filter((d) => waitingNumbers.has(d));
            const reopened = await reopenableImplementRun(repo, number);
            const statuses = reopened || dependsOn.length === 0 ? new Map<number, DependencyStatus>() : await dependencyStatuses(repo, dependsOn.filter((d) => !blockedInBatch.includes(d)));
            const missing = reopened ? [] : dependsOn.filter((d) => blockedInBatch.includes(d) || !statuses.get(d)?.ready);
            if (missing.length > 0) {
                const issue = await getIssue(repo, number);
                const item: Omit<BatchItem, 'createdAt'> = { repoId: repo.id, issueNumber: number, title: issue.title, dependsOn, planMode: request.planMode, state: 'waiting', detail: waitingDetail(missing, waitingNumbers, statuses), parentIssue: issue.parent, parentTitle: issue.parentTitle };
                progress.step(label(number), `waiting: ${item.detail.replace(/^waiting for /, '')}`);
                saveBatchItem(item);
                changed(); // la file s'affiche au fil du lot, pas seulement à la fin
                waitingNumbers.add(number);
                result.waiting.push(getBatchItem(repo.id, number) ?? { ...item, createdAt: new Date().toISOString() });
                continue;
            }
            if (!reopened && !slotFree()) {
                const issue = await getIssue(repo, number);
                const item: Omit<BatchItem, 'createdAt'> = { repoId: repo.id, issueNumber: number, title: issue.title, dependsOn, planMode: request.planMode, state: 'waiting', detail: queuedDetail(), parentIssue: issue.parent, parentTitle: issue.parentTitle };
                progress.step(label(number), item.detail);
                saveBatchItem(item);
                changed(); // la file s'affiche au fil du lot, pas seulement à la fin
                waitingNumbers.add(number);
                result.waiting.push(getBatchItem(repo.id, number) ?? { ...item, createdAt: new Date().toISOString() });
                continue;
            }
            const deps = dependsOn.map((d) => statuses.get(d)).filter((s): s is DependencyStatus => s !== undefined);
            progress.step(label(number), reopened ? 'existing tab reopened' : (stackDetail(deps) ?? 'launching'));
            const run = await launch(repo, number, request.planMode, deps, new SubProgress(progress));
            progress.detail(reopened ? 'existing tab reopened' : [stackDetail(deps), 'session started'].filter(Boolean).join(' · '));
            deleteBatchItem(repo.id, number);
            result.started.push(run);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            progress.detail(`failed: ${message}`);
            result.failed.push({ issueNumber: number, error: message });
            // Gardée en échec (relançable depuis l'issue) ; ses dépendantes du lot attendront.
            saveBatchItem({ repoId: repo.id, issueNumber: number, title: `#${number}`, dependsOn, planMode: request.planMode, state: 'failed', detail: message });
            waitingNumbers.add(number);
        }
    }
    progress.done();
    changed();
    return result;
}

// ---------------------------------------------------------------------------------------------
// Surveillance des issues en attente
// ---------------------------------------------------------------------------------------------

const CHECK_DELAY_MS = 5_000;
const POLL_MS = 5 * 60_000;
const timers = new Map<number, NodeJS.Timeout>();
const checking = new Map<number, Promise<void>>();

/** Relit, un peu plus tard, si les issues en attente d'un dépôt peuvent partir. */
export function scheduleCheck(repoId: number, delay = CHECK_DELAY_MS): void {
    clearTimeout(timers.get(repoId));
    timers.set(
        repoId,
        setTimeout(() => {
            timers.delete(repoId);
            void checkWaiting(repoId);
        }, delay).unref(),
    );
}

/** Lance les issues en attente d'un dépôt dont toutes les dépendances sont prêtes. */
export function checkWaiting(repoId: number): Promise<void> {
    const running = checking.get(repoId);
    if (running) return running;
    const work = (async () => {
        const repo = getRepo(repoId);
        const items = listBatchItems(repoId).filter((i) => i.state === 'waiting');
        if (!repo || items.length === 0) return;
        const statuses = await dependencyStatuses(repo, items.flatMap((i) => i.dependsOn)).catch(() => null);
        if (!statuses) return;
        const waiting = new Set(listBatchItems(repoId).map((i) => i.issueNumber));
        for (const item of items) {
            // Une dépendance elle-même en attente n'a pas de PR : rien à faire.
            const missing = item.dependsOn.filter((d) => waiting.has(d) || !statuses.get(d)?.ready);
            // Prête mais pas de place : en file, dans l'ordre d'arrivée.
            const detail = missing.length > 0 ? waitingDetail(missing, waiting, statuses) : slotFree() ? null : queuedDetail();
            if (detail !== null) {
                if (detail !== item.detail) {
                    saveBatchItem({ ...item, detail });
                    changed();
                }
                continue;
            }
            await startItem(repo, item, item.dependsOn.map((d) => statuses.get(d)).filter((s): s is DependencyStatus => s !== undefined));
            waiting.delete(item.issueNumber);
        }
    })().finally(() => checking.delete(repoId));
    checking.set(repoId, work);
    return work;
}

async function startItem(repo: Repo, item: BatchItem, dependencies: DependencyStatus[]): Promise<Run | undefined> {
    try {
        const run = await launch(repo, item.issueNumber, item.planMode, dependencies, new Progress(undefined));
        deleteBatchItem(repo.id, item.issueNumber);
        changed();
        return run;
    } catch (error) {
        saveBatchItem({ ...item, state: 'failed', detail: error instanceof Error ? error.message : String(error) });
        changed();
        return undefined;
    }
}

/** Lance une issue en attente sans attendre : elle s'empile sur les dépendances qui ont déjà une PR. */
export async function forceStart(repo: Repo, issueNumber: number): Promise<Run> {
    const item = getBatchItem(repo.id, issueNumber);
    if (!item) throw new Error(`#${issueNumber} is not waiting`);
    const statuses = await dependencyStatuses(repo, item.dependsOn);
    const run = await launch(repo, issueNumber, item.planMode, item.dependsOn.map((d) => statuses.get(d)).filter((s): s is DependencyStatus => s !== undefined), new Progress(undefined));
    deleteBatchItem(repo.id, issueNumber);
    changed();
    return run;
}

export function cancelItem(repoId: number, issueNumber: number): void {
    deleteBatchItem(repoId, issueNumber);
    changed();
}

/**
 * Surveille les issues en attente : dès qu'un onglet d'implémentation termine un tour (sa PR vient
 * sans doute d'être ouverte, et une place se libère), puis toutes les 5 min (PR ouverte ailleurs).
 */
export function watchBatches(): void {
    sessions.on('run', (run) => {
        // Fin de tour : les liens GitHub de l'onglet sont à relire (PR ouverte, push…).
        if (run.repoId !== null && ['idle', 'closed', 'error', 'waiting'].includes(run.state)) {
            const repo = getRepo(run.repoId);
            if (repo) forgetRunLinks(repo, run);
        }
        if (!isImplementation(run) || !['idle', 'closed', 'error'].includes(run.state)) return;
        // Une place libérée profite aux files de tous les dépôts.
        for (const repoId of new Set(listBatchItems().filter((i) => i.state === 'waiting').map((i) => i.repoId))) scheduleCheck(repoId);
    });
    const all = (): void => {
        for (const repoId of new Set(listBatchItems().map((i) => i.repoId))) scheduleCheck(repoId, 0);
    };
    setInterval(all, POLL_MS).unref();
    all();
}
