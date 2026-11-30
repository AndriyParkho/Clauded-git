import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { useStore } from '../../store';
import { Modal } from '../Modal';
import { busyIn, implementKey, viewAtStart, withProgress } from '../Progress';
import { ExistingBranchInfo, openBranchChat } from './ExistingBranch';
import type { BatchAnalysis, BatchEdits, DependencySource, DependencyStatus, IssueDependency } from '../../../../shared/protocol';
import { ErrorBox } from '../ErrorBox';
import { timeAgo } from '../Usage';

const SOURCES: Record<DependencySource, string> = { github: 'GitHub', text: 'text', subissue: 'sub-issue', claude: 'Claude', manual: 'added' };

const key = (d: Pick<IssueDependency, 'issue' | 'dependsOn'>): string => `${d.issue}<${d.dependsOn}`;

export interface PlannedIssue {
    number: number;
    /** 0 = démarre tout de suite ; n = après n niveaux de dépendances du lot. */
    wave: number;
    dependsOn: number[];
    /** Ce sur quoi la PR sera empilée, en clair. */
    stack: string | null;
    /** Dépendances hors sélection sans PR : l'issue attendra qu'elles en aient une. */
    waitsOutside: number[];
}

/** Plan de lancement, comme le fera le serveur : vagues, empilement, attentes ; erreur si cycle. */
export function planBatch(numbers: number[], dependencies: IssueDependency[], external: DependencyStatus[]): { plan: PlannedIssue[]; error: string | null } {
    const inBatch = new Set(numbers);
    const outside = new Map(external.map((e) => [e.number, e]));
    const waves = new Map<number, number>();
    const visiting = new Set<number>();
    let error: string | null = null;
    const wave = (n: number, path: number[]): number => {
        const known = waves.get(n);
        if (known !== undefined) return known;
        if (visiting.has(n)) {
            error ??= `Circular dependencies: ${[...path.slice(path.indexOf(n)), n].map((x) => `#${x}`).join(' → ')}`;
            return 0;
        }
        visiting.add(n);
        const deps = dependencies.filter((d) => d.issue === n);
        let w = deps.some((d) => !inBatch.has(d.dependsOn) && !outside.get(d.dependsOn)?.ready) ? 1 : 0;
        for (const d of deps) if (inBatch.has(d.dependsOn)) w = Math.max(w, wave(d.dependsOn, [...path, n]) + 1);
        visiting.delete(n);
        waves.set(n, w);
        return w;
    };
    const plan = numbers.map((n) => {
        const deps = [...new Set(dependencies.filter((d) => d.issue === n).map((d) => d.dependsOn))];
        const first = deps.find((d) => inBatch.has(d) || outside.get(d)?.openPr);
        const pr = first !== undefined ? outside.get(first)?.openPr : undefined;
        return {
            number: n,
            wave: wave(n, []),
            dependsOn: deps,
            stack: first === undefined ? null : pr ? `PR #${pr.number} (${pr.branch})` : `the future PR of #${first}`,
            waitsOutside: deps.filter((d) => !inBatch.has(d) && !outside.get(d)?.ready),
        };
    });
    return { plan: plan.sort((a, b) => a.wave - b.wave || a.number - b.number), error };
}

interface Props {
    repoId: number;
    numbers: number[];
    onAdd: (number: number) => void;
    /** Remplace la sélection par les sous-issues ouvertes d'une issue parente (son propre lot). */
    onOpenParent?: (parent: number, subIssues: number[]) => void;
    onClose: () => void;
}

/**
 * Lancement de l'implémentation de plusieurs issues : dépendances détectées (modifiables), ordre
 * de lancement et PR empilées, puis lancement en lot.
 */
