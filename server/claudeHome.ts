import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** Dossier de configuration de Claude Code (transcripts, mémoire, réglages). */
export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

/** Dossier de projet de Claude Code pour un chemin : `/a/b_c.d` → `-a-b-c-d`. */
export const projectSlug = (path: string): string => resolve(path).replace(/[^a-zA-Z0-9]/g, '-');
