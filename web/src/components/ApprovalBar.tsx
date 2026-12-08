import '../styles/approvals.css';
import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { approve, approveDefault, askCommand, askDetail, askLabel, copyCommand, deny, hold, pendingPermissions, primaryAsk, useShownRuns } from '../approvals';
import { useStore } from '../store';
import { showRun } from '../ui';
import { send } from '../ws';
import { Icon } from './Icon';
import { repoName } from './Tabs';
import type { AskRequest } from '../../../shared/protocol';

/** Délai pendant lequel ↵ / Espace sont ignorés quand une nouvelle demande passe en tête. */
const ARM_MS = 450;

const KEYS_HINT = '⌥↵ or ⌥Space anywhere, ↵ or Space outside a text field, ↵ in an empty text field';

function editable(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

/** Secondes restantes avant l'auto-approbation, relues quatre fois par seconde. */
function useRemaining(autoAt: string | undefined): number | undefined {
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        if (!autoAt) return;
        const timer = setInterval(() => setNow(Date.now()), 250);
        return () => clearInterval(timer);
    }, [autoAt]);
    if (!autoAt) return undefined;
    return Math.max(0, Math.ceil((Date.parse(autoAt) - now) / 1000));
}

/**
 * Barre en haut de l'écran pour la demande de permission en tête, quel que soit l'onglet ou la page :
 * ↵ ou Espace l'approuve (hors d'un champ de saisie), C copie la commande. Une demande en cours
 * d'auto-approbation montre son compte à rebours et peut être suspendue.
 */
export function ApprovalBar(): ReactElement | null {
    const asks = useStore((s) => pendingPermissions(s.views));
    const shown = useShownRuns();
    const ask = primaryAsk(asks, shown);
    const armedAt = useRef(0);
    const current = useRef<AskRequest | undefined>(undefined);
    if (current.current?.id !== ask?.id) armedAt.current = Date.now() + ARM_MS;
    current.current = ask;

    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            const target = current.current;
            if (!target || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || editable(e.target)) return;
            // Une fenêtre ouverte (palette, dialogue) garde ses touches.
            if (document.querySelector('.modal-backdrop, [role="dialog"]')) return;
            const inBar = (e.target as HTMLElement | null)?.closest?.('.approval-bar');
            if ((e.key === 'Enter' || e.key === ' ') && !e.shiftKey) {
                if (inBar) return; // le bouton qui a le focus fait son propre clic
                e.preventDefault();
                if (Date.now() < armedAt.current) return;
                approveDefault(target);
            } else if (e.key.toLowerCase() === 'c' && !e.shiftKey) {
                e.preventDefault();
                void copyCommand(target);
            }
        };
        // Écouté en capture, avant les champs de saisie (le chat envoie sur ↵, quelle que soit la touche
        // de modification) :
        // - ⌥↵ (ou ⌥Espace) approuve partout, même dans un champ qui contient du texte ;
        // - ↵ dans un champ texte vide (qui n'enverrait rien) approuve aussi : le focus est presque
        //   toujours dans une saisie (chat, note de l'accueil).
        const onFieldEnter = (e: KeyboardEvent): void => {
            const target = current.current;
            const el = e.target as HTMLElement | null;
            // ⌥Espace = ⌥↵ (sur Mac, ⌥Espace ne tape qu'une espace insécable).
            const altSpace = e.altKey && e.code === 'Space';
            if (!target || (e.key !== 'Enter' && !altSpace) || e.shiftKey || e.metaKey || e.ctrlKey || e.isComposing) return;
            if (document.querySelector('.modal-backdrop, [role="dialog"]')) return;
            if (!e.altKey) {
                const field = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && ['text', 'search', ''].includes(el.type));
                if (!field || (el as HTMLInputElement | HTMLTextAreaElement).value.trim() !== '' || el.closest('.approval-bar')) return;
            }
            e.preventDefault();
            e.stopPropagation();
            if (Date.now() < armedAt.current) return;
            approveDefault(target);
        };
        window.addEventListener('keydown', onKey);
        window.addEventListener('keydown', onFieldEnter, true);
        return () => {
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('keydown', onFieldEnter, true);
        };
    }, []);

    if (!ask) return null;
    return <ApprovalPanel ask={ask} others={asks.length - 1} here={shown.has(ask.runId)} />;
}

/**
 * `here` : la demande vient d'un onglet affiché, dont le fil montre déjà le contexte (et une carte
 * de la demande) : la barre reste courte. D'un autre onglet, elle dit d'où vient la demande et ce
 * que Claude était en train de faire.
 */
