import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { addReply, getFeedback } from '../db.js';
import type { Run } from '../../shared/protocol.js';

/**
 * Outils que l'app fournit elle-même aux sessions (serveur MCP dans le processus). Pour l'instant :
 * la réponse de l'agent à chaque commentaire de review envoyé au chat, gardée avec le commentaire
 * (historique dans le panneau du diff, contexte pour les consignes du dépôt).
 */

export const APP_MCP = 'clauded';
export const ANSWER_TOOL = `mcp__${APP_MCP}__answer_review_comments`;

export function appMcpServer(run: Run): McpSdkServerConfigWithInstance | undefined {
    const repoId = run.repoId;
    if (repoId === null) return undefined;
    return createSdkMcpServer({
        name: APP_MCP,
        version: '1.0.0',
        tools: [
            tool(
                'answer_review_comments',
                "Posts your reply in the threads of review comments the user sent you (each thread has an id like `c12`), like replying to a review comment on GitHub. Call it once you have dealt with the comments or with the user's reply in a thread, before your chat summary, with one entry per thread. The user reads these replies under each comment in the diff and can answer them.",
                {
                    answers: z
                        .array(
                            z.object({
                                id: z.number().int().describe('Thread id, without the `c` (c12 → 12)'),
                                status: z.enum(['done', 'partial', 'answered', 'declined']).describe('done: changed as asked; partial: only part of it; answered: a question or remark that called for an answer, not a change; declined: not done'),
                                answer: z.string().describe('Your reply. For done: what you changed, in a few words ("Implemented" is enough when obvious). For partial/declined: why. For answered: your answer. Markdown allowed.'),
                            }),
                        )
                        .min(1),
                },
                async ({ answers }) => {
                    const unknown: number[] = [];
                    for (const a of answers) {
                        const comment = getFeedback(a.id);
                        if (!comment || comment.repoId !== repoId) unknown.push(a.id);
                        else addReply(a.id, 'agent', a.answer.trim(), a.status);
                    }
                    const saved = answers.length - unknown.length;
                    const text = `${saved} repl${saved !== 1 ? 'ies' : 'y'} posted.${unknown.length ? ` Unknown comment id(s) in this repository: ${unknown.map((id) => `c${id}`).join(', ')}.` : ''}`;
                    return { content: [{ type: 'text', text }], ...(unknown.length && saved === 0 ? { isError: true } : {}) };
                },
            ),
        ],
    });
}
