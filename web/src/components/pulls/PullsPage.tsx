import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { ResizablePane } from '../ResizeHandle';
import { useStore } from '../../store';
import { BrunoButton } from '../BrunoButton';
import { GitMenu } from '../MergeIntegration';
import { Menu, MenuLabel } from '../Menu';
import { OpenMenu } from '../OpenMenu';
import { revealRun, useBusy, viewAtStart, withProgress } from '../Progress';
import { ReviewSkillSelect } from './ReviewSkillSelect';
import { stateDot } from '../Tabs';
import { ViewSwitch, type ViewOption } from '../ViewSwitch';
import { timeAgo } from '../issues/IssueBody';
import { DetailBar, NoWorktreeMenu, RefreshButton, SearchField, matchesQuery, useListKeys } from '../issues/IssuesPage';
import { ChecksDot, PullInfo, decisionLabel } from './PullInfo';
import { openNewIntent } from '../NewIntentDialog';
import type { PullDetailResponse, PullFilter, PullSummary, Run } from '../../../../shared/protocol';
import { isImplementation } from '../../../../shared/protocol';
import { ErrorBox, useRetry } from '../ErrorBox';

const FILTERS: Array<ViewOption<PullFilter>> = [
    { value: 'review', label: 'To review', title: 'Review requested' },
    { value: 'mine', label: 'Mine' },
    { value: 'all', label: 'All', title: 'All open PRs' },
];

const rowId = (repoId: number, number: number): string => `pull-row-${repoId}-${number}`;

function PullRow({ pull, repoId, run, selected, onClick }: { pull: PullSummary; repoId: number; run: Run | undefined; selected: boolean; onClick: () => void }): ReactElement {
    const decision = decisionLabel(pull.reviewDecision);
    return (
        <div id={rowId(repoId, pull.number)} role="option" aria-selected={selected} className={`issue-line pull-line ${selected ? 'selected' : ''}`}>
            <div className="issue-row" onClick={onClick}>
                <span>
                    <ChecksDot state={pull.checks} />
                </span>
                <span className="issue-row-number">#{pull.number}</span>
                <span className="issue-row-title">
                    {pull.isDraft && <span className="muted">[draft] </span>}
                    {pull.title}
                    <span className="muted"> · @{pull.author}</span>
                </span>
                <span className="muted pull-row-meta">
                    {decision ?? ''} <span className="add-count">+{pull.additions}</span> <span className="del-count">−{pull.deletions}</span>
                </span>
                <span className="issue-row-local">{run && <span title={`tab ${run.state}`}>{stateDot(run.state)}</span>}</span>
                <span className="muted issue-row-time">{timeAgo(pull.updatedAt)}</span>
            </div>
        </div>
    );
}

/**
 * Ouvre l'onglet de la PR (session), avec ou sans review par le skill du profil. Sans `worktree`, la
 * session tourne dans le checkout principal en lecture seule (ou dans le worktree de la branche s'il existe déjà).
 */
function useOpenPull(): { busy: boolean; open: (repoId: number, number: number, review: boolean, worktree?: boolean) => Promise<void> } {
    // En arrière-plan (dock en bas à gauche) : seul le bouton de cette PR est grisé (voir `pullKey`).
    const open = async (repoId: number, number: number, review: boolean, worktree = false): Promise<void> => {
        const stayed = viewAtStart();
        try {
            const run = await withProgress(review ? `Reviewing PR #${number}` : `Opening PR #${number}`, (opId) => api.openPull(repoId, number, review, opId, worktree), { keys: [pullKey(repoId, number)] });
            revealRun(run, stayed, `PR #${number}`);
        } catch {
            // L'erreur reste affichée dans le dock.
        }
    };
    return { busy: false, open };
}

const pullKey = (repoId: number, number: number): string => `pull:${repoId}:${number}`;

