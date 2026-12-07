import { query } from '@anthropic-ai/claude-agent-sdk';
import { git, worktreeStatus } from './git.js';
import { requireWorktree } from './implement.js';
import { jobs } from './jobs.js';
import { loadProfile } from './profiles.js';
import { sessions } from './sessions/manager.js';
import type { JobInfo, Repo, Run } from '../shared/protocol.js';

/** Au-delà, le diff donné au modèle est coupé (le `--stat` reste complet). */
const DIFF_LIMIT = 24_000;
const MESSAGE_TIMEOUT_MS = 60_000;

function strip(text: string): string {
    return text
        .trim()
        .replace(/^```[a-z]*\n?/i, '')
        .replace(/\n?```$/, '')
        .trim();
}

/**
 * Message de commit écrit par un petit modèle (Haiku par défaut), sans outils ni réglages : il ne
 * voit que le diff indexé et les derniers messages du dépôt, dont il reprend la langue et le style.
 */
async function commitMessage(cwd: string, model: string, issueNumber: number | null): Promise<string> {
    const [stat, diff, recent] = await Promise.all([git(cwd, ['diff', '--cached', '--stat']), git(cwd, ['diff', '--cached']), git(cwd, ['log', '-8', '--format=%s'])]);
    const patch = diff.stdout.length > DIFF_LIMIT ? `${diff.stdout.slice(0, DIFF_LIMIT)}\n… (diff truncated)` : diff.stdout;
    const prompt = [
        'Write the commit message for these changes.',
        '- Conventional Commits (`feat: …`, `fix: …`, `refactor: …`, `chore: …`), title of 72 characters at most, in the imperative mood.',
        '- Same language and same style as the repository\'s recent commits below.',
        '- A short body (a few bullet points) only if the title is not enough.',
        ...(issueNumber !== null ? [`- End the body with the line \`Refs #${issueNumber}\`.`] : []),
        '- Reply with the message only, without a code block or commentary.',
        '',
        'Recent commits:',
        recent.stdout.trim() || '(none)',
        '',
        'Files:',
        stat.stdout.trim(),
        '',
        'Diff:',
        patch,
    ].join('\n');

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), MESSAGE_TIMEOUT_MS);
    try {
        const q = query({
            prompt,
            options: {
                cwd,
                model,
                tools: [],
                persistSession: false,
                settingSources: [],
                mcpServers: {},
                strictMcpConfig: true,
                maxTurns: 1,
                abortController: abort,
                systemPrompt: 'You write clear, concise git commit messages.',
                env: { ...process.env, CLAUDECODE: undefined },
            },
        });
        for await (const message of q) {
            if (message.type !== 'result') continue;
            if (message.subtype !== 'success') throw new Error(`generation interrupted (${message.subtype})`);
            const text = strip(message.result);
            if (!text) throw new Error('empty message');
            return text;
        }
        throw new Error('no response');
    } finally {
        clearTimeout(timer);
    }
}

/**
 * « Commit & push » : indexe tout ce qui est modifié dans le dossier de l'onglet, commit avec un
 * message écrit par un petit modèle, puis pousse la branche (avec `-u` la première fois). Pour les
 * fois où la session a oublié, sans relancer un tour du modèle principal. Refuse la branche de base
 * et celle d'intégration, sauf `allowProtected`.
 */
export async function commitAndPush(repo: Repo, run: Run, options: { allowProtected?: boolean } = {}): Promise<JobInfo> {
    requireWorktree(run);
    if (run.state === 'running') throw new Error('Claude is still working in this tab: wait for the turn to finish.');
    const [status, profile] = await Promise.all([worktreeStatus(run.cwd), loadProfile(repo)]);
    const branch = status.branch;
    if (!branch) throw new Error('Detached HEAD: no branch to push.');
    if (status.conflicted.length > 0) throw new Error(`merge in progress with conflicts: ${status.conflicted.join(', ')}`);
    if (!options.allowProtected && (branch === profile.baseBranch || branch === profile.integrationBranch)) {
        throw new Error(`protected:${branch}`);
    }
    if (!status.dirty && status.hasUpstream && status.ahead === 0) throw new Error('Nothing to commit or push.');

    return jobs.task(run.id, 'Commit & push', async (log) => {
        const step = async (args: string[]): Promise<boolean> => {
            log(`$ git ${args.join(' ')}`);
            const result = await git(run.cwd, args);
            const output = `${result.stdout}${result.stderr}`.trim();
            if (output) log(output);
            return result.code === 0;
        };

        if (status.dirty) {
            if (!(await step(['add', '-A']))) return false;
            log(`Commit message written by ${profile.commitModel}…`);
            let message: string;
            try {
                message = await commitMessage(run.cwd, profile.commitModel, run.issueNumber);
            } catch (error) {
                message = `chore: update ${branch}${run.issueNumber !== null ? `\n\nRefs #${run.issueNumber}` : ''}`;
                log(`(could not generate: ${error instanceof Error ? error.message : String(error)}; using default message)`);
            }
            log(`\n${message}\n`);
            // Les hooks du dépôt (lint-staged…) tournent comme d'habitude : un échec arrête tout.
            if (!(await step(['commit', '-m', message]))) return false;
        }
        const pushed = status.hasUpstream ? await step(['push']) : await step(['push', '-u', 'origin', branch]);
        if (pushed) sessions.notifyRun(run.id);
        return pushed;
    });
}
