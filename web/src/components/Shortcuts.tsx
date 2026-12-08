import '../styles/notifications.css';
import type { ReactElement } from 'react';
import { useEffect } from 'react';
import { nextWaiting, refreshPermission, useNotificationPrefs } from '../attention';
import { useStore } from '../store';
import { ALT, MOD, paneRun, showRun, useUi } from '../ui';
import { Modal } from './Modal';
import { closeRun } from './Rail';
import { orderedRuns } from './Tabs';

function editable(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

/**
 * Raccourcis globaux : ⌘K palette, ⌘B rail, ⌥1…⌥9 et ⌥↑/⌥↓ pour changer d’onglet, ⌥W pour le fermer, ⌥A pour le
 * prochain onglet qui attend, ? pour l'aide.
 * ⌥ + chiffre ou lettre est lu sur `code` : sur Mac, `key` donne le caractère spécial (¡, ™, æ…).
 */
export function useShortcuts(): void {
    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            const ui = useUi.getState();
            const mod = e.metaKey || e.ctrlKey;
            if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                ui.setPalette(!ui.palette);
                return;
            }
            if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
                e.preventDefault();
                ui.toggleRail();
                return;
            }
            if (e.altKey && !mod) {
                const { runs, repos } = useStore.getState();
                const order = orderedRuns(runs, repos);
                const digit = /^Digit([1-9])$/.exec(e.code);
                if (digit) {
                    const run = order[Number(digit[1]) - 1];
                    if (run) {
                        e.preventDefault();
                        showRun(run.id);
                    }
                    return;
                }
                // ⌥W : ferme l'onglet affiché dans le volet actif, comme son ×. Aussi depuis la saisie du chat
                // (« ∑ » n'y est presque jamais tapé), pour ne pas devoir en sortir d'abord.
                if (e.code === 'KeyW' && !e.shiftKey) {
                    const shown = paneRun(ui.focusedPane);
                    const run = shown === undefined ? undefined : runs.find((r) => r.id === shown);
                    if (run) {
                        e.preventDefault();
                        void closeRun(run);
                    }
                    return;
                }
                // ⌥A tape « å » sur Mac : dans un champ de saisie, la touche reste au champ.
                if (e.code === 'KeyA' && !e.shiftKey && !editable(e.target)) {
                    const run = nextWaiting(order, paneRun(ui.focusedPane));
                    if (run) {
                        e.preventDefault();
                        showRun(run.id);
                    } else if (!editable(e.target)) {
                        e.preventDefault();
                        useStore.getState().notify('No other tab is waiting for your reply.', { kind: 'info', key: 'next-waiting' });
                    }
                    return;
                }
                if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !editable(e.target) && order.length > 0) {
                    e.preventDefault();
                    const shown = paneRun(ui.focusedPane);
                    const current = shown === undefined ? -1 : order.findIndex((r) => r.id === shown);
                    const step = e.key === 'ArrowDown' ? 1 : -1;
                    const next = current === -1 ? (step === 1 ? 0 : order.length - 1) : (current + step + order.length) % order.length;
                    const run = order[next];
                    if (run) showRun(run.id);
                }
                return;
            }
            if (e.key === '?' && !mod && !editable(e.target)) {
                e.preventDefault();
                ui.setShortcuts(!ui.shortcuts);
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);
}

const KEYS: Array<{ keys: string[]; label: string }> = [
    { keys: [MOD, 'K'], label: 'Palette: tabs, pages, new chat, past sessions' },
    { keys: [MOD, 'B'], label: 'Collapse / expand the rail' },
    { keys: [ALT, '1…9'], label: 'Go to the nth tab in the rail' },
    { keys: [ALT, '↑ / ↓'], label: 'Previous / next tab' },
    { keys: [ALT, 'A'], label: 'Next tab waiting for your reply' },
    { keys: [ALT, 'W'], label: 'Close the current tab (moves it to Done on the home page)' },
    { keys: [ALT, 'click'], label: 'Open a rail tab to the side (or drag it to the right)' },
    { keys: [MOD, '↵'], label: 'In the palette: open to the side' },
    { keys: ['j', 'k'], label: 'Issues and PRs: next / previous row (also ↓ ↑)' },
    { keys: ['↵'], label: 'Issues and PRs: go to the main action (↵ again to run it)' },
    { keys: ['x'], label: 'Issues: select for a batch' },
    { keys: ['/'], label: 'Issues and PRs: search the list' },
    { keys: [ALT, '↵'], label: 'Approve the permission request shown at the top, from anywhere (“Always allow in this tab” when offered)' },
    { keys: ['↵', 'Space'], label: 'Same, outside a text field (↵ also works in an empty one)' },
    { keys: ['C'], label: 'Copy the command of that request' },
    { keys: ['?'], label: 'Show this help' },
    { keys: ['Esc'], label: 'Close a menu, the palette or a dialog' },
];

export function ShortcutsDialog(): ReactElement | null {
    const open = useUi((s) => s.shortcuts);
    const setShortcuts = useUi((s) => s.setShortcuts);
    if (!open) return null;
    return (
        <Modal className="shortcuts-modal" onClose={() => setShortcuts(false)}>
            <div className="panel-head">
                <span>Keyboard shortcuts</span>
                <button className="small" onClick={() => setShortcuts(false)} aria-label="Close">
                    ×
                </button>
            </div>
            <dl className="shortcuts">
                {KEYS.map((k) => (
                    <div key={k.label} className="shortcut-row">
                        <dt>
                            {k.keys.map((key) => (
                                <kbd key={key}>{key}</kbd>
                            ))}
                        </dt>
                        <dd>{k.label}</dd>
                    </div>
                ))}
            </dl>
            <NotificationPref />
        </Modal>
    );
}

/** Interrupteur des notifications système (onglet qui attend ou finit son tour hors de vue). */
function NotificationPref(): ReactElement {
    const system = useNotificationPrefs((s) => s.system);
    const permission = useNotificationPrefs((s) => s.permission);
    const setSystem = useNotificationPrefs((s) => s.setSystem);
    useEffect(refreshPermission, []);
    let hint = 'The browser asks for permission on the first notification.';
    if (permission === 'unsupported') hint = 'This browser does not support system notifications.';
    else if (permission === 'denied') hint = 'Blocked by the browser: allow them in the site settings.';
    else if (permission === 'granted') hint = 'Sent when the window is not focused; otherwise a toast is enough.';
    return (
        <div className="notif-pref">
            <label className="notif-pref-row">
                <input type="checkbox" role="switch" className="notif-switch" checked={system} disabled={permission === 'unsupported'} onChange={(e) => setSystem(e.target.checked)} aria-describedby="notif-pref-hint" />
                System notifications when a tab is waiting for your reply or finishes its turn
            </label>
            <p id="notif-pref-hint" className={`notif-pref-hint ${system && permission === 'denied' ? 'warn' : ''}`}>
                {hint}
            </p>
        </div>
    );
}

