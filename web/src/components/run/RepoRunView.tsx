import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type Profile } from '../../api';
import { reviewKey, useStore, type Panel } from '../../store';
import { useCached } from '../../cache';
import { ChatView } from '../chat/ChatView';
import { IssueBody } from '../issues/IssueBody';
import { BatchDialog } from '../issues/BatchDialog';
import { CommandsMenu, JobsPanel, LogsLabel } from '../jobs/Commands';
import { GitMenu } from '../MergeIntegration';
import { ViewSwitch, type ViewOption } from '../ViewSwitch';
import { BrunoButton } from '../BrunoButton';
import { OpenMenu } from '../OpenMenu';
import { Icon } from '../Icon';
import { PullInfo } from '../pulls/PullInfo';
import { ReviewPanel } from '../pulls/ReviewPanel';
import { ReviewSkillSelect } from '../pulls/ReviewSkillSelect';
import { Markdown } from '../Markdown';
import { useBusy, withProgress } from '../Progress';
import { send } from '../../ws';
import { showRun } from '../../ui';
import type { InvestigationReport, IssueDetailResponse, JobInfo, PullDetail, Run, SlashCommandInfo, WorktreeInfo } from '../../../../shared/protocol';
import { isImplementation } from '../../../../shared/protocol';
import { retryAction } from '../ErrorBox';

// Références stables : `?? []` dans un sélecteur zustand recrée un tableau à chaque lecture et boucle.
const NO_JOBS: JobInfo[] = [];
const NO_COMMANDS: SlashCommandInfo[] = [];

/** Nom du job lancé par le bouton « Commit & push » (voir server/commit.ts). */
const COMMIT_JOB = 'Commit & push';

/** État de la branche du dossier, puis sa PR : checks, reviews, commentaires, envoi des commentaires non résolus au chat. */
function BranchPanel({ run, info, pull, pullError, onRefresh, onOpenIssue }: { run: Run; info: WorktreeInfo | undefined; pull: PullDetail | null | undefined; pullError: string | undefined; onRefresh: () => void; onOpenIssue: (n: number) => void }): ReactElement {
    const notify = useStore((s) => s.notify);
    const [sending, setSending] = useState(false);
    const sendComments = async (): Promise<void> => {
        setSending(true);
        try {
            const { sent } = await api.sendReviewComments(run.id);
            if (sent === 0) notify('No unresolved review comments.', { kind: 'info', runId: run.id });
        } catch (error) {
            notify(String(error), run.id);
        } finally {
            setSending(false);
        }
    };
    const open = pull ? pull.threads.filter((t) => !t.isResolved).length : 0;
    return (
        <div className="pad pr-panel">
            <div className="form-row">
                <button className="small" onClick={onRefresh}>
                    ↻ refresh
                </button>
            </div>
            {!info && <div className="muted">loading…</div>}
            {info && (
                <>
                    <div className="mono">
                        {info.branch ?? '(detached)'} · {info.dirty ? `${info.changedFiles} uncommitted changed file${info.changedFiles !== 1 ? 's' : ''}` : 'clean'}
                        {info.hasUpstream ? ` · ↑${info.ahead} ↓${info.behind}` : ' · not pushed'}
                    </div>
                    {info.conflicted.length > 0 && <div className="error">Conflicts: {info.conflicted.join(', ')}</div>}
                </>
            )}
            {pullError ? (
                <div className="error">{pullError}</div>
            ) : pull === undefined ? (
                info && <div className="muted">loading PR…</div>
            ) : pull === null ? (
                <div className="muted">{run.type === 'implement' ? `No PR for ${run.branch ?? 'the branch'} yet. Claude opens it at the end of the implementation; otherwise ask it in the chat.` : 'No PR for this branch.'}</div>
            ) : (
                <PullInfo
                    pull={pull}
                    repoId={run.repoId ?? 0}
                    onOpenIssue={onOpenIssue}
                    actions={
                        <button className="small" disabled={sending || open === 0 || run.state === 'running'} onClick={() => void sendComments()} title="Sends the unresolved review comments to the session, which addresses them">
                            Send comments to chat ({open})
                        </button>
                    }
                />
            )}
        </div>
    );
}

