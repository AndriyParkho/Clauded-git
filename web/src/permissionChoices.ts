import { send } from './ws';
import { DEFAULT_PERMISSION_MODE, type Run } from '../../shared/protocol';

/**
 * Un seul choix par onglet pour « qui décide » : le mode de permission du SDK et l'auto-approbation
 * de l'app, réunis. Le réglage global de l'auto-approbation (page Réglages) vaut pour les onglets
 * qui n'ont rien choisi ; choisir ici fixe l'onglet.
 */
export type PermissionChoice = 'ask' | 'acceptEdits' | 'auto' | 'plan' | 'bypass';

export const PERMISSION_CHOICES: Array<{ value: PermissionChoice; label: string; detail: string }> = [
    { value: 'ask', label: 'ask me', detail: 'every permission request waits for you (↵ approves)' },
    { value: 'acceptEdits', label: 'accept edits, ask for the rest', detail: 'file edits go through, other requests wait for you' },
    { value: 'auto', label: 'auto-approve', detail: 'requests are approved after a random wait (set in Settings → Approvals)' },
    { value: 'plan', label: 'plan mode', detail: 'Claude plans without changing anything' },
    { value: 'bypass', label: 'bypass', detail: 'no permission request at all' },
];

export function currentChoice(run: Run, globalAuto: boolean): PermissionChoice {
    const mode = run.permissionMode ?? DEFAULT_PERMISSION_MODE;
    if (mode === 'plan') return 'plan';
    if (mode === 'bypassPermissions') return 'bypass';
    if (run.autoApprove ?? globalAuto) return 'auto';
    return mode === 'acceptEdits' ? 'acceptEdits' : 'ask';
}

export function applyChoice(run: Run, choice: PermissionChoice): void {
    const mode = run.permissionMode ?? DEFAULT_PERMISSION_MODE;
    const setMode = (next: NonNullable<Run['permissionMode']>): void => {
        if (next !== mode) send({ type: 'setPermissionMode', runId: run.id, mode: next });
    };
    const setAuto = (auto: boolean): void => {
        if (run.autoApprove !== auto) send({ type: 'setRunApproval', runId: run.id, auto });
    };
    switch (choice) {
        case 'ask':
            setMode('default');
            setAuto(false);
            break;
        case 'acceptEdits':
            setMode('acceptEdits');
            setAuto(false);
            break;
        case 'auto':
            // « Accepter les modifications » reste : les éditions passent sans attendre le délai.
            setMode(mode === 'acceptEdits' ? 'acceptEdits' : 'default');
            setAuto(true);
            break;
        case 'plan':
            setMode('plan');
            break;
        case 'bypass':
            setMode('bypassPermissions');
            break;
    }
}
