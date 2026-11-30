import { isAbsolute, relative, resolve } from 'node:path';
import { query, type CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { git } from './git.js';
import { jobs } from './jobs.js';
import type { JobInfo } from '../shared/protocol.js';

/**
 * Résolution des conflits d'un merge fait hors de tout onglet (dans develop, ou dans le worktree de
 * passage) : un agent sans onglet ni session enregistrée, suivi comme un job (sortie, arrêt). Aucun
 * contexte de conversation à garder : un modèle plus léger que celui des chats suffit.
 */

const TIMEOUT_MS = 20 * 60_000;
const MAX_TURNS = 80;
const TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'];

interface Merge {
    from: string;
    into: string;
    path: string;
}

export async function mergeInProgress(path: string): Promise<boolean> {
    return (await git(path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
}

/** `undefined` si le merge est fini et poussé, sinon ce qui manque. */
export async function mergeUnfinished(merge: Merge): Promise<string | undefined> {
    const conflicted = (await git(merge.path, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim();
    if (conflicted) return `files still conflicted:\n${conflicted}`;
    if (await mergeInProgress(merge.path)) return 'the merge was not committed';
    const head = (await git(merge.path, ['rev-parse', 'HEAD'])).stdout.trim();
    const remote = (await git(merge.path, ['ls-remote', 'origin', `refs/heads/${merge.into}`])).stdout.trim().split(/\s+/)[0];
    if (head !== remote) return `origin/${merge.into} is not at the merge commit (not pushed?)`;
    return undefined;
}

const UNATTENDED = [
    '',
    'You are running unattended: nobody will answer questions or read your messages before you finish.',
    '- Only touch files of this worktree; do not switch branches, rebase, reset or force-push.',
    '- Keep both sides: never resolve by discarding one side wholesale (`git checkout --ours/--theirs` on a whole file) unless that side is clearly obsolete.',
    '- After resolving, check that no conflict markers remain, and run a quick check (typecheck or tests of the touched package) when it is cheap.',
    '- If a conflict needs a product decision you cannot infer from the code, do not commit: leave the merge in progress and explain which files and why.',
    '- End with a short summary: files resolved and how.',
].join('\n');

/** Écritures dans le worktree du merge seulement ; le reste (lectures, Bash) est permis. */
function scopedTo(path: string): CanUseTool {
    const root = resolve(path);
    return async (tool, input) => {
        const file = (input as { file_path?: unknown }).file_path;
        if ((tool === 'Edit' || tool === 'Write') && typeof file === 'string') {
            const rel = relative(root, resolve(root, file));
            if (rel.startsWith('..') || isAbsolute(rel)) return { behavior: 'deny', message: `Only files inside ${root} can be modified.` };
        }
        return { behavior: 'allow', updatedInput: input };
    };
}

/** Ligne de log d'un appel d'outil. */
function describe(name: string, input: unknown): string {
    const args = (input ?? {}) as { command?: unknown; file_path?: unknown; pattern?: unknown };
    if (typeof args.command === 'string') return `$ ${args.command}`;
    if (typeof args.file_path === 'string') return `${name} ${args.file_path}`;
    if (typeof args.pattern === 'string') return `${name} ${args.pattern}`;
    return name;
}

/**
 * Lance l'agent : un job de l'onglet `runId` (0 hors onglet), qui échoue si le merge n'est pas fini
 * et poussé à la fin. `hold` garde le verrou des merges du worktree pendant le travail.
 */
export function resolveConflictsInBackground(runId: number, merge: Merge, model: string, instructions: string, hold: <T>(work: () => Promise<T>) => Promise<T>): JobInfo {
    const abort = new AbortController();
    return jobs.task(
        runId,
        `Resolve conflicts ${merge.from} → ${merge.into} (${model})`,
        (log) =>
            hold(async () => {
                const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
                try {
                    log(`Agent (${model}) resolving the conflicts in ${merge.path}…`);
                    const q = query({
                        prompt: instructions + '\n' + UNATTENDED,
                        options: {
                            cwd: merge.path,
                            model,
                            tools: TOOLS,
                            systemPrompt: { type: 'preset', preset: 'claude_code' },
                            settingSources: ['user', 'project', 'local'],
                            permissionMode: 'default',
                            canUseTool: scopedTo(merge.path),
                            mcpServers: {},
                            strictMcpConfig: true,
                            settings: { disableClaudeAiConnectors: true },
                            persistSession: false,
                            maxTurns: MAX_TURNS,
                            abortController: abort,
                            env: { ...process.env, CLAUDECODE: undefined },
                        },
                    });
                    for await (const message of q) {
                        if (message.type === 'assistant') {
                            for (const block of message.message.content) {
                                if (block.type === 'text' && block.text.trim()) log(block.text.trim());
                                else if (block.type === 'tool_use') log(describe(block.name, block.input));
                            }
                        } else if (message.type === 'result') {
                            if (message.subtype !== 'success') throw new Error(`agent stopped (${message.subtype})`);
                        }
                    }
                    const missing = await mergeUnfinished(merge);
                    if (missing) throw new Error(`Not resolved: ${missing}`);
                    log(`\n✓ ${merge.from} merged into ${merge.into} and pushed.`);
                    return true;
                } finally {
                    clearTimeout(timer);
                }
            }),
        { abort, dir: merge.path },
    );
}