/**
 * « Commit & push » : commit de tout ce qui est modifié (message écrit par un petit modèle, voir
 * `commitModel` du profil) puis push, sans faire travailler la session. Visible quand il y a quelque
 * chose à commiter ou à pousser.
 */
function CommitPushButton({ run, info, jobs, onShowJobs }: { run: Run; info: WorktreeInfo | undefined; jobs: JobInfo[]; onShowJobs: () => void }): ReactElement | null {
    const notify = useStore((s) => s.notify);
    const [starting, setStarting] = useState(false);
    const running = starting || jobs.some((j) => j.name === COMMIT_JOB && j.status === 'running');
    if (!info?.branch) return null;
    const toPush = info.hasUpstream ? info.ahead : 1;
    if (!info.dirty && toPush === 0 && !running) return null;

    const start = async (allowProtected = false): Promise<void> => {
        setStarting(true);
        try {
            await api.commitPush(run.id, allowProtected);
            onShowJobs();
        } catch (error) {
            if (error instanceof ApiError && error.protectedBranch && !allowProtected) {
                if (window.confirm(`The current branch is ${error.protectedBranch}. Commit and push directly to it?`)) await start(true);
            } else notify(String(error), run.id);
        } finally {
            setStarting(false);
        }
    };

    const label = info.dirty ? `Commit & push${info.changedFiles ? ` (${info.changedFiles})` : ''}` : info.hasUpstream ? `Push (↑${info.ahead})` : 'Push';
    const title = info.dirty
        ? `Commits the ${info.changedFiles} changed file${info.changedFiles !== 1 ? 's' : ''} (message written by a small model, without going through the session), then pushes ${info.branch}`
        : `Pushes ${info.branch}${info.hasUpstream ? '' : ' (first time, with -u)'}`;
    return (
        <button className="commit-push" disabled={running || run.state === 'running'} onClick={() => void start()} title={run.state === 'running' ? 'Wait for Claude to finish its turn' : title}>
            <Icon name="commit" size={14} /> {running ? 'Commit & push…' : label}
        </button>
    );
}

/** Consigne envoyée par « Rédiger le rapport ». */
const REPORT_PROMPT = 'Now write the investigation report in the designated file (see your instructions), with what you have established so far; flag what still needs confirming.';

/** Rapport d'une investigation : relu à l'ouverture et après chaque tour de Claude. */
function useReport(run: Run): InvestigationReport | undefined {
    const [report, setReport] = useState<InvestigationReport | undefined>();
    const investigation = run.intent === 'investigation';
    useEffect(() => {
        if (!investigation || run.state === 'running' || run.state === 'starting') return;
        api.report(run.id)
            .then(setReport)
            .catch(() => undefined);
    }, [investigation, run.id, run.state]);
    return investigation ? report : undefined;
}

/** Consigne envoyée par « Créer l'issue » d'un chat. */
const CREATE_ISSUE_PROMPT =
    'Create a GitHub issue in this repository from this conversation, with `gh issue create --assignee @me`: a short title, then a body with the context, the problem, the proposed change (files concerned) and acceptance criteria. No secrets or personal data. Do not modify the code. Give me its URL.';

/** Au-delà de ce remplissage du contexte, on propose de compacter avant de transformer l'onglet. */
const COMPACT_SUGGESTED_AT = 50;

/**
 * Confirme la transformation d'un chat en implémentation ; `undefined` : annulée, sinon s'il faut
 * compacter la conversation avant (proposé quand le contexte est déjà bien rempli).
 */
function confirmImplementHere(question: string, percent: number | undefined): { compact: boolean } | undefined {
    if (!window.confirm(question)) return undefined;
    if (percent === undefined || percent < COMPACT_SUGGESTED_AT) return { compact: false };
    return { compact: window.confirm(`The context is already ${Math.round(percent)}% full. Compact the conversation first (Claude replaces it with a summary; details may be lost)?\n\nOK: compact, then implement. Cancel: keep the whole conversation.`) };
}