function PullDetailPane({ repoId, number, live, busy: pageBusy, onOpen }: { repoId: number; number: number; live: Run | undefined; busy: boolean; onOpen: (review: boolean, worktree?: boolean) => void }): ReactElement {
    const busy = useBusy(pullKey(repoId, number)) || pageBusy;
    const [detail, setDetail] = useState<PullDetailResponse | undefined>();
    const [error, setError] = useState<string | undefined>();
    const [attempt, retry] = useRetry();

    useEffect(() => {
        // Navigation rapide au clavier : seule la dernière PR demandée s'affiche.
        let current = true;
        setDetail(undefined);
        setError(undefined);
        api.pull(repoId, number)
            .then((d) => current && setDetail(d))
            .catch((e: unknown) => current && setError(String(e)));
        return () => {
            current = false;
        };
    }, [repoId, number, attempt]);

    if (error) return <ErrorBox error={error} onRetry={retry} />;
    if (!detail) return <div className="muted pad">loading PR #{number}…</div>;
    const archived = detail.runs.filter((r) => r.archived && r.type === 'pr');
    const { pull, worktree } = detail;

    // Sans worktree par défaut (lecture du diff, review) ; celui de la branche sert s'il existe déjà.
    const where = worktree ? 'in the existing worktree of the branch' : 'without a worktree (read-only, in the main checkout)';
    const reviewButton = (primary: boolean): ReactElement => (
        <button className={primary ? 'primary' : ''} disabled={busy} onClick={() => onOpen(true)} title={`A Claude session ${where} and a review by the profile's skill (nothing is published)${primary ? ' (Enter from the list)' : ''}`}>
            Review
        </button>
    );
    // Ouvrir avec un worktree : pour lancer les tests ou modifier le code (inutile s'il existe déjà, ou si l'onglet en a un).
    const worktreeMenu =
        worktree || live?.worktree ? null : (
            <Menu icon="more" title="Open with a worktree (to run the tests or change the code)">
                <MenuLabel>With a worktree on the PR branch</MenuLabel>
                <button role="menuitem" disabled={busy} onClick={() => onOpen(true, true)} title="Checks out the branch in a worktree, then reviews (the reviewer can run the tests)">
                    Review in a worktree
                </button>
                <button role="menuitem" disabled={busy} onClick={() => onOpen(false, true)} title={live ? 'The open tab gets a worktree and its conversation continues there' : 'Checks out the branch in a worktree, with a chat in it'}>
                    {live ? 'Open tab with a worktree' : 'Chat in a worktree'}
                </button>
            </Menu>
        );
    const skillMenu = (
        <Menu icon="settings" title="Repository review skill" closeOnClick={false} keepMounted>
            <MenuLabel>Repository review skill</MenuLabel>
            <div className="menu-row">
                <ReviewSkillSelect repoId={repoId} />
            </div>
        </Menu>
    );

    return (
        <PullInfo
            pull={pull}
            repoId={repoId}
            actions={
                <>
                    {live ? (
                        <>
                            <button className="primary" disabled={busy} onClick={() => onOpen(false)} title="Back to the PR tab (Enter from the list)">
                                Reopen tab
                            </button>
                            {reviewButton(false)}
                            {skillMenu}
                            {worktreeMenu}
                        </>
                    ) : (
                        <>
                            {reviewButton(true)}
                            {skillMenu}
                            <button disabled={busy} onClick={() => onOpen(false)} title={`A chat about the PR ${where}, to read the diff and ask questions about the code`}>
                                {archived.length ? 'Resume chat' : 'Chat about the PR'}
                            </button>
                            {worktreeMenu}
                        </>
                    )}
                    <button disabled={busy} onClick={() => openNewIntent({ intent: 'investigation', repoId, prNumber: number })} title="Investigate a problem related to the PR (prod or prelive), read-only, in its worktree if there is one; the report is posted on its issue (otherwise on the PR)">
                        Investigate
                    </button>
                    <span className="spacer" />
                    {!pull.isCrossRepository && pull.state === 'OPEN' && (
                        <GitMenu
                            repoId={repoId}
                            base={pull.baseRefName}
                            what={pull.headRefName}
                            mergeBase={() => api.mergeBaseFor(repoId, { prNumber: number })}
                            mergeIntegration={() => api.mergeIntegrationFor(repoId, { prNumber: number })}
                            {...(live ? { runId: live.id } : {})}
                        />
                    )}
                    {worktree ? (
                        <OpenMenu path={worktree.path}>
                            <BrunoButton repoId={repoId} path={worktree.path} />
                        </OpenMenu>
                    ) : (
                        <NoWorktreeMenu hint="open the PR “with a worktree” (⋯ menu), or create it from the PR tab" />
                    )}
                </>
            }
        />
    );
}

