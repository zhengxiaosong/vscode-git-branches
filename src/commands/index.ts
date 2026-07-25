// Command registration hub.
//
// `registerCommands` wires every `gitBranches.*` command to its handler. The
// heavy lifting (git I/O, graph rendering, history webview, commit actions,
// compare) lives in the sibling modules; this file just imports them and hooks
// up the command IDs. It also instantiates the history WebviewViewProvider.

import { spawn } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import { BranchItem, HiddenRepos, RepoItem } from '../branchTreeProvider';
import { Branch, GitApi } from '../gitApi';
import { CommitFileContentProvider, COMMIT_FILE_SCHEME } from './commitFileProvider';
import { openComparePanel } from './compare';
import { execFileAsync, getGitPath, getStashList, parseRemoteBranch, runGit } from './gitClient';
import { HistoryViewProvider, HISTORY_VIEW_TYPE } from './historyView';
import { confirm, findRepoForFile, pickRepo, setRefresh, triggerRefresh, withProgress } from './ui';

export function registerCommands(
    context: vscode.ExtensionContext,
    gitApi: GitApi,
    refresh: () => Promise<void>,
    hiddenRepos: HiddenRepos,
): void {
    setRefresh(refresh);
    const reg = (id: string, fn: (item?: BranchItem) => Promise<void>) =>
        context.subscriptions.push(vscode.commands.registerCommand(id, fn));

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(
            COMMIT_FILE_SCHEME,
            new CommitFileContentProvider()
        )
    );

    // ---- Local branch commands ----

    reg('gitBranches.update', async (item?) => {
        if (!item) { return; }
        const isCurrent = item.repo.state.HEAD?.name === item.ref.name;

        if (isCurrent) {
            // Current branch: repo.state.HEAD.upstream is always reliable
            if (!item.repo.state.HEAD?.upstream) {
                vscode.window.showErrorMessage(`"${item.ref.name}" has no upstream configured. Use Set Upstream first.`);
                return;
            }
            await withProgress(`Updating ${item.ref.name}...`, () => item.repo.pull());
            return;
        }

        // Non-current branch: getBranches() may not populate upstream in all VS Code versions,
        // so resolve it directly from git as a reliable fallback.
        let upstreamRef: string;
        try {
            const { stdout } = await execFileAsync(
                getGitPath(),
                ['rev-parse', '--abbrev-ref', `${item.ref.name}@{upstream}`],
                { cwd: item.repo.rootUri.fsPath }
            );
            upstreamRef = stdout.trim(); // e.g. "origin/feature-3.0.0"
        } catch {
            vscode.window.showErrorMessage(`"${item.ref.name}" has no upstream configured. Use Set Upstream first.`);
            return;
        }

        const slashIdx = upstreamRef.indexOf('/');
        const remote = upstreamRef.slice(0, slashIdx);
        const remoteBranch = upstreamRef.slice(slashIdx + 1);
        await withProgress(`Updating ${item.ref.name}...`, () =>
            runGit(item.repo, ['fetch', remote, `${remoteBranch}:${item.ref.name}`])
        );
    });

    reg('gitBranches.checkout', async (item?) => {
        if (!item) { return; }
        await withProgress(`Checking out ${item.ref.name}...`, () =>
            item.repo.checkout(item.ref.name!)
        );
    });

    reg('gitBranches.merge', async (item?) => {
        if (!item) { return; }

        const strategies = [
            { label: 'Merge', description: 'Create a merge commit', value: 'merge' as const },
            { label: 'Squash and Merge', description: 'Squash all commits into one staged change', value: 'squash' as const },
            { label: 'No Fast-Forward', description: 'Always create a merge commit (--no-ff)', value: 'no-ff' as const },
        ];
        const strategy = await vscode.window.showQuickPick(strategies, {
            placeHolder: `Merge "${item.ref.name}" into current branch — select strategy`,
        });
        if (!strategy) { return; }

        const ok = await confirm(`${strategy.label} "${item.ref.name}" into current branch?`, strategy.label);
        if (!ok) { return; }

        await withProgress(`Merging ${item.ref.name}...`, async () => {
            if (strategy.value === 'squash') {
                await runGit(item.repo, ['merge', '--squash', item.ref.name!]);
                vscode.window.showInformationMessage(
                    `"${item.ref.name}" squashed and staged. Commit to complete the merge.`
                );
            } else if (strategy.value === 'no-ff') {
                await runGit(item.repo, ['merge', '--no-ff', '--no-edit', item.ref.name!]);
            } else {
                await item.repo.merge(item.ref.name!);
            }
        });
    });

    reg('gitBranches.rebase', async (item?) => {
        if (!item) { return; }
        const ok = await confirm(
            `Rebase current branch onto "${item.ref.name}"? This rewrites history.`,
            'Rebase'
        );
        if (!ok) { return; }
        await withProgress(`Rebasing onto ${item.ref.name}...`, () =>
            runGit(item.repo, ['rebase', item.ref.name!])
        );
    });

    reg('gitBranches.checkoutAndRebase', async (item?) => {
        if (!item) { return; }
        const currentBranch = item.repo.state.HEAD?.name;
        if (!currentBranch) {
            vscode.window.showErrorMessage('No current branch.');
            return;
        }
        const ok = await confirm(
            `Checkout "${item.ref.name}" and rebase it onto "${currentBranch}"? This rewrites history.`,
            'Checkout and Rebase'
        );
        if (!ok) { return; }
        await withProgress(`Rebasing ${item.ref.name} onto ${currentBranch}...`, async () => {
            await item.repo.checkout(item.ref.name!);
            try {
                await runGit(item.repo, ['rebase', currentBranch]);
            } catch (e: any) {
                const msg = String(e.stderr ?? e.message ?? e);
                if (msg.includes('conflict') || msg.includes('CONFLICT')) {
                    vscode.window.showWarningMessage(
                        'Rebase has conflicts. Resolve them, then run "git rebase --continue". To cancel: "git rebase --abort".'
                    );
                } else {
                    throw e;
                }
            }
        });
    });

    reg('gitBranches.rename', async (item?) => {
        if (!item) { return; }
        const newName = await vscode.window.showInputBox({
            prompt: 'New branch name',
            value: item.ref.name,
            validateInput: v => v.trim() ? undefined : 'Branch name cannot be empty',
        });
        if (!newName || newName === item.ref.name) { return; }
        await withProgress(`Renaming branch...`, () =>
            runGit(item.repo, ['branch', '-m', item.ref.name!, newName.trim()])
        );
    });

    reg('gitBranches.push', async (item?) => {
        if (!item) { return; }
        // Use the branch's configured upstream remote, or ask the user
        let remoteName = (item.ref as Branch).upstream?.remote;
        if (!remoteName) {
            const remotes = item.repo.state.remotes;
            if (remotes.length === 0) {
                vscode.window.showErrorMessage('No remotes configured.');
                return;
            }
            if (remotes.length === 1) {
                remoteName = remotes[0].name;
            } else {
                const picked = await vscode.window.showQuickPick(
                    remotes.map(r => ({ label: r.name, description: r.pushUrl ?? r.fetchUrl })),
                    { placeHolder: 'Select remote to push to' }
                );
                if (!picked) { return; }
                remoteName = picked.label;
            }
        }
        await withProgress(`Pushing ${item.ref.name} to ${remoteName}...`, () =>
            item.repo.push(remoteName, item.ref.name, true)
        );
    });

    reg('gitBranches.setUpstream', async (item?) => {
        if (!item) { return; }
        const remotes = item.repo.state.remotes;
        if (remotes.length === 0) {
            vscode.window.showErrorMessage('No remotes configured.');
            return;
        }
        const pickedRemote = await vscode.window.showQuickPick(
            remotes.map(r => ({ label: r.name, description: r.fetchUrl })),
            { placeHolder: 'Select remote to track' }
        );
        if (!pickedRemote) { return; }
        const remoteBranchName = await vscode.window.showInputBox({
            prompt: `Remote branch name on "${pickedRemote.label}"`,
            value: item.ref.name,
            validateInput: v => v.trim() ? undefined : 'Branch name cannot be empty',
        });
        if (!remoteBranchName) { return; }
        const upstream = `${pickedRemote.label}/${remoteBranchName.trim()}`;
        await withProgress(`Setting upstream to ${upstream}...`, () =>
            runGit(item.repo, ['branch', `--set-upstream-to=${upstream}`, item.ref.name!])
        );
    });

    reg('gitBranches.createFrom', async (item?) => {
        if (!item) { return; }
        const newName = await vscode.window.showInputBox({
            prompt: `New branch name (from ${item.ref.name})`,
            validateInput: v => v.trim() ? undefined : 'Branch name cannot be empty',
        });
        if (!newName) { return; }
        await withProgress(`Creating branch ${newName}...`, () =>
            item.repo.createBranch(newName.trim(), true, item.ref.name)
        );
    });

    reg('gitBranches.deleteLocal', async (item?) => {
        if (!item) { return; }
        const ok = await confirm(`Delete local branch "${item.ref.name}"?`, 'Delete');
        if (!ok) { return; }
        // Try a normal delete; on "not fully merged" offer force delete outside the progress toast.
        let notFullyMerged = false;
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Deleting branch ${item.ref.name}...` },
            async () => {
                try {
                    await item.repo.deleteBranch(item.ref.name!, false);
                    await triggerRefresh();
                } catch (e: any) {
                    const msg = String(e.stderr ?? e.message ?? e);
                    if (msg.includes('not fully merged')) {
                        notFullyMerged = true;
                    } else {
                        vscode.window.showErrorMessage(msg.trim());
                    }
                }
            }
        );
        if (notFullyMerged) {
            const force = await confirm(
                `"${item.ref.name}" is not fully merged. Force delete?`,
                'Force Delete'
            );
            if (!force) { return; }
            await withProgress(`Force deleting branch ${item.ref.name}...`, () =>
                item.repo.deleteBranch(item.ref.name!, true)
            );
        }
    });

    reg('gitBranches.compareWithCurrent', async (item?) => {
        if (!item) { return; }
        const head = item.repo.state.HEAD?.name;
        if (!head) {
            vscode.window.showErrorMessage('No current branch.');
            return;
        }
        if (!item.ref.name) {
            vscode.window.showErrorMessage('Selected ref has no name.');
            return;
        }
        await openComparePanel(item.repo, item);
    });

    reg('gitBranches.compareWithDifftool', async (item?) => {
        if (!item) { return; }
        const head = item.repo.state.HEAD?.name;
        if (!head) {
            vscode.window.showErrorMessage('No current branch.');
            return;
        }
        if (!item.ref.name) {
            vscode.window.showErrorMessage('Selected ref has no name.');
            return;
        }
        const otherRef = item.ref.name;
        const cwd = item.repo.rootUri.fsPath;
        const git = getGitPath();
        // Launch detached so the configured external difftool runs in the user's session.
        const child = spawn(git, ['difftool', '-d', otherRef], {
            cwd,
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let err = '';
        child.stderr?.on('data', d => { err += d.toString(); });
        child.on('error', (e: NodeJS.ErrnoException) => {
            vscode.window.showErrorMessage(String(e.message));
        });
        child.on('exit', code => {
            if (code !== 0) {
                vscode.window.showErrorMessage(`git difftool 比较 "${otherRef}" 与当前分支 "${head}" 失败（退出码 ${code}）。${err.trim()}`);
            }
        });
        child.unref();
        vscode.window.showInformationMessage(`已调用 git difftool 比较 "${otherRef}" 与当前分支 "${head}"。`);
    });

    // ---- Remote branch commands ----

    reg('gitBranches.checkoutRemote', async (item?) => {
        if (!item) { return; }
        const { remote, branch } = parseRemoteBranch(item.repo, item.ref);
        const localName = await vscode.window.showInputBox({
            prompt: 'Local branch name',
            value: branch,
            validateInput: v => v.trim() ? undefined : 'Branch name cannot be empty',
        });
        if (!localName) { return; }
        await withProgress(`Checking out ${item.ref.name}...`, () =>
            runGit(item.repo, ['checkout', '-b', localName.trim(), `${remote}/${branch}`])
        );
    });

    reg('gitBranches.pull', async (item?) => {
        if (!item) { return; }
        const { remote, branch } = parseRemoteBranch(item.repo, item.ref);
        await withProgress(`Fetching ${branch} from ${remote}...`, () =>
            item.repo.fetch(remote, branch)
        );
    });

    reg('gitBranches.pullIntoCurrent', async (item?) => {
        if (!item) { return; }
        const { remote, branch } = parseRemoteBranch(item.repo, item.ref);
        const currentBranch = item.repo.state.HEAD?.name;
        if (!currentBranch) {
            vscode.window.showErrorMessage('No current branch.');
            return;
        }

        const strategies = [
            { label: 'Merge', description: `Fetch and merge ${remote}/${branch} into ${currentBranch}`, value: 'merge' as const },
            { label: 'Rebase', description: `Fetch then rebase ${currentBranch} onto ${remote}/${branch}`, value: 'rebase' as const },
        ];
        const strategy = await vscode.window.showQuickPick(strategies, {
            placeHolder: `Pull ${remote}/${branch} into "${currentBranch}"`,
        });
        if (!strategy) { return; }

        await withProgress(`Pulling ${branch} into ${currentBranch}...`, async () => {
            await runGit(item.repo, ['fetch', remote, branch]);
            if (strategy.value === 'merge') {
                await item.repo.merge(`${remote}/${branch}`);
            } else {
                try {
                    await runGit(item.repo, ['rebase', `${remote}/${branch}`]);
                } catch (e: any) {
                    const msg = String(e.stderr ?? e.message ?? e);
                    if (msg.includes('conflict') || msg.includes('CONFLICT')) {
                        vscode.window.showWarningMessage(
                            'Rebase has conflicts. Resolve them, then run "git rebase --continue". To cancel: "git rebase --abort".'
                        );
                    } else {
                        throw e;
                    }
                }
            }
        });
    });

    reg('gitBranches.deleteRemote', async (item?) => {
        if (!item) { return; }
        const { remote, branch } = parseRemoteBranch(item.repo, item.ref);
        const ok = await confirm(
            `Delete remote branch "${branch}" on "${remote}"?`,
            'Delete'
        );
        if (!ok) { return; }
        // If the branch is already gone on the remote, offer to prune the stale tracking ref.
        // The prune dialog must be shown outside withProgress to avoid overlapping UI.
        let alreadyGone = false;
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Deleting remote branch ${branch}...` },
            async () => {
                try {
                    await runGit(item.repo, ['push', remote, '--delete', branch]);
                    await triggerRefresh();
                } catch (e: any) {
                    const msg = String(e.stderr ?? e.message ?? e);
                    if (msg.includes('remote ref does not exist')) {
                        alreadyGone = true;
                    } else {
                        vscode.window.showErrorMessage(msg.trim());
                    }
                }
            }
        );
        if (alreadyGone) {
            const action = await vscode.window.showWarningMessage(
                `"${branch}" no longer exists on "${remote}". Prune stale local tracking ref?`,
                'Prune', 'Cancel'
            );
            if (action === 'Prune') {
                await withProgress(`Pruning ${remote}...`, () =>
                    runGit(item.repo, ['fetch', remote, '--prune'])
                );
            }
        }
    });

    // ---- Tag commands ----

    reg('gitBranches.checkoutTag', async (item?) => {
        if (!item) { return; }
        await withProgress(`Checking out tag ${item.ref.name}...`, () =>
            item.repo.checkout(item.ref.name!)
        );
    });

    reg('gitBranches.pushTag', async (item?) => {
        if (!item) { return; }
        const remotes = item.repo.state.remotes;
        if (remotes.length === 0) {
            vscode.window.showErrorMessage('No remotes configured.');
            return;
        }
        let remoteName: string;
        if (remotes.length === 1) {
            remoteName = remotes[0].name;
        } else {
            const picked = await vscode.window.showQuickPick(
                remotes.map(r => ({ label: r.name, description: r.pushUrl ?? r.fetchUrl })),
                { placeHolder: 'Select remote to push tag to' }
            );
            if (!picked) { return; }
            remoteName = picked.label;
        }
        await withProgress(`Pushing tag ${item.ref.name} to ${remoteName}...`, () =>
            runGit(item.repo, ['push', remoteName, `refs/tags/${item.ref.name}`])
        );
    });

    reg('gitBranches.deleteTag', async (item?) => {
        if (!item) { return; }
        const ok = await confirm(`Delete local tag "${item.ref.name}"?`, 'Delete');
        if (!ok) { return; }
        await withProgress(`Deleting tag ${item.ref.name}...`, () =>
            runGit(item.repo, ['tag', '-d', item.ref.name!])
        );
    });

    // ---- Global toolbar commands ----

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

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.createTag', async () => {
        const repos = gitApi.repositories;
        if (repos.length === 0) { return; }
        const repo = repos.length === 1 ? repos[0] : await pickRepo(repos);
        if (!repo) { return; }

        const name = await vscode.window.showInputBox({
            prompt: 'Tag name',
            validateInput: v => v.trim() ? undefined : 'Tag name cannot be empty',
        });
        if (!name) { return; }

        const message = await vscode.window.showInputBox({
            prompt: 'Tag message (leave empty for lightweight tag)',
        });
        if (message === undefined) { return; }

        const tagArgs = message.trim()
            ? ['tag', '-a', name.trim(), '-m', message.trim()]
            : ['tag', name.trim()];
        await withProgress(`Creating tag ${name}...`, () =>
            runGit(repo, tagArgs)
        );
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.refresh', async () => {
        await refresh();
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

    // ---- Branch history (renders into the bottom-panel webview view) ----

    const historyView = new HistoryViewProvider(context, gitApi);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(HISTORY_VIEW_TYPE, historyView, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
    );

    reg('gitBranches.openHistory', async (item?) => {
        if (!item) { return; }
        await historyView.show(item.repo, item.ref.name ?? '', undefined);
    });

    // Open the bottom-panel history scoped to a single file. Surfaced on the
    // editor right-click menu (and the Explorer right-click menu). When invoked
    // from a menu, VS Code passes the resource Uri as the argument; fall back to
    // the active editor for command-palette use.
    reg('gitBranches.openFileHistory', async (arg?: unknown) => {
        const uri = (arg instanceof vscode.Uri ? arg : undefined)
            ?? vscode.window.activeTextEditor?.document.uri;
        if (!uri || uri.scheme !== 'file') {
            vscode.window.showWarningMessage('Open a file on disk first to view its git history.');
            return;
        }
        const repo = findRepoForFile(gitApi.repositories, uri);
        if (!repo) {
            vscode.window.showWarningMessage('This file is not inside an open git repository.');
            return;
        }
        const rel = path.relative(repo.rootUri.fsPath, uri.fsPath).replace(/\\/g, '/');
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            vscode.window.showWarningMessage('This file is not inside an open git repository.');
            return;
        }
        const ref = repo.state.HEAD?.name ?? 'HEAD';
        await historyView.show(repo, ref, rel);
    });

    // ---- Cherry-pick ----

    reg('gitBranches.cherryPick', async (item?) => {
        if (!item) { return; }
        const commit = item.ref.commit;
        if (!commit) {
            vscode.window.showErrorMessage('No commit hash available for this ref.');
            return;
        }
        const label = item.ref.name ?? commit.substring(0, 8);
        const ok = await confirm(`Cherry-pick tip commit of "${label}" (${commit.substring(0, 8)}) into current branch?`, 'Cherry-pick');
        if (!ok) { return; }
        await withProgress(`Cherry-picking ${commit.substring(0, 8)}...`, () =>
            runGit(item.repo, ['cherry-pick', commit])
        );
    });

    // ---- Stash ----

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.stash', async () => {
        const repos = gitApi.repositories;
        if (repos.length === 0) { return; }
        const repo = repos.length === 1 ? repos[0] : await pickRepo(repos);
        if (!repo) { return; }

        const message = await vscode.window.showInputBox({
            prompt: 'Stash message (leave empty for default)',
        });
        if (message === undefined) { return; }

        // --include-untracked matches IntelliJ's default behaviour (new files are included)
        const args = message.trim()
            ? ['stash', 'push', '--include-untracked', '-m', message.trim()]
            : ['stash', 'push', '--include-untracked'];
        await withProgress('Stashing changes...', () => runGit(repo, args));
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.stashPop', async () => {
        const repos = gitApi.repositories;
        if (repos.length === 0) { return; }
        const repo = repos.length === 1 ? repos[0] : await pickRepo(repos);
        if (!repo) { return; }
        await withProgress('Popping latest stash...', async () => {
            try {
                await runGit(repo, ['stash', 'pop']);
            } catch (e: any) {
                const msg = String(e.stderr ?? e.message ?? e);
                if (msg.includes('conflict') || msg.includes('CONFLICT')) {
                    // Stash was applied but has conflicts — not a fatal error, refresh and warn
                    vscode.window.showWarningMessage('Stash applied with conflicts. Resolve conflicts before continuing.');
                } else {
                    throw e;
                }
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.stashApply', async () => {
        const repos = gitApi.repositories;
        if (repos.length === 0) { return; }
        const repo = repos.length === 1 ? repos[0] : await pickRepo(repos);
        if (!repo) { return; }

        let stashes: { label: string; index: number }[];
        try {
            stashes = await getStashList(repo);
        } catch (e: any) {
            vscode.window.showErrorMessage(String(e.stderr ?? e.message ?? e).trim());
            return;
        }
        if (stashes.length === 0) {
            vscode.window.showInformationMessage('No stashes found.');
            return;
        }
        const picked = await vscode.window.showQuickPick(stashes.map(s => s.label), { placeHolder: 'Select stash to apply' });
        if (!picked) { return; }
        const idx = stashes.find(s => s.label === picked)?.index ?? 0;
        await withProgress(`Applying stash@{${idx}}...`, async () => {
            try {
                await runGit(repo, ['stash', 'apply', `stash@{${idx}}`]);
            } catch (e: any) {
                const msg = String(e.stderr ?? e.message ?? e);
                if (msg.includes('conflict') || msg.includes('CONFLICT')) {
                    vscode.window.showWarningMessage('Stash applied with conflicts. Resolve conflicts before continuing.');
                } else {
                    throw e;
                }
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('gitBranches.stashDrop', async () => {
        const repos = gitApi.repositories;
        if (repos.length === 0) { return; }
        const repo = repos.length === 1 ? repos[0] : await pickRepo(repos);
        if (!repo) { return; }

        let stashes: { label: string; index: number }[];
        try {
            stashes = await getStashList(repo);
        } catch (e: any) {
            vscode.window.showErrorMessage(String(e.stderr ?? e.message ?? e).trim());
            return;
        }
        if (stashes.length === 0) {
            vscode.window.showInformationMessage('No stashes found.');
            return;
        }
        const picked = await vscode.window.showQuickPick(stashes.map(s => s.label), { placeHolder: 'Select stash to drop' });
        if (!picked) { return; }
        const idx = stashes.find(s => s.label === picked)?.index ?? 0;
        const ok = await confirm(`Drop stash@{${idx}}?`, 'Drop');
        if (!ok) { return; }
        await withProgress(`Dropping stash@{${idx}}...`, () => runGit(repo, ['stash', 'drop', `stash@{${idx}}`]));
    }));
}
