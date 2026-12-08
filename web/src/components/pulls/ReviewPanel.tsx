import type { ReactElement } from 'react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCached } from '../../cache';
import { api } from '../../api';
import { reviewKey, useStore } from '../../store';
import { DiffBrowser, DiffSummary, type Anchor, type DiffNote } from '../DiffView';
import { Markdown } from '../Markdown';
import { ViewSwitch } from '../ViewSwitch';
import { timeAgo } from '../issues/IssueBody';
import { send } from '../../ws';
import { codeAt, isCommentable, parseDiff, type DiffFile } from '../../../../shared/diff';
import type { DraftLabel, DraftSide, FalsePositiveSuggestion, FeedbackStatus, StyleFeedback, FalsePositivesInfo, ReviewDraft, ReviewEvent, ReviewState } from '../../../../shared/protocol';
import { ErrorBox, retryAction, useRetry } from '../ErrorBox';

const LABELS: DraftLabel[] = ['bloquant', 'à corriger', 'détail', 'question'];
/** Libellé affiché (et cité à Claude) d'un label de brouillon ; la valeur stockée reste la clé. */
const LABEL_TEXT: Record<string, string> = { bloquant: 'blocking', 'à corriger': 'to fix', détail: 'nit', question: 'question' };
const labelText = (label: string): string => LABEL_TEXT[label] ?? label;
const EVENTS: Array<{ value: ReviewEvent; label: string }> = [
    { value: 'PENDING', label: 'Pending on GitHub (you submit it there)' },
    { value: 'COMMENT', label: 'Comment' },
    { value: 'APPROVE', label: 'Approve' },
    { value: 'REQUEST_CHANGES', label: 'Request changes' },
];

/** Lignes du diff que vise un brouillon (avec leur préfixe `+`/`-`/` `), pour le citer dans le chat. */
function codeOf(files: DiffFile[], draft: ReviewDraft): string {
    return codeAt(files, draft);
}

/** Message envoyé au chat pour discuter d'un brouillon : où il est, le code, le commentaire, la question. */
export function discussDraftPrompt(draft: ReviewDraft, code: string, question: string): string {
    const where = `\`${draft.path}\` ${rangeLabel(draft.side, draft.startLine, draft.line)}`;
    return [
        `About the draft review comment on ${where}${draft.label ? ` (${labelText(draft.label)})` : ''}, written by ${draft.source === 'claude' ? 'you' : 'me'}:`,
        '',
        ...(code ? ['```diff', code, '```', ''] : []),
        draft.body
            .trim()
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        '',
        question.trim(),
        '',
        'If it needs changing, propose the new comment text exactly as it would be published; I will update the draft.',
    ].join('\n');
}

const labelClass = (label: DraftLabel | null): string => (label ? `draft-label label-${LABELS.indexOf(label)}` : 'draft-label');

function LabelSelect({ value, onChange }: { value: DraftLabel | null; onChange: (label: DraftLabel | null) => void }): ReactElement {
    return (
        <select className="small-select" value={value ?? ''} onChange={(e) => onChange((e.target.value || null) as DraftLabel | null)}>
            <option value="">no label</option>
            {LABELS.map((label) => (
                <option key={label} value={label}>
                    {labelText(label)}
                </option>
            ))}
        </select>
    );
}

interface DraftCardProps {
    draft: ReviewDraft;
    outside: boolean;
    onSave: (patch: Partial<Pick<ReviewDraft, 'body' | 'label'>>) => Promise<void>;
    onDelete: () => Promise<void>;
    /** Envoie une question sur ce brouillon au chat de l'onglet (absent : pas de chat). */
    onDiscuss?: ((question: string) => void) | undefined;
    /** Rejet d'un commentaire de Claude, noté dans les faux positifs du skill (absent : pas de fichier). */
    reject?: RejectActions | undefined;
}

interface RejectActions {
    /** Nom du fichier, pour les libellés. */
    file: string;
    suggest: (reason: string) => Promise<FalsePositiveSuggestion>;
    /** Ajoute la ligne relue au fichier, puis supprime le brouillon. */
    confirm: (line: string) => Promise<void>;
}

/**
 * Rejet en deux temps : la raison, puis la ligne proposée par le petit modèle, modifiable, qui ne
 * part dans le fichier du skill qu'une fois validée.
 */
