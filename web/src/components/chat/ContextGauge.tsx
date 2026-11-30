import type { ReactElement } from 'react';
import { Menu } from '../Menu';
import type { ContextPart, UsageInfo } from '../../../../shared/protocol';

/**
 * Seuils en tokens, pas en % : la fenêtre va de 200 k à 1 M selon le modèle, alors que le coût d'une
 * requête suit le nombre de tokens envoyés (tout le contexte, à chaque appel d'outil).
 * - sous 80 k : rien à faire ;
 * - dès 80 k : compacter à la fin de la phase en cours (exploration finie, avant de coder…) ;
 * - dès 150 k : compacter maintenant, ou `/clear` si la suite n'a rien à voir.
 */
export const COMPACT_SOON = 80_000;
export const COMPACT_NOW = 150_000;

const PART_LABELS: Record<string, string> = {
    system_prompt: 'System prompt',
    system_tools: 'Built-in tools',
    mcp_tools: 'MCP tools',
    mcp_instructions: 'MCP instructions',
    custom_agents: 'Subagents',
    memory_files: 'CLAUDE.md and memory',
    skills: 'Skills',
    messages: 'Conversation',
};
const PART_HINTS: Record<string, string> = {
    system_prompt: 'Claude Code prompt and app instructions (pages, context saving)',
    system_tools: 'Tool definitions (Read, Edit, Bash, Agent…)',
    mcp_tools: 'Loaded MCP tools (the others are deferred: only their name is listed)',
    mcp_instructions: 'Instructions text provided by each MCP server',
    custom_agents: 'Description of available subagents',
    memory_files: 'Account and repo CLAUDE.md, auto memory',
    skills: 'Name and description of each available skill',
    messages: 'Your messages, the replies, tool calls and their results',
};

export function formatTokens(tokens: number): string {
    if (tokens < 1000) return `${tokens}`;
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)} M`;
    return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)} k`;
}

function level(tokens: number): 'ok' | 'soon' | 'now' {
    return tokens >= COMPACT_NOW ? 'now' : tokens >= COMPACT_SOON ? 'soon' : 'ok';
}

const label = (part: ContextPart): string => PART_LABELS[part.id] ?? part.name;

/**
 * Tokens dans le contexte de la session, bien visibles dans la barre d'état ; au clic, ce qui les
 * occupe (fixe : prompt système, outils, CLAUDE.md… ; variable : la conversation) et quoi faire.
 */
export function ContextGauge({ usage, idle, onCompact, onClear }: { usage: UsageInfo | undefined; idle: boolean; onCompact: () => void; onClear: () => void }): ReactElement | null {
    const context = usage?.context;
    if (!context) return null;
    const state = level(context.tokens);
    const parts = context.parts ?? [];
    const messages = parts.find((p) => p.id === 'messages')?.tokens ?? 0;
    const fixed = Math.max(0, context.tokens - messages);
    const biggest = Math.max(1, ...parts.map((p) => p.tokens));
    const advice =
        state === 'now'
            ? 'Compact now (or start over if what comes next is unrelated): every request sends this whole context.'
            : state === 'soon'
              ? 'Compact at the end of the current phase (exploration done, before coding, after a PR).'
              : `Nothing to do. Compacting becomes useful around ${formatTokens(COMPACT_SOON)}.`;

    return (
        <Menu
            className="context-gauge statusbar-more"
            align="right"
            small
            closeOnClick={false}
            title={`${context.tokens.toLocaleString('en-GB')} tokens sent with every request — click for details`}
            label={
                <span className={`context-pill context-${state}`}>
                    <span className="context-bar" aria-hidden="true">
                        <span style={{ width: `${Math.min(100, (context.tokens / COMPACT_NOW) * 100)}%` }} />
                    </span>
                    <strong>{formatTokens(context.tokens)}</strong> tokens
                </span>
            }
        >
            <div className="context-detail">
                <div className="context-total">
                    <strong>{context.tokens.toLocaleString('en-GB')}</strong> tokens in context
                    <span className="muted">
                        {' '}
                        of {formatTokens(context.max)} ({Math.round(context.percent)}%)
                    </span>
                </div>
                <div className="muted context-split">
                    fixed {formatTokens(fixed)} · conversation {formatTokens(messages)}
                    {context.autoCompactAt ? ` · auto-compact at ${formatTokens(context.autoCompactAt)}` : ''}
                </div>
                <ul className="context-parts">
                    {parts.map((part) => (
                        <li key={part.id} title={PART_HINTS[part.id] ?? part.name}>
                            <span className="context-part-name">{label(part)}</span>
                            <span className="context-part-bar">
                                <span className={part.id === 'messages' ? 'is-messages' : ''} style={{ width: `${(part.tokens / biggest) * 100}%` }} />
                            </span>
                            <span className="context-part-tokens mono">{formatTokens(part.tokens)}</span>
                        </li>
                    ))}
                </ul>
                {context.memoryFiles && context.memoryFiles.length > 0 && (
                    <details className="context-files">
                        <summary className="muted">Loaded instruction files ({context.memoryFiles.length})</summary>
                        {context.memoryFiles.map((file) => (
                            <div key={file.path} className="mono">
                                {file.path.replace(/^\/Users\/[^/]+/, '~')} · {formatTokens(file.tokens)}
                            </div>
                        ))}
                    </details>
                )}
                <div className={`context-advice context-${state}`}>{advice}</div>
                <div className="context-actions">
                    <button className="small" disabled={!idle} onClick={onCompact} title="Summarise the conversation (/compact): keeps decisions, touched files and what is left to do">
                        Compact
                    </button>
                    <button className="small" disabled={!idle} onClick={onClear} title="New conversation in this tab (/clear), for an unrelated task">
                        New conversation
                    </button>
                </div>
            </div>
        </Menu>
    );
}
