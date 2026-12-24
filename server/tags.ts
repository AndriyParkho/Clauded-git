import { EventEmitter } from 'node:events';
import { getIssue, pullRequestForBranch } from './github.js';
import { git } from './git.js';
import { getRepo, getRun, getSetting, listRuns, setRunTags, setSetting } from './db.js';
import { jobs } from './jobs.js';
import { chatBranch } from './implement.js';
import { mergeInProgress } from './conflicts.js';
import { getPull } from './pulls.js';
import { runLinks } from './links.js';
import { sessions } from './sessions/manager.js';
import { SUGGESTED_TAGS } from '../shared/protocol.js';
import type { AutoTag, AutoTagGroup, JobInfo, PullDetail, Repo, Run, RunLinks, TagTone, WorkflowLink } from '../shared/protocol.js';

/**
 * Tags des onglets. Ceux posés à la main sont libres ; ceux de l'app suivent l'avancement, un par
 * groupe : la PR (implémentée, en attente de review, approuvée, mergée…), ses checks, le merge de la
 * branche dans l'intégration (`develop`) et celui de la base dans la branche. Ils sont mis à jour par
 * les jobs de merge, à la lecture de la PR (ouverture du volet, fin d'un tour) et toutes les 5 min.
 */

/** Relecture d'un onglet sans rien en cours, et quand quelque chose tourne (CI, workflow, merge). */
const POLL_MS = 5 * 60_000;
const FAST_POLL_MS = 20_000;
/** Après un merge fait par l'app, ses workflows démarrent un peu plus tard : relecture rapide un moment. */
const AFTER_MERGE_MS = 10 * 60_000;

/** Liens GitHub relus en arrière-plan et liste des tags enregistrés, diffusés à l'UI (voir ws.ts). */
export const linkEvents = new EventEmitter<{ links: [number, RunLinks]; tagList: [string[]] }>();

const TAG_LIST_KEY = 'tagList';
const MAX_SAVED_TAGS = 40;

/** Nettoie une liste de tags : espaces, longueur, doublons sans casse. */
function cleanTags(tags: string[], max: number): string[] {
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const raw of tags) {
        const value = String(raw).trim().replace(/\s+/g, ' ').slice(0, MAX_TAG_LENGTH);
        if (!value || seen.has(value.toLowerCase())) continue;
        seen.add(value.toLowerCase());
        clean.push(value);
    }
    return clean.slice(0, max);
}

/**
 * Tags enregistrés, proposés dans les menus. Un tag tapé ne va que sur son onglet ; il n'entre dans
 * cette liste que si on l'y garde (☆). L'en retirer ne l'enlève d'aucun onglet.
 */
export function tagList(): string[] {
    return getSetting<string[]>(TAG_LIST_KEY) ?? SUGGESTED_TAGS;
}

export function setTagList(tags: string[]): string[] {
    const list = cleanTags(tags, MAX_SAVED_TAGS);
    setSetting(TAG_LIST_KEY, list);
    linkEvents.emit('tagList', list);
    return list;
}
const MAX_TAGS = 12;
const MAX_TAG_LENGTH = 40;

/** Ordre d'affichage des groupes : ce qui demande d'agir d'abord. */
export const GROUP_ORDER: AutoTagGroup[] = ['integration', 'base', 'actions', 'ci', 'pr'];

const tag = (group: AutoTagGroup, label: string, tone: TagTone, detail: string, extra: Partial<AutoTag> = {}): AutoTag => ({ group, label, tone, detail, at: new Date().toISOString(), ...extra });

/** Remplace les tags de l'app des groupes donnés (`null` : groupe retiré) ; rien si rien ne change. */
function applyAuto(run: Run, changes: Partial<Record<AutoTagGroup, AutoTag | null>>): void {
    const current = getRun(run.id) ?? run;
    const next = current.autoTags.filter((t) => !(t.group in changes));
    for (const value of Object.values(changes)) if (value) next.push(value);
    next.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
    const same = (a: AutoTag[], b: AutoTag[]): boolean => a.length === b.length && a.every((t, i) => t.group === b[i]?.group && t.label === b[i]?.label && t.detail === b[i]?.detail && t.sha === b[i]?.sha);
    if (same(current.autoTags, next)) return;
    setRunTags(run.id, { autoTags: next });
    sessions.notifyRun(run.id);
}

