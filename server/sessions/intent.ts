import { join, resolve, sep } from 'node:path';
import type { EffortLevel, HookCallbackMatcher, HookEvent, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { artifactsDir } from '../artifacts.js';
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
 * Garde-fous d'une session en lecture seule (investigation, question) : écriture permise seulement
 * dans le dossier d'artifacts de l'onglet, et pour une investigation, seulement les serveurs MCP de
 * son environnement. Un hook plutôt que `canUseTool` : il s'applique même quand les réglages du
 * compte autorisent déjà l'outil.
 */
export function intentHooks(run: Run, mcpServers: () => Promise<string[]>): Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined {
    if (!run.intent) return undefined;
    const artifacts = resolve(artifactsDir(run.id));
    const env = run.intent === 'investigation' ? (run.env ?? 'prod') : null;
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
                            if (path && inside(path, artifacts)) return {};
                            return deny(`Read-only tab (${run.intent}): you do not modify the code. Write only in ${artifacts}/ (report, pages). Propose changes in your answer or in the report.`);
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

/** Consigne ajoutée au prompt système selon l'intention de l'onglet. */
export function intentInstructions(run: Run): string | undefined {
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
