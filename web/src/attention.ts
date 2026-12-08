import { useEffect } from 'react';
import { create } from 'zustand';
import { onRunTransition, useStore } from './store';
import { paneRun, showRun, useUi } from './ui';
import { repoName } from './components/Tabs';
import { askCommand, askLabel, pendingPermissions } from './approvals';
import type { AskRequest, Run } from '../../shared/protocol';

/**
 * Attention portée aux onglets qui attendent : quand un onglet hors de vue (ou la fenêtre sans le
 * focus) attend une réponse ou finit son tour, un toast « Ouvrir » et une notification système le
 * signalent ; le titre du document compte les onglets qui attendent.
 */

const PREF_KEY = 'clauded.notifications';

const supported = typeof window !== 'undefined' && 'Notification' in window;

function readPref(): boolean {
    try {
        return localStorage.getItem(PREF_KEY) !== 'off';
    } catch {
        return true;
    }
}

interface NotificationPrefs {
    /** Notifications système voulues (la permission du navigateur est à part). */
    system: boolean;
    /** Permission du navigateur, relue après chaque demande. */
    permission: NotificationPermission | 'unsupported';
    setSystem(on: boolean): void;
}

export const useNotificationPrefs = create<NotificationPrefs>((set) => ({
    system: readPref(),
    permission: supported ? Notification.permission : 'unsupported',
    setSystem: (on) => {
        try {
            localStorage.setItem(PREF_KEY, on ? 'on' : 'off');
        } catch {
            // stockage indisponible : le choix ne survivra pas au rechargement
        }
        set({ system: on });
        // Activé à la main : c'est le bon moment pour demander la permission (geste de l'utilisateur).
        if (on) void askPermission();
    },
}));

/** Relit la permission (elle a pu changer dans les réglages du navigateur). */
export function refreshPermission(): void {
    if (supported) useNotificationPrefs.setState({ permission: Notification.permission });
}

async function askPermission(): Promise<NotificationPermission | 'unsupported'> {
    if (!supported) return 'unsupported';
    if (Notification.permission !== 'default') {
        useNotificationPrefs.setState({ permission: Notification.permission });
        return Notification.permission;
    }
    try {
        const permission = await Notification.requestPermission();
        useNotificationPrefs.setState({ permission });
        return permission;
    } catch {
        return Notification.permission;
    }
}

/** Notification système affichée par onglet, pour la fermer quand il ne l'attend plus. */
const shown = new Map<number, Notification>();

function closeSystem(runId: number): void {
    shown.get(runId)?.close();
    shown.delete(runId);
}

async function notifySystem(run: Run, text: string): Promise<void> {
    if (!useNotificationPrefs.getState().system) return;
    // La permission ne se demande que sur un clic (Safari et Firefox refusent sinon) : si elle n'est
    // pas encore accordée, le toast propose de l'activer.
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    closeSystem(run.id);
    const repo = repoName(run, useStore.getState().repos);
    const notification = new Notification(run.title || `Tab #${run.id}`, { body: `${repo} · ${text}`, tag: `clauded-run-${run.id}` });
    notification.onclick = () => {
        window.focus();
        showRun(run.id);
        notification.close();
    };
    notification.onclose = () => {
        if (shown.get(run.id) === notification) shown.delete(run.id);
    };
    shown.set(run.id, notification);
}

// ---------------------------------------------------------------------------------------------
// Demandes de permission : notification avec « Approve » / « Deny »
// ---------------------------------------------------------------------------------------------

/**
 * Les boutons d'une notification passent par un service worker (Chrome, Edge). Electron ne les
 * affiche pas : il garde la notification simple, comme Safari et Firefox, qui ignorent les boutons.
 * Un clic ramène alors sur la fenêtre, où ↵ approuve.
 */
const swSupported = typeof navigator !== 'undefined' && 'serviceWorker' in navigator && !navigator.userAgent.includes('Electron');
let worker: Promise<ServiceWorkerRegistration | undefined> | undefined;

