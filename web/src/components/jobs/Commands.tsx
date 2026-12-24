import type { ReactElement } from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type Profile, type ProjectsInfo } from '../../api';
import { useStore } from '../../store';
import { ResolveConflictsButton } from '../MergeIntegration';
import { Icon } from '../Icon';
import { Menu, MenuLabel, MenuSeparator } from '../Menu';
import type { JobInfo, Run } from '../../../../shared/protocol';
import { retryAction, useRetry } from '../ErrorBox';

// ---------------------------------------------------------------------------------------------
// Petits stockages locaux (projet choisi par onglet, dernières commandes tapées par dépôt)
// ---------------------------------------------------------------------------------------------

function load<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
        return fallback;
    }
}

function save(key: string, value: unknown): void {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // stockage indisponible : le choix ne sera pas retenu
    }
}

const RECENT_MAX = 15;

function duration(job: JobInfo): string {
    const end = job.endedAt ? new Date(job.endedAt).getTime() : Date.now();
    const seconds = Math.round((end - new Date(job.startedAt).getTime()) / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

/** Projets du worktree de l'onglet, et celui où lancer les commandes (retenu par onglet, sinon celui que la branche touche le plus). */
function useProject(run: Run): { info: ProjectsInfo | undefined; project: string; setProject: (p: string) => void; reload: () => void } {
    const key = `clauded.project.${run.id}`;
    const [info, setInfo] = useState<ProjectsInfo | undefined>();
    const [chosen, setChosen] = useState<string | null>(() => load<string | null>(key, null));
    const reload = useCallback(() => {
        api.projects(run.id)
            .then(setInfo)
            .catch(() => setInfo({ projects: ['.'], touched: [], suggested: '.' }));
    }, [run.id]);
    useEffect(reload, [reload]);
    const project = chosen !== null && (!info || info.projects.includes(chosen)) ? chosen : (info?.suggested ?? '.');
    const setProject = (p: string): void => {
        setChosen(p);
        save(key, p);
    };
    return { info, project, setProject, reload };
}

function ProjectSelect({ info, project, onChange, onReload }: { info: ProjectsInfo | undefined; project: string; onChange: (p: string) => void; onReload: () => void }): ReactElement {
    if (!info) return <span className="muted small-text">projects…</span>;
    if (info.projects.length <= 1) return <span className="muted small-text" title="No workspaces: commands run at the folder root">root</span>;
    const touched = info.touched.filter((t) => t.path !== '.');
    const others = info.projects.filter((p) => p !== '.' && !touched.some((t) => t.path === p));
    return (
        <select
            className="project-select"
            value={project}
            onChange={(e) => onChange(e.target.value)}
            onFocus={onReload}
            title={`Folder where commands run (lint, tests, typecheck, custom command).\nSuggested: ${info.suggested}, the project the branch touches most.`}
        >
            {touched.length > 0 && (
                <optgroup label="Touched by the branch (file count)">
                    {touched.map((t) => (
                        <option key={t.path} value={t.path}>
                            {t.path} · {t.files}
                        </option>
                    ))}
                </optgroup>
            )}
            <optgroup label="Root">
                <option value=".">. (whole repository)</option>
            </optgroup>
            <optgroup label="Other projects">
                {others.map((p) => (
                    <option key={p} value={p}>
                        {p}
                    </option>
                ))}
            </optgroup>
        </select>
    );
}

/** Saisie d'une commande libre (dans le menu Commandes), avec les dernières commandes tapées dans ce dépôt. */
function CustomCommand({ repoId, project, onRun }: { repoId: number | null; project: string; onRun: (command: string) => void }): ReactElement {
    const key = `clauded.recentCommands.${repoId ?? 0}`;
    const [text, setText] = useState('');
    const [recent, setRecent] = useState<string[]>(() => load<string[]>(key, []));

    const run = (command: string): void => {
        const clean = command.trim();
        if (!clean) return;
        const next = [clean, ...recent.filter((c) => c !== clean)].slice(0, RECENT_MAX);
        setRecent(next);
        save(key, next);
        setText('');
        onRun(clean);
    };

    return (
        <div className="custom-command">
            <form
                className="command-form"
                onSubmit={(e) => {
                    e.preventDefault();
                    run(text);
                }}
            >
                <input className="mono" value={text} onChange={(e) => setText(e.target.value)} placeholder="yarn test src/foo.test.ts" aria-label="Custom command" />
                {/* Lancé dans le clic lui-même : le menu se ferme sur ce clic et retire le formulaire avant
                    que le navigateur ne l'envoie (un bouton `submit` ne lançait donc rien). ↵ dans le
                    champ passe par `onSubmit`. */}
                <button className="primary small" type="button" disabled={!text.trim()} onClick={() => run(text)}>
                    Run
                </button>
            </form>
            <div className="muted command-where">
                in <span className="mono">{project === '.' ? 'the folder root' : project}</span> (zsh -lc)
            </div>
            {recent.length > 0 && (
                <div className="command-recent">
                    {recent.map((c) => (
                        <div key={c} className="command-recent-row">
                            <button className="link mono" onClick={() => run(c)} title="Run again">
                                {c}
                            </button>
                            <button className="link muted" data-keep-open="1" onClick={() => setText(c)} title="Edit before running" aria-label={`Edit ${c}`}>
                                ✎
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

/** Libellé de la vue « Logs » : nombre de commandes, pastille si l'une tourne ou si la dernière a échoué. */
export function LogsLabel({ jobs }: { jobs: JobInfo[] }): ReactElement {
    const running = jobs.some((j) => j.status === 'running');
    const failed = jobs.length > 0 && jobs[jobs.length - 1]?.status === 'failed';
    return (
        <>
            Logs{jobs.length ? ` ${jobs.length}` : ''}
            {running ? <span className="dot dot-running inline-dot" /> : failed ? <span className="dot dot-error inline-dot" title="Last command failed" /> : null}
        </>
    );
}

/**
 * Menu « Commandes » d'un onglet qui a un worktree : projet où se placer, commandes du profil
 * (Lint, Tests…), install et commande libre. Chaque lancement ouvre les logs.
 */
export function CommandsMenu({ run, jobs, onShowJobs }: { run: Run; jobs: JobInfo[]; onShowJobs: (open: boolean) => void }): ReactElement {
    const notify = useStore((s) => s.notify);
    const [profile, setProfile] = useState<Profile | undefined>();
    const { info, project, setProject, reload } = useProject(run);

    const [attempt, retry] = useRetry();
    useEffect(() => {
        if (run.repoId === null) return;
        api.profile(run.repoId)
            .then((r) => setProfile(r.profile))
            .catch((e: unknown) => notify(String(e), { runId: run.id, action: retryAction(retry) }));
    }, [run.repoId, run.id, notify, attempt, retry]);

    const launch = async (action: () => Promise<JobInfo>): Promise<void> => {
        onShowJobs(true);
        try {
            await action();
        } catch (error) {
            notify(String(error), run.id);
        }
    };

    const where = project === '.' ? '' : ` (in ${project})`;
    const running = jobs.some((j) => j.status === 'running');

    return (
        <Menu label="Commands" icon="terminal" title="Lint, tests, install or a custom command in the worktree" badge={running ? <span className="dot dot-running" title="Command running" /> : undefined} className="commands-menu">
            <MenuLabel>Project</MenuLabel>
            <div className="menu-row">
                <ProjectSelect info={info} project={project} onChange={setProject} onReload={reload} />
            </div>
            <MenuLabel>Run</MenuLabel>
            {Object.entries(profile?.commands ?? {}).map(([name, command]) => (
                <button key={name} role="menuitem" onClick={() => void launch(() => api.command(run.id, name, project))} title={`${command}${where}`}>
                    <Icon name="play" size={12} /> {name}
                    <span className="menu-hint mono">{command}</span>
                </button>
            ))}
            {profile?.install && (
                <button role="menuitem" onClick={() => void launch(() => api.install(run.id))} title={`${profile.install} (at the folder root)`}>
                    <Icon name="play" size={12} /> Install
                    <span className="menu-hint mono">{profile.install}</span>
                </button>
            )}
            <MenuSeparator />
            <MenuLabel>Custom command</MenuLabel>
            <CustomCommand repoId={run.repoId} project={project} onRun={(command) => void launch(() => api.exec(run.id, command, project))} />
        </Menu>
    );
}

/** Sortie d'une commande ; suit la fin tant que la commande tourne (sauf si on remonte lire). */
function JobOutput({ job, className }: { job: JobInfo; className?: string }): ReactElement {
    const ref = useRef<HTMLPreElement>(null);
    const stick = useRef(true);
    useLayoutEffect(() => {
        const el = ref.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    }, [job.output]);
    return (
        <pre
            ref={ref}
            className={`job-output ${className ?? ''}`}
            onScroll={(e) => {
                const el = e.currentTarget;
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}
        >
            {job.output || '…'}
        </pre>
    );
}

/** Logs des commandes d'un onglet : état, dossier, sortie en direct, arrêt, envoi au chat. */
export function JobsPanel({ run, jobs }: { run: Run; jobs: JobInfo[] }): ReactElement {
    const notify = useStore((s) => s.notify);
    const [full, setFull] = useState<string | null>(null);
    const ordered = [...jobs].reverse();
    const fullJob = jobs.find((j) => j.id === full);

    // La sortie complète part dans un fichier ; le chat n'en reçoit que la fin et le chemin.
    const sendToChat = async (job: JobInfo): Promise<void> => {
        try {
            await api.sendJob(job.id);
        } catch (error) {
            notify(String(error), run.id);
        }
    };

    const stop = async (job: JobInfo): Promise<void> => {
        try {
            await api.stopJob(job.id);
        } catch (error) {
            notify(String(error), run.id);
        }
    };

    if (ordered.length === 0) return <div className="muted pad">No command run in this tab yet. Pick a project, then run Lint, Tests, Install or a custom command.</div>;
    return (
        <div className="jobs">
            {ordered.map((job) => (
                <details key={job.id} className={`job job-${job.status}`} open={job === ordered[0]}>
                    <summary>
                        <span className={`dot dot-${job.status === 'running' ? 'running' : job.status === 'ok' ? 'idle' : 'error'}`} />
                        <span className="job-name mono">{job.name}</span>
                        {job.dir && <span className="job-dir mono">{job.dir}</span>}
                        <span className="spacer" />
                        <span className="muted">
                            {job.status === 'running' ? 'running' : job.status === 'ok' ? 'ok' : `failed (${job.code})`} · {duration(job)}
                        </span>
                    </summary>
                    <div className="job-actions">
                        {job.status === 'running' && (
                            <button className="small danger" onClick={() => void stop(job)} title="Stops the command and everything it started">
                                ■ Stop
                            </button>
                        )}
                        <button className="small" disabled={job.status === 'running' || run.state === 'closed'} onClick={() => void sendToChat(job)} title="Sends the session the end of the output (last 40 lines) and the path to the full log, which it reads only if needed">
                            Send to chat
                        </button>
                        <button className="small" onClick={() => setFull(job.id)} title="Show the output full screen">
                            ⤢ Full screen
                        </button>
                        {job.status === 'failed' && / → /.test(job.name) && job.name.startsWith('Merge ') && (
                            <ResolveConflictsButton job={job} title="In this chat if the merge ran in this tab's worktree, otherwise by an agent in the background (its log appears here)" />
                        )}
                        {job.status === 'failed' && job.name.startsWith('Resolve conflicts ') && (
                            <ResolveConflictsButton job={job} chat label="Continue in a chat" title="Opens a chat in the merge worktree, which is still in the middle of the merge" />
                        )}
                    </div>
                    <JobOutput job={job} />
                </details>
            ))}
            {fullJob && (
                <div className="modal-backdrop" onClick={() => setFull(null)}>
                    <div className="modal job-modal wide-modal" onClick={(e) => e.stopPropagation()}>
                        <div className="panel-head">
                            <span className="mono">
                                {fullJob.name}
                                {fullJob.dir && <span className="muted"> · {fullJob.dir}</span>}
                                <span className="muted"> · {fullJob.status === 'running' ? 'running' : fullJob.status === 'ok' ? 'ok' : `failed (${fullJob.code})`}</span>
                            </span>
                            <button className="small" onClick={() => setFull(null)}>
                                ×
                            </button>
                        </div>
                        <JobOutput job={fullJob} />
                    </div>
                </div>
            )}
        </div>
    );
}
