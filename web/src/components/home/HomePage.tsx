import '../../styles/home.css';
import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { Fragment, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { useStore } from '../../store';
import { showRun, useUi } from '../../ui';
import { Icon, type IconName } from '../Icon';
import { Menu, MenuLabel, MenuSeparator } from '../Menu';
import { viewAtStart, withProgress } from '../Progress';
import { familyKey, repoLabel, TabDot } from '../Tabs';
import type { BatchItem, HomeItem, HomeKind, Repo, Run } from '../../../../shared/protocol';
import { retryAction, useRetry } from '../ErrorBox';

/**
 * Page Accueil (SPEC-accueil.md) : noter une tâche en une phrase (un modèle léger la classe), voir ce
 * qui est à faire (dont les reviews relevées sur GitHub), en cours et fait. Un clic ouvre ce que
 * l'élément désigne.
 */

export const KIND_LABEL: Record<HomeKind, string> = {
    spec: 'Spec',
    investigation: 'Investigation',
    question: 'Question',
    issue: 'Issue',
    batch: 'Sub-issue batch',
    pr: 'Pull request',
    chat: 'Chat',
    todo: 'Todo',
};

const KIND_ICON: Record<HomeKind, IconName> = {
    spec: 'spec',
    investigation: 'investigate',
    question: 'question',
    issue: 'issue',
    batch: 'issue',
    pr: 'pr',
    chat: 'chat',
    todo: 'check',
};

const KINDS = Object.keys(KIND_LABEL) as HomeKind[];
const REPOS_KEY = 'clauded.home.repos';
/** À l'ouverture de la page, le relevé GitHub n'est relancé que s'il a plus de 5 min. */
const GITHUB_MAX_AGE_MS = 5 * 60_000;

function ago(iso: string): string {
    const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.round(hours / 24);
    return days < 30 ? `${days}d` : new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function savedRepos(): number[] | null {
    try {
        const raw = localStorage.getItem(REPOS_KEY);
        return raw === null ? null : (JSON.parse(raw) as number[]);
    } catch {
        return null;
    }
}

function saveRepos(ids: number[]): void {
    try {
        localStorage.setItem(REPOS_KEY, JSON.stringify(ids));
    } catch {
        // stockage indisponible : le choix ne survivra pas au rechargement
    }
}

const reposText = (ids: number[], repos: Repo[]): string => {
    if (ids.length === 0) return 'No repository';
    const names = ids.map((id) => repos.find((r) => r.id === id)).filter((r): r is Repo => Boolean(r)).map((r) => repoLabel(r, false));
    return names.length > 2 ? `${names.length} repositories` : names.join(', ');
};

/** Choix des dépôts (un, plusieurs ou aucun), en cases à cocher dans un menu. */
function RepoPicker({ value, onChange, repos }: { value: number[]; onChange: (ids: number[]) => void; repos: Repo[] }): ReactElement {
    const toggle = (id: number): void => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);
    return (
        <Menu label={reposText(value, repos)} title="Note repositories" closeOnClick={false} className="home-repos">
            <MenuLabel>Repositories (several allowed)</MenuLabel>
            {repos.map((repo) => (
                <button key={repo.id} role="menuitemcheckbox" aria-checked={value.includes(repo.id)} onClick={() => toggle(repo.id)}>
                    <span className="home-check">{value.includes(repo.id) ? '✓' : ''}</span>
                    {repoLabel(repo)}
                </button>
            ))}
            <MenuSeparator />
            <button onClick={() => onChange([])}>
                <span className="home-check">{value.length === 0 ? '✓' : ''}</span>
                None (personal todo)
            </button>
        </Menu>
    );
}

/** Dépôts dont les reviews à faire sont relevées sur GitHub (aucun par défaut). */
function ReviewRepos({ value, repos, onChange }: { value: number[]; repos: Repo[]; onChange: (ids: number[]) => void }): ReactElement {
    const toggle = (id: number): void => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);
    const shown = repos.filter((r) => r.owner);
    return (
        <Menu label={value.length === 0 ? 'GitHub: no repository' : `GitHub: ${reposText(value, repos)}`} title="Repositories read on GitHub: PRs to review, and ready issues assigned to you" closeOnClick={false} small>
            <MenuLabel>Read PRs to review and assigned issues of</MenuLabel>
            {shown.map((repo) => (
                <button key={repo.id} role="menuitemcheckbox" aria-checked={value.includes(repo.id)} onClick={() => toggle(repo.id)}>
                    <span className="home-check">{value.includes(repo.id) ? '✓' : ''}</span>
                    {repoLabel(repo)}
                </button>
            ))}
        </Menu>
    );
}

