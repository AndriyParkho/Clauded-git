import type { HookCallbackMatcher, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * Découpage d'une spec en issues, côté session : c'est un brouillon local. Rien ne part sur GitHub tant
 * que l'utilisateur n'a pas cliqué « Create » ou demandé dans le chat de créer les issues ; la session
 * passe alors par l'outil de l'app, qui pose les liens et garde les numéros dans le découpage.
 */

export const CREATE_ISSUES = 'create_spec_issues';
export const CREATE_ISSUES_TOOL = `mcp__clauded__${CREATE_ISSUES}`;

/** Début de la consigne de découpage (voir `planPrompt`) : pendant ce tour, aucune création d'issue. */
export const SPLIT_PROMPT_START = 'Break the spec `';

/** L'appel créerait une issue GitHub : outil de l'app, `gh`, ou serveur MCP GitHub. */
export function createsIssue(tool: string, input: unknown): boolean {
    if (tool === CREATE_ISSUES_TOOL) return true;
    if (tool === 'Bash') {
        const command = String((input as { command?: unknown } | undefined)?.command ?? '');
        // Un `gh api …/issues` sans champ ni méthode d'écriture n'est qu'une lecture.
        if (/\bgh\s+issue\s+create\b|\bcreateIssue\b/.test(command)) return true;
        return /\bgh\s+api\b[^\n]*\/issues\b(?!\/)/.test(command) && /(?:\s-X\s*POST|--method[ =]POST|\s-[fF]\s|--field|--raw-field|--input)/i.test(command);
    }
    return /^mcp__.*(?:create_issue|issue_write)$/.test(tool);
}

/** Texte du dernier message envoyé par l'utilisateur (les résultats d'outils n'en sont pas). */
function lastPrompt(messages: SDKMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i]!;
        if (message.type !== 'user' || message.parent_tool_use_id !== null || (message as { isSynthetic?: boolean }).isSynthetic) continue;
        const content = message.message.content;
        const text = typeof content === 'string' ? content : content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
        if (text.trim()) return text.trim();
    }
    return '';
}

/** Refuse toute création d'issue pendant le tour de découpage, même si les réglages autorisent l'outil. */
export function specDraftHook(messages: () => SDKMessage[]): HookCallbackMatcher {
    return {
        hooks: [
            async (input) => {
                if (input.hook_event_name !== 'PreToolUse' || !createsIssue(input.tool_name, input.tool_input)) return {};
                if (!lastPrompt(messages()).startsWith(SPLIT_PROMPT_START)) return {};
                return {
                    hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'deny',
                        permissionDecisionReason: 'The breakdown is only a local draft for now: do not create any issue. Write the file, summarise it, and wait until I tell you to create the issues.',
                    },
                };
            },
        ],
    };
}

/** Consigne ajoutée au prompt système d'un onglet spec. */
export const SPEC_INSTRUCTIONS = [
    '# Issues of this spec',
    '',
    'When the spec is broken down into issues, the breakdown is a local draft: a JSON file next to the spec, shown to me in the app. Drafting or revising it means editing that file, never GitHub.',
    '- I also edit the draft in the app, which writes my corrections to the file: read it again before changing it. `include: false` marks an issue I set aside, `number` one that already exists on GitHub; keep both. `repo` (`owner/name`) is where an issue is created when it is not the main repository: set it as soon as the work belongs elsewhere. Changing it on an issue that already exists makes it a draft again: tell me that the old one is still open on GitHub.',
    `- Only when I explicitly tell you to create the issues, call the \`${CREATE_ISSUES_TOOL}\` tool. Approving the spec or the draft, or asking for changes to it, is not telling you to create them: if in doubt, ask. Do not create them with \`gh\` or another tool: the app would not know about them.`,
].join('\n');
