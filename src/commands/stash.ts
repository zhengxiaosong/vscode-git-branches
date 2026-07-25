// Stash commands (stash / pop / apply / drop). These are global (not tied to a
// tree node) so they register directly on the extension context.

import * as vscode from 'vscode';
import type { RegisterCtx } from './context';
import { confirm, pickRepo, withProgress } from '../shared/ui';
import { getStashList, runGit } from '../git/gitClient';

export function registerStash(ctx: RegisterCtx): void {
    const { context, gitApi } = ctx;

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
