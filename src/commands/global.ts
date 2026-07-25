// Global toolbar / multi-repo-visibility commands. These are not tied to a
// branch/tag tree node, so they register directly on the extension context.

import * as vscode from 'vscode';
import { RepoItem } from '../branchTreeProvider';
import type { RegisterCtx } from './context';
import { confirm, findRepoForFile, pickRepo, triggerRefresh, withProgress } from '../shared/ui';
import { runGit } from '../git/gitClient';

export function registerGlobal(ctx: RegisterCtx): void {
    const { context, gitApi, hiddenRepos } = ctx;

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.fetchAll', async () => {
        const repos = gitApi.repositories;
        await withProgress('Fetching all remotes...', async () => {
            const results = await Promise.allSettled(repos.map(r => r.fetch()));
            results.forEach((r, i) => {
                if (r.status === 'rejected') {
                    const name = repos[i].rootUri.path.split('/').pop() ?? 'unknown';
                    const msg = String(r.reason?.stderr ?? r.reason?.message ?? r.reason).trim();
                    vscode.window.showErrorMessage(`Fetch failed (${name}): ${msg}`);
                }
            });
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.updateAllBranches', async () => {
        const repos = gitApi.repositories;
        if (repos.length === 0) { return; }
        const ok = await confirm(
            'Update every local branch to its upstream? This fetches all remotes and fast-forwards local branches (the current branch is pulled). Branches that diverged from upstream are skipped.',
            'Update All'
        );
        if (!ok) { return; }

        await withProgress('Updating all branches...', async () => {
            let updated = 0;
            const skipped: string[] = [];

            for (const repo of repos) {
                // 1. Fetch all remotes and prune stale tracking refs so local refs are current.
                await runGit(repo, ['fetch', '--all', '--prune']);

                const head = repo.state.HEAD;
                const headName = head?.name;
                const headUpstream = head?.upstream;

                const branches = await repo.getBranches({ remote: false });
                for (const b of branches) {
                    const name = b.name;
                    if (!name) { continue; }
                    // The current branch's upstream is only reliable from repo.state.HEAD.
                    const upstream = (name === headName && headUpstream) ? headUpstream : b.upstream;
                    if (!upstream) { continue; }

                    if (name === headName) {
                        // Current branch: pull updates the working tree (merge/rebase).
                        await repo.pull();
                        updated++;
                        continue;
                    }

                    // Non-current branch: fast-forward the local ref to its upstream
                    // without touching the working tree. `remoteBranch:localBranch`.
                    const remoteBranch = upstream.name.startsWith(upstream.remote + '/')
                        ? upstream.name.slice(upstream.remote.length + 1)
                        : upstream.name;
                    try {
                        await runGit(repo, ['fetch', upstream.remote, `${remoteBranch}:${name}`]);
                        updated++;
                    } catch (e: any) {
                        const msg = String(e.stderr ?? e.message ?? e);
                        if (msg.includes('non-fast-forward') || msg.includes('would not be a simple')) {
                            skipped.push(name);
                        } else {
                            throw e;
                        }
                    }
                }
            }

            if (skipped.length > 0) {
                vscode.window.showWarningMessage(
                    `Updated ${updated} branch(es). Skipped ${skipped.length} that diverged from upstream (local commits ahead): ${skipped.join(', ')}. Update them individually.`
                );
            } else {
                vscode.window.showInformationMessage(`Updated ${updated} local branch(es) to latest.`);
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.createBranch', async () => {
        const repos = gitApi.repositories;
        if (repos.length === 0) { return; }
        const repo = repos.length === 1 ? repos[0] : await pickRepo(repos);
        if (!repo) { return; }

        const name = await vscode.window.showInputBox({
            prompt: 'New branch name (from current HEAD)',
            validateInput: v => v.trim() ? undefined : 'Branch name cannot be empty',
        });
        if (!name) { return; }
        await withProgress(`Creating branch ${name}...`, () =>
            repo.createBranch(name.trim(), true)
        );
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.refresh', async () => {
        await triggerRefresh();
    }));

    // ---- Multi-repo visibility ----

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.hideRepository', async (item?: RepoItem) => {
        if (!item) {
            const visible = gitApi.repositories.filter(r => !hiddenRepos.isHidden(r));
            if (visible.length === 0) { return; }
            const picked = await vscode.window.showQuickPick(
                visible.map(r => ({ label: r.rootUri.path.split('/').pop() ?? r.rootUri.fsPath, description: r.rootUri.fsPath, repo: r })),
                { placeHolder: 'Hide repository from Git Branches view' }
            );
            if (!picked) { return; }
            await hiddenRepos.hide(picked.repo);
            return;
        }
        await hiddenRepos.hide(item.repo);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.showInBranchesView', async (uri?: vscode.Uri) => {
        if (!uri) {
            vscode.window.showErrorMessage('No folder selected.');
            return;
        }
        const target = uri.fsPath;
        const findRepo = () => gitApi.repositories
            .filter(r => target === r.rootUri.fsPath || target.startsWith(r.rootUri.fsPath + '/'))
            .sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length)[0];

        let repo = findRepo();

        // Not currently tracked by vscode.git — ask it to open the folder as a repo.
        // Required for sub-folders of a workspace that contain their own .git directory.
        if (!repo && gitApi.openRepository) {
            try {
                await gitApi.openRepository(uri);
            } catch {
                // Will surface below as "no repo"
            }
            repo = findRepo();
        }

        if (!repo) {
            vscode.window.showWarningMessage(`No git repository at "${target}".`);
            return;
        }
        const name = repo.rootUri.path.split('/').pop() ?? repo.rootUri.fsPath;
        if (!hiddenRepos.isHidden(repo)) {
            vscode.window.showInformationMessage(`"${name}" is already visible in Git Branches.`);
            return;
        }
        await hiddenRepos.show(repo.rootUri.fsPath);
        vscode.window.showInformationMessage(`"${name}" added to Git Branches.`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.showHiddenRepository', async () => {
        const paths = hiddenRepos.paths();
        if (paths.length === 0) {
            vscode.window.showInformationMessage('No hidden repositories.');
            return;
        }
        const items = paths.map(p => ({ label: p.split('/').pop() ?? p, description: p, fsPath: p }));
        const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Show hidden repository', canPickMany: false });
        if (!picked) { return; }
        await hiddenRepos.show(picked.fsPath);
    }));
}