function registration(): Promise<ServiceWorkerRegistration | undefined> {
    if (!swSupported) return Promise.resolve(undefined);
    worker ??= navigator.serviceWorker.register('/sw.js').then(
        () => navigator.serviceWorker.ready,
        () => undefined,
    );
    return worker;
}

/** Demandes déjà signalées, pour ne notifier qu'une fois chacune. */
const notifiedAsks = new Set<string>();
/** Notifications simples (sans service worker), par demande. */
const askNotifications = new Map<string, Notification>();

const askTag = (askId: string): string => `clauded-ask-${askId}`;

async function notifyAsk(ask: AskRequest): Promise<void> {
    if (!useNotificationPrefs.getState().system || !supported || Notification.permission !== 'granted') return;
    const { runs, repos } = useStore.getState();
    const run = runs.find((r) => r.id === ask.runId);
    const where = run ? `${run.title || `Tab #${run.id}`} · ${repoName(run, repos)}` : `Tab #${ask.runId}`;
    const command = askCommand(ask);
    const title = `Approve ${askLabel(ask)}?`;
    const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
    // Ligne de la commande, d'où elle vient, puis ce que Claude disait (le système coupe au-delà de quelques lignes).
    const words = ask.permission?.context?.replace(/\s+/g, ' ').trim();
    const body = [clip(command, 180), where, words && `“${clip(words, 140)}”`].filter(Boolean).join('\n');
    const sw = await registration();
    if (sw) {
        // `actions` et `requireInteraction` manquent aux types du DOM de TypeScript selon la version.
        const options: NotificationOptions & { actions: Array<{ action: string; title: string }>; requireInteraction: boolean } = {
            body,
            tag: askTag(ask.id),
            requireInteraction: true,
            actions: [
                { action: 'approve', title: 'Approve' },
                { action: 'deny', title: 'Deny' },
            ],
            data: { runId: ask.runId, askId: ask.id },
        };
        await sw.showNotification(title, options);
        return;
    }
    const notification = new Notification(title, { body, tag: askTag(ask.id) });
    notification.onclick = () => {
        window.focus();
        showRun(ask.runId);
        notification.close();
    };
    askNotifications.set(ask.id, notification);
}

/** Ferme les notifications des demandes réglées (ou toutes, quand on revient sur la fenêtre). */
async function closeAskNotifications(keep: Set<string>): Promise<void> {
    for (const [id, notification] of askNotifications) {
        if (keep.has(id)) continue;
        notification.close();
        askNotifications.delete(id);
    }
    const sw = swSupported && worker ? await registration() : undefined;
    if (!sw) return;
    for (const notification of await sw.getNotifications()) {
        const askId = (notification.data as { askId?: string } | null)?.askId;
        if (askId && !keep.has(askId)) notification.close();
    }
}

/** Suit les demandes de permission : notifie celles qui attendent l'utilisateur hors de la fenêtre. */
function watchAsks(): () => void {
    let previous: AskRequest[] = [];
    return useStore.subscribe((state) => {
        const asks = pendingPermissions(state.views);
        if (asks === previous) return;
        previous = asks;
        const pending = new Set(asks.map((a) => a.id));
        for (const id of notifiedAsks) if (!pending.has(id)) notifiedAsks.delete(id);
        void closeAskNotifications(pending);
        const focused = document.visibilityState === 'visible' && document.hasFocus();
        for (const ask of asks) {
            if (ask.autoAt || notifiedAsks.has(ask.id)) continue;
            notifiedAsks.add(ask.id);
            if (!focused) void notifyAsk(ask);
        }
    });
}

/** Onglet qui attend une demande de permission : la notification de la demande suffit. */
function waitsForPermission(runId: number): boolean {
    return useStore.getState().views[runId]?.asks.some((a) => a.permission && !a.autoAt) ?? false;
}

/** L'onglet est-il sous les yeux : fenêtre au premier plan et onglet affiché dans un volet. */
function inView(runId: number): { focused: boolean; visible: boolean } {
    const focused = document.visibilityState === 'visible' && document.hasFocus();
    const visible = paneRun(0) === runId || useUi.getState().panes.includes(runId);
    return { focused, visible };
}

