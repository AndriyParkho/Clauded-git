import type { FastifyInstance } from 'fastify';
import { basename, resolve } from 'node:path';
import { cancelItem, forceStart, startBatch, type BatchRequest } from './batch.js';
import { addReply, archiveRun, deleteDraft, deleteDrafts, deleteFeedback, getFeedback, listRunFeedback, resolveFeedback, deleteRepo, moveDrafts, getRepo, getRun, insertDraft, insertRun, listBatchItems, listRepos, listRuns, listSpecRuns, saveReviewRow, updateDraft, updateRepo, updateRun } from './db.js';
import { ARTIFACT_CSP, listArtifacts, readArtifact } from './artifacts.js';
import { runLinks } from './links.js';
import { brunoState, switchBruno } from './bruno.js';
import { listCleanup, startCleanup } from './cleanup.js';
import { worktreeStats } from './worktreeStats.js';
import { lastEnglishReview, reviewEnglish } from './english.js';
import { commitAndPush } from './commit.js';
import { jobOutputForPrompt } from './joblog.js';
import { createNote, deleteItem, listHomeItems, onRunArchived, openItem, patchItem, reclassify } from './home.js';
import { githubStatus, refreshGithub, setReviewRepos } from './homeReviews.js';
import { ISSUES_TTL_MS, issuesCache, pullsCache } from './listCache.js';
import { savedAnalysis, saveEdits } from './dependencies.js';
import { diffAgainstBase } from './git.js';
import { listIssues, pullRequestForBranch } from './github.js';
import { chatBranch, existingBranchForIssue, issueBranch, issueDetail, startBranchChat, mergeBaseInto, mergeIntegration, pullBranch, resumeIssueSession, runInstall, runMergeSource, runProfileCommand, runBase, runProjects, runShell, runWorktreeInfo, startImplement, syncRunBase, startIssueChat, startMergeResolution } from './implement.js';
import { readReport, publishReport, startFix, startIntentChat, type NewIntentChat } from './investigation.js';
import { jobs } from './jobs.js';
import { openIn } from './open.js';
import { guideState, recordFeedback, startGuideUpdate } from './guide.js';
import { createPrWorktree, openPr, prDetail, sendReviewComments, startReview } from './pr.js';
import { loadProfile, profilePath, saveProfile, type Profile } from './profiles.js';
import { getPull, listPulls, pullDiff } from './pulls.js';
import { addRepo, isDirectory, repoSessions, scanRepos } from './repos.js';
import { importReviewFile, publishReview, reviewState } from './review.js';
import { sessions } from './sessions/manager.js';
import { applyPullTags, refreshRunTags, setManualTags, setTagList } from './tags.js';
import { listSkills } from './skills.js';
import { addFalsePositive, falsePositivesInfo, openFalsePositives, suggestFalsePositive } from './falsePositives.js';
import { createPlanIssues, generatePlan, getPlan, importPlanFile, linkExistingIssues, readSpec, specVersionContent, specWatcher, startSpec, updatePlan, type NewSpec } from './spec.js';
import { broadcast } from './ws.js';
import { memoryInfo, openMemoryFile } from './memory.js';
import { implementationToPr, startImplementHere } from './transform.js';
import type { BatchEdits, HomeItemPatch, IssueFilter, IssueState, NewHomeNote, NewStyleFeedback, OpenApp, PullFilter, Repo, RepoIssues, RepoPulls, ReviewDraft, ReviewEvent, ReviewState, RunType, SpecIssue } from '../shared/protocol.js';

interface CreateRunBody {
    repoId?: number;
    cwd?: string;
    type?: RunType;
    title?: string;
    sessionId?: string;
}


