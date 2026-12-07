import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { useStore } from '../../store';
import { send } from '../../ws';
import type { McpServerInfo, McpServerState, McpStatus } from '../../../../shared/protocol';

const STATE: Record<McpServerState, { label: string; dot: string; order: number }> = {
    connected: { label: 'connected', dot: 'dot-idle', order: 0 },
    pending: { label: 'connecting…', dot: 'dot-starting', order: 1 },
    'needs-auth': { label: 'needs authentication', dot: 'dot-waiting', order: 2 },
    failed: { label: 'failed', dot: 'dot-error', order: 3 },
    disabled: { label: 'disabled', dot: '', order: 4 },
};

type ServerAction = 'reconnect' | 'enable' | 'disable';

const PENDING_LABEL: Record<ServerAction, string> = { reconnect: 'reconnecting…', enable: 'enabling…', disable: 'disabling…' };
const DONE_LABEL: Record<ServerAction, string> = { reconnect: 'Reconnected', enable: 'Enabled', disable: 'Disabled' };
const FAIL_LABEL: Record<ServerAction, string> = { reconnect: 'Reconnect', enable: 'Enable', disable: 'Disable' };

function ServerRow({
    server,
    busy,
    pending,
    result,
    onAction,
}: {
    server: McpServerInfo;
    busy: boolean;
    pending: ServerAction | undefined;
    result: McpStatus['lastAction'];
    onAction: (action: ServerAction) => void;
}): ReactElement {
    const [open, setOpen] = useState(false);
    const state = pending ? { label: PENDING_LABEL[pending], dot: 'dot-starting' } : STATE[server.status];
    const act = onAction;
    return (
        <div className={`mcp-server ${server.status}`}>
            <div className="mcp-row">
                <span className={`dot ${state.dot}`} title={state.label} />
                <span className="mcp-name">{server.name}</span>
                <span className="muted">
                    {state.label}
                    {server.version ? ` · v${server.version}` : ''}
                    {server.transport ? ` · ${server.transport}` : ''}
                    {server.scope ? ` · ${server.scope}` : ''}
                </span>
                <span className="spacer" />
                {server.tools.length > 0 && (
                    <button className="link" onClick={() => setOpen(!open)}>
                        {server.tools.length} tool{server.tools.length !== 1 ? 's' : ''} {open ? '▴' : '▾'}
                    </button>
                )}
                {server.status !== 'disabled' && (
                    <button className="small" disabled={busy} onClick={() => act('reconnect')} title="Reconnect to this server">
                        Reconnect
                    </button>
                )}
                <button className="small" disabled={busy} onClick={() => act(server.status === 'disabled' ? 'enable' : 'disable')}>
                    {server.status === 'disabled' ? 'Enable' : 'Disable'}
                </button>
            </div>
            {result &&
                (result.ok ? (
                    <div className="mcp-result ok">
                        ✓ {DONE_LABEL[result.action]}
                        {result.action !== 'disable' && server.status !== 'connected' ? ` — now ${STATE[server.status].label}` : ''}
                    </div>
                ) : (
                    <div className="error mcp-error">
                        {FAIL_LABEL[result.action]} failed: {result.error}
                    </div>
                ))}
            {server.target && <div className="muted mono mcp-target">{server.target}</div>}
            {server.error && <div className="error mcp-error">{server.error}</div>}
            {server.status === 'needs-auth' && <div className="muted">OAuth authentication is done from a terminal: `claude` then `/mcp`.</div>}
            {open && (
                <div className="mcp-tools">
                    {server.tools.map((tool) => (
                        <div key={tool.name} className="mcp-tool" title={tool.description}>
                            <span className="mono">{tool.name}</span>
                            {tool.description && <span className="muted"> — {tool.description.split('\n')[0]?.slice(0, 140)}</span>}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

/**
 * Fenêtre ouverte par `/mcp` ou le bouton MCP : chaque serveur, son état, ses outils, et des actions.
 * Elle s'affiche au-dessus du chat et n'ajoute rien à la conversation.
 */
export function McpDialog({ status }: { status: McpStatus }): ReactElement {
    const dismiss = useStore((s) => s.dismissMcp);
    return (
        <div className="modal-backdrop" onClick={() => dismiss(status.runId)}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
                <McpCard status={status} />
            </div>
        </div>
    );
}

function McpCard({ status }: { status: McpStatus }): ReactElement {
    const dismiss = useStore((s) => s.dismissMcp);
    // Action en cours : elle dure jusqu'à la prochaine réponse du serveur (nouvel `at`), pas un délai fixe.
    const [pending, setPending] = useState<{ server: string; action: ServerAction; since: string } | undefined>();
    const [refreshing, setRefreshing] = useState<string | undefined>();
    const waiting = pending !== undefined && pending.since === status.at;
    const isRefreshing = refreshing !== undefined && refreshing === status.at;
    const busy = waiting || isRefreshing;
    // Filet de sécurité : si le serveur ne répond jamais (session fermée, erreur), on rend la main après 60 s.
    useEffect(() => {
        if (!busy) return;
        const timer = setTimeout(() => {
            setPending(undefined);
            setRefreshing(undefined);
        }, 60_000);
        return () => clearTimeout(timer);
    }, [busy]);
    // Le résultat affiché est celui de la dernière action, tant qu'aucune autre n'est lancée.
    const result = !waiting ? status.lastAction : undefined;
    const run = (server: string, action: ServerAction): void => {
        setPending({ server, action, since: status.at });
        send({ type: 'mcp', runId: status.runId, action, server });
    };
    const refresh = (): void => {
        setRefreshing(status.at);
        send({ type: 'mcp', runId: status.runId, action: 'status' });
    };
    const servers = [...status.servers].sort((a, b) => STATE[a.status].order - STATE[b.status].order || a.name.localeCompare(b.name));
    const counts = servers.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s.status]: (acc[s.status] ?? 0) + 1 }), {});
    const summary = (Object.keys(STATE) as McpServerState[])
        .filter((k) => counts[k])
        .map((k) => `${counts[k]} ${STATE[k].label}`)
        .join(', ');

    return (
        <div className="mcp-card">
            <div className="mcp-head">
                <strong>MCP servers</strong>
                <span className="muted">
                    {servers.length} server{servers.length !== 1 ? 's' : ''}: {summary || 'none'} · {new Date(status.at).toLocaleTimeString('en-GB')}
                </span>
                <span className="spacer" />
                <button className="small" disabled={busy} onClick={refresh} title="Refresh">
                    {isRefreshing ? '…' : '↻'}
                </button>
                <button className="small" onClick={() => dismiss(status.runId)} title="Close">
                    ×
                </button>
            </div>
            {servers.map((server) => (
                <ServerRow
                    key={server.name}
                    server={server}
                    busy={busy}
                    pending={waiting && pending.server === server.name ? pending.action : undefined}
                    result={result?.server === server.name ? result : undefined}
                    onAction={(action) => run(server.name, action)}
                />
            ))}
        </div>
    );
}