const attentionKey = (runId: number): string => `attention:${runId}`;

function onTransition(run: Run, previous: Run): void {
    const store = useStore.getState();
    // L'onglet n'attend plus (réponse donnée ailleurs, tour relancé) : son signalement est périmé.
    if (previous.state === 'waiting' && run.state !== 'waiting') {
        store.dismissNoticeKey(attentionKey(run.id));
        closeSystem(run.id);
    }
    let text: string | undefined;
    if (run.state === 'waiting') text = 'is waiting for your reply';
    else if (previous.state === 'running' && run.state === 'idle') text = 'finished its turn';
    else if (previous.state === 'running' && run.state === 'error') text = 'stopped on an error';
    if (!text) return;
    // La barre du haut (fenêtre au premier plan) ou la notification « Approve » (sinon) s'en charge.
    if (run.state === 'waiting' && waitsForPermission(run.id)) {
        offerPermission();
        return;
    }

    const { focused, visible } = inView(run.id);
    if (focused && visible) return;
    store.notify(`${run.title || `Tab #${run.id}`} ${text}`, {
        kind: 'info',
        key: attentionKey(run.id),
        action: { label: 'Open', run: () => showRun(run.id) },
    });
    // Fenêtre au premier plan : le toast suffit, inutile de doubler par une notification système.
    if (!focused) void notifySystem(run, text);
    offerPermission();
}

let offered = false;

/**
 * Notifications système voulues mais jamais autorisées : une fois par visite, un toast propose de
 * les activer. Le clic sur « Activer » est le geste que les navigateurs exigent pour demander.
 */
function offerPermission(): void {
    if (offered || !useNotificationPrefs.getState().system || !('Notification' in window) || Notification.permission !== 'default') return;
    offered = true;
    useStore.getState().notify('Turn on system notifications to be alerted when a tab is waiting, even with the window in the background.', {
        kind: 'info',
        key: 'notifications-permission',
        action: { label: 'Enable', run: () => void askPermission() },
    });
}

/** Nombre d'onglets qui attendent une réponse. */
function waitingCount(runs: Run[]): number {
    let count = 0;
    for (const run of runs) if (run.state === 'waiting') count++;
    return count;
}

/** Branche le suivi des onglets qui attendent et le titre du document. À appeler une fois (App). */
export function useAttention(): void {
    useEffect(() => onRunTransition(onTransition), []);
    useEffect(watchAsks, []);

    // Clic sur une notification de demande : le service worker ramène la fenêtre et désigne l'onglet.
    useEffect(() => {
        if (!swSupported) return;
        void registration();
        const onMessage = (event: MessageEvent): void => {
            const data = event.data as { type?: string; runId?: number } | null;
            if (data?.type === 'open' && typeof data.runId === 'number') showRun(data.runId);
        };
        navigator.serviceWorker.addEventListener('message', onMessage);
        return () => navigator.serviceWorker.removeEventListener('message', onMessage);
    }, []);

    const waiting = useStore((s) => waitingCount(s.runs));
    useEffect(() => {
        document.title = waiting > 0 ? `(${waiting}) clauded_git` : 'clauded_git';
    }, [waiting]);

    // Revenir sur la fenêtre ferme les notifications système des onglets désormais affichés.
    useEffect(() => {
        const onFocus = (): void => {
            for (const runId of [...shown.keys()]) if (inView(runId).visible) closeSystem(runId);
            // Les demandes sont dans la barre du haut : leurs notifications ne servent plus.
            void closeAskNotifications(new Set());
        };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, []);
}

/** Prochain onglet qui attend une réponse, dans l'ordre du rail, après `from` (en boucle). */
export function nextWaiting(order: Run[], from: number | undefined): Run | undefined {
    const start = from === undefined ? -1 : order.findIndex((r) => r.id === from);
    for (let step = 1; step <= order.length; step++) {
        const run = order[(start + step + order.length) % order.length];
        if (run?.state === 'waiting' && run.id !== from) return run;
    }
    return undefined;
}
