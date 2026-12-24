import '../styles/notifications.css';
import { keyLetter, loadKeyboardLayout } from '../keys';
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

/** Le volet qui a le focus (le document entier s'il n'y en a pas). */
function focusedPaneRoot(): ParentNode {
    return document.querySelector(`[data-pane="${useUi.getState().focusedPane}"]`) ?? document;
}

function chatInput(): HTMLTextAreaElement | null {
    return focusedPaneRoot().querySelector<HTMLTextAreaElement>('.composer-row textarea') ?? document.querySelector('.composer-row textarea');
}

/** Le fil du volet actif seulement : une autre page (issues…) garde ses flèches. */
function chatScroller(): HTMLElement | null {
    return focusedPaneRoot().querySelector<HTMLElement>('.messages');
}

/** Une fenêtre (palette, dialogue) est ouverte : elle garde ses touches. */
const dialogOpen = (): boolean => document.querySelector('.modal-backdrop, [role="dialog"]') !== null;

/**
 * Défilement du fil du chat au clavier. Hors d'un champ : ↑/↓ (une ligne), Page ↑/↓, Espace et
 * ⇧Espace (une page), Début/Fin. Dans la saisie du chat : Page ↑/↓ font défiler le fil (le
 * curseur d'un petit champ n'en a pas besoin). `true` : la touche a servi.
 */
function scrollChat(e: KeyboardEvent): boolean {
    const target = e.target as HTMLElement | null;
    const inChatInput = target instanceof HTMLTextAreaElement && target.closest('.composer-row') !== null;
    if (e.metaKey || e.ctrlKey || e.altKey || dialogOpen()) return false;
    if (editable(e.target) && !inChatInput) return false;
    // Les menus, listes d'options et poignées de redimensionnement gardent leurs touches ; un bouton ou
    // un lien qui a le focus (un onglet du rail après un clic) garde seulement Espace, son clic.
    if (target?.closest('[role="menu"], [role="menuitem"], [role="listbox"], [role="option"], [role="slider"], [role="separator"]')) return false;
    if (e.key === ' ' && target?.closest('button, a, summary, [role="button"]')) return false;
    const el = chatScroller();
    if (!el) return false;
    const page = Math.max(80, el.clientHeight * 0.85);
    let top: number | undefined;
    if (e.key === 'PageDown' || (!inChatInput && e.key === ' ' && !e.shiftKey)) top = page;
    else if (e.key === 'PageUp' || (!inChatInput && e.key === ' ' && e.shiftKey)) top = -page;
    else if (!inChatInput && e.key === 'ArrowDown') top = 80;
    else if (!inChatInput && e.key === 'ArrowUp') top = -80;
    else if (!inChatInput && e.key === 'Home') top = -el.scrollHeight;
    else if (!inChatInput && e.key === 'End') top = el.scrollHeight;
    if (top === undefined) return false;
    el.scrollBy({ top, behavior: Math.abs(top) > 80 ? 'smooth' : 'auto' });
    return true;
}

/**
 * Raccourcis globaux : ⌘K palette, ⌘B rail, ⌥1…⌥9 et ⌥↑/⌥↓ pour changer d’onglet, ⌥W pour le fermer, ⌥A pour le
 * prochain onglet qui attend, ⌥I pour écrire dans le chat (Échap pour en sortir), ? pour l'aide ; le fil
 * du chat défile au clavier (voir `scrollChat`).
 * ⌥ + chiffre est lu sur `code`, ⌥ + lettre sur `keyLetter` (disposition du clavier : en AZERTY, W est en `KeyZ`) ;
 * sur Mac, `key` donne le caractère spécial (¡, ™, æ…).
 */
