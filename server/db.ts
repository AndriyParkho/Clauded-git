import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import type { EffortLevel, PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { DB_PATH } from './config.js';
import type { AutoTag, BatchItem, CommentReply, DraftLabel, FeedbackStatus, NewStyleFeedback, StyleFeedback, HomeColumn, HomeItem, HomeAssigned, HomeKind, HomeReview, InstallStatus, InvestigationEnv, Repo, ReviewDraft, ReviewEvent, Run, RunIntent, RunState, RunType } from '../shared/protocol.js';

export const db = new DatabaseSync(DB_PATH);


db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS repo (
        id          INTEGER PRIMARY KEY,
        path        TEXT NOT NULL UNIQUE,
        remote      TEXT,
        host        TEXT,
        owner       TEXT,
        name        TEXT,
        enabled     INTEGER NOT NULL DEFAULT 1,
        created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS run (
        id              INTEGER PRIMARY KEY,
        repo_id         INTEGER REFERENCES repo(id) ON DELETE SET NULL,
        type            TEXT NOT NULL,
        cwd             TEXT NOT NULL,
        title           TEXT NOT NULL,
        session_id      TEXT,
        state           TEXT NOT NULL DEFAULT 'closed',
        model           TEXT,
        permission_mode TEXT,
        cost_usd        REAL NOT NULL DEFAULT 0,
        issue_number    INTEGER,
        branch          TEXT,
        worktree        TEXT,
        pr_url          TEXT,
        last_error      TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
    );

    -- Review d'une PR en préparation : verdict, corps, commit relu, publication.
    CREATE TABLE IF NOT EXISTS review (
        repo_id         INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
        pr_number       INTEGER NOT NULL,
        commit_id       TEXT,
        body            TEXT NOT NULL DEFAULT '',
        event           TEXT NOT NULL DEFAULT 'PENDING',
        imported_at     TEXT,
        imported_mtime  REAL,
        published_at    TEXT,
        published_url   TEXT,
        PRIMARY KEY (repo_id, pr_number)
    );

    -- Commentaires en brouillon, aux champs de l'API GitHub (path, line, start_line, side, body).
    CREATE TABLE IF NOT EXISTS review_draft (
        id          INTEGER PRIMARY KEY,
        repo_id     INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
        pr_number   INTEGER NOT NULL,
        path        TEXT NOT NULL,
        line        INTEGER NOT NULL,
        start_line  INTEGER,
        side        TEXT NOT NULL DEFAULT 'RIGHT',
        body        TEXT NOT NULL,
        label       TEXT,
        source      TEXT NOT NULL DEFAULT 'claude',
        created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS review_draft_pr ON review_draft (repo_id, pr_number);

    -- Commentaires de review gardés pour le guide de code du dépôt (envoyés au chat ou publiés).
    CREATE TABLE IF NOT EXISTS style_feedback (
        id          INTEGER PRIMARY KEY,
        repo_id     INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
        run_id      INTEGER REFERENCES run(id) ON DELETE SET NULL,
        pr_number   INTEGER,
        path        TEXT NOT NULL,
        line        INTEGER NOT NULL,
        start_line  INTEGER,
        side        TEXT NOT NULL DEFAULT 'RIGHT',
        body        TEXT NOT NULL,
        label       TEXT,
        source      TEXT NOT NULL,
        origin      TEXT NOT NULL,
        code        TEXT NOT NULL DEFAULT '',
        created_at  TEXT NOT NULL,
        used_at     TEXT,
        status      TEXT NOT NULL DEFAULT 'sent',
        answer      TEXT,
        answered_at TEXT
    );
    CREATE INDEX IF NOT EXISTS style_feedback_repo ON style_feedback (repo_id, used_at);

    -- Fil d'un commentaire envoyé au chat : réponses de l'agent et les miennes, comme sur GitHub.
    CREATE TABLE IF NOT EXISTS comment_reply (
        id          INTEGER PRIMARY KEY,
        feedback_id INTEGER NOT NULL REFERENCES style_feedback(id) ON DELETE CASCADE,
        author      TEXT NOT NULL,
        body        TEXT NOT NULL,
        status      TEXT,
        created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comment_reply_feedback ON comment_reply (feedback_id, id);

    -- Issue d'un lot d'implémentations qui attend ses dépendances (ou dont le lancement a échoué).
    CREATE TABLE IF NOT EXISTS batch_item (
        repo_id         INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
        issue_number    INTEGER NOT NULL,
        title           TEXT NOT NULL,
        depends_on      TEXT NOT NULL,
        plan_mode       INTEGER NOT NULL DEFAULT 0,
        state           TEXT NOT NULL,
        detail          TEXT NOT NULL DEFAULT '',
        created_at      TEXT NOT NULL,
        PRIMARY KEY (repo_id, issue_number)
    );

    -- Analyse des dépendances d'une sélection d'issues (JSON), resservie à la réouverture du lot.
    -- issue_key : numéros triés, séparés par des virgules.
    CREATE TABLE IF NOT EXISTS batch_analysis (
        repo_id         INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
        issue_key       TEXT NOT NULL,
        data            TEXT NOT NULL,
        edits           TEXT,
        updated_at      TEXT NOT NULL,
        PRIMARY KEY (repo_id, issue_key)
    );

    -- Versions successives du fichier d'un onglet spec (une par écriture qui change le contenu).
    CREATE TABLE IF NOT EXISTS spec_version (
        id          INTEGER PRIMARY KEY,
        run_id      INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
        content     TEXT NOT NULL,
        created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS spec_version_run ON spec_version (run_id, id);

    -- Découpage d'une spec en issues (JSON : parent et issues), modifiable avant création.
    CREATE TABLE IF NOT EXISTS spec_plan (
        run_id          INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
        repo_id         INTEGER REFERENCES repo(id) ON DELETE SET NULL,
        data            TEXT NOT NULL,
        imported_at     TEXT,
        imported_mtime  REAL
    );

    -- Éléments de la page Accueil : notes, et onglets fermés pas encore faits (SPEC-accueil.md §10).
    CREATE TABLE IF NOT EXISTS home_item (
        id              INTEGER PRIMARY KEY,
        key             TEXT UNIQUE,
        source          TEXT NOT NULL,
        kind            TEXT NOT NULL,
        title           TEXT NOT NULL,
        draft           TEXT,
        repo_ids        TEXT NOT NULL DEFAULT '[]',
        issue_number    INTEGER,
        pr_number       INTEGER,
        run_id          INTEGER REFERENCES run(id) ON DELETE SET NULL,
        spec_run_id     INTEGER REFERENCES run(id) ON DELETE SET NULL,
        payload         TEXT NOT NULL DEFAULT '{}',
        col             TEXT,
        done_at         TEXT,
        done_reason     TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
    );

        CREATE TABLE IF NOT EXISTS setting (
        key             TEXT PRIMARY KEY,
        value           TEXT NOT NULL
    );
`);

/** Réglage de l'app (JSON), ou `undefined` s'il n'a jamais été enregistré ou ne se lit plus. */
export function getSetting<T>(key: string): T | undefined {
    const row = db.prepare('SELECT value FROM setting WHERE key = ?').get(key);
    if (!row) return undefined;
    try {
        return JSON.parse(String(row.value)) as T;
    } catch {
        return undefined;
    }
}

export function setSetting(key: string, value: unknown): void {
    db.prepare('INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

// Journal des demandes de permission, retiré : sa table disparaît des bases qui l'avaient.
db.exec('DROP TABLE IF EXISTS approval_log');

// Une fois : les onglets démarrés avant que « accepter les modifications » soit le mode par défaut
// ont `default` enregistré (le mode lu au démarrage de la session), sans l'avoir choisi.
if (!getSetting<boolean>('migration.acceptEditsDefault')) {
    db.exec("UPDATE run SET permission_mode = 'acceptEdits' WHERE permission_mode IS NULL OR permission_mode = 'default'");
    setSetting('migration.acceptEditsDefault', true);
}

// Migrations additives : une colonne manquante est ajoutée, jamais supprimée.
const RUN_MIGRATIONS: Array<[column: string, definition: string]> = [
    ['base_branch', 'TEXT'],
    ['install_status', 'TEXT'],
    ['archived', 'INTEGER NOT NULL DEFAULT 0'],
    ['pr_number', 'INTEGER'],
    ['spec_path', 'TEXT'],
    ['effort', 'TEXT'],
    ['intent', 'TEXT'],
    ['env', 'TEXT'],
    ['report_url', 'TEXT'],
    ['first_prompt_at', 'TEXT'],
    ['parent_issue', 'INTEGER'],
    ['parent_title', 'TEXT'],
    ['auto_approve', 'INTEGER'],
    ['tags', 'TEXT'],
    ['auto_tags', 'TEXT'],
];
const runColumns = new Set(db.prepare('PRAGMA table_info(run)').all().map((row) => String(row.name)));
for (const [column, definition] of RUN_MIGRATIONS) {
    if (!runColumns.has(column)) db.exec(`ALTER TABLE run ADD COLUMN ${column} ${definition}`);
}
// Table apparue en cours de route (réponses de l'agent ajoutées ensuite).
const feedbackColumns = new Set(db.prepare('PRAGMA table_info(style_feedback)').all().map((row) => String(row.name)));
for (const [column, definition] of [['status', "TEXT NOT NULL DEFAULT 'sent'"], ['answer', 'TEXT'], ['answered_at', 'TEXT'], ['resolved_at', 'TEXT']] as const) {
    if (!feedbackColumns.has(column)) db.exec(`ALTER TABLE style_feedback ADD COLUMN ${column} ${definition}`);
}
// Réponses uniques d'avant les fils : elles deviennent la première réponse de l'agent.
db.exec(`
    INSERT INTO comment_reply (feedback_id, author, body, status, created_at)
        SELECT id, 'agent', answer, status, COALESCE(answered_at, created_at) FROM style_feedback WHERE answer IS NOT NULL AND answer != '';
    UPDATE style_feedback SET answer = NULL WHERE answer IS NOT NULL;
`);
const batchColumns = new Set(db.prepare('PRAGMA table_info(batch_item)').all().map((row) => String(row.name)));
for (const [column, definition] of [['parent_issue', 'INTEGER'], ['parent_title', 'TEXT']] as const) {
    if (!batchColumns.has(column)) db.exec(`ALTER TABLE batch_item ADD COLUMN ${column} ${definition}`);
}

type Row = Record<string, SQLOutputValue>;

type Cell = SQLOutputValue | undefined;

const now = (): string => new Date().toISOString();
const FEEDBACK_STATUSES = ['sent', 'done', 'partial', 'answered', 'declined'] as const;
const str = (value: Cell): string | null => (value === null || value === undefined ? null : String(value));
const text = (value: Cell): string => str(value) ?? '';
const num = (value: Cell): number => Number(value ?? 0);
const numOrNull = (value: Cell): number | null => (value === null || value === undefined ? null : Number(value));

// ---------------------------------------------------------------------------------------------
// Repos
// ---------------------------------------------------------------------------------------------

function toRepo(row: Row): Repo {
    return {
        id: num(row.id),
        path: text(row.path),
        remote: str(row.remote),
        host: str(row.host),
        owner: str(row.owner),
        name: str(row.name),
        enabled: num(row.enabled) === 1,
    };
}

export function listRepos(): Repo[] {
    return db.prepare('SELECT * FROM repo ORDER BY name, path').all().map(toRepo);
}

export function getRepo(id: number): Repo | undefined {
    const row = db.prepare('SELECT * FROM repo WHERE id = ?').get(id);
    return row ? toRepo(row) : undefined;
}

export function findRepoByPath(path: string): Repo | undefined {
    const row = db.prepare('SELECT * FROM repo WHERE path = ?').get(path);
    return row ? toRepo(row) : undefined;
}

export function findRepoByRemote(host: string, owner: string, name: string): Repo | undefined {
    const row = db.prepare('SELECT * FROM repo WHERE host = ? AND owner = ? AND name = ?').get(host, owner, name);
    return row ? toRepo(row) : undefined;
}

export function insertRepo(repo: Omit<Repo, 'id' | 'enabled'>): Repo {
    const result = db
        .prepare('INSERT INTO repo (path, remote, host, owner, name, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
        .run(repo.path, repo.remote, repo.host, repo.owner, repo.name, now());
    return getRepo(Number(result.lastInsertRowid)) as Repo;
}

export function updateRepo(id: number, patch: Partial<Pick<Repo, 'enabled'>>): Repo | undefined {
    if (patch.enabled !== undefined) db.prepare('UPDATE repo SET enabled = ? WHERE id = ?').run(patch.enabled ? 1 : 0, id);
    return getRepo(id);
}

export function deleteRepo(id: number): void {
    db.prepare('DELETE FROM repo WHERE id = ?').run(id);
}

// ---------------------------------------------------------------------------------------------
// Runs (onglets)
// ---------------------------------------------------------------------------------------------

/** Colonne JSON d'une liste (tags) ; vide si absente ou illisible. */
function jsonList<T>(value: unknown): T[] {
    if (typeof value !== 'string' || !value) return [];
    try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
        return [];
    }
}

/** Tags d'un onglet : ceux posés à la main et/ou ceux de l'app. */
export function setRunTags(id: number, patch: { tags?: string[]; autoTags?: AutoTag[] }): Run | undefined {
    if (patch.tags !== undefined) db.prepare('UPDATE run SET tags = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(patch.tags), now(), id);
    // Les tags de l'app ne changent pas `updated_at` : ce n'est pas une activité de l'onglet.
    if (patch.autoTags !== undefined) db.prepare('UPDATE run SET auto_tags = ? WHERE id = ?').run(JSON.stringify(patch.autoTags), id);
    return getRun(id);
}

function toRun(row: Row): Run {
    return {
        id: num(row.id),
        repoId: numOrNull(row.repo_id),
        type: text(row.type) as RunType,
        cwd: text(row.cwd),
        title: text(row.title),
        sessionId: str(row.session_id),
        state: text(row.state) as RunState,
        model: str(row.model),
        permissionMode: str(row.permission_mode) as PermissionMode | null,
        effort: str(row.effort) as EffortLevel | null,
        costUsd: num(row.cost_usd),
        issueNumber: numOrNull(row.issue_number),
        prNumber: numOrNull(row.pr_number),
        branch: str(row.branch),
        baseBranch: str(row.base_branch),
        worktree: str(row.worktree),
        prUrl: str(row.pr_url),
        installStatus: str(row.install_status) as InstallStatus | null,
        lastError: str(row.last_error),
        archived: num(row.archived) === 1,
        specPath: str(row.spec_path),
        intent: str(row.intent) as RunIntent | null,
        env: str(row.env) as InvestigationEnv | null,
        reportUrl: str(row.report_url),
        firstPromptAt: str(row.first_prompt_at),
        parentIssue: numOrNull(row.parent_issue),
        parentTitle: str(row.parent_title),
        autoApprove: row.auto_approve === null || row.auto_approve === undefined ? null : num(row.auto_approve) === 1,
        tags: jsonList<string>(row.tags),
        autoTags: jsonList<AutoTag>(row.auto_tags),
        createdAt: text(row.created_at),
        updatedAt: text(row.updated_at),
    };
}

/** Les onglets ouverts (non archivés), dans l'ordre de création. */
export function listRuns(): Run[] {
    return db.prepare('SELECT * FROM run WHERE archived = 0 ORDER BY created_at').all().map(toRun);
}

export function getRun(id: number): Run | undefined {
    const row = db.prepare('SELECT * FROM run WHERE id = ?').get(id);
    return row ? toRun(row) : undefined;
}

export interface NewRun {
    repoId: number | null;
    type: RunType;
    cwd: string;
    title: string;
    sessionId?: string | null;
    permissionMode?: PermissionMode | null;
    issueNumber?: number | null;
    prNumber?: number | null;
    branch?: string | null;
    baseBranch?: string | null;
    worktree?: string | null;
    installStatus?: InstallStatus | null;
    specPath?: string | null;
    intent?: RunIntent | null;
    env?: InvestigationEnv | null;
    effort?: EffortLevel | null;
}

export function insertRun(run: NewRun): Run {
    const at = now();
    const result = db
        .prepare(
            `INSERT INTO run (repo_id, type, cwd, title, session_id, state, permission_mode, issue_number, pr_number, branch, base_branch, worktree, install_status, spec_path, intent, env, effort, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            run.repoId,
            run.type,
            run.cwd,
            run.title,
            run.sessionId ?? null,
            run.permissionMode ?? null,
            run.issueNumber ?? null,
            run.prNumber ?? null,
            run.branch ?? null,
            run.baseBranch ?? null,
            run.worktree ?? null,
            run.installStatus ?? null,
            run.specPath ?? null,
            run.intent ?? null,
            run.env ?? null,
            run.effort ?? null,
            at,
            at,
        );
    return getRun(Number(result.lastInsertRowid)) as Run;
}

const RUN_COLUMNS: Partial<Record<keyof Run, string>> = {
    type: 'type',
    cwd: 'cwd',
    title: 'title',
    sessionId: 'session_id',
    state: 'state',
    model: 'model',
    permissionMode: 'permission_mode',
    effort: 'effort',
    costUsd: 'cost_usd',
    issueNumber: 'issue_number',
    prNumber: 'pr_number',
    branch: 'branch',
    baseBranch: 'base_branch',
    worktree: 'worktree',
    prUrl: 'pr_url',
    installStatus: 'install_status',
    lastError: 'last_error',
    archived: 'archived',
    intent: 'intent',
    env: 'env',
    reportUrl: 'report_url',
    firstPromptAt: 'first_prompt_at',
    parentIssue: 'parent_issue',
    parentTitle: 'parent_title',
    autoApprove: 'auto_approve',
    specPath: 'spec_path',
};

/**
 * Onglets qui portent l'implémentation d'une issue : `implement`, et l'onglet PR qu'il devient une
 * fois sa PR ouverte (il garde son issue, contrairement à un onglet de review d'une PR).
 */
const IMPLEMENTATION = "(type = 'implement' OR (type = 'pr' AND issue_number IS NOT NULL))";

/** L'onglet d'implémentation d'une issue, s'il existe. */
export function findImplementRun(repoId: number, issueNumber: number): Run | undefined {
    const row = db.prepare(`SELECT * FROM run WHERE repo_id = ? AND issue_number = ? AND ${IMPLEMENTATION} ORDER BY created_at DESC`).get(repoId, issueNumber);
    return row ? toRun(row) : undefined;
}

/** Le dernier onglet d'implémentation sorti sur une branche (celle d'une PR, par exemple). */
export function findImplementRunByBranch(repoId: number, branch: string): Run | undefined {
    const row = db.prepare(`SELECT * FROM run WHERE repo_id = ? AND branch = ? AND ${IMPLEMENTATION} ORDER BY archived, created_at DESC`).get(repoId, branch);
    return row ? toRun(row) : undefined;
}

/** Onglets de plusieurs issues (fermés compris), les plus récents d'abord. */
export function listRunsForIssues(repoId: number, issueNumbers: number[]): Run[] {
    if (issueNumbers.length === 0) return [];
    return db
        .prepare(`SELECT * FROM run WHERE repo_id = ? AND issue_number IN (${issueNumbers.map(() => '?').join(',')}) ORDER BY updated_at DESC`)
        .all(repoId, ...issueNumbers)
        .map(toRun);
}

export function listRunsForIssue(repoId: number, issueNumber: number): Run[] {
    return db.prepare('SELECT * FROM run WHERE repo_id = ? AND issue_number = ? ORDER BY created_at').all(repoId, issueNumber).map(toRun);
}

export function updateRun(id: number, patch: Partial<Run>): Run | undefined {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, column] of Object.entries(RUN_COLUMNS) as Array<[keyof Run, string]>) {
        const value = patch[key];
        if (value === undefined) continue;
        sets.push(`${column} = ?`);
        values.push(typeof value === 'boolean' ? (value ? 1 : 0) : (value as SQLInputValue));
    }
    if (sets.length === 0) return getRun(id);
    sets.push('updated_at = ?');
    values.push(now(), id);
    db.prepare(`UPDATE run SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return getRun(id);
}

export function deleteRun(id: number): void {
    db.prepare('DELETE FROM run WHERE id = ?').run(id);
}

/** Ferme l'onglet sans perdre sa trace : il reste listé dans l'historique de son issue. */
export function archiveRun(id: number): void {
    db.prepare("UPDATE run SET archived = 1, state = 'closed', updated_at = ? WHERE id = ?").run(now(), id);
}

export function findRunBySession(sessionId: string): Run | undefined {
    const row = db.prepare('SELECT * FROM run WHERE session_id = ? ORDER BY created_at DESC').get(sessionId);
    return row ? toRun(row) : undefined;
}

/** Le dernier onglet de review d'une PR, s'il existe (pas celui de l'implémentation devenu onglet PR). */
export function findPrRun(repoId: number, prNumber: number): Run | undefined {
    const row = db.prepare("SELECT * FROM run WHERE repo_id = ? AND pr_number = ? AND type = 'pr' AND issue_number IS NULL ORDER BY created_at DESC").get(repoId, prNumber);
    return row ? toRun(row) : undefined;
}

export function listRunsForPr(repoId: number, prNumber: number): Run[] {
    return db.prepare('SELECT * FROM run WHERE repo_id = ? AND pr_number = ? ORDER BY created_at').all(repoId, prNumber).map(toRun);
}

// ---------------------------------------------------------------------------------------------
// Reviews (brouillons de commentaires)
// ---------------------------------------------------------------------------------------------

export interface ReviewRow {
    commitId: string | null;
    body: string;
    event: ReviewEvent;
    importedAt: string | null;
    importedMtime: number | null;
    publishedAt: string | null;
    publishedUrl: string | null;
}

function toDraft(row: Row): ReviewDraft {
    return {
        id: num(row.id),
        path: text(row.path),
        line: num(row.line),
        startLine: numOrNull(row.start_line),
        side: text(row.side) === 'LEFT' ? 'LEFT' : 'RIGHT',
        body: text(row.body),
        label: str(row.label) as DraftLabel | null,
        source: text(row.source) === 'me' ? 'me' : 'claude',
    };
}

export function getReviewRow(repoId: number, prNumber: number): ReviewRow {
    const row = db.prepare('SELECT * FROM review WHERE repo_id = ? AND pr_number = ?').get(repoId, prNumber);
    if (!row) return { commitId: null, body: '', event: 'PENDING', importedAt: null, importedMtime: null, publishedAt: null, publishedUrl: null };
    return {
        commitId: str(row.commit_id),
        body: text(row.body),
        event: (str(row.event) ?? 'PENDING') as ReviewEvent,
        importedAt: str(row.imported_at),
        importedMtime: numOrNull(row.imported_mtime),
        publishedAt: str(row.published_at),
        publishedUrl: str(row.published_url),
    };
}

export function saveReviewRow(repoId: number, prNumber: number, patch: Partial<ReviewRow>): void {
    const row = { ...getReviewRow(repoId, prNumber), ...patch };
    db.prepare(
        `INSERT INTO review (repo_id, pr_number, commit_id, body, event, imported_at, imported_mtime, published_at, published_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, pr_number) DO UPDATE SET commit_id = excluded.commit_id, body = excluded.body, event = excluded.event,
             imported_at = excluded.imported_at, imported_mtime = excluded.imported_mtime, published_at = excluded.published_at, published_url = excluded.published_url`,
    ).run(repoId, prNumber, row.commitId, row.body, row.event, row.importedAt, row.importedMtime, row.publishedAt, row.publishedUrl);
}

export function listDrafts(repoId: number, prNumber: number): ReviewDraft[] {
    return db.prepare('SELECT * FROM review_draft WHERE repo_id = ? AND pr_number = ? ORDER BY path, line, id').all(repoId, prNumber).map(toDraft);
}

export type NewDraft = Omit<ReviewDraft, 'id'>;

export function insertDraft(repoId: number, prNumber: number, draft: NewDraft): ReviewDraft {
    const result = db
        .prepare('INSERT INTO review_draft (repo_id, pr_number, path, line, start_line, side, body, label, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(repoId, prNumber, draft.path, draft.line, draft.startLine, draft.side, draft.body, draft.label, draft.source, now());
    return toDraft(db.prepare('SELECT * FROM review_draft WHERE id = ?').get(Number(result.lastInsertRowid)) as Row);
}

/** Modifier un brouillon le fait passer à « moi » : un nouvel import de Claude ne l'écrasera plus. */
export function updateDraft(id: number, patch: Partial<Pick<ReviewDraft, 'body' | 'label' | 'line' | 'startLine' | 'side'>>): void {
    const current = db.prepare('SELECT * FROM review_draft WHERE id = ?').get(id);
    if (!current) throw new Error(`draft ${id} not found`);
    const draft = { ...toDraft(current), ...patch };
    db.prepare("UPDATE review_draft SET body = ?, label = ?, line = ?, start_line = ?, side = ?, source = 'me' WHERE id = ?").run(draft.body, draft.label, draft.line, draft.startLine, draft.side, id);
}

export function deleteDraft(id: number): void {
    db.prepare('DELETE FROM review_draft WHERE id = ?').run(id);
}

/** Remplace les brouillons écrits par Claude (ceux que tu as touchés restent). */
export function replaceClaudeDrafts(repoId: number, prNumber: number, drafts: NewDraft[]): void {
    db.exec('BEGIN');
    try {
        db.prepare("DELETE FROM review_draft WHERE repo_id = ? AND pr_number = ? AND source = 'claude'").run(repoId, prNumber);
        for (const draft of drafts) insertDraft(repoId, prNumber, draft);
        db.exec('COMMIT');
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

export function clearDrafts(repoId: number, prNumber: number): void {
    db.prepare('DELETE FROM review_draft WHERE repo_id = ? AND pr_number = ?').run(repoId, prNumber);
}

/** Supprime des brouillons choisis (envoyés au chat, par exemple). */
export function deleteDrafts(repoId: number, prNumber: number, ids: number[]): void {
    const remove = db.prepare('DELETE FROM review_draft WHERE id = ? AND repo_id = ? AND pr_number = ?');
    for (const id of ids) remove.run(id, repoId, prNumber);
}

/** Rattache à une autre clé les brouillons d'une clé (commentaires d'un onglet passés à sa PR). */
export function moveDrafts(repoId: number, from: number, to: number): number {
    return Number(db.prepare('UPDATE review_draft SET pr_number = ? WHERE repo_id = ? AND pr_number = ?').run(to, repoId, from).changes);
}

/** Au démarrage, aucune session n'est vivante : tous les onglets repartent de `closed`. */
export function resetRunStates(): void {
    db.prepare("UPDATE run SET state = 'closed' WHERE state <> 'closed'").run();
}

// ---------------------------------------------------------------------------------------------
// Lots d'implémentations : issues en attente de leurs dépendances
// ---------------------------------------------------------------------------------------------

function toBatchItem(row: Row): BatchItem {
    return {
        repoId: num(row.repo_id),
        issueNumber: num(row.issue_number),
        title: text(row.title),
        dependsOn: JSON.parse(text(row.depends_on) || '[]') as number[],
        planMode: num(row.plan_mode) === 1,
        state: text(row.state) as BatchItem['state'],
        detail: text(row.detail),
        parentIssue: numOrNull(row.parent_issue),
        parentTitle: str(row.parent_title),
        createdAt: text(row.created_at),
    };
}

export function listBatchItems(repoId?: number): BatchItem[] {
    const rows = repoId === undefined ? db.prepare('SELECT * FROM batch_item ORDER BY created_at').all() : db.prepare('SELECT * FROM batch_item WHERE repo_id = ? ORDER BY created_at').all(repoId);
    return rows.map(toBatchItem);
}

export function getBatchItem(repoId: number, issueNumber: number): BatchItem | undefined {
    const row = db.prepare('SELECT * FROM batch_item WHERE repo_id = ? AND issue_number = ?').get(repoId, issueNumber);
    return row ? toBatchItem(row) : undefined;
}

export function saveBatchItem(item: Omit<BatchItem, 'createdAt' | 'parentIssue' | 'parentTitle'> & Partial<Pick<BatchItem, 'parentIssue' | 'parentTitle'>>): void {
    // Parente inconnue (échec avant lecture de l'issue) : celle déjà enregistrée est gardée.
    db.prepare(
        `INSERT INTO batch_item (repo_id, issue_number, title, depends_on, plan_mode, state, detail, parent_issue, parent_title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, issue_number) DO UPDATE SET title = excluded.title, depends_on = excluded.depends_on, plan_mode = excluded.plan_mode, state = excluded.state, detail = excluded.detail,
             parent_issue = COALESCE(excluded.parent_issue, batch_item.parent_issue), parent_title = COALESCE(excluded.parent_title, batch_item.parent_title)`,
    ).run(item.repoId, item.issueNumber, item.title, JSON.stringify(item.dependsOn), item.planMode ? 1 : 0, item.state, item.detail, item.parentIssue ?? null, item.parentTitle ?? null, now());
}

/**
 * Note la parente des issues lues : les onglets de ces issues qui ne la portaient pas encore sont
 * mis à jour (regroupement par parente dans le rail). Rend les onglets modifiés.
 */
export function setRunParents(repoId: number, parents: Array<{ issue: number; parent: number | null; title: string | null }>): Run[] {
    const changed: Run[] = [];
    const update = db.prepare(
        `UPDATE run SET parent_issue = ?, parent_title = ? WHERE repo_id = ? AND issue_number = ? AND (parent_issue IS NOT ? OR parent_title IS NOT ?) RETURNING *`,
    );
    for (const p of parents) for (const row of update.all(p.parent, p.title, repoId, p.issue, p.parent, p.title)) changed.push(toRun(row));
    return changed;
}

export function deleteBatchItem(repoId: number, issueNumber: number): void {
    db.prepare('DELETE FROM batch_item WHERE repo_id = ? AND issue_number = ?').run(repoId, issueNumber);
}

/** Analyse enregistrée d'une sélection d'issues (JSON brut, interprété par `server/dependencies.ts`). */
export interface BatchAnalysisRow {
    issueKey: string;
    data: string;
    edits: string | null;
    updatedAt: string;
}

const BATCH_ANALYSIS_TTL_DAYS = 30;

/** Analyses enregistrées d'un dépôt, les plus récentes d'abord. */
export function listBatchAnalyses(repoId: number): BatchAnalysisRow[] {
    return db
        .prepare('SELECT * FROM batch_analysis WHERE repo_id = ? ORDER BY updated_at DESC')
        .all(repoId)
        .map((row) => ({ issueKey: text(row.issue_key), data: text(row.data), edits: str(row.edits), updatedAt: text(row.updated_at) }));
}

export function saveBatchAnalysis(repoId: number, issueKey: string, data: string, edits: string | null): void {
    db.prepare(
        `INSERT INTO batch_analysis (repo_id, issue_key, data, edits, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, issue_key) DO UPDATE SET data = excluded.data, edits = excluded.edits, updated_at = excluded.updated_at`,
    ).run(repoId, issueKey, data, edits, now());
    db.prepare(`DELETE FROM batch_analysis WHERE updated_at < ?`).run(new Date(Date.now() - BATCH_ANALYSIS_TTL_DAYS * 86_400_000).toISOString());
}

/** Retouches seules ; sans effet si l'analyse n'est pas enregistrée. */
export function saveBatchEdits(repoId: number, issueKey: string, edits: string): void {
    db.prepare('UPDATE batch_analysis SET edits = ? WHERE repo_id = ? AND issue_key = ?').run(edits, repoId, issueKey);
}

// ---------------------------------------------------------------------------------------------
// Page Spec : onglets, versions du fichier, découpage en issues
// ---------------------------------------------------------------------------------------------

/** Tous les onglets spec (archivés compris), les plus récents d'abord. */
export function listSpecRuns(): Run[] {
    return db.prepare("SELECT * FROM run WHERE type = 'spec' ORDER BY updated_at DESC").all().map(toRun);
}

const SPEC_VERSIONS_KEPT = 200;

export function latestSpecVersion(runId: number): { id: number; content: string } | undefined {
    const row = db.prepare('SELECT id, content FROM spec_version WHERE run_id = ? ORDER BY id DESC LIMIT 1').get(runId);
    return row ? { id: num(row.id), content: text(row.content) } : undefined;
}

export function insertSpecVersion(runId: number, content: string): void {
    db.prepare('INSERT INTO spec_version (run_id, content, created_at) VALUES (?, ?, ?)').run(runId, content, now());
    db.prepare('DELETE FROM spec_version WHERE run_id = ? AND id NOT IN (SELECT id FROM spec_version WHERE run_id = ? ORDER BY id DESC LIMIT ?)').run(runId, runId, SPEC_VERSIONS_KEPT);
}

/** Versions du fichier, la plus récente en dernier ; `lines` = nombre de lignes. */
export function listSpecVersions(runId: number): Array<{ id: number; at: string; lines: number }> {
    return db
        .prepare("SELECT id, created_at, length(content) - length(replace(content, char(10), '')) + 1 AS lines FROM spec_version WHERE run_id = ? ORDER BY id")
        .all(runId)
        .map((row) => ({ id: num(row.id), at: text(row.created_at), lines: num(row.lines) }));
}

export function getSpecVersion(id: number): { runId: number; content: string } | undefined {
    const row = db.prepare('SELECT run_id, content FROM spec_version WHERE id = ?').get(id);
    return row ? { runId: num(row.run_id), content: text(row.content) } : undefined;
}

export interface SpecPlanRow {
    repoId: number | null;
    data: string;
    importedAt: string | null;
    importedMtime: number | null;
}

export function getSpecPlanRow(runId: number): SpecPlanRow | undefined {
    const row = db.prepare('SELECT * FROM spec_plan WHERE run_id = ?').get(runId);
    return row ? { repoId: numOrNull(row.repo_id), data: text(row.data), importedAt: str(row.imported_at), importedMtime: numOrNull(row.imported_mtime) } : undefined;
}

export function saveSpecPlanRow(runId: number, row: SpecPlanRow): void {
    db.prepare(
        `INSERT INTO spec_plan (run_id, repo_id, data, imported_at, imported_mtime) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET repo_id = excluded.repo_id, data = excluded.data, imported_at = excluded.imported_at, imported_mtime = excluded.imported_mtime`,
    ).run(runId, row.repoId, row.data, row.importedAt, row.importedMtime);
}

// ---------------------------------------------------------------------------------------------
// Page Accueil : notes et onglets gardés
// ---------------------------------------------------------------------------------------------

/** Ligne brute de `home_item` ; la colonne affichée est calculée par `server/home.ts`. */
export interface HomeRow {
    id: number;
    key: string;
    source: 'note' | 'run' | 'review' | 'assigned';
    kind: HomeKind;
    title: string;
    draft: string | null;
    repoIds: number[];
    issueNumber: number | null;
    prNumber: number | null;
    runId: number | null;
    specRunId: number | null;
    payload: HomePayload;
    /** Colonne choisie à la main (`null` : calculée). */
    col: HomeColumn | null;
    doneAt: string | null;
    doneReason: string | null;
    createdAt: string;
    updatedAt: string;
}

/** Champs annexes d'une note, en JSON. */
export interface HomePayload {
    env?: InvestigationEnv | null;
    status?: HomeItem['status'];
    otherRepoId?: number | null;
    /** Parente de l'issue de la note (`null` : vérifiée, sans parente), regroupement sur l'accueil. */
    parent?: { number: number; title: string | null } | null;
    /** Élément `review` : la PR relevée sur GitHub. */
    review?: HomeReview;
    /** Élément `assigned` : l'issue relevée sur GitHub. */
    assigned?: HomeAssigned;
    /** Review masquée : elle ne revient qu'avec une demande de review à mon nom plus récente. */
    hiddenAt?: string | null;
}

function toHomeRow(row: Row): HomeRow {
    return {
        id: num(row.id),
        key: text(row.key),
        source: (['run', 'review', 'assigned'] as const).find((s) => s === text(row.source)) ?? 'note',
        kind: text(row.kind) as HomeKind,
        title: text(row.title),
        draft: str(row.draft),
        repoIds: JSON.parse(text(row.repo_ids) || '[]') as number[],
        issueNumber: numOrNull(row.issue_number),
        prNumber: numOrNull(row.pr_number),
        runId: numOrNull(row.run_id),
        specRunId: numOrNull(row.spec_run_id),
        payload: JSON.parse(text(row.payload) || '{}') as HomePayload,
        col: str(row.col) as HomeColumn | null,
        doneAt: str(row.done_at),
        doneReason: str(row.done_reason),
        createdAt: text(row.created_at),
        updatedAt: text(row.updated_at),
    };
}

export function listHomeRows(): HomeRow[] {
    return db.prepare('SELECT * FROM home_item ORDER BY created_at').all().map(toHomeRow);
}

export function getHomeRow(key: string): HomeRow | undefined {
    const row = db.prepare('SELECT * FROM home_item WHERE key = ?').get(key);
    return row ? toHomeRow(row) : undefined;
}

export type NewHomeRow = Pick<HomeRow, 'source' | 'kind' | 'title'> & Partial<Pick<HomeRow, 'draft' | 'repoIds' | 'issueNumber' | 'prNumber' | 'runId' | 'specRunId' | 'payload'>> & { key?: string };

/** Insère une ligne ; sans `key`, c'est une note (`note:<id>`). */
export function insertHomeRow(input: NewHomeRow): HomeRow {
    const at = now();
    const result = db
        .prepare(
            `INSERT INTO home_item (key, source, kind, title, draft, repo_ids, issue_number, pr_number, run_id, spec_run_id, payload, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            input.key ?? null,
            input.source,
            input.kind,
            input.title,
            input.draft ?? null,
            JSON.stringify(input.repoIds ?? []),
            input.issueNumber ?? null,
            input.prNumber ?? null,
            input.runId ?? null,
            input.specRunId ?? null,
            JSON.stringify(input.payload ?? {}),
            at,
            at,
        );
    const id = Number(result.lastInsertRowid);
    const key = input.key ?? `note:${id}`;
    if (!input.key) db.prepare('UPDATE home_item SET key = ? WHERE id = ?').run(key, id);
    return getHomeRow(key) as HomeRow;
}

const HOME_COLUMNS: Partial<Record<keyof HomeRow, string>> = {
    kind: 'kind',
    title: 'title',
    draft: 'draft',
    repoIds: 'repo_ids',
    issueNumber: 'issue_number',
    prNumber: 'pr_number',
    runId: 'run_id',
    specRunId: 'spec_run_id',
    payload: 'payload',
    col: 'col',
    doneAt: 'done_at',
    doneReason: 'done_reason',
};

export function updateHomeRow(key: string, patch: Partial<HomeRow>): HomeRow | undefined {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [field, column] of Object.entries(HOME_COLUMNS) as Array<[keyof HomeRow, string]>) {
        const value = patch[field];
        if (value === undefined) continue;
        sets.push(`${column} = ?`);
        values.push(field === 'repoIds' || field === 'payload' ? JSON.stringify(value) : (value as SQLInputValue));
    }
    if (sets.length === 0) return getHomeRow(key);
    sets.push('updated_at = ?');
    values.push(now(), key);
    db.prepare(`UPDATE home_item SET ${sets.join(', ')} WHERE key = ?`).run(...values);
    return getHomeRow(key);
}

/** Données annexes seules, sans toucher à la date d'activité (tri et « il y a » de l'accueil). */
export function setHomePayload(key: string, payload: HomePayload): void {
    db.prepare('UPDATE home_item SET payload = ? WHERE key = ?').run(JSON.stringify(payload), key);
}

export function deleteHomeRow(key: string): void {
    db.prepare('DELETE FROM home_item WHERE key = ?').run(key);
}

// ---------------------------------------------------------------------------------------------
// Commentaires gardés pour le guide de code
// ---------------------------------------------------------------------------------------------

function toFeedback(row: Row): StyleFeedback {
    return {
        id: num(row.id),
        repoId: num(row.repo_id),
        runId: numOrNull(row.run_id),
        prNumber: numOrNull(row.pr_number),
        path: text(row.path),
        line: num(row.line),
        startLine: numOrNull(row.start_line),
        side: row.side === 'LEFT' ? 'LEFT' : 'RIGHT',
        body: text(row.body),
        label: str(row.label) as DraftLabel | null,
        source: row.source === 'claude' ? 'claude' : 'me',
        origin: row.origin === 'published' ? 'published' : 'fix',
        code: text(row.code),
        createdAt: text(row.created_at),
        usedAt: str(row.used_at),
        status: toStatus(row.status) ?? 'sent',
        resolvedAt: str(row.resolved_at),
        replies: [],
    };
}

const toStatus = (value: Cell): FeedbackStatus | null => ((FEEDBACK_STATUSES as readonly string[]).includes(text(value)) ? (text(value) as FeedbackStatus) : null);

function toReply(row: Row): CommentReply {
    return { id: num(row.id), author: row.author === 'agent' ? 'agent' : 'me', body: text(row.body), status: toStatus(row.status), createdAt: text(row.created_at) };
}

/** Ajoute à chaque commentaire son fil de réponses. */
function withReplies(list: StyleFeedback[]): StyleFeedback[] {
    if (list.length === 0) return list;
    const byId = new Map(list.map((f) => [f.id, f]));
    const rows = db.prepare(`SELECT * FROM comment_reply WHERE feedback_id IN (${list.map(() => '?').join(',')}) ORDER BY id`).all(...list.map((f) => f.id));
    for (const row of rows) byId.get(num(row.feedback_id))?.replies.push(toReply(row));
    return list;
}

/** Garde des commentaires ; renvoie leurs ids, dans l'ordre (null pour un commentaire vide, ignoré). */
export function insertFeedback(repoId: number, meta: { runId: number | null; prNumber: number | null; origin: StyleFeedback['origin'] }, items: NewStyleFeedback[]): Array<number | null> {
    const insert = db.prepare(
        'INSERT INTO style_feedback (repo_id, run_id, pr_number, path, line, start_line, side, body, label, source, origin, code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    return items.map((item) => {
        if (!item.body.trim()) return null;
        const result = insert.run(repoId, meta.runId, meta.prNumber, item.path, item.line, item.startLine, item.side, item.body, item.label, item.source, meta.origin, item.code.slice(0, 4000), now());
        return Number(result.lastInsertRowid);
    });
}

export function getFeedback(id: number): StyleFeedback | undefined {
    const row = db.prepare('SELECT * FROM style_feedback WHERE id = ?').get(id);
    return row ? withReplies([toFeedback(row)])[0] : undefined;
}

/** Commentaires envoyés au chat d'un onglet, dans l'ordre d'envoi. */
export function listRunFeedback(runId: number): StyleFeedback[] {
    return withReplies(db.prepare("SELECT * FROM style_feedback WHERE run_id = ? AND origin = 'fix' ORDER BY created_at, id").all(runId).map(toFeedback));
}

/**
 * Réponse dans le fil d'un commentaire : de l'agent (outil `answer_review_comments`, avec où il en
 * est) ou de moi. Une réponse de ma part rouvre un fil résolu.
 */
export function addReply(id: number, author: CommentReply['author'], body: string, status: FeedbackStatus | null = null): void {
    db.prepare('INSERT INTO comment_reply (feedback_id, author, body, status, created_at) VALUES (?, ?, ?, ?, ?)').run(id, author, body, status, now());
    if (status) db.prepare('UPDATE style_feedback SET status = ? WHERE id = ?').run(status, id);
    if (author === 'me') db.prepare('UPDATE style_feedback SET resolved_at = NULL WHERE id = ?').run(id);
}

export function resolveFeedback(id: number, resolved: boolean): void {
    db.prepare('UPDATE style_feedback SET resolved_at = ? WHERE id = ?').run(resolved ? now() : null, id);
}

/** Les commentaires du dépôt, en attente d'abord, puis les plus récents. */
export function listFeedback(repoId: number): StyleFeedback[] {
    return withReplies(db.prepare('SELECT * FROM style_feedback WHERE repo_id = ? ORDER BY used_at IS NOT NULL, created_at DESC, id DESC').all(repoId).map(toFeedback));
}

export function markFeedbackUsed(ids: number[]): void {
    const mark = db.prepare('UPDATE style_feedback SET used_at = ? WHERE id = ?');
    const at = now();
    for (const id of ids) mark.run(at, id);
}

export function deleteFeedback(repoId: number, id: number): void {
    db.prepare('DELETE FROM style_feedback WHERE id = ? AND repo_id = ?').run(id, repoId);
}