/** Saisie d'une note : dépôts, phrase courte, brouillon de premier message (facultatif). */
function NoteInput({ repos }: { repos: Repo[] }): ReactElement {
    const notify = useStore((s) => s.notify);
    const activeRepo = useStore((s) => s.runs.find((r) => r.id === s.activeRunId)?.repoId ?? null);
    const [repoIds, setRepoIds] = useState<number[]>(() => savedRepos() ?? (activeRepo !== null ? [activeRepo] : repos[0] ? [repos[0].id] : []));
    const [text, setText] = useState('');
    const [draft, setDraft] = useState('');
    const [withDraft, setWithDraft] = useState(false);
    const [busy, setBusy] = useState(false);
    const input = useRef<HTMLInputElement>(null);

    // Dépôts désactivés ou supprimés depuis : on les oublie.
    const valid = repoIds.filter((id) => repos.some((r) => r.id === id));

    const choose = (ids: number[]): void => {
        setRepoIds(ids);
        saveRepos(ids);
    };

    const submit = async (): Promise<void> => {
        if (!text.trim() || busy) return;
        setBusy(true);
        try {
            await api.createNote({ text, repoIds: valid, ...(withDraft && draft.trim() ? { draft } : {}) });
            setText('');
            setDraft('');
            setWithDraft(false);
            input.current?.focus();
        } catch (error) {
            notify(String(error));
        } finally {
            setBusy(false);
        }
    };

    const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Enter' && (e.currentTarget.tagName === 'INPUT' || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
        }
    };

    return (
        <div className="home-input">
            <div className="home-input-row">
                <RepoPicker value={valid} onChange={choose} repos={repos} />
                <input
                    ref={input}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={onKey}
                    placeholder="Jot something down…  (spec: …, inv: …, q: …, #123, PR 45, or free text)"
                    aria-label="New note"
                    autoFocus
                />
                <button className={`small ${withDraft ? 'on' : ''}`} onClick={() => setWithDraft(!withDraft)} title="First message draft (logs, context): prefills the chat without being sent">
                    ✎ Draft
                </button>
                <button className="primary small" onClick={() => void submit()} disabled={busy || !text.trim()}>
                    Add
                </button>
            </div>
            {withDraft && (
                <textarea value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} placeholder="First message draft: logs, context… (⌘⏎ to add)" rows={5} aria-label="First message draft" />
            )}
        </div>
    );
}

