import '../../styles/lists.css';
import type { ReactElement, RefObject } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { ResizablePane } from '../ResizeHandle';
import { useStore } from '../../store';
import { GitMenu } from '../MergeIntegration';
import { Icon } from '../Icon';
import { Menu } from '../Menu';
import { OpenMenu } from '../OpenMenu';
import { busyIn, implementKey, revealRun, viewAtStart, withProgress } from '../Progress';
import { stateDot } from '../Tabs';
import { ViewSwitch, type ViewOption } from '../ViewSwitch';
import { BrunoButton } from '../BrunoButton';
import { CleanupButton } from '../CleanupDialog';
import { BatchDialog } from './BatchDialog';
import { ExistingBranchDialog, openBranchChat } from './ExistingBranch';
import { IssueBody, labelStyle, timeAgo } from './IssueBody';
import type { BatchItem, ExistingBranch, Issue, IssueFilter, IssueState, Repo, Run } from '../../../../shared/protocol';
import { isImplementation } from '../../../../shared/protocol';
import { useUi } from '../../ui';
import { openNewIntent } from '../NewIntentDialog';

interface StatusGroup {
    key: string;
    name: string | null;
    order: number;
    issues: Issue[];
}

/** Regroupe par statut de projet, les plus avancés d'abord (Review, Test, Doing… Backlog) ; les issues sans statut en dernier. */
function groupByStatus(issues: Issue[]): StatusGroup[] {
    const groups = new Map<string, StatusGroup>();
    for (const issue of issues) {
        const key = issue.status ? `${issue.status.project}/${issue.status.name}` : '';
        let group = groups.get(key);
        if (!group) {
            // Ordre inversé des colonnes du projet ; « sans statut » (-∞) reste tout en bas.
            group = { key, name: issue.status?.name ?? null, order: issue.status?.order ?? Number.NEGATIVE_INFINITY, issues: [] };
            groups.set(key, group);
        }
        group.issues.push(issue);
    }
    return [...groups.values()].sort((a, b) => b.order - a.order);
}

const FILTERS: Array<ViewOption<IssueFilter>> = [
    { value: 'assigned', label: 'Assigned', title: 'Assigned to me' },
    { value: 'created', label: 'Created', title: 'Created by me' },
    { value: 'all', label: 'All', title: 'All issues in the repositories' },
];
const STATES: Array<ViewOption<IssueState>> = [
    { value: 'open', label: 'Open' },
    { value: 'closed', label: 'Closed' },
    { value: 'all', label: 'All', title: 'Open and closed' },
];

/* ---------------------------------------------------------------------------------------------
   Morceaux communs aux pages Issues et Pull requests
   --------------------------------------------------------------------------------------------- */

/** Une ligne (issue, PR) correspond à la recherche si chaque mot apparaît dans l'un de ses textes. */
export function matchesQuery(query: string, texts: Array<string | null | undefined>): boolean {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return true;
    const haystack = texts.filter(Boolean).join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
}

/** Un champ de saisie a le focus : pas de raccourci d'une lettre. Une case à cocher n'en est pas un. */
function typing(el: HTMLElement): boolean {
    if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
    return el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset'].includes((el as HTMLInputElement).type);
}

export interface ListKeys {
    /** Sélection suivante (1) ou précédente (-1). */
    move: (step: 1 | -1) => void;
    /** Action principale de l'élément sélectionné. */
    primary: () => void;
    /** Ferme le détail. */
    close: () => void;
    /** Coche / décoche l'élément sélectionné (issues). */
    toggle?: () => void;
    /** Id DOM de la ligne sélectionnée, pour la faire défiler dans la vue. */
    activeId: string | undefined;
}

/**
 * Navigation au clavier d'une liste avec un panneau de détail : j / ↓ et k / ↑ changent la
 * sélection, Entrée lance l'action principale, Échap ferme le détail, x coche la ligne, / va à la
 * recherche. Seulement quand le focus est dans la page (ou nulle part), hors des champs, sans
 * modificateur et sans fenêtre modale ouverte. ↑ / ↓ restent au défilement dans le détail.
 */
