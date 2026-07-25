// Command registration hub.
//
// `registerCommands` composes every command group and wires the
// `gitBranches.*` IDs to their handlers. Each group lives in its own module
// under `commands/`; this file just instantiates the shared registration helper
// and delegates to the group registrars. It also registers the history
// WebviewViewProvider and the commit-file virtual document provider.

import * as vscode from 'vscode';
import type { BranchItem, HiddenRepos } from '../branchTreeProvider';
import { GitApi } from '../gitApi';
import { CommitFileContentProvider, COMMIT_FILE_SCHEME } from '../history/commitFileProvider';
import { setRefresh } from '../shared/ui';
import { registerBranches } from './branches';
import { registerTags } from './tags';
import { registerStash } from './stash';
import { registerGlobal } from './global';
import { registerHistoryView } from '../history/historyView';

export function registerCommands(
    context: vscode.ExtensionContext,
    gitApi: GitApi,
    refresh: () => Promise<void>,
    hiddenRepos: HiddenRepos,
): void {
    setRefresh(refresh);

    const reg: (id: string, fn: (item?: BranchItem) => Promise<void>) => void =
        (id, fn) => { context.subscriptions.push(vscode.commands.registerCommand(id, fn)); };

    // Virtual document provider for viewing commit-file contents.
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(
            COMMIT_FILE_SCHEME,
            new CommitFileContentProvider()
        )
    );

    registerBranches({ context, gitApi, hiddenRepos, reg });
    registerTags({ context, gitApi, hiddenRepos, reg });
    registerStash({ context, gitApi, hiddenRepos, reg });
    registerGlobal({ context, gitApi, hiddenRepos, reg });
    registerHistoryView(context, gitApi);
}
