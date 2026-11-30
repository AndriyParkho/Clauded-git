import type { Repo } from '../../shared/protocol.js';

/**
 * Issue créée par une session dans le dépôt de son onglet (`gh issue create`, ou outil MCP GitHub de
 * création d'issue) : son numéro, lu dans la réponse de l'outil. Sert à lier un chat à l'issue qu'il
 * vient d'ouvrir, pour pouvoir l'implémenter dans le même onglet.
 */

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Un appel d'outil qui crée une issue. */
function createsIssue(tool: string, input: unknown): boolean {
    const args = (input ?? {}) as { command?: unknown; method?: unknown };
    if (tool === 'Bash') return typeof args.command === 'string' && /\bgh\s+issue\s+create\b/.test(args.command);
    if (!tool.startsWith('mcp__')) return false;
    const name = tool.split('__').pop() ?? '';
    // `issue_write` (serveur GitHub officiel) sert aussi à modifier : seulement avec `method: "create"`.
    if (/^issue_write$/i.test(name)) return args.method === 'create';
    return /create_?issue|issue_?create/i.test(name);
}

export function createdIssue(repo: Repo, tool: string, input: unknown, response: unknown): number | undefined {
    if (!repo.owner || !repo.name || !createsIssue(tool, input)) return undefined;
    const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
    const host = escape(repo.host ?? 'github.com');
    const url = new RegExp(`https?://${host}/${escape(repo.owner)}/${escape(repo.name)}/issues/(\\d+)`, 'i');
    // Réponse d'API (MCP) : l'URL de l'issue créée est son `html_url` ; d'autres liens peuvent précéder (corps…).
    // (guillemets échappés quand la réponse est elle-même une chaîne JSON).
    const html = new RegExp(`html_url\\\\?"\\s*:\\s*\\\\?"${url.source}`, 'i').exec(text);
    const match = html ?? url.exec(text);
    return match?.[1] ? Number(match[1]) : undefined;
}

interface Block {
    type?: string;
    id?: string;
    name?: string;
    input?: unknown;
    tool_use_id?: string;
    content?: unknown;
}

/**
 * Première issue créée dans une conversation déjà écrite (onglet rouvert, ou chat antérieur à la
 * détection) : appels d'outils et leurs résultats, relus dans l'historique.
 */
export function createdIssueInHistory(repo: Repo, messages: Array<{ type: string; message?: unknown }>): number | undefined {
    const calls = new Map<string, { name: string; input: unknown }>();
    for (const entry of messages) {
        const content = (entry.message as { content?: unknown } | undefined)?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content as Block[]) {
            if (block.type === 'tool_use' && block.id && block.name) calls.set(block.id, { name: block.name, input: block.input });
            else if (block.type === 'tool_result' && block.tool_use_id) {
                const call = calls.get(block.tool_use_id);
                const number = call ? createdIssue(repo, call.name, call.input, block.content) : undefined;
                if (number !== undefined) return number;
            }
        }
    }
    return undefined;
}
