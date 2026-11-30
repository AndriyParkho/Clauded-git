import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CLAUDE_HOME, projectSlug } from '../claudeHome.js';
import type { Run } from '../../shared/protocol.js';

/**
 * Titre des chats libres : Claude Code génère lui-même (avec un petit modèle) un titre court après
 * le premier message, et l'écrit dans le transcript (`{"type":"ai-title","aiTitle":…}`). L'app le
 * reprend pour les onglets qui portent encore leur titre par défaut (« Chat · dépôt »…).
 */

/** Titre posé à la création, que l'app peut remplacer ; un titre renommé à la main n'y ressemble pas. */
const DEFAULT_TITLE = /^(?:Session reprise|Resumed session|(?:Chat|Question|Investigation [^·]+) · [^·#]+)$/;

export function wantsAiTitle(run: Run): boolean {
    return run.type === 'chat' && run.issueNumber === null && run.prNumber === null && run.sessionId !== null && DEFAULT_TITLE.test(run.title);
}

const MARK = '"type":"ai-title"';

/** Dernier titre généré pour la session, s'il y en a un. */
export async function readAiTitle(sessionId: string, cwd: string): Promise<string | undefined> {
    let text: string;
    try {
        text = await readFile(join(CLAUDE_HOME, 'projects', projectSlug(cwd), `${sessionId}.jsonl`), 'utf8');
    } catch {
        return undefined;
    }
    const at = text.lastIndexOf(MARK);
    if (at < 0) return undefined;
    const start = text.lastIndexOf('\n', at) + 1;
    const end = text.indexOf('\n', at);
    try {
        const entry = JSON.parse(text.slice(start, end < 0 ? undefined : end)) as { aiTitle?: unknown };
        const title = typeof entry.aiTitle === 'string' ? entry.aiTitle.trim() : '';
        return title ? title.slice(0, 80) : undefined;
    } catch {
        return undefined;
    }
}
