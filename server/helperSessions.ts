import { deleteSession, listSessions } from '@anthropic-ai/claude-agent-sdk';

/**
 * One-shot calls to a small model (English coach, commit message, home notes, dependencies) now run
 * with `persistSession: false`. Before that, each one left a Claude Code session on disk that showed
 * up among resumable sessions: they are deleted once, at startup, recognised by their first prompt.
 */
const HELPER_PROMPTS = [
    /^Message to check:\s*<message>/,
    /^Write the commit message for these changes\./,
    /^Écris le message de commit de ces changements\./,
    /^Classify this note from my to-do list/,
    /^Here are \d+ issues from the \S+ repository that will be implemented in parallel/,
    /^Voici \d+ issues du dépôt \S+ qui vont être implémentées en parallèle/,
];

export async function purgeHelperSessions(): Promise<number> {
    let removed = 0;
    try {
        const sessions = await listSessions({});
        for (const session of sessions) {
            const first = session.firstPrompt?.trimStart() ?? '';
            if (!HELPER_PROMPTS.some((re) => re.test(first))) continue;
            try {
                await deleteSession(session.sessionId, session.cwd ? { dir: session.cwd } : {});
                removed++;
            } catch {
                // already gone, or not writable: try again at next startup
            }
        }
    } catch {
        // session listing unavailable: nothing to do
    }
    return removed;
}