function RejectForm({ reject, onClose }: { reject: RejectActions; onClose: () => void }): ReactElement {
    const notify = useStore((s) => s.notify);
    const [reason, setReason] = useState('');
    const [suggestion, setSuggestion] = useState<FalsePositiveSuggestion | null>(null);
    const [line, setLine] = useState('');
    const [busy, setBusy] = useState(false);

    const suggest = async (): Promise<void> => {
        setBusy(true);
        try {
            const result = await reject.suggest(reason);
            setSuggestion(result);
            setLine(result.line);
        } catch (error) {
            notify(`No suggestion: ${String(error instanceof Error ? error.message : error)}`);
        } finally {
            setBusy(false);
        }
    };

    const confirm = async (): Promise<void> => {
        if (!line.trim()) return;
        setBusy(true);
        try {
            await reject.confirm(line);
        } catch (error) {
            notify(String(error instanceof Error ? error.message : error));
            setBusy(false);
        }
    };

    if (!suggestion) {
        return (
            <div className="draft-discuss">
                <textarea
                    autoFocus
                    rows={2}
                    value={reason}
                    disabled={busy}
                    placeholder="Why isn't it a problem? (Enter to get the line to add)"
                    onChange={(e) => setReason(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void suggest();
                        }
                        if (e.key === 'Escape') onClose();
                    }}
                />
                <div className="draft-actions">
                    <button className="small primary" disabled={busy} onClick={() => void suggest()} title={`A small model turns the comment and your reason into a general rule for ${reject.file}; you review it before it is added`}>
                        {busy ? 'Writing the line…' : 'Suggest the line'}
                    </button>
                    <button className="small" disabled={busy} onClick={onClose}>
                        Cancel
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="draft-discuss">
            <div className="muted">{suggestion.duplicate ? `Already in ${reject.file}: confirming only deletes the draft.` : `Line to add to ${reject.file} (editable):`}</div>
            <textarea
                autoFocus
                rows={Math.min(5, Math.max(2, Math.ceil(line.length / 90)))}
                value={line}
                disabled={busy}
                onChange={(e) => setLine(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void confirm();
                    }
                    if (e.key === 'Escape') onClose();
                }}
            />
            <div className="draft-actions">
                <button className="small primary" disabled={busy || !line.trim()} onClick={() => void confirm()}>
                    {suggestion.duplicate ? 'Delete the draft' : 'Add & delete the draft'}
                </button>
                <button className="small" disabled={busy} onClick={() => setSuggestion(null)}>
                    Back
                </button>
                <button className="small" disabled={busy} onClick={onClose}>
                    Cancel
                </button>
            </div>
        </div>
    );
}