/**
 * Chat libre ou question : « Créer l'issue » tant qu'il n'est lié à aucune (le chat se lie tout seul à
 * l'issue qu'il crée), puis « Implémenter ici » : l'onglet devient l'implémentation de l'issue, en gardant
 * sa conversation (ou passe la main à l'onglet d'implémentation existant).
 */
function ImplementHereActions({ run }: { run: Run }): ReactElement {
    const upsertRun = useStore((s) => s.upsertRun);
    const percent = useStore((s) => s.views[run.id]?.usage?.context?.percent);
    const [startingHere, setStarting] = useState(false);
    const [batch, setBatch] = useState<number[] | null>(null);
    const starting = useBusy(`run:${run.id}`) || startingHere;
    const busy = run.state === 'running' || run.state === 'waiting' || run.state === 'starting';
    // Même clé que le détail d'issue : la parente et ses sous-issues sont lues une fois pour les deux.
    const issueKey = run.issueNumber !== null && run.repoId !== null ? `issue:${run.repoId}:${run.issueNumber}` : null;
    const issueRead = useCached<IssueDetailResponse>(issueKey, () => api.issue(run.repoId ?? 0, run.issueNumber ?? 0), 30_000);

    if (run.issueNumber === null) {
        return (
            <button disabled={busy} onClick={() => send({ type: 'prompt', runId: run.id, text: CREATE_ISSUE_PROMPT })} title="Asks Claude to create a GitHub issue from this conversation; the tab gets linked to it, and can then implement it">
                <Icon name="issue" size={14} /> Create issue
            </button>
        );
    }
    const number = run.issueNumber;
    const loading = issueRead.data === undefined && issueRead.error === undefined;
    // Parente avec des sous-issues ouvertes (du même dépôt) : chacune a son onglet, via le lancement en
    // lot, plutôt qu'une seule branche pour tout le projet. La parente se ferme avec ses sous-issues.
    const openSubs = (issueRead.data?.issue.subIssues ?? []).filter((s) => s.state === 'OPEN' && !s.otherRepo).map((s) => s.number);
    const elsewhere = (issueRead.data?.issue.subIssues ?? []).filter((s) => s.state === 'OPEN' && s.otherRepo).length;
    if (openSubs.length > 0 && run.repoId !== null) {
        const repoId = run.repoId;
        return (
            <>
                <button
                    className="primary"
                    onClick={() => setBatch(openSubs)}
                    title={`#${number} is a parent issue: each open sub-issue gets its own tab, worktree and branch (batch launch: dependencies, order, stacked PRs). This chat stays as it is.${elsewhere ? ` ${elsewhere} sub-issue${elsewhere !== 1 ? 's' : ''} in other repositories are to be started by hand.` : ''}`}
                >
                    Implement sub-issues ({openSubs.length})
                </button>
                {batch && <BatchDialog repoId={repoId} numbers={batch} onAdd={(n) => setBatch([...batch, n])} onOpenParent={(_parent, subs) => setBatch(subs)} onClose={() => setBatch(null)} />}
            </>
        );
    }
    const start = async (): Promise<void> => {
        const choice = confirmImplementHere(
            `Turn this chat into the implementation of #${number}? A branch and a worktree are prepared, then the conversation continues there with the implementation instructions${run.intent ? ' (no longer read-only)' : ''}.\n\nIf #${number} already has an implementation tab, it receives a summary of this chat instead, and this chat is deleted.`,
            percent,
        );
        if (!choice) return;
        setStarting(true);
        try {
            const next = await withProgress(`Implementing #${number} here`, (opId) => api.implementHere(run.id, choice.compact, opId), { keys: [`run:${run.id}`] });
            upsertRun(next);
            showRun(next.id);
        } catch {
            // L'erreur reste affichée dans le dock.
        } finally {
            setStarting(false);
        }
    };
    return (
        <button className="primary" disabled={starting || busy || loading} onClick={() => void start()} title={busy ? 'Wait for Claude to finish its turn' : loading ? `Reading #${number} on GitHub…` : `Turns this chat into the implementation of #${number}, keeping the conversation`}>
            {starting ? 'Starting…' : `Implement #${number} here`}
        </button>
    );
}

