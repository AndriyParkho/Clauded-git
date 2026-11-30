import type { ReactElement } from 'react';
import { useEffect, useRef } from 'react';
import { api } from '../api';
import { useCached } from '../cache';
import { useStore } from '../store';
import { CleanupButton } from './CleanupDialog';
import { Icon } from './Icon';
import type { WorktreeStats } from '../../../shared/protocol';

/** Au-delà (nombre ou place), le total passe en orange : il est temps de nettoyer. */
const MANY_WORKTREES = 10;
const HEAVY_BYTES = 10 * 1024 ** 3;
/** Relecture périodique ; le serveur garde la taille de chaque worktree 15 min. */
const REFRESH_MS = 5 * 60_000;

export function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toLocaleString('en-GB', { maximumFractionDigits: 1 })} GB`;
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Worktrees de tous les dépôts, relus quand un nettoyage finit ou qu'un onglet en crée un. */
function useWorktreeStats(): WorktreeStats | undefined {
    const fresh = useRef(false);
    const stats = useCached<WorktreeStats>('worktrees', () => api.worktrees(fresh.current), REFRESH_MS);
    const { reload } = stats;
    // Nettoyages terminés et worktrees des onglets : un changement relit la liste tout de suite.
    const cleanupDone = useStore((s) =>
        Object.values(s.cleanupJobs)
            .filter((id) => s.jobs[id]?.status !== 'running')
            .join(','),
    );
    const runWorktrees = useStore((s) =>
        s.runs
            .map((r) => r.worktree)
            .filter(Boolean)
            .sort()
            .join('\n'),
    );
    const seen = useRef<string | null>(null);
    useEffect(() => {
        const signature = `${cleanupDone}|${runWorktrees}`;
        if (seen.current !== null && seen.current !== signature) {
            fresh.current = true;
            reload();
            fresh.current = false;
        }
        seen.current = signature;
    }, [cleanupDone, runWorktrees, reload]);
    useEffect(() => {
        const timer = setInterval(reload, REFRESH_MS);
        return () => clearInterval(timer);
    }, [reload]);
    return stats.data;
}

/** Bas du rail : combien de worktrees traînent et leur place, avec le nettoyage de chaque dépôt. */
export function WorktreeUsage({ collapsed }: { collapsed: boolean }): ReactElement | null {
    const stats = useWorktreeStats();
    const repos = useStore((s) => s.repos);
    const setPage = useStore((s) => s.setPage);
    if (!stats || stats.repos.length === 0) return null;

    const count = stats.repos.reduce((n, r) => n + r.count, 0);
    const sized = stats.repos.filter((r) => r.bytes !== null);
    const bytes = sized.length ? sized.reduce((n, r) => n + (r.bytes ?? 0), 0) : null;
    const heavy = count >= MANY_WORKTREES || (bytes ?? 0) >= HEAVY_BYTES;
    const total = `${count} worktree${count !== 1 ? 's' : ''}${bytes !== null ? ` · ${formatBytes(bytes)}` : ''}`;

    if (collapsed) {
        // Rail replié : pas de place pour la liste ; les boutons de nettoyage sont sur la page Dépôts.
        return (
            <button className={`rail-item worktree-usage-mini ${heavy ? 'warn' : ''}`} onClick={() => setPage('repos')} title={`${total}: clean up from the Settings page`}>
                <Icon name="merge" />
                <span className="worktree-count">{count}</span>
            </button>
        );
    }

    return (
        <div className="worktree-usage">
            <div className="usage-head">
                <span className="usage-title">Worktrees</span>
                <span className={`worktree-total ${heavy ? 'warn' : 'muted'}`} title={heavy ? 'Time to clean up: worktrees take up space (node_modules, builds…)' : undefined}>
                    {total}
                </span>
            </div>
            {stats.repos.map((entry) => {
                const repo = repos.find((r) => r.id === entry.repoId);
                if (!repo) return null;
                return (
                    <div key={entry.repoId} className="worktree-repo">
                        <span className="worktree-repo-name" title={repo.path}>
                            {repo.name}
                        </span>
                        <span className="muted worktree-repo-size">
                            {entry.count}
                            {entry.bytes !== null ? ` · ${formatBytes(entry.bytes)}` : ''}
                        </span>
                        {repo.host === 'github.com' && <CleanupButton repo={repo} label="Clean up…" />}
                    </div>
                );
            })}
        </div>
    );
}
