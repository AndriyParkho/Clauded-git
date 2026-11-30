import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Modal } from '../Modal';
import { formatTokens } from './ContextGauge';
import type { MemoryFile, MemoryInfo } from '../../../../shared/protocol';
import { ErrorBox, useRetry } from '../ErrorBox';

const SCOPES: Array<{ scope: MemoryFile['scope']; label: string; hint: string }> = [
    { scope: 'project', label: 'Project', hint: 'CLAUDE.md in the tab folder (shared with the repo); CLAUDE.local.md stays local' },
    { scope: 'user', label: 'Account', hint: '~/.claude/CLAUDE.md, for all projects' },
    { scope: 'auto', label: 'Auto memory', hint: 'What Claude remembers on its own for this project: MEMORY.md is the loaded index, the other files are read on demand' },
];

const home = (path: string): string => path.replace(/^\/Users\/[^/]+/, '~');

/** Mémoire automatique : le nom du fichier suffit (le dossier, très long, est dans l'infobulle). */
const shortPath = (file: MemoryFile): string => (file.scope === 'auto' ? `memory/${file.path.split('/').at(-1) ?? ''}` : home(file.path));

/**
 * Fenêtre ouverte par `/memory` (menu du terminal, absent du SDK) : les fichiers de mémoire de
 * l'onglet, chargés ou non, et un bouton pour les ouvrir (ou les créer) dans VS Code. Les changements
 * comptent à la prochaine session (« Nouvelle conversation » ou réouverture de l'onglet).
 */
export function MemoryDialog({ runId, onClose }: { runId: number; onClose: () => void }): ReactElement {
    const [info, setInfo] = useState<MemoryInfo | undefined>();
    const [error, setError] = useState<string | undefined>();

    const [attempt, retry] = useRetry();

    useEffect(() => {
        setError(undefined);
        api.memory(runId).then(setInfo, (e: unknown) => setError(String(e)));
    }, [runId, attempt]);

    const open = (path: string): void => {
        setError(undefined);
        api.openMemoryFile(runId, path).then(
            () => api.memory(runId).then(setInfo),
            (e: unknown) => setError(String(e)),
        );
    };

    return (
        <Modal className="memory-modal" onClose={onClose}>
            <div className="mcp-head">
                <strong>Memory</strong>
                <span className="muted">instruction files for this tab</span>
                <span className="spacer" />
                <button className="small" onClick={onClose} title="Close">
                    ×
                </button>
            </div>
            {error && <ErrorBox error={error} onRetry={retry} className="" />}
            {!info && !error && <div className="muted pad">loading…</div>}
            {info &&
                SCOPES.map(({ scope, label, hint }) => {
                    const files = info.files.filter((f) => f.scope === scope);
                    if (files.length === 0) return null;
                    return (
                        <section key={scope} className="memory-scope">
                            <div className="memory-scope-head" title={hint}>
                                {label}
                            </div>
                            {files.map((file) => (
                                <div key={file.path} className={`memory-file ${file.exists ? '' : 'missing'}`}>
                                    <span className="mono memory-path" title={file.path}>
                                        {shortPath(file)}
                                    </span>
                                    <span className="muted memory-state">{file.tokens !== undefined ? `loaded · ${formatTokens(file.tokens)} tokens` : file.exists ? 'not loaded' : 'missing'}</span>
                                    <span className="spacer" />
                                    <button className="small" onClick={() => open(file.path)} title={file.exists ? 'Open in VS Code' : 'Create the file and open it in VS Code'}>
                                        {file.exists ? 'Open' : 'Create'}
                                    </button>
                                </div>
                            ))}
                        </section>
                    );
                })}
            <div className="muted memory-note">Changes take effect in the tab's next session (New conversation, or reopening it). To make Claude remember something, you can also ask it in the chat.</div>
        </Modal>
    );
}