/** Implémentation dont la branche a une PR : l'onglet devient celui de la PR (review, brouillons), même session. */
function ToPrButton({ run, number }: { run: Run; number: number }): ReactElement {
    const upsertRun = useStore((s) => s.upsertRun);
    const notify = useStore((s) => s.notify);
    const [switching, setSwitching] = useState(false);
    const go = async (): Promise<void> => {
        setSwitching(true);
        try {
            upsertRun(await api.implementationToPr(run.id));
        } catch (error) {
            notify(String(error), run.id);
        } finally {
            setSwitching(false);
        }
    };
    return (
        <button disabled={switching} onClick={() => void go()} title={`Turns this tab into the tab of PR #${number}: review by a fresh agent, diff with review drafts. Same worktree and session.`}>
            <Icon name="pr" size={14} /> {switching ? 'Switching…' : 'Switch to PR'}
        </button>
    );
}

/**
 * Onglet de PR ouvert sans worktree (lecture seule, dans le checkout principal) : sort la branche dans
 * un worktree et y reprend la conversation, pour lancer les tests ou modifier le code.
 */
function CreateWorktreeButton({ run }: { run: Run }): ReactElement {
    const busy = useBusy(`run:${run.id}`);
    const working = run.state === 'running' || run.state === 'waiting' || run.state === 'starting';
    const go = async (): Promise<void> => {
        try {
            const next = await withProgress(`Worktree for PR #${run.prNumber ?? '?'}`, (opId) => api.createPrWorktree(run.id, opId), { keys: [`run:${run.id}`] });
            useStore.getState().upsertRun(next);
        } catch {
            // L'erreur reste affichée dans le dock.
        }
    };
    return (
        <button
            disabled={busy || working}
            onClick={() => void go()}
            title={
                working
                    ? 'Wait for the end of the turn (or interrupt it) first'
                    : "Checks out the PR branch in a worktree and continues this conversation there: Claude can then run the tests and change the code, and the tab gets its commands and commit & push. Without it, the tab is read-only in the main checkout."
            }
        >
            <Icon name="commit" size={14} /> {busy ? 'Creating…' : 'Create worktree'}
        </button>
    );
}

/**
 * Actions d'une investigation : rédiger le rapport, le publier (commentaire sur l'issue ou la PR
 * liée, sinon nouvelle issue), passer au correctif (issue implémentée avec le rapport en point de départ).
 */