function ApprovalPanel({ ask, others, here }: { ask: AskRequest; others: number; here: boolean }): ReactElement {
    const run = useStore((s) => s.runs.find((r) => r.id === ask.runId));
    const repos = useStore((s) => s.repos);
    const globalAuto = useStore((s) => s.approval?.auto ?? false);
    const remaining = useRemaining(ask.autoAt);
    const auto = ask.autoAt !== undefined;
    const detail = askDetail(ask);
    const total = auto ? Math.max(1, Date.parse(ask.autoAt!) - Date.parse(ask.createdAt)) : 0;
    const elapsed = auto ? Math.min(total, Date.now() - Date.parse(ask.createdAt)) : 0;

    return (
        <section className={`approval-bar ${auto ? 'auto' : 'manual'} ${here ? 'here' : 'elsewhere'}`} role="region" aria-label="Permission request" aria-live="polite">
            <header className="approval-head">
                <span className="approval-dot" aria-hidden />
                <strong>{auto ? 'Auto-approving' : 'Approval needed'}</strong>
                {run && here && <span className="muted">in this tab</span>}
                {run && !here && (
                    <button className="approval-tab" onClick={() => showRun(run.id)} title="Go to the tab">
                        {run.title || `Tab #${run.id}`}
                        <span className="muted"> · {repoName(run, repos)}</span>
                    </button>
                )}
                {others > 0 && <span className="approval-more">+{others} more</span>}
                <span className="approval-spacer" />
                {run && (
                    <label className="approval-auto" title={run.autoApprove === null ? `This tab follows the global setting (${globalAuto ? 'on' : 'off'}). Change it in Settings → Approvals.` : 'Set for this tab only (also in the permission menu of its status bar)'}>
                        <input type="checkbox" role="switch" className="notif-switch" checked={run.autoApprove ?? globalAuto} onChange={(e) => send({ type: 'setRunApproval', runId: run.id, auto: e.target.checked })} />
                        Auto-approve this tab
                    </label>
                )}
            </header>
            {!here && ask.permission && <AskContext ask={ask} branch={run?.branch ?? null} issue={run?.issueNumber ?? null} />}
            <div className="approval-tool">
                <span className="approval-tool-name">{askLabel(ask)}</span>
                {detail && <span className="approval-detail">{detail}</span>}
            </div>
            <div className="approval-command-wrap">
                <pre className="approval-command">{askCommand(ask)}</pre>
                <button className="icon-button approval-copy" onClick={() => void copyCommand(ask)} title="Copy (C)" aria-label="Copy the command">
                    <Icon name="code" size={14} />
                </button>
            </div>
            {ask.permission?.blockedPath && <div className="approval-note">Outside the allowed folders: {ask.permission.blockedPath}</div>}
            <div className="approval-actions">
                {ask.permission?.canRemember ? (
                    <>
                        <button className="primary" onClick={() => approve(ask, true)} title={`Approve and add the suggested rule for the rest of this session (${KEYS_HINT})`}>
                            Always allow in this tab <kbd>⌥↵</kbd>
                        </button>
                        <button onClick={() => approve(ask)}>Approve once</button>
                    </>
                ) : (
                    <button className="primary" onClick={() => approve(ask)} title={KEYS_HINT}>
                        Approve <kbd>⌥↵</kbd>
                    </button>
                )}
                <button onClick={() => deny(ask)}>Deny</button>
                <button onClick={() => void copyCommand(ask)}>
                    Copy <kbd>C</kbd>
                </button>
                {auto && (
                    <>
                        <span className="approval-countdown">Approves itself in {remaining} s</span>
                        <button onClick={() => hold(ask)} title="Stop the countdown: this request will wait for you">
                            Hold
                        </button>
                    </>
                )}
            </div>
            {auto && (
                <div className="approval-progress" aria-hidden>
                    <i key={ask.id} style={{ animationDuration: `${total}ms`, animationDelay: `-${elapsed}ms` }} />
                </div>
            )}
        </section>
    );
}

/** D'où vient la demande d'un autre onglet : dossier, branche, issue, et les derniers mots de Claude. */
function AskContext({ ask, branch, issue }: { ask: AskRequest; branch: string | null; issue: number | null }): ReactElement {
    const permission = ask.permission!;
    const where = [permission.cwd.replace(/^\/Users\/[^/]+/, '~'), branch && `branch ${branch}`, issue !== null && `issue #${issue}`].filter(Boolean).join(' · ');
    return (
        <div className="approval-context">
            <div className="approval-where mono">{where}</div>
            {permission.context && <blockquote className="approval-words">{permission.context}</blockquote>}
        </div>
    );
}