function DraftCard({ draft, outside, onSave, onDelete, onDiscuss, reject }: DraftCardProps): ReactElement {
    const [editing, setEditing] = useState(false);
    const [rejecting, setRejecting] = useState(false);
    const [text, setText] = useState(draft.body);
    const [discussing, setDiscussing] = useState(false);
    const [question, setQuestion] = useState('');
    const [sent, setSent] = useState(false);

    const discuss = (): void => {
        if (!onDiscuss || !question.trim()) return;
        onDiscuss(question);
        setQuestion('');
        setDiscussing(false);
        setSent(true);
    };
    useEffect(() => setText(draft.body), [draft.body]);

    const save = async (): Promise<void> => {
        if (text !== draft.body) await onSave({ body: text });
        setEditing(false);
    };

    return (
        <div className={`draft ${outside ? 'outside' : ''}`}>
            <div className="draft-head">
                <span className={labelClass(draft.label)}>{draft.label ? labelText(draft.label) : 'no label'}</span>
                <span className="muted">
                    {draft.source === 'claude' ? 'Claude' : 'me'} · {draft.side === 'LEFT' ? 'old ' : ''}L{draft.startLine !== null ? `${draft.startLine}-` : ''}
                    {draft.line}
                </span>
                {outside && <span className="warn">outside the diff: will go in the review body</span>}
                <span className="spacer" />
                {sent && !discussing && <span className="muted">sent to chat ✓</span>}
                {onDiscuss && !discussing && (
                    <button className="small" onClick={() => setDiscussing(true)} title="Ask about this comment in the PR chat">
                        discuss
                    </button>
                )}
                <LabelSelect value={draft.label} onChange={(label) => void onSave({ label })} />
                {!editing && (
                    <button className="small" onClick={() => setEditing(true)}>
                        edit
                    </button>
                )}
                {reject && !rejecting && (
                    <button className="small" onClick={() => setRejecting(true)} title={`Reject this comment and add a line to the skill's ${reject.file} so it stops raising it`}>
                        reject
                    </button>
                )}
                <button className="small danger" onClick={() => void onDelete()} title="Delete this draft">
                    ×
                </button>
            </div>
            {editing ? (
                <div className="draft-edit">
                    <textarea value={text} onChange={(e) => setText(e.target.value)} rows={Math.min(14, Math.max(3, text.split('\n').length + 1))} autoFocus />
                    <div className="draft-actions">
                        <button className="small primary" onClick={() => void save()}>
                            Save
                        </button>
                        <button
                            className="small"
                            onClick={() => {
                                setText(draft.body);
                                setEditing(false);
                            }}
                        >
                            Cancel
                        </button>
                    </div>
                </div>
            ) : (
                <div className="draft-body" onDoubleClick={() => setEditing(true)}>
                    {draft.body.trim() ? <Markdown text={draft.body} /> : <span className="muted">(empty)</span>}
                </div>
            )}
            {rejecting && reject && <RejectForm reject={reject} onClose={() => setRejecting(false)} />}
            {discussing && (
                <div className="draft-discuss">
                    <textarea
                        autoFocus
                        rows={2}
                        value={question}
                        placeholder="Your question or remark about this comment (Enter to send to chat)"
                        onChange={(e) => setQuestion(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                discuss();
                            }
                            if (e.key === 'Escape') setDiscussing(false);
                        }}
                    />
                    <div className="draft-actions">
                        <button className="small primary" disabled={!question.trim()} onClick={discuss} title="Sends the comment, the targeted code lines and your question to the chat">
                            Send to chat
                        </button>
                        <button className="small" onClick={() => setDiscussing(false)}>
                            Cancel
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

function NewDraft({ anchor, onAdd, onCancel }: { anchor: Anchor; onAdd: (body: string, label: DraftLabel | null) => Promise<void>; onCancel: () => void }): ReactElement {
    const [text, setText] = useState('');
    const [label, setLabel] = useState<DraftLabel | null>(null);
    return (
        <div className="draft new">
            <div className="draft-head">
                <span className="muted">
                    New comment · {rangeLabel(anchor.side, anchor.startLine, anchor.line)}
                </span>
                <span className="spacer" />
                <LabelSelect value={label} onChange={setLabel} />
            </div>
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} autoFocus placeholder="Comment (markdown, ```suggestion supported)" />
            <div className="draft-actions">
                <button className="small primary" disabled={!text.trim()} onClick={() => void onAdd(text, label)}>
                    Add
                </button>
                <button className="small" onClick={onCancel}>
                    Cancel
                </button>
            </div>
        </div>
    );
}

/** Plage de lignes ciblée par un commentaire : `L12`, `ancienne L7-9`. */
function rangeLabel(side: DraftSide, startLine: number | null | undefined, line: number): string {
    return `${side === 'LEFT' ? 'old ' : ''}L${startLine != null && startLine < line ? `${startLine}-` : ''}${line}`;
}

/** Message envoyé au chat pour faire corriger des brouillons : où, le code visé, le commentaire. */
/**
 * Message envoyé au chat pour corriger des brouillons. Avec `ids` (commentaires gardés par l'app),
 * chaque commentaire porte son id et l'agent enregistre sa réponse à chacun (outil de l'app), pour
 * l'historique des commentaires et les consignes du dépôt.
 */
export function fixDraftsPrompt(drafts: ReviewDraft[], files: DiffFile[], ids: Array<number | null> = []): string {
    const n = drafts.length;
    const tracked = ids.some((id) => id !== null);
    const lines = [
        `Here ${n > 1 ? `are ${n} review comments` : 'is a review comment'} on the diff. Address ${n > 1 ? 'them' : 'it'}: fix what needs fixing, answer the questions.`,
        tracked
            ? `Then post your reply in each comment's thread with the \`${ANSWER_TOOL}\` tool, in one call (I read the replies under each comment in the diff and may answer there): \`done\` with a few words on what you changed ("Implemented" is enough when obvious), \`answered\` for a question or a remark that called for an answer rather than a change, \`partial\` or \`declined\` with the reason. Finally, give a short summary here.`
            : "For any remark you don't act on, explain why in your summary.",
        '',
        '<review_comments>',
    ];
    drafts.forEach((draft, i) => {
        const code = codeOf(files, draft);
        const id = ids[i];
        lines.push(
            `### ${id != null ? `[c${id}] ` : ''}\`${draft.path}\` ${rangeLabel(draft.side, draft.startLine, draft.line)}${draft.label ? ` (${labelText(draft.label)})` : ''}${draft.source === 'claude' ? ' · written by you during the review' : ''}`,
            ...(code ? ['```diff', code, '```'] : []),
            draft.body.trim(),
            '',
        );
    });
    lines.push('</review_comments>');
    return lines.join('\n');
}

/** Nom de l'outil de l'app qui enregistre les réponses (voir server/sessions/appTools.ts). */
const ANSWER_TOOL = 'mcp__clauded__answer_review_comments';

const STATUS_TEXT: Record<FeedbackStatus, string> = { sent: 'waiting for Claude', done: 'done', partial: 'partly done', answered: 'answered', declined: 'declined' };

/** Message envoyé au chat quand je réponds dans le fil d'un commentaire : le fil entier, pour le contexte. */
export function threadReplyPrompt(thread: StyleFeedback): string {
    const where = `\`${thread.path}\` ${rangeLabel(thread.side, thread.startLine, thread.line)}`;
    const messages = [`**Me:** ${thread.body.trim()}`, ...thread.replies.map((r) => (r.author === 'agent' ? `**You${r.status ? ` (${r.status})` : ''}:** ${r.body.trim()}` : `**Me:** ${r.body.trim()}`))];
    return [
        `I replied in the review thread [c${thread.id}] on ${where}:`,
        '',
        ...(thread.code ? ['```diff', thread.code, '```', ''] : []),
        '<review_thread>',
        messages.join('\n\n'),
        '</review_thread>',
        '',
        `Answer my last message (change the code if it asks for it), then post your reply in the thread with the \`${ANSWER_TOOL}\` tool (id ${thread.id}). In the chat, one line is enough.`,
    ].join('\n');
}

/**
 * Fils des commentaires envoyés au chat de l'onglet (relus à la fin de chaque tour de Claude, quand
 * il a pu y répondre) ; `update` remplace un fil modifié ici (réponse, résolution).
 */
function useThreads(runId: number | undefined, runState: string | undefined, reloadKey: number): { threads: StyleFeedback[]; update: (thread: StyleFeedback) => void } {
    const [threads, setThreads] = useState<StyleFeedback[]>([]);
    useEffect(() => {
        if (runId === undefined || runState === 'running' || runState === 'starting') return;
        let live = true;
        api.runComments(runId)
            .then((list) => live && setThreads(list))
            .catch(() => undefined);
        return () => {
            live = false;
        };
    }, [runId, runState, reloadKey]);
    const update = useCallback((thread: StyleFeedback) => setThreads((list) => list.map((t) => (t.id === thread.id ? thread : t))), []);
    return { threads, update };
}

/**
 * Fil d'un commentaire envoyé au chat, sous sa ligne comme sur GitHub : mon commentaire, les réponses
 * de Claude (et les miennes), un champ pour répondre (envoyé au chat), et « Resolve » pour le replier.
 */
function CommentThread({ thread, outside, busy, onReply, onResolve }: { thread: StyleFeedback; outside: boolean; busy: boolean; onReply: (text: string) => Promise<void>; onResolve: (resolved: boolean) => void }): ReactElement {
    const [open, setOpen] = useState(thread.resolvedAt === null);
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    useEffect(() => setOpen(thread.resolvedAt === null), [thread.resolvedAt]);
    const last = thread.replies.at(-1);
    const waiting = !last || last.author === 'me';
    const where = `${thread.path}:${thread.startLine !== null && thread.startLine < thread.line ? `${thread.startLine}-${thread.line}` : thread.line}`;

    const reply = async (): Promise<void> => {
        if (!text.trim() || busy) return;
        setSending(true);
        try {
            await onReply(text.trim());
            setText('');
        } finally {
            setSending(false);
        }
    };

    if (!open) {
        return (
            <div className="thread resolved">
                <button className="link thread-toggle" onClick={() => setOpen(true)} title="Show the conversation">
                    ▸ {outside && <span className="mono">{where} · </span>}
                    Resolved · {thread.body.trim().split('\n')[0]?.slice(0, 90)}
                </button>
            </div>
        );
    }
    return (
        <div className={`thread ${waiting ? 'waiting' : ''}`}>
            <div className="thread-head">
                {outside && (
                    <span className="mono" title="The code has changed since: this line is no longer in the diff">
                        {where}
                    </span>
                )}
                <span className={`sent-comment-status status-${waiting ? 'sent' : thread.status}`}>{waiting ? STATUS_TEXT.sent : STATUS_TEXT[thread.status]}</span>
                <span className="spacer" />
                <button className="small" onClick={() => onResolve(thread.resolvedAt === null)} title={thread.resolvedAt === null ? 'Collapse this conversation' : 'Reopen this conversation'}>
                    {thread.resolvedAt === null ? 'Resolve' : 'Unresolve'}
                </button>
            </div>
            <div className="thread-message me">
                <div className="thread-author">
                    You{thread.label ? ` · ${labelText(thread.label)}` : ''} <span className="muted">· {timeAgo(thread.createdAt)}</span>
                </div>
                <Markdown text={thread.body} />
            </div>
            {thread.replies.map((r) => (
                <div key={r.id} className={`thread-message ${r.author}`}>
                    <div className="thread-author">
                        {r.author === 'agent' ? 'Claude' : 'You'}
                        {r.author === 'agent' && r.status && <span className={`sent-comment-status status-${r.status}`}>{STATUS_TEXT[r.status]}</span>}
                        <span className="muted">· {timeAgo(r.createdAt)}</span>
                    </div>
                    <Markdown text={r.body} />
                </div>
            ))}
            <textarea
                className="thread-reply"
                rows={text ? 3 : 1}
                value={text}
                placeholder={busy ? 'Reply… (sent once Claude has finished its turn)' : 'Reply… (Enter to send to the chat, Shift+Enter for a new line)'}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void reply();
                    }
                }}
                disabled={sending}
            />
        </div>
    );
}

