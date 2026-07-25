// Shared shape passed to every command-group registrar.
//
// Keeping it in one place means each `registerXxx` module receives exactly the
// dependencies it needs (the extension context, the git API, the hidden-repo
// store, and the `reg` helper) without re-declaring them.

import * as vscode from 'vscode';
import type { BranchItem, HiddenRepos } from '../branchTreeProvider';
import type { GitApi } from '../gitApi';

export interface RegisterCtx {
    context: vscode.ExtensionContext;
    gitApi: GitApi;
    hiddenRepos: HiddenRepos;
    reg: (id: string, fn: (item?: BranchItem) => Promise<void>) => void;
}