/** Tags posés à la main : nettoyés (espaces, doublons sans casse, longueur). */
export function setManualTags(runId: number, tags: string[]): Run {
    const run = setRunTags(runId, { tags: cleanTags(tags, MAX_TAGS) });
    if (!run) throw new Error('tab not found');
    sessions.notifyRun(runId);
    return run;
}

// ---------------------------------------------------------------------------------------------
// PR et checks
// ---------------------------------------------------------------------------------------------

/** La PR qui porte le travail de l'onglet : la sienne, celle de sa branche, sinon celle de son issue. */
async function pullOf(repo: Repo, run: Run): Promise<PullDetail | null> {
    let number = run.prNumber;
    if (number === null && run.branch && run.type !== 'merge') number = (await pullRequestForBranch(repo, run.branch).catch(() => undefined))?.number ?? null;
    if (number === null && run.issueNumber !== null) {
        const issue = await getIssue(repo, run.issueNumber).catch(() => undefined);
        number = issue?.pullRequests.find((p) => p.state === 'OPEN')?.number ?? issue?.pullRequests[0]?.number ?? null;
    }
    return number === null ? null : getPull(repo, number).catch(() => null);
}

/** Tags PR, CI (et obsolescence du merge dans l'intégration) d'après la PR lue. */
export function applyPullTags(run: Run, pull: PullDetail | null): void {
    if (!pull) {
        applyAuto(run, { pr: null, ci: null });
        return;
    }
    const pr = `PR #${pull.number}`;
    let prTag: AutoTag;
    if (pull.state === 'MERGED') prTag = tag('pr', 'merged', 'ok', `${pr} merged into ${pull.baseRefName}`);
    else if (pull.state === 'CLOSED') prTag = tag('pr', 'PR closed', 'neutral', `${pr} closed without merging`);
    else if (pull.isDraft) prTag = tag('pr', 'implemented', 'neutral', `${pr} is a draft: mark it ready for review when done`);
    else if (pull.reviewDecision === 'APPROVED') prTag = tag('pr', 'approved', 'ok', `${pr} approved`);
    else if (pull.reviewDecision === 'CHANGES_REQUESTED') prTag = tag('pr', 'changes requested', 'warn', `${pr}: a reviewer requested changes`);
    else prTag = tag('pr', 'waiting for review', 'progress', `${pr} is open and waiting for a review`);

    let ciTag: AutoTag | null = null;
    if (pull.state === 'OPEN') {
        if (pull.checks === 'FAILURE' || pull.checks === 'ERROR') ciTag = tag('ci', 'CI failing', 'error', `Checks of ${pr} failed on the last commit`);
        else if (pull.checks === 'PENDING' || pull.checks === 'EXPECTED') ciTag = tag('ci', 'CI running', 'progress', `Checks of ${pr} are running`);
    }

    const changes: Partial<Record<AutoTagGroup, AutoTag | null>> = { pr: prTag, ci: ciTag };
    // Mergée dans l'intégration, puis la branche a avancé : le merge n'est plus à jour.
    const integration = (getRun(run.id) ?? run).autoTags.find((t) => t.group === 'integration');
    if (integration?.tone === 'ok' && integration.sha && pull.state === 'OPEN' && pull.headRefOid !== integration.sha) {
        const target = integration.label.replace(/^merged /, '');
        changes.integration = tag('integration', `${target} outdated`, 'warn', `New commits on the branch since it was merged into ${target}`, { sha: integration.sha });
    }
    applyAuto(run, changes);
}

// ---------------------------------------------------------------------------------------------
// Workflows GitHub Actions lancés par les merges (déploiements)
// ---------------------------------------------------------------------------------------------

const workflowDone = (w: WorkflowLink): boolean => w.status === 'completed';
const workflowFailed = (w: WorkflowLink): boolean => workflowDone(w) && !['success', 'skipped', 'neutral'].includes(w.conclusion ?? '');

/**
 * Tag « actions » : les workflows du dernier merge (develop ou master, le plus récent), le dernier
 * lancement de chacun. En cours, en échec, ou tous passés.
 */