export function PullsPage(): ReactElement {
    const allRepos = useStore((s) => s.repos);
    const repos = useMemo(() => allRepos.filter((r) => r.enabled && r.host === 'github.com'), [allRepos]);
    const runs = useStore((s) => s.runs);
    const pulls = useStore((s) => s.pulls);
    const setPulls = useStore((s) => s.setPulls);
    const setPage = useStore((s) => s.setPage);
    const notify = useStore((s) => s.notify);
    const { busy, open } = useOpenPull();
    const [query, setQuery] = useState('');
    const pageRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);

    const load = useCallback(
        async (refresh = false): Promise<void> => {
            setPulls({ loading: true });
            try {
                const byRepo = await api.pulls({ ...(pulls.repoId !== null ? { repoId: pulls.repoId } : {}), filter: pulls.filter, refresh });
                setPulls({ byRepo, loading: false });
            } catch (error) {
                notify(String(error));
                setPulls({ loading: false });
            }
        },
        [pulls.repoId, pulls.filter, setPulls, notify],
    );

    useEffect(() => {
        void load();
    }, [load]);

    const repoById = useMemo(() => new Map(repos.map((r) => [r.id, r])), [repos]);
    const selected = pulls.selected;
    // Ma PR ouverte depuis une issue : son onglet d'implémentation (même branche) fait office d'onglet de la PR.
    const prRun = (repoId: number, number: number): Run | undefined => {
        const head = pulls.byRepo.find((e) => e.repoId === repoId)?.pulls.find((p) => p.number === number)?.headRefName;
        const own = head ? runs.find((r) => r.repoId === repoId && isImplementation(r) && r.branch === head) : undefined;
        return own ?? runs.find((r) => r.repoId === repoId && r.prNumber === number && r.type === 'pr');
    };
    const total = pulls.byRepo.reduce((n, e) => n + e.pulls.length, 0);

    // Ce qui est affiché, dans l'ordre de l'écran : sert au rendu et à la navigation au clavier.
    const sections = useMemo(
        () =>
            pulls.byRepo.flatMap((entry) => {
                const repo = repoById.get(entry.repoId);
                const shown = query.trim() ? entry.pulls.filter((p) => matchesQuery(query, [`#${p.number}`, p.title, p.author, p.headRefName, ...p.labels.map((l) => l.name)])) : entry.pulls;
                // Vue « tous les dépôts » ou recherche : on n'affiche que les dépôts qui ont quelque chose (ou une erreur).
                if (!repo || ((pulls.repoId === null || query.trim()) && shown.length === 0 && !entry.error)) return [];
                return [{ entry, repo, shown }];
            }),
        [pulls.byRepo, pulls.repoId, repoById, query],
    );
    const order = useMemo(() => sections.flatMap(({ repo, shown }) => shown.map((p) => ({ repoId: repo.id, number: p.number }))), [sections]);
    const selectedIndex = selected ? order.findIndex((o) => o.repoId === selected.repoId && o.number === selected.number) : -1;

    useListKeys(pageRef, listRef, searchRef, {
        activeId: selected && selectedIndex !== -1 ? rowId(selected.repoId, selected.number) : undefined,
        move: (step) => {
            if (order.length === 0) return;
            const next = selectedIndex === -1 ? (step === 1 ? 0 : order.length - 1) : Math.min(order.length - 1, Math.max(0, selectedIndex + step));
            const target = order[next];
            if (target && next !== selectedIndex) setPulls({ selected: target });
        },
        // Entrée met le focus sur l'action principale du détail (rouvrir l'onglet ou lancer la review) :
        // une seconde Entrée la déclenche, rien ne démarre par mégarde.
        primary: () => pageRef.current?.querySelector<HTMLButtonElement>('.issues-detail button.primary:not(:disabled)')?.focus(),
        close: () => setPulls({ selected: null }),
    });

    const selectedRepo = selected ? repoById.get(selected.repoId) : undefined;

    return (
        <div className="issues-page" ref={pageRef}>
            <div className="issues-toolbar list-toolbar">
                <select value={pulls.repoId ?? ''} onChange={(e) => setPulls({ repoId: e.target.value ? Number(e.target.value) : null, selected: null })} aria-label="Repository" title="Repository">
                    <option value="">All repositories</option>
                    {repos.map((repo) => (
                        <option key={repo.id} value={repo.id}>
                            {repo.owner}/{repo.name}
                        </option>
                    ))}
                </select>
                <ViewSwitch<PullFilter> label="Pull requests" value={pulls.filter} onChange={(filter) => setPulls({ filter })} options={FILTERS} />
                <SearchField value={query} onChange={setQuery} inputRef={searchRef} onLeave={() => listRef.current?.focus()} label="Filter PRs" />
                <RefreshButton loading={pulls.loading} onClick={() => void load(true)} />
                <span className="spacer" />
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
                    aria-label="Pull requests: j / k to navigate, Enter for the review or the open tab"
                    aria-activedescendant={selected && selectedIndex !== -1 ? rowId(selected.repoId, selected.number) : undefined}
                    aria-busy={pulls.loading}
                >
                    {sections.map(({ entry, repo, shown }) => (
                        <div key={entry.repoId} className="issues-group" role="group" aria-label={`${repo.owner}/${repo.name}`}>
                            <div className="issues-group-head">
                                <span>
                                    {repo.owner}/{repo.name}
                                </span>
                                <span className="muted">{shown.length === entry.pulls.length ? entry.pulls.length : `${shown.length} / ${entry.pulls.length}`}</span>
                                {entry.error && (
                                    <span className="error" title={entry.error}>
                                        GitHub error
                                        <button className="small error-inline-retry" onClick={() => void load(true)}>
                                            Retry
                                        </button>
                                    </span>
                                )}
                            </div>
                            {shown.map((pull) => (
                                <PullRow
                                    key={pull.number}
                                    pull={pull}
                                    repoId={repo.id}
                                    run={prRun(repo.id, pull.number)}
                                    selected={selected?.repoId === repo.id && selected.number === pull.number}
                                    onClick={() => setPulls({ selected: { repoId: repo.id, number: pull.number } })}
                                />
                            ))}
                            {entry.pulls.length === 0 && !entry.error && <div className="muted pad">no PRs</div>}
                        </div>
                    ))}
                    {sections.length === 0 && !pulls.loading && (
                        <div className="muted list-empty">{query.trim() && total > 0 ? `No loaded PR matches “${query.trim()}”.` : pulls.filter === 'review' ? 'No reviews requested.' : 'Nothing to show.'}</div>
                    )}
                </div>
                {selected && (
                    <ResizablePane sizeKey="pulls-detail" className="issues-detail">
                        <DetailBar repo={selectedRepo} url={selectedRepo ? `https://github.com/${selectedRepo.owner}/${selectedRepo.name}/pull/${selected.number}` : undefined} onClose={() => setPulls({ selected: null })} />
                        <PullDetailPane
                            repoId={selected.repoId}
                            number={selected.number}
                            live={prRun(selected.repoId, selected.number)}
                            busy={busy}
                            onOpen={(review, worktree) => void open(selected.repoId, selected.number, review, worktree)}
                        />
                    </ResizablePane>
                )}
            </div>
        </div>
    );
}
