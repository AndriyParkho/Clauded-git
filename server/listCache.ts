import type { RepoIssues, RepoPulls } from '../shared/protocol.js';

/** Listes d'issues et de PR gardées 60 s, par `repoId:filtre[:état]` (remplies par les routes). */
export const ISSUES_TTL_MS = 60_000;
export const issuesCache = new Map<string, RepoIssues>();
export const pullsCache = new Map<string, RepoPulls>();

/** Issues et PR déjà connues d'un dépôt (tous filtres confondus), les plus récentes d'abord. */
export function cachedTitles(repoId: number): { issues: Array<{ number: number; title: string }>; pulls: Array<{ number: number; title: string }> } {
    const prefix = `${repoId}:`;
    const issues = new Map<number, { number: number; title: string; at: string }>();
    const pulls = new Map<number, { number: number; title: string; at: string }>();
    for (const [key, entry] of issuesCache) {
        if (!key.startsWith(prefix)) continue;
        for (const i of entry.issues) issues.set(i.number, { number: i.number, title: i.title, at: i.updatedAt });
    }
    for (const [key, entry] of pullsCache) {
        if (!key.startsWith(prefix)) continue;
        for (const p of entry.pulls) pulls.set(p.number, { number: p.number, title: p.title, at: p.updatedAt });
    }
    const recent = <T extends { at: string }>(list: Iterable<T>): T[] => [...list].sort((a, b) => b.at.localeCompare(a.at));
    return {
        issues: recent(issues.values()).map(({ number, title }) => ({ number, title })),
        pulls: recent(pulls.values()).map(({ number, title }) => ({ number, title })),
    };
}
