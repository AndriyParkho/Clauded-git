import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import {
    forkSession,
    getSessionMessages,
    type CanUseTool,
    type EffortLevel,
    type HookCallbackMatcher,
    query,
    type PermissionMode,
    type PermissionResult,
    type PermissionUpdate,
    type Query,
    type SDKMessage,
    type SessionMessage,
    type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import { artifactInstructions } from '../artifacts.js';
import { approvalSettings, planAutoApproval, saveApprovalSettings } from '../approval.js';
import { DATA_DIR, DEFAULT_EFFORT, DEFAULT_MODEL } from '../config.js';
import { getRepo, getRun, updateRun } from '../db.js';
import { probeUsage, readUsage } from './account.js';
import { PromptQueue, sessionOptions } from './options.js';
import { intentHooks, intentInstructions } from './intent.js';
import { APP_MCP, appMcpServer } from './appTools.js';
import { SPEC_INSTRUCTIONS, specDraftHook } from './specDraft.js';
import { createdIssue, createdIssueInHistory } from './links.js';
import { readAiTitle, wantsAiTitle } from './title.js';
import { CONTEXT_HINTS, sessionMcp } from './scope.js';
import type { AccountUsage, ApprovalSettings, AskRequest, ImageAttachment, McpAction, McpServerInfo, McpStatus, ModelChoice, Run, SlashCommandInfo, UsageInfo } from '../../shared/protocol.js';

/** Outils dont l'appel est une question à l'utilisateur, à afficher comme une carte dans le chat. */
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const INTERRUPTED = 'Interrupted.';

const clipEnd = (text: string): string => (text.length > 400 ? `…${text.slice(-400)}` : text);

/** Texte des blocs `text` d'un message (chaîne ou liste de blocs). */
function textOf(content: unknown): string {
    if (typeof content === 'string') return content.trim();
    if (!Array.isArray(content)) return '';
    return (content as Array<{ type?: string; text?: string }>)
        .filter((block) => block.type === 'text' && block.text)
        .map((block) => block.text!.trim())
        .join('\n')
        .trim();
}

/**
 * Ce qui explique une demande : le dernier texte de Claude dans le tour en cours, sinon le message
 * de l'utilisateur qui a lancé ce tour (une demande faite avant que Claude ait rien écrit, par un
 * sous-agent par exemple). On ne remonte jamais au-delà du dernier message de l'utilisateur.
 */
function lastWords(messages: SDKMessage[]): string | undefined {
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 200); i--) {
        const message = messages[i]!;
        if (message.type === 'assistant') {
            const text = textOf(message.message.content);
            if (text) return clipEnd(text);
        } else if (message.type === 'user' && message.parent_tool_use_id === null) {
            // Un résultat d'outil arrive aussi en message `user` : seul un vrai message compte.
            const text = textOf(message.message.content);
            if (text) return `You asked: ${clipEnd(text)}`;
        }
    }
    return undefined;
}

/** Nombre de messages gardés en mémoire par session, pour rejouer un onglet rouvert. */
const BUFFER_LIMIT = 3000;

interface PendingAsk {
    ask: AskRequest;
    resolve: (result: PermissionResult) => void;
    /** Règles « toujours autoriser » proposées par le SDK pour une demande de permission. */
    suggestions?: PermissionUpdate[];
    /** Auto-approbation programmée. */
    timer?: NodeJS.Timeout;
}

interface Live {
    run: Run;
    q: Query;
    queue: PromptQueue;
    messages: SDKMessage[];
    asks: Map<string, PendingAsk>;
    commands: SlashCommandInfo[];
    models: ModelChoice[];
    usage?: UsageInfo;
}

export interface ManagerEvents {
    sdk: [runId: number, message: SDKMessage];
    mcp: [status: McpStatus];
    run: [run: Run];
    ask: [ask: AskRequest];
    askResolved: [runId: number, requestId: string];
    approval: [settings: ApprovalSettings];
    commands: [runId: number, commands: SlashCommandInfo[]];
    models: [runId: number, models: ModelChoice[]];
    /** La conversation de l'onglet repart de zéro (`/clear`) : les clients rejouent l'onglet. */
    reset: [runId: number];
    usage: [usage: UsageInfo];
    account: [account: AccountUsage];
    error: [runId: number | undefined, message: string];
}

