import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { addReply, getFeedback } from '../db.js';
import { CREATE_ISSUES } from './specDraft.js';
import type { Run } from '../../shared/protocol.js';

/**
 * Outils que l'app fournit elle-même aux sessions (serveur MCP dans le processus) :
 * - la réponse de l'agent à chaque commentaire de review envoyé au chat, gardée avec le commentaire
 *   (historique dans le panneau du diff, contexte pour les consignes du dépôt) ;
 * - dans un onglet spec, la création sur GitHub des issues du découpage, quand l'utilisateur la demande.
 */

export const APP_MCP = 'clauded';
export const ANSWER_TOOL = `mcp__${APP_MCP}__answer_review_comments`;

export function appMcpServer(run: Run): McpSdkServerConfigWithInstance | undefined {
    const tools = [...(run.repoId !== null ? [answerTool(run.repoId)] : []), ...(run.type === 'spec' ? [createIssuesTool(run.id)] : [])];
    if (tools.length === 0) return undefined;
    return createSdkMcpServer({ name: APP_MCP, version: '1.0.0', tools: tools as SdkMcpToolDefinition<any>[] });
}

function createIssuesTool(runId: number) {
    return tool(
        CREATE_ISSUES,
        "Creates on GitHub the issues of this spec's draft breakdown (the ones not set aside and not created yet), with their parent/child and blocked-by links. Issues cannot be deleted afterwards without admin rights: call it only when the user has explicitly told you to create the issues, never on your own after drafting or revising. Issues that already exist are left as they are, even if the draft has changed since.",
        {},
        async () => {
            try {
                // Import différé : spec.ts dépend du gestionnaire de sessions, qui charge ce fichier.
                const { createIssuesFromChat } = await import('../spec.js');
                return { content: [{ type: 'text' as const, text: await createIssuesFromChat(runId) }] };
            } catch (error) {
                return { content: [{ type: 'text' as const, text: `Not finished: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
            }
        },
    );
}

function answerTool(repoId: number) {
    return tool(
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
    );
}
