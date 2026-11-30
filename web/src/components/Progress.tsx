import type { ReactElement } from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import type { Operation } from '../store';
import type { ProgressStep, Run } from '../../../shared/protocol';

const DONE_VISIBLE_MS = 4000;

function patch(opId: string, update: (op: Operation) => Partial<Operation>): void {
    useStore.setState((s) => ({ operations: s.operations.map((o) => (o.opId === opId ? { ...o, ...update(o) } : o)) }));
}

function remove(opId: string): void {
    useStore.setState((s) => ({ operations: s.operations.filter((o) => o.opId !== opId), openOperation: s.openOperation === opId ? null : s.openOperation }));
}

/** Clé d'une opération qui lance (ou rouvre) l'implémentation d'une issue. */
export const implementKey = (repoId: number, number: number): string => `implement:${repoId}:${number}`;

/** Une de ces opérations en cours occupe l'une des clés (les échecs affichés n'occupent plus rien). */
export function busyIn(operations: Operation[], keys: string[]): boolean {
    return operations.some((o) => !o.error && !o.done && o.keys.some((k) => keys.includes(k)));
}

export function isBusy(...keys: string[]): boolean {
    return busyIn(useStore.getState().operations, keys);
}

/** Pour griser le bouton qui relancerait une opération en cours. */
export function useBusy(...keys: string[]): boolean {
    return useStore((s) => busyIn(s.operations, keys));
}

/**
 * Lance une opération longue côté serveur (ouverture d'une PR, implémentation, lot…) en arrière-plan :
 * elle s'affiche dans le dock en bas à gauche avec ses étapes, diffusées par le serveur sous `opId`,
 * sans rien bloquer d'autre. `keys` : ce qu'elle occupe, pour griser les boutons qui la relanceraient
 * (`useBusy`) ; relancée quand même, elle échoue tout de suite. En cas d'échec son détail s'ouvre avec
 * l'erreur et propose « Réessayer » (l'opération repart, l'appelant reçoit son résultat) ou « Fermer »
 * (l'erreur est relancée).
 */
export async function withProgress<T>(title: string, work: (opId: string) => Promise<T>, options: { keys?: string[] } = {}): Promise<T> {
    const keys = options.keys ?? [];
    if (keys.length > 0 && isBusy(...keys)) {
        useStore.getState().notify(`${title}: already in progress (see the bottom left)`, { kind: 'info' });
        throw new Error(`${title}: already in progress`);
    }
    const startedAt = Date.now();
    for (;;) {
        const opId = crypto.randomUUID();
        useStore.setState((s) => ({ operations: [...s.operations, { opId, title, keys, steps: [], startedAt }] }));
        try {
            const result = await work(opId);
            patch(opId, (op) => ({ done: true, steps: op.steps.map((step) => (step.state === 'running' ? { ...step, state: 'done' as const } : step)) }));
            window.setTimeout(() => remove(opId), DONE_VISIBLE_MS);
            return result;
        } catch (error) {
            const retry = await new Promise<boolean>((resolve) => {
                const op = useStore.getState().operations.find((o) => o.opId === opId);
                if (!op) {
                    resolve(false);
                    return;
                }
                const failed = op.steps.some((step) => step.state === 'failed');
                // Échec avant toute étape (serveur injoignable…) : une étape pour porter le message.
                const steps: ProgressStep[] = failed ? op.steps : op.steps.map((step) => (step.state === 'running' ? { ...step, state: 'failed' as const, detail: String(error) } : step));
                if (!steps.some((step) => step.state === 'failed')) steps.push({ label: 'Failed', state: 'failed', detail: String(error) });
                patch(opId, () => ({ steps, error: String(error), retry: () => resolve(true), dismiss: () => resolve(false) }));
                useStore.setState({ openOperation: opId });
            });
            remove(opId);
            if (!retry) throw error;
        }
    }
}

/**
 * Vue affichée au lancement d'une opération : à la fin, on n'y bascule sur l'onglet obtenu que si
 * l'utilisateur n'est pas allé ailleurs entre-temps (sinon un toast propose de l'ouvrir).
 */
export function viewAtStart(): () => boolean {
    const { page, activeRunId } = useStore.getState();
    return () => {
        const now = useStore.getState();
        return now.page === page && now.activeRunId === activeRunId;
    };
}

/** Affiche l'onglet obtenu par une opération en arrière-plan, ou le propose si on a changé de vue. */
export function revealRun(run: Run, stayed: () => boolean, label: string): void {
    const store = useStore.getState();
    store.upsertRun(run);
    if (stayed()) store.setActive(run.id);
    else store.notify(`${label}: ready`, { kind: 'success', action: { label: 'Open', run: () => useStore.getState().setActive(run.id) } });
}

