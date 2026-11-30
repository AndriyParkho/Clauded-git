import { query } from '@anthropic-ai/claude-agent-sdk';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exec } from './exec.js';
import { loadProfile } from './profiles.js';
import { skillDir } from './skills.js';
import type { FalsePositiveSuggestion, FalsePositivesInfo, Repo } from '../shared/protocol.js';

/**
 * Faux positifs du skill de review : un `false-positives.md` à côté de son `SKILL.md`, que le skill
 * lit pour ne plus remonter ce qu'on a déjà rejeté. L'app y ajoute une ligne quand on rejette un
 * commentaire de Claude dans le panneau de review, après relecture de la ligne.
 */
const FILE = 'false-positives.md';
const TIMEOUT_MS = 60_000;

async function filePath(repo: Repo): Promise<{ skill: string; path: string } | undefined> {
    const skill = (await loadProfile(repo)).reviewSkill;
    if (!skill) return undefined;
    const dir = await skillDir(repo.path, skill);
    return dir ? { skill, path: join(dir, FILE) } : undefined;
}

const entries = (text: string): number => text.split('\n').filter((l) => l.startsWith('- ')).length;

/** Le fichier du skill de review du dépôt, ou null s'il n'en a pas (pas de bouton « reject »). */
export async function falsePositivesInfo(repo: Repo): Promise<FalsePositivesInfo | null> {
    const found = await filePath(repo);
    if (!found) return null;
    const text = await readFile(found.path, 'utf8').catch(() => null);
    return text === null ? null : { ...found, count: entries(text) };
}

async function requireFile(repo: Repo): Promise<{ skill: string; path: string; text: string }> {
    const found = await filePath(repo);
    const text = found && (await readFile(found.path, 'utf8').catch(() => null));
    if (!found || text === null || text === undefined) throw new Error(`the review skill has no ${FILE}`);
    return { ...found, text };
}

/** Une ligne `- <motif> — <pourquoi>`, sans puce en double ni retour à la ligne. */
function normalize(line: string): string {
    const flat = line.replace(/```[a-z]*\n?|```/g, '').replace(/\s*\n\s*/g, ' ').trim();
    return flat.startsWith('- ') ? flat : `- ${flat.replace(/^[-*•]\s*/, '')}`;
}

/**
 * Ligne proposée pour le commentaire rejeté : écrite par le petit modèle du profil, qui généralise
 * la remarque en motif et reprend la langue et le style des lignes existantes.
 */
export async function suggestFalsePositive(repo: Repo, input: { comment: string; reason: string; path?: string; code?: string }): Promise<FalsePositiveSuggestion> {
    const { text } = await requireFile(repo);
    const model = (await loadProfile(repo)).commitModel;
    const prompt = [
        `A code review skill keeps a list of known false positives (\`${FILE}\`, below). A human just rejected one of its review comments.`,
        'Write the ONE line to add to the list so the skill stops raising this kind of remark:',
        '- Format: `- <pattern> — <why it is not a problem>`, on a single line.',
        '- The pattern describes the kind of remark in general terms (not this file, variable or PR), narrow enough not to hide real bugs.',
        '- The reason comes from the human\'s explanation.',
        '- Same language and same style as the existing lines.',
        '- If an existing line already covers it, reply with that line, unchanged.',
        '- Reply with the line only, without a code block or commentary.',
        '',
        'Current list:',
        text.trim(),
        '',
        `Rejected comment${input.path ? ` (on \`${input.path}\`)` : ''}:`,
        input.comment.trim(),
        ...(input.code?.trim() ? ['', 'Targeted code:', input.code.trim()] : []),
        '',
        'Why the human rejects it:',
        input.reason.trim() || '(no reason given: infer it from the comment)',
    ].join('\n');

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
        const q = query({
            prompt,
            options: {
                cwd: repo.path,
                model,
                tools: [],
                persistSession: false,
                settingSources: [],
                mcpServers: {},
                strictMcpConfig: true,
                maxTurns: 1,
                abortController: abort,
                systemPrompt: 'You maintain concise lists of rules for code review tools.',
                env: { ...process.env, CLAUDECODE: undefined },
            },
        });
        for await (const message of q) {
            if (message.type !== 'result') continue;
            if (message.subtype !== 'success') throw new Error(`generation interrupted (${message.subtype})`);
            const line = normalize(message.result);
            if (line === '- ') throw new Error('empty suggestion');
            return { line, duplicate: text.split('\n').some((l) => l.trim() === line) };
        }
        throw new Error('no response');
    } finally {
        clearTimeout(timer);
    }
}

/** Ajoute la ligne relue au fichier (sauf si elle y est déjà). */
export async function addFalsePositive(repo: Repo, line: string): Promise<FalsePositivesInfo> {
    const { skill, path, text } = await requireFile(repo);
    const entry = normalize(line);
    if (entry === '- ') throw new Error('empty line');
    const already = text.split('\n').some((l) => l.trim() === entry);
    if (!already) await appendFile(path, `${text.endsWith('\n') || text === '' ? '' : '\n'}${entry}\n`);
    return { skill, path, count: entries(text) + (already ? 0 : 1) };
}

/** Ouvre le fichier dans VS Code, pour le relire ou le nettoyer (chemin calculé ici, pas reçu du client). */
export async function openFalsePositives(repo: Repo): Promise<void> {
    const { path } = await requireFile(repo);
    const result = await exec('code', [path]);
    if (result.code !== 0) throw new Error(result.stderr.trim() || 'code failed');
}