function expand(path: string): string {
    return path.startsWith('~') ? path.replace('~', process.env.HOME ?? '') : path;
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
    const repoOr404 = (id: string, reply: { code: (c: number) => { send: (b: unknown) => unknown } }): Repo | undefined => {
        const repo = getRepo(Number(id));
        if (!repo) reply.code(404).send({ error: 'repository not found' });
        return repo;
    };

    // ---------------------------------------------------------------------------------------
    // Repos
    // ---------------------------------------------------------------------------------------

    app.get('/api/repos', async () => listRepos());

    app.post<{ Body: { path: string } }>('/api/repos', async (request, reply) => {
        const path = request.body?.path?.trim();
        if (!path) return reply.code(400).send({ error: 'missing path' });
        const expanded = expand(path);
        if (!(await isDirectory(expanded))) return reply.code(400).send({ error: `folder not found: ${expanded}` });
        const result = await addRepo(expanded);
        if (result.status === 'not-a-repo') return reply.code(400).send({ error: `not a git repository: ${expanded}` });
        return result;
    });

    app.post<{ Body: { root: string } }>('/api/repos/scan', async (request, reply) => {
        const root = request.body?.root?.trim();
        if (!root) return reply.code(400).send({ error: 'missing folder' });
        const expanded = expand(root);
        if (!(await isDirectory(expanded))) return reply.code(400).send({ error: `folder not found: ${expanded}` });
        const found = await scanRepos(expanded);
        const added: Repo[] = [];
        const existing: Repo[] = [];
        for (const path of found) {
            const result = await addRepo(path);
            if (result.status === 'added') added.push(result.repo);
            else if (result.status === 'exists') existing.push(result.repo);
        }
        return { found, added, existing };
    });

    app.patch<{ Params: { id: string }; Body: { enabled?: boolean } }>('/api/repos/:id', async (request, reply) => {
        const repo = updateRepo(Number(request.params.id), { ...(request.body?.enabled !== undefined ? { enabled: request.body.enabled } : {}) });
        if (!repo) return reply.code(404).send({ error: 'repository not found' });
        return repo;
    });

    app.delete<{ Params: { id: string } }>('/api/repos/:id', async (request) => {
        deleteRepo(Number(request.params.id));
        return { ok: true };
    });

    app.get<{ Params: { id: string } }>('/api/repos/:id/sessions', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && repoSessions(repo);
    });

    app.get<{ Params: { id: string } }>('/api/repos/:id/profile', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && { path: profilePath(repo), profile: await loadProfile(repo) };
    });

    app.put<{ Params: { id: string }; Body: Profile }>('/api/repos/:id/profile', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        await saveProfile(repo, request.body);
        return { path: profilePath(repo), profile: await loadProfile(repo) };
    });

    // ---------------------------------------------------------------------------------------
    // Issues
    // ---------------------------------------------------------------------------------------

    /**
     * Première page des issues de chaque dépôt (cache 60 s). Avec `more=1` et `repoId`, charge la
     * page suivante du dépôt et l'ajoute à l'entrée en cache, qui cumule donc les pages chargées.
     */
    app.get<{ Querystring: { repoId?: string; filter?: IssueFilter; state?: IssueState; refresh?: string; more?: string } }>('/api/issues', async (request, reply) => {
        const filter = request.query.filter ?? 'assigned';
        const state = request.query.state ?? 'open';
        const more = Boolean(request.query.more);
        if (more && !request.query.repoId) return reply.code(400).send({ error: 'repoId required to load more' });
        const repos = request.query.repoId ? [getRepo(Number(request.query.repoId))].filter((r): r is Repo => Boolean(r)) : listRepos().filter((r) => r.enabled && r.host === 'github.com');
        const results: RepoIssues[] = [];
        await Promise.all(
            repos.map(async (repo) => {
                const key = `${repo.id}:${filter}:${state}`;
                const cached = issuesCache.get(key);
                const fresh = cached !== undefined && Date.now() - new Date(cached.fetchedAt).getTime() < ISSUES_TTL_MS;
                if (cached && !more && !request.query.refresh && fresh) {
                    results.push(cached);
                    return;
                }
                const after = more ? (cached?.nextCursor ?? null) : null;
                if (more && (!cached || !after)) {
                    results.push(cached ?? { repoId: repo.id, issues: [], nextCursor: null, fetchedAt: new Date().toISOString() });
                    return;
                }
                let entry: RepoIssues;
                try {
                    const page = await listIssues(repo, filter, state, after);
                    const previous = more && cached ? cached.issues.filter((i) => !page.issues.some((p) => p.number === i.number)) : [];
                    entry = { repoId: repo.id, issues: [...previous, ...page.issues], nextCursor: page.nextCursor, fetchedAt: new Date().toISOString() };
                    issuesCache.set(key, entry);
                } catch (error) {
                    entry = { repoId: repo.id, issues: cached?.issues ?? [], nextCursor: cached?.nextCursor ?? null, error: String(error), fetchedAt: new Date().toISOString() };
                }
                results.push(entry);
            }),
        );
        return results.sort((a, b) => a.repoId - b.repoId);
    });

    app.get<{ Params: { id: string; number: string } }>('/api/repos/:id/issues/:number', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && issueDetail(repo, Number(request.params.number));
    });

    app.post<{ Params: { id: string; number: string }; Body: { sessionId: string } }>('/api/repos/:id/issues/:number/resume', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        if (!request.body?.sessionId) return reply.code(400).send({ error: 'missing sessionId' });
        return resumeIssueSession(repo, Number(request.params.number), request.body.sessionId);
    });

    app.post<{ Body: { path: string; app: OpenApp } }>('/api/open-in', async (request, reply) => {
        if (!request.body?.path) return reply.code(400).send({ error: 'missing path' });
        try {
            await openIn(request.body.path, request.body.app ?? 'vscode');
        } catch (error) {
            return reply.code(400).send({ error: String(error instanceof Error ? error.message : error) });
        }
        return { ok: true };
    });

    app.post<{ Params: { id: string; number: string } }>('/api/repos/:id/issues/:number/chat', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && startIssueChat(repo, Number(request.params.number));
    });

    /** Chat avec une intention (investigation, question), lié ou non à une issue ou une PR. */
    app.post<{ Params: { id: string }; Body: NewIntentChat }>('/api/repos/:id/intent-chat', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        const body = request.body;
        if (body?.intent !== 'investigation' && body?.intent !== 'question') return reply.code(400).send({ error: 'unknown intent' });
        if (body.env !== undefined && body.env !== 'prod' && body.env !== 'prelive') return reply.code(400).send({ error: 'unknown environment' });
        return startIntentChat(repo, body);
    });

    app.post<{ Params: { id: string; number: string }; Body: { planMode?: boolean; opId?: string } }>('/api/repos/:id/issues/:number/implement', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && startImplement(repo, Number(request.params.number), { planMode: Boolean(request.body?.planMode), opId: request.body?.opId });
    });

    // Branche déjà travaillée : signalée avant d'implémenter, avec un chat pour en discuter.
    app.get<{ Params: { id: string; number: string } }>('/api/repos/:id/issues/:number/existing-branch', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && { branch: await existingBranchForIssue(repo, Number(request.params.number)) };
    });

    app.post<{ Params: { id: string; number: string }; Body: { opId?: string } }>('/api/repos/:id/issues/:number/branch-chat', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && startBranchChat(repo, Number(request.params.number), request.body?.opId);
    });

    // Plusieurs issues : dépendances, puis lancement en lot (attente et stacked PR pour les dépendantes).
    app.post<{ Params: { id: string }; Body: { issues: number[]; claude?: boolean; refresh?: boolean } }>('/api/repos/:id/issues/dependencies', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        const issues = (request.body?.issues ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
        if (issues.length === 0) return reply.code(400).send({ error: 'no issues' });
        return savedAnalysis(repo, issues, { claude: Boolean(request.body.claude), refresh: Boolean(request.body.refresh) });
    });

    app.put<{ Params: { id: string }; Body: { issues: number[]; edits: BatchEdits } }>('/api/repos/:id/issues/dependencies/edits', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        const issues = (request.body?.issues ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
        const edits = request.body?.edits;
        if (issues.length === 0 || !edits) return reply.code(400).send({ error: 'no issues or edits' });
        saveEdits(repo, issues, { manual: edits.manual ?? [], removed: edits.removed ?? [], resume: edits.resume ?? [] });
        return { ok: true };
    });

    app.post<{ Params: { id: string }; Body: BatchRequest }>('/api/repos/:id/issues/batch', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        try {
            return await startBatch(repo, { issues: request.body.issues ?? [], dependencies: request.body.dependencies ?? [], planMode: Boolean(request.body.planMode), opId: request.body.opId });
        } catch (error) {
            return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.get('/api/batch', async () => listBatchItems());

    // Worktrees de tous les dépôts (nombre, place), en bas du rail.
    app.get<{ Querystring: { fresh?: string } }>('/api/worktrees', async (request) => worktreeStats(request.query.fresh === '1'));

    // Nettoyage des worktrees et branches qui ne servent plus.
    app.get<{ Params: { id: string } }>('/api/repos/:id/cleanup', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && listCleanup(repo);
    });

    app.post<{ Params: { id: string }; Body: { ids: string[] } }>('/api/repos/:id/cleanup', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && startCleanup(repo, request.body?.ids ?? []);
    });

    // Environnement Bruno : sur quel checkout il pointe, et bascule.
    app.get<{ Params: { id: string } }>('/api/repos/:id/bruno', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && brunoState(repo);
    });

    app.post<{ Params: { id: string }; Body: { path: string } }>('/api/repos/:id/bruno', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        try {
            return await switchBruno(repo, request.body?.path ?? '');
        } catch (error) {
            return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post<{ Params: { id: string; number: string } }>('/api/repos/:id/batch/:number/start', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && forceStart(repo, Number(request.params.number));
    });

    app.delete<{ Params: { id: string; number: string } }>('/api/repos/:id/batch/:number', async (request) => {
        cancelItem(Number(request.params.id), Number(request.params.number));
        return { ok: true };
    });

    // ---------------------------------------------------------------------------------------
    // Artifacts : pages écrites par les sessions
    // ---------------------------------------------------------------------------------------

    app.get<{ Params: { id: string } }>('/api/runs/:id/links', async (request) => {
        const run = getRun(Number(request.params.id));
        const repo = run?.repoId != null ? getRepo(run.repoId) : undefined;
        // Pas de dépôt GitHub (spec dans un dossier, chat libre) : pas de liens, sans erreur.
        if (!run || !repo?.owner || (run.issueNumber === null && run.prNumber === null && !run.branch)) return { links: [], workflows: [] };
        // Les badges de l'en-tête sont relus en fin de tour : les tags de l'onglet aussi.
        void refreshRunTags(run).catch(() => undefined);
        return runLinks(repo, run);
    });

    /** Tags enregistrés, proposés dans les menus de tags. */
    app.put<{ Body: { tags?: unknown } }>('/api/tags', async (request, reply) => {
        try {
            if (!Array.isArray(request.body?.tags)) throw new Error('`tags` must be a list');
            return { tags: setTagList(request.body.tags.map(String)) };
        } catch (error) {
            return fail(reply, error);
        }
    });

    /** Tags posés à la main sur un onglet. */
    app.put<{ Params: { id: string }; Body: { tags?: unknown } }>('/api/runs/:id/tags', async (request, reply) => {
        try {
            if (!Array.isArray(request.body?.tags)) throw new Error('`tags` must be a list');
            return setManualTags(Number(request.params.id), request.body.tags.map(String));
        } catch (error) {
            return fail(reply, error);
        }
    });

    app.get<{ Params: { id: string } }>('/api/runs/:id/artifacts', async (request) => listArtifacts(Number(request.params.id)));

    app.get<{ Params: { runId: string; '*': string } }>('/artifacts/:runId/*', async (request, reply) => {
        const file = await readArtifact(Number(request.params.runId), request.params['*'] ?? '');
        if (!file) return reply.code(404).type('text/plain; charset=utf-8').send('page not found');
        return reply.header('content-security-policy', ARTIFACT_CSP).header('cache-control', 'no-store').type(file.type).send(file.body);
    });

    // ---------------------------------------------------------------------------------------
    // Page Spec
    // ---------------------------------------------------------------------------------------

    const fail = (reply: { code: (c: number) => { send: (b: unknown) => unknown } }, error: unknown, code = 400): unknown => reply.code(code).send({ error: error instanceof Error ? error.message : String(error) });

    app.get('/api/specs', async () => listSpecRuns());

    app.post<{ Body: NewSpec }>('/api/specs', async (request, reply) => {
        try {
            return await startSpec(request.body ?? {});
        } catch (error) {
            return fail(reply, error);
        }
    });

    app.get<{ Params: { id: string } }>('/api/runs/:id/spec', async (request, reply) => {
        try {
            await specWatcher.watchRun(Number(request.params.id));
            return await readSpec(Number(request.params.id));
        } catch (error) {
            return fail(reply, error, 404);
        }
    });

    app.get<{ Params: { id: string } }>('/api/spec-versions/:id', async (request, reply) => {
        try {
            return { content: specVersionContent(Number(request.params.id)) };
        } catch (error) {
            return fail(reply, error, 404);
        }
    });

    app.get<{ Params: { id: string } }>('/api/runs/:id/spec/plan', async (request, reply) => {
        try {
            const runId = Number(request.params.id);
            return (await importPlanFile(runId)) ?? getPlan(runId);
        } catch (error) {
            return fail(reply, error, 404);
        }
    });

    app.put<{ Params: { id: string }; Body: { repoId?: number | null; parent?: SpecIssue | null; issues?: SpecIssue[] } }>('/api/runs/:id/spec/plan', async (request, reply) => {
        try {
            const plan = await updatePlan(Number(request.params.id), request.body ?? {});
            broadcast({ type: 'specPlan', plan });
            return plan;
        } catch (error) {
            return fail(reply, error);
        }
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/spec/plan/generate', async (request, reply) => {
        try {
            await generatePlan(Number(request.params.id));
            return { ok: true };
        } catch (error) {
            return fail(reply, error);
        }
    });

    app.post<{ Params: { id: string }; Body: { number?: number } }>('/api/runs/:id/spec/plan/link', async (request, reply) => {
        try {
            const number = Number(request.body?.number);
            if (!Number.isInteger(number) || number <= 0) throw new Error('give an issue number');
            const plan = await linkExistingIssues(Number(request.params.id), number);
            broadcast({ type: 'specPlan', plan });
            return plan;
        } catch (error) {
            return fail(reply, error);
        }
    });

    app.post<{ Params: { id: string }; Body: { opId?: string } }>('/api/runs/:id/spec/plan/create', async (request, reply) => {
        try {
            const result = await createPlanIssues(Number(request.params.id), request.body?.opId);
            broadcast({ type: 'specPlan', plan: result.plan });
            return result;
        } catch (error) {
            return fail(reply, error);
        }
    });

    // ---------------------------------------------------------------------------------------
    // Runs (onglets)
    // ---------------------------------------------------------------------------------------

    app.get('/api/runs', async () => listRuns());

    // Réponse à une demande de permission depuis une notification système (service worker, sans WebSocket).
    app.post<{ Params: { id: string; askId: string }; Body: { allow?: boolean } }>('/api/runs/:id/asks/:askId', async (request, reply) => {
        if (sessions.answer(Number(request.params.id), request.params.askId, { allow: request.body?.allow === true })) return { ok: true };
        return reply.code(409).send({ error: 'This request has already been answered.' });
    });

    // English coach: the message typed in the composer is checked (and fixed or translated) before it is sent.
    app.post<{ Params: { id: string }; Body: { text?: string } }>('/api/runs/:id/english', async (request, reply) => {
        const run = getRun(Number(request.params.id));
        if (!run) return reply.code(404).send({ error: 'tab not found' });
        return reviewEnglish(run.id, request.body?.text ?? '');
    });
    app.get<{ Params: { id: string } }>('/api/runs/:id/english', async (request) => lastEnglishReview(Number(request.params.id)) ?? null);

    app.post<{ Body: CreateRunBody }>('/api/runs', async (request, reply) => {
        const body = request.body ?? {};
        const repo = body.repoId !== undefined ? getRepo(body.repoId) : undefined;
        if (body.repoId !== undefined && !repo) return reply.code(404).send({ error: 'repository not found' });
        const cwd = resolve(expand(body.cwd ?? repo?.path ?? process.cwd()));
        if (!(await isDirectory(cwd))) return reply.code(400).send({ error: `folder not found: ${cwd}` });
        const run = insertRun({
            repoId: repo?.id ?? null,
            type: body.type ?? 'chat',
            cwd,
            title: body.title ?? (body.sessionId ? 'Resumed session' : `Chat · ${repo?.name ?? basename(cwd)}`),
            sessionId: body.sessionId ?? null,
        });
        await sessions.open(run.id);
        return getRun(run.id);
    });

    // Rapport d'une investigation : lecture, publication sur GitHub, passage au correctif.
    app.get<{ Params: { id: string } }>('/api/runs/:id/report', async (request) => readReport(Number(request.params.id)));
    app.get<{ Params: { id: string } }>('/api/runs/:id/memory', async (request) => memoryInfo(Number(request.params.id)));
    app.post<{ Params: { id: string }; Body: { path: string } }>('/api/runs/:id/memory/open', async (request, reply) => {
        if (!request.body?.path) return reply.code(400).send({ error: 'missing path' });
        try {
            await openMemoryFile(Number(request.params.id), request.body.path);
        } catch (error) {
            return reply.code(400).send({ error: String(error instanceof Error ? error.message : error) });
        }
        return { ok: true };
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/report/publish', async (request, reply) => {
        try {
            return await publishReport(Number(request.params.id));
        } catch (error) {
            return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post<{ Params: { id: string }; Body: { opId?: string } }>('/api/runs/:id/report/fix', async (request) => startFix(Number(request.params.id), request.body?.opId));

    // Transformations : un chat devient l'implémentation de son issue, une implémentation l'onglet de sa PR.
    app.post<{ Params: { id: string }; Body: { compact?: boolean; opId?: string } }>('/api/runs/:id/implement-here', async (request) =>
        startImplementHere(Number(request.params.id), { compact: Boolean(request.body?.compact) }, request.body?.opId),
    );
    app.post<{ Params: { id: string } }>('/api/runs/:id/to-pr', async (request, reply) => {
        try {
            return await implementationToPr(Number(request.params.id));
        } catch (error) {
            return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/open', async (request, reply) => {
        const run = getRun(Number(request.params.id));
        if (!run) return reply.code(404).send({ error: 'tab not found' });
        return sessions.open(run.id);
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/close', async (request, reply) => {
        const run = getRun(Number(request.params.id));
        if (!run) return reply.code(404).send({ error: 'tab not found' });
        sessions.close(run.id);
        return getRun(run.id);
    });

    app.patch<{ Params: { id: string }; Body: { title?: string } }>('/api/runs/:id', async (request, reply) => {
        const run = updateRun(Number(request.params.id), { ...(request.body?.title ? { title: request.body.title } : {}) });
        if (!run) return reply.code(404).send({ error: 'tab not found' });
        sessions.notifyRun(run.id); // le nouveau titre arrive dans tous les navigateurs ouverts
        return run;
    });

    /** Fermer un onglet l'archive : il disparaît de la barre mais reste dans l'historique de son issue. */
    app.delete<{ Params: { id: string } }>('/api/runs/:id', async (request) => {
        const id = Number(request.params.id);
        sessions.close(id);
        archiveRun(id);
        sessions.notifyRun(id); // l'UI retire les onglets archivés
        onRunArchived(id); // commencé et pas fait : il revient dans « À faire » de l'accueil
        return { ok: true };
    });

    // ---------------------------------------------------------------------------------------
    // Page Accueil
    // ---------------------------------------------------------------------------------------

    app.get('/api/home', async () => listHomeItems());

    // Relevé GitHub (reviews à faire) : `maxAgeMs` le saute si le dernier passage est plus récent.
    app.get('/api/home/github', async () => githubStatus());
    app.post<{ Body: { maxAgeMs?: number } }>('/api/home/refresh', async (request) => {
        await githubStatus(); // dépôts choisis à jour, même si le passage est sauté
        return refreshGithub(request.body?.maxAgeMs);
    });
    app.put<{ Body: { repoIds?: number[] } }>('/api/home/review-repos', async (request) => setReviewRepos(request.body?.repoIds ?? []));

    app.post<{ Body: NewHomeNote }>('/api/home/notes', async (request, reply) => {
        try {
            return createNote(request.body ?? { text: '', repoIds: [] });
        } catch (error) {
            return fail(reply, error);
        }
    });

    app.patch<{ Params: { key: string }; Body: HomeItemPatch }>('/api/home/items/:key', async (request, reply) => {
        try {
            patchItem(request.params.key, request.body ?? {});
            return { ok: true };
        } catch (error) {
            return fail(reply, error, 404);
        }
    });

    app.delete<{ Params: { key: string } }>('/api/home/items/:key', async (request, reply) => {
        try {
            deleteItem(request.params.key);
            return { ok: true };
        } catch (error) {
            return fail(reply, error);
        }
    });

    app.post<{ Params: { key: string } }>('/api/home/items/:key/classify', async (request, reply) => {
        try {
            reclassify(request.params.key);
            return { ok: true };
        } catch (error) {
            return fail(reply, error, 404);
        }
    });

    app.post<{ Params: { key: string }; Body: { repoId?: number; opId?: string } }>('/api/home/items/:key/open', async (request, reply) => {
        try {
            return await openItem(request.params.key, request.body?.repoId, request.body?.opId);
        } catch (error) {
            return fail(reply, error);
        }
    });

    // ---------------------------------------------------------------------------------------
    // Actions d'un onglet d'implémentation
    // ---------------------------------------------------------------------------------------

    const runAndRepo = (id: string, reply: { code: (c: number) => { send: (b: unknown) => unknown } }): { run: ReturnType<typeof getRun>; repo: Repo | undefined } => {
        const run = getRun(Number(id));
        if (!run) {
            reply.code(404).send({ error: 'tab not found' });
            return { run: undefined, repo: undefined };
        }
        const repo = run.repoId !== null ? getRepo(run.repoId) : undefined;
        if (!repo) reply.code(400).send({ error: 'tab has no repository' });
        return { run, repo };
    };

    app.get<{ Params: { id: string } }>('/api/runs/:id/worktree', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && runWorktreeInfo(repo, run);
    });

    /** Diff de l'onglet par rapport à sa base ; `local=1` : avec ce qui n'est pas commité. */
    app.get<{ Params: { id: string }; Querystring: { local?: string } }>('/api/runs/:id/diff', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        if (!run || !repo) return;
        const base = run.baseBranch ?? (await loadProfile(repo)).baseBranch;
        return diffAgainstBase(run.cwd, base, { local: request.query.local === '1' });
    });

    app.get<{ Params: { id: string } }>('/api/runs/:id/jobs', async (request) => jobs.listForRun(Number(request.params.id)));

    app.get<{ Params: { id: string } }>('/api/runs/:id/projects', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && runProjects(repo, run);
    });

    app.post<{ Params: { id: string }; Body: { name: string; project?: string } }>('/api/runs/:id/command', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && runProfileCommand(repo, run, request.body.name, request.body.project);
    });

    app.post<{ Params: { id: string }; Body: { command: string; project?: string } }>('/api/runs/:id/exec', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && runShell(run, request.body.command, request.body.command, request.body.project);
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/install', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && runInstall(repo, run);
    });

    /** Commit de tout ce qui est modifié (message écrit par un petit modèle) puis push de la branche. */
    app.post<{ Params: { id: string }; Body: { allowProtected?: boolean } }>('/api/runs/:id/commit-push', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        if (!run || !repo) return;
        try {
            return await commitAndPush(repo, run, { allowProtected: Boolean(request.body?.allowProtected) });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const protectedBranch = /^protected:(.+)$/.exec(message)?.[1];
            if (protectedBranch) return reply.code(409).send({ error: `The current branch is ${protectedBranch} (base or integration).`, protected: protectedBranch });
            return reply.code(400).send({ error: message });
        }
    });

    /** Nouvelle conversation dans l'onglet (comme `/clear`). */
    app.post<{ Params: { id: string } }>('/api/runs/:id/reset', async (request, reply) => {
        const run = getRun(Number(request.params.id));
        if (!run) return reply.code(404).send({ error: 'tab not found' });
        try {
            return await sessions.reset(run.id);
        } catch (error) {
            return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
        }
    });

    /** Message déjà envoyé, modifié : la conversation repart de ce point. */
    app.post<{ Params: { id: string }; Body: { uuid?: string; text?: string } }>('/api/runs/:id/edit-message', async (request, reply) => {
        const { uuid, text } = request.body ?? {};
        if (typeof uuid !== 'string' || typeof text !== 'string') return reply.code(400).send({ error: 'missing uuid or text' });
        const run = getRun(Number(request.params.id));
        if (!run) return reply.code(404).send({ error: 'tab not found' });
        try {
            return await sessions.editMessage(run.id, uuid, text);
        } catch (error) {
            return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
        }
    });

    /** Sortie d'une commande envoyée au chat de son onglet : la fin, et le chemin du log complet. */
    app.post<{ Params: { id: string } }>('/api/jobs/:id/send', async (request, reply) => {
        const job = jobs.get(request.params.id);
        if (!job) return reply.code(404).send({ error: 'command not found (has the server restarted since?)' });
        if (job.runId <= 0) return reply.code(400).send({ error: 'command was not run from a tab' });
        const where = job.dir ? ` (in \`${job.dir}\`)` : '';
        const intro =
            job.status === 'failed'
                ? `The command "${job.name}"${where} run by the app failed (code ${job.code}). Analyse the output, fix, and rerun what is needed.`
                : `Output of the command "${job.name}"${where} run by the app.`;
        await sessions.prompt(job.runId, `${intro}\n\n${await jobOutputForPrompt(job)}`);
        return { ok: true };
    });

    app.post<{ Params: { id: string } }>('/api/jobs/:id/stop', async (request, reply) => {
        if (!jobs.stop(request.params.id)) return reply.code(409).send({ error: 'this command is no longer running' });
        return { ok: true };
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/merge-base', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && mergeBaseInto(repo, await runMergeSource(repo, run), await runBase(repo, run), run.id);
    });

    /** Merge de master dans la branche d'une issue ou d'une PR, hors onglet (pages Issues et PR). */
    app.post<{ Params: { id: string }; Body: { issueNumber?: number; prNumber?: number } }>('/api/repos/:id/merge-base', async (request, reply) => {
        const repo = getRepo(Number(request.params.id));
        if (!repo) return reply.code(404).send({ error: 'repository not found' });
        const { issueNumber, prNumber } = request.body;
        if (prNumber !== undefined) {
            const pull = await getPull(repo, prNumber);
            if (pull.isCrossRepository) return reply.code(400).send({ error: `PR #${prNumber} comes from a fork: its branch is not on origin` });
            return mergeBaseInto(repo, { branch: pull.headRefName, issueNumber: null, prNumber }, pull.baseRefName, 0);
        }
        if (issueNumber !== undefined) return mergeBaseInto(repo, { branch: await issueBranch(repo, issueNumber), issueNumber, prNumber: null }, (await loadProfile(repo)).baseBranch, 0);
        return reply.code(400).send({ error: 'issueNumber or prNumber required' });
    });

    /** Merge dans develop de la branche d'un onglet (implémentation, PR, ou chat d'issue). */
    app.post<{ Params: { id: string } }>('/api/runs/:id/merge-integration', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && mergeIntegration(repo, await runMergeSource(repo, run), run.id);
    });

    /** Merge dans develop de la branche d'une issue ou d'une PR, hors onglet (pages Issues et PR). */
    app.post<{ Params: { id: string }; Body: { issueNumber?: number; prNumber?: number } }>('/api/repos/:id/merge-integration', async (request, reply) => {
        const repo = getRepo(Number(request.params.id));
        if (!repo) return reply.code(404).send({ error: 'repository not found' });
        const { issueNumber, prNumber } = request.body;
        if (prNumber !== undefined) return mergeIntegration(repo, { branch: await pullBranch(repo, prNumber), issueNumber: null, prNumber }, 0);
        if (issueNumber !== undefined) return mergeIntegration(repo, { branch: await issueBranch(repo, issueNumber), issueNumber, prNumber: null }, 0);
        return reply.code(400).send({ error: 'issueNumber or prNumber required' });
    });

    app.post<{ Params: { id: string }; Body: { chat?: boolean } | undefined }>('/api/jobs/:id/resolve-merge', async (request, reply) => {
        const job = jobs.get(request.params.id);
        if (!job) return reply.code(404).send({ error: 'job not found' });
        return startMergeResolution(job, { chat: request.body?.chat === true });
    });

    /** La PR d'un onglet : celle qu'il relit, ou celle de sa branche (onglet d'implémentation). */
    app.get<{ Params: { id: string } }>('/api/runs/:id/pull', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        if (!run || !repo) return;
        const branch = run.branch ?? (await chatBranch(repo, run));
        const number = run.prNumber ?? (branch ? (await pullRequestForBranch(repo, branch).catch(() => undefined))?.number : undefined);
        if (number === undefined) return { pull: null };
        let pull = await getPull(repo, number);
        // PR de l'onglet fermée sans merge (base supprimée sous une PR empilée, PR refaite…) et une autre
        // PR ouverte sur la même branche : l'onglet suit la nouvelle (diff, Git, base, review).
        if (run.prNumber !== null && pull.state === 'CLOSED' && branch) {
            const latest = await pullRequestForBranch(repo, branch).catch(() => undefined);
            if (latest && latest.number !== run.prNumber && latest.state === 'OPEN') {
                pull = await getPull(repo, latest.number);
                updateRun(run.id, { prNumber: latest.number, prUrl: latest.url, baseBranch: pull.baseRefName });
                sessions.notifyRun(run.id);
                applyPullTags(getRun(run.id) ?? run, pull);
                return { pull };
            }
        }
        syncRunBase(run, pull);
        applyPullTags(run, pull);
        return { pull };
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/review', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        if (!run || !repo) return;
        await startReview(repo, run);
        return { ok: true };
    });

    app.post<{ Params: { id: string } }>('/api/runs/:id/review-comments', async (request, reply) => {
        const { run, repo } = runAndRepo(request.params.id, reply);
        return run && repo && sendReviewComments(repo, run);
    });

    // ---------------------------------------------------------------------------------------
    // Pull requests et review
    // ---------------------------------------------------------------------------------------

    app.get<{ Querystring: { repoId?: string; filter?: PullFilter; refresh?: string } }>('/api/pulls', async (request) => {
        const filter = request.query.filter ?? 'review';
        const repos = request.query.repoId ? [getRepo(Number(request.query.repoId))].filter((r): r is Repo => Boolean(r)) : listRepos().filter((r) => r.enabled && r.host === 'github.com');
        const results = await Promise.all(
            repos.map(async (repo): Promise<RepoPulls> => {
                const key = `${repo.id}:${filter}`;
                const cached = pullsCache.get(key);
                if (cached && !request.query.refresh && Date.now() - new Date(cached.fetchedAt).getTime() < ISSUES_TTL_MS) return cached;
                try {
                    const entry: RepoPulls = { repoId: repo.id, pulls: await listPulls(repo, filter), fetchedAt: new Date().toISOString() };
                    pullsCache.set(key, entry);
                    return entry;
                } catch (error) {
                    return { repoId: repo.id, pulls: cached?.pulls ?? [], error: String(error), fetchedAt: new Date().toISOString() };
                }
            }),
        );
        return results.sort((a, b) => a.repoId - b.repoId);
    });

    app.get<{ Params: { id: string; number: string } }>('/api/repos/:id/pulls/:number', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && prDetail(repo, Number(request.params.number));
    });

    app.get<{ Params: { id: string; number: string } }>('/api/repos/:id/pulls/:number/diff', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && { patch: await pullDiff(repo, Number(request.params.number)) };
    });

    /** Skills et commandes que les sessions du dépôt peuvent appeler (pour choisir le skill de review). */
    app.get<{ Params: { id: string } }>('/api/repos/:id/skills', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && listSkills(repo.path);
    });

    /** `false-positives.md` du skill de review (null : pas de fichier, pas de bouton « reject »). */
    app.get<{ Params: { id: string } }>('/api/repos/:id/false-positives', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && { info: await falsePositivesInfo(repo) };
    });

    app.post<{ Params: { id: string }; Body: { comment: string; reason: string; path?: string; code?: string } }>('/api/repos/:id/false-positives/suggest', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && suggestFalsePositive(repo, request.body);
    });

    app.post<{ Params: { id: string }; Body: { line: string } }>('/api/repos/:id/false-positives', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && addFalsePositive(repo, request.body.line);
    });

    app.post<{ Params: { id: string } }>('/api/repos/:id/false-positives/open', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        await openFalsePositives(repo);
        return { ok: true };
    });

    app.post<{ Params: { id: string; number: string }; Body: { review?: boolean; worktree?: boolean; opId?: string } }>('/api/repos/:id/pulls/:number/open', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && openPr(repo, Number(request.params.number), { review: Boolean(request.body?.review), worktree: request.body?.worktree === true, opId: request.body?.opId });
    });

    // Consignes du dépôt : commentaires de review gardés (avec les réponses de l'agent), mise à jour de la doc par un agent.
    app.get<{ Params: { id: string } }>('/api/repos/:id/guide', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && guideState(repo);
    });

    /** Commentaires envoyés au chat d'un onglet, avec la réponse de l'agent à chacun. */
    app.get<{ Params: { id: string } }>('/api/runs/:id/comments', async (request) => listRunFeedback(Number(request.params.id)));

    /** Ma réponse dans le fil d'un commentaire (l'UI l'envoie aussi au chat de l'onglet). */
    app.post<{ Params: { id: string }; Body: { body?: string } }>('/api/comments/:id/replies', async (request, reply) => {
        const id = Number(request.params.id);
        const body = request.body?.body?.trim();
        if (!body) return reply.code(400).send({ error: 'empty reply' });
        if (!getFeedback(id)) return reply.code(404).send({ error: 'comment not found' });
        addReply(id, 'me', body);
        return getFeedback(id);
    });

    /** Résout (replie) ou rouvre le fil d'un commentaire. */
    app.patch<{ Params: { id: string }; Body: { resolved?: boolean } }>('/api/comments/:id', async (request, reply) => {
        const id = Number(request.params.id);
        if (!getFeedback(id)) return reply.code(404).send({ error: 'comment not found' });
        resolveFeedback(id, request.body?.resolved === true);
        return getFeedback(id);
    });

    app.post<{ Params: { id: string }; Body: { runId?: number; prNumber?: number | null; items?: NewStyleFeedback[] } }>('/api/repos/:id/guide/feedback', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        const body = request.body ?? {};
        const items = (body.items ?? []).filter((i) => typeof i?.path === 'string' && typeof i.line === 'number' && typeof i.body === 'string');
        return { ids: recordFeedback(repo, { runId: body.runId ?? null, prNumber: body.prNumber ?? null, origin: 'fix' }, items) };
    });

    app.delete<{ Params: { id: string; feedbackId: string } }>('/api/repos/:id/guide/feedback/:feedbackId', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        deleteFeedback(repo.id, Number(request.params.feedbackId));
        return guideState(repo);
    });

    app.post<{ Params: { id: string }; Body: { all?: boolean; opId?: string } | undefined }>('/api/repos/:id/guide/update', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        return repo && startGuideUpdate(repo, { all: request.body?.all === true, opId: request.body?.opId });
    });

    /** Onglet de PR ouvert sans worktree : sort la branche et y reprend la conversation. */
    app.post<{ Params: { id: string }; Body: { opId?: string } | undefined }>('/api/runs/:id/pr-worktree', async (request) => createPrWorktree(Number(request.params.id), request.body?.opId));

    const reviewRoute = async (id: string, number: string, reply: Parameters<typeof repoOr404>[1], change?: (repo: Repo, pr: number) => void | Promise<void>): Promise<ReviewState | undefined> => {
        const repo = repoOr404(id, reply);
        if (!repo) return undefined;
        const pr = Number(number);
        // Un fichier écrit pendant que le serveur était arrêté est importé à la première lecture.
        await importReviewFile(repo, pr).catch(() => undefined);
        if (change) await change(repo, pr);
        const state = reviewState(repo, pr);
        if (change) broadcast({ type: 'review', review: state });
        return state;
    };

    app.get<{ Params: { id: string; number: string } }>('/api/repos/:id/pulls/:number/review', async (request, reply) => reviewRoute(request.params.id, request.params.number, reply));

    app.patch<{ Params: { id: string; number: string }; Body: { body?: string; event?: ReviewEvent } }>('/api/repos/:id/pulls/:number/review', async (request, reply) =>
        reviewRoute(request.params.id, request.params.number, reply, (repo, pr) => {
            const body = request.body ?? {};
            saveReviewRow(repo.id, pr, { ...(body.body !== undefined ? { body: body.body } : {}), ...(body.event ? { event: body.event } : {}) });
        }),
    );

    app.post<{ Params: { id: string; number: string }; Body: Omit<ReviewDraft, 'id' | 'source'> }>('/api/repos/:id/pulls/:number/review/drafts', async (request, reply) => {
        const draft = request.body;
        if (!draft?.path || typeof draft.line !== 'number') return reply.code(400).send({ error: 'path and line required' });
        return reviewRoute(request.params.id, request.params.number, reply, (repo, pr) => {
            insertDraft(repo.id, pr, { path: draft.path, line: draft.line, startLine: draft.startLine ?? null, side: draft.side === 'LEFT' ? 'LEFT' : 'RIGHT', body: draft.body ?? '', label: draft.label ?? null, source: 'me' });
        });
    });

    app.patch<{ Params: { id: string; number: string; draftId: string }; Body: Partial<Pick<ReviewDraft, 'body' | 'label' | 'line' | 'startLine' | 'side'>> }>('/api/repos/:id/pulls/:number/review/drafts/:draftId', async (request, reply) =>
        reviewRoute(request.params.id, request.params.number, reply, () => updateDraft(Number(request.params.draftId), request.body ?? {})),
    );

    app.delete<{ Params: { id: string; number: string; draftId: string } }>('/api/repos/:id/pulls/:number/review/drafts/:draftId', async (request, reply) =>
        reviewRoute(request.params.id, request.params.number, reply, () => deleteDraft(Number(request.params.draftId))),
    );

    app.post<{ Params: { id: string; number: string }; Body: { ids?: number[] } }>('/api/repos/:id/pulls/:number/review/drafts/delete', async (request, reply) => {
        const ids = (request.body?.ids ?? []).filter((id) => Number.isInteger(id));
        return reviewRoute(request.params.id, request.params.number, reply, (repo, pr) => deleteDrafts(repo.id, pr, ids));
    });

    /**
     * Les commentaires écrits sur le diff d'un onglet avant que sa branche ait une PR (clé `-runId`,
     * voir `web/src/components/pulls/ReviewPanel.tsx`) rejoignent les brouillons de la PR.
     */
    app.post<{ Params: { id: string; number: string }; Body: { runId?: number } }>('/api/repos/:id/pulls/:number/review/adopt', async (request, reply) => {
        const runId = Number(request.body?.runId);
        if (!Number.isInteger(runId) || runId <= 0 || Number(request.params.number) <= 0) return reply.code(400).send({ error: 'runId and PR number required' });
        let moved = 0;
        const state = await reviewRoute(request.params.id, request.params.number, reply, (repo, pr) => {
            moved = moveDrafts(repo.id, -runId, pr);
        });
        if (moved > 0 && state) broadcast({ type: 'review', review: { ...state, prNumber: -runId, drafts: [] } });
        return state;
    });

    app.post<{ Params: { id: string; number: string } }>('/api/repos/:id/pulls/:number/review/publish', async (request, reply) => {
        const repo = repoOr404(request.params.id, reply);
        if (!repo) return;
        if (Number(request.params.number) <= 0) return reply.code(400).send({ error: "no PR for this branch: open one first" });
        try {
            const state = await publishReview(repo, Number(request.params.number));
            broadcast({ type: 'review', review: state });
            return state;
        } catch (error) {
            return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
        }
    });
}
