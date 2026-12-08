import { useMemo } from 'react';
import { useStore, type RunView } from './store';
import { useUi } from './ui';
import { send } from './ws';
import type { AskRequest } from '../../shared/protocol';

/**
 * Demandes de permission (Bash, Edit, MCP…) de tous les onglets : ce qu'il faut afficher, copier,
 * et les réponses. Les questions et les plans gardent leurs cartes dans le chat.
 */

export const isPermission = (ask: AskRequest): boolean => ask.permission !== undefined;

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

/** Le texte à copier : la commande Bash, le chemin du fichier, l'URL… ou l'entrée entière en JSON. */
export function askCommand(ask: AskRequest): string {
    const input = ask.input;
    return str(input.command) ?? str(input.file_path) ?? str(input.notebook_path) ?? str(input.url) ?? str(input.pattern) ?? str(input.path) ?? JSON.stringify(input, null, 2);
}

/** Libellé court de l'action : « Bash », « Edit file »… */
export function askLabel(ask: AskRequest): string {
    const mcp = /^mcp__(.+?)__(.+)$/.exec(ask.tool);
    if (mcp) return `${mcp[2]} (${mcp[1]})`;
    return ask.permission?.displayName ?? ask.tool;
}

/** Phrase d'explication (description de la commande Bash, phrase du SDK, raison). */
export function askDetail(ask: AskRequest): string | undefined {
    return str(ask.input.description) ?? ask.permission?.title ?? ask.permission?.reason;
}

function collect(views: Record<number, RunView>): AskRequest[] {
    const asks: AskRequest[] = [];
    for (const view of Object.values(views)) for (const ask of view.asks) if (isPermission(ask)) asks.push(ask);
    return asks;
}

let cacheViews: Record<number, RunView> | undefined;
let cacheAsks: AskRequest[] = [];

/** Toutes les demandes de permission en attente, la plus ancienne d'abord (sélecteur stable). */
export function pendingPermissions(views: Record<number, RunView>): AskRequest[] {
    if (views === cacheViews) return cacheAsks;
    const next = collect(views).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    cacheViews = views;
    // Même contenu : même tableau, pour ne pas faire redessiner les abonnés à chaque message.
    if (next.length !== cacheAsks.length || next.some((a, i) => a !== cacheAsks[i])) cacheAsks = next;
    return cacheAsks;
}

/**
 * La demande à mettre en avant (celle que ↵ approuve) : d'abord celles qui attendent vraiment
 * l'utilisateur, puis celles d'un onglet affiché, puis la plus ancienne.
 */
export function primaryAsk(asks: AskRequest[], shown: Set<number>): AskRequest | undefined {
    const rank = (ask: AskRequest): number => (ask.autoAt ? 2 : 0) + (shown.has(ask.runId) ? 0 : 1);
    return [...asks].sort((a, b) => rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt))[0];
}

/** Onglets affichés (volet principal et volets à côté), mis à jour quand on change d'onglet. */
export function useShownRuns(): Set<number> {
    const page = useStore((s) => s.page);
    const active = useStore((s) => s.activeRunId);
    const panes = useUi((s) => s.panes);
    // Volet principal : l'onglet actif quand la page est le chat (comme `paneRun(0)`).
    return useMemo(() => new Set([page === 'chat' && active !== null ? active : undefined, ...panes].filter((id): id is number => typeof id === 'number')), [page, active, panes]);
}

export function approve(ask: AskRequest, remember = false): void {
    send({ type: 'answer', runId: ask.runId, requestId: ask.id, allow: true, ...(remember ? { remember: true } : {}) });
    dropLocally(ask);
}

/**
 * L'action des raccourcis (↵, Espace, ⌥↵) : « toujours autoriser dans cet onglet » quand le SDK le
 * propose (la même demande ne reviendra pas), sinon approuver une fois.
 */
export function approveDefault(ask: AskRequest): void {
    approve(ask, ask.permission?.canRemember === true);
}

export function deny(ask: AskRequest): void {
    send({ type: 'answer', runId: ask.runId, requestId: ask.id, allow: false, message: 'The user denied this action. Do not retry it; ask how to proceed if needed.' });
    dropLocally(ask);
}

export function hold(ask: AskRequest): void {
    send({ type: 'holdAsk', runId: ask.runId, requestId: ask.id });
}

/**
 * Retirée tout de suite (le serveur confirme ensuite), pour que la suivante s'affiche sans attendre.
 * La barre ignore ↵ un court instant quand une nouvelle demande arrive en tête (double appui).
 */
function dropLocally(ask: AskRequest): void {
    useStore.setState((s) => {
        const view = s.views[ask.runId];
        if (!view) return {};
        return { views: { ...s.views, [ask.runId]: { ...view, asks: view.asks.filter((a) => a.id !== ask.id) } } };
    });
}

export async function copyCommand(ask: AskRequest): Promise<void> {
    try {
        await navigator.clipboard.writeText(askCommand(ask));
        useStore.getState().notify('Copied to the clipboard.', { kind: 'success', key: 'approval-copy' });
    } catch {
        useStore.getState().notify('Could not copy: the browser refused access to the clipboard.', { key: 'approval-copy' });
    }
}