export function BatchDialog({ repoId, numbers, onAdd, onOpenParent, onClose }: Props): ReactElement {
    const notify = useStore((s) => s.notify);
    const upsertRun = useStore((s) => s.upsertRun);
    const setActive = useStore((s) => s.setActive);
    const setIssues = useStore((s) => s.setIssues);
    const [analysis, setAnalysis] = useState<BatchAnalysis | null>(null);
    const [loading, setLoading] = useState<'github' | 'claude' | 'refresh' | null>('github');
    const [error, setError] = useState<string | null>(null);
    const [manual, setManual] = useState<IssueDependency[]>([]);
    const [removed, setRemoved] = useState<Set<string>>(new Set());
    const [planMode, setPlanMode] = useState(false);
    const [adding, setAdding] = useState<number | null>(null);
    /** Issues à branche existante qu'on relance quand même. */
    const [resume, setResume] = useState<Set<number>>(new Set());

    /** Retouches à enregistrer : seulement une fois celles de l'analyse enregistrée reprises. */
    const hydrated = useRef(false);

    // L'analyse est enregistrée côté serveur : à l'ouverture, la dernière est resservie telle quelle
    // (refaite seulement si la sélection a gagné des issues). `refresh` relit GitHub, `claude` y ajoute Claude.
    const analyze = useCallback(
        async (mode: 'open' | 'refresh' | 'claude'): Promise<void> => {
            setLoading(mode === 'open' ? 'github' : mode);
            setError(null);
            try {
                const result = await api.dependencies(repoId, numbers, { claude: mode === 'claude', refresh: mode === 'refresh' });
                hydrated.current = false;
                setAnalysis(result);
                setManual((result.edits?.manual ?? []).map((m) => ({ ...m, source: 'manual' as const })));
                setRemoved(new Set(result.edits?.removed ?? []));
                setResume(new Set(result.edits?.resume ?? []));
            } catch (e) {
                setError(String(e));
            } finally {
                setLoading(null);
            }
        },
        [repoId, numbers],
    );

    useEffect(() => {
        // Nouvelle sélection (lot d'une parente ouvert depuis celui-ci) : on repart de zéro.
        hydrated.current = false;
        setManual([]);
        setRemoved(new Set());
        setResume(new Set());
        void analyze('open');
    }, [analyze]);

    useEffect(() => {
        if (!analysis) return;
        if (!hydrated.current) {
            hydrated.current = true;
            return;
        }
        const edits: BatchEdits = { manual: manual.map(({ issue, dependsOn }) => ({ issue, dependsOn })), removed: [...removed], resume: [...resume] };
        void api.saveBatchEdits(repoId, numbers, edits).catch(() => undefined);
    }, [manual, removed, resume]); // eslint-disable-line react-hooks/exhaustive-deps

    const dependencies = useMemo(() => {
        const found = (analysis?.dependencies ?? []).filter((d) => !removed.has(key(d)));
        return [...found, ...manual.filter((m) => !found.some((d) => key(d) === key(m)))];
    }, [analysis, manual, removed]);
    const external = analysis?.external ?? [];
    const titles = new Map([...(analysis?.issues ?? []), ...external].map((i) => [i.number, i.title]));
    // Les issues parentes ne sont pas lancées : on lance leurs sous-issues à part.
    const parents = analysis?.parents ?? [];
    const parentNumbers = new Set(parents.map((p) => p.number));
    // Une issue qui a déjà une branche travaillée est écartée, sauf si on la reprend.
    const existing = analysis?.existing ?? [];
    const setAside = new Set(existing.filter((e) => !resume.has(e.number)).map((e) => e.number));
    const launchable = numbers.filter((n) => !parentNumbers.has(n) && !setAside.has(n));
    const { plan, error: cycle } = planBatch(launchable, dependencies, external);
    const ready = plan.filter((p) => p.wave === 0).length;
    // Issues déjà en cours de lancement (lot précédent encore en arrière-plan).
    const launching = useStore((s) => launchable.filter((n) => busyIn(s.operations, [implementKey(repoId, n)])).join(','));
    const slots = analysis?.slots;
    const startNow = slots ? Math.min(ready, Math.max(0, slots.max - slots.busy)) : ready;
    // Dépendances qui touchent une parente, trouvées ailleurs que sur GitHub : écrites en « bloquée par ».
    const links = dependencies.filter((d) => (parentNumbers.has(d.issue) || parentNumbers.has(d.dependsOn)) && d.source !== 'github' && d.source !== 'subissue');

    const remove = (d: IssueDependency): void => {
        setRemoved((s) => new Set(s).add(key(d)));
        setManual((list) => list.filter((m) => key(m) !== key(d)));
    };
    const addDependency = (issue: number, dependsOn: number): void => {
        setRemoved((s) => {
            const next = new Set(s);
            next.delete(key({ issue, dependsOn }));
            return next;
        });
        setManual((list) => [...list, { issue, dependsOn, source: 'manual' }]);
        setAdding(null);
    };

    /** Le lot part en arrière-plan (dock en bas à gauche) : la fenêtre se ferme tout de suite. */
    const launch = async (): Promise<void> => {
        const body = {
            issues: launchable,
            dependencies: dependencies.map((d) => ({ issue: d.issue, dependsOn: d.dependsOn })),
            links: links.map((d) => ({ issue: d.issue, dependsOn: d.dependsOn })),
            planMode,
        };
        setIssues({ checked: null });
        onClose();
        const stayed = viewAtStart();
        try {
            const result = await withProgress(`Implementing ${launchable.length} issue${launchable.length !== 1 ? 's' : ''}`, (opId) => api.batch(repoId, { ...body, opId }), {
                keys: launchable.map((n) => implementKey(repoId, n)),
            });
            for (const run of result.started) upsertRun(run);
            const first = result.started[0];
            if (first && stayed()) setActive(first.id);
            const parts = [`${result.started.length} started`];
            if (result.waiting.length) parts.push(`${result.waiting.length} queued (${result.waiting.map((w) => `#${w.issueNumber}`).join(', ')}): they start on their own (once their dependency's PR is open, or a slot frees up)`);
            if (result.failed.length) parts.push(`failed: ${result.failed.map((f) => `#${f.issueNumber} (${f.error})`).join('; ')}`);
            notify(parts.join(' · '), {
                kind: result.failed.length ? 'error' : 'success',
                ...(first && !stayed() ? { action: { label: 'Open', run: () => setActive(first.id) } } : {}),
            });
        } catch {
            // L'erreur reste affichée dans le dock.
        }
    };

    const openTab = async (runId: number): Promise<void> => {
        try {
            const run = await api.openRun(runId);
            upsertRun(run);
            setActive(run.id);
            onClose();
        } catch (e) {
            notify(`Could not open the tab: ${String(e)}`);
        }
    };

    const sourceTitle = (d: IssueDependency): string => d.reason ?? (d.source === 'manual' ? 'added by hand' : SOURCES[d.source]);

    return (
        <Modal className="batch-modal" onClose={onClose}>
            <div className="batch-head">
                <strong>Implement {launchable.length} issue{launchable.length !== 1 ? 's' : ''}</strong>
                <span className="spacer" />
                <button className="small" onClick={onClose} title="Close">
                    ×
                </button>
            </div>
            <p className="muted batch-intro">
                Each issue gets its own worktree and tab. Independent issues start right away, in parallel. An issue that depends on another waits until that one's PR is open, then starts on its branch:
                its PR is stacked on top (stacked PR) and GitHub retargets it once the first one is merged.
                {slots && ` At most ${slots.max} implementations at once: the next ones start on their own as soon as a slot frees up.`}
            </p>

            {loading === 'github' && (
                <div className="batch-loading">
                    <span className="spinner small" /> Reading the issues and their relations on GitHub…
                </div>
            )}
            {error && <ErrorBox error={error} onRetry={analysis ? undefined : () => void analyze('open')} />}

            {analysis && (
                <>
                    <ol className="batch-plan">
                        {plan.map((p) => (
                            <li key={p.number} className="batch-issue">
                                <div className="batch-issue-head">
                                    <span className={`batch-wave ${p.wave === 0 ? 'now' : 'later'}`}>{p.wave === 0 ? 'right away' : 'later'}</span>
                                    <span className="mono muted">#{p.number}</span>
                                    <span className="batch-title">{titles.get(p.number) ?? ''}</span>
                                </div>
                                <div className="batch-deps">
                                    {p.dependsOn.length === 0 && <span className="muted">no dependencies</span>}
                                    {dependencies
                                        .filter((d) => d.issue === p.number)
                                        .map((d) => (
                                            <span key={key(d)} className={`dep-chip ${numbers.includes(d.dependsOn) ? '' : 'outside'}`} title={sourceTitle(d)}>
                                                after #{d.dependsOn}
                                                <span className="dep-source">{SOURCES[d.source]}</span>
                                                <button className="link" onClick={() => remove(d)} title="Ignore this dependency">
                                                    ×
                                                </button>
                                            </span>
                                        ))}
                                    {adding === p.number ? (
                                        <select autoFocus defaultValue="" onChange={(e) => e.target.value && addDependency(p.number, Number(e.target.value))} onBlur={() => setAdding(null)}>
                                            <option value="">depends on…</option>
                                            {numbers
                                                .filter((n) => n !== p.number && !p.dependsOn.includes(n))
                                                .map((n) => (
                                                    <option key={n} value={n}>
                                                        #{n} {titles.get(n) ?? ''}
                                                    </option>
                                                ))}
                                        </select>
                                    ) : (
                                        numbers.length > 1 && (
                                            <button className="link small-link" onClick={() => setAdding(p.number)}>
                                                + dependency
                                            </button>
                                        )
                                    )}
                                </div>
                                {(p.stack || p.waitsOutside.length > 0) && (
                                    <div className="muted batch-note">
                                        {[
                                            ...(p.waitsOutside.length > 0
                                                ? [`waits for ${p.waitsOutside.map((n) => (parentNumbers.has(n) || external.find((e) => e.number === n)?.openSubIssues ? `#${n} (parent) to be closed` : `#${n} to have a PR`)).join(', ')}`]
                                                : []),
                                            ...(p.stack ? [`branch and PR stacked on ${p.stack}`] : []),
                                        ].join(' · ')}
                                    </div>
                                )}
                            </li>
                        ))}
                    </ol>

                    {parents.length > 0 && (
                        <div className="batch-external">
                            <div className="batch-section">Parent issues, started separately</div>
                            {parents.map((p) => {
                                const deps = dependencies.filter((d) => d.issue === p.number && !(d.source === 'subissue'));
                                return (
                                    <div key={p.number} className="batch-external-row">
                                        <span className="mono muted">#{p.number}</span>
                                        <span className="batch-title">{p.title}</span>
                                        <span className="muted">
                                            {p.openSubIssues.length} open sub-issue{p.openSubIssues.length !== 1 ? 's' : ''}
                                            {p.otherRepoSubIssues.length > 0 && ` (+ ${p.otherRepoSubIssues.length} in other repositories, to start by hand)`}
                                            {deps.length > 0 && ` · after ${deps.map((d) => `#${d.dependsOn}`).join(', ')}`}
                                        </span>
                                        {onOpenParent && p.openSubIssues.length > 0 && (
                                            <button className="small" onClick={() => onOpenParent(p.number, p.openSubIssues)} title="Opens the batch of its sub-issues instead of this one">
                                                Implement its sub-issues
                                            </button>
                                        )}
                                    </div>
                                );
                            })}
                            <div className="muted batch-note">
                                Its sub-issues inherit its dependencies when you start them.
                                {links.length > 0 && ` On launch, ${links.map((d) => `#${d.issue} blocked by #${d.dependsOn}`).join(', ')} will be written to GitHub so ${links.length !== 1 ? 'they are' : 'it is'} not lost.`}
                            </div>
                        </div>
                    )}

                    {existing.length > 0 && (
                        <div className="batch-external">
                            <div className="batch-section">Already has a branch</div>
                            {existing.map((e) => (
                                <div key={e.number} className="batch-external-row existing-row">
                                    <span className="mono muted">#{e.number}</span>
                                    <span className="batch-title">
                                        {titles.get(e.number) ?? ''}
                                        <br />
                                        {e.runId && <span className="muted">implementation tab already open · </span>}
                                        <ExistingBranchInfo branch={e.branch} />
                                    </span>
                                    <label className="muted check" title={e.runId ? 'Includes it in the batch: its implementation tab is reopened as is (nothing is restarted)' : 'Restarts an implementation session on this branch, starting from the work already done'}>
                                        <input
                                            type="checkbox"
                                            checked={resume.has(e.number)}
                                            onChange={(event) =>
                                                setResume((current) => {
                                                    const next = new Set(current);
                                                    if (event.target.checked) next.add(e.number);
                                                    else next.delete(e.number);
                                                    return next;
                                                })
                                            }
                                        />{' '}
                                        {e.runId ? 'reopen' : 'resume'}
                                    </label>
                                    {e.runId ? (
                                        <button className="small" onClick={() => void openTab(e.runId as number)} title="Goes back to its implementation tab">
                                            Open its tab
                                        </button>
                                    ) : (
                                        <button className="small" onClick={() => void openBranchChat(repoId, e.number).then(onClose, () => undefined)} title="Tab in its worktree to take stock, without restarting anything">
                                            Open a chat
                                        </button>
                                    )}
                                </div>
                            ))}
                            <div className="muted batch-note">Left out of the batch: work already exists. What depends on them stacks on their PR if it is open, otherwise waits.</div>
                        </div>
                    )}

                    {external.filter((e) => !numbers.includes(e.number)).length > 0 && (
                        <div className="batch-external">
                            <div className="batch-section">Outside the selection</div>
                            {external.filter((e) => !numbers.includes(e.number)).map((e) => (
                                <div key={e.number} className="batch-external-row">
                                    <span className="mono muted">#{e.number}</span>
                                    <span className="batch-title">
                                        {e.kind === 'pr' ? 'PR · ' : ''}
                                        {e.title}
                                    </span>
                                    <span className="muted">
                                        {e.openPr
                                            ? `PR #${e.openPr.number} open: dependent issues stack on it`
                                            : e.openSubIssues
                                              ? `parent issue (${e.openSubIssues} open sub-issue${e.openSubIssues !== 1 ? 's' : ''}): dependent issues wait until it is closed`
                                              : 'open, no PR: dependent issues will wait'}
                                    </span>
                                    {e.kind === 'issue' && !e.openPr && !e.openSubIssues && !parentNumbers.has(e.number) && (
                                        <button className="small" onClick={() => onAdd(e.number)} title="Implement it in this batch">
                                            Add
                                        </button>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}

                    {analysis.added && analysis.added.length > 0 && (
                        <div className="muted batch-warning">
                            New since the last analysis: {analysis.added.map((n) => `#${n}`).join(', ')}. The dependencies were analyzed again.
                        </div>
                    )}
                    {analysis.warnings.map((w) => (
                        <div key={w} className="muted batch-warning">
                            {'⚠\uFE0E'} {w}
                        </div>
                    ))}
                    {cycle && <div className="error batch-warning">{cycle}: remove one of the dependencies.</div>}
                </>
            )}

            <div className="batch-actions">
                <button
                    disabled={loading !== null}
                    onClick={() => void analyze('claude')}
                    title="Claude reads the selected issues (text and comments, no tools) and adds the dependencies GitHub and the text don't state: issue B needs code, an API or a schema that issue A introduces. They show up as “Claude” chips you can remove. Uses a little quota."
                >
                    {loading === 'claude' ? (
                        <>
                            <span className="spinner small" /> Claude is reading the issues…
                        </>
                    ) : analysis?.claude ? (
                        'Ask Claude again'
                    ) : (
                        'Find hidden dependencies with Claude'
                    )}
                </button>
                <button
                    disabled={loading !== null}
                    onClick={() => void analyze('refresh')}
                    title={`Reads GitHub again (relations, PRs, branches)${analysis?.claude ? ' and asks Claude again' : ''}. Your edits are kept.`}
                >
                    {loading === 'refresh' ? (
                        <>
                            <span className="spinner small" /> Refreshing…
                        </>
                    ) : (
                        'Refresh'
                    )}
                </button>
                {analysis?.analyzedAt && loading === null && (
                    <span className="muted small-note" title={new Date(analysis.analyzedAt).toLocaleString()}>
                        analyzed {timeAgo(new Date(analysis.analyzedAt).getTime())}
                        {analysis.claude ? ' · with Claude' : ''}
                    </span>
                )}
                <span className="spacer" />
                <label className="muted check">
                    <input type="checkbox" checked={planMode} onChange={(e) => setPlanMode(e.target.checked)} /> plan first
                </label>
                <button onClick={onClose}>Cancel</button>
                <button className="primary" disabled={!analysis || loading !== null || cycle !== null || launchable.length === 0 || launching !== ''}
                    title={launching ? `Already being started: ${launching.split(',').map((n) => `#${n}`).join(', ')} (see the bottom left)` : undefined}
                    onClick={() => void launch()}
                >
                    Start ({startNow} right away{launchable.length - startNow > 0 ? `, ${launchable.length - startNow} later` : ''})
                </button>
            </div>
        </Modal>
    );
}