function ReportActions({ run, report, onShow }: { run: Run; report: InvestigationReport | undefined; onShow: () => void }): ReactElement {
    const notify = useStore((s) => s.notify);
    const upsertRun = useStore((s) => s.upsertRun);
    const [publishing, setPublishing] = useState(false);
    const [fixingHere, setFixing] = useState(false);
    const fixing = useBusy(`run:${run.id}`) || fixingHere;
    const has = Boolean(report?.content?.trim());
    const target = run.issueNumber !== null ? `#${run.issueNumber}` : run.prNumber !== null ? `PR #${run.prNumber}` : null;
    const busy = run.state === 'running';

    if (!has) {
        return (
            <button disabled={busy || run.state === 'starting'} onClick={() => send({ type: 'prompt', runId: run.id, text: REPORT_PROMPT })} title="Asks Claude to write the report (findings, cause, impact, proposed fix)">
                <Icon name="spec" size={14} /> Write report
            </button>
        );
    }

    const publish = async (): Promise<void> => {
        if (!target && !window.confirm('Create a GitHub issue with this report (title: its first “# …” heading)?')) return;
        setPublishing(true);
        try {
            upsertRun(await api.publishReport(run.id));
        } catch (error) {
            notify(String(error), run.id);
        } finally {
            setPublishing(false);
        }
    };
    const fix = async (): Promise<void> => {
        const what = run.reportUrl ? '' : target ? `The report will be posted on ${target}, then ` : 'An issue will be created with the report, then ';
        if (!window.confirm(`${what}${what ? 'this tab' : 'This tab'} becomes the implementation of the issue (linked branch, worktree), keeping the whole investigation; it is no longer read-only. If the issue already has an implementation tab, it receives the report instead and this tab is deleted. Continue?`)) return;
        setFixing(true);
        try {
            const next = await withProgress('Moving on to the fix', (opId) => api.fixFromReport(run.id, opId), { keys: [`run:${run.id}`] });
            upsertRun(next);
            showRun(next.id);
        } catch {
            // L'erreur reste affichée dans le dock.
        } finally {
            setFixing(false);
        }
    };

    return (
        <span className="report-bar">
            <button className="small" onClick={onShow} title="Show the report">
                Report
            </button>
            {run.reportUrl ? (
                <a className="small" href={run.reportUrl} target="_blank" rel="noreferrer" title="Report published on GitHub">
                    Published <Icon name="external" size={12} />
                </a>
            ) : (
                <button disabled={publishing || busy} onClick={() => void publish()} title={target ? `Posts the report as a comment on ${target}` : 'Creates a GitHub issue with the report, attached to this tab'}>
                    {publishing ? 'Publishing…' : target ? `Post on ${target}` : 'Create issue'}
                </button>
            )}
            <button className="primary" disabled={fixing || busy} onClick={() => void fix()} title="Publishes the report if not already done, then turns this tab into the implementation of the issue, keeping the conversation (or sends the report to the tab already open on its branch)">
                {fixing ? 'Starting…' : 'Move on to the fix'}
            </button>
        </span>
    );
}

/**
 * Onglet lié à un dépôt : implémentation d'une issue, PR, résolution de conflits ou chat. Mêmes
 * panneaux (diff, issue, branche et PR, logs) et mêmes actions (commandes, git, commit & push, ouvrir)
 * pour tous ; une PR y ajoute ses brouillons de review et le lancement de la review.
 */
