import type { ReactElement } from 'react';
import { useEffect } from 'react';
import { create } from 'zustand';
import { useStore } from '../../store';
import { Modal } from '../Modal';
import type { EnglishReview } from '../../../../shared/protocol';

/**
 * English coach: each message typed in the composer is checked by a small model before it goes to
 * the agent (see server/english.ts). Mistakes are fixed, a message in another language is
 * translated, and the last review of each tab is shown behind a button above the composer.
 */

const ENABLED_KEY = 'clauded.englishCoach';

function readEnabled(): boolean {
    try {
        return localStorage.getItem(ENABLED_KEY) !== 'off';
    } catch {
        return true;
    }
}

interface CoachState {
    /** On by default; turned off in Settings. */
    enabled: boolean;
    /** Last review of each tab. */
    reviews: Record<number, EnglishReview>;
    /** Tabs whose message is being checked. */
    checking: Record<number, boolean>;
    /** Tab whose review is open in the modal. */
    openFor: number | null;
    setEnabled(on: boolean): void;
    open(runId: number | null): void;
}

export const useCoach = create<CoachState>((set) => ({
    enabled: readEnabled(),
    reviews: {},
    checking: {},
    openFor: null,
    setEnabled: (on) => {
        try {
            localStorage.setItem(ENABLED_KEY, on ? 'on' : 'off');
        } catch {
            // storage unavailable: the choice lasts until reload
        }
        set({ enabled: on });
    },
    open: (runId) => set({ openFor: runId }),
}));

async function fetchReview(runId: number, text: string): Promise<EnglishReview> {
    const response = await fetch(`/api/runs/${runId}/english`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
    });
    const body = (await response.json().catch(() => ({}))) as EnglishReview & { error?: string };
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    return body;
}

/**
 * Checks the developer's own text before it is sent and returns the text to send (corrected or
 * translated). Never throws: if the check fails, the message goes out as written.
 */
export async function coachMessage(runId: number, text: string): Promise<string> {
    const coach = useCoach.getState();
    if (!coach.enabled || !text.trim()) return text;
    useCoach.setState((s) => ({ checking: { ...s.checking, [runId]: true } }));
    try {
        const review = await fetchReview(runId, text);
        if (review.status === 'skipped') return text;
        useCoach.setState((s) => ({ reviews: { ...s.reviews, [runId]: review } }));
        const notify = useStore.getState().notify;
        const see = { label: 'See', run: () => useCoach.getState().open(runId) };
        if (review.status === 'translated') {
            notify('Please write in English: your message was translated before being sent.', { kind: 'error', runId, action: see, key: `english-${runId}` });
        } else if (review.status === 'failed') {
            notify(`English check failed, message sent as written: ${review.note ?? ''}`, { kind: 'info', runId, key: `english-${runId}` });
        }
        return review.sent;
    } catch (error) {
        useStore.getState().notify(`English check failed, message sent as written: ${String(error)}`, { kind: 'info', runId, key: `english-${runId}` });
        return text;
    } finally {
        useCoach.setState((s) => {
            const checking = { ...s.checking };
            delete checking[runId];
            return { checking };
        });
    }
}

function summary(review: EnglishReview): { label: string; className: string; title: string } {
    switch (review.status) {
        case 'translated':
            return { label: 'Translated', className: 'error', title: 'Your last message was not in English: it was translated before being sent' };
        case 'corrected':
            return { label: `${review.fixes.length} fix${review.fixes.length === 1 ? '' : 'es'}`, className: 'warn', title: 'Your last message had English mistakes: the corrected version was sent' };
        case 'failed':
            return { label: 'Not checked', className: 'muted', title: 'The English check failed: the message was sent as written' };
        default:
            return { label: 'English OK', className: 'ok', title: 'No mistakes in your last message' };
    }
}

/** Button above the composer: state of the last review; a click opens the details. */
export function EnglishCoachButton({ runId }: { runId: number }): ReactElement | null {
    const enabled = useCoach((s) => s.enabled);
    const review = useCoach((s) => s.reviews[runId]);
    const checking = useCoach((s) => s.checking[runId] ?? false);
    const openFor = useCoach((s) => s.openFor);
    const open = useCoach((s) => s.open);
    // After a page reload: the server still has the last review of the tab.
    useEffect(() => {
        if (!enabled || useCoach.getState().reviews[runId]) return;
        void fetch(`/api/runs/${runId}/english`)
            .then((r) => (r.ok ? (r.json() as Promise<EnglishReview | null>) : null))
            .then((last) => {
                if (last && !useCoach.getState().reviews[runId]) useCoach.setState((s) => ({ reviews: { ...s.reviews, [runId]: last } }));
            })
            .catch(() => undefined);
    }, [enabled, runId]);
    if (!enabled || (!review && !checking)) return null;
    const info = review ? summary(review) : null;
    return (
        <>
            {checking ? (
                <span className="english-coach muted" title="A small model is checking your English before sending">
                    <span className="spinner small" /> Checking English…
                </span>
            ) : (
                info && (
                    <button className={`english-coach ${info.className}`} onClick={() => open(runId)} title={info.title}>
                        {review?.status === 'ok' ? '✓' : review?.status === 'translated' ? '⚠︎' : '✎'} {info.label}
                    </button>
                )
            )}
            {openFor === runId && review && <EnglishReviewModal review={review} onClose={() => open(null)} />}
        </>
    );
}

function EnglishReviewModal({ review, onClose }: { review: EnglishReview; onClose: () => void }): ReactElement {
    return (
        <Modal className="english-modal" onClose={onClose}>
            <div className="batch-head">
                <strong>English check · last message</strong>
                <span className="spacer" />
                <button className="small" onClick={onClose} title="Close">
                    ×
                </button>
            </div>
            <div className="english-body">
                {review.status === 'translated' && <p className="english-alert">Your message was not written in English. It was translated, and the translation below is what the agent received. Try to write in English next time!</p>}
                {review.status === 'ok' && <p className="muted">No mistakes: your message was sent as written. Well done!</p>}
                {review.status === 'failed' && <p className="muted">The check failed ({review.note}); your message was sent as written.</p>}
                {review.fixes.length > 0 && (
                    <>
                        <h4>Corrections</h4>
                        <ul className="english-fixes">
                            {review.fixes.map((fix, i) => (
                                <li key={i}>
                                    <del>{fix.from}</del> → <ins>{fix.to}</ins>
                                    {fix.why && <span className="muted"> · {fix.why}</span>}
                                </li>
                            ))}
                        </ul>
                    </>
                )}
                <h4>You wrote</h4>
                <pre className="english-text">{review.original}</pre>
                {review.sent !== review.original && (
                    <>
                        <h4>Sent to the agent</h4>
                        <pre className="english-text">{review.sent}</pre>
                    </>
                )}
            </div>
        </Modal>
    );
}

/** Settings page: turn the coach on or off (on by default). */
export function EnglishCoachSetting(): ReactElement {
    const enabled = useCoach((s) => s.enabled);
    const setEnabled = useCoach((s) => s.setEnabled);
    return (
        <label className="english-setting">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span>
                <strong>English coach</strong>
                <span className="muted">
                    {' '}
                    — before each message you type is sent, a small model (Haiku) fixes English mistakes, or translates the message if it is not in English. The last correction of each chat is shown in a button above the composer.
                </span>
            </span>
        </label>
    );
}
