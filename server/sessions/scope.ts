import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { getRepo } from '../db.js';
import { loadProfile } from '../profiles.js';
import type { Run } from '../../shared/protocol.js';
import { isImplementation } from '../../shared/protocol.js';

/**
 * Consigne ajoutée au prompt système de chaque session : garder le contexte court, comme on le
 * ferait à la main (sous-agent pour les recherches larges, lecture ciblée des gros fichiers).
 */
export const CONTEXT_HINTS = [
    'Context economy (every token in the thread is resent with each request):',
    '- For a broad search in the code (where is X, who calls Y, how does Z work), delegate to an Explore subagent: what it reads stays in its context, only its summary comes back.',
    '- Large files and logs (command output, log file pointed to by the app): search with Grep or read the useful part with Read (offset, limit) rather than the whole file.',
    '- Do not re-read a file you just read or modified, and do not repeat long code excerpts in your answers.',
].join('\n');

async function projectMcp(dirs: string[]): Promise<Record<string, McpServerConfig>> {
    for (const dir of dirs) {
        try {
            const parsed = JSON.parse(await readFile(join(dir, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, McpServerConfig> };
            return parsed.mcpServers ?? {};
        } catch {
            // pas de .mcp.json ici (ou illisible) : dossier suivant
        }
    }
    return {};
}

/**
 * Serveurs MCP d'une session : tous pour un chat, une PR ou une spec ; pour une implémentation ou
 * une résolution de conflits, selon `implementMcp` du profil (par défaut tous, comme un chat ;
 * `project` : ceux du `.mcp.json` du dépôt seulement). `undefined` : pas de restriction.
 */
export async function sessionMcp(run: Run): Promise<Record<string, McpServerConfig> | undefined> {
    if (!isImplementation(run) && run.type !== 'merge') return undefined;
    const repo = run.repoId !== null ? getRepo(run.repoId) : undefined;
    if (!repo) return undefined;
    const mode = (await loadProfile(repo).catch(() => undefined))?.implementMcp ?? 'all';
    if (mode === 'all') return undefined;
    if (mode === 'none') return {};
    return projectMcp([run.cwd, repo.path]);
}