export function RepoRunView({ run }: { run: Run }): ReactElement {
    const repo = useStore((s) => s.repos.find((r) => r.id === run.repoId));
    const isPr = run.type === 'pr';
    // Une PR s'ouvre sur sa review (c'est la raison d'être de l'onglet) ; les autres, sans panneau.
    const panel = useStore((s): Panel | null => s.panels[run.id] ?? (s.panels[run.id] === undefined && isPr ? 'review' : null));
    const setPanel = useStore((s) => s.setPanel);
    const jobs = useStore((s) => s.views[run.id]?.jobs ?? NO_JOBS);
    const commands = useStore((s) => s.views[run.id]?.commands ?? NO_COMMANDS);
    const [full, setFull] = useState(false);
    const notify = useStore((s) => s.notify);
    const [issueNumber, setIssueNumber] = useState<number | null>(null);
    const [reviewing, setReviewing] = useState(false);
    const report = useReport(run);
    const investigation = run.intent === 'investigation';
    // Chat en lecture seule (investigation, question) : ni commit, ni merge. L'onglet des consignes du
    // dépôt (`guide`) a son worktree et sa branche : on y relit le diff puis commit & push.
    const readOnly = run.intent === 'investigation' || run.intent === 'question';
    // PR ouverte sans worktree : la session lit la PR depuis git, dans le checkout principal ; ni commandes, ni commit.
    const noWorktree = isPr && run.worktree === null;

    // Profil, état de la branche et PR : en cache côté page, pour qu'un retour sur l'onglet les
    // réaffiche aussitôt (ils sont relus en arrière-plan).
    const repoId = repo?.id ?? null;
    const profileRead = useCached(repoId === null ? null : `profile:${repoId}`, () => api.profile(repoId ?? 0).then((r) => r.profile), 60_000);
    const profile: Profile | undefined = profileRead.data;
    const profileError = profileRead.error;
    const retryProfile = profileRead.reload;
    useEffect(() => {
        if (profileError) notify(profileError, { runId: run.id, action: retryAction(retryProfile) });
    }, [profileError, notify, run.id, retryProfile]);

    const infoRead = useCached<WorktreeInfo>(`worktree:${run.id}`, () => api.worktree(run.id));
    const info = infoRead.data;
    const refreshInfo = infoRead.reload;
    const pullRead = useCached<PullDetail | null>(`run-pull:${run.id}`, () => api.runPull(run.id).then((r) => r.pull));
    const pull = pullRead.data;
    const pullError = pull === undefined ? pullRead.error : undefined;
    const loadPull = pullRead.reload;
    const refresh = useCallback(() => {
        refreshInfo();
        loadPull();
    }, [refreshInfo, loadPull]);

    // État de la branche après chaque tour de Claude et chaque commande (l'ouverture est couverte par le cache).
    const lastState = useRef(run.state);
    useEffect(() => {
        if (lastState.current !== run.state && (run.state === 'idle' || run.state === 'closed')) refreshInfo();
        lastState.current = run.state;
    }, [run.state, refreshInfo]);
    const jobsRunning = jobs.some((j) => j.status === 'running');
    const wasRunning = useRef(jobsRunning);
    useEffect(() => {
        if (wasRunning.current && !jobsRunning) refreshInfo();
        wasRunning.current = jobsRunning;
    }, [jobsRunning, refreshInfo]);
    // La PR : quand la branche en gagne une (ouverte par Claude en fin d'implémentation).
    const prNumber = run.prNumber ?? info?.pr?.number ?? null;
    const lastPr = useRef(prNumber);
    useEffect(() => {
        if (lastPr.current !== prNumber) loadPull();
        lastPr.current = prNumber;
    }, [prNumber, loadPull]);
    // Brouillons du diff : ceux de la PR, sinon ceux de l'onglet (clé `-run.id`, voir ReviewPanel).
    const drafts = useStore((s) => (repo ? (s.reviews[reviewKey(repo.id, prNumber ?? -run.id)]?.drafts.length ?? 0) : 0));

    const toggle = (next: Panel): void => setPanel(run.id, panel === next ? null : next);
    const base = run.baseBranch ?? pull?.baseRefName ?? profile?.baseBranch ?? 'master';
    const branch = info?.branch ?? run.branch;
    const busy = jobs.some((j) => j.status === 'running');

    // Issues de l'onglet : la sienne, puis celles que la PR ferme ou référence.
    const issues = useMemo(() => {
        const list: Array<{ number: number; title?: string }> = run.issueNumber !== null ? [{ number: run.issueNumber }] : [];
        for (const issue of pull?.issues ?? []) {
            if (issue.otherRepo) continue;
            const known = list.find((i) => i.number === issue.number);
            if (known) known.title = issue.title;
            else list.push({ number: issue.number, title: issue.title });
        }
        return list;
    }, [run.issueNumber, pull]);
    // L'issue affichée : celle choisie (y compris depuis la PR), sinon la première.
    const shownIssue = issueNumber ?? issues[0]?.number ?? null;
    const openIssue = (number: number): void => {
        setIssueNumber(number);
        setPanel(run.id, 'issue');
    };

    const options: Array<ViewOption<Panel>> = [
        isPr
            ? { value: 'review', label: `Diff${drafts ? ` · ${drafts} draft${drafts !== 1 ? 's' : ''}` : ''}`, title: 'PR diff and review drafts' }
            : { value: 'diff', label: `Diff${drafts ? ` · ${drafts} comment${drafts !== 1 ? 's' : ''}` : ''}`, title: `Commits relative to origin/${base}; click a line number to comment` },
        ...issues.map((issue) => ({
            value: 'issue' as const,
            key: `issue-${issue.number}`,
            label: `#${issue.number}`,
            title: issue.title ? `Issue #${issue.number}: ${issue.title}` : `Issue #${issue.number}`,
            active: panel === 'issue' && shownIssue === issue.number,
            // Affiche cette issue ; ne ferme le panneau que si c'est déjà elle.
            onSelect: () => (panel === 'issue' && shownIssue === issue.number ? setPanel(run.id, null) : openIssue(issue.number)),
        })),
        { value: 'pr', label: prNumber !== null ? `PR #${prNumber}` : 'PR', title: 'Branch and PR status (checks, reviews, comments)' },
        { value: 'jobs', label: <LogsLabel jobs={jobs} />, title: 'Logs of the commands run in this tab' },
        ...(investigation ? [{ value: 'report' as const, label: report?.content ? 'Report' : 'Report (empty)', title: 'Investigation report written by Claude' }] : []),
    ];

    // Merges : la branche de l'onglet (issue, PR) ou celle sortie dans le dossier d'un chat (sauf la base).
    const what = run.issueNumber !== null && !run.branch ? `the branch of issue #${run.issueNumber}` : run.prNumber !== null && !run.branch ? `the branch of PR #${run.prNumber}` : (branch ?? 'the branch');
    const canMerge =
        repo !== undefined &&
        !readOnly &&
        run.type !== 'merge' &&
        (isPr ? pull !== undefined && pull !== null && !pull.isCrossRepository && pull.state === 'OPEN' : run.issueNumber !== null || run.prNumber !== null || (branch !== null && branch !== base && branch !== profile?.integrationBranch));
    const canPush = !readOnly && !noWorktree && run.type !== 'merge' && !(isPr && pull?.isCrossRepository);

    const sessionSkills = commands.map((c) => c.name).filter((name) => /review/i.test(name));
    const review = async (): Promise<void> => {
        setReviewing(true);
        setPanel(run.id, 'review');
        try {
            await api.startReview(run.id);
        } catch (error) {
            notify(String(error), run.id);
        } finally {
            setReviewing(false);
        }
    };

    const actions = (
        <>
            {repo && !noWorktree && <CommandsMenu run={run} jobs={jobs} onShowJobs={(open) => setPanel(run.id, open ? 'jobs' : null)} />}
            {repo && canMerge && <GitMenu repoId={repo.id} base={base} what={what} mergeBase={() => api.mergeBase(run.id)} mergeIntegration={() => api.mergeIntegration(run.id)} disabled={busy} runId={run.id} />}
            {noWorktree ? (
                <CreateWorktreeButton run={run} />
            ) : (
                <OpenMenu path={run.worktree ?? run.cwd} runId={run.id}>
                    {repo && <BrunoButton repoId={repo.id} path={run.worktree ?? run.cwd} />}
                </OpenMenu>
            )}
            {investigation && <ReportActions run={run} report={report} onShow={() => setPanel(run.id, 'report')} />}
            {/* Une investigation sans rapport peut aussi passer directement à l'issue (rapport facultatif). */}
            {repo && run.type === 'chat' && run.intent !== 'guide' && (!investigation || !report?.content?.trim()) && <ImplementHereActions run={run} />}
            {repo && run.type === 'implement' && run.issueNumber !== null && prNumber !== null && <ToPrButton run={run} number={prNumber} />}
            {canPush && <CommitPushButton run={run} info={info} jobs={jobs} onShowJobs={() => setPanel(run.id, 'jobs')} />}
            {isPr && (
                <span className="split-action">
                    <button className="primary" disabled={reviewing || run.state === 'running'} onClick={() => void review()} title={isImplementation(run) ? 'A fresh subagent (without this conversation) reviews the PR and writes the drafts; nothing is published' : 'Reviews the PR and writes the drafts; nothing is published'}>
                        {reviewing ? 'Starting…' : 'Start review'}
                    </button>
                    {repo && <ReviewSkillSelect repoId={repo.id} extra={sessionSkills} />}
                </span>
            )}
        </>
    );

    const subtitle = (
        <span className="branch-line">
            {branch && (
                <span className="branch-name mono" title={`${branch} ← ${base}`}>
                    {branch}
                    {branch !== base && <span className="muted"> → {base}</span>}
                </span>
            )}
            {noWorktree ? (
                <span className="muted" title="Opened without a worktree: Claude reads the PR from git in the main checkout, read-only. “Create worktree” to run the tests or change the code.">
                    no worktree · read-only
                </span>
            ) : (
                info && (info.dirty ? <span className="warn">{info.changedFiles} changed</span> : <span className="ok-text">clean</span>)
            )}
            {!noWorktree && info?.hasUpstream && (info.ahead > 0 || info.behind > 0) && <span className="mono">↑{info.ahead} ↓{info.behind}</span>}
            {!noWorktree && info?.branch && !info.hasUpstream && <span>not pushed</span>}
            {run.installStatus && run.installStatus !== 'ok' && <span className={run.installStatus === 'failed' ? 'error' : 'warn'}>install {run.installStatus === 'running' ? 'running' : run.installStatus === 'failed' ? 'failed' : run.installStatus}</span>}
        </span>
    );

    const content =
        panel === 'review' && repo && run.prNumber !== null ? (
            <ReviewPanel repoId={repo.id} prNumber={run.prNumber} runId={run.id} source={{ kind: 'pr' }} {...(run.worktree !== null ? { worktree: { refresh: run.state } } : {})} />
        ) : panel === 'diff' && repo ? (
            <ReviewPanel repoId={repo.id} prNumber={prNumber} runId={run.id} source={{ kind: 'local', base, refresh: run.state }} />
        ) : panel === 'issue' && repo && shownIssue !== null ? (
            <IssueBody repoId={repo.id} number={shownIssue} onSelect={openIssue} compact />
        ) : panel === 'pr' ? (
            <BranchPanel run={run} info={info} pull={pull} pullError={pullError} onRefresh={refresh} onOpenIssue={openIssue} />
        ) : panel === 'jobs' ? (
            <JobsPanel run={run} jobs={jobs} />
        ) : panel === 'report' && investigation ? (
            report?.content ? (
                <div className="report-body">
                    <Markdown text={report.content} />
                </div>
            ) : (
                <div className="muted pad">No report yet. Claude writes it once it has reached a conclusion, or via “Write report”.</div>
            )
        ) : null;
    const panelTitle =
        panel === 'review' ? `Review of PR #${run.prNumber ?? '?'}` : panel === 'diff' ? 'Diff' : panel === 'issue' ? `Issue #${shownIssue ?? '?'}` : panel === 'pr' ? 'Branch and PR' : panel === 'jobs' ? 'Command logs' : panel === 'report' ? `Investigation report${report?.updatedAt ? ` · ${new Date(report.updatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}` : '';

    const diffShown = panel === 'diff' || panel === 'review';
    const fullscreen = full && diffShown && content !== null;

    return (
        <ChatView
            run={run}
            views={<ViewSwitch<Panel> value={panel} onChange={toggle} options={options} />}
            actions={actions}
            subtitle={subtitle}
            wide={diffShown}
            fullscreen={fullscreen}
            onExitFullscreen={() => setFull(false)}
            panel={
                content && (
                    <>
                        <div className="panel-head">
                            <span>{panelTitle}</span>
                            <span className="spacer" />
                            {diffShown && (
                                <button className={`icon-button ${fullscreen ? 'active' : ''}`} onClick={() => setFull(!fullscreen)} title={fullscreen ? 'Restore: back to the chat (Esc)' : 'Maximize: the diff takes the place of the chat'} aria-label={fullscreen ? 'Restore the diff' : 'Maximize the diff'} aria-pressed={fullscreen}>
                                    <Icon name="maximize" size={14} />
                                </button>
                            )}
                            <button
                                className="icon-button"
                                onClick={() => {
                                    setFull(false);
                                    setPanel(run.id, null);
                                }}
                                title="Close the panel"
                                aria-label="Close the panel"
                            >
                                <Icon name="x" size={14} />
                            </button>
                        </div>
                        <div className="panel-body">{content}</div>
                    </>
                )
            }
        />
    );
}
