import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';

/** Dossier de données de l'app (base SQLite, profils). */
export const DATA_DIR = process.env.CLAUDED_GIT_HOME ?? join(homedir(), '.clauded-git');
export const DB_PATH = join(DATA_DIR, 'clauded-git.db');
export const HOST = '127.0.0.1';
export const PORT = Number(process.env.PORT ?? 4747);
/** Implémentations où Claude travaille en même temps, au plus (les lots attendent une place). */
export const MAX_PARALLEL = Math.max(1, Number(process.env.CLAUDED_GIT_MAX_PARALLEL ?? 3) || 3);

/** Modèle léger qui classe les notes de l'accueil (`CLAUDED_GIT_HOME_MODEL`, Haiku par défaut). */
export const HOME_MODEL = process.env.CLAUDED_GIT_HOME_MODEL ?? 'haiku';
/** Small model of the English coach (`CLAUDED_GIT_ENGLISH_MODEL`, Haiku by default). */
export const ENGLISH_MODEL = process.env.CLAUDED_GIT_ENGLISH_MODEL ?? 'haiku';

const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/**
 * Effort des sessions dont l'onglet n'en a pas choisi (`CLAUDED_GIT_EFFORT`, `medium` par défaut) :
 * il passe avant le `effortLevel` des réglages Claude Code, souvent `high`.
 */
export const DEFAULT_EFFORT: EffortLevel = EFFORTS.find((e) => e === process.env.CLAUDED_GIT_EFFORT) ?? 'medium';

/** Modèle des onglets qui n'en ont pas choisi, à la place de celui des réglages Claude Code. */
export const DEFAULT_MODEL = process.env.CLAUDED_GIT_MODEL || 'claude-opus-5-6';
export const isEffort = (value: unknown): value is EffortLevel => EFFORTS.includes(value as EffortLevel);

mkdirSync(DATA_DIR, { recursive: true });
