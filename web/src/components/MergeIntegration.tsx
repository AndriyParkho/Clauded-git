import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useStore } from '../store';
import { Menu, MenuLabel } from './Menu';
import { Modal } from './Modal';
import type { JobInfo } from '../../../shared/protocol';

/** Branches du profil de chaque dépôt (base et intégration), lues une fois. */
const branches = new Map<number, Promise<{ base: string; integration: string | null } | null>>();

function useProfileBranches(repoId: number | null): { base: string; integration: string | null } | null {
    const [value, setValue] = useState<{ base: string; integration: string | null } | null>(null);
    useEffect(() => {
        if (repoId === null) return;
        let promise = branches.get(repoId);
        if (!promise) {
            promise = api
                .profile(repoId)
                .then((r) => ({ base: r.profile.baseBranch, integration: r.profile.integrationBranch }))
                .catch(() => null);
            branches.set(repoId, promise);
        }
        let live = true;
        void promise.then((b) => live && setValue(b));
        return () => {
            live = false;
        };
    }, [repoId]);
    return value;
}

/** Branche d'intégration (`develop`) du dépôt, `null` s'il n'en a pas. */
export function useIntegrationBranch(repoId: number | null): string | null {
    return useProfileBranches(repoId)?.integration ?? null;
}

/**
 * Lance la résolution des conflits d'un merge qui a échoué : dans le chat de l'onglet du merge, en
 * arrière-plan (le job de l'agent est rendu), ou dans un nouveau chat (`chat`).
 */
export function useResolveMerge(): (job: JobInfo, chat?: boolean) => Promise<JobInfo | undefined> {
    const notify = useStore((s) => s.notify);
    const upsertRun = useStore((s) => s.upsertRun);
    const setActive = useStore((s) => s.setActive);
    return async (job, chat = false) => {
        try {
            const result = await api.resolveMerge(job.id, chat);
            if (result.job) {
                const started = result.job;
                useStore.setState((s) => ({ jobs: { ...s.jobs, [started.id]: s.jobs[started.id] ?? started } }));
                return started;
            }
            upsertRun(result.run);
            setActive(result.run.id);
        } catch (error) {
            notify(String(error));
        }
        return undefined;
    };
}

/**
 * Bouton « Resolve conflicts » d'un merge en échec. Une fois la résolution lancée, il ne la relance
 * plus tant qu'elle travaille (chat qui répond, agent qui tourne) : « Resolving… », puis « Resolved »
 * quand le merge n'est plus en cours. Le serveur refuse de toute façon une seconde résolution.
 */
export function ResolveConflictsButton({ job, chat = false, label = 'Resolve conflicts', title, onStarted }: { job: JobInfo; chat?: boolean; label?: string; title: string; onStarted?: (started: JobInfo) => void }): ReactElement {
    const resolve = useResolveMerge();
    const [sending, setSending] = useState(false);
    const resolution = job.resolution;
    const chatRun = useStore((s) => (resolution?.state === 'chat' ? s.runs.find((r) => r.id === resolution.runId) : undefined));
    const agent = useStore((s) => (resolution?.state === 'background' ? s.jobs[resolution.jobId] : undefined));
    const chatBusy = chatRun !== undefined && ['running', 'starting', 'waiting'].includes(chatRun.state);
    const agentBusy = agent?.status === 'running';

    if (resolution?.state === 'resolved') {
        return (
            <span className="ok small-link" title="The merge is no longer in progress and the branch includes it">
                ✓ Conflicts resolved
            </span>
        );
    }
    const busy = sending || chatBusy || agentBusy;
    const busyLabel = chatBusy ? `Resolving in “${chatRun?.title ?? 'the chat'}”…` : agentBusy ? 'Resolving in the background…' : 'Sending…';
    return (
        <button
            className="small"
            disabled={busy}
            title={busy ? 'Already being resolved: wait for it to finish' : title}
            onClick={() => {
                setSending(true);
                void resolve(job, chat)
                    .then((started) => started && onStarted?.(started))
                    .finally(() => setSending(false));
            }}
        >
            {busy ? busyLabel : label}
        </button>
    );
}

interface MergeButtonProps {
    label: string;
    /** Question posée avant de lancer. */
    confirm: string;
    title: string;
    /** Texte affiché après un merge réussi. */
    done: string;
    /** Lance le merge ; le job rendu est suivi ici (état, sortie, résolution des conflits). */
    start: () => Promise<JobInfo>;
    disabled?: boolean | undefined;
}

