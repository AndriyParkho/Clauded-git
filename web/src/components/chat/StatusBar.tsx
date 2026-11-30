import type { ReactElement } from 'react';
import { useState } from 'react';
import { stateDot } from '../Tabs';
import { Menu } from '../Menu';
import { COMPACT_SOON, ContextGauge } from './ContextGauge';
import { send } from '../../ws';
import { api } from '../../api';
import { useStore } from '../../store';
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { EffortLevel, ModelChoice, Run, UsageInfo } from '../../../../shared/protocol';

const FALLBACK_MODELS: ModelChoice[] = [
    { value: 'claude-fable-5-1', displayName: 'Fable 5.1', description: '' },
    { value: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '' },
    { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: '' },
    { value: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: '' },
];
/** Niveaux d'effort, du plus économe au plus coûteux. */
export const EFFORTS: Record<EffortLevel, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
/** Effort des onglets qui n'en ont pas choisi (voir DEFAULT_EFFORT côté serveur). */
const DEFAULT_EFFORT: EffortLevel = 'medium';

/** Niveaux proposés pour le modèle de l'onglet (tous si on ne sait pas encore lesquels il accepte). */
export function effortChoices(model: ModelChoice | undefined): EffortLevel[] {
    return model?.efforts?.length ? model.efforts : (Object.keys(EFFORTS) as EffortLevel[]);
}

const MODES: Array<{ value: PermissionMode; label: string }> = [
    { value: 'default', label: 'normal (everything accepted by the app)' },
    { value: 'acceptEdits', label: 'accept edits' },
    { value: 'plan', label: 'plan mode' },
    { value: 'bypassPermissions', label: 'bypass' },
];

/**
 * Copie la commande qui reprend cette session dans un terminal (`claude --resume`), pour continuer
 * la conversation hors de l'app. À lancer une fois l'onglet fermé : deux processus sur la même session
 * écriraient dans le même transcript.
 */
function CopyResume({ command }: { command: string }): ReactElement {
    const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
    const copy = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(command);
            setState('copied');
        } catch {
            setState('failed');
        }
        setTimeout(() => setState('idle'), 2000);
    };
    return (
        <button role="menuitem" data-keep-open="1" onClick={() => void copy()} title={`Resume this session in a terminal (close the tab first).\nCopies: ${command}`}>
            {state === 'copied' ? 'Command copied ✓' : state === 'failed' ? 'Copy failed' : 'Copy “claude --resume”'}
        </button>
    );
}

interface Props {
    run: Run;
    models: ModelChoice[];
    permissions: number;
    usage: UsageInfo | undefined;
}

export function StatusBar({ run, models, permissions, usage }: Props): ReactElement {
    const choices = models.length > 0 ? models : FALLBACK_MODELS;
    const list = run.model && !choices.some((m) => m.value === run.model) ? [{ value: run.model, displayName: run.model, description: '' }, ...choices] : choices;
    const resumeCommand = run.sessionId ? `cd ${run.cwd} && claude --resume ${run.sessionId}` : '';
    const context = usage?.context;
    const notify = useStore((s) => s.notify);
    // Après le premier tour, `run.model` est l'identifiant complet renvoyé par le CLI
    // (`claude-opus-5-5`), absent de la liste des alias (`default`, `opus`…) : modèle inconnu,
    // on propose alors tous les niveaux plutôt que de cacher l'effort.
    const modelInfo = models.find((m) => m.value === run.model);
    const efforts = effortChoices(modelInfo);
    const effort = run.effort ?? DEFAULT_EFFORT;
    // Modèle connu sans effort réglable (Haiku…) : rien à choisir.
    const noEffort = modelInfo !== undefined && !modelInfo.efforts;
    const idle = run.state === 'idle';
    const compact = (): void => send({ type: 'prompt', runId: run.id, text: '/compact' });
    const clear = async (): Promise<void> => {
        if (!window.confirm("Start over with an empty conversation in this tab? The previous one can still be resumed from the issue or repo history.")) return;
        try {
            await api.resetRun(run.id);
        } catch (error) {
            notify(String(error), run.id);
        }
    };

    return (
        <div className="statusbar">
            <span className="status-state">
                {stateDot(run.state)} {run.state}
            </span>
            <select value={run.model ?? ''} onChange={(e) => send({ type: 'setModel', runId: run.id, model: e.target.value })} title="Model">
                {!run.model && <option value="">model…</option>}
                {list.map((model) => (
                    <option key={model.value} value={model.value} title={model.description}>
                        {model.displayName}
                    </option>
                ))}
            </select>
            {!noEffort && (
                <select
                    value={effort}
                    onChange={(e) => send({ type: 'setEffort', runId: run.id, effort: e.target.value as EffortLevel })}
                    title={`Effort (thinking): medium is enough for most tasks; high and above use noticeably more.${run.effort ? '' : '\nApp default value.'}`}
                    aria-label="Effort"
                >
                    {efforts.map((level) => (
                        <option key={level} value={level}>
                            effort {EFFORTS[level]}
                        </option>
                    ))}
                </select>
            )}
            <select value={run.permissionMode ?? 'default'} onChange={(e) => send({ type: 'setPermissionMode', runId: run.id, mode: e.target.value as PermissionMode })} title="Permission mode">
                {MODES.map((mode) => (
                    <option key={mode.value} value={mode.value}>
                        {mode.label}
                    </option>
                ))}
            </select>
            <span className="muted status-perms" title="Commands and tools automatically accepted in this session">
                {permissions} permissions
            </span>
            <span className="spacer" />
            <ContextGauge usage={usage} idle={idle} onCompact={compact} onClear={() => void clear()} />
            {context && context.tokens >= COMPACT_SOON && idle && (
                <button className="link small-text" onClick={compact} title="Summarise the conversation (/compact): subsequent requests send far fewer tokens">
                    compact
                </button>
            )}
            <span className="muted" title="Session cost">
                ${run.costUsd.toFixed(2)}
            </span>
            {run.lastError && (
                <span className="error" title={run.lastError}>
                    error
                </span>
            )}
            <Menu icon="more" title="More session actions" align="right" className="statusbar-more" small>
                <button role="menuitem" disabled={run.state === 'closed'} onClick={() => send({ type: 'mcp', runId: run.id, action: 'status' })} title="Status of the session's MCP servers (like /mcp)">
                    MCP servers…
                </button>
                <button role="menuitem" disabled={!idle} onClick={compact} title="Summarise the conversation to lighten subsequent requests (like /compact). Do it at the end of a phase, for example between exploration and coding.">
                    Compact conversation
                </button>
                <button role="menuitem" disabled={run.state === 'running' || run.state === 'waiting'} onClick={() => void clear()} title="New conversation in the same tab (like /clear), for a task unrelated to the previous one">
                    New conversation
                </button>
                {resumeCommand && <CopyResume command={resumeCommand} />}
            </Menu>
        </div>
    );
}