/** Édition en place : titre, genre, dépôts, numéro, brouillon. */
function ItemEditor({ item, repos, onDone }: { item: HomeItem; repos: Repo[]; onDone: () => void }): ReactElement {
    const notify = useStore((s) => s.notify);
    const [title, setTitle] = useState(item.title);
    const [kind, setKind] = useState<HomeKind>(item.kind);
    const [repoIds, setRepoIds] = useState(item.repoIds);
    const [number, setNumber] = useState(String((kind === 'pr' ? item.prNumber : item.issueNumber) ?? ''));
    const [draft, setDraft] = useState(item.draft ?? '');
    const numbered = kind === 'issue' || kind === 'batch' || kind === 'pr' || kind === 'investigation' || kind === 'question';

    const save = async (): Promise<void> => {
        const parsed = Number(number.replace(/^#/, '').trim());
        const n = number.trim() && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
        try {
            await api.patchHomeItem(item.key, {
                title,
                kind,
                repoIds,
                draft,
                issueNumber: kind === 'pr' ? null : n,
                prNumber: kind === 'pr' ? n : null,
            });
            onDone();
        } catch (error) {
            notify(String(error));
        }
    };

    return (
        <div className="home-editor" onKeyDown={(e) => e.key === 'Escape' && onDone()}>
            <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Title" autoFocus onKeyDown={(e) => e.key === 'Enter' && void save()} />
            <div className="home-editor-row">
                <select value={kind} onChange={(e) => setKind(e.target.value as HomeKind)} aria-label="Kind">
                    {KINDS.map((k) => (
                        <option key={k} value={k}>
                            {KIND_LABEL[k]}
                        </option>
                    ))}
                </select>
                <RepoPicker value={repoIds} onChange={setRepoIds} repos={repos} />
                {numbered && <input className="home-number" value={number} onChange={(e) => setNumber(e.target.value)} placeholder={kind === 'pr' ? 'PR #' : 'issue #'} inputMode="numeric" aria-label="Number" />}
            </div>
            <textarea value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="First message draft (optional)" rows={4} aria-label="Draft" />
            <div className="home-editor-row">
                <span className="spacer" />
                <button className="small" onClick={onDone}>
                    Cancel
                </button>
                <button className="small primary" onClick={() => void save()}>
                    Save
                </button>
            </div>
        </div>
    );
}

function ItemRow({ item, run, repos }: { item: HomeItem; run: Run | undefined; repos: Repo[] }): ReactElement {
    const notify = useStore((s) => s.notify);
    const [editing, setEditing] = useState(false);
    const [busy, setBusy] = useState(false);
    const [picking, setPicking] = useState(false);

    const act = async (job: () => Promise<unknown>): Promise<void> => {
        try {
            await job();
        } catch (error) {
            notify(String(error));
        }
    };

    const open = async (repoId?: number): Promise<void> => {
        if (busy) return;
        if (item.kind === 'todo' && item.runId === null) return setEditing(true);
        if (repoId === undefined && item.runId === null && item.repoIds.length > 1) return setPicking(true);
        if (item.repoIds.length === 0 && item.runId === null) return setEditing(true);
        setPicking(false);
        setBusy(true);
        const stayed = viewAtStart();
        try {
            // Loader à étapes (reprise de session, création de l'onglet, brouillon…) : l'ouverture peut prendre du temps.
            const title = item.runId !== null ? `Resuming: ${item.title}` : `${KIND_LABEL[item.kind]}: ${item.title}`;
            const result = await withProgress(title, (opId) => api.openHomeItem(item.key, repoId, opId));
            const store = useStore.getState();
            if (result.action === 'run') {
                store.upsertRun(result.run);
                if (result.draft) store.setDraft(result.run.id, result.draft);
                // En arrière-plan : on n'y bascule que si l'utilisateur est resté sur l'accueil.
                if (stayed()) showRun(result.run.id);
                else store.notify(`${item.title}: ready`, { kind: 'success', action: { label: 'Open', run: () => showRun(result.run.id) } });
            } else if (result.action === 'issue' && stayed()) {
                store.setIssues({ selected: { repoId: result.repoId, number: result.number } });
                store.setPage('issues');
            }
        } catch {
            // l'erreur reste affichée dans le loader, avec l'étape qui a échoué
        } finally {
            setBusy(false);
        }
    };

    if (editing) return <ItemEditor item={item} repos={repos} onDone={() => setEditing(false)} />;

    const other = item.otherRepoId !== null ? repos.find((r) => r.id === item.otherRepoId) : undefined;
    const ref = item.prNumber !== null ? `PR #${item.prNumber}` : item.issueNumber !== null ? `#${item.issueNumber}` : null;
    const resumable = item.column === 'todo' && run === undefined && item.runId !== null;

    return (
        <div className={`home-item kind-${item.kind} ${item.stale ? 'stale' : ''} ${busy ? 'busy' : ''}`}>
            <button className="home-item-main" onClick={() => void open()} title={item.kind === 'todo' ? 'Edit' : `Open (${KIND_LABEL[item.kind]})`}>
                <span className="home-item-icon">
                    <Icon name={KIND_ICON[item.kind]} size={14} />
                </span>
                <span className="home-item-text">
                    <span className="home-item-title">{item.title}</span>
                    <span className="home-item-meta">
                        {run && <TabDot run={run} />}
                        <span>{item.review ? 'Review' : KIND_LABEL[item.kind]}</span>
                        {item.review && <span>by @{item.review.author}</span>}
                        {item.env && item.kind === 'investigation' && <span className={`home-env env-${item.env}`}>{item.env}</span>}
                        {item.repoIds.length > 0 && <span>{reposText(item.repoIds, repos)}</span>}
                        {ref && <span>{ref}</span>}
                        {item.review?.issues
                            .filter((i) => i.status)
                            .map((i) => (
                                <span key={`${i.otherRepo ?? ''}#${i.number}`} className="home-status" title={`${i.otherRepo ?? ''}#${i.number} ${i.title}`}>
                                    {i.otherRepo ?? ''}#{i.number} · {i.status}
                                </span>
                            ))}
                        {item.review?.requested && <span className="home-requested">review requested</span>}
                        {item.assigned && <span className="home-status">{item.assigned.status}</span>}
                        {item.draft && <span title={item.draft.slice(0, 400)}>✎ draft</span>}
                        {resumable && <span>tab closed · resume</span>}
                        <span className="home-ago">{ago(item.column === 'done' && item.doneAt ? item.doneAt : item.updatedAt)}</span>
                    </span>
                </span>
            </button>
            {item.status === 'analyzing' && <span className="home-badge">analyzing…</span>}
            {item.status === 'unclassified' && (
                <button className="home-badge warn" onClick={() => void act(() => api.classifyHomeItem(item.key))} title="The model could not classify the note">
                    unclassified · retry
                </button>
            )}
            {item.status === 'incomplete' && (
                <button className="home-badge warn" onClick={() => setEditing(true)} title="The repository, issue or PR is missing">
                    needs details
                </button>
            )}
            {other && (
                <button className="home-badge" onClick={() => void act(() => api.patchHomeItem(item.key, { acceptOtherRepo: true }))} title="The model thinks the note is about this repository">
                    in {repoLabel(other, false)}?
                </button>
            )}
            {picking && (
                <span className="home-pick">
                    {item.repoIds.map((id) => {
                        const repo = repos.find((r) => r.id === id);
                        return (
                            repo && (
                                <button key={id} className="small" onClick={() => void open(id)}>
                                    {repoLabel(repo, false)}
                                </button>
                            )
                        );
                    })}
                </span>
            )}
            <span className="home-item-actions">
                {(item.source === 'review' || item.source === 'assigned') && item.column !== 'done' && (
                    <button className="small" onClick={() => void act(() => api.patchHomeItem(item.key, { hidden: !item.hidden }))} title={item.hidden ? 'Show it again' : item.source === 'review' ? 'Hide this review (it only comes back if a review is requested from you again)' : 'Hide this issue'}>
                        {item.hidden ? '↺' : '✕'}
                    </button>
                )}
                {item.column === 'done' ? (
                    <button className="small" onClick={() => void act(() => api.patchHomeItem(item.key, { column: 'todo' }))} title="Reopen">
                        ↺
                    </button>
                ) : (
                    <button className="small" onClick={() => void act(() => api.patchHomeItem(item.key, { column: 'done' }))} title="Mark as done">
                        <Icon name="check" size={13} />
                    </button>
                )}
                <Menu icon="more" title="Actions" align="right" small>
                    {item.source === 'note' && <button onClick={() => setEditing(true)}>Edit…</button>}
                    {item.column !== 'doing' && item.column !== 'done' && <button onClick={() => void act(() => api.patchHomeItem(item.key, { column: 'doing' }))}>Move to in progress</button>}
                    {item.column === 'doing' && <button onClick={() => void act(() => api.patchHomeItem(item.key, { column: 'todo' }))}>Move back to to do</button>}
                    {(item.review ?? item.assigned) && (
                        <>
                            <MenuSeparator />
                            <a href={(item.review ?? item.assigned)?.url} target="_blank" rel="noreferrer" role="menuitem">
                                Open on GitHub
                            </a>
                            <button onClick={() => void act(() => api.patchHomeItem(item.key, { hidden: !item.hidden }))}>
                                {item.hidden ? 'Show it again' : item.review ? 'Hide this review' : 'Hide this issue'}
                            </button>
                        </>
                    )}
                    {item.source === 'note' && (
                        <>
                            <MenuSeparator />
                            <MenuLabel>Kind</MenuLabel>
                            {KINDS.filter((k) => k !== item.kind).map((k) => (
                                <button key={k} onClick={() => void act(() => api.patchHomeItem(item.key, { kind: k }))}>
                                    {KIND_LABEL[k]}
                                </button>
                            ))}
                            <MenuSeparator />
                            <button onClick={() => void act(() => api.classifyHomeItem(item.key))}>Reclassify with the model</button>
                            <button onClick={() => void act(() => api.deleteHomeItem(item.key))}>Delete the note</button>
                        </>
                    )}
                </Menu>
            </span>
        </div>
    );
}

/** Avancement d'un projet (issue parente), toutes colonnes confondues. */
interface ProjectProgress {
    repoId: number;
    number: number;
    title: string | null;
    todo: number;
    doing: number;
    done: number;
    queued: number;
    failed: number;
}

/** Projets de l'accueil, par `familyKey` : éléments de leurs sous-issues et sous-issues en file. */
function projects(items: HomeItem[], queue: BatchItem[]): Map<string, ProjectProgress> {
    const result = new Map<string, ProjectProgress>();
    const entry = (repoId: number, number: number, title: string | null): ProjectProgress => {
        const key = familyKey(repoId, number);
        const known = result.get(key) ?? { repoId, number, title, todo: 0, doing: 0, done: 0, queued: 0, failed: 0 };
        known.title ??= title;
        result.set(key, known);
        return known;
    };
    for (const item of items) if (item.parent) entry(item.parent.repoId, item.parent.number, item.parent.title)[item.column] += 1;
    for (const item of queue) if (item.parentIssue !== null) entry(item.repoId, item.parentIssue, item.parentTitle)[item.state === 'failed' ? 'failed' : 'queued'] += 1;
    return result;
}

/** Un projet n'a son en-tête que s'il regroupe au moins deux éléments (sinon : une ligne comme une autre). */
function projectOf(parent: { repoId: number; number: number } | null, all: Map<string, ProjectProgress>): ProjectProgress | undefined {
    if (!parent) return undefined;
    const project = all.get(familyKey(parent.repoId, parent.number));
    return project && project.todo + project.doing + project.done + project.queued + project.failed >= 2 ? project : undefined;
}

function openIssue(repoId: number, number: number): void {
    const store = useStore.getState();
    store.setIssues({ selected: { repoId, number } });
    store.setPage('issues');
}

/** Sous-issue d'un lot en file d'attente (ou en échec) : ce qu'elle attend ; un clic l'ouvre dans Issues. */
function QueuedRow({ item }: { item: BatchItem }): ReactElement {
    const failed = item.state === 'failed';
    return (
        <div className={`home-item queued ${failed ? 'failed' : ''}`}>
            <button className="home-item-main" onClick={() => openIssue(item.repoId, item.issueNumber)} title={`${item.detail}\nOpen the issue (start it now, or remove it from the queue)`}>
                <span className="home-item-icon">
                    <Icon name="clock" size={14} />
                </span>
                <span className="home-item-text">
                    <span className="home-item-title">{item.title.replace(/^#\d+\s*/, '')}</span>
                    <span className="home-item-meta">
                        <span>#{item.issueNumber}</span>
                        <span>{failed ? `launch failed · ${item.detail}` : `queued · ${item.detail.replace(/^waiting for /, 'waits for ')}`}</span>
                    </span>
                </span>
            </button>
        </div>
    );
}

/** En-tête repliable d'un projet dans une colonne : la parente, et l'avancement de tout le projet. */
function ProjectBlock({ project, foldKey, children }: { project: ProjectProgress; foldKey: string; children: ReactNode }): ReactElement {
    const folded = useUi((s) => s.collapsedFamilies.includes(foldKey));
    const toggleFamily = useUi((s) => s.toggleFamily);
    const counts = [
        project.todo > 0 && `${project.todo} to do`,
        project.doing > 0 && `${project.doing} in progress`,
        project.done > 0 && `${project.done} done`,
        project.queued > 0 && `${project.queued} queued`,
        project.failed > 0 && `${project.failed} failed`,
    ]
        .filter(Boolean)
        .join(' · ');
    return (
        <div className={`home-project ${folded ? 'folded' : ''}`}>
            <div className="home-project-head">
                <button className="icon-button" onClick={() => toggleFamily(foldKey)} aria-expanded={!folded} title={folded ? 'Show' : 'Hide'}>
                    <Icon name={folded ? 'chevronRight' : 'chevronDown'} size={12} />
                </button>
                <button className="home-project-title" onClick={() => openIssue(project.repoId, project.number)} title="Open the parent issue: its sub-issues and their progress">
                    <span className="mono">#{project.number}</span> {project.title ?? ''}
                </button>
                <span className="home-project-count" title="Across the whole page">
                    {counts}
                </span>
            </div>
            {!folded && <div className="home-project-body">{children}</div>}
        </div>
    );
}

type Entry = { kind: 'item'; item: HomeItem } | { kind: 'queued'; item: BatchItem };

/**
 * Lignes d'un groupe : celles d'un même projet (sous-issues d'une même parente) sous son en-tête, à
 * la place de la première d'entre elles ; les autres telles quelles.
 */
function Group({
    title,
    items,
    queued = [],
    runs,
    repos,
    all,
    collapsible = false,
    initiallyOpen = true,
}: {
    title: string;
    items: HomeItem[];
    queued?: BatchItem[];
    runs: Map<number, Run>;
    repos: Repo[];
    all: Map<string, ProjectProgress>;
    collapsible?: boolean;
    initiallyOpen?: boolean;
}): ReactElement | null {
    const [open, setOpen] = useState(initiallyOpen);
    const count = items.length + queued.length;
    if (count === 0) return null;

    const entries: Entry[] = [...items.map((item) => ({ kind: 'item' as const, item })), ...queued.map((item) => ({ kind: 'queued' as const, item }))];
    const projectOfEntry = (entry: Entry): ProjectProgress | undefined =>
        entry.kind === 'item' ? projectOf(entry.item.parent, all) : entry.item.parentIssue !== null ? projectOf({ repoId: entry.item.repoId, number: entry.item.parentIssue }, all) : undefined;
    const blocks: Array<{ project: ProjectProgress | undefined; entries: Entry[] }> = [];
    for (const entry of entries) {
        const project = projectOfEntry(entry);
        const block = project ? blocks.find((b) => b.project === project) : undefined;
        if (block) block.entries.push(entry);
        else blocks.push({ project, entries: [entry] });
    }
    const row = (entry: Entry): ReactElement =>
        entry.kind === 'item' ? (
            <ItemRow key={entry.item.key} item={entry.item} run={entry.item.runId !== null ? runs.get(entry.item.runId) : undefined} repos={repos} />
        ) : (
            <QueuedRow key={`queued:${entry.item.repoId}:${entry.item.issueNumber}`} item={entry.item} />
        );

    return (
        <section className="home-group">
            <h4>
                {collapsible ? (
                    <button className="home-group-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
                        {open ? '▾' : '▸'} {title} <span className="muted">{count}</span>
                    </button>
                ) : (
                    <>
                        {title} <span className="muted">{count}</span>
                    </>
                )}
            </h4>
            {open &&
                blocks.map((block, i) =>
                    block.project ? (
                        <ProjectBlock key={`project:${familyKey(block.project.repoId, block.project.number)}`} project={block.project} foldKey={`home:${title}:${familyKey(block.project.repoId, block.project.number)}`}>
                            {block.entries.map(row)}
                        </ProjectBlock>
                    ) : (
                        <Fragment key={`loose:${i}`}>{block.entries.map(row)}</Fragment>
                    ),
                )}
        </section>
    );
}

const recent = (a: HomeItem, b: HomeItem): number => b.updatedAt.localeCompare(a.updatedAt);

export function HomePage(): ReactElement {
    const items = useStore((s) => s.home);
    const setHome = useStore((s) => s.setHome);
    const notify = useStore((s) => s.notify);
    const connected = useStore((s) => s.connected);
    const allRepos = useStore((s) => s.repos);
    const openRuns = useStore((s) => s.runs);
    const queue = useStore((s) => s.batch);
    const repos = allRepos.filter((r) => r.enabled);
    const [showDone, setShowDone] = useState(false);
    const [showHidden, setShowHidden] = useState(false);
    const github = useStore((s) => s.homeGithub);
    const setGithub = useStore((s) => s.setHomeGithub);

    // Relevé GitHub (reviews à faire) : à l'ouverture de la page s'il date de plus de 5 min.
    useEffect(() => {
        if (!connected) return;
        api.refreshHome(GITHUB_MAX_AGE_MS)
            .then(setGithub)
            .catch((e: unknown) => notify(String(e), { key: 'home-github' }));
    }, [connected, setGithub, notify]);
    const chooseReviewRepos = (ids: number[]): void => {
        api.setReviewRepos(ids)
            .then((status) => {
                setGithub(status);
                // Un dépôt ajouté : ses reviews tout de suite.
                if (ids.some((id) => !(github?.repoIds ?? []).includes(id))) refresh();
            })
            .catch((e: unknown) => notify(String(e), { key: 'home-github' }));
    };
    const refresh = (): void => {
        api.refreshHome()
            .then(setGithub)
            .catch((e: unknown) => notify(String(e), { key: 'home-github' }));
    };

    // Chargement, et rechargement après une reconnexion (les messages `home` manqués).
    const [attempt, retry] = useRetry();
    useEffect(() => {
        if (!connected) return;
        api.home()
            .then(setHome)
            .catch((e: unknown) => notify(String(e), { action: retryAction(retry), key: 'home-load' }));
    }, [connected, setHome, notify, attempt, retry]);

    const runs = new Map(openRuns.map((r) => [r.id, r]));
    const everything = items ?? [];
    // Reviews masquées : hors des colonnes, listées à part sur demande.
    const hidden = everything.filter((i) => i.hidden && i.column !== 'done');
    const list = everything.filter((i) => !i.hidden);
    const all = projects(list, queue);
    const todo = list.filter((i) => i.column === 'todo');
    const doing = list.filter((i) => i.column === 'doing');
    const done = list.filter((i) => i.column === 'done').sort((a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? ''));
    const waiting = (i: HomeItem): boolean => i.runId !== null && runs.get(i.runId)?.state === 'waiting';
    // En cours : ceux qui attendent ma réponse d'abord, puis les plus récents.
    const active = doing.filter((i) => !i.stale).sort((a, b) => Number(waiting(b)) - Number(waiting(a)) || recent(a, b));

    return (
        <div className="page home-page">
            <div className="home-head">
                <h2>Home</h2>
                <span className="spacer" />
                {github?.errors.length ? (
                    <span className="home-github-error" title={github.errors.join('\n')}>
                        ⚠︎ {github.errors[0]}
                        {github.errors.length > 1 ? ` (+${github.errors.length - 1})` : ''}
                    </span>
                ) : null}
                <span className="muted home-github-at" title={github?.remaining != null ? `${github.remaining} GitHub API points left` : undefined}>
                    {github?.running ? 'Reading GitHub…' : github?.at ? `GitHub read ${ago(github.at)}${ago(github.at) === 'just now' ? '' : ' ago'}` : ''}
                </span>
                <ReviewRepos value={github?.repoIds ?? []} repos={repos} onChange={chooseReviewRepos} />
                <button className="small" onClick={refresh} disabled={github?.running || !github?.repoIds.length} title="Read the PRs to review and the assigned issues on GitHub again">
                    Refresh GitHub
                </button>
            </div>
            <NoteInput repos={repos} />
            {items === null ? (
                <p className="muted">Loading…</p>
            ) : (
                <div className={`home-columns ${showDone ? 'with-done' : ''}`}>
                    <div className="home-column">
                        <h3>To do</h3>
                        <Group title="Reviews to do" items={todo.filter((i) => i.source === 'review').sort(recent)} runs={runs} repos={repos} all={all} />
                        <Group title="Assigned to me, not started" items={todo.filter((i) => i.source === 'assigned').sort(recent)} runs={runs} repos={repos} all={all} />
                        {hidden.length > 0 && (
                            <button className="home-group-toggle home-hidden-toggle muted" onClick={() => setShowHidden(!showHidden)} aria-expanded={showHidden}>
                                {showHidden ? '▾' : '▸'} Show hidden ({hidden.length})
                            </button>
                        )}
                        {showHidden && <Group title="Hidden" items={hidden.sort(recent)} runs={runs} repos={repos} all={all} />}
                        <Group title="Notes" items={todo.filter((i) => i.source === 'note').sort(recent)} runs={runs} repos={repos} all={all} />
                        <Group title="Closed tabs, not finished" items={todo.filter((i) => i.source === 'run').sort(recent)} runs={runs} repos={repos} all={all} />
                        <Group title="Queued (batches)" items={[]} queued={queue} runs={runs} repos={repos} all={all} />
                        {todo.length === 0 && queue.length === 0 && <p className="muted home-empty">Nothing to do. Jot down an idea above.</p>}
                    </div>
                    <div className="home-column">
                        <h3>In progress</h3>
                        <Group title="Active" items={active} runs={runs} repos={repos} all={all} />
                        <Group title="Idle (over 3 days)" items={doing.filter((i) => i.stale).sort(recent)} runs={runs} repos={repos} all={all} collapsible initiallyOpen={false} />
                        {doing.length === 0 && <p className="muted home-empty">No chat in progress.</p>}
                    </div>
                    <div className={`home-column done ${showDone ? '' : 'collapsed'}`}>
                        <h3>
                            <button className="home-group-toggle" onClick={() => setShowDone(!showDone)} aria-expanded={showDone} title="Finished in the last 7 days">
                                {showDone ? '▾' : '▸'} Done <span className="muted">{done.length}</span>
                            </button>
                        </h3>
                        {showDone && <Group title="Last 7 days" items={done} runs={runs} repos={repos} all={all} />}
                    </div>
                </div>
            )}
        </div>
    );
}
