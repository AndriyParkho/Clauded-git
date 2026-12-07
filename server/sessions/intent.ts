import { join, resolve, sep } from 'node:path';
import type { EffortLevel, HookCallbackMatcher, HookEvent, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { artifactsDir } from '../artifacts.js';
import { REVIEWS_DIR } from '../review.js';
import type { InvestigationEnv, Run } from '../../shared/protocol.js';

/**
 * Comportement d'un chat selon son intention (voir `RunIntent`) : consigne ajoutée au prompt
 * système, garde-fous (lecture seule, serveurs MCP de l'environnement), effort par défaut.
 */

/** Rapport d'une investigation : dans le dossier d'artifacts de l'onglet (affiché par l'app, seul endroit où la session peut écrire). */
export function reportPath(runId: number): string {
    return join(artifactsDir(runId), 'investigation.md');
}

export const ENV_LABEL: Record<InvestigationEnv, string> = { prod: 'prod', prelive: 'prelive' };

/** Effort par défaut d'un nouvel onglet selon son intention. */
export function intentEffort(intent: Run['intent']): EffortLevel | null {
    return intent === 'question' ? 'low' : null;
}

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Un serveur MCP propre à un environnement : `aws-cloudwatch-prelive`, `grafana_prelive`… */
const PRELIVE = /[-_]prelive$/i;

/** Nom tel qu'il apparaît dans les noms d'outils (`mcp__<serveur>__<outil>`). */
const normalize = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

/**
 * Serveur MCP à bloquer pour une investigation dans `env` : en prod, les serveurs `*-prelive` ; en
 * prelive, les serveurs qui ont un jumeau `*-prelive` (ceux sans jumeau, comme la doc, restent permis).
 */
export function blockedForEnv(server: string, env: InvestigationEnv, servers: string[]): boolean {
    if (env === 'prod') return PRELIVE.test(server);
    if (PRELIVE.test(server)) return false;
    return servers.some((s) => PRELIVE.test(s) && normalize(s).replace(PRELIVE, '').toLowerCase() === normalize(server).toLowerCase());
}

function deny(reason: string): HookJSONOutput {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

function inside(path: string, dir: string): boolean {
    const target = resolve(path);
    return target === dir || target.startsWith(dir + sep);
}

/**
 * Onglet de PR sans worktree : sa session tourne dans le checkout principal du dépôt, qui n'est pas sur
 * la branche de la PR (et où tu travailles peut-être). Il est en lecture seule, comme une question.
 */
export function prWithoutWorktree(run: Pick<Run, 'type' | 'worktree'>): boolean {
    return run.type === 'pr' && run.worktree === null;
}

/**
 * Commandes git qui changent le checkout (branche, fichiers, historique) : `git checkout`, `git -C x
 * switch`, `gh pr checkout`… Les lectures (`git show`, `git grep`, `git fetch`) restent permises.
 */
const CHECKOUT_CHANGES = /\bgit(?:\s+(?:-[Cc]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+(?:checkout|switch|reset|restore|stash|pull|merge|rebase|commit|push|clean|cherry-pick|revert|am|apply|rm|mv|add)\b|\bgh\s+pr\s+checkout\b/;

/** Fichier de documentation ou de consignes (ce que l'onglet des consignes du dépôt peut modifier). */
function isDoc(path: string, root: string): boolean {
    const rel = resolve(path).slice(root.length + 1);
    return /\.(md|mdc|markdown|txt)$/i.test(rel) || /^(\.claude|\.cursor|\.github)\//.test(rel) || rel.startsWith('docs/');
}

/**
 * Garde-fous d'une session en lecture seule (investigation, question, PR sans worktree) : écriture
 * permise seulement dans le dossier d'artifacts de l'onglet (et le fichier de review pour une PR) ;
 * pour une investigation, seulement les serveurs MCP de son environnement ; pour une PR sans worktree,
 * pas de commande git qui touche au checkout principal. Un hook plutôt que `canUseTool` : il
 * s'applique même quand les réglages du compte autorisent déjà l'outil.
 */
export function intentHooks(run: Run, mcpServers: () => Promise<string[]>): Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined {
    const pr = prWithoutWorktree(run);
    if (!run.intent && !pr) return undefined;
    const artifacts = resolve(artifactsDir(run.id));
    // Onglet des consignes du dépôt : il n'écrit que de la documentation, dans son worktree.
    const guide = run.intent === 'guide' && run.worktree !== null ? resolve(run.worktree) : null;
    const writable = pr ? [artifacts, resolve(REVIEWS_DIR)] : [artifacts];
    const canWrite = (path: string): boolean => writable.some((dir) => inside(path, dir)) || (guide !== null && inside(path, guide) && isDoc(path, guide));
    const env = run.intent === 'investigation' ? (run.env ?? 'prod') : null;
    const why = guide
        ? `Coding guide tab: you only edit documentation and instruction files (Markdown, \`.claude/\`, \`.cursor/rules\`…) in ${guide}, not the code.`
        : run.intent
        ? `Read-only tab (${run.intent}): you do not modify the code. Write only in ${artifacts}/ (report, pages). Propose changes in your answer or in the report.`
        : `PR tab without a worktree: you are in the main checkout, which is not on the PR branch, so you do not modify it. Write only in ${artifacts}/ or the review file. If changes are needed, propose them, or ask me to create a worktree for the PR (“Create worktree” button of the tab).`;
    return {
        PreToolUse: [
            {
                hooks: [
                    async (input) => {
                        if (input.hook_event_name !== 'PreToolUse') return {};
                        const tool = input.tool_name;
                        if (WRITE_TOOLS.has(tool)) {
                            const args = (input.tool_input ?? {}) as { file_path?: string; notebook_path?: string };
                            const path = args.file_path ?? args.notebook_path;
                            if (path && canWrite(path)) return {};
                            return deny(why);
                        }
                        if (pr && tool === 'Bash') {
                            const command = String((input.tool_input as { command?: unknown } | undefined)?.command ?? '');
                            if (CHECKOUT_CHANGES.test(command)) {
                                return deny(`PR tab without a worktree: this command would change the main checkout (branch or files), which is not the PR's. Read the PR with \`git show <commit>:<path>\`, \`git grep <pattern> <commit>\` or \`gh pr diff\`; if you really need the branch checked out, ask me to create a worktree.`);
                            }
                        }
                        if (env && tool.startsWith('mcp__')) {
                            const server = input.mcp_server?.name ?? tool.slice(5).split('__')[0] ?? '';
                            if (blockedForEnv(server, env, await mcpServers().catch(() => []))) {
                                return deny(`Investigation in ${env}: the MCP server "${server}" belongs to another environment. Use ${env === 'prod' ? 'the server without the -prelive suffix' : 'its -prelive twin'}.`);
                            }
                        }
                        return {};
                    },
                ],
            },
        ],
    };
}

/** Consigne d'un onglet de PR : où lire le code, selon qu'il a un worktree ou non. */
function prInstructions(run: Run): string | undefined {
    if (run.type !== 'pr' || run.prNumber === null) return undefined;
    const n = run.prNumber;
    if (!prWithoutWorktree(run)) {
        return [
            `# PR #${n}`,
            '',
            `You are in a worktree on the PR branch${run.branch ? ` (\`${run.branch}\`)` : ''}: read and search the files directly. If earlier in this conversation you were in the main checkout of the repository (tab opened without a worktree), that is over: use the files of this worktree from now on.`,
        ].join('\n');
    }
    return [
        `# PR #${n}, without a worktree`,
        '',
        `This tab was opened on PR #${n} without a worktree: you are in the main checkout of the repository, which is **not** on the PR branch${run.branch ? ` (\`${run.branch}\`)` : ''}, and may hold my own work in progress.`,
        `- Read the PR from git, not from the checkout: latest commit with \`gh pr view ${n} --json headRefOid -q .headRefOid\` (already fetched by the app; if git says the object is missing, run \`git fetch origin pull/${n}/head\`), diff with \`gh pr diff ${n}\`, whole files with \`git show <commit>:<path>\`, search with \`git grep <pattern> <commit>\`. Read, Grep and Glob on the checkout show other versions of the files: use them only for code the PR does not touch, and keep that in mind with subagents too (tell them the commit).`,
        '- Read-only: do not modify files (Edit and Write are blocked, except in the artifacts folder and the review file), and do not run commands that change the checkout (checkout, switch, reset, stash, pull, commit…, `gh pr checkout`: blocked).',
        '- If you need to run the tests, build, or modify the code, say so: I can create a worktree for the PR, and this conversation will continue there.',
    ].join('\n');
}

/** Consigne ajoutée au prompt système selon l'intention de l'onglet. */
export function intentInstructions(run: Run): string | undefined {
    const pr = prInstructions(run);
    if (pr) return pr;
    if (run.intent === 'guide') {
        return [
            '# Repository instructions from my reviews',
            '',
            "This tab turns my review comments into the repository's instructions and documentation, in its own worktree and branch. Read the repository as much as needed, but edit only documentation and instruction files (Edit and Write are blocked elsewhere), do not run commands that change anything outside this worktree, and do not commit: I review the diff and commit myself.",
        ].join('\n');
    }
    if (run.intent === 'question') {
        return [
            '# Question about the code',
            '',
            "This tab is for understanding the code, not changing it. Answer by reading (Read, Grep, Glob, an Explore subagent for broad searches), with `file:line` references. Keep answers short and direct.",
            "Do not modify any file in the repository (Edit and Write are blocked, except in the artifacts folder) and do not run any command that changes anything.",
        ].join('\n');
    }
    if (run.intent !== 'investigation') return undefined;
    const env = run.env ?? 'prod';
    const link = run.issueNumber !== null ? ` linked to issue #${run.issueNumber}` : run.prNumber !== null ? ` linked to PR #${run.prNumber}` : '';
    const mcp =
        env === 'prod'
            ? 'MCP servers: the prod ones (`*-prelive` servers are blocked).'
            : "MCP servers: the prelive ones (`*-prelive`); a server that has a `*-prelive` twin is blocked, those without a twin remain usable.";
    return [
        `# Investigation (environment: ${env})`,
        '',
        `This tab is for investigating a problem${link} in the **${env}** environment. You are trying to understand, not to fix:`,
        "- Read-only: do not modify any file in the repository (Edit and Write are blocked, except in the artifacts folder), and do not run any command that changes state (deployment, database write, restart, push, migration, purge…). If such an action seems necessary, propose it without running it.",
        `- Sources: logs, metrics, alarms, traces, then the repository code to connect what you observe to the behaviour. ${mcp}`,
        '- Method: state your hypotheses, look for evidence for or against them (queries and timestamped log excerpts), build a timeline. Distinguish what is established from what is assumed. Bound your queries in time to keep results short.',
        `- Report: when you have reached a conclusion, or when asked, write it in Markdown to \`${reportPath(run.id)}\` (rewrite the same file to update it). A \`# …\` heading that sums up the problem in one line (it may become an issue title), then: Context, Findings (with evidence), Cause (or remaining hypotheses), Impact, Proposed fix (files and changes, without applying them), How to verify. It will be published on GitHub: no secrets, no personal data.`,
    ].join('\n');
}
