// The bottom-panel "Git History" webview view.
//
// Hosts the branch-history commit graph as a docked WebviewView (alongside
// Terminal / Output / Problems). The view is reused across invocations: each
// "View History" call re-scopes the same view instead of opening a new tab.
// `context`/`gitApi` are injected via the constructor; everything else comes
// from the sibling modules.

import * as path from 'path';
import * as vscode from 'vscode';
import { GitApi, Repository } from '../gitApi';
import type { BranchItem } from '../branchTreeProvider';
import { findRepoForFile } from '../shared/ui';

import { execFileAsync, getChangedFiles, getChangedFilesBetween, getChangedFilesVsWorktree, getCommitDiff, getGitPath } from '../git/gitClient';
import { CommitData, LANE_W, RowLayout, computeLayout, createLayoutState, renderCommitRows } from './graph';
import { HistoryUiState, buildHistoryHtml, errorHistoryHtml, placeholderHistoryHtml, readHistoryUiState, writeHistoryUiState } from './historyHtml';
import { openCommitFileDiff, openRangeFileDiff, openCompareWithWorktree } from './commitFileProvider';
import { exportPatches, exportWorktreePatch, handleCommitAction } from './commitActions';

export const HISTORY_VIEW_TYPE = 'gitBranches.historyView';

