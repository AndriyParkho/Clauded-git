import type { ReactElement } from 'react';
import { api } from '../../api';
import { useStore } from '../../store';
import { Modal } from '../Modal';
import { withProgress } from '../Progress';
import type { ExistingBranch } from '../../../../shared/protocol';

const SOURCES: Record<ExistingBranch['source'], string> = { worktree: 'worktree already checked out', linked: 'branch linked on GitHub', pr: 'PR branch', remote: 'remote branch named after the issue number' };

/** Ce qu'il y a sur la branche : commits, dernier commit, modifications locales, PR. */
export function ExistingBranchInfo({ branch }: { branch: ExistingBranch }): ReactElement {
    const facts = [
        branch.commits !== null ? `${branch.commits} commit${branch.commits !== 1 ? 's' : ''}` : null,
        branch.uncommitted > 0 ? `${branch.uncommitted} uncommitted changed file${branch.uncommitted !== 1 ? 's' : ''}` : null,
        branch.pr ? `PR #${branch.pr.number}${branch.pr.isDraft ? ' (draft)' : ''}` : null,
    ].filter(Boolean);
    return (
        <span className="existing-branch">
            <span className="mono">{branch.branch}</span>
            <span className="muted">
                {' '}
                · {SOURCES[branch.source]}
                {facts.length > 0 && ` · ${facts.join(', ')}`}
                {branch.lastCommit && ` · last: ${branch.lastCommit}`}
            </span>
        </span>
    );
}

/** Ouvre un onglet sur la branche (sans consigne), la question de point d'étape dans la saisie. */
export async function openBranchChat(repoId: number, number: number): Promise<void> {
    const { run, draft } = await withProgress(`Chat on the branch of issue #${number}`, (opId) => api.branchChat(repoId, number, opId), { keys: [`branch-chat:${repoId}:${number}`] });
    const store = useStore.getState();
    store.upsertRun(run);
    store.setDraft(run.id, draft);
    store.setActive(run.id);
}

interface Props {
    number: number;
    branch: ExistingBranch;
    onChat: () => void;
    onImplement: () => void;
    onClose: () => void;
}

/** Avant d'implémenter une issue qui a déjà une branche travaillée : on en discute, ou on reprend dessus. */
export function ExistingBranchDialog({ number, branch, onChat, onImplement, onClose }: Props): ReactElement {
    return (
        <Modal className="batch-modal" onClose={onClose}>
            <div className="batch-head">
                <strong>#{number} already has a branch</strong>
                <span className="spacer" />
                <button className="small" onClick={onClose} title="Close">
                    ×
                </button>
            </div>
            <div>
                <ExistingBranchInfo branch={branch} />
            </div>
            <p className="muted batch-intro">
                Work has already been done on this branch. Open a chat in its worktree to take stock instead (Claude looks at the commits, the diff and the PR without changing anything), or restart the implementation: it
                picks up from what exists.
            </p>
            <div className="batch-actions">
                <span className="spacer" />
                <button onClick={onClose}>Cancel</button>
                <button onClick={onImplement} title="Implementation session on the existing branch, starting from the work already done">
                    Resume the implementation
                </button>
                <button className="primary" onClick={onChat}>
                    Open a chat on the branch
                </button>
            </div>
        </Modal>
    );
}