export interface AnswerParams {
    allow: boolean;
    updatedInput?: Record<string, unknown> | undefined;
    message?: string | undefined;
    /** Demande de permission : retenir la règle proposée pour le reste de la session. */
    remember?: boolean | undefined;
}

/** Images jointes à un message relu : un message modifié les garde. */
function imagesOf(message: SessionMessage): ImageAttachment[] {
    const content = (message.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return [];
    return (content as Array<{ type: string; source?: { type: string; media_type?: string; data?: string } }>).flatMap((block) =>
        block.type === 'image' && block.source?.type === 'base64' && block.source.data ? [{ mediaType: block.source.media_type as ImageAttachment['mediaType'], data: block.source.data }] : [],
    );
}

/** Un message relu depuis le transcript d'une session, remis dans la forme des messages du SDK. */
function fromHistory(message: SessionMessage): SDKMessage {
    return {
        type: message.type,
        message: message.message,
        uuid: message.uuid,
        session_id: message.session_id,
        parent_tool_use_id: message.parent_tool_use_id,
    } as unknown as SDKMessage;
}

function toCommandInfo(command: SlashCommand): SlashCommandInfo {
    return { name: command.name, description: command.description, argumentHint: command.argumentHint };
}

/** Écart minimal entre deux lectures de la conso du compte (sauf demande explicite). */
const ACCOUNT_MIN_INTERVAL_MS = 60_000;
/** Lecture périodique, même sans onglet actif, pour que la jauge et les resets restent à jour. */
const ACCOUNT_POLL_MS = 5 * 60_000;

/**
 * Gère les sessions Claude vivantes : une par onglet ouvert. Les messages du SDK sont diffusés
 * par événements ; l'état de l'onglet est persisté dans la base.
 */
export class SessionManager extends EventEmitter<ManagerEvents> {
    private readonly live = new Map<number, Live>();
    /** Ouvertures en cours (la lecture du profil précède le démarrage du CLI). */
    private readonly opening = new Map<number, Promise<Run>>();
    private account: AccountUsage | undefined;
    private accountRead: Promise<void> | undefined;
    private accountTimer: NodeJS.Timeout | undefined;

    /** Dernière conso du compte connue (envoyée à chaque client qui se connecte). */
    get accountUsage(): AccountUsage | undefined {
        return this.account;
    }

    /** Lit la conso du compte maintenant puis toutes les 5 min. */
    startAccountPolling(): void {
        void this.refreshAccount();
        this.accountTimer ??= setInterval(() => void this.refreshAccount(), ACCOUNT_POLL_MS);
        this.accountTimer.unref();
    }

    /**
     * Relit la conso du compte (5 h, 7 j, par modèle, dates de reset), via une session ouverte ou à
     * défaut une session sonde. Une lecture déjà en cours est partagée ; sans `force`, au plus une par minute.
     */
    refreshAccount(force = false): Promise<void> {
        if (this.accountRead) return this.accountRead;
        if (!force && this.account && !this.account.error && Date.now() - new Date(this.account.at).getTime() < ACCOUNT_MIN_INTERVAL_MS) return Promise.resolve();
        this.accountRead = (async () => {
            const live = [...this.live.values()][0];
            let account: AccountUsage;
            try {
                account = live ? await readUsage(live.q).catch(() => probeUsage()) : await probeUsage();
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                account = { ...(this.account ?? { subscription: null, available: false, windows: [] }), at: new Date().toISOString(), error: message };
            }
            this.account = account;
            this.emit('account', account);
        })().finally(() => {
            this.accountRead = undefined;
        });
        return this.accountRead;
    }

    isLive(runId: number): boolean {
        return this.live.has(runId);
    }

    /** Rediffuse un onglet modifié en base par quelqu'un d'autre (install terminée, PR trouvée…). */
    notifyRun(runId: number): void {
        const run = getRun(runId);
        if (!run) return;
        const live = this.live.get(runId);
        if (live) live.run = run;
        this.emit('run', run);
    }

    /** Onglets dont un message est en cours de modification (voir `editMessage`). */
    private readonly editing = new Set<number>();

    /** Démarre la session d'un onglet (nouvelle, ou reprise de `run.sessionId`). Sans effet si déjà vivante. */
    open(runId: number): Promise<Run> {
        const existing = this.live.get(runId);
        if (existing) return Promise.resolve(existing.run);
        let opening = this.opening.get(runId);
        if (!opening) {
            opening = this.start(runId).finally(() => this.opening.delete(runId));
            this.opening.set(runId, opening);
        }
        return opening;
    }

    private async start(runId: number): Promise<Run> {
        const run = getRun(runId);
        if (!run) throw new Error(`tab ${runId} not found`);
        const onlyMcp = await sessionMcp(run);
        const appMcp = appMcpServer(run);

        const queue = new PromptQueue();
        const live: Live = { run, q: undefined as unknown as Query, queue, messages: [], asks: new Map(), commands: [], models: [] };
        // Noms des serveurs MCP de la session, lus une fois (garde-fou d'environnement d'une investigation).
        let servers: Promise<string[]> | undefined;
        const mcpServers = (): Promise<string[]> => (servers ??= live.q.mcpServerStatus().then((list) => list.map((s) => s.name)));
        const intent = intentInstructions(run);
        const hooks = intentHooks(run, mcpServers) ?? {};
        if (run.type === 'chat') hooks.PostToolUse = [...(hooks.PostToolUse ?? []), this.issueLinkHook(live)];
        if (run.type === 'spec') hooks.PreToolUse = [...(hooks.PreToolUse ?? []), specDraftHook(() => live.messages)];
        live.q = query({
            prompt: queue,
            options: sessionOptions({
                cwd: run.cwd,
                resume: run.sessionId ?? undefined,
                permissionMode: run.permissionMode ?? undefined,
                model: run.model ?? DEFAULT_MODEL,
                effort: run.effort ?? DEFAULT_EFFORT,
                onlyMcp,
                appMcp: appMcp ? { [APP_MCP]: appMcp } : undefined,
                includePartialMessages: true,
                canUseTool: (tool, input, options) => this.decidePermission(live, tool, input, options),
                appendSystemPrompt: [artifactInstructions(run.id), CONTEXT_HINTS, ...(intent ? [intent] : []), ...(run.type === 'spec' ? [SPEC_INSTRUCTIONS] : [])].join('\n\n'),
                // Onglet spec : la spec et le découpage vivent dans les données de l'app, hors du dépôt.
                additionalDirectories: run.type === 'spec' ? [join(DATA_DIR, 'specs')] : undefined,
                hooks,
            }),
        });
        this.live.set(runId, live);
        // Le CLI accepte un prompt dès maintenant ; le message `init` n'arrive qu'avec le premier tour.
        // Rouvrir un onglet archivé le ramène dans la barre d'onglets.
        this.patch(live, { state: 'idle', lastError: null, archived: false });

        // Commandes slash, modèles et compte sont connus dès le démarrage du CLI.
        void live.q
            .initializationResult()
            .then((init) => {
                live.commands = init.commands.map(toCommandInfo);
                live.models = init.models.map((m) => ({
                    value: m.value,
                    displayName: m.displayName,
                    description: m.description,
                    ...(m.supportsEffort && m.supportedEffortLevels?.length ? { efforts: m.supportedEffortLevels } : {}),
                }));
                this.emit('commands', runId, live.commands);
                this.emit('models', runId, live.models);
                void this.refreshUsage(live);
            })
            .catch(() => undefined);

        if (run.sessionId) {
            try {
                const history = await getSessionMessages(run.sessionId, { dir: run.cwd });
                live.messages.push(...history.map(fromHistory));
                // Chat qui a créé une issue avant d'être lié (avant la détection, ou session reprise).
                const repo = run.type === 'chat' && run.issueNumber === null && run.repoId !== null ? getRepo(run.repoId) : undefined;
                const created = repo ? createdIssueInHistory(repo, history) : undefined;
                if (created !== undefined) this.patch(live, { issueNumber: created });
            } catch (error) {
                this.emit('error', runId, `unreadable history: ${String(error)}`);
            }
            // Session reprise, ou chat ouvert avant que l'app reprenne les titres générés.
            void this.adoptAiTitle(live, false);
        }
        void this.pump(live);
        return live.run;
    }

    async prompt(runId: number, text: string, images: ImageAttachment[] = []): Promise<void> {
        const live = this.live.get(runId) ?? (await this.open(runId).then(() => this.live.get(runId)));
        if (!live) throw new Error(`tab ${runId} not found`);
        // `/mcp` : l'app affiche l'état des serveurs dans une fenêtre, rien n'entre dans la conversation.
        if (text.trim() === '/mcp' && images.length === 0) {
            await this.mcp(runId, 'status');
            return;
        }
        // `/clear` : nouvelle conversation dans le même onglet (le transcript précédent reste sur le disque).
        if (text.trim() === '/clear' && images.length === 0) {
            await this.reset(runId);
            return;
        }
        const message = live.queue.push(text, images);
        // Le CLI ne renvoie pas nos propres prompts : on les garde pour l'affichage et le rejeu.
        const echo = { ...message, session_id: live.run.sessionId ?? '' } as SDKMessage;
        this.remember(live, echo);
        this.emit('sdk', runId, echo);
        // Le premier message fait passer l'élément de l'accueil lié à l'onglet « en cours ».
        this.patch(live, { state: 'running', ...(live.run.firstPromptAt ? {} : { firstPromptAt: new Date().toISOString() }) });
    }

    /**
     * Envoie un prompt et attend la fin du tour : son texte final. Échoue si le tour se termine en
     * erreur, si la session se ferme avant, ou au bout de `timeoutMs`.
     */
    async runTurn(runId: number, text: string, timeoutMs = 15 * 60_000): Promise<string> {
        let cleanup = (): void => undefined;
        const done = new Promise<string>((resolve, reject) => {
            const onSdk = (id: number, message: SDKMessage): void => {
                if (id !== runId || message.type !== 'result') return;
                cleanup();
                if (message.subtype === 'success' && !message.is_error) resolve(message.result);
                else reject(new Error(message.subtype === 'success' ? message.result : `turn ended early (${message.subtype})`));
            };
            const onRun = (run: Run): void => {
                if (run.id !== runId || (run.state !== 'closed' && run.state !== 'error')) return;
                cleanup();
                reject(new Error(run.lastError ?? 'the session closed before the end of the turn'));
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error('the turn took too long'));
            }, timeoutMs);
            cleanup = () => {
                clearTimeout(timer);
                this.off('sdk', onSdk);
                this.off('run', onRun);
            };
            this.on('sdk', onSdk);
            this.on('run', onRun);
        });
        try {
            await this.prompt(runId, text);
        } catch (error) {
            cleanup();
            throw error;
        }
        return done;
    }

    async interrupt(runId: number): Promise<void> {
        const live = this.live.get(runId);
        if (!live) return;
        await live.q.interrupt();
    }

    /** Fichiers d'instructions que la session a chargés (CLAUDE.md, mémoire), ou rien sans session ouverte. */
    async loadedMemoryFiles(runId: number): Promise<Array<{ path: string; tokens: number }>> {
        const live = this.live.get(runId);
        if (!live) return [];
        try {
            const context = await live.q.getContextUsage({ detail: 'summary' });
            return context.memoryFiles.map((f) => ({ path: f.path, tokens: f.tokens }));
        } catch {
            return live.usage?.context?.memoryFiles ?? [];
        }
    }

    /** État des serveurs MCP de la session, après une action éventuelle (reconnexion, activation). */
    async mcp(runId: number, action: McpAction, server?: string): Promise<void> {
        const live = this.live.get(runId);
        if (!live) throw new Error(`tab ${runId} has no session`);
        let lastAction: McpStatus['lastAction'];
        if (action !== 'status' && server) {
            try {
                if (action === 'reconnect') await live.q.reconnectMcpServer(server);
                else await live.q.toggleMcpServer(server, action === 'enable');
                lastAction = { action, server, ok: true };
            } catch (error) {
                lastAction = { action, server, ok: false, error: error instanceof Error ? error.message : String(error) };
            }
        }
        let servers: Awaited<ReturnType<typeof live.q.mcpServerStatus>>;
        try {
            servers = await live.q.mcpServerStatus();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.emit('error', runId, `MCP: ${message}`);
            // Après une action, la fenêtre attend une réponse : on l'envoie sans liste (le client garde la précédente).
            if (!lastAction) return;
            servers = [];
        }
        const status: McpStatus = {
            runId,
            at: new Date().toISOString(),
            ...(lastAction ? { lastAction } : {}),
            servers: servers.map((s): McpServerInfo => {
                const config = (s.config ?? {}) as { type?: string; url?: string; command?: string; args?: string[] };
                const transport = config.type ?? (config.url ? 'http' : config.command ? 'stdio' : undefined);
                const target = config.url ?? (config.command ? [config.command, ...(config.args ?? [])].join(' ') : undefined);
                return {
                    name: s.name,
                    status: s.status,
                    ...(s.scope ? { scope: s.scope } : {}),
                    ...(s.source ? { source: s.source } : {}),
                    ...(s.serverInfo?.version ? { version: s.serverInfo.version } : {}),
                    ...(transport ? { transport } : {}),
                    ...(target ? { target } : {}),
                    ...(s.error ? { error: s.error } : {}),
                    tools: (s.tools ?? []).map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}) })),
                };
            }),
        };
        this.emit('mcp', status);
    }

    /**
     * Répond à une question de Claude, à un plan ou à une demande de permission. `false` : elle était
     * déjà réglée (auto-approuvée juste avant le clic, répondue dans une autre fenêtre, tour interrompu).
     */
    answer(runId: number, requestId: string, params: AnswerParams): boolean {
        const live = this.live.get(runId);
        const pending = live?.asks.get(requestId);
        if (!live || !pending) return false;
        if (params.allow) {
            const result: PermissionResult = { behavior: 'allow', updatedInput: params.updatedInput ?? pending.ask.input };
            // Un plan validé enchaîne sur l'implémentation : on sort du plan mode pour la session.
            if (pending.ask.tool === 'ExitPlanMode') result.updatedPermissions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
            else if (params.remember && pending.suggestions?.length) result.updatedPermissions = pending.suggestions;
            this.settle(live, pending, result);
        } else {
            this.settle(live, pending, { behavior: 'deny', message: params.message ?? 'Denied by the user.' });
        }
        return true;
    }

    /**
     * Suspend l'auto-approbation d'une demande : elle attend désormais une réponse, comme si
     * l'auto-approbation était désactivée.
     */
    hold(runId: number, requestId: string): void {
        const live = this.live.get(runId);
        const pending = live?.asks.get(requestId);
        if (!live || !pending || !pending.ask.autoAt) return;
        this.toManual(live, pending);
    }

    approvalSettings(): ApprovalSettings {
        return approvalSettings();
    }

    /** Change les réglages d'auto-approbation ; désactivée, les demandes en cours attendent un clic. */
    setApproval(settings: Partial<ApprovalSettings>): ApprovalSettings {
        const saved = saveApprovalSettings(settings);
        for (const live of this.live.values()) if (!this.autoApproves(live)) this.holdAll(live);
        this.emit('approval', saved);
        return saved;
    }

    /** Auto-approbation propre à un onglet (`null` : suit le réglage global). */
    setRunApproval(runId: number, auto: boolean | null): void {
        const live = this.live.get(runId);
        if (!live) {
            const run = updateRun(runId, { autoApprove: auto });
            if (run) this.emit('run', run);
            return;
        }
        this.patch(live, { autoApprove: auto });
        if (!this.autoApproves(live)) this.holdAll(live);
    }

    private autoApproves(live: Live): boolean {
        return live.run.autoApprove ?? approvalSettings().auto;
    }

    private holdAll(live: Live): void {
        for (const pending of live.asks.values()) if (pending.ask.autoAt) this.toManual(live, pending);
    }

    /** Demandes en attente de tous les onglets ouverts (pour une page qui se connecte). */
    pendingAsks(): AskRequest[] {
        const asks: AskRequest[] = [];
        for (const live of this.live.values()) for (const pending of live.asks.values()) asks.push(pending.ask);
        return asks;
    }

    async setPermissionMode(runId: number, mode: PermissionMode): Promise<void> {
        const live = this.live.get(runId);
        if (!live) {
            updateRun(runId, { permissionMode: mode });
            const run = getRun(runId);
            if (run) this.emit('run', run);
            return;
        }
        await live.q.setPermissionMode(mode);
        this.patch(live, { permissionMode: mode });
    }

    async setModel(runId: number, model: string): Promise<void> {
        const live = this.live.get(runId);
        if (!live) {
            updateRun(runId, { model });
            const run = getRun(runId);
            if (run) this.emit('run', run);
            return;
        }
        await live.q.setModel(model);
        this.patch(live, { model });
    }

    /**
     * Effort de la session : appliqué tout de suite à une session ouverte (tours suivants), retenu
     * pour l'onglet dans tous les cas.
     */
    async setEffort(runId: number, effort: EffortLevel): Promise<void> {
        const live = this.live.get(runId);
        if (!live) {
            updateRun(runId, { effort });
            const run = getRun(runId);
            if (run) this.emit('run', run);
            return;
        }
        await live.q.applyFlagSettings({ effortLevel: effort });
        this.patch(live, { effort });
    }

    /**
     * Nouvelle conversation dans le même onglet (comme `/clear`) : la session est fermée, l'onglet
     * oublie son identifiant de session et en démarre une neuve, avec les mêmes réglages.
     */
    async reset(runId: number): Promise<Run> {
        const live = this.live.get(runId);
        if (live && live.run.state === 'running') throw new Error('Claude is still working: interrupt the turn before starting over.');
        this.close(runId);
        updateRun(runId, { sessionId: null, costUsd: 0, lastError: null });
        const run = await this.open(runId);
        this.emit('reset', runId);
        return run;
    }

    /**
     * Modifie un message déjà envoyé : la conversation repart de ce point. Le début est copié dans une
     * nouvelle session, l'ancienne reste sur le disque. Les fichiers, commits et commandes ne sont pas annulés.
     */
    async editMessage(runId: number, uuid: string, text: string): Promise<Run> {
        const run = getRun(runId);
        if (!run?.sessionId) throw new Error('this tab has no conversation to edit');
        if (this.editing.has(runId)) throw new Error('a message is already being edited in this tab');
        const checkIdle = (): void => {
            const state = this.live.get(runId)?.run.state;
            if (state === 'running' || state === 'waiting' || state === 'starting') throw new Error('Claude is still working: interrupt the turn before editing a message.');
        };
        this.editing.add(runId);
        try {
            checkIdle();
            const history = await getSessionMessages(run.sessionId, { dir: run.cwd });
            const index = history.findIndex((message) => message.uuid === uuid && message.type === 'user' && message.parent_tool_use_id === null);
            // Absent de la chaîne : avant un /compact, ou glissé dans un tour déjà en cours.
            if (index < 0) throw new Error('this message cannot be edited: it was sent before a compaction, or while Claude was already working');
            const images = imagesOf(history[index]!);
            if (!text.trim() && images.length === 0) throw new Error('the message is empty');
            const previous = history[index - 1];
            const sessionId = previous ? (await forkSession(run.sessionId, { dir: run.cwd, upToMessageId: previous.uuid, title: run.title })).sessionId : null;
            // Un message a pu partir pendant la copie.
            checkIdle();
            this.close(runId);
            updateRun(runId, { sessionId, lastError: null });
            await this.open(runId);
            this.emit('reset', runId);
            await this.prompt(runId, text, images);
            return getRun(runId)!;
        } finally {
            this.editing.delete(runId);
        }
    }

    /** Ferme la session Claude d'un onglet (le transcript reste reprenable). */
    close(runId: number): void {
        const live = this.live.get(runId);
        if (!live) return;
        this.live.delete(runId);
        live.queue.close();
        for (const pending of live.asks.values()) {
            clearTimeout(pending.timer);
            pending.resolve({ behavior: 'deny', message: 'Session closed.' });
        }
        live.asks.clear();
        try {
            live.q.close();
        } catch {
            // déjà terminée
        }
        this.patch(live, { state: 'closed' });
    }

    closeAll(): void {
        for (const runId of [...this.live.keys()]) this.close(runId);
    }

    /** Tout ce qu'il faut pour réafficher un onglet : messages, questions en attente, commandes, modèles, conso. */
    replay(runId: number): { messages: SDKMessage[]; asks: AskRequest[]; commands: SlashCommandInfo[]; models: ModelChoice[]; usage?: UsageInfo } {
        const live = this.live.get(runId);
        if (!live) return { messages: [], asks: [], commands: [], models: [] };
        return {
            messages: live.messages,
            asks: [...live.asks.values()].map((p) => p.ask),
            commands: live.commands,
            models: live.models,
            ...(live.usage ? { usage: live.usage } : {}),
        };
    }

    // -----------------------------------------------------------------------------------------

    /**
     * Le SDK ne passe ici que ce que les règles et le mode de permission n'ont pas déjà réglé. Les
     * questions et les plans attendent toujours l'utilisateur ; les demandes de permission sont
     * approuvées après un délai aléatoire si l'auto-approbation est active, sinon elles attendent
     * un clic (l'onglet passe alors « en attente », ce qui déclenche les notifications).
     */
    private decidePermission(live: Live, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
        const ask: AskRequest = { id: randomUUID(), runId: live.run.id, tool, input, createdAt: new Date().toISOString() };
        const pending: PendingAsk = { ask, resolve: () => undefined };
        if (!ASK_TOOLS.has(tool)) {
            const cwd = live.run.worktree ?? live.run.cwd;
            const context = lastWords(live.messages);
            ask.permission = {
                cwd,
                ...(context ? { context } : {}),
                ...(options.title ? { title: options.title } : {}),
                ...(options.displayName ? { displayName: options.displayName } : {}),
                ...(options.description ? { description: options.description } : {}),
                ...(options.decisionReason ? { reason: options.decisionReason } : {}),
                ...(options.blockedPath ? { blockedPath: options.blockedPath } : {}),
                canRemember: (options.suggestions?.length ?? 0) > 0,
            };
            if (options.suggestions?.length) pending.suggestions = options.suggestions;
            if (this.autoApproves(live)) {
                const at = planAutoApproval();
                ask.autoAt = new Date(at).toISOString();
                pending.timer = setTimeout(() => {
                    if (live.asks.get(ask.id) === pending) this.settle(live, pending, { behavior: 'allow', updatedInput: input }, true);
                }, at - Date.now());
            }
        }
        return new Promise((resolve) => {
            pending.resolve = resolve;
            live.asks.set(ask.id, pending);
            // Tour interrompu : la demande n'a plus d'objet.
            options.signal.addEventListener(
                'abort',
                () => {
                    if (live.asks.get(ask.id) === pending) this.settle(live, pending, { behavior: 'deny', message: INTERRUPTED });
                },
                { once: true },
            );
            // La demande d'abord, l'état ensuite : quand l'onglet passe « en attente », la page sait déjà pourquoi.
            this.emit('ask', ask);
            if (!ask.autoAt) this.patch(live, { state: 'waiting' });
        });
    }

    /** Règle une demande en attente et, s'il n'en reste aucune qui attend l'utilisateur, relance l'onglet. */
    private settle(live: Live, pending: PendingAsk, result: PermissionResult, auto = false): void {
        clearTimeout(pending.timer);
        live.asks.delete(pending.ask.id);
        pending.resolve(result);
        this.emit('askResolved', live.run.id, pending.ask.id);
        const waitsForUser = [...live.asks.values()].some((p) => !p.ask.autoAt);
        if (!waitsForUser && live.run.state === 'waiting' && this.live.get(live.run.id) === live) this.patch(live, { state: 'running' });
    }

    private toManual(live: Live, pending: PendingAsk): void {
        clearTimeout(pending.timer);
        delete pending.timer;
        const { autoAt: _, ...ask } = pending.ask;
        pending.ask = ask;
        this.emit('ask', ask);
        if (live.run.state !== 'waiting') this.patch(live, { state: 'waiting' });
    }

    /**
     * Chat qui crée une issue dans son dépôt (`gh issue create`, MCP GitHub) : l'onglet est lié à
     * cette issue, ce qui permet ensuite de l'implémenter sur place. Seulement la première.
     */
    private issueLinkHook(live: Live): HookCallbackMatcher {
        return {
            hooks: [
                async (input) => {
                    if (input.hook_event_name !== 'PostToolUse') return {};
                    const run = live.run;
                    if (run.type !== 'chat' || run.issueNumber !== null || run.repoId === null) return {};
                    const repo = getRepo(run.repoId);
                    const number = repo ? createdIssue(repo, input.tool_name, input.tool_input, input.tool_response) : undefined;
                    if (number !== undefined && this.live.get(run.id) === live) this.patch(live, { issueNumber: number });
                    return {};
                },
            ],
        };
    }

    private remember(live: Live, message: SDKMessage): void {
        if (message.type === 'stream_event') return;
        live.messages.push(message);
        if (live.messages.length > BUFFER_LIMIT) live.messages.splice(0, live.messages.length - BUFFER_LIMIT);
    }

    /** Contexte utilisé par la session après chaque tour ; la conso du compte est relue à part. */
    private async refreshUsage(live: Live): Promise<void> {
        const usage: UsageInfo = { runId: live.run.id, at: new Date().toISOString() };
        try {
            const context = await live.q.getContextUsage({ detail: 'summary' });
            const parts = context.categories
                .filter((c) => c.kind === 'used' && c.tokens > 0)
                .map((c) => ({ id: c.id ?? c.name, name: c.name, tokens: c.tokens }))
                .sort((a, b) => b.tokens - a.tokens);
            usage.context = {
                tokens: context.totalTokens,
                max: context.maxTokens,
                percent: context.percentage,
                parts,
                memoryFiles: context.memoryFiles.map((f) => ({ path: f.path, tokens: f.tokens })),
                ...(context.isAutoCompactEnabled && context.autoCompactThreshold ? { autoCompactAt: context.autoCompactThreshold } : {}),
            };
        } catch {
            // session déjà fermée, ou CLI trop ancien
        }
        if (this.live.get(live.run.id) !== live) return;
        live.usage = usage;
        this.emit('usage', usage);
    }

    private async pump(live: Live): Promise<void> {
        const runId = live.run.id;
        try {
            for await (const message of live.q) {
                this.remember(live, message);
                this.emit('sdk', runId, message);
                // Un tour peut démarrer sans prompt de notre part : Claude reprend la main quand un
                // sous-agent (ou une commande) lancé en arrière-plan termine.
                if ((message.type === 'assistant' || message.type === 'stream_event') && message.parent_tool_use_id === null && live.run.state === 'idle') {
                    this.patch(live, { state: 'running' });
                }
                if (message.type === 'system' && message.subtype === 'init') {
                    this.patch(live, { sessionId: message.session_id, model: message.model, permissionMode: message.permissionMode });
                } else if (message.type === 'system' && message.subtype === 'status' && message.permissionMode) {
                    this.patch(live, { permissionMode: message.permissionMode });
                } else if (message.type === 'result') {
                    this.patch(live, { state: 'idle', costUsd: message.total_cost_usd });
                    void this.adoptAiTitle(live);
                    void this.refreshUsage(live);
                    void this.refreshAccount();
                } else if (message.type === 'rate_limit_event') {
                    // Une fenêtre a changé d'état (seuil franchi, limite atteinte) : on relit tout.
                    void this.refreshAccount(true);
                }
            }
            if (this.live.get(runId) === live) {
                this.live.delete(runId);
                this.patch(live, { state: 'closed' });
            }
        } catch (error) {
            if (this.live.get(runId) === live) this.live.delete(runId);
            this.patch(live, { state: 'error', lastError: String(error) });
            this.emit('error', runId, String(error));
        }
    }

    /**
     * Reprend le titre que Claude Code a généré pour la session (voir title.ts), si l'onglet porte
     * encore son titre par défaut. Le titre s'écrit en parallèle du premier tour : s'il manque à la
     * fin du tour, on regarde une seconde fois un peu plus tard.
     */
    private async adoptAiTitle(live: Live, retry = true): Promise<void> {
        if (!wantsAiTitle(live.run) || !live.run.sessionId) return;
        const title = await readAiTitle(live.run.sessionId, live.run.cwd);
        if (this.live.get(live.run.id) !== live || !wantsAiTitle(live.run)) return;
        if (title) this.patch(live, { title });
        else if (retry) setTimeout(() => void this.adoptAiTitle(live, false), 8_000);
    }

    private patch(live: Live, patch: Partial<Run>): void {
        const run = updateRun(live.run.id, patch);
        if (!run) return;
        live.run = run;
        this.emit('run', run);
    }
}

export const sessions = new SessionManager();
