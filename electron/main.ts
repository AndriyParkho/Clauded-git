import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, shell } from 'electron';

/**
 * Coquille Electron de Clauded GIT. Le serveur Fastify tourne dans un processus enfant (le binaire
 * d'Electron en mode Node, `ELECTRON_RUN_AS_NODE`), la fenêtre charge l'UI qu'il sert. Le code du
 * serveur et de l'UI est le même que pour la version web.
 *
 * - `ELECTRON_START_URL` (dev) : la fenêtre charge cette URL (Vite) et aucun serveur n'est lancé,
 *   `yarn electron:dev` lance le sien à côté avec `tsx watch`.
 * - Sinon : lance `server.mjs` (compilé à côté de ce fichier) sur `CLAUDED_GIT_PORT` (4757 par défaut).
 *   Un port fixe garde la même origine d'un lancement à l'autre, donc le localStorage de l'UI.
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const DEV_URL = process.env.ELECTRON_START_URL;
const PORT = Number(process.env.CLAUDED_GIT_PORT ?? 4757);

let server: ChildProcess | undefined;
let quitting = false;

/**
 * Une app lancée depuis le Finder hérite du PATH minimal de launchd (`/usr/bin:/bin:…`) : ni `git`
 * de Homebrew, ni `gh`, ni `claude`. On reprend celui du shell de connexion de l'utilisateur.
 */
async function loginShellPath(): Promise<string | undefined> {
    const shellBin = process.env.SHELL ?? '/bin/zsh';
    const marker = '__CLAUDED_PATH__';
    return new Promise((resolve) => {
        execFile(shellBin, ['-ilc', `printf '${marker}%s${marker}' "$PATH"`], { timeout: 10_000 }, (error, stdout) => {
            if (error) return resolve(undefined);
            const match = stdout.match(new RegExp(`${marker}(.*)${marker}`));
            resolve(match?.[1] || undefined);
        });
    });
}

function portFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const probe = createServer();
        probe.once('error', () => resolve(false));
        probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
}

/** Lance le serveur et résout quand il écoute (il écrit « Clauded GIT: http://… » à ce moment). */
async function startServer(): Promise<void> {
    if (!(await portFree(PORT))) {
        throw new Error(
            `Le port ${PORT} est déjà pris (une autre instance de Clauded GIT ?). Fermez-la, ou lancez l'app avec CLAUDED_GIT_PORT=<port>.`,
        );
    }
    const entry = join(here, 'server.mjs');
    if (!existsSync(entry)) throw new Error(`Serveur introuvable : ${entry}. Lancez d'abord \`npm run electron:compile\`.`);
    const path = (await loginShellPath()) ?? process.env.PATH;

    const child = spawn(process.execPath, [entry], {
        env: { ...process.env, ...(path ? { PATH: path } : {}), ELECTRON_RUN_AS_NODE: '1', PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    server = child;

    await new Promise<void>((resolve, reject) => {
        let output = '';
        const onData = (chunk: Buffer): void => {
            const text = chunk.toString();
            process.stdout.write(text);
            output = (output + text).slice(-4000);
            if (text.includes('Clauded GIT: http')) resolve();
        };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', (chunk: Buffer) => {
            process.stderr.write(chunk);
            output = (output + chunk.toString()).slice(-4000);
        });
        child.once('exit', (code) => {
            server = undefined;
            reject(new Error(`Le serveur s'est arrêté (code ${code}).\n\n${output.trim()}`));
        });
    });

    // Un arrêt du serveur après le démarrage laisse une fenêtre morte : on le signale et on quitte.
    child.removeAllListeners('exit');
    child.once('exit', (code) => {
        server = undefined;
        if (quitting) return;
        dialog.showErrorBox('Clauded GIT', `Le serveur s'est arrêté (code ${code}).`);
        app.quit();
    });
}

function createWindow(url: string): void {
    const win = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 900,
        minHeight: 600,
        title: 'Clauded GIT',
        backgroundColor: '#0F172A',
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    const origin = new URL(url).origin;
    // Liens externes, GitHub, artifacts ouverts « dans le navigateur » : navigateur du système.
    win.webContents.setWindowOpenHandler(({ url: target }) => {
        if (/^https?:/i.test(target)) void shell.openExternal(target);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, target) => {
        if (new URL(target).origin === origin) return;
        event.preventDefault();
        if (/^https?:/i.test(target)) void shell.openExternal(target);
    });
    // En dev, Vite peut démarrer après Electron : on réessaie jusqu'à ce qu'il réponde.
    if (DEV_URL) {
        win.webContents.on('did-fail-load', (_event, _code, _description, failedUrl, isMainFrame) => {
            if (isMainFrame && failedUrl.startsWith(origin)) setTimeout(() => void win.loadURL(url), 500);
        });
    }
    void win.loadURL(url);
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    let url = '';
    app.on('second-instance', () => {
        const [win] = BrowserWindow.getAllWindows();
        if (!win) return;
        if (win.isMinimized()) win.restore();
        win.focus();
    });

    app.whenReady()
        .then(async () => {
            if (DEV_URL) {
                url = DEV_URL;
            } else {
                await startServer();
                url = `http://127.0.0.1:${PORT}/`;
            }
            createWindow(url);
            app.on('activate', () => {
                if (BrowserWindow.getAllWindows().length === 0) createWindow(url);
            });
        })
        .catch((error: unknown) => {
            dialog.showErrorBox('Clauded GIT', error instanceof Error ? error.message : String(error));
            app.quit();
        });

    // Sur macOS, fermer la dernière fenêtre garde l'app (et les sessions en cours) en vie.
    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') app.quit();
    });

    app.on('before-quit', () => {
        quitting = true;
        server?.kill('SIGTERM');
    });
}