/** Un bouton de merge qui affiche à côté l'état du job, sa sortie et, en cas d'échec, la résolution. */
function MergeButton({ label, confirm, title, done, start, disabled }: MergeButtonProps): ReactElement {
    const notify = useStore((s) => s.notify);
    const [jobId, setJobId] = useState<string | undefined>();
    const [starting, setStarting] = useState(false);
    const [showOutput, setShowOutput] = useState(false);
    const [resolutionId, setResolutionId] = useState<string | undefined>();
    const merge = useStore((s) => (jobId ? s.jobs[jobId] : undefined));
    const resolution = useStore((s) => (resolutionId ? s.jobs[resolutionId] : undefined));
    // Le job affiché : la résolution en arrière-plan dès qu'il y en a une, sinon le merge.
    const job = resolution ?? merge;
    const running = starting || merge?.status === 'running' || resolution?.status === 'running';

    // Fin du merge lancé ici : signalée une fois par job, le menu Git a pu être refermé entre-temps.
    const reported = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (!job || job.status === 'running' || reported.current === job.id) return;
        reported.current = job.id;
        const action = { label: 'Show output', run: () => setShowOutput(true) };
        if (job.status === 'ok') notify(resolution ? `✓ Conflicts resolved, ${done}` : `✓ ${done}`, { kind: 'success', action });
        else notify(resolution ? 'Conflicts not resolved: open them in a chat' : `Merge failed: ${job.name}`, { kind: 'error', action });
    }, [job, resolution, done, notify]);

    const run = async (): Promise<void> => {
        if (!window.confirm(confirm)) return;
        setStarting(true);
        setShowOutput(false);
        setResolutionId(undefined);
        try {
            const started = await start();
            useStore.setState((s) => ({ jobs: { ...s.jobs, [started.id]: s.jobs[started.id] ?? started } }));
            setJobId(started.id);
        } catch (error) {
            notify(String(error));
        } finally {
            setStarting(false);
        }
    };

    return (
        <span className="merge-integration">
            <button disabled={disabled || running} onClick={() => void run()} title={title}>
                {resolution?.status === 'running' ? 'Resolving conflicts…' : running ? `${label}…` : label}
            </button>
            {resolution?.status === 'running' && (
                <button className="link" onClick={() => setShowOutput(true)} title="Show what the agent is doing">
                    output
                </button>
            )}
            {job && job.status !== 'running' && (
                <>
                    <button className={`link ${job.status === 'ok' ? 'ok' : 'error'}`} onClick={() => setShowOutput(true)} title="Show the output">
                        {job.status === 'ok' ? `✓ ${done}` : resolution ? '✗ conflicts not resolved' : '✗ merge failed'}
                    </button>
                    {job.status === 'failed' && !resolution && merge && (
                        <ResolveConflictsButton job={merge} onStarted={(started) => setResolutionId(started.id)} title="An agent resolves the conflicts in the background, in the merge worktree, then pushes (in the tab's own chat if the merge ran in its worktree)" />
                    )}
                    {job.status === 'failed' && resolution && (
                        <ResolveConflictsButton job={resolution} chat label="Open in a chat" title="Opens a chat in the merge worktree, which is still in the middle of the merge" />
                    )}
                </>
            )}
            {showOutput && job && (
                <Modal className="job-modal" onClose={() => setShowOutput(false)}>
                    <div className="panel-head">
                        <span>{job.name}</span>
                        <button className="small" onClick={() => setShowOutput(false)}>
                            ×
                        </button>
                    </div>
                    <pre className="job-output">{job.output || '…'}</pre>
                </Modal>
            )}
        </span>
    );
}

interface Props {
    repoId: number;
    start: () => Promise<JobInfo>;
    /** Ce qui est mergé, pour l'infobulle (`la branche de l'issue`, `feature/123-…`). */
    what: string;
    disabled?: boolean;
}

/**
 * Bouton « Merge → develop » d'une issue, d'une PR ou d'un chat : merge la branche dans la branche
 * d'intégration et pousse. Rien si le dépôt n'a pas de develop.
 */
export function MergeIntegrationButton({ repoId, start, what, disabled }: Props): ReactElement | null {
    const integration = useIntegrationBranch(repoId);
    if (!integration) return null;
    return (
        <MergeButton
            label={`Merge → ${integration}`}
            confirm={`Merge ${what} into ${integration} and push ${integration}?`}
            title={`Merge ${what} into ${integration}, then push ${integration}`}
            done={`merged into ${integration}`}
            start={start}
            disabled={disabled}
        />
    );
}

interface GitMenuProps {
    repoId: number;
    base?: string | null | undefined;
    what: string;
    mergeBase: () => Promise<JobInfo>;
    mergeIntegration: () => Promise<JobInfo>;
    disabled?: boolean;
    /** Onglet dont on montre l'état du dernier merge sur le bouton du menu. */
    runId?: number;
    small?: boolean;
}

/**
 * « Git ▾ » : merge de la base dans la branche, et de la branche dans develop. Le contenu reste monté
 * pour garder l'état des merges (résultat, sortie, résolution des conflits) ; le bouton porte une
 * pastille pendant un merge et après un échec.
 */
export function GitMenu({ repoId, base, what, mergeBase, mergeIntegration, disabled, runId, small }: GitMenuProps): ReactElement {
    const last = useStore((s) => {
        if (runId === undefined) return undefined;
        let found: JobInfo | undefined;
        for (const job of Object.values(s.jobs)) if (job.runId === runId && job.name.startsWith('Merge') && (!found || job.startedAt > found.startedAt)) found = job;
        return found?.status;
    });
    const badge = last === 'running' ? <span className="dot dot-running" title="Merge running" /> : last === 'failed' ? <span className="dot dot-error" title="Last merge failed" /> : undefined;
    return (
        <Menu label="Git" icon="merge" title={`Merges of ${what}`} keepMounted closeOnClick={false} badge={badge} small={small ?? false}>
            <MenuLabel>Merge</MenuLabel>
            <MergeBaseButton repoId={repoId} base={base} what={what} start={mergeBase} disabled={disabled ?? false} />
            <MergeIntegrationButton repoId={repoId} what={what} start={mergeIntegration} disabled={disabled ?? false} />
        </Menu>
    );
}

/**
 * Bouton « Merge master » d'une issue, d'une PR ou d'un onglet : merge `origin/<base>` dans la
 * branche et la pousse. `base` : celle de la PR ou de l'onglet, sinon celle du profil.
 */
export function MergeBaseButton({ repoId, base, start, what, disabled }: Props & { base?: string | null | undefined }): ReactElement | null {
    const profileBase = useProfileBranches(repoId)?.base;
    const branch = base ?? profileBase;
    if (!branch) return null;
    return (
        <MergeButton
            label={`Merge ${branch}`}
            confirm={`Merge origin/${branch} into ${what} and push it?`}
            title={`git fetch && git merge origin/${branch} into ${what}, then push`}
            done={`${branch} merged`}
            start={start}
            disabled={disabled}
        />
    );
}