export function useListKeys(page: RefObject<HTMLElement | null>, list: RefObject<HTMLElement | null>, search: RefObject<HTMLInputElement | null>, keys: ListKeys): void {
    const latest = useRef(keys);
    latest.current = keys;

    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
            const root = page.current;
            const target = e.target instanceof HTMLElement ? e.target : null;
            if (!root || !target || typing(target)) return;
            if (target !== document.body && !root.contains(target)) return;
            // Les pages sont dans le volet principal : si un autre volet a le focus, ses touches sont à lui.
            if (useUi.getState().focusedPane !== 0) return;
            // Fenêtre, palette ou chargement par-dessus : les touches sont à eux.
            if (document.querySelector('[aria-modal="true"], [role="dialog"], [role="alertdialog"]')) return;
            const k = latest.current;
            // `/` demande Maj sur un clavier AZERTY : seul raccourci qui l'accepte.
            if (e.key === '/') {
                e.preventDefault();
                search.current?.focus();
                return;
            }
            if (e.shiftKey) return;
            const inDetail = target.closest('.issues-detail') !== null;
            // Entrée ne vaut que dans la liste : pas après un clic dans le texte du détail.
            const onList = target === list.current || target.closest('[role="option"]') !== null;
            const step = e.key === 'j' || (e.key === 'ArrowDown' && !inDetail) ? 1 : e.key === 'k' || (e.key === 'ArrowUp' && !inDetail) ? -1 : 0;
            if (step !== 0) {
                e.preventDefault();
                k.move(step);
                // Sans focus, la liste le prend : Entrée enchaîne sur l'action principale.
                if (target === document.body) list.current?.focus({ preventScroll: true });
            } else if (e.key === 'Enter' && onList) {
                e.preventDefault();
                k.primary();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                k.close();
                list.current?.focus({ preventScroll: true });
            } else if (e.key === 'x' && k.toggle) {
                e.preventDefault();
                k.toggle();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [page, list, search]);

    // La ligne sélectionnée défile dans la vue, une fois par sélection (et dès qu'elle est rendue).
    const scrolled = useRef<string | undefined>(undefined);
    useEffect(() => {
        const id = keys.activeId;
        if (!id) {
            scrolled.current = undefined;
            return;
        }
        if (scrolled.current === id) return;
        const row = document.getElementById(id);
        if (!row) return;
        row.scrollIntoView({ block: 'nearest' });
        scrolled.current = id;
    });
}

/** Recherche locale dans la liste chargée. ↓ ou Entrée passent à la liste ; Échap vide puis sort. */
export function SearchField({ value, onChange, inputRef, onLeave, label }: { value: string; onChange: (value: string) => void; inputRef: RefObject<HTMLInputElement | null>; onLeave: () => void; label: string }): ReactElement {
    return (
        <span className="list-search">
            <Icon name="search" size={14} />
            <input
                ref={inputRef}
                type="search"
                value={value}
                placeholder="Filter…"
                aria-label={label}
                title={`${label} (shortcut /). Only searches what is loaded.`}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Escape' && value) {
                        e.preventDefault();
                        onChange('');
                    } else if (e.key === 'Escape' || e.key === 'Enter' || e.key === 'ArrowDown') {
                        e.preventDefault();
                        onLeave();
                    }
                }}
            />
        </span>
    );
}

export function RefreshButton({ loading, onClick }: { loading: boolean; onClick: () => void }): ReactElement {
    return (
        <button className={`icon-button list-refresh ${loading ? 'loading' : ''}`} onClick={onClick} disabled={loading} title={loading ? 'Loading…' : 'Reload from GitHub'} aria-label="Reload from GitHub">
            <Icon name="refresh" size={15} />
        </button>
    );
}

/** Barre du détail : dépôt, lien GitHub, fermeture (Échap). */
export function DetailBar({ repo, url, onClose }: { repo: Repo | undefined; url: string | undefined; onClose: () => void }): ReactElement {
    return (
        <div className="issues-detail-bar">
            <span className="muted mono">{repo ? `${repo.owner}/${repo.name}` : ''}</span>
            <span className="spacer" />
            {url && (
                <a className="icon-button" href={url} target="_blank" rel="noreferrer" title="Open on GitHub" aria-label="Open on GitHub">
                    <Icon name="external" size={14} />
                </a>
            )}
            <button className="icon-button" onClick={onClose} title="Close details (Esc)" aria-label="Close details">
                <Icon name="x" size={14} />
            </button>
        </div>
    );
}

