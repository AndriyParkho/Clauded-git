import { exec } from './exec.js';
import { forgetIssue, graphql, repoSlug } from './github.js';
import type { Profile } from './profiles.js';
import type { IssueDetail, Repo } from '../shared/protocol.js';

/**
 * Suivi des issues dans leur GitHub Project : à l'implémentation, l'issue m'est assignée et passe au
 * Status « Doing » (sa parente aussi) ; une spec découpée met sa parente à « Ready ». Les noms viennent
 * du profil du dépôt (`doingStatuses`, `readyStatuses`) et sont cherchés parmi les options du champ
 * « Status » de chaque projet de l'issue, sans emoji ni casse (`🏗 Doing` = `Doing`). Rien ne bloque
 * le travail : un projet sans ce Status, une issue hors projet ou un token sans le scope `project`
 * donnent seulement une remarque dans le loader.
 */

const statusKey = (name: string): string =>
    name
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();

interface StatusField {
    id: string;
    options: Array<{ id: string; name: string }>;
}

interface ProjectRef {
    id: string;
    title: string;
    closed?: boolean;
    field: StatusField | null;
}

interface IssueProjects {
    repository: {
        issue: {
            id: string;
            projectItems: { nodes: Array<{ id: string; project: ProjectRef; fieldValueByName: { name: string } | null }> };
        };
        projectsV2: { nodes: ProjectRef[] };
    };
}

const PROJECT_FIELDS = `id title closed field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } }`;

/** Option du champ voulue : le premier nom du profil présent dans le projet. */
function pickOption(field: StatusField, wanted: string[]): { id: string; name: string; index: number } | undefined {
    for (const name of wanted) {
        const index = field.options.findIndex((o) => statusKey(o.name) === statusKey(name));
        const option = field.options[index];
        if (option) return { ...option, index };
    }
    return undefined;
}

function scopeHint(error: unknown): string {
    const text = String(error);
    return /scope|permission|resource not accessible|insufficient/i.test(text) ? `${text.slice(0, 160)} (the gh token needs the "project" scope: gh auth refresh -s project)` : text.slice(0, 200);
}

/**
 * Met l'issue au Status voulu dans chacun de ses projets. `forwardOnly` : seulement si elle est avant
 * dans l'ordre des colonnes (une issue en Review ne revient pas en Doing). `addToProject` : une issue
 * hors de tout projet y est ajoutée quand le dépôt est lié à un seul projet ouvert. Rend des remarques.
 */
export async function setIssueStatus(repo: Repo, number: number, wanted: string[], options: { forwardOnly: boolean; addToProject?: boolean }): Promise<string[]> {
    if (!repo.owner || !repo.name || wanted.length === 0) return [];
    const notes: string[] = [];
    let data: IssueProjects;
    try {
        data = await graphql<IssueProjects>(
            `query($owner: String!, $name: String!, $number: Int!) {
                repository(owner: $owner, name: $name) {
                    issue(number: $number) {
                        id
                        projectItems(first: 10) { nodes { id project { ${PROJECT_FIELDS} } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } }
                    }
                    projectsV2(first: 10) { nodes { ${PROJECT_FIELDS} } }
                }
            }`,
            { owner: repo.owner, name: repo.name, number },
        );
    } catch (error) {
        return [`#${number}: projects not readable, ${scopeHint(error)}`];
    }
    const issue = data.repository.issue;
    let items = issue.projectItems.nodes.map((n) => ({ itemId: n.id, project: n.project, current: n.fieldValueByName?.name ?? null }));

    if (items.length === 0 && options.addToProject) {
        const open = data.repository.projectsV2.nodes.filter((p) => !p.closed && p.field);
        const only = open.length === 1 ? open[0] : undefined;
        if (!only) return open.length === 0 ? [] : [`#${number}: not in a project and the repository has ${open.length}, status not set`];
        try {
            const added = await graphql<{ addProjectV2ItemById: { item: { id: string } } }>(
                `mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`,
                { project: only.id, content: issue.id },
            );
            items = [{ itemId: added.addProjectV2ItemById.item.id, project: only, current: null }];
            notes.push(`#${number} added to the project ${only.title}`);
        } catch (error) {
            return [`#${number}: not added to ${only.title}, ${scopeHint(error)}`];
        }
    }

    for (const item of items) {
        const field = item.project.field;
        if (!field) continue;
        const target = pickOption(field, wanted);
        if (!target) {
            notes.push(`#${number}: no "${wanted[0]}" status in ${item.project.title}`);
            continue;
        }
        const currentIndex = item.current === null ? -1 : field.options.findIndex((o) => o.name === item.current);
        if (currentIndex === target.index) continue;
        if (options.forwardOnly && currentIndex > target.index) continue;
        try {
            await graphql(
                `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
                    updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
                }`,
                { project: item.project.id, item: item.itemId, field: field.id, option: target.id },
            );
            notes.push(`#${number} → ${target.name} (${item.project.title})`);
        } catch (error) {
            notes.push(`#${number}: status not changed in ${item.project.title}, ${scopeHint(error)}`);
        }
    }
    forgetIssue(repo, number);
    return notes;
}

/** M'assigne l'issue (sans effet si c'est déjà le cas). */
async function assignToMe(repo: Repo, number: number): Promise<string[]> {
    const result = await exec('gh', ['issue', 'edit', String(number), '--repo', repoSlug(repo), '--add-assignee', '@me'], { cwd: repo.path });
    if (result.code !== 0) return [`#${number}: not assigned, ${(result.stderr || result.stdout).trim().slice(0, 160)}`];
    forgetIssue(repo, number);
    return [];
}

/**
 * Début d'une implémentation : l'issue m'est assignée et passe à Doing ; sa parente (même dépôt) passe
 * aussi à Doing, sans être réassignée. Jamais en arrière, jamais d'erreur : des remarques.
 */
export async function markStarted(repo: Repo, issue: IssueDetail, profile: Profile): Promise<string[]> {
    const doing = profile.doingStatuses ?? DEFAULT_DOING;
    const [assigned, status, parent] = await Promise.all([
        assignToMe(repo, issue.number),
        setIssueStatus(repo, issue.number, doing, { forwardOnly: true }),
        issue.parent !== null ? setIssueStatus(repo, issue.parent, doing, { forwardOnly: true }) : Promise.resolve([]),
    ]);
    return [...assigned, ...status, ...parent];
}

export const DEFAULT_DOING = ['Doing', 'In progress'];
export const DEFAULT_READY = ['Ready', 'Todo'];
