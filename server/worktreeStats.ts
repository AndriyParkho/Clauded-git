import { resolve } from 'node:path';
import { listRepos } from './db.js';
import { exec } from './exec.js';
import { listWorktrees } from './git.js';
import { forget, memo } from './memo.js';
import type { WorktreeStats } from '../shared/protocol.js';

/**
 * Nombre de worktrees (hors checkout principal) et place qu'ils prennent, par dépôt : affiché en bas
 * du rail pour penser à nettoyer. La taille (`du`, lent avec des node_modules) est gardée 15 min par
 * worktree ; la liste, elle, est relue toutes les minutes.
 */

const SIZE_TTL_MS = 15 * 60_000;
const LIST_TTL_MS = 60_000;

/** Taille sur disque en octets ; null si illisible. */
function sizeOf(path: string): Promise<number | null> {
    return memo(`wt-size:${path}`, SIZE_TTL_MS, async () => {
        const { code, stdout } = await exec('du', ['-sk', path], { timeoutMs: 60_000 });
        const kb = Number(stdout.split('\t')[0]);
        return code === 0 && Number.isFinite(kb) ? kb * 1024 : null;
    }).catch(() => null);
}

/** `fresh` : après une création ou un nettoyage, la liste est relue tout de suite. */
export function worktreeStats(fresh = false): Promise<WorktreeStats> {
    if (fresh) forget('wt-stats');
    return memo('wt-stats', LIST_TTL_MS, async () => {
        const repos = await Promise.all(
            listRepos().map(async (repo) => {
                const all = await listWorktrees(repo.path).catch(() => []);
                const extra = all.filter((w) => resolve(w.path) !== resolve(repo.path));
                const sizes = await Promise.all(extra.map((w) => sizeOf(w.path)));
                const known = sizes.filter((s): s is number => s !== null);
                return { repoId: repo.id, count: extra.length, bytes: known.length ? known.reduce((a, b) => a + b, 0) : null };
            }),
        );
        return { repos: repos.filter((r) => r.count > 0), at: new Date().toISOString() };
    });
}