interface Props {
    repoId: number;
    /** Onglet qui affiche le panneau : permet d'envoyer les commentaires à son chat. */
    runId?: number;
    /** PR dont on prépare la review ; `null` : pas (encore) de PR, les commentaires restent attachés à l'onglet. */
    prNumber: number | null;
    /**
     * Diff montré : celui de la PR sur GitHub, ou les commits de l'onglet par rapport à sa base
     * (`refresh` change quand il faut le relire, par exemple à la fin d'un tour de Claude).
     */
    source: { kind: 'pr' } | { kind: 'local'; base: string; refresh: string };
    /**
     * PR ouverte dans un onglet avec worktree : le diff peut montrer, à la place de celui de GitHub,
     * celui du worktree avec ses changements pas commités ni poussés (`refresh` : quand le relire).
     */
    worktree?: { refresh: string };
}

const LOCAL_KEY = 'diff-with-local';

/** Préférence « avec les changements locaux » (oui par défaut), commune à tous les onglets. */
function readWithLocal(): boolean {
    try {
        return localStorage.getItem(LOCAL_KEY) !== '0';
    } catch {
        return true;
    }
}

/**
 * Diff commentable, façon « Files changed » de GitHub : brouillons sous leur ligne (écrits par la
 * session de review ou à la main, clic sur un numéro, Maj+clic pour une plage), puis soit envoyés au
 * chat pour que Claude les corrige, soit publiés sur la PR avec un verdict, en un seul appel.
 *
 * Les brouillons sont rangés par PR ; sans PR, sous la clé `-runId` (rattachés à la PR dès qu'elle existe).
 */