function seconds(since: string | number | undefined, now: number): string {
    if (since === undefined) return '';
    const start = typeof since === 'number' ? since : Date.parse(since);
    const s = Math.max(0, Math.round((now - start) / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

const ICONS: Record<ProgressStep['state'], string> = { pending: '○', running: '', done: '✓', failed: '✗' };

function useNow(active: boolean): number {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!active) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [active]);
    return now;
}

function stateOf(op: Operation): 'running' | 'done' | 'failed' {
    return op.error !== undefined ? 'failed' : op.done ? 'done' : 'running';
}

/** Détail d'une opération : ses étapes, et Réessayer / Fermer si elle a échoué. */
function OperationCard({ op, anchor, onClose }: { op: Operation; anchor: DOMRect | null; onClose: () => void }): ReactElement {
    const state = stateOf(op);
    const now = useNow(state === 'running');
    const current = useRef<HTMLLIElement>(null);
    const runningLabel = op.steps.find((s) => s.state === 'running' || s.state === 'failed')?.label;
    const steps = op.steps.length > 0 ? op.steps : [{ label: 'Sending the request to the server', state: state === 'running' ? ('running' as const) : ('done' as const) }];

    // Longue liste (lot de 20 issues…) : l'étape en cours reste visible.
    useEffect(() => {
        current.current?.scrollIntoView({ block: 'nearest' });
    }, [runningLabel]);

    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const style = anchor ? { left: anchor.right + 8, bottom: Math.max(8, window.innerHeight - anchor.bottom) } : undefined;
    const close = (): void => {
        if (op.dismiss) op.dismiss();
        onClose();
    };

    return (
        <div className={`progress-card progress-popover ${state}`} style={style} role="dialog" aria-label={op.title}>
            <div className="progress-title">
                {state === 'failed' ? <span className="progress-icon failed">✗</span> : state === 'done' ? <span className="progress-icon done">✓</span> : <span className="spinner" />}
                <span>{op.title}</span>
                <span className="spacer" />
                <span className="progress-time">{seconds(op.startedAt, now)}</span>
                <button className="small" onClick={onClose} title="Hide (the operation goes on)">
                    ×
                </button>
            </div>
            {steps.length > 6 && (
                <div className="muted progress-summary">
                    {steps.filter((s) => s.state === 'done').length} / {steps.length} steps
                </div>
            )}
            <ol className="progress-steps">
                {steps.map((step) => (
                    <li key={step.label} ref={step.label === runningLabel ? current : undefined} className={`progress-step ${step.state}`}>
                        <span className="progress-icon">{step.state === 'running' ? <span className="spinner small" /> : ICONS[step.state]}</span>
                        <span className="progress-label">
                            {step.label}
                            {step.detail && <span className="progress-detail">{step.detail}</span>}
                        </span>
                        <span className="progress-time">{step.state === 'running' ? seconds(step.startedAt, now) : ''}</span>
                    </li>
                ))}
            </ol>
            {state === 'failed' && (
                <div className="progress-actions">
                    <button onClick={close}>Close</button>
                    {op.retry && (
                        <button className="primary" onClick={op.retry} autoFocus>
                            Retry
                        </button>
                    )}
                </div>
            )}
            {state === 'running' && <div className="muted progress-hint">Runs in the background: you can keep working. Creating a worktree on a large repository can take a minute.</div>}
        </div>
    );
}

/** Avancement en une ligne : étapes faites / prévues, ou l'étape en cours. */
function summary(op: Operation): string {
    if (op.error !== undefined) return 'failed';
    if (op.done) return 'done';
    const total = op.steps.length;
    const done = op.steps.filter((s) => s.state === 'done').length;
    if (total > 1) return `${done}/${total}`;
    return op.steps.find((s) => s.state === 'running')?.label ?? 'starting…';
}

/**
 * Dock des opérations en arrière-plan, en bas du rail : une pastille par opération (avancement),
 * un clic déplie ses étapes à côté. Une opération en échec se déplie d'elle-même.
 */
export function ProgressDock({ collapsed }: { collapsed: boolean }): ReactElement | null {
    const operations = useStore((s) => s.operations);
    const openId = useStore((s) => s.openOperation);
    const [anchor, setAnchor] = useState<DOMRect | null>(null);
    const items = useRef(new Map<string, HTMLButtonElement>());
    const open = operations.find((o) => o.opId === openId) ?? null;

    useLayoutEffect(() => {
        const el = openId ? items.current.get(openId) : undefined;
        setAnchor(el ? el.getBoundingClientRect() : null);
    }, [openId, operations.length, collapsed]);

    if (operations.length === 0) return null;
    const toggle = (opId: string): void => useStore.setState((s) => ({ openOperation: s.openOperation === opId ? null : opId }));

    return (
        <div className={`progress-dock ${collapsed ? 'collapsed' : ''}`} aria-label="Operations in progress">
            {operations.map((op) => {
                const state = stateOf(op);
                return (
                    <button
                        key={op.opId}
                        ref={(el) => {
                            if (el) items.current.set(op.opId, el);
                            else items.current.delete(op.opId);
                        }}
                        className={`progress-pill ${state} ${openId === op.opId ? 'open' : ''}`}
                        onClick={() => toggle(op.opId)}
                        title={`${op.title} — ${summary(op)} (click for the steps)`}
                    >
                        {state === 'running' ? <span className="spinner small" /> : <span className={`progress-icon ${state}`}>{state === 'done' ? '✓' : '✗'}</span>}
                        {!collapsed && (
                            <>
                                <span className="progress-pill-title">{op.title}</span>
                                <span className="progress-pill-count">{summary(op)}</span>
                            </>
                        )}
                    </button>
                );
            })}
            {open && <OperationCard op={open} anchor={anchor} onClose={() => useStore.setState({ openOperation: null })} />}
        </div>
    );
}
