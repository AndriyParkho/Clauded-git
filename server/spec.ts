import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DATA_DIR } from './config.js';
import { getRepo, getRun, listRepos, getSpecPlanRow, getSpecVersion, insertRun, updateRun, insertSpecVersion, latestSpecVersion, listSpecRuns, listSpecVersions, saveSpecPlanRow } from './db.js';
import { exec } from './exec.js';
import { DEFAULT_READY, setIssueStatus } from './issueStatus.js';
import { loadProfile } from './profiles.js';
import { getIssue, graphql, issueNodeIds, repoSlug } from './github.js';
import { Progress } from './progress.js';
import { watchDirectory, type Closable } from './watch.js';
import { sessions } from './sessions/manager.js';
import { CREATE_ISSUES_TOOL, SPLIT_PROMPT_START } from './sessions/specDraft.js';
import type { IssueDetail, Repo, Run, SpecFile, SpecIssue, SpecPlan } from '../shared/protocol.js';
import { sameRepo, specIssueRepo } from '../shared/protocol.js';

const SPECS_DIR = join(DATA_DIR, 'specs');
const DEFAULT_FILE = 'SPEC.html';

/** Spec en page HTML (rendue dans un iframe) plutôt qu'en markdown. */
export const isHtmlSpec = (path: string): boolean => /\.html?$/i.test(path);

// ---------------------------------------------------------------------------------------------
// Création d'un onglet spec
// ---------------------------------------------------------------------------------------------

export interface NewSpec {
    /** Dépôt où écrire la spec ; sinon `cwd`. */
    repoId?: number;
    /** Dossier (créé s'il n'existe pas) quand la spec ne part pas d'un dépôt. */
    cwd?: string;
    /**
     * Fichier de spec. Un simple nom (`SPEC.html` par défaut ; `.md` pour une spec en markdown) : rangé
     * dans le dossier de l'onglet sous `~/.clauded-git/specs/`, hors du dépôt, propre à cette spec (deux
     * specs du même dépôt ne se marchent pas dessus). Un chemin (absolu, ou relatif au dossier) : ce
     * fichier-là, quand on veut vraiment écrire la spec dans le dépôt.
     */
    file?: string;
}

/** Dossier des fichiers d'un onglet spec (la spec elle-même, quand elle n'est pas dans le dépôt). */
export function specDir(runId: number): string {
    return join(SPECS_DIR, `run-${runId}`);
}

function expand(path: string): string {
    return path.startsWith('~') ? path.replace('~', process.env.HOME ?? '') : path;
}

/** Ouvre un onglet spec : le dossier est créé au besoin, la session démarre, la consigne attend dans la saisie. */
export async function startSpec(input: NewSpec): Promise<{ run: Run; draft: string }> {
    const repo = input.repoId !== undefined ? getRepo(input.repoId) : undefined;
    if (input.repoId !== undefined && !repo) throw new Error('repository not found');
    const raw = repo?.path ?? input.cwd?.trim();
    if (!raw) throw new Error('choose a repository or a folder');
    const cwd = resolve(expand(raw));
    await mkdir(cwd, { recursive: true });
    const file = expand(input.file?.trim() || DEFAULT_FILE);
    const inRepo = isAbsolute(file) || file.includes('/');
    const chosen = inRepo ? (isAbsolute(file) ? file : resolve(cwd, file)) : null;
    const existing = chosen ? await readFile(chosen, 'utf8').catch(() => null) : null;

    const inserted = insertRun({ repoId: repo?.id ?? null, type: 'spec', cwd, title: `Spec · ${repo?.name ?? basename(cwd)}`, specPath: chosen });
    // Le chemin dépend du numéro de l'onglet : fixé juste après sa création, avant d'ouvrir la session.
    const specPath = chosen ?? join(specDir(inserted.id), basename(file));
    await mkdir(dirname(specPath), { recursive: true });
    const run = chosen ? inserted : (updateRun(inserted.id, { specPath }) ?? inserted);
    await sessions.open(run.id);
    await specWatcher.watchRun(run.id);
    return { run: getRun(run.id) ?? run, draft: specPrompt(cwd, specPath, existing !== null) };
}