/** Pas de worktree : le menu « Ouvrir » reste à sa place, désactivé, pour dire ce qui le crée. */
export function NoWorktreeMenu({ hint }: { hint: string }): ReactElement {
    return (
        <Menu label="Open" icon="external" title={`No worktree yet: ${hint}`} disabled>
            {null}
        </Menu>
    );
}

/* --------------------------------------------------------------------------------------------- */

const rowId = (repoId: number, number: number): string => `issue-row-${repoId}-${number}`;

function IssueRow({ issue, repoId, run, waiting, selected, checked, onCheck, onClick }: { issue: Issue; repoId: number; run: Run | undefined; waiting: BatchItem | undefined; selected: boolean; checked: boolean; onCheck: (checked: boolean) => void; onClick: () => void }): ReactElement {
    return (
        <div id={rowId(repoId, issue.number)} role="option" aria-selected={selected} className={`issue-line ${selected ? 'selected' : ''} ${checked ? 'checked' : ''}`}>
            <input
                type="checkbox"
                className="issue-check"
                tabIndex={-1}
                checked={checked}
                onChange={(e) => onCheck(e.target.checked)}
                aria-label={`Check issue #${issue.number}`}
                title="Select to implement several issues at once (x on the keyboard)"
            />
            <div className="issue-row" onClick={onClick}>
                <span className={`badge ${issue.state === 'OPEN' ? 'open' : 'closed'}`} title={issue.state === 'OPEN' ? 'open' : 'closed'} />
                <span className="issue-row-number">#{issue.number}</span>
                <span className="issue-row-title">
                    {waiting && (
                        <span className={`batch-tag ${waiting.state}`} title={waiting.detail}>
                            {waiting.state === 'waiting' ? `◷ ${waiting.detail}` : '✗ launch failed'}
                        </span>
                    )}
                    {issue.title}
                    {issue.parent !== null && <span className="muted"> ↳ #{issue.parent}</span>}
                    {issue.subIssues.length > 0 && (
                        <span className="muted">
                            {' '}
                            · {issue.subIssues.filter((s) => s.state === 'CLOSED').length}/{issue.subIssues.length} sub-issues
                        </span>
                    )}
                </span>
                <span className="issue-row-labels">
                    {issue.labels.slice(0, 4).map((label) => (
                        <span key={label.name} className="label" style={labelStyle(label.color)}>
                            {label.name}
                        </span>
                    ))}
                </span>
                <span className="issue-row-local">
                    {run && (
                        <span title={`tab ${run.state}${run.prUrl ? ' · PR open' : ''}`}>
                            {stateDot(run.state)}
                            {run.prUrl ? ' PR' : ''}
                        </span>
                    )}
                </span>
                <span className="muted issue-row-time">{timeAgo(issue.updatedAt)}</span>
            </div>
        </div>
    );
}

/** Issue d'un lot en attente de ses dépendances (ou en échec) : la lancer sans attendre, ou la retirer. */
function WaitingBlock({ item, busy, onStart }: { item: BatchItem | undefined; busy: boolean; onStart: () => void }): ReactElement | null {
    const notify = useStore((s) => s.notify);
    if (!item) return null;
    const waiting = item.state === 'waiting';
    return (
        <div className={`batch-waiting ${item.state}`}>
            <span>{waiting ? `◷ Batch: ${item.detail}` : `✗ Launch failed: ${item.detail}`}</span>
            <button className="small" disabled={busy} onClick={onStart} title="Start without waiting (stacked on the dependencies that already have a PR)">
                {waiting ? 'Start now' : 'Restart'}
            </button>
            <button className="small" onClick={() => void api.cancelBatchItem(item.repoId, item.issueNumber).catch((e: unknown) => notify(String(e)))} title="Remove from the batch">
                Remove
            </button>
        </div>
    );
}

export function IssuesPage(): ReactElement {
    // Filtrer hors du sélecteur : un sélecteur zustand qui renvoie un nouveau tableau boucle à l'infini.
    const allRepos = useStore((s) => s.repos);
    const repos = useMemo(() => allRepos.filter((r) => r.enabled && r.host === 'github.com'), [allRepos]);
    const runs = useStore((s) => s.runs);
    const issues = useStore((s) => s.issues);
    const setIssues = useStore((s) => s.setIssues);
    const upsertRun = useStore((s) => s.upsertRun);
    const setActive = useStore((s) => s.setActive);
    const setDraft = useStore((s) => s.setDraft);
    const setPage = useStore((s) => s.setPage);
    const notify = useStore((s) => s.notify);
    const [planMode, setPlanMode] = useState(false);
    const [busy, setBusy] = useState(false);
    const [loadingMore, setLoadingMore] = useState<number | null>(null);
    const [batchOpen, setBatchOpen] = useState(false);
    const [query, setQuery] = useState('');
    const batch = useStore((s) => s.batch);
    const operations = useStore((s) => s.operations);
    const checked = issues.checked;
    const pageRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);

    const load = useCallback(
        async (refresh = false): Promise<void> => {
            setIssues({ loading: true });
            try {
                const byRepo = await api.issues({ ...(issues.repoId !== null ? { repoId: issues.repoId } : {}), filter: issues.filter, state: issues.state, refresh });
                setIssues({ byRepo, loading: false });
            } catch (error) {
                notify(String(error));
                setIssues({ loading: false });
            }
        },
        [issues.repoId, issues.filter, issues.state, setIssues, notify],
    );

    useEffect(() => {
        void load();
    }, [load]);

    const loadMore = async (repoId: number): Promise<void> => {
        setLoadingMore(repoId);
        try {
            const [entry] = await api.issues({ repoId, filter: issues.filter, state: issues.state, more: true });
            if (entry) setIssues({ byRepo: useStore.getState().issues.byRepo.map((e) => (e.repoId === repoId ? entry : e)) });
        } catch (error) {
            notify(String(error));
        } finally {
            setLoadingMore(null);
        }
    };

    const implementRun = (repoId: number, number: number): Run | undefined => runs.find((r) => r.repoId === repoId && r.issueNumber === number && isImplementation(r));

    const chat = async (repoId: number, number: number): Promise<void> => {
        setBusy(true);
        try {
            const { run, draft } = await api.issueChat(repoId, number);
            upsertRun(run);
            setDraft(run.id, draft);
            setActive(run.id);
        } catch (error) {
            notify(String(error));
        } finally {
            setBusy(false);
        }
    };

    /**
     * Une branche déjà travaillée est signalée d'abord ; `force` relance l'implémentation dessus. Le
     * lancement se fait en arrière-plan (dock en bas à gauche) : on reste libre d'aller ailleurs.
     */
    const implement = async (repoId: number, number: number, force = false): Promise<void> => {
        if (!force) {
            setBusy(true);
            try {
                const { branch } = await api.existingBranch(repoId, number);
                if (branch) {
                    setExisting({ repoId, number, branch });
                    return;
                }
            } catch (error) {
                notify(String(error));
                return;
            } finally {
                setBusy(false);
            }
        }
        const stayed = viewAtStart();
        try {
            const run = await withProgress(`Implementing issue #${number}`, (opId) => api.implement(repoId, number, planMode, opId), { keys: [implementKey(repoId, number)] });
            revealRun(run, stayed, `Issue #${number}`);
        } catch {
            // L'erreur est restée affichée dans le dock.
        }
    };

    const [existing, setExisting] = useState<{ repoId: number; number: number; branch: ExistingBranch } | null>(null);

    const waitingItem = (repoId: number, number: number): BatchItem | undefined => batch.find((b) => b.repoId === repoId && b.issueNumber === number);

    /** Coche/décoche une issue ; la sélection reste dans un seul dépôt (un lot = un dépôt). */
    const check = (repoId: number, numbers: number[], on: boolean): void => {
        const current = checked?.repoId === repoId ? checked.numbers : [];
        if (on && checked && checked.repoId !== repoId && checked.numbers.length > 0) notify('Selection reset: a batch covers a single repository.');
        const next = on ? [...new Set([...current, ...numbers])] : current.filter((n) => !numbers.includes(n));
        setIssues({ checked: next.length ? { repoId, numbers: next } : null });
    };

    const startWaiting = async (repoId: number, number: number): Promise<void> => {
        const stayed = viewAtStart();
        try {
            const run = await withProgress(`Starting issue #${number} now`, () => api.startBatchItem(repoId, number), { keys: [implementKey(repoId, number)] });
            revealRun(run, stayed, `Issue #${number}`);
        } catch {
            // L'erreur reste affichée dans le dock.
        }
    };

    const selected = issues.selected;
    const repoById = useMemo(() => new Map(repos.map((r) => [r.id, r])), [repos]);

    // Ce qui est affiché, dans l'ordre de l'écran : sert au rendu et à la navigation au clavier.
    const sections = useMemo(
        () =>
            issues.byRepo.flatMap((entry) => {
                const repo = repoById.get(entry.repoId);
                if (!repo) return [];
                const shown = query.trim() ? entry.issues.filter((i) => matchesQuery(query, [`#${i.number}`, i.title, i.author, i.status?.name, ...i.assignees, ...i.labels.map((l) => l.name)])) : entry.issues;
                // Une recherche masque les dépôts où rien ne correspond.
                if (query.trim() && shown.length === 0 && !entry.error) return [];
                return [{ entry, repo, shown, groups: groupByStatus(shown) }];
            }),
        [issues.byRepo, repoById, query],
    );
    const order = useMemo(() => sections.flatMap(({ repo, groups }) => groups.flatMap((g) => g.issues.map((i) => ({ repoId: repo.id, number: i.number })))), [sections]);
    const selectedIndex = selected ? order.findIndex((o) => o.repoId === selected.repoId && o.number === selected.number) : -1;

    useListKeys(pageRef, listRef, searchRef, {
        activeId: selected && selectedIndex !== -1 ? rowId(selected.repoId, selected.number) : undefined,
        move: (step) => {
            if (order.length === 0) return;
            const next = selectedIndex === -1 ? (step === 1 ? 0 : order.length - 1) : Math.min(order.length - 1, Math.max(0, selectedIndex + step));
            const target = order[next];
            if (target && next !== selectedIndex) setIssues({ selected: target });
        },
        // Entrée ne lance rien d'office (une implémentation démarre une session Claude) : elle met le
        // focus sur l'action principale du détail, qu'une seconde Entrée déclenche.
        primary: () => pageRef.current?.querySelector<HTMLButtonElement>('.issues-detail button.primary:not(:disabled)')?.focus(),
        close: () => setIssues({ selected: null }),
        toggle: () => {
            if (!selected || selectedIndex === -1) return;
            const on = checked?.repoId === selected.repoId && checked.numbers.includes(selected.number);
            check(selected.repoId, [selected.number], !on);
        },
    });

    const selectedRepo = selected ? repoById.get(selected.repoId) : undefined;

    return (
        <div className="issues-page" ref={pageRef}>
            <div className="issues-toolbar list-toolbar">
                <select value={issues.repoId ?? ''} onChange={(e) => setIssues({ repoId: e.target.value ? Number(e.target.value) : null, selected: null })} aria-label="Repository" title="Repository">
                    <option value="">All repositories</option>
                    {repos.map((repo) => (
                        <option key={repo.id} value={repo.id}>
                            {repo.owner}/{repo.name}
                        </option>
                    ))}
                </select>
                <ViewSwitch<IssueFilter> label="Issues" value={issues.filter} onChange={(filter) => setIssues({ filter })} options={FILTERS} />
                <ViewSwitch<IssueState> label="State" value={issues.state} onChange={(state) => setIssues({ state })} options={STATES} />
                <SearchField value={query} onChange={setQuery} inputRef={searchRef} onLeave={() => listRef.current?.focus()} label="Filter issues" />
                <RefreshButton loading={issues.loading} onClick={() => void load(true)} />
                <span className="spacer" />
                {checked && (
                    <div className="batch-bar">
                        <span>
                            {checked.numbers.length} issue{checked.numbers.length !== 1 ? 's' : ''} checked
                            <span className="muted"> · {repoById.get(checked.repoId)?.name ?? ''}</span>
                        </span>
                        <button className="primary small" onClick={() => setBatchOpen(true)} title="Review the dependencies, then start the implementations in parallel">
                            Implement…
                        </button>
                        <button className="icon-button" onClick={() => setIssues({ checked: null })} title="Clear the selection" aria-label="Clear the selection">
                            <Icon name="x" size={14} />
                        </button>
                    </div>
                )}
                {repos.length === 0 && (
                    <button className="link" onClick={() => setPage('repos')}>
                        No active GitHub repository: add one
                    </button>
                )}
            </div>
            <div className="issues-body">
                <div
                    className="issues-list"
                    ref={listRef}
                    role="listbox"
                    tabIndex={0}
                    aria-label="Issues: j / k to navigate, Enter to implement, x to check"
                    aria-activedescendant={selected && selectedIndex !== -1 ? rowId(selected.repoId, selected.number) : undefined}
                    aria-busy={issues.loading}
                >
                    {sections.map(({ entry, repo, shown, groups }) => (
                        <div key={entry.repoId} className="issues-group" role="group" aria-label={`${repo.owner}/${repo.name}`}>
                            <div className="issues-group-head">
                                <span>
                                    {repo.owner}/{repo.name}
                                </span>
                                <span className="muted">{shown.length === entry.issues.length ? entry.issues.length : `${shown.length} / ${entry.issues.length}`}</span>
                                {entry.error && (
                                    <span className="error" title={entry.error}>
                                        GitHub error
                                        <button className="small error-inline-retry" onClick={() => void load(true)}>
                                            Retry
                                        </button>
                                    </span>
                                )}
                                <span className="spacer" />
                                <CleanupButton repo={repo} />
                            </div>
                            {groups.map((group) => (
                                <div key={group.key} className="issues-status">
                                    {group.name !== null ? (
                                        <div className="issues-status-head">
                                            <span>{group.name}</span>
                                            <span className="muted">{group.issues.length}</span>
                                        </div>
                                    ) : (
                                        // Pas de sous-titre quand aucune issue du dépôt n'a de statut.
                                        shown.some((i) => i.status !== null) && (
                                            <div className="issues-status-head">
                                                <span className="muted">No status</span>
                                                <span className="muted">{group.issues.length}</span>
                                            </div>
                                        )
                                    )}
                                    {group.issues.map((issue) => (
                                        <IssueRow
                                            key={issue.number}
                                            issue={issue}
                                            repoId={repo.id}
                                            run={implementRun(repo.id, issue.number)}
                                            waiting={waitingItem(repo.id, issue.number)}
                                            selected={selected?.repoId === repo.id && selected.number === issue.number}
                                            checked={checked?.repoId === repo.id && checked.numbers.includes(issue.number)}
                                            onCheck={(on) => check(repo.id, [issue.number], on)}
                                            onClick={() => setIssues({ selected: { repoId: repo.id, number: issue.number } })}
                                        />
                                    ))}
                                </div>
                            ))}
                            {entry.issues.length === 0 && !entry.error && <div className="muted pad">no issues</div>}
                            {entry.nextCursor && (
                                <div className="issues-more">
                                    <button className="issues-more-button" disabled={loadingMore === entry.repoId} onClick={() => void loadMore(entry.repoId)}>
                                        {loadingMore === entry.repoId ? 'Loading…' : 'Load more ↓'}
                                    </button>
                                    <span className="muted">{entry.issues.length} issues loaded</span>
                                </div>
                            )}
                        </div>
                    ))}
                    {sections.length === 0 && !issues.loading && <div className="muted list-empty">{query.trim() && issues.byRepo.length > 0 ? `No loaded issue matches “${query.trim()}”.` : 'Nothing to show.'}</div>}
                </div>
                {selected && (
                    <ResizablePane sizeKey="issues-detail" className="issues-detail">
                        <DetailBar repo={selectedRepo} url={selectedRepo ? `https://github.com/${selectedRepo.owner}/${selectedRepo.name}/issues/${selected.number}` : undefined} onClose={() => setIssues({ selected: null })} />
                        <IssueBody
                            repoId={selected.repoId}
                            number={selected.number}
                            onSelect={(number) => setIssues({ selected: { repoId: selected.repoId, number } })}
                            actions={({ issue, worktree }) => {
                                const run = implementRun(selected.repoId, issue.number);
                                // Les sous-issues d'autres dépôts se lancent à la main, dans leur dépôt.
                                const openSubs = issue.subIssues.filter((sub) => sub.state === 'OPEN' && !sub.otherRepo).map((sub) => sub.number);
                                const elsewhere = issue.subIssues.filter((sub) => sub.state === 'OPEN' && sub.otherRepo).length;
                                const what = `the branch of issue #${issue.number}`;
                                const hasBranch = Boolean(worktree?.branch) || issue.linkedBranches.length > 0 || issue.pullRequests.some((pr) => pr.state === 'OPEN') || run !== undefined;
                                // Lancement en cours en arrière-plan (seul, ou dans un lot) : on ne le relance pas.
                                const launching = busyIn(operations, [implementKey(selected.repoId, issue.number)]);
                                const subsLaunching = openSubs.length > 0 && busyIn(operations, openSubs.map((n) => implementKey(selected.repoId, n)));
                                return (
                                    <>
                                        <WaitingBlock item={waitingItem(selected.repoId, issue.number)} busy={busy || launching} onStart={() => void startWaiting(selected.repoId, issue.number)} />
                                        <button
                                            className="primary"
                                            disabled={busy || launching}
                                            onClick={() => void implement(selected.repoId, issue.number)}
                                            title={launching ? 'Being started: follow it in the bottom left' : `${run ? 'Go back to the implementation tab' : 'Linked branch, worktree, and a Claude session that implements it'} (Enter from the list, then Enter)`}
                                        >
                                            {launching ? (
                                                <>
                                                    <span className="spinner small" /> Starting…
                                                </>
                                            ) : run ? (
                                                'Reopen the implementation'
                                            ) : (
                                                'Implement'
                                            )}
                                        </button>
                                        {!run && (
                                            <label className="muted check" title="Claude proposes a plan before changing the code">
                                                <input type="checkbox" checked={planMode} onChange={(e) => setPlanMode(e.target.checked)} /> plan first
                                            </label>
                                        )}
                                        <button disabled={busy} onClick={() => void chat(selected.repoId, issue.number)} title="A chat in the main checkout, with the issue as a prompt draft">
                                            Chat
                                        </button>
                                        <button disabled={busy} onClick={() => openNewIntent({ intent: 'investigation', repoId: selected.repoId, issueNumber: issue.number })} title="Investigate a problem related to the issue (prod or prelive), read-only, in its worktree if there is one; the report is posted on the issue">
                                            Investigate
                                        </button>
                                        {openSubs.length > 0 && (
                                            <button
                                                disabled={busy || subsLaunching}
                                                onClick={() => {
                                                    setIssues({ checked: { repoId: selected.repoId, numbers: openSubs } });
                                                    setBatchOpen(true);
                                                }}
                                                title={`Checks the open sub-issues and opens the batch launch (dependencies, stacked PRs)${elsewhere ? `. ${elsewhere} other${elsewhere !== 1 ? 's are' : ' is'} in other repositories: start them by hand, from their repository` : ''}`}
                                            >
                                                {subsLaunching ? 'Sub-issues being started…' : `Implement sub-issues (${openSubs.length})…`}
                                            </button>
                                        )}
                                        <span className="spacer" />
                                        {hasBranch && (
                                            <GitMenu
                                                repoId={selected.repoId}
                                                what={what}
                                                mergeBase={() => api.mergeBaseFor(selected.repoId, { issueNumber: issue.number })}
                                                mergeIntegration={() => api.mergeIntegrationFor(selected.repoId, { issueNumber: issue.number })}
                                                {...(run ? { runId: run.id } : {})}
                                            />
                                        )}
                                        {worktree ? (
                                            <OpenMenu path={worktree.path}>
                                                <BrunoButton repoId={selected.repoId} path={worktree.path} />
                                            </OpenMenu>
                                        ) : (
                                            <NoWorktreeMenu hint="“Implement” creates it" />
                                        )}
                                    </>
                                );
                            }}
                        />
                    </ResizablePane>
                )}
            </div>
            {existing && (
                <ExistingBranchDialog
                    number={existing.number}
                    branch={existing.branch}
                    onClose={() => setExisting(null)}
                    onImplement={() => {
                        setExisting(null);
                        void implement(existing.repoId, existing.number, true);
                    }}
                    onChat={() => {
                        setExisting(null);
                        void openBranchChat(existing.repoId, existing.number).catch(() => undefined);
                    }}
                />
            )}
            {batchOpen && checked && (
                <BatchDialog
                    repoId={checked.repoId}
                    numbers={checked.numbers}
                    onAdd={(number) => check(checked.repoId, [number], true)}
                    onOpenParent={(_parent, subs) => setIssues({ checked: { repoId: checked.repoId, numbers: subs } })}
                    onClose={() => setBatchOpen(false)}
                />
            )}
        </div>
    );
}