export function applyWorkflowTags(run: Run, workflows: WorkflowLink[]): void {
    if (workflows.length === 0) {
        applyAuto(run, { actions: null });
        return;
    }
    const latest = [...workflows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const target = latest[0]?.target ?? '';
    const byName = new Map<string, WorkflowLink>();
    for (const w of latest) if (w.target === target && !byName.has(w.name)) byName.set(w.name, w);
    const current = [...byName.values()];
    const running = current.filter((w) => !workflowDone(w));
    const failed = current.filter(workflowFailed);
    const names = (list: WorkflowLink[]): string => list.map((w) => w.name).join(', ');
    let value: AutoTag;
    if (failed.length) value = tag('actions', `deploy ${target} failed`, 'error', `Failed on ${target}: ${names(failed)}${running.length ? ` · still running: ${names(running)}` : ''}`);
    else if (running.length) value = tag('actions', `deploying ${target}`, 'progress', `Running on ${target}: ${names(running)} (${current.length - running.length}/${current.length} done)`);
    else value = tag('actions', `deployed ${target}`, 'ok', `All passed on ${target}: ${names(current)}`);
    applyAuto(run, { actions: value });
}

/**
 * Conflits avec la base résolus hors d'un job (dans le chat de l'onglet, ou à la main) : plus de merge
 * en cours dans son dossier et la base y est mergée. Le tag part et le merge en échec est marqué résolu
 * (son bouton « Resolve conflicts » ne le relance plus).
 */
async function checkBaseResolved(run: Run): Promise<void> {
    const base = run.autoTags.find((t) => t.group === 'base' && t.tone === 'error');
    if (!base?.ref) return;
    const cwd = run.worktree ?? run.cwd;
    if (await mergeInProgress(cwd)) return;
    const merged = await git(cwd, ['merge-base', '--is-ancestor', `origin/${base.ref}`, 'HEAD']);
    if (merged.code !== 0) return;
    applyAuto(run, { base: null });
    for (const job of jobs.listForRun(run.id)) {
        if (job.status === 'failed' && job.name.startsWith(`Merge ${base.ref} → `) && job.resolution?.state !== 'resolved') jobs.annotate(job.id, { resolution: { state: 'resolved' } });
    }
}

/** Relit la PR et les workflows de l'onglet, met ses tags à jour et diffuse ses liens. Jamais d'erreur. */
export async function refreshRunTags(run: Run): Promise<void> {
    if (run.archived) return;
    await checkBaseResolved(run).catch(() => undefined);
    if (run.repoId === null) return;
    if (run.prNumber === null && run.branch === null && run.issueNumber === null) return;
    const repo = getRepo(run.repoId);
    if (!repo?.owner) return;
    const [pull, links] = await Promise.all([pullOf(repo, run), runLinks(repo, run).catch(() => undefined)]);
    applyPullTags(run, pull);
    if (links) {
        applyWorkflowTags(run, links.workflows);
        linkEvents.emit('links', run.id, links);
    }
}

/** Quelque chose tourne pour l'onglet (CI, workflow, merge) : relu toutes les 20 s. */
function inProgress(run: Run): boolean {
    return run.autoTags.some((t) => t.tone === 'progress' && t.group !== 'pr');
}

/** Onglets à relire vite pendant un moment (après un merge), jusqu'à l'heure notée. */
const fastUntil = new Map<number, number>();

// ---------------------------------------------------------------------------------------------
// Merges (jobs)
// ---------------------------------------------------------------------------------------------

const MERGE = /^Merge (.+) → (.+)$/;
const RESOLVE = /^Resolve conflicts (.+) → (\S+)/;

/**
 * Onglets dont la branche est `branch`. L'onglet qui a lancé le job compte aussi quand c'est un chat :
 * sa branche n'est pas notée, c'est celle sortie dans son dossier.
 */
async function runsOnBranch(branch: string, job: JobInfo): Promise<Run[]> {
    const found: Run[] = [];
    // Les onglets de merge sont sur la branche d'intégration : pas de tags de merge pour eux.
    for (const run of listRuns().filter((r) => r.type !== 'merge')) {
        if (run.branch === branch) found.push(run);
        else if (run.id === job.runId && run.branch === null && run.repoId !== null) {
            const repo = getRepo(run.repoId);
            if (repo && (await chatBranch(repo, run).catch(() => null)) === branch) found.push(run);
        }
    }
    return found;
}

async function headOf(run: Run, branch: string): Promise<string | undefined> {
    const repo = run.repoId !== null ? getRepo(run.repoId) : undefined;
    if (!repo) return undefined;
    const result = await git(repo.path, ['rev-parse', `origin/${branch}`]);
    return result.code === 0 ? result.stdout.trim() : undefined;
}

async function onJob(job: JobInfo): Promise<void> {
    const resolve = RESOLVE.exec(job.name);
    const merge = resolve ? null : MERGE.exec(job.name);
    const [from, into] = resolve ? [resolve[1], resolve[2]] : merge ? [merge[1], merge[2]] : [];
    if (!from || !into) return;
    const when = new Date(job.endedAt ?? job.startedAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });

    // La branche d'un onglet mergée dans une autre (l'intégration) : groupe « integration ».
    for (const run of await runsOnBranch(from, job)) {
        if (job.status === 'running') applyAuto(run, { integration: tag('integration', resolve ? 'resolving conflicts' : `merging ${into}`, 'progress', `${job.name} (started ${when})`) });
        else if (job.status === 'ok') {
            const sha = await headOf(run, from);
            applyAuto(run, { integration: tag('integration', `merged ${into}`, 'ok', `Merged into ${into} on ${when}`, sha ? { sha } : {}) });
            // Les workflows du push vont démarrer : l'onglet est relu toutes les 20 s pendant 10 min.
            fastUntil.set(run.id, Date.now() + AFTER_MERGE_MS);
        } else applyAuto(run, { integration: tag('integration', `${into} merge failed`, 'error', `${job.name} failed on ${when}: see Logs, or "Resolve conflicts"`) });
    }
    // La base mergée dans la branche d'un onglet (et la résolution de ses conflits) : seul l'échec reste affiché.
    for (const run of await runsOnBranch(into, job)) {
        if (job.status === 'running') applyAuto(run, { base: tag('base', resolve ? 'resolving conflicts' : `updating from ${from}`, 'progress', job.name) });
        else if (job.status === 'ok') applyAuto(run, { base: null });
        else applyAuto(run, { base: tag('base', `conflicts with ${from}`, 'error', `Merging ${from} into the branch failed on ${when}: see Logs, or "Resolve conflicts"`, { ref: from }) });
    }
}

