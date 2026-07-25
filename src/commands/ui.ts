// Small VS Code UI helpers + HTML utilities shared across the command modules.
//
// Includes: HTML escaping, the ref "pills" rendered next to commits, the modal
// confirm dialog, the progress wrapper that refreshes afterwards, repo picking,
// and locating which open repo contains a given file URI.

import * as path from 'path';
import * as vscode from 'vscode';
import { Repository } from '../gitApi';

/** Escape a string for safe inclusion in HTML text/attribute values. */
export function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Inline SVG icons reused inside the ref pills (currentColor → theme-aware).
const ICON_BRANCH = '<svg class="ref-icon" viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path fill="currentColor" d="M11.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zm-2.25.75a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.49 2.49 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25zM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zM3.5 3.25a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0z"/></svg>';
const ICON_TAG = '<svg class="ref-icon" viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path fill="currentColor" d="M1 2.75A1.75 1.75 0 0 1 2.75 1h5.586c.464 0 .909.184 1.237.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.586 5.586a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.75 1.75 0 0 1 1 8.336V2.75zM5 5a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"/></svg>';

/** Render the `%D` decoration string (HEAD/branches/tags/remotes) as styled pills. */
export function renderRefs(refs: string): string {
    if (!refs.trim()) { return ''; }
    return refs.split(',').map(r => r.trim()).filter(Boolean).map(ref => {
        if (ref.startsWith('HEAD ->')) {
            const branch = escapeHtml(ref.slice('HEAD -> '.length));
            return `<span class="ref-pill ref-head">${ICON_BRANCH}<span>${branch}</span></span>`;
        }
        if (ref === 'HEAD') { return `<span class="ref-pill ref-head">${ICON_BRANCH}<span>HEAD</span></span>`; }
        if (ref.startsWith('tag: ')) {
            return `<span class="ref-pill ref-tag">${ICON_TAG}<span>${escapeHtml(ref.slice(5))}</span></span>`;
        }
        if (ref.includes('/')) { return `<span class="ref-pill ref-remote">${ICON_BRANCH}<span>${escapeHtml(ref)}</span></span>`; }
        return `<span class="ref-pill ref-local">${ICON_BRANCH}<span>${escapeHtml(ref)}</span></span>`;
    }).join('');
}

/** Show a QuickPick of open repositories and return the user's choice. */
export async function pickRepo(repos: Repository[]): Promise<Repository | undefined> {
    const picked = await vscode.window.showQuickPick(
        repos.map(r => ({ label: r.rootUri.path.split('/').pop() ?? '', repo: r })),
        { placeHolder: 'Select repository' }
    );
    return picked?.repo;
}

/**
 * Find the open repository that contains `uri`. For nested repos the deepest
 * (longest root) match wins. Case-folded to behave on case-insensitive systems.
 */
export function findRepoForFile(repos: Repository[], uri: vscode.Uri): Repository | undefined {
    const file = uri.fsPath.toLowerCase();
    const matches = repos.filter(r => {
        const root = r.rootUri.fsPath.toLowerCase();
        return file === root || file.startsWith(root + path.sep);
    });
    if (matches.length === 0) { return undefined; }
    matches.sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length);
    return matches[0];
}

/** Modal yes/no confirmation; returns true only if the user picks `confirmLabel`. */
export async function confirm(message: string, confirmLabel: string): Promise<boolean> {
    const result = await vscode.window.showWarningMessage(message, { modal: true }, confirmLabel);
    return result === confirmLabel;
}

// The refresh callback is wired by registerCommands and invoked by `withProgress`
// after each successful git op, so the branches/tags views stay in sync.
let _refresh: (() => Promise<void>) | undefined;

/** Wire the post-operation refresh handler (called once from registerCommands). */
export function setRefresh(refresh: () => Promise<void>): void {
    _refresh = refresh;
}

/** Manually trigger the post-op refresh (for handlers that bypass `withProgress`). */
export function triggerRefresh(): Promise<void> {
    return _refresh ? _refresh() : Promise.resolve();
}

/**
 * Run `fn` under a progress notification. On success it triggers the shared
 * refresh; on failure it surfaces the error's stderr/message. Returns undefined
 * on error so callers can short-circuit. This is the unified place that ties
 * errors, progress UI, and refresh together for git operations.
 */
export async function withProgress<T>(title: string, fn: () => Promise<T>): Promise<T | undefined> {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, async () => {
        try {
            const result = await fn();
            await _refresh?.();
            return result;
        } catch (e: any) {
            const msg = e.stderr ?? e.message ?? String(e);
            vscode.window.showErrorMessage(String(msg).trim());
            return undefined;
        }
    });
}