/** Consigne de départ, placée dans la saisie : la première ligne attend l'idée. */
export function specPrompt(cwd: string, specPath: string, exists: boolean): string {
    const shown = relative(cwd, specPath).startsWith('..') ? specPath : relative(cwd, specPath);
    return [
        "The idea: ",
        '',
        `Let's write the spec for this idea together in \`${shown}\`${exists ? ' (the file already exists: read it first and start from there)' : ''}.`,
        '',
        "- First ask me the missing questions needed to frame it (the problem, who uses it, what is out of scope), then write.",
        ...(relative(cwd, specPath).startsWith('..')
            ? [`- \`${shown}\` is a working document kept by the app, outside the repository: write the spec only there, never in the repository (no SPEC file, no doc added to the code). Read the code of \`${cwd}\` as much as needed.`]
            : []),
        ...(isHtmlSpec(specPath)
            ? [
                  `- Keep \`${shown}\` up to date at every exchange: I see it rendered live next to the chat, like an artifact. It is a single self-contained HTML page, written to be read: clear typography, a table of contents for long specs, tables, callouts, diagrams (inline SVG, or mermaid from a CDN pinned to an exact version), screen mockups in HTML/CSS when they help.`,
                  '- CSS and JavaScript inside the file; libraries only from a CDN (cdnjs, jsDelivr, unpkg) pinned to an exact version. No other local file, no external data: it is shown in a sandbox from its content alone. Readable in light and dark mode (`prefers-color-scheme`).',
                  '- Keep the text selectable and in the page itself (not in images or canvas): I select passages to comment on them.',
                  '- Mark the points awaiting my decision **[to decide]**, highlighted so they stand out.',
              ]
            : [`- Keep \`${shown}\` up to date at every exchange: I see it rendered live next to the chat (markdown, diagrams in \`\`\`mermaid blocks).`, '- Mark the points awaiting my decision **[to decide]**.']),
        '- My feedback often quotes a passage of the spec (`>` block): change that passage, not the rest.',
        "- Do not create any issue on GitHub: the breakdown into issues comes later, as a local draft, and they are created only when I say so.",
    ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Fichier de spec : contenu en direct et versions
// ---------------------------------------------------------------------------------------------

function specRun(runId: number): Run & { specPath: string } {
    const run = getRun(runId);
    if (!run || run.type !== 'spec' || !run.specPath) throw new Error('spec tab not found');
    return run as Run & { specPath: string };
}

export async function readSpec(runId: number): Promise<SpecFile> {
    const run = specRun(runId);
    const content = await readFile(run.specPath, 'utf8').catch(() => null);
    return { runId, path: run.specPath, content, versions: listSpecVersions(runId) };
}

export function specVersionContent(versionId: number): string {
    const version = getSpecVersion(versionId);
    if (!version) throw new Error('version not found');
    return version.content;
}

// ---------------------------------------------------------------------------------------------
// Découpage en issues : fichier écrit par la session, importé, modifié, puis créé sur GitHub
// ---------------------------------------------------------------------------------------------

export function planFile(runId: number): string {
    return join(SPECS_DIR, `run-${runId}.issues.json`);
}

export function getPlan(runId: number): SpecPlan {
    const run = specRun(runId);
    const row = getSpecPlanRow(runId);
    const data = row ? (JSON.parse(row.data) as { parent: SpecIssue | null; issues: SpecIssue[] }) : { parent: null, issues: [] };
    return { runId, file: planFile(runId), repoId: row ? row.repoId : run.repoId, parent: data.parent, issues: data.issues, importedAt: row?.importedAt ?? null };
}

function savePlan(plan: SpecPlan, imported?: { at: string; mtime: number }): SpecPlan {
    const previous = getSpecPlanRow(plan.runId);
    saveSpecPlanRow(plan.runId, {
        repoId: plan.repoId,
        data: JSON.stringify({ parent: plan.parent, issues: plan.issues }),
        importedAt: imported?.at ?? previous?.importedAt ?? null,
        importedMtime: imported?.mtime ?? previous?.importedMtime ?? null,
    });
    return getPlan(plan.runId);
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Clé propre et unique (`API v2` → `api-v2`, `api-v2-2` si déjà prise). */
function uniqueKey(raw: string, taken: Set<string>, fallback: string): string {
    const base =
        raw
            .trim()
            .toLowerCase()
            .replace(/[^\w-]+/g, '-')
            .replace(/^-+|-+$/g, '') || fallback;
    let key = base;
    for (let i = 2; taken.has(key); i++) key = `${base}-${i}`;
    taken.add(key);
    return key;
}

/** `owner/name`, ou une adresse GitHub ; une autre valeur est gardée telle quelle, et refusée à la création. */
function repoName(value: unknown): string | null {
    const raw = str(value).trim();
    return raw.replace(/^(?:https?:\/\/|git@)?github\.com[/:]/i, '').replace(/\/+$/, '').replace(/\.git$/, '') || null;
}

/**
 * Lit le JSON écrit par la session (`{ parent, issues: [{ key, title, body, dependsOn, repo? }] }`). Tolérant :
 * clés manquantes ou en double renommées, dépendances inconnues ignorées.
 */
export function parsePlan(raw: unknown): { parent: SpecIssue | null; issues: SpecIssue[] } {
    if (!raw || typeof raw !== 'object') throw new Error('the breakdown must be a JSON object');
    const data = raw as { parent?: unknown; issues?: unknown };
    if (!Array.isArray(data.issues)) throw new Error('`issues` must be an array');
    const taken = new Set<string>(['parent']);
    const renamed = new Map<string, string>();
    const issues: SpecIssue[] = [];
    data.issues.forEach((item: unknown, index) => {
        const entry = (item ?? {}) as { key?: unknown; title?: unknown; body?: unknown; dependsOn?: unknown; include?: unknown; repo?: unknown };
        const title = str(entry.title).trim();
        if (!title) return;
        const original = str(entry.key) || String(index + 1);
        const key = uniqueKey(original, taken, `issue-${index + 1}`);
        if (!renamed.has(original)) renamed.set(original, key);
        const dependsOn = Array.isArray(entry.dependsOn) ? entry.dependsOn.map((d) => String(d)) : [];
        issues.push({ key, title, body: str(entry.body), dependsOn, repo: repoName(entry.repo), include: entry.include !== false, number: null, url: null });
    });
    const keys = new Set(issues.map((i) => i.key));
    for (const issue of issues) {
        issue.dependsOn = [...new Set(issue.dependsOn.map((d) => renamed.get(d) ?? d).filter((d) => keys.has(d) && d !== issue.key))];
    }
    const parentRaw = data.parent as { title?: unknown; body?: unknown; include?: unknown } | null | undefined;
    const parentTitle = str(parentRaw?.title).trim();
    const parent: SpecIssue | null = parentTitle ? { key: 'parent', title: parentTitle, body: str(parentRaw?.body), dependsOn: [], include: parentRaw?.include !== false, number: null, url: null } : null;
    return { parent, issues };
}

/**
 * Un nouveau découpage garde les issues déjà créées (même clé, ou même titre). Une issue créée ailleurs que
 * dans le dépôt maintenant demandé redevient un brouillon : elle est à créer dans le bon.
 */
export function mergeCreated(next: { parent: SpecIssue | null; issues: SpecIssue[] }, previous: SpecPlan): { parent: SpecIssue | null; issues: SpecIssue[] } {
    const created = [...(previous.parent ? [previous.parent] : []), ...previous.issues].filter((i) => i.number !== null);
    const keep = (issue: SpecIssue): SpecIssue => {
        const same = created.find((c) => c.key === issue.key) ?? created.find((c) => c.title.trim().toLowerCase() === issue.title.trim().toLowerCase());
        if (!same || (issue.repo && !sameRepo(issue.repo, specIssueRepo(same, issue.repo)))) return issue;
        return { ...issue, repo: issue.repo ?? same.repo ?? null, number: same.number, url: same.url };
    };
    return { parent: next.parent ? keep(next.parent) : null, issues: next.issues.map(keep) };
}

/** Importe le fichier de découpage s'il a changé depuis le dernier import. */
export async function importPlanFile(runId: number): Promise<SpecPlan | undefined> {
    const path = planFile(runId);
    const info = await stat(path).catch(() => undefined);
    if (!info) return undefined;
    const row = getSpecPlanRow(runId);
    if (row?.importedMtime != null && info.mtimeMs <= row.importedMtime) return undefined;
    let parsed: { parent: SpecIssue | null; issues: SpecIssue[] };
    try {
        parsed = parsePlan(JSON.parse(await readFile(path, 'utf8')));
    } catch {
        // Fichier en cours d'écriture, ou invalide : le prochain événement le relira.
        return undefined;
    }
    const previous = getPlan(runId);
    return savePlan({ ...previous, ...mergeCreated(parsed, previous) }, { at: new Date().toISOString(), mtime: info.mtimeMs });
}

/**
 * Reporte le découpage dans son fichier, que la session lit et modifie : sans ça, sa prochaine révision
 * effacerait les corrections faites dans l'app. Une écriture de la session pas encore importée gagne.
 */
async function writePlanFile(plan: SpecPlan): Promise<SpecPlan> {
    const row = getSpecPlanRow(plan.runId);
    const info = await stat(plan.file).catch(() => undefined);
    if (!info || (row?.importedMtime != null && info.mtimeMs > row.importedMtime)) return plan;
    const state = (i: SpecIssue): object => ({ ...(i.include ? {} : { include: false }), ...(i.number !== null ? { number: i.number } : {}) });
    const data = {
        parent: plan.parent && { title: plan.parent.title, body: plan.parent.body, ...state(plan.parent) },
        issues: plan.issues.map((i) => ({ key: i.key, title: i.title, body: i.body, dependsOn: i.dependsOn, ...(i.repo ? { repo: i.repo } : {}), ...state(i) })),
    };
    await writeFile(plan.file, `${JSON.stringify(data, null, 2)}\n`);
    return savePlan(plan, { at: plan.importedAt ?? new Date().toISOString(), mtime: (await stat(plan.file)).mtimeMs });
}

/** Modifications faites dans l'app (titres, corps, dépendances, issues décochées, dépôt cible). */
export async function updatePlan(runId: number, patch: { repoId?: number | null; parent?: SpecIssue | null; issues?: SpecIssue[] }): Promise<SpecPlan> {
    const plan = getPlan(runId);
    if (patch.repoId !== undefined) plan.repoId = patch.repoId;
    if (patch.parent !== undefined) plan.parent = patch.parent;
    if (patch.issues !== undefined) {
        const keys = new Set(patch.issues.map((i) => i.key));
        plan.issues = patch.issues.map((i) => ({ ...i, dependsOn: i.dependsOn.filter((d) => keys.has(d) && d !== i.key) }));
    }
    return writePlanFile(savePlan(plan));
}

/**
 * Rattache au découpage des issues qui existent déjà sur GitHub (créées à la main, ou par la session
 * malgré la consigne) : la parente donnée et ses sous-issues (y compris d'autres dépôts), ou l'issue seule si elle
 * n'en a pas. Elles sont marquées créées : « Implement all » les propose, rien n'est recréé.
 */
export async function linkExistingIssues(runId: number, number: number): Promise<SpecPlan> {
    const plan = getPlan(runId);
    if (plan.repoId === null) throw new Error('choose the repository of the issues first');
    const repo = getRepo(plan.repoId);
    if (!repo?.owner) throw new Error('repository has no GitHub remote');
    const root = await getIssue(repo, number);
    const subs = root.subIssues.filter((s) => !s.otherRepo);
    const details = await Promise.all(subs.map((s) => getIssue(repo, s.number)));
    const asSpecIssue = (issue: IssueDetail, key: string): SpecIssue => ({ key, title: issue.title, body: issue.body, dependsOn: [], include: true, number: issue.number, url: issue.url });
    const elsewhere = root.subIssues.flatMap((s): SpecIssue[] =>
        s.otherRepo
            ? [{ key: `${s.otherRepo.split('/').at(-1)}-${s.number}`, title: s.title, body: '', dependsOn: [], repo: s.otherRepo, include: true, number: s.number, url: `https://github.com/${s.otherRepo}/issues/${s.number}` }]
            : [],
    );
    const linked = root.subIssues.length > 0 ? { parent: asSpecIssue(root, 'parent'), issues: [...details.map((d) => asSpecIssue(d, String(d.number))), ...elsewhere] } : { parent: null, issues: [asSpecIssue(root, String(root.number))] };
    return savePlan({ ...plan, ...linked });
}

/** Consigne envoyée à la session pour qu'elle écrive le découpage dans le fichier de l'app. */
export function planPrompt(run: Run, repo: Repo | undefined, file: string): string {
    const spec = run.specPath ? (relative(run.cwd, run.specPath).startsWith('..') ? run.specPath : relative(run.cwd, run.specPath)) : DEFAULT_FILE;
    const home = repo?.owner ? `${repo.owner}/${repo.name}` : null;
    const others = listRepos().filter((r) => r.enabled && r.owner && r.id !== repo?.id).map((r) => `\`${r.owner}/${r.name}\``);
    return [
        `${SPLIT_PROMPT_START}${spec}\` down into GitHub issues${repo?.owner ? ` for ${repo.owner}/${repo.name}` : ''}.`,
        '',
        `**This is a local draft: do not create any issue on GitHub now.** Write the breakdown to \`${file}\` (overwrite the file if it exists): the app shows it to me and I correct it, there or with you. Later I click “Create” in the app, or I tell you to create the issues: only then, call the \`${CREATE_ISSUES_TOOL}\` tool, which creates them with parent/child and "blocked by" links.`,
        '',
        '```json',
        '{',
        '  "parent": { "title": "…", "body": "…" },',
        '  "issues": [',
        '    { "key": "api", "title": "…", "body": "…", "dependsOn": [] },',
        '    { "key": "ui", "title": "…", "body": "…", "dependsOn": ["api"] }',
        '  ]',
        '}',
        '```',
        '',
        "- `parent`: the umbrella issue (goal, context, key decisions from the spec); `null` if a single issue is enough.",
        "- One issue = one reasonably sized PR, deliverable and verifiable on its own. Its `body` (markdown) is self-contained: useful context, what needs to be done, and an \"Acceptance criteria\" section as checkboxes. Whoever implements it will not necessarily read the spec.",
        "- `key`: short, unique identifier. `dependsOn`: the keys of the issues that must be done first, with no cycles. Only add a dependency if it is real: independent issues will be implemented in parallel, each in its own branch.",
        `- \`repo\` (\`"owner/name"\`): the repository whose code the issue changes, only when it is not ${home ? `\`${home}\`` : 'the main one'}. The issue is created there, so never just say in the body that the change belongs to another repository. Work spanning two repositories is two issues. ${others.length ? `Repositories I use here: ${others.join(', ')}; another one is fine if the work belongs there.` : ''}`.trimEnd(),
        '- In a body, refer to the other issues by their title, not by number.',
        '- Titles and bodies in the language of the spec.',
        '- If I ask you to revise the breakdown, read the file again first (it holds the corrections I made in the app), then update it. Keep the `include`, `number` and `repo` fields you find there.',
        '',
        'Finish with a short summary: the issues, their dependencies, and what you left out. Remind me that nothing is on GitHub yet.',
    ].join('\n');
}

export async function generatePlan(runId: number): Promise<void> {
    const run = specRun(runId);
    const plan = getPlan(runId);
    const repo = plan.repoId !== null ? getRepo(plan.repoId) : undefined;
    await mkdir(SPECS_DIR, { recursive: true });
    await sessions.prompt(runId, planPrompt(run, repo, plan.file));
}

/** Ordre de création : chaque issue après celles dont elle dépend ; erreur si cycle. */
export function creationOrder(issues: SpecIssue[]): SpecIssue[] {
    const byKey = new Map(issues.map((i) => [i.key, i]));
    const order: SpecIssue[] = [];
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (issue: SpecIssue, path: string[]): void => {
        const seen = state.get(issue.key);
        if (seen === 'done') return;
        if (seen === 'visiting') throw new Error(`circular dependencies: ${[...path.slice(path.indexOf(issue.key)), issue.key].join(' → ')}`);
        state.set(issue.key, 'visiting');
        for (const dep of issue.dependsOn) {
            const target = byKey.get(dep);
            if (target) visit(target, [...path, issue.key]);
        }
        state.set(issue.key, 'done');
        order.push(issue);
    };
    for (const issue of issues) visit(issue, []);
    return order;
}

export async function ghCreateIssue(repo: Repo, title: string, body: string): Promise<{ number: number; url: string }> {
    await mkdir(SPECS_DIR, { recursive: true });
    const bodyFile = join(SPECS_DIR, `.body-${randomUUID()}.md`);
    await writeFile(bodyFile, body);
    try {
        const args = ['issue', 'create', '--repo', repoSlug(repo), '--title', title, '--body-file', bodyFile];
        let result = await exec('gh', [...args, '--assignee', '@me'], { cwd: repo.path });
        // Sans droit d'assignation sur le dépôt : créée quand même, sans assignee.
        if (result.code !== 0 && /assign/i.test(result.stderr)) result = await exec('gh', args, { cwd: repo.path });
        if (result.code !== 0) throw new Error(`gh issue create failed: ${result.stderr.trim() || result.stdout.trim()}`);
        const url = result.stdout.trim().split('\n').at(-1) ?? '';
        const match = /\/issues\/(\d+)/.exec(url);
        if (!match) throw new Error(`gh issue create: unexpected response (${url})`);
        return { number: Number(match[1]), url };
    } finally {
        await unlink(bodyFile).catch(() => undefined);
    }
}


/**
 * Crée sur GitHub les issues cochées qui ne le sont pas encore : la parente, puis les autres dans
 * l'ordre des dépendances (le corps cite les numéros), assignées à moi. Ensuite, liens parent/enfant
 * et « bloquée par ». Chaque numéro est enregistré dès sa création : relancer ne crée pas de doublon.
 */
export async function createPlanIssues(runId: number, opId: string | undefined): Promise<{ plan: SpecPlan; warnings: string[] }> {
    // Le bouton et le chat peuvent la demander en même temps : deux passes créeraient des doublons.
    if (creating.has(runId)) throw new Error('the issues of this spec are already being created');
    creating.add(runId);
    try {
        return await createIncluded(runId, opId);
    } finally {
        creating.delete(runId);
    }
}

/** Pour écrire une référence avec son dépôt (`owner/name#12`), sauf depuis une issue du même dépôt. */
const NOWHERE: SpecIssue = { key: '', title: '', body: '', dependsOn: [], repo: '/', include: false, number: null, url: null };

/** Refuse un dépôt introuvable, archivé ou sans issues. */
async function checkIssueRepo(from: Repo, slug: string): Promise<void> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) throw new Error(`“${slug}” is not a repository: use owner/name. Nothing was created.`);
    const result = await exec('gh', ['repo', 'view', slug, '--json', 'hasIssuesEnabled,isArchived'], { cwd: from.path });
    if (result.code !== 0) throw new Error(`repository ${slug} cannot be read (${result.stderr.trim() || 'gh failed'}). Nothing was created.`);
    const info = JSON.parse(result.stdout) as { hasIssuesEnabled?: boolean; isArchived?: boolean };
    if (info.isArchived) throw new Error(`repository ${slug} is archived. Nothing was created.`);
    if (info.hasIssuesEnabled === false) throw new Error(`issues are disabled in ${slug}. Nothing was created.`);
}

/** Identifiants GraphQL d'issues créées, lus dépôt par dépôt. */
async function specNodeIds(issues: SpecIssue[], target: (issue: SpecIssue) => Repo): Promise<(issue: SpecIssue) => string | undefined> {
    const groups = new Map<string, { repo: Repo; numbers: number[] }>();
    for (const issue of issues) {
        if (issue.number === null) continue;
        const repo = target(issue);
        const slug = repoSlug(repo).toLowerCase();
        const group = groups.get(slug) ?? { repo, numbers: [] };
        group.numbers.push(issue.number);
        groups.set(slug, group);
    }
    const found = new Map<string, Map<number, string>>();
    for (const [slug, { repo, numbers }] of groups) found.set(slug, await issueNodeIds(repo, numbers));
    return (issue) => (issue.number === null ? undefined : found.get(repoSlug(target(issue)).toLowerCase())?.get(issue.number));
}

/** Specs dont les issues sont en cours de création. */
const creating = new Set<number>();

/** Création demandée dans le chat (outil de l'app) : reprend la dernière version du fichier, et résume. */
export async function createIssuesFromChat(runId: number): Promise<string> {
    const before = (await importPlanFile(runId)) ?? getPlan(runId);
    const wanted = (plan: SpecPlan): SpecIssue[] => [...(plan.parent ? [plan.parent] : []), ...plan.issues].filter((i) => i.include);
    const missing = new Set(wanted(before).filter((i) => i.number === null).map((i) => i.key));
    if (wanted(before).length === 0) throw new Error('there is no breakdown yet: draft it first');
    if (missing.size === 0) return `Nothing to create: these issues already exist (${wanted(before).map((i) => `#${i.number}`).join(', ')}). They were not changed.`;
    const { plan, warnings } = await createPlanIssues(runId, undefined);
    specWatcher.emit('plan', plan);
    const created = wanted(plan).filter((i) => missing.has(i.key));
    return ['Created on GitHub:', ...created.map((i) => `- #${i.number} ${i.title} (${i.url})`), ...(warnings.length ? ['', 'Links not set:', ...warnings.map((w) => `- ${w}`)] : [])].join('\n');
}

async function createIncluded(runId: number, opId: string | undefined): Promise<{ plan: SpecPlan; warnings: string[] }> {
    const progress = new Progress(opId);
    return progress.run(async () => {
        let plan = getPlan(runId);
        if (plan.repoId === null) throw new Error('choose the repository to create the issues in');
        const repo = getRepo(plan.repoId);
        if (!repo?.owner) throw new Error('repository has no GitHub remote');
        const included = plan.issues.filter((i) => i.include);
        const order = creationOrder(included);
        const parent = plan.parent?.include ? plan.parent : null;
        // Tout existe déjà : seuls les liens sont refaits (utile si une première passe a échoué dessus).
        const toCreate = [...(parent && parent.number === null ? [parent] : []), ...order.filter((i) => i.number === null)];
        const readyStep = 'Parent issue: status Ready';
        progress.plan([...toCreate.map((i) => `Creating: ${i.title}`), 'Parent/child links and dependencies', ...(parent ? [readyStep] : [])]);

        const home = repoSlug(repo);
        const target = (issue: SpecIssue): Repo => {
            const slug = specIssueRepo(issue, home);
            if (sameRepo(slug, home)) return repo;
            const [owner, name] = slug.split('/');
            return { ...repo, owner: owner ?? null, name: name ?? null };
        };
        // Vérifiés avant la première création : un dépôt faux laisserait le découpage à moitié créé.
        for (const slug of new Set(toCreate.map((i) => specIssueRepo(i, home)).filter((s) => !sameRepo(s, home)))) await checkIssueRepo(repo, slug);

        const find = (key: string): SpecIssue | null => (key === 'parent' ? plan.parent : plan.issues.find((i) => i.key === key)) ?? null;
        /** `#12`, ou `owner/name#12` vue d'un autre dépôt. */
        const ref = (issue: SpecIssue, from: SpecIssue): string => {
            const slug = specIssueRepo(issue, home);
            return sameRepo(slug, specIssueRepo(from, home)) ? `#${issue.number}` : `${slug}#${issue.number}`;
        };
        for (const issue of toCreate) {
            progress.step(`Creating: ${issue.title}`);
            const deps = issue.dependsOn.map(find).filter((d): d is SpecIssue => d?.number != null);
            const abroad = !sameRepo(specIssueRepo(issue, home), home);
            // Entre dépôts, GitHub peut refuser le lien parent/enfant : la parente est aussi écrite dans le texte.
            const footer = [...(abroad && parent && plan.parent?.number ? [`Part of ${ref(plan.parent, issue)}.`] : []), ...(deps.length ? [`Depends on ${deps.map((d) => ref(d, issue)).join(', ')}.`] : [])];
            const body = footer.length ? `${issue.body.trimEnd()}\n\n---\n${footer.join('\n')}` : issue.body;
            const created = await ghCreateIssue(target(issue), issue.title, body);
            progress.detail(`${abroad ? specIssueRepo(issue, home) : ''}#${created.number}`);
            // Enregistré tout de suite : une erreur plus loin ne fait pas recréer celle-ci.
            if (issue.key === 'parent' && plan.parent) plan = savePlan({ ...plan, parent: { ...plan.parent, ...created } });
            else plan = savePlan({ ...plan, issues: plan.issues.map((i) => (i.key === issue.key ? { ...i, ...created } : i)) });
            specWatcher.emit('plan', plan);
        }

        progress.step('Parent/child links and dependencies');
        const warnings: string[] = [];
        const children = plan.issues.filter((i) => i.include && i.number !== null) as Array<SpecIssue & { number: number }>;
        const parentNumber = parent ? plan.parent?.number ?? null : null;
        const root = parentNumber !== null ? plan.parent : null;
        const id = await specNodeIds([...(root ? [root] : []), ...children], target);
        for (const child of children) {
            const childId = id(child);
            if (!childId) {
                warnings.push(`${ref(child, NOWHERE)}: not found on GitHub, its links were not set`);
                continue;
            }
            const parentId = root ? id(root) : undefined;
            if (root && parentId) {
                await graphql(`mutation($parent: ID!, $child: ID!) { addSubIssue(input: { issueId: $parent, subIssueId: $child }) { issue { number } } }`, { parent: parentId, child: childId }).catch((error: unknown) => {
                    // Déjà sous-issue (relance) : pas un problème.
                    if (!/already|duplicate/i.test(String(error))) warnings.push(`${ref(child, root)} → sub-issue of ${ref(root, child)}: ${String(error)}`);
                });
            }
            for (const key of child.dependsOn) {
                const dep = find(key);
                const depId = dep ? id(dep) : undefined;
                if (!dep || !depId) continue;
                await graphql(`mutation($issue: ID!, $blocking: ID!) { addBlockedBy(input: { issueId: $issue, blockingIssueId: $blocking }) { issue { number } } }`, { issue: childId, blocking: depId }).catch((error: unknown) => {
                    if (!/already|duplicate/i.test(String(error))) warnings.push(`${ref(child, dep)} blocked by ${ref(dep, child)}: ${String(error)}`);
                });
            }
        }
        if (warnings.length) progress.detail(`${warnings.length} link${warnings.length !== 1 ? 's' : ''} rejected: the dependencies remain written in the issue bodies`);

        // La parente part à « Ready » dans le GitHub Project (ajoutée au projet du dépôt s'il n'y en a qu'un).
        if (parentNumber !== null) {
            progress.step(readyStep);
            const profile = await loadProfile(repo);
            const notes = await setIssueStatus(repo, parentNumber, profile.readyStatuses ?? DEFAULT_READY, { forwardOnly: true, addToProject: true }).catch((error: unknown) => [String(error)]);
            if (notes.length) progress.detail(notes.join(' · '));
        }
        return { plan: await writePlanFile(plan), warnings };
    });
}

// ---------------------------------------------------------------------------------------------
// Surveillance : fichiers de spec (versions) et fichiers de découpage
// ---------------------------------------------------------------------------------------------

const PLAN_FILE = /^run-(\d+)\.issues\.json$/;

export class SpecWatcher extends EventEmitter<{ spec: [SpecFile]; plan: [SpecPlan] }> {
    private readonly files = new Map<number, Closable>();
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private plans: Closable | undefined;

    async start(): Promise<void> {
        await mkdir(SPECS_DIR, { recursive: true });
        this.plans = watchDirectory(
            SPECS_DIR,
            (name) => {
                const runId = Number(PLAN_FILE.exec(name)?.[1]);
                this.debounce(`plan:${runId}`, 300, async () => {
                    const plan = await importPlanFile(runId).catch(() => undefined);
                    if (plan) this.emit('plan', plan);
                });
            },
            (name) => PLAN_FILE.test(name),
        );
        for (const run of listSpecRuns()) if (!run.archived) await this.watchRun(run.id).catch(() => undefined);
    }

    stop(): void {
        this.plans?.close();
        for (const watcher of this.files.values()) watcher.close();
        this.files.clear();
    }

    /** Suit le fichier de spec d'un onglet (idempotent) et enregistre sa version actuelle. */
    async watchRun(runId: number): Promise<void> {
        if (this.files.has(runId)) return;
        const run = getRun(runId);
        if (!run || run.type !== 'spec' || !run.specPath) return;
        const name = basename(run.specPath);
        const dir = dirname(run.specPath);
        await mkdir(dir, { recursive: true });
        this.files.set(
            runId,
            watchDirectory(
                dir,
                () => this.debounce(`spec:${runId}`, 200, () => this.capture(runId)),
                (changed) => changed === name,
            ),
        );
        await this.capture(runId);
    }

    unwatchRun(runId: number): void {
        this.files.get(runId)?.close();
        this.files.delete(runId);
    }

    /** Relit le fichier ; s'il a changé depuis la dernière version, en enregistre une et prévient l'UI. */
    private async capture(runId: number): Promise<void> {
        const spec = await readSpec(runId).catch(() => undefined);
        if (!spec || spec.content === null) return;
        if (latestSpecVersion(runId)?.content === spec.content) return;
        insertSpecVersion(runId, spec.content);
        this.emit('spec', { ...spec, versions: listSpecVersions(runId) });
    }

    private debounce(key: string, ms: number, work: () => Promise<void>): void {
        clearTimeout(this.timers.get(key));
        this.timers.set(
            key,
            setTimeout(() => {
                this.timers.delete(key);
                void work();
            }, ms),
        );
    }
}

export const specWatcher = new SpecWatcher();