export function ReviewPanel({ repoId, runId, prNumber, source, worktree }: Props): ReactElement {
    const local = source.kind === 'local' ? source : null;
    // Clé des brouillons : la PR, sinon l'onglet (en négatif pour ne jamais croiser un numéro de PR).
    const scope = prNumber ?? -(runId ?? 0);
    const review = useStore((s) => s.reviews[reviewKey(repoId, scope)]);
    const runState = useStore((s) => (runId === undefined ? undefined : s.runs.find((r) => r.id === runId)?.state));
    const setReview = useStore((s) => s.setReview);
    const notify = useStore((s) => s.notify);
    const [adding, setAdding] = useState<Anchor | null>(null);
    const [publishing, setPublishing] = useState(false);
    const [sentKey, setSentKey] = useState(0);
    const [body, setBody] = useState('');
    // Faux positifs du skill de review : bouton « reject » sur les commentaires de Claude.
    const [falsePositives, setFalsePositives] = useState<FalsePositivesInfo | null>(null);

    const [attempt, retry] = useRetry();
    const [withLocal, setWithLocalState] = useState(readWithLocal);
    const setWithLocal = (value: boolean): void => {
        setWithLocalState(value);
        try {
            localStorage.setItem(LOCAL_KEY, value ? '1' : '0');
        } catch {
            // préférence non gardée
        }
    };
    // Diff du dossier de l'onglet (commits, et changements locaux si demandé) ; pour une PR, seulement
    // avec un worktree et les changements locaux, sinon celui de GitHub.
    const runDiff = runId !== undefined && (local !== null || (worktree !== undefined && withLocal));
    const localRefresh = local?.refresh ?? (runDiff ? worktree?.refresh : undefined);
    // Diff en cache côté page : un retour sur l'onglet le réaffiche aussitôt, puis le relit.
    const diffKey = runDiff ? `run-diff:${runId}:${local?.base ?? 'pr'}:${withLocal ? 'local' : 'commits'}` : prNumber !== null ? `pr-diff:${repoId}:${prNumber}` : null;
    const diffRead = useCached<{ patch: string; localFiles: string[] }>(diffKey, () =>
        runDiff ? api.diff(runId ?? 0, withLocal) : api.pullDiff(repoId, prNumber ?? 0).then((r) => ({ patch: r.patch, localFiles: [] })),
    );
    const patch = diffRead.data?.patch;
    const localFiles = useMemo(() => new Set(diffRead.data?.localFiles ?? []), [diffRead.data]);
    // Tous les changements (commités ou non, poussés ou non), ou seulement les commits (pour une PR : ce qu'a GitHub).
    const scopeSwitch =
        local !== null || worktree !== undefined ? (
            <ViewSwitch<'all' | 'committed'>
                label="Changes shown"
                value={withLocal ? 'all' : 'committed'}
                onChange={(v) => setWithLocal(v === 'all')}
                options={[
                    { value: 'all', label: 'With local changes', title: 'Everything in the worktree: commits, plus changes not committed or not pushed yet (files marked “local”)' },
                    local !== null
                        ? { value: 'committed', label: 'Committed', title: 'Only the commits of the branch (pushed or not)' }
                        : { value: 'committed', label: 'On GitHub', title: 'The PR diff on GitHub: only what is pushed' },
                ]}
            />
        ) : null;
    const loadDiff = diffRead.reload;
    const error = patch === undefined ? (diffRead.error ?? (diffKey === null ? 'no diff to show' : undefined)) : undefined;
    // Diff local : relu quand l'onglet le demande (fin d'un tour de Claude…), pas au premier rendu.
    const lastRefresh = useRef(localRefresh);
    useEffect(() => {
        if (lastRefresh.current !== localRefresh) loadDiff();
        lastRefresh.current = localRefresh;
    }, [localRefresh, loadDiff]);

    const isLocal = local !== null;
    useEffect(() => {
        // Diff local d'un onglet dont la branche a maintenant une PR : ses commentaires la rejoignent.
        const load = isLocal && prNumber !== null && runId !== undefined ? api.adoptDrafts(repoId, prNumber, runId) : api.review(repoId, scope);
        load.then(setReview).catch((e: unknown) => notify(String(e), { ...(runId !== undefined ? { runId } : {}), action: retryAction(retry) }));
    }, [repoId, scope, prNumber, runId, isLocal, setReview, notify, attempt, retry]);

    useEffect(() => setBody(review?.body ?? ''), [review?.body]);

    useEffect(() => {
        let live = true;
        api.falsePositives(repoId)
            .then((r) => live && setFalsePositives(r.info))
            .catch(() => undefined);
        return () => {
            live = false;
        };
    }, [repoId]);

    const files = useMemo(() => (patch?.trim() ? parseDiff(patch) : []), [patch]);
    const { threads, update: updateThread } = useThreads(runId, runState, sentKey);
    // Sous les lignes du diff : les fils des commentaires déjà envoyés, puis les brouillons.
    const drafts = review?.drafts;
    const notes = useMemo<DiffNote[]>(
        () => [...threads.map((t) => ({ key: `t${t.id}`, path: t.path, side: t.side, line: t.line })), ...(drafts ?? []).map((d) => ({ key: `d${d.id}`, path: d.path, side: d.side, line: d.line }))],
        [threads, drafts],
    );

    const act = async (action: () => Promise<ReviewState>): Promise<void> => {
        try {
            setReview(await action());
        } catch (e) {
            notify(String(e), runId);
        }
    };

    const publish = async (): Promise<void> => {
        if (!review || prNumber === null) return;
        const verdict = EVENTS.find((e) => e.value === review.event)?.label ?? review.event;
        const count = review.drafts.length;
        if (!window.confirm(`Publish ${count} comment${count !== 1 ? 's' : ''} on GitHub?\nVerdict: ${verdict}`)) return;
        setPublishing(true);
        try {
            setReview(await api.publishReview(repoId, prNumber));
        } catch (e) {
            notify(String(e), runId);
        } finally {
            setPublishing(false);
        }
    };

    const sendToChat = async (): Promise<void> => {
        if (!review || runId === undefined) return;
        const drafts = review.drafts.filter((d) => d.body.trim());
        if (drafts.length === 0) return;
        // Gardés d'abord (historique avec les réponses de l'agent, consignes du dépôt) : leurs ids vont dans le message.
        const items = drafts.map((d) => ({ path: d.path, line: d.line, startLine: d.startLine, side: d.side, body: d.body, label: d.label, source: d.source, code: codeOf(files, d) }));
        const ids = await api
            .recordFeedback(repoId, { runId, prNumber, items })
            .then((r) => r.ids)
            .catch((e: unknown) => {
                notify(`Comments not kept in the history: ${String(e)}`, runId);
                return [];
            });
        send({ type: 'prompt', runId, text: fixDraftsPrompt(drafts, files, ids) });
        // Confiés à Claude : ils quittent les brouillons (sinon ils partiraient aussi à la publication).
        await act(() => api.deleteDrafts(repoId, scope, drafts.map((d) => d.id)));
        setSentKey((k) => k + 1);
        notify(`${drafts.length} comment${drafts.length !== 1 ? 's' : ''} sent to chat; Claude replies under each one in the diff.`, { kind: 'info', runId });
    };

    const replyInThread = async (thread: StyleFeedback, text: string): Promise<void> => {
        if (runId === undefined) return;
        try {
            const updated = await api.replyToComment(thread.id, text);
            updateThread(updated);
            send({ type: 'prompt', runId, text: threadReplyPrompt(updated) });
        } catch (e) {
            notify(String(e), runId);
            throw e;
        }
    };

    const resolveThread = (thread: StyleFeedback, resolved: boolean): void => {
        api.resolveComment(thread.id, resolved)
            .then(updateThread)
            .catch((e: unknown) => notify(String(e), runId));
    };

    // Clic : commente la ligne ; Maj+clic sur le même fichier et le même côté : étend jusqu'à elle.
    const onAdd = useCallback((anchor: Anchor, extend: boolean) => {
        setAdding((current) => {
            if (!extend || !current || current.path !== anchor.path || current.side !== anchor.side) return anchor;
            const from = current.startLine ?? current.line;
            const start = Math.min(from, anchor.line);
            const end = Math.max(from, anchor.line);
            return { ...anchor, line: end, startLine: start < end ? start : null };
        });
    }, []);

    if (error) return <ErrorBox error={error} onRetry={loadDiff} />;
    if (patch === undefined || !review) return <div className="muted pad">loading diff…</div>;
    if (local && !patch.trim()) {
        return (
            <div className="pad">
                <div className="review-row-top">{scopeSwitch}</div>
                <div className="muted">{withLocal ? `No changes relative to origin/${local.base}, committed or not.` : `No commits relative to origin/${local.base} (switch to “With local changes” to see uncommitted work).`}</div>
            </div>
        );
    }

    const outside = review.drafts.filter((d) => !isCommentable(files, d.path, d.side, d.line));
    // Fils dont la ligne n'est plus dans le diff (le code a changé depuis) : au-dessus du diff, comme les brouillons hors diff.
    const outsideThreads = threads.filter((t) => !isCommentable(files, t.path, t.side, t.line));
    const renderThread = (thread: StyleFeedback, isOutside = false): ReactElement => (
        <CommentThread key={`t${thread.id}`} thread={thread} outside={isOutside} busy={busy} onReply={(text) => replyInThread(thread, text)} onResolve={(resolved) => resolveThread(thread, resolved)} />
    );
    const renderNote = (note: DiffNote): ReactElement => {
        const id = Number(note.key.slice(1));
        const thread = note.key.startsWith('t') ? threads.find((t) => t.id === id) : undefined;
        if (thread) return renderThread(thread);
        const draft = review.drafts.find((d) => d.id === id);
        return draft ? renderDraft(draft) : <Fragment key={note.key} />;
    };
    const counts = LABELS.map((label) => ({ label, n: review.drafts.filter((d) => d.label === label).length })).filter((c) => c.n > 0);
    const toSend = review.drafts.filter((d) => d.body.trim()).length;
    const busy = runState === 'running' || runState === 'starting';

    const renderDraft = (draft: ReviewDraft, isOutside = false): ReactElement => (
        <DraftCard
            key={draft.id}
            draft={draft}
            outside={isOutside}
            onSave={(change) => act(() => api.patchDraft(repoId, scope, draft.id, change))}
            onDelete={() => act(() => api.deleteDraft(repoId, scope, draft.id))}
            onDiscuss={runId === undefined ? undefined : (question) => send({ type: 'prompt', runId, text: discussDraftPrompt(draft, codeOf(files, draft), question) })}
            reject={
                falsePositives && draft.source === 'claude'
                    ? {
                          file: 'false-positives.md',
                          suggest: (reason) => api.suggestFalsePositive(repoId, { comment: draft.body, reason, path: draft.path, code: codeOf(files, draft) }),
                          confirm: async (line) => {
                              setFalsePositives(await api.addFalsePositive(repoId, line));
                              await act(() => api.deleteDraft(repoId, scope, draft.id));
                          },
                      }
                    : undefined
            }
        />
    );
    const renderNew = (anchor: Anchor): ReactElement => (
        <NewDraft
            key="new"
            anchor={anchor}
            onCancel={() => setAdding(null)}
            onAdd={async (text, label) => {
                await act(() => api.addDraft(repoId, scope, { path: anchor.path, line: anchor.line, startLine: anchor.startLine ?? null, side: anchor.side, body: text, label }));
                setAdding(null);
            }}
        />
    );

    const reload = (
        <button className="small" onClick={loadDiff} title={local ? 'Reload the diff' : 'Reload the PR diff'}>
            ↻
        </button>
    );

    return (
        <div className="review">
            <div className="review-head">
                {local && (
                    <div className="review-row-top">
                        {scopeSwitch}
                        <span className="muted">
                            relative to <span className="mono">origin/{local.base}</span>
                        </span>
                        <span className="spacer" />
                        <DiffSummary files={files} />
                        {reload}
                    </div>
                )}
                {prNumber !== null && (
                    <div className="review-row-top">
                        {!local && scopeSwitch}
                        <select value={review.event} onChange={(e) => void act(() => api.patchReview(repoId, prNumber, { event: e.target.value as ReviewEvent }))}>
                            {EVENTS.map((e) => (
                                <option key={e.value} value={e.value}>
                                    {e.label}
                                </option>
                            ))}
                        </select>
                        <button disabled={publishing || (review.drafts.length === 0 && !review.body.trim() && review.event === 'PENDING')} onClick={() => void publish()} title={`Publishes the drafts as a review on PR #${prNumber}`}>
                            {publishing ? 'Publishing…' : `Publish on the PR (${review.drafts.length})`}
                        </button>
                        {!local && reload}
                    </div>
                )}
                {!local && <DiffSummary files={files} />}
                <div className="review-counts muted">
                    {review.drafts.length === 0 ? (
                        <span>
                            {!local && !review.importedAt ? 'No drafts yet: run the review, or click' : 'Click'} a line number to comment (drag over the numbers or Shift+click for several lines).
                            {prNumber === null && ' Without a PR, comments can only be sent to the chat.'}
                        </span>
                    ) : (
                        <>
                            {counts.map((c) => (
                                <span key={c.label} className={labelClass(c.label)}>
                                    {c.n} {labelText(c.label)}
                                </span>
                            ))}
                            {review.importedAt && <span>· Claude's review imported {timeAgo(review.importedAt)}</span>}
                        </>
                    )}
                    {falsePositives && (
                        <span title={falsePositives.path}>
                            {' '}
                            ·{' '}
                            <button className="link" onClick={() => void api.openFalsePositives(repoId).catch((e: unknown) => notify(String(e), runId))}>
                                {falsePositives.count} known false positive{falsePositives.count !== 1 ? 's' : ''}
                            </button>{' '}
                            in /{falsePositives.skill}
                        </span>
                    )}
                    {review.publishedAt && (
                        <span>
                            {' '}
                            · published {timeAgo(review.publishedAt)}
                            {review.publishedUrl && (
                                <>
                                    {' '}
                                    <a href={review.publishedUrl} target="_blank" rel="noreferrer">
                                        view on GitHub ↗
                                    </a>
                                </>
                            )}
                        </span>
                    )}
                </div>
                {runId !== undefined && toSend > 0 && (
                    <div className="review-send">
                        <button className="primary" disabled={busy} onClick={() => void sendToChat()} title={busy ? 'Wait for Claude to finish its turn' : 'Sends the comments (with the targeted lines) to the chat so Claude fixes them; they leave the drafts'}>
                            Send to chat to fix ({toSend})
                        </button>
                        {prNumber !== null && <span className="muted">or publish them on the PR</span>}
                    </div>
                )}
                {prNumber !== null && (
                    <textarea
                        className="review-body"
                        placeholder="Review body (optional)"
                        value={body}
                        rows={body ? 3 : 1}
                        onChange={(e) => setBody(e.target.value)}
                        onBlur={() => body !== review.body && void act(() => api.patchReview(repoId, prNumber, { body }))}
                    />
                )}
            </div>
            <DiffBrowser
                files={files}
                review={{ drafts: notes, adding, onAdd, renderDraft: renderNote, renderNew }}
                localFiles={localFiles}
                before={
                    outside.length + outsideThreads.length > 0 && (
                        <div className="review-outside">
                            <div className="sidebar-section">Outside the diff ({outside.length + outsideThreads.length})</div>
                            {outsideThreads.map((t) => renderThread(t, true))}
                            {outside.map((d) => renderDraft(d, true))}
                        </div>
                    )
                }
            />
        </div>
    );
}
