import type { ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useCached } from '../../cache';
import { api } from '../../api';
import { Markdown } from '../Markdown';
import { useStore } from '../../store';
import { STATE_LABEL, stateDot } from '../Tabs';
import { busyIn, implementKey } from '../Progress';
import type { BatchItem, IssueDetailResponse, IssueRef, Run, SessionHistoryItem } from '../../../../shared/protocol';
import { isImplementation } from '../../../../shared/protocol';
import { ErrorBox } from '../ErrorBox';

/** Couleur du label GitHub mêlée au texte clair : reste lisible même pour un label noir ou bleu nuit sur fond sombre. */
export function labelStyle(color: string): React.CSSProperties {
    const c = `#${color}`;
    return {
        borderColor: `color-mix(in srgb, ${c} 55%, transparent)`,
        background: `color-mix(in srgb, ${c} 16%, transparent)`,
        color: `color-mix(in srgb, ${c} 60%, var(--fg-strong))`,
    };
}

export function timeAgo(iso: string | number): string {
    const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours}h ago`;
    const days = Math.round(hours / 24);
    if (days < 60) return `${days}d ago`;
    return new Date(iso).toLocaleDateString('en-GB');
}

const RUN_TYPE_LABEL: Record<Run['type'], string> = { chat: 'chat', implement: 'implementation', pr: 'PR', merge: 'merge', spec: 'spec' };

interface Props {
    repoId: number;
    number: number;
    /** Navigation vers une autre issue (sous-issue, parent). */
    onSelect?: (number: number) => void;
    /** Boutons d'action affichés sous l'en-tête. */
    actions?: (detail: IssueDetailResponse) => ReactNode;
    compact?: boolean;
}

/** Un onglet (ouvert ou archivé) ou une session Claude Code de la branche, dans l'historique de l'issue. */
type HistoryEntry = { kind: 'run'; run: Run; at: number } | { kind: 'session'; session: SessionHistoryItem; at: number };

/** Historique des chats de l'issue : onglets de l'app (archivés compris) et sessions de sa branche. */
function History({ repoId, number, detail, busy, onBusy }: { repoId: number; number: number; detail: IssueDetailResponse; busy: boolean; onBusy: (busy: boolean) => void }): ReactElement | null {
    const liveRuns = useStore((s) => s.runs);
    const setActive = useStore((s) => s.setActive);
    const upsertRun = useStore((s) => s.upsertRun);
    const notify = useStore((s) => s.notify);

    // Les onglets ouverts viennent du store (état en direct), les autres de la réponse du serveur.
    const entries: HistoryEntry[] = [];
    const seen = new Set<number>();
    for (const run of liveRuns) {
        if (run.repoId === repoId && run.issueNumber === number) {
            entries.push({ kind: 'run', run, at: new Date(run.updatedAt).getTime() });
            seen.add(run.id);
        }
    }
    for (const run of detail.runs) if (!seen.has(run.id)) entries.push({ kind: 'run', run, at: new Date(run.updatedAt).getTime() });
    for (const session of detail.sessions) entries.push({ kind: 'session', session, at: session.lastModified });
    entries.sort((a, b) => b.at - a.at);
    if (entries.length === 0) return null;

    const act = async (action: () => Promise<Run>): Promise<void> => {
        onBusy(true);
        try {
            const run = await action();
            upsertRun(run);
            setActive(run.id);
        } catch (error) {
            notify(String(error));
        } finally {
            onBusy(false);
        }
    };

    return (
        <div className="issue-history">
            <div className="sidebar-section">History ({entries.length})</div>
            {entries.map((entry) =>
                entry.kind === 'run' ? (
                    <div key={`run-${entry.run.id}`} className="history-row" title={`${entry.run.cwd}\n${entry.run.sessionId ?? 'no session yet'}`}>
                        {entry.run.archived ? <span className="dot dot-closed" title="closed tab" /> : stateDot(entry.run.state)}
                        <span className="history-kind">{RUN_TYPE_LABEL[entry.run.type]}</span>
                        <span className="history-title">{entry.run.title}</span>
                        <span className="muted">
                            {timeAgo(entry.run.updatedAt)}
                            {entry.run.costUsd > 0 ? ` · $${entry.run.costUsd.toFixed(2)}` : ''}
                            {entry.run.prUrl ? ' · PR' : ''}
                        </span>
                        {entry.run.archived ? (
                            <button className="small" disabled={busy} onClick={() => void act(() => api.openRun(entry.run.id))}>
                                Resume
                            </button>
                        ) : (
                            <button className="small" onClick={() => setActive(entry.run.id)}>
                                Open
                            </button>
                        )}
                    </div>
                ) : (
                    <div key={`session-${entry.session.sessionId}`} className="history-row" title={`${entry.session.cwd ?? ''}\n${entry.session.sessionId}`}>
                        <span className="dot dot-closed" title="Claude Code session outside the app" />
                        <span className="history-kind">session{entry.session.gitBranch ? ` · ${entry.session.gitBranch}` : ''}</span>
                        <span className="history-title">{entry.session.customTitle ?? entry.session.summary ?? entry.session.firstPrompt ?? entry.session.sessionId}</span>
                        <span className="muted">{timeAgo(entry.session.lastModified)}</span>
                        <button className="small" disabled={busy} onClick={() => void act(() => api.resumeIssueSession(repoId, number, entry.session.sessionId))}>
                            Resume
                        </button>
                    </div>
                ),
            )}
        </div>
    );
}

/** Ce qui se passe pour une sous-issue : onglet (ouvert ou fermé), lancement en cours, file d'attente. */
interface SubProgress {
    run: Run | undefined;
    item: BatchItem | undefined;
    launching: boolean;
}

/** Le plus parlant des onglets d'une issue : ouvert avant fermé, implémentation avant chat. */
function bestRun(runs: Run[]): Run | undefined {
    const score = (r: Run): number => (r.archived ? 0 : 2) + (isImplementation(r) ? 1 : 0);
    return [...runs].sort((a, b) => score(b) - score(a) || b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** Étiquette d'avancement d'une sous-issue ; un clic ouvre son onglet (ou l'issue, si elle est en file). */
function SubIssueTag({ progress, onSelect }: { progress: SubProgress; onSelect: () => void }): ReactElement | null {
    const setActive = useStore((s) => s.setActive);
    const upsertRun = useStore((s) => s.upsertRun);
    const notify = useStore((s) => s.notify);
    const { run, item, launching } = progress;
    if (launching)
        return (
            <span className="sub-tag running" title="Being started in the background (bottom left)">
                <span className="spinner small" /> starting…
            </span>
        );
    if (run && !run.archived) {
        // « closed » désigne ici la session (arrêtée), pas l'issue ni la PR.
        const state = run.state === 'closed' ? 'idle' : STATE_LABEL[run.state];
        const label = run.state === 'waiting' ? 'waiting for you' : run.prUrl ? `PR · ${state}` : state;
        return (
            <button className={`sub-tag ${run.state === 'waiting' ? 'waiting' : ''}`} onClick={() => setActive(run.id)} title={`${isImplementation(run) ? 'Implementation tab' : 'Chat'}: ${run.title}\nOpen its tab`}>
                {stateDot(run.state)} {isImplementation(run) ? label : `chat · ${label}`}
            </button>
        );
    }
    if (item)
        return (
            <button className={`sub-tag ${item.state === 'failed' ? 'failed' : 'queued'}`} onClick={onSelect} title={`${item.detail}\nOpen the issue (start it now, or cancel)`}>
                {item.state === 'failed' ? '✗ failed' : `⏳ queued · ${item.detail.replace(/^waiting for /, 'waits for ')}`}
            </button>
        );
    if (run)
        return (
            <button
                className="sub-tag closed"
                onClick={() =>
                    void api.openRun(run.id).then(
                        (opened) => {
                            upsertRun(opened);
                            setActive(opened.id);
                        },
                        (error: unknown) => notify(String(error)),
                    )
                }
                title={`${run.title}\nTab closed: reopen it (the session is resumed)`}
            >
                {isImplementation(run) ? '' : 'chat · '}tab closed{run.prUrl ? ' · PR' : ''}
            </button>
        );
    return null;
}

/** Détail d'une issue : en-tête, actions, historique, sous-issues, corps, commentaires. */
export function IssueBody({ repoId, number, onSelect, actions, compact }: Props): ReactElement {
    const [busy, setBusy] = useState(false);
    const runCount = useStore((s) => s.runs.length);
    const liveRuns = useStore((s) => s.runs);
    const batch = useStore((s) => s.batch);
    const operations = useStore((s) => s.operations);

    // En cache côté page : un retour sur l'issue la réaffiche aussitôt, puis la relit.
    const read = useCached<IssueDetailResponse>(`issue:${repoId}:${number}`, () => api.issue(repoId, number));
    const data = read.data;
    const load = read.reload;

    // Un onglet ouvert ou fermé change l'historique : on recharge sans vider l'affichage.
    const lastCount = useRef(runCount);
    useEffect(() => {
        if (lastCount.current !== runCount) load();
        lastCount.current = runCount;
    }, [runCount, load]);

    if (read.error && !data) return <ErrorBox error={read.error} onRetry={load} />;
    if (!data) return <div className="muted pad">loading issue #{number}…</div>;
    const { issue } = data;
    // Avancement des sous-issues du dépôt : onglets ouverts (en direct), fermés (réponse du serveur), file d'attente.
    const progressOf = (sub: IssueRef): SubProgress => {
        const live = liveRuns.filter((r) => r.repoId === repoId && r.issueNumber === sub.number);
        const stored = (data.subIssueRuns ?? []).filter((r) => r.issueNumber === sub.number && !live.some((l) => l.id === r.id));
        return {
            run: bestRun([...live, ...stored]),
            item: batch.find((b) => b.repoId === repoId && b.issueNumber === sub.number),
            launching: busyIn(operations, [implementKey(repoId, sub.number)]),
        };
    };
    const local = issue.subIssues.filter((sub) => !sub.otherRepo && sub.state === 'OPEN').map(progressOf);
    const subSummary = [
        local.filter((p) => p.run && !p.run.archived).length > 0 && `${local.filter((p) => p.run && !p.run.archived).length} with a tab`,
        local.filter((p) => p.launching).length > 0 && `${local.filter((p) => p.launching).length} starting`,
        local.filter((p) => p.item?.state === 'waiting').length > 0 && `${local.filter((p) => p.item?.state === 'waiting').length} queued`,
        local.filter((p) => p.item?.state === 'failed').length > 0 && `${local.filter((p) => p.item?.state === 'failed').length} failed`,
    ].filter(Boolean);

    return (
        <div className={`issue ${compact ? 'compact' : ''}`}>
            <div className="issue-head">
                <span className={`badge ${issue.state === 'OPEN' ? 'open' : 'closed'}`}>{issue.state === 'OPEN' ? 'open' : 'closed'}</span>
                <a href={issue.url} target="_blank" rel="noreferrer" className="issue-number">
                    #{issue.number}
                </a>
                <h2 className="issue-title">{issue.title}</h2>
            </div>
            <div className="issue-meta muted">
                @{issue.author} · {timeAgo(issue.createdAt)} · {issue.comments} comment{issue.comments !== 1 ? 's' : ''}
                {issue.assignees.length > 0 && ` · assigned to ${issue.assignees.map((a) => `@${a}`).join(', ')}`}
                {issue.status && (
                    <span className="status-chip" title={`project ${issue.status.project}`}>
                        {issue.status.name}
                    </span>
                )}
                {issue.labels.map((label) => (
                    <span key={label.name} className="label" style={labelStyle(label.color)}>
                        {label.name}
                    </span>
                ))}
            </div>
            {issue.parent !== null && (
                <div className="muted">
                    Sub-issue of{' '}
                    <button className="link" onClick={() => onSelect?.(issue.parent as number)} title="Open the parent issue">
                        #{issue.parent}
                        {issue.parentTitle ? ` ${issue.parentTitle}` : ''}
                    </button>
                </div>
            )}
            {actions && <div className="issue-actions">{actions(data)}</div>}
            {(issue.linkedBranches.length > 0 || data.worktree || issue.pullRequests.length > 0) && (
                <div className="muted mono issue-links">
                    {issue.linkedBranches.length > 0 && <span>linked branch: {issue.linkedBranches.join(', ')}</span>}
                    {data.worktree && (
                        <span>
                            worktree: {data.worktree.path}
                            {data.worktree.branch ? ` (${data.worktree.branch})` : ''}
                        </span>
                    )}
                    {issue.pullRequests.map((pr) => (
                        <span key={pr.number}>
                            <span className={`badge ${pr.state === 'MERGED' ? 'merged' : pr.state === 'OPEN' ? 'open' : 'closed'}`} />{' '}
                            <a href={pr.url} target="_blank" rel="noreferrer">
                                PR #{pr.number}
                            </a>{' '}
                            {pr.isDraft ? 'draft · ' : ''}
                            {pr.headRefName}
                        </span>
                    ))}
                </div>
            )}
            <History repoId={repoId} number={number} detail={data} busy={busy} onBusy={setBusy} />
            {issue.subIssues.length > 0 && (
                <div className="sub-issues">
                    <div className="sidebar-section">
                        Sub-issues ({issue.subIssues.filter((s) => s.state === 'CLOSED').length}/{issue.subIssues.length} closed{subSummary.length > 0 ? ` · ${subSummary.join(' · ')}` : ''})
                    </div>
                    {issue.subIssues.map((sub) =>
                        // Dans un autre dépôt : son numéro n'a pas de sens ici, on l'ouvre sur GitHub.
                        sub.otherRepo ? (
                            <a key={`${sub.otherRepo}#${sub.number}`} className="sub-issue" href={`https://github.com/${sub.otherRepo}/issues/${sub.number}`} target="_blank" rel="noreferrer" title="In another repository: opens on GitHub">
                                <span className={`badge ${sub.state === 'OPEN' ? 'open' : 'closed'}`} />
                                <span className="mono muted">{sub.otherRepo}</span>#{sub.number} {sub.title}
                            </a>
                        ) : (
                            <div key={sub.number} className="sub-issue-row">
                                <button className="link sub-issue" onClick={() => onSelect?.(sub.number)}>
                                    <span className={`badge ${sub.state === 'OPEN' ? 'open' : 'closed'}`} />#{sub.number} {sub.title}
                                </button>
                                <SubIssueTag progress={progressOf(sub)} onSelect={() => onSelect?.(sub.number)} />
                            </div>
                        ),
                    )}
                </div>
            )}
            <div className="issue-body">
                <Markdown text={issue.body || '*(no description)*'} />
            </div>
            {issue.commentList.length > 0 && (
                <details className="issue-comments" open={!compact}>
                    <summary>{issue.commentList.length} comment{issue.commentList.length !== 1 ? 's' : ''}</summary>
                    {issue.commentList.map((comment, i) => (
                        <div key={i} className="comment">
                            <div className="muted">
                                @{comment.author} · {timeAgo(comment.createdAt)}
                            </div>
                            <Markdown text={comment.body} />
                        </div>
                    ))}
                </details>
            )}
        </div>
    );
}
