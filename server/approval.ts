import { getSetting, setSetting } from './db.js';
import type { ApprovalSettings } from '../shared/protocol.js';

/**
 * Auto-approbation des demandes de permission (Bash, Edit, MCP…). Au lieu d'accepter à l'instant,
 * on attend un délai tiré au hasard entre deux bornes, comme quelqu'un qui lit avant de cliquer :
 * le temps de voir passer la demande et de la retenir. Désactivée, chaque demande attend un clic.
 */

const KEY = 'approval';
const DEFAULTS: ApprovalSettings = { auto: false, minSeconds: 1, maxSeconds: 5 };
const LIMIT_SECONDS = 600;

let current: ApprovalSettings = normalize(getSetting<Partial<ApprovalSettings>>(KEY));

function seconds(value: unknown, fallback: number): number {
    const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    return Math.min(LIMIT_SECONDS, Math.max(0, Math.round(n * 10) / 10));
}

function normalize(value: Partial<ApprovalSettings> | undefined): ApprovalSettings {
    const min = seconds(value?.minSeconds, DEFAULTS.minSeconds);
    const max = seconds(value?.maxSeconds, DEFAULTS.maxSeconds);
    return { auto: typeof value?.auto === 'boolean' ? value.auto : DEFAULTS.auto, minSeconds: Math.min(min, max), maxSeconds: Math.max(min, max) };
}

export function approvalSettings(): ApprovalSettings {
    return current;
}

export function saveApprovalSettings(value: Partial<ApprovalSettings>): ApprovalSettings {
    current = normalize({ ...current, ...value });
    setSetting(KEY, current);
    return current;
}

/** Fin de la dernière auto-approbation prévue : deux demandes simultanées ne partent pas ensemble. */
let lastPlanned = 0;

/**
 * Date de l'auto-approbation d'une demande qui arrive maintenant. Le délai suit une loi
 * triangulaire (moyenne de deux tirages) : le plus souvent vers le milieu, rarement aux bornes.
 * Plusieurs demandes en même temps (onglets en parallèle) sont espacées d'un court instant, comme
 * si on les traitait l'une après l'autre.
 */
export function planAutoApproval(now = Date.now()): number {
    const { minSeconds, maxSeconds } = current;
    const spread = maxSeconds - minSeconds;
    const delay = (minSeconds + spread * ((Math.random() + Math.random()) / 2)) * 1000;
    const gap = 400 + Math.random() * 800;
    const at = Math.max(now + delay, lastPlanned + gap);
    lastPlanned = at;
    return Math.round(at);
}
