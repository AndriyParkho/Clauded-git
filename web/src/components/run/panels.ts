import type { Panel } from '../../store';
import type { IconName } from '../Icon';
import type { Run } from '../../../../shared/protocol';

/**
 * Panneaux d'un onglet de dépôt (voir RepoRunView), pour la palette ⌘K. Un onglet de PR montre son
 * diff avec les brouillons de review ; les autres, le diff de la branche. Module à part : la palette
 * ne doit pas charger la vue (chargée à la première ouverture d'un tel onglet).
 */
export function repoRunPanels(run: Run): Array<{ panel: Panel; label: string; icon: IconName; keywords?: string }> {
    return [
        run.type === 'pr'
            ? { panel: 'review', label: 'Show the diff and review drafts', icon: 'code', keywords: 'review comments changes' }
            : { panel: 'diff', label: 'Show the diff', icon: 'code', keywords: 'changes' },
        ...(run.issueNumber !== null ? [{ panel: 'issue' as const, label: `Show issue #${run.issueNumber}`, icon: 'issue' as const }] : []),
        { panel: 'pr', label: 'Show the branch and the PR', icon: 'pr', keywords: 'pull request checks comments description' },
        { panel: 'jobs', label: 'Show command logs', icon: 'terminal', keywords: 'jobs output' },
    ];
}
