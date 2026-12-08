import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useStore } from '../store';
import { Modal } from './Modal';
import { Markdown } from './Markdown';
import { revealRun, viewAtStart, withProgress } from './Progress';
import { timeAgo } from './issues/IssueBody';
import { ErrorBox, useRetry } from './ErrorBox';
import type { FeedbackStatus, GuideState, Repo, StyleFeedback } from '../../../shared/protocol';

const LABEL_TEXT: Record<string, string> = { bloquant: 'blocking', 'à corriger': 'to fix', détail: 'nit', question: 'question' };
const STATUS_TEXT: Record<FeedbackStatus, string> = { sent: 'no reply', done: 'done', partial: 'partly done', answered: 'answered', declined: 'declined' };

function FeedbackItem({ item, onDelete }: { item: StyleFeedback; onDelete: () => void }): ReactElement {
    const range = item.startLine !== null && item.startLine < item.line ? `${item.startLine}-${item.line}` : `${item.line}`;
    return (
        <li className={`cleanup-item guide-feedback ${item.usedAt ? 'used' : ''}`}>
            <div className="guide-feedback-head">
                <span className="mono">
                    {item.path}:{range}
                </span>
                <span className="muted">
                    {item.source === 'claude' ? "Claude's, kept" : 'mine'} · {item.origin === 'fix' ? 'sent to fix' : `published on PR #${item.prNumber ?? '?'}`}
                    {item.label && ` · ${LABEL_TEXT[item.label] ?? item.label}`} · {timeAgo(item.createdAt)}
                    {item.usedAt && ' · already used'}
                </span>
                <span className="spacer" />
                {item.origin === 'fix' && <span className={`sent-comment-status status-${item.status}`}>{STATUS_TEXT[item.status]}</span>}
                <button className="small" onClick={onDelete} title="Forget this comment (it will not feed the instructions)">
                    ×
                </button>
            </div>
            <div className="guide-feedback-body">{item.body}</div>
            {item.replies.map((r) => (
                <div key={r.id} className="sent-comment-answer">
                    <span className="thread-author">{r.author === 'agent' ? 'Claude' : 'You'}</span>
                    <Markdown text={r.body} />
                </div>
            ))}
        </li>
    );
}

/**
 * Commentaires de review gardés pour les consignes d'un dépôt (avec la réponse de l'agent), et
 * lancement de la mise à jour : un onglet « Coding guide » où l'agent range les règles dans la
 * documentation du dépôt, sur une branche, et où l'on discute du résultat.
 */
function GuideDialog({ repo, onClose }: { repo: Repo; onClose: () => void }): ReactElement {
    const notify = useStore((s) => s.notify);
    const setActive = useStore((s) => s.setActive);
    const lastRun = useStore((s) => s.runs.find((r) => r.repoId === repo.id && r.intent === 'guide' && !r.archived));
    const [state, setState] = useState<GuideState | undefined>();
    const [error, setError] = useState<string | undefined>();
    const [attempt, retry] = useRetry();
    const [showUsed, setShowUsed] = useState(false);

    useEffect(() => {
        setError(undefined);
        api.guide(repo.id)
            .then(setState)
            .catch((e: unknown) => setError(String(e)));
    }, [repo.id, attempt]);

    // En arrière-plan (dock en bas à gauche) ; l'onglet de discussion s'affiche dès qu'il est prêt.
    const update = (all: boolean): void => {
        onClose();
        const stayed = viewAtStart();
        withProgress(`Instructions of ${repo.name ?? 'the repository'}`, (opId) => api.updateGuide(repo.id, all, opId), { keys: [`guide:${repo.id}`] })
            .then((run) => revealRun(run, stayed, 'Coding guide'))
            .catch(() => undefined); // l'erreur reste affichée dans le dock
    };

    const remove = async (id: number): Promise<void> => {
        try {
            setState(await api.deleteFeedback(repo.id, id));
        } catch (e) {
            notify(String(e));
        }
    };

    const shown = state?.feedback.filter((f) => showUsed || f.usedAt === null) ?? [];
    const used = (state?.feedback.length ?? 0) - (state?.pending ?? 0);

    return (
        <Modal className="batch-modal cleanup-modal guide-modal" onClose={onClose}>
            <div className="batch-head">
                <strong>Coding guide · {repo.owner ? `${repo.owner}/${repo.name}` : repo.name}</strong>
                <span className="spacer" />
                <button className="small" onClick={onClose} title="Close">
                    ×
                </button>
            </div>
            <p className="muted batch-intro">
                The review comments you send to a chat to fix (with the agent's answer to each) and those you publish on PRs are kept here. “Update the instructions” opens a chat where an agent turns them into general rules
                and writes them where they belong in the repository's own instructions and docs (a topic doc, a nested CLAUDE.md, a scoped rule…, the root CLAUDE.md only for global rules), on a new branch. Discuss the
                result with it there, then review the diff and commit & push from the tab.
            </p>
            {error && <ErrorBox error={error} onRetry={retry} />}
            {state && (
                <>
                    <div className="cleanup-select">
                        <button className="primary" disabled={state.pending === 0} onClick={() => update(false)} title={state.pending === 0 ? 'No new comments since the last update' : 'Opens a “Coding guide” chat, in a worktree on a new branch'}>
                            Update the instructions from {state.pending} new comment{state.pending !== 1 ? 's' : ''}
                        </button>
                        {used > 0 && (
                            <button onClick={() => update(true)} title="Uses every kept comment, including those already used">
                                Use all {state.feedback.length}
                            </button>
                        )}
                        {lastRun && (
                            <button
                                onClick={() => {
                                    setActive(lastRun.id);
                                    onClose();
                                }}
                                title="Back to the last update, to discuss it or commit it"
                            >
                                Open the guide chat
                            </button>
                        )}
                    </div>
                    <div className="guide-feedback-title">
                        <strong>Comments</strong>
                        <span className="muted">
                            {state.pending} new{used > 0 ? `, ${used} already used` : ''}
                        </span>
                        <span className="spacer" />
                        {used > 0 && (
                            <label className="muted">
                                <input type="checkbox" checked={showUsed} onChange={(e) => setShowUsed(e.target.checked)} /> show those already used
                            </label>
                        )}
                    </div>
                    {shown.length === 0 ? (
                        <div className="muted pad">No new comments. Comment an agent's diff in a tab and use “Send to chat to fix”: the comments land here.</div>
                    ) : (
                        <ul className="cleanup-list guide-feedback-list">
                            {shown.map((item) => (
                                <FeedbackItem key={item.id} item={item} onDelete={() => void remove(item.id)} />
                            ))}
                        </ul>
                    )}
                </>
            )}
        </Modal>
    );
}

/** Bouton « guide » d'un dépôt (Réglages) : nombre de commentaires en attente, dialogue des consignes. */
export function GuideButton({ repo }: { repo: Repo }): ReactElement {
    const [open, setOpen] = useState(false);
    const [pending, setPending] = useState<number | undefined>();
    useEffect(() => {
        if (open) return;
        api.guide(repo.id)
            .then((s) => setPending(s.pending))
            .catch(() => undefined);
    }, [repo.id, open]);
    return (
        <>
            <button className="small" onClick={() => setOpen(true)} title="Turn your review comments into the repository's instructions and docs">
                guide{pending ? ` (${pending} new)` : ''}
            </button>
            {open && <GuideDialog repo={repo} onClose={() => setOpen(false)} />}
        </>
    );
}