// ---------------------------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------------------------

/** Branche les tags de l'app : jobs de merge, fin des tours, relecture périodique des PR et workflows. */
export function startTagTracking(): () => void {
    const statuses = new Map<string, string>();
    const onJobEvent = (job: JobInfo): void => {
        // Un job est diffusé à chaque morceau de sortie : seuls les changements d'état comptent.
        if (statuses.get(job.id) === job.status) return;
        statuses.set(job.id, job.status);
        void onJob(job).catch(() => undefined);
    };
    jobs.on('job', onJobEvent);

    // Fin d'un tour : Claude a pu ouvrir la PR, la passer en ready, pousser des commits.
    const states = new Map<number, string>();
    const onRun = (run: Run): void => {
        const previous = states.get(run.id);
        states.set(run.id, run.state);
        if (previous === 'running' && run.state !== 'running') void refreshRunTags(run).catch(() => undefined);
    };
    sessions.on('run', onRun);

    // Toutes les 20 s, les onglets dus : ceux où quelque chose tourne (ou juste mergés) à chaque fois,
    // les autres toutes les 5 min.
    const lastRead = new Map<number, number>();
    let polling = false;
    const poll = async (): Promise<void> => {
        if (polling) return;
        polling = true;
        try {
            const now = Date.now();
            for (const run of listRuns()) {
                const fast = inProgress(run) || (fastUntil.get(run.id) ?? 0) > now;
                if (now - (lastRead.get(run.id) ?? 0) < (fast ? FAST_POLL_MS - 1000 : POLL_MS)) continue;
                lastRead.set(run.id, now);
                await refreshRunTags(run).catch(() => undefined);
            }
        } finally {
            polling = false;
        }
    };
    const first = setTimeout(() => void poll(), 5_000);
    const timer = setInterval(() => void poll(), FAST_POLL_MS);
    timer.unref();
    first.unref();
    return () => {
        clearTimeout(first);
        clearInterval(timer);
        jobs.off('job', onJobEvent);
        sessions.off('run', onRun);
    };
}
