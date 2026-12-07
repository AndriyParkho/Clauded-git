import { mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { findImplementRunByBranch, findPrRun, getRepo, getRun, insertRun, listRunsForPr, updateRun } from './db.js';
import { addWorktree, ensureWorktreesExcluded, git, gitOk, listWorktrees, worktreeStatus } from './git.js';
import { pullRequestForBranch } from './github.js';
import { loadProfile, type Profile } from './profiles.js';
import { Progress } from './progress.js';
import { getPull, openThreadsAsPrompt } from './pulls.js';
import { delegatedReviewPrompt, reviewFile, reviewPrompt } from './review.js';
import { chatBranch } from './implement.js';
import { moveTranscript, requireIdle } from './transform.js';
import { sessions } from './sessions/manager.js';
import { isImplementation, type PullDetail, type PullDetailResponse, type Repo, type Run } from '../shared/protocol.js';

async function exists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

/** Branche locale de la PR : sa branche, ou `pr-<n>` pour une PR venue d'un fork. */
function localBranch(pull: PullDetail): string {
    return pull.isCrossRepository ? `pr-${pull.number}` : pull.headRefName;
}

/** Avance un worktree propre jusqu'au dernier commit de la PR (sans jamais forcer). */
async function fastForward(path: string, pull: PullDetail): Promise<void> {
    if ((await worktreeStatus(path)).dirty) return;
    const fetched = pull.isCrossRepository ? await git(path, ['fetch', 'origin', `pull/${pull.number}/head`]) : await git(path, ['fetch', 'origin', pull.headRefName]);
    if (fetched.code !== 0) return;
    await git(path, ['merge', '--ff-only', pull.isCrossRepository ? 'FETCH_HEAD' : `origin/${pull.headRefName}`]);
}

/**
 * Le worktree où relire la PR : celui où sa branche est déjà sortie (onglet d'implémentation de
 * l'issue, par exemple), sinon `.worktrees/pr-<n>`, créé pour l'occasion. Mis à jour s'il est propre.
 */
export async function prWorktree(repo: Repo, profile: Profile, pull: PullDetail, progress = new Progress(undefined)): Promise<{ path: string; branch: string }> {
    const branch = localBranch(pull);
    const checkedOut = (await listWorktrees(repo.path)).find((w) => w.branch === branch);
    if (checkedOut) {
        progress.skip(STEPS.fetch, STEPS.add);
        progress.step(STEPS.update, checkedOut.path);
        await fastForward(checkedOut.path, pull).catch(() => undefined);
        return { path: checkedOut.path, branch };
    }
    progress.skip(STEPS.update);
    const path = join(repo.path, profile.worktreesDir, `pr-${pull.number}`);
    await ensureWorktreesExcluded(repo.path);
    await mkdir(dirname(path), { recursive: true });
    if (pull.isCrossRepository) {
        progress.step(STEPS.fetch, `git fetch origin pull/${pull.number}/head`);
        await gitOk(repo.path, ['fetch', 'origin', `+pull/${pull.number}/head:${branch}`]);
        progress.step(STEPS.add, `git worktree add ${path}`);
        await gitOk(repo.path, ['worktree', 'add', path, branch]);
    } else {
        await addWorktree(repo.path, branch, path, (step) => (step === 'fetch' ? progress.step(STEPS.fetch, `git fetch origin ${branch}`) : progress.step(STEPS.add, `git worktree add ${path}`)));
    }
    return { path, branch };
}

/** Étapes affichées sous le loader pendant l'ouverture d'une PR. */
const STEPS = {
    pull: 'Reading the PR on GitHub',
    update: 'Updating the existing worktree',
    fetch: 'Fetching the branch',
    add: 'Creating the worktree (checking out files)',
    commit: 'Fetching the PR commit (no worktree)',
    session: 'Starting the Claude session',
    review: 'Sending the review request',
    move: 'Moving the conversation to the worktree',
};

/**
 * Onglet sans worktree : rapatrie le dernier commit de la PR (objets seulement, aucune branche locale ni
 * checkout touchés) et la base à jour, pour que la session lise la PR avec `git show <commit>:<chemin>`.
 */
async function fetchPrCommit(repo: Repo, pull: PullDetail): Promise<void> {
    await git(repo.path, ['fetch', 'origin', `pull/${pull.number}/head`, pull.baseRefName]);
}

export async function prDetail(repo: Repo, number: number): Promise<PullDetailResponse> {
    const pull = await getPull(repo, number);
    const branch = localBranch(pull);
    // La branche peut être sortie dans le worktree de l'issue (implémentation) ou dans `pr-<n>`.
    const found = (await listWorktrees(repo.path).catch(() => [])).find((w) => w.branch === branch);
    return { pull, runs: listRunsForPr(repo.id, number), worktree: found ? { path: found.path, branch: found.branch } : null };
}

/** Lance la review (skill du profil) dans un onglet PR déjà ouvert ; confiée à un sous-agent si l'onglet a écrit le code. */
export async function startReview(repo: Repo, run: Run, progress = new Progress(undefined)): Promise<void> {
    if (run.prNumber === null) throw new Error('this tab is not a PR tab');
    const [pull, profile] = await Promise.all([getPull(repo, run.prNumber), loadProfile(repo)]);
    const inWorktree = run.worktree !== null;
    await (inWorktree ? fastForward(run.cwd, pull) : fetchPrCommit(repo, pull)).catch(() => undefined);
    await sessions.open(run.id);
    const own = isImplementation(run);
    progress.step(STEPS.review, `${profile.reviewSkill ? `skill /${profile.reviewSkill}` : 'generic review (no skill selected)'}${own ? ', by a fresh subagent' : ''}${inWorktree ? '' : ', without a worktree'}`);
    const prompt = reviewPrompt(repo, pull, profile, reviewFile(repo, run.prNumber), inWorktree);
    // L'onglet qui a écrit le code ne se relit pas lui-même : un sous-agent sans son contexte s'en charge.
    await sessions.prompt(run.id, own ? delegatedReviewPrompt(prompt) : prompt);
}

export interface OpenPrOptions {
    review: boolean;
    /**
     * Sort la branche dans un worktree (pour lancer les tests, modifier le code). Sans lui, la session
     * tourne dans le checkout principal, en lecture seule (la branche déjà sortie quelque part sert quand même).
     */
    worktree?: boolean | undefined;
    opId?: string | undefined;
}

/**
 * Ouvre (ou rouvre) l'onglet d'une PR : session Claude, dans le worktree de sa branche s'il existe ou
 * si `worktree` le demande, sinon dans le checkout principal. Avec `review`, la review démarre tout de suite.
 */
export async function openPr(repo: Repo, number: number, options: OpenPrOptions): Promise<Run> {
    const progress = new Progress(options.opId);
    return progress.run(async () => {
        const run = await openPrRun(repo, number, progress, options.review, options.worktree === true);
        if (options.review) await startReview(repo, run, progress);
        return getRun(run.id) ?? run;
    });
}

/**
 * Onglet d'implémentation sorti sur la branche de la PR (ma PR, ouverte depuis son issue) : c'est le
 * même travail, on y revient plutôt que d'ouvrir une seconde session sur la branche.
 */
async function implementRunForPr(repo: Repo, number: number): Promise<Run | undefined> {
    const pull = await getPull(repo, number);
    const run = findImplementRunByBranch(repo.id, localBranch(pull));
    return run?.worktree && (await exists(run.worktree)) ? run : undefined;
}

async function openPrRun(repo: Repo, number: number, progress: Progress, review: boolean, withWorktree: boolean): Promise<Run> {
    // Une review veut un contexte neuf (relecture à froid) : elle garde son propre onglet.
    const own = review ? undefined : await implementRunForPr(repo, number);
    if (own) {
        progress.plan([STEPS.session]);
        progress.step(STEPS.session, own.title);
        await sessions.open(own.id);
        return getRun(own.id) ?? own;
    }
    const existing = findPrRun(repo.id, number);
    if (existing && (await exists(existing.cwd)) && (existing.worktree === null || (await exists(existing.worktree)))) {
        // Onglet déjà ouvert sans worktree, rouvert « avec worktree » : il le gagne en gardant sa conversation.
        if (withWorktree && existing.worktree === null) return attachWorktree(repo, existing, progress, [...(review ? [STEPS.review] : [])]);
        progress.plan([STEPS.session, ...(review ? [STEPS.review] : [])]);
        progress.step(STEPS.session);
        await sessions.open(existing.id);
        return existing;
    }
    progress.plan([STEPS.pull, ...(withWorktree ? [STEPS.update, STEPS.fetch, STEPS.add] : [STEPS.commit]), STEPS.session, ...(review ? [STEPS.review] : [])]);
    progress.step(STEPS.pull);
    const [pull, profile] = await Promise.all([getPull(repo, number), loadProfile(repo)]);
    // Sans worktree demandé, celui où la branche est déjà sortie (issue implémentée ici, PR déjà relue) sert quand même.
    const checkedOut = withWorktree ? undefined : (await listWorktrees(repo.path).catch(() => [])).find((w) => w.path !== repo.path && w.branch === localBranch(pull));
    let worktree: { path: string; branch: string } | null;
    if (withWorktree || checkedOut) {
        worktree = await prWorktree(repo, profile, pull, progress);
        progress.skip(STEPS.commit);
    } else {
        progress.step(STEPS.commit, `git fetch origin pull/${number}/head`);
        await fetchPrCommit(repo, pull).catch(() => undefined);
        worktree = null;
    }
    const run = insertRun({
        repoId: repo.id,
        type: 'pr',
        cwd: worktree?.path ?? repo.path,
        title: `PR #${number} ${pull.title}`.slice(0, 60),
        prNumber: number,
        branch: worktree?.branch ?? localBranch(pull),
        baseBranch: pull.baseRefName,
        worktree: worktree?.path ?? null,
    });
    progress.step(STEPS.session);
    await sessions.open(run.id);
    return run;
}

/**
 * Donne un worktree à un onglet de PR ouvert sans : branche sortie (comme à l'ouverture « avec
 * worktree »), puis la session est reprise dedans (transcript déplacé), sans les garde-fous de lecture seule.
 */
async function attachWorktree(repo: Repo, run: Run, progress: Progress, after: string[] = []): Promise<Run> {
    if (run.type !== 'pr' || run.prNumber === null) throw new Error('this tab is not a PR tab');
    if (run.worktree !== null) return run;
    requireIdle(run);
    progress.plan([STEPS.pull, STEPS.update, STEPS.fetch, STEPS.add, STEPS.move, STEPS.session, ...after]);
    progress.step(STEPS.pull);
    const [pull, profile] = await Promise.all([getPull(repo, run.prNumber), loadProfile(repo)]);
    const worktree = await prWorktree(repo, profile, pull, progress);

    // La session repart dans un autre répertoire, avec d'autres garde-fous et consignes : on la ferme.
    sessions.close(run.id);
    progress.step(STEPS.move, worktree.path);
    if (run.sessionId) await moveTranscript(run.sessionId, run.cwd, worktree.path);
    updateRun(run.id, { cwd: worktree.path, worktree: worktree.path, branch: worktree.branch });
    sessions.notifyRun(run.id);
    progress.step(STEPS.session);
    await sessions.open(run.id);
    return getRun(run.id) ?? run;
}

/** « Créer le worktree » depuis un onglet de PR ouvert sans. */
export function createPrWorktree(runId: number, opId: string | undefined): Promise<Run> {
    const progress = new Progress(opId);
    return progress.run(async () => {
        const run = getRun(runId);
        if (!run) throw new Error('tab not found');
        const repo = run.repoId !== null ? getRepo(run.repoId) : undefined;
        if (!repo) throw new Error('repository not found for this tab');
        return attachWorktree(repo, run, progress);
    });
}

/** Envoie au chat d'un onglet les commentaires de review non résolus de la PR de sa branche. */
export async function sendReviewComments(repo: Repo, run: Run): Promise<{ sent: number }> {
    const branch = run.branch ?? (await chatBranch(repo, run));
    const number = run.prNumber ?? (branch ? (await pullRequestForBranch(repo, branch))?.number : undefined);
    if (number === undefined) throw new Error('no PR for this tab');
    const pull = await getPull(repo, number);
    const prompt = openThreadsAsPrompt(pull);
    if (!prompt) return { sent: 0 };
    await sessions.prompt(run.id, prompt);
    return { sent: pull.threads.filter((t) => !t.isResolved).length };
}