export class HistoryViewProvider implements vscode.WebviewViewProvider {
    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly gitApi: GitApi,
    ) {}

    private static readonly PAGE_SIZE = 200;
    private static readonly SEP = '\x01';
    private static readonly ALL_SENTINEL = '__ALL__';

    private view?: vscode.WebviewView;
    private pending?: { repo: Repository; fullRef: string; filePath?: string };

    // Active session state (reset whenever loadSession() targets a new scope).
    private repo?: Repository;
    private fullRef = '';
    private filePath: string | undefined;
    private scope = '';
    private layoutState = createLayoutState();
    private loadedCount = 0;
    private currentSvgWidth = LANE_W;

    resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.onDidReceiveMessage(
            (msg) => { void this.handleMessage(msg); },
            undefined,
            this.context.subscriptions,
        );
        webviewView.onDidDispose(() => { this.view = undefined; }, undefined, this.context.subscriptions);

        if (this.pending) {
            const p = this.pending;
            this.pending = undefined;
            void this.loadSession(p.repo, p.fullRef, p.filePath);
        } else {
            webviewView.webview.html = placeholderHistoryHtml(webviewView.webview.cspSource);
        }
    }

    // Called by the "View History" command. Reveals the docked view and
    // (re)scopes it to the requested branch / file.
    async show(repo: Repository, fullRef: string, filePath?: string): Promise<void> {
        if (this.view) {
            this.view.show(true);
            await this.loadSession(repo, fullRef, filePath);
            return;
        }
        // Not yet rendered: stash the request, then reveal the view. VS Code
        // then fires resolveWebviewView(), which consumes the stashed request.
        this.pending = { repo, fullRef, filePath };
        try {
            await vscode.commands.executeCommand(`${HISTORY_VIEW_TYPE}.focus`);
        } catch {
            await vscode.commands.executeCommand('workbench.view.extension.gitBranches-history');
        }
    }

    private async listLocalBranches(): Promise<string[]> {
        if (!this.repo) { return []; }
        try {
            const branches = await this.repo.getBranches({ remote: false });
            return branches.map(b => b.name).filter((n): n is string => !!n).sort();
        } catch {
            return [];
        }
    }

    private async fetchCommits(scope: string, skip: number, count: number): Promise<CommitData[]> {
        if (!this.repo) { return []; }
        const SEP = HistoryViewProvider.SEP;
        const ALL_SENTINEL = HistoryViewProvider.ALL_SENTINEL;
        const args = [
            'log', '--topo-order',
            `--skip=${skip}`,
            `--max-count=${count}`,
            `--date=format-local:%Y-%m-%d %H:%M`,
            `--pretty=format:%H${SEP}%h${SEP}%P${SEP}%D${SEP}%s${SEP}%ad${SEP}%an`,
        ];
        if (scope === ALL_SENTINEL) {
            args.push('--all');
        } else {
            args.push(scope);
        }
        if (this.filePath) { args.push('--', this.filePath); }
        const { stdout } = await execFileAsync(getGitPath(), args, { cwd: this.repo.rootUri.fsPath, maxBuffer: 64 * 1024 * 1024 });
        return stdout.trim().split('\n').filter(Boolean).map(line => {
            const parts = line.split(SEP);
            return {
                hash:    parts[0] ?? '',
                display: parts[1] ?? '',
                parents: (parts[2] ?? '').trim().split(/\s+/).filter(Boolean),
                refs:    parts[3] ?? '',
                subject: parts[4] ?? '',
                date:    parts[5] ?? '',
                author:  parts[6] ?? '',
            };
        });
    }

    private bumpSvgWidth(layouts: RowLayout[]): void {
        const cols = Math.max(1, ...layouts.map(r => Math.max(r.topLanes.length, r.botLanes.length)));
        this.currentSvgWidth = Math.max(this.currentSvgWidth, cols * LANE_W);
    }

    // (Re)load the view with the history of `fullRef` (optionally a single file).
    private async loadSession(repo: Repository, fullRef: string, filePath?: string): Promise<void> {
        this.repo = repo;
        this.fullRef = fullRef;
        this.filePath = filePath;
        this.scope = fullRef;
        this.layoutState = createLayoutState();
        this.currentSvgWidth = LANE_W;
        this.loadedCount = 0;

        const view = this.view;
        if (!view) { return; }
        try {
            const [first, branches] = await Promise.all([
                this.fetchCommits(this.scope, 0, HistoryViewProvider.PAGE_SIZE),
                this.listLocalBranches(),
            ]);
            const firstLayouts = computeLayout(first, this.layoutState, !!this.filePath);
            this.bumpSvgWidth(firstLayouts);
            this.loadedCount = first.length;
            const hasMore = first.length === HistoryViewProvider.PAGE_SIZE;

            const initialUi = readHistoryUiState(this.context);
            view.webview.html = buildHistoryHtml(
                first, firstLayouts, this.fullRef, view.webview.cspSource,
                this.currentSvgWidth, hasMore, this.scope, branches,
                HistoryViewProvider.ALL_SENTINEL, initialUi, this.filePath,
            );
        } catch (e: any) {
            view.webview.html = errorHistoryHtml(view.webview.cspSource, String(e.stderr ?? e.message ?? e).trim());
        }
    }

    private async handleMessage(msg: any): Promise<void> {
        const view = this.view;
        const repo = this.repo;
        if (!view || !repo) { return; }
        const PAGE_SIZE = HistoryViewProvider.PAGE_SIZE;
        const ALL_SENTINEL = HistoryViewProvider.ALL_SENTINEL;

        if (msg?.type === 'selectCommit') {
            try {
                const files = await getChangedFiles(repo, msg.hash, msg.parent, this.filePath);
                view.webview.postMessage({ type: 'files', hash: msg.hash, files });
            } catch (e: any) {
                view.webview.postMessage({ type: 'files', hash: msg.hash, files: [], error: String(e.stderr ?? e.message ?? e).trim() });
            }
        } else if (msg?.type === 'selectCommitWorktree') {
            // "Compare with working tree": list the files that actually differ
            // between the commit and the live working tree (git diff <hash>),
            // so the bottom panel reflects the working-tree comparison.
            try {
                const files = await getChangedFilesVsWorktree(repo, msg.hash, this.filePath);
                view.webview.postMessage({ type: 'files', hash: msg.hash, files });
            } catch (e: any) {
                view.webview.postMessage({ type: 'files', hash: msg.hash, files: [], error: String(e.stderr ?? e.message ?? e).trim() });
            }
        } else if (msg?.type === 'selectCommitDiff') {
            try {
                const files = await getCommitDiff(repo, msg.hash, msg.parent, this.filePath);
                view.webview.postMessage({ type: 'commitDiff', hash: msg.hash, files });
            } catch (e: any) {
                view.webview.postMessage({ type: 'commitDiff', hash: msg.hash, files: [], error: String(e.stderr ?? e.message ?? e).trim() });
            }
        } else if (msg?.type === 'openCommitDiffTab') {
            // Open each changed file as a NATIVE VS Code compare editor (vscode.diff)
            // so the built-in compareEditor.nextChange/previousChange shortcuts
            // (e.g. F7 / Shift+F7) can jump between diff hunks. A webview diff
            // can't receive those keybindings. In file-scoped history only the
            // tracked file opens.
            try {
                const files = await getChangedFiles(repo, msg.hash, msg.parent, this.filePath);
                if (files.length === 0) {
                    vscode.window.showInformationMessage('No file changes in this commit.');
                } else {
                    for (const f of files) {
                        await openCommitFileDiff(this.gitApi, repo, msg.hash, msg.parent, f.status, f.path, f.oldPath);
                    }
                }
            } catch (e: any) {
                vscode.window.showErrorMessage('Failed to open commit diff: ' + String(e.stderr ?? e.message ?? e).trim());
            }
        } else if (msg?.type === 'selectRange') {
            try {
                const files = await getChangedFilesBetween(repo, msg.fromHash, msg.toHash, this.filePath);
                view.webview.postMessage({ type: 'rangeFiles', fromHash: msg.fromHash, toHash: msg.toHash, files });
            } catch (e: any) {
                view.webview.postMessage({ type: 'rangeFiles', fromHash: msg.fromHash, toHash: msg.toHash, files: [], error: String(e.stderr ?? e.message ?? e).trim() });
            }
        } else if (msg?.type === 'openFile') {
            if (msg.fromHash && msg.toHash) {
                await openRangeFileDiff(repo, msg.fromHash, msg.toHash, msg.status, msg.path, msg.oldPath);
            } else if (msg.compareWorktree) {
                // "Compare with working tree" from the commit context menu: diff the
                // selected commit's version (left, read-only) against the live editable
                // working file (right) so changes can be applied via << / >>.
                await openCompareWithWorktree(repo, msg.hash, msg.status, msg.path, msg.oldPath);
            } else {
                await openCommitFileDiff(this.gitApi, repo, msg.hash, msg.parent, msg.status, msg.path, msg.oldPath);
            }
        } else if (msg?.type === 'loadMore') {
            try {
                const next = await this.fetchCommits(this.scope, this.loadedCount, PAGE_SIZE);
                const nextLayouts = computeLayout(next, this.layoutState, !!this.filePath);
                this.bumpSvgWidth(nextLayouts);
                this.loadedCount += next.length;
                view.webview.postMessage({
                    type: 'moreCommits',
                    rowsHtml: renderCommitRows(next, nextLayouts, this.currentSvgWidth),
                    svgWidth: this.currentSvgWidth,
                    added: next.length,
                    hasMore: next.length === PAGE_SIZE,
                });
            } catch (e: any) {
                view.webview.postMessage({
                    type: 'loadMoreError',
                    error: String(e.stderr ?? e.message ?? e).trim(),
                });
            }
        } else if (msg?.type === 'setScope') {
            const newScope = String(msg.scope ?? '');
            if (!newScope || newScope === this.scope) { return; }
            try {
                this.scope = newScope;
                this.layoutState = createLayoutState();
                this.currentSvgWidth = LANE_W;
                this.loadedCount = 0;
                const page = await this.fetchCommits(this.scope, 0, PAGE_SIZE);
                const pageLayouts = computeLayout(page, this.layoutState, !!this.filePath);
                this.bumpSvgWidth(pageLayouts);
                this.loadedCount = page.length;
                view.webview.postMessage({
                    type: 'resetCommits',
                    scope: this.scope,
                    rowsHtml: renderCommitRows(page, pageLayouts, this.currentSvgWidth),
                    svgWidth: this.currentSvgWidth,
                    loadedCount: this.loadedCount,
                    hasMore: page.length === PAGE_SIZE,
                });
            } catch (e: any) {
                view.webview.postMessage({
                    type: 'loadMoreError',
                    error: String(e.stderr ?? e.message ?? e).trim(),
                });
            }
        } else if (msg?.type === 'saveUiState') {
            const patch = msg.patch ?? {};
            const sanitized: Partial<HistoryUiState> = {};
            if (patch.graphPos === 'left' || patch.graphPos === 'right' || patch.graphPos === 'off') {
                sanitized.graphPos = patch.graphPos;
            }
            if (typeof patch.bottomFlex === 'string') {
                sanitized.bottomFlex = patch.bottomFlex;
            }
            if (Object.keys(sanitized).length > 0) {
                await writeHistoryUiState(this.context, sanitized);
            }
        } else if (msg?.type === 'openFileHistory') {
            // Re-scope this same docked view to a single file's history.
            const ref = (this.scope === ALL_SENTINEL ? this.fullRef : this.scope) || this.fullRef;
            const fp = msg.filePath ?? msg.path;
            if (fp) { await this.show(repo, ref, String(fp)); }
        } else if (msg?.type === 'clearFileScope') {
            // Drop the file filter; return to the full branch history.
            await this.show(repo, this.fullRef, undefined);
        } else if (msg?.type === 'commitAction') {
            await handleCommitAction(repo, msg);
        } else if (msg?.type === 'exportPatch') {
            const hashes = Array.isArray(msg.hashes) ? msg.hashes.map(String).filter(Boolean) : [];
            await exportPatches(repo, hashes);
        } else if (msg?.type === 'exportWorktreePatch') {
            // Export the diff between the selected commit and the live working tree
            // (the same comparison shown in the bottom panel in worktree mode).
            const hash = String(msg.hash ?? '');
            if (hash) { await exportWorktreePatch(repo, hash); }
        } else if (msg?.type === 'copyHashes') {
            const hashes = Array.isArray(msg.hashes) ? msg.hashes.map(String).filter(Boolean) : [];
            if (hashes.length > 0) {
                await vscode.env.clipboard.writeText(hashes.join('\n'));
                vscode.window.showInformationMessage(`Copied ${hashes.length} commit hash(es).`);
            }
        }
    }
}

/**
 * Wire up the docked Git History WebviewView provider plus the two commands that
 * drive it (`openHistory` from the branches/tags tree, `openFileHistory` from the
 * editor / explorer). The provider instance is created once and reused by both
 * commands so `show()` always talks to the resolved webview.
 */
export function registerHistoryView(context: vscode.ExtensionContext, gitApi: GitApi): void {
    const historyView = new HistoryViewProvider(context, gitApi);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(HISTORY_VIEW_TYPE, historyView, {
            webviewOptions: { retainContextWhenHidden: true },
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('gitBranches.openHistory', async (item?: BranchItem) => {
            if (!item) { return; }
            await historyView.show(item.repo, item.ref.name ?? '', undefined);
        })
    );

    // Open the bottom-panel history scoped to a single file. Surfaced on the
    // editor right-click menu (and the Explorer right-click menu). When invoked
    // from a menu, VS Code passes the resource Uri as the argument; fall back to
    // the active editor for command-palette use.
    context.subscriptions.push(
        vscode.commands.registerCommand('gitBranches.openFileHistory', async (arg?: unknown) => {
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
        })
    );
}