export function useShortcuts(): void {
    useEffect(() => {
        loadKeyboardLayout();
        window.addEventListener('focus', loadKeyboardLayout);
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
            // ⌃W : ferme l'onglet du volet actif, partout, même depuis la saisie du chat. Sur Mac, ⌃W ne tape
            // rien et ne déplace pas le curseur, au contraire de ⌥W (gardé hors des champs) ; ⌘W ferme la
            // fenêtre du navigateur ou d'Electron et ne peut pas servir.
            if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && keyLetter(e) === 'w' && !dialogOpen()) {
                const shown = paneRun(ui.focusedPane);
                const run = shown === undefined ? undefined : useStore.getState().runs.find((r) => r.id === shown);
                if (run) {
                    e.preventDefault();
                    void closeRun(run);
                }
                return;
            }
            // ⌥ + touche dans un champ de saisie : elle reste au champ. Sur Mac, ⌥ tape des caractères
            // ({ = ⌥5 et [ = ⌥⇧5 en AZERTY, ~ = ⌥N…) et ⌥←/→/↑/↓ déplacent le curseur. Seule exception,
            // ⌥↵ / ⌥Espace pour approuver (voir ApprovalBar), qui ne passent pas par ici.
            if (e.altKey && !mod && editable(e.target)) return;
            // ⌥I : écrire dans le chat du volet actif, depuis n'importe où hors d'un champ.
            if (e.altKey && !mod && !e.shiftKey && keyLetter(e) === 'i') {
                const input = chatInput();
                if (input && !dialogOpen()) {
                    e.preventDefault();
                    input.focus();
                    input.setSelectionRange(input.value.length, input.value.length);
                }
                return;
            }
            // Échap dans la saisie du chat : en sortir, pour faire défiler le fil au clavier.
            if (e.key === 'Escape' && !mod && e.target instanceof HTMLTextAreaElement && e.target.closest('.composer-row') && !dialogOpen()) {
                e.target.blur();
                return;
            }
            if (!e.defaultPrevented && scrollChat(e)) {
                e.preventDefault();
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
                // ⌥W : ferme l'onglet affiché dans le volet actif, comme son ×.
                if (keyLetter(e) === 'w' && !e.shiftKey) {
                    const shown = paneRun(ui.focusedPane);
                    const run = shown === undefined ? undefined : runs.find((r) => r.id === shown);
                    if (run) {
                        e.preventDefault();
                        void closeRun(run);
                    }
                    return;
                }
                if (keyLetter(e) === 'a' && !e.shiftKey) {
                    const run = nextWaiting(order, paneRun(ui.focusedPane));
                    if (run) {
                        e.preventDefault();
                        showRun(run.id);
                    } else {
                        e.preventDefault();
                        useStore.getState().notify('No other tab is waiting for your reply.', { kind: 'info', key: 'next-waiting' });
                    }
                    return;
                }
                if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && order.length > 0) {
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
        return () => {
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('focus', loadKeyboardLayout);
        };
    }, []);
}

const KEYS: Array<{ keys: string[]; label: string }> = [
    { keys: [MOD, 'K'], label: 'Palette: tabs, pages, new chat, past sessions' },
    { keys: [ALT, 'I'], label: 'Write in the chat of the current pane (Esc to leave the input). The ⌥ shortcuts work outside text fields, where ⌥ types characters' },
    { keys: ['↑', '↓'], label: 'Chat: scroll a little (outside the input)' },
    { keys: ['PgUp', 'PgDn'], label: 'Chat: scroll a page, also from the input (fn ↑ / fn ↓ on a Mac)' },
    { keys: ['Space', '⇧ Space'], label: 'Chat: scroll a page down / up (outside the input, when nothing waits for approval)' },
    { keys: ['Home', 'End'], label: 'Chat: top / bottom of the conversation (fn ← / fn → on a Mac)' },
    { keys: [MOD, 'B'], label: 'Collapse / expand the rail' },
    { keys: [ALT, '1…9'], label: 'Go to the nth tab in the rail' },
    { keys: [ALT, '↑ / ↓'], label: 'Previous / next tab' },
    { keys: [ALT, 'A'], label: 'Next tab waiting for your reply' },
    { keys: ['⌃', 'W'], label: 'Close the current tab (moves it to Done on the home page), also from the chat input; ⌥W works too outside text fields' },
    { keys: [ALT, 'click'], label: 'Open a rail tab to the side (or drag it to the right)' },
    { keys: [MOD, '↵'], label: 'In the palette: open to the side' },
    { keys: ['j', 'k'], label: 'Issues and PRs: next / previous row (also ↓ ↑)' },
    { keys: ['↵'], label: 'Issues and PRs: go to the main action (↵ again to run it)' },
    { keys: ['x'], label: 'Issues: select for a batch' },
    { keys: ['/'], label: 'Issues and PRs: search the list' },
    { keys: [ALT, '↵ / Space'], label: 'Approve the permission request shown at the top, from anywhere (“Always allow in this tab” when offered)' },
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

