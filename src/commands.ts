import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { BranchItem, HiddenRepos, RepoItem } from './branchTreeProvider';
import { Branch, GitApi, Ref, Repository } from './gitApi';

const execFileAsync = promisify(execFile);

function getGitPath(): string {
    return vscode.workspace.getConfiguration('git').get<string>('path') || 'git';
}

async function runGit(repo: Repository, args: string[]): Promise<{ stdout: string; stderr: string }> {
    const cwd = repo.rootUri.fsPath;
    const result = await execFileAsync(getGitPath(), args, { cwd });
    // Notify the built-in git extension to refresh its internal state
    await vscode.commands.executeCommand('git.refresh');
    return result;
}

function parseRemoteBranch(repo: Repository, ref: Ref): { remote: string; branch: string } {
    const fullName = ref.name ?? '';

    // ref.remote is the authoritative remote name set by the git extension
    if (ref.remote) {
        const branch = fullName.startsWith(ref.remote + '/')
            ? fullName.slice(ref.remote.length + 1)
            : fullName;
        return { remote: ref.remote, branch };
    }

    // Match against known remotes sorted longest-first (handles remotes with slashes)
    const remotes = [...repo.state.remotes].sort((a, b) => b.name.length - a.name.length);
    for (const r of remotes) {
        if (fullName.startsWith(r.name + '/')) {
            return { remote: r.name, branch: fullName.slice(r.name.length + 1) };
        }
    }

    // Split on first slash
    const idx = fullName.indexOf('/');
    if (idx !== -1) {
        return { remote: fullName.slice(0, idx), branch: fullName.slice(idx + 1) };
    }

    // Last resort: use first configured remote
    const firstRemote = repo.state.remotes[0]?.name ?? 'origin';
    return { remote: firstRemote, branch: fullName };
}

async function pickRepo(repos: Repository[]): Promise<Repository | undefined> {
    const picked = await vscode.window.showQuickPick(
        repos.map(r => ({ label: r.rootUri.path.split('/').pop() ?? '', repo: r })),
        { placeHolder: 'Select repository' }
    );
    return picked?.repo;
}

// Finds the open repository that contains `uri`. For nested repos the deepest
// (longest root) match wins. Case-folded to behave on case-insensitive systems.
function findRepoForFile(repos: Repository[], uri: vscode.Uri): Repository | undefined {
    const file = uri.fsPath.toLowerCase();
    const matches = repos.filter(r => {
        const root = r.rootUri.fsPath.toLowerCase();
        return file === root || file.startsWith(root + path.sep);
    });
    if (matches.length === 0) { return undefined; }
    matches.sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length);
    return matches[0];
}

async function confirm(message: string, confirmLabel: string): Promise<boolean> {
    const result = await vscode.window.showWarningMessage(message, { modal: true }, confirmLabel);
    return result === confirmLabel;
}

let _refresh: (() => Promise<void>) | undefined;

async function withProgress<T>(title: string, fn: () => Promise<T>): Promise<T | undefined> {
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

// ---- History webview helpers ----

function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const ICON_BRANCH = '<svg class="ref-icon" viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path fill="currentColor" d="M11.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zm-2.25.75a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.49 2.49 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25zM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zM3.5 3.25a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0z"/></svg>';
const ICON_TAG = '<svg class="ref-icon" viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path fill="currentColor" d="M1 2.75A1.75 1.75 0 0 1 2.75 1h5.586c.464 0 .909.184 1.237.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.586 5.586a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.75 1.75 0 0 1 1 8.336V2.75zM5 5a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"/></svg>';

function renderRefs(refs: string): string {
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

// ---- SVG graph lane renderer ----

const GRAPH_COLORS = ['#61afef', '#98c379', '#e5c07b', '#e06c75', '#c678dd', '#56b6c2', '#d19a66'];
const LANE_W = 14;
const ROW_H  = 22;
const DOT_R  = 3.5;

interface CommitData {
    hash: string;
    display: string;
    parents: string[];
    refs: string;
    subject: string;
    date: string;
    author: string;
}

interface RowLayout {
    col: number;
    color: string;
    colColors: string[];
    topLanes: (string | null)[];
    botLanes: (string | null)[];
    firstParentConvergesTo: number | null;
    mergeParents: { targetCol: number; color: string }[];
}

interface LayoutState {
    lanes: (string | null)[];
    laneColors: string[];
    nextColor: number;
}

function createLayoutState(): LayoutState {
    return { lanes: [], laneColors: [], nextColor: 0 };
}

function computeLayout(commits: CommitData[], state: LayoutState = createLayoutState(), flat = false): RowLayout[] {
    const lanes = state.lanes;
    const laneColors = state.laneColors;

    return commits.map(commit => {
        // File-scoped history is a sparse commit set: a commit's parent is usually
        // not among the listed commits, so the lane algorithm would reserve a lane
        // for that missing parent and draw a vertical line that never converges.
        // In flat mode we render each commit as a lone dot — no dangling edges.
        if (flat) {
            const color = laneColors[0] ?? GRAPH_COLORS[0];
            if (!laneColors[0]) { laneColors[0] = color; }
            return { col: 0, color, colColors: [color], topLanes: [null], botLanes: [null], firstParentConvergesTo: null, mergeParents: [] };
        }

        // Find or allocate a lane for this commit
        let col = lanes.indexOf(commit.hash);
        if (col === -1) {
            const free = lanes.indexOf(null);
            if (free !== -1) {
                col = free;
                laneColors[col] = GRAPH_COLORS[state.nextColor++ % GRAPH_COLORS.length];
            } else {
                col = lanes.length;
                lanes.push(null);
                laneColors.push(GRAPH_COLORS[state.nextColor++ % GRAPH_COLORS.length]);
            }
        }
        const color = laneColors[col];

        const topLanes: (string | null)[] = lanes.slice();
        while (topLanes.length <= col) { topLanes.push(null); }

        let firstParentConvergesTo: number | null = null;
        const mergeParents: { targetCol: number; color: string }[] = [];

        if (commit.parents.length === 0) {
            lanes[col] = null;
        } else {
            const p0Lane = lanes.indexOf(commit.parents[0]);
            if (p0Lane === -1 || p0Lane === col) {
                lanes[col] = commit.parents[0];
            } else {
                // First parent already tracked by another lane — converge
                lanes[col] = null;
                firstParentConvergesTo = p0Lane;
            }
            for (const p of commit.parents.slice(1)) {
                const pLane = lanes.indexOf(p);
                if (pLane !== -1) {
                    mergeParents.push({ targetCol: pLane, color: laneColors[pLane] ?? color });
                } else {
                    let newCol = lanes.indexOf(null);
                    if (newCol === -1) { newCol = lanes.length; lanes.push(null); }
                    if (!laneColors[newCol]) { laneColors[newCol] = GRAPH_COLORS[state.nextColor++ % GRAPH_COLORS.length]; }
                    lanes[newCol] = p;
                    mergeParents.push({ targetCol: newCol, color: laneColors[newCol] });
                }
            }
        }

        const botLanes: (string | null)[] = lanes.slice();
        while (botLanes.length <= col) { botLanes.push(null); }

        return { col, color, colColors: laneColors.slice(), topLanes, botLanes, firstParentConvergesTo, mergeParents };
    });
}

function renderRowSvg(row: RowLayout, svgWidth: number): string {
    const cx = row.col * LANE_W + LANE_W / 2;
    const cy = ROW_H / 2;
    const els: string[] = [];
    const maxJ = Math.max(row.topLanes.length, row.botLanes.length);

    // Pass-through verticals for other lanes
    for (let j = 0; j < maxJ; j++) {
        if (j === row.col) { continue; }
        const x   = j * LANE_W + LANE_W / 2;
        const top = j < row.topLanes.length ? row.topLanes[j] : null;
        const bot = j < row.botLanes.length ? row.botLanes[j] : null;
        const c   = (j < row.colColors.length ? row.colColors[j] : null) ?? GRAPH_COLORS[j % GRAPH_COLORS.length];
        if (top !== null && bot !== null) {
            els.push(`<line x1="${x}" y1="0" x2="${x}" y2="${ROW_H}" stroke="${c}" stroke-width="1.5" stroke-linecap="round"/>`);
        }
    }

    // Incoming line from above (to commit dot)
    if (row.topLanes[row.col] !== null) {
        els.push(`<line x1="${cx}" y1="0" x2="${cx}" y2="${cy}" stroke="${row.color}" stroke-width="1.5" stroke-linecap="round"/>`);
    }
    // Outgoing line below (first parent, same lane)
    if (row.botLanes[row.col] !== null) {
        els.push(`<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${ROW_H}" stroke="${row.color}" stroke-width="1.5" stroke-linecap="round"/>`);
    }
    // First parent converges to another lane
    if (row.firstParentConvergesTo !== null) {
        const tx = row.firstParentConvergesTo * LANE_W + LANE_W / 2;
        els.push(`<path d="M ${cx},${cy} C ${cx},${ROW_H} ${tx},${cy} ${tx},${ROW_H}" fill="none" stroke="${row.color}" stroke-width="1.5" stroke-linecap="round"/>`);
    }
    // Merge parents — bezier curves from dot to each parent lane bottom
    for (const mp of row.mergeParents) {
        const tx = mp.targetCol * LANE_W + LANE_W / 2;
        els.push(`<path d="M ${cx},${cy} C ${cx},${ROW_H} ${tx},${cy} ${tx},${ROW_H}" fill="none" stroke="${mp.color}" stroke-width="1.5" stroke-linecap="round"/>`);
    }
    // Commit dot (drawn last, appears on top)
    els.push(`<circle cx="${cx}" cy="${cy}" r="${DOT_R}" fill="${row.color}" stroke="var(--vscode-editor-background,#1e1e1e)" stroke-width="1.5"/>`);

    return `<svg width="${svgWidth}" height="${ROW_H}" style="display:block;overflow:visible" xmlns="http://www.w3.org/2000/svg">${els.join('')}</svg>`;
}

// Empty tree SHA — used as the "parent" when a commit has none (root commit).
// Diffing against this gives the full content of the commit's tree.
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

interface ChangedFile {
    status: string; // 'A' | 'M' | 'D' | 'R' | 'C' | 'T' (single letter from git)
    path: string;   // new path (or only path for non-renames)
    oldPath?: string; // original path for renames/copies
}

function parseNameStatusOutput(stdout: string): ChangedFile[] {
    const out: ChangedFile[] = [];
    for (const line of stdout.split('\n')) {
        if (!line) { continue; }
        const parts = line.split('\t');
        const rawStatus = parts[0] ?? '';
        const status = rawStatus[0] ?? '';
        if (status === 'R' || status === 'C') {
            out.push({ status, oldPath: parts[1] ?? '', path: parts[2] ?? '' });
        } else {
            out.push({ status, path: parts[1] ?? '' });
        }
    }
    return out;
}

async function getChangedFiles(repo: Repository, hash: string, parent: string | undefined, filePath?: string): Promise<ChangedFile[]> {
    const left = parent && parent.length > 0 ? parent : EMPTY_TREE_SHA;
    const args = ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', left, hash];
    if (filePath) { args.push('--', filePath); }
    const { stdout } = await execFileAsync(getGitPath(), args, { cwd: repo.rootUri.fsPath });
    return parseNameStatusOutput(stdout);
}

// Files differing between two arbitrary refs (used for range comparison: cmd+click in history).
async function getChangedFilesBetween(repo: Repository, leftRef: string, rightRef: string, filePath?: string): Promise<ChangedFile[]> {
    const args = ['diff', '--name-status', '-r', '-M', leftRef, rightRef];
    if (filePath) { args.push('--', filePath); }
    const { stdout } = await execFileAsync(getGitPath(), args, { cwd: repo.rootUri.fsPath });
    return parseNameStatusOutput(stdout);
}

// Full side-by-side diff for a single commit (vs. its first parent), showing only
// the changed hunks. Used by the history viewer's inline "double-click to diff" mode.
// The left side is the parent (old) and the right side is the commit (latest code).
// When `filePath` is given (file-scoped history) both the diff and the name-status
// lookup are restricted to that single path.
async function getCommitDiff(repo: Repository, hash: string, parent: string | undefined, filePath?: string): Promise<CompareFile[]> {
    const left = parent && parent.length > 0 ? parent : EMPTY_TREE_SHA;
    const args = ['diff', '-M', '-U3', left, hash];
    if (filePath) { args.push('--', filePath); }
    const { stdout } = await execFileAsync(getGitPath(), args, { cwd: repo.rootUri.fsPath, maxBuffer: SHOW_MAX_BUFFER });
    const map = parseUnifiedDiff(stdout);
    const nameStatus = await getChangedFiles(repo, hash, parent, filePath);
    return nameStatus.map(cf => {
        const parsed = map.get(cf.path)
            ?? { status: cf.status, path: cf.path, oldPath: cf.oldPath, binary: false, hunks: [] };
        parsed.status = cf.status;
        if (cf.oldPath) { parsed.oldPath = cf.oldPath; }
        return parsed;
    });
}

// Custom scheme so we have full control over content resolution.
// Built-in `git:` scheme's behavior for refs that don't contain the file is
// inconsistent across VS Code versions (sometimes returns empty, sometimes
// "file not found"). We run `git show <ref>:<path>` ourselves and return ''
// on failure so the diff side renders cleanly empty.
const COMMIT_FILE_SCHEME = 'gitbranches-show';
const SHOW_MAX_BUFFER = 64 * 1024 * 1024;

export class CommitFileContentProvider implements vscode.TextDocumentContentProvider {
    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const params = new URLSearchParams(uri.query);
        const repoRoot = params.get('repo') ?? '';
        const filePath = params.get('path') ?? '';
        const ref      = params.get('ref')  ?? '';
        console.log('[gitBranches] provideTextDocumentContent', { repoRoot, filePath, ref });
        if (!repoRoot || !filePath || !ref) { return ''; }
        try {
            const { stdout } = await execFileAsync(
                getGitPath(),
                ['show', `${ref}:${filePath}`],
                { cwd: repoRoot, maxBuffer: SHOW_MAX_BUFFER }
            );
            return stdout;
        } catch (e: any) {
            console.log('[gitBranches] git show failed for', `${ref}:${filePath}`, e?.message ?? e);
            return ''; // file doesn't exist at this ref → empty side
        }
    }
}

function buildCommitFileUri(repoRoot: string, filePath: string, ref: string, hash: string): vscode.Uri {
    // Embed the relative path in the URI's path so VS Code picks up the right
    // language for syntax highlighting; ref/repo go in the query.
    const shortHash = ref === EMPTY_TREE_SHA ? '∅' : ref.substring(0, 8);
    const query = new URLSearchParams({ repo: repoRoot, path: filePath, ref }).toString();
    return vscode.Uri.from({
        scheme: COMMIT_FILE_SCHEME,
        path: '/' + filePath,
        query,
        fragment: `${shortHash}|${hash.substring(0, 8)}`,
    });
}

async function openRangeFileDiff(
    repo: Repository,
    leftRef: string,
    rightRef: string,
    status: string,
    path: string,
    oldPath?: string,
): Promise<void> {
    const leftPath  = (status === 'R' || status === 'C') ? (oldPath ?? path) : path;
    const rightPath = path;
    const repoRoot = repo.rootUri.fsPath;

    // Use rightRef as the "hash" for the URI fragment (it's only display metadata).
    const leftUri  = buildCommitFileUri(repoRoot, leftPath,  leftRef,  rightRef);
    const rightUri = buildCommitFileUri(repoRoot, rightPath, rightRef, rightRef);

    const shortL = leftRef === EMPTY_TREE_SHA ? '∅' : leftRef.substring(0, 8);
    const shortR = rightRef.substring(0, 8);
    const label = (status === 'R' || status === 'C') && oldPath
        ? `${oldPath} → ${path} (${shortL}..${shortR})`
        : `${path} (${shortL}..${shortR})`;

    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, label, { preview: true });
}

async function openCommitFileDiff(
    _gitApi: GitApi,
    repo: Repository,
    hash: string,
    parent: string | undefined,
    status: string,
    path: string,
    oldPath?: string,
): Promise<void> {
    const leftRef = parent && parent.length > 0 ? parent : EMPTY_TREE_SHA;
    // For a single-commit view we still want the title to read "(shortHash)" not "(∅..shortHash)",
    // so go through a dedicated label path here while reusing the URI builder.
    const leftPath  = (status === 'R' || status === 'C') ? (oldPath ?? path) : path;
    const rightPath = path;
    const repoRoot = repo.rootUri.fsPath;

    const leftUri  = buildCommitFileUri(repoRoot, leftPath,  leftRef, hash);
    const rightUri = buildCommitFileUri(repoRoot, rightPath, hash,    hash);

    const shortHash = hash.substring(0, 8);
    const label = (status === 'R' || status === 'C') && oldPath
        ? `${oldPath} → ${path} (${shortHash})`
        : `${path} (${shortHash})`;

    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, label, { preview: true });
}

function renderCommitRows(commits: CommitData[], layouts: RowLayout[], svgWidth: number): string {
    return commits.map((c, i) => {
        const row = layouts[i];
        const parent = c.parents[0] ?? '';
        return `<tr class="commit-row" data-hash="${escapeHtml(c.hash)}" data-parent="${escapeHtml(parent)}" data-display="${escapeHtml(c.display)}" data-subject="${escapeHtml(c.subject)}" data-author="${escapeHtml(c.author)}">
  <td class="col-graph">${renderRowSvg(row, svgWidth)}</td>
  <td class="col-hash">${escapeHtml(c.display)}</td>
  <td class="col-subject" title="${escapeHtml(c.subject)}">${escapeHtml(c.subject)}</td>
  <td class="col-author">${escapeHtml(c.author)}</td>
  <td class="col-date">${escapeHtml(c.date)}</td>
  <td class="col-refs"><div class="refs-inner">${renderRefs(c.refs)}</div></td>
</tr>`;
    }).join('');
}

type GraphPos = 'left' | 'right' | 'off';
interface HistoryUiState {
    graphPos?: GraphPos;
    bottomFlex?: string; // CSS flex-basis value e.g. "240px"
}

const HISTORY_UI_STATE_KEY = 'gitBranches.historyUiState';
function readHistoryUiState(context: vscode.ExtensionContext): HistoryUiState {
    return context.workspaceState.get<HistoryUiState>(HISTORY_UI_STATE_KEY, {});
}
function writeHistoryUiState(context: vscode.ExtensionContext, patch: Partial<HistoryUiState>): Thenable<void> {
    const current = readHistoryUiState(context);
    return context.workspaceState.update(HISTORY_UI_STATE_KEY, { ...current, ...patch });
}

// Shown in the bottom-panel history view before any branch has been selected.
function placeholderHistoryHtml(cspSource: string): string {
    const csp = `default-src 'none'; style-src ${cspSource} 'unsafe-inline';`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
html, body { height: 100%; margin: 0; }
body {
    font-family: var(--vscode-font-family, sans-serif);
    color: var(--vscode-descriptionForeground);
    background: var(--vscode-editor-background);
    display: flex; align-items: center; justify-content: center;
    font-size: 12px; text-align: center; padding: 24px; line-height: 1.6;
}
strong { color: var(--vscode-foreground); }
</style></head>
<body><div>No branch selected yet.<br>Right-click a branch in the <strong>Branches</strong> view and choose <strong>View History</strong> to render its commit graph here.</div></body></html>`;
}

// Shown when loading a branch's history fails (mirrors the previous panel.dispose() error path).
function errorHistoryHtml(cspSource: string, message: string): string {
    const csp = `default-src 'none'; style-src ${cspSource} 'unsafe-inline';`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
html, body { height: 100%; margin: 0; }
body {
    font-family: var(--vscode-font-family, sans-serif);
    color: var(--vscode-errorForeground);
    background: var(--vscode-editor-background);
    font-size: 12px; padding: 16px; white-space: pre-wrap; word-break: break-word;
}
</style></head>
<body>Failed to load history:\n${escapeHtml(message)}</body></html>`;
}

function buildHistoryHtml(
    commits: CommitData[], layouts: RowLayout[], ref: string, cspSource: string,
    svgWidth: number, hasMore: boolean, scope: string, branches: string[],
    allSentinel: string, ui: HistoryUiState, filePath?: string,
): string {
    const rows = renderCommitRows(commits, layouts, svgWidth);

    const csp = `default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource} 'unsafe-inline'; img-src ${cspSource} data:;`;

    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; padding: 0;
    font-family: var(--vscode-editor-font-family, 'SF Mono', Menlo, Consolas, monospace);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    display: flex; flex-direction: column;
  }
  .top { flex: 1 1 60%; overflow: auto; min-height: 120px; }
  .splitter {
    flex: 0 0 5px; cursor: row-resize;
    background: var(--vscode-panel-border);
    user-select: none;
  }
  .splitter:hover { background: var(--vscode-focusBorder, #007fd4); }
  .bottom {
    flex: 0 0 40%; min-height: 80px; max-height: 80%;
    overflow: auto;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-top: 1px solid var(--vscode-panel-border);
  }
  .toolbar {
    position: sticky; top: 0; z-index: 10;
    padding: 6px 14px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border);
    font-size: 12px; font-weight: 600;
    color: var(--vscode-descriptionForeground);
    letter-spacing: 0.03em;
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  }
  .control-group { display: inline-flex; align-items: center; gap: 8px; }
  .control-group-right { margin-left: auto; }
  .branch-select {
    background: var(--vscode-input-background, var(--vscode-editor-background));
    color: var(--vscode-input-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 4px;
    font-family: inherit; font-size: 12px; font-weight: 600;
    padding: 2px 6px;
    max-width: 360px;
    cursor: pointer;
  }
  .branch-select:focus {
    outline: 1px solid var(--vscode-focusBorder); outline-offset: 0;
  }
  .history-search {
    background: var(--vscode-input-background, var(--vscode-editor-background));
    color: var(--vscode-input-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 4px;
    font-family: inherit; font-size: 12px; font-weight: 400;
    padding: 2px 8px;
    width: 240px; min-width: 120px;
    letter-spacing: 0;
  }
  .history-search:focus {
    outline: 1px solid var(--vscode-focusBorder); outline-offset: 0;
  }
  tr.commit-row.filtered-out { display: none; }

  /* Right-click context menu (custom — VS Code's webview default is minimal) */
  .ctx-menu {
    position: fixed; display: none; z-index: 100;
    min-width: 220px; padding: 4px 0;
    background: var(--vscode-menu-background, var(--vscode-editor-background));
    color: var(--vscode-menu-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border));
    border-radius: 4px;
    box-shadow: 0 4px 12px rgba(0,0,0,.3);
    font-size: 12px;
    user-select: none;
  }
  .ctx-menu .item {
    padding: 4px 16px; cursor: pointer; white-space: nowrap;
  }
  .ctx-menu .item:hover {
    background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground));
    color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground));
  }
  .ctx-menu .item.danger { color: var(--vscode-errorForeground, #cb2431); }
  .ctx-menu .sep { height: 1px; margin: 4px 0; background: var(--vscode-menu-separatorBackground, var(--vscode-panel-border)); }

  .toolbar-title { color: var(--vscode-descriptionForeground); }
  .toolbar-title > span { color: var(--vscode-foreground); }
  .file-chip {
    display: inline-flex; align-items: center; gap: 6px;
    max-width: 320px; padding: 0 2px 0 8px; margin-left: 2px;
    border-radius: 11px;
    background: var(--vscode-badge-background, rgba(128,128,128,.18));
    color: var(--vscode-badge-foreground, var(--vscode-foreground));
    font-size: 11px; line-height: 20px;
  }
  .file-chip-pre { color: var(--vscode-descriptionForeground); }
  .file-chip-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file-chip-clear {
    border: none; background: transparent; cursor: pointer; color: inherit;
    font-size: 14px; line-height: 1; padding: 2px 5px; border-radius: 8px; opacity: .65;
  }
  .file-chip-clear:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.25)); }
  .control-label {
    color: var(--vscode-descriptionForeground);
    font-weight: 500; font-size: 11px;
    letter-spacing: 0.02em;
  }
  .pill-switch {
    display: inline-flex;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 999px;
    overflow: hidden;
    background: var(--vscode-editor-background);
  }
  .pill-switch button {
    background: transparent; color: var(--vscode-foreground);
    border: 0; border-left: 1px solid var(--vscode-panel-border);
    padding: 2px 14px; font-size: 11px; line-height: 18px; font-weight: 500;
    cursor: pointer; font-family: inherit; letter-spacing: 0;
  }
  .pill-switch button:first-child { border-left: 0; }
  .pill-switch button:hover:not(.active):not(:disabled) { background: var(--vscode-list-hoverBackground); }
  .pill-switch button.active {
    background: var(--vscode-button-background, var(--vscode-list-activeSelectionBackground));
    color: var(--vscode-button-foreground, var(--vscode-list-activeSelectionForeground));
    cursor: default;
  }
  .pill-switch button:disabled { opacity: 0.6; cursor: wait; }
  table { border-collapse: collapse; width: max-content; min-width: 100%; }
  thead th {
    position: sticky; top: 38px; z-index: 9;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border);
    padding: 4px 10px;
    text-align: left; font-size: 11px; font-weight: 600;
    color: var(--vscode-descriptionForeground);
    letter-spacing: 0.06em; text-transform: uppercase;
    white-space: nowrap;
  }
  td { padding: 2px 10px; white-space: nowrap; vertical-align: middle; }
  tr.commit-row { cursor: pointer; }
  tr.commit-row:hover td { background: var(--vscode-list-hoverBackground); }
  tr.commit-row.selected td { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  tr.commit-row td { user-select: none; }
  /* Graph column: cap width so very-wide lane diagrams don't push subject/date off-screen;
     SVG inside scrolls horizontally if it exceeds the cap. */
  .col-graph {
    padding-left: 6px; padding-right: 4px;
    max-width: 200px; overflow-x: auto; overflow-y: hidden;
  }
  .col-graph::-webkit-scrollbar { height: 4px; }
  .col-graph::-webkit-scrollbar-thumb { background: var(--vscode-scrollbarSlider-background, rgba(128,128,128,.3)); }
  #graph-th { max-width: 200px; }

  /* Graph "off" — column hidden entirely */
  table.graph-off .col-graph,
  table.graph-off #graph-th { display: none; }

  /* Graph "right" — push the graph cell to the end via flex/order trick.
     Implemented in JS by moving the <td>/<th> DOM nodes, no CSS needed. */
  .col-hash   { color: #e5c07b; font-weight: bold; min-width: 7ch; }
  .col-refs   { min-width: 80px; max-width: 220px; }
  .col-refs .refs-inner { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .col-subject{ max-width: 560px; overflow: hidden; text-overflow: ellipsis; }
  .col-date   { color: var(--vscode-descriptionForeground); min-width: 100px; text-align: right; padding-right: 14px; }
  .col-author { color: #61afef; min-width: 100px; }
  .ref-pill {
    display: inline-flex; align-items: center; gap: 3px;
    padding: 0 5px; margin-right: 3px;
    border-radius: 8px;
    font-size: 10px; line-height: 14px; height: 14px;
    vertical-align: middle;
    max-width: 110px;
    border: 1px solid transparent;
  }
  .ref-pill > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ref-icon { flex: 0 0 auto; opacity: 0.85; }
  .ref-head   { background: rgba(86,182,194,.18);  color: #56b6c2; border-color: rgba(86,182,194,.35); font-weight: 600; }
  .ref-local  { background: rgba(152,195,121,.18); color: #98c379; border-color: rgba(152,195,121,.30); }
  .ref-remote { background: rgba(224,108,117,.16); color: #e06c75; border-color: rgba(224,108,117,.28); }
  .ref-tag    { background: rgba(229,192,123,.18); color: #e5c07b; border-color: rgba(229,192,123,.35); }

  .files-toolbar {
    position: sticky; top: 0; z-index: 5;
    padding: 6px 14px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border);
    font-size: 11px; font-weight: 600;
    color: var(--vscode-descriptionForeground);
    letter-spacing: 0.05em; text-transform: uppercase;
    display: flex; align-items: center; gap: 8px;
  }
  .files-toolbar .commit-info {
    text-transform: none; letter-spacing: 0;
    font-weight: normal; color: var(--vscode-foreground);
    flex: 1 1 auto; min-width: 0; display: flex; align-items: center;
    overflow: hidden; white-space: nowrap;
  }
  .files-toolbar .commit-info .subject {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
  }
  .files-toolbar .commit-info .hash { color: #e5c07b; font-weight: bold; margin-right: 6px; flex: 0 0 auto; }
  .files-empty {
    padding: 14px; color: var(--vscode-descriptionForeground);
    font-size: 12px;
  }
  .file-row {
    display: flex; align-items: center; gap: 8px;
    padding: 3px 14px; cursor: pointer;
    white-space: nowrap;
  }
  .file-row:hover { background: var(--vscode-list-hoverBackground); }
  .file-row .status {
    flex: 0 0 16px;
    text-align: center;
    font-weight: bold;
    font-size: 11px;
    border-radius: 3px;
    padding: 0 4px;
    line-height: 16px;
    color: #fff;
  }
  .file-row .status.A { background: #28a745; }
  .file-row .status.M { background: #d29922; }
  .file-row .status.D { background: #cb2431; }
  .file-row .status.R { background: #6f42c1; }
  .file-row .status.C { background: #6f42c1; }
  .file-row .status.T { background: #586069; }
  .file-row .path { overflow: hidden; text-overflow: ellipsis; }
  .file-row .dir  { color: var(--vscode-descriptionForeground); }
  .file-row .rename-from { color: var(--vscode-descriptionForeground); margin-right: 4px; }

  .load-more {
    padding: 10px 14px 24px;
    text-align: center;
  }
  .load-more button {
    background: var(--vscode-button-secondaryBackground, transparent);
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border: 1px solid var(--vscode-panel-border);
    padding: 5px 18px;
    border-radius: 3px;
    font-size: 12px;
    cursor: pointer;
    font-family: inherit;
  }
  .load-more button:hover:not(:disabled) {
    background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground));
  }
  .load-more button:disabled {
    opacity: 0.5; cursor: default;
  }
  .load-more .end-marker {
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
  }

  /* Files-toolbar view toggle (list ↔ inline diff) */
  .view-toggle {
    margin-left: auto;
    display: inline-flex;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 999px; overflow: hidden;
    background: var(--vscode-editor-background);
    text-transform: none; letter-spacing: 0;
  }
  .view-toggle button {
    background: transparent; color: var(--vscode-foreground);
    border: 0; border-left: 1px solid var(--vscode-panel-border);
    padding: 2px 12px; font-size: 11px; line-height: 18px; font-weight: 500;
    cursor: pointer; font-family: inherit; letter-spacing: 0;
  }
  .view-toggle button:first-child { border-left: 0; }
  .view-toggle button.active {
    background: var(--vscode-button-background, var(--vscode-list-activeSelectionBackground));
    color: var(--vscode-button-foreground, var(--vscode-list-activeSelectionForeground));
    cursor: default;
  }

  /* ---- Inline side-by-side commit diff (double-click a commit) ---- */
  .inline-diff .file { border-bottom: 8px solid var(--vscode-panel-border, #333); }
  .inline-diff .file-head {
    position: sticky; top: var(--toolbar-h, 34px); z-index: 10;
    display: flex; align-items: center; gap: 8px;
    padding: 5px 12px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-top: 1px solid var(--vscode-panel-border);
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .inline-diff .file-head .status {
    flex: 0 0 auto; font-weight: 700; font-size: 11px;
    border-radius: 3px; padding: 0 6px; line-height: 16px; color: #fff;
  }
  .inline-diff .file-head .status.A { background: #28a745; }
  .inline-diff .file-head .status.M { background: #d29922; }
  .inline-diff .file-head .status.D { background: #cb2431; }
  .inline-diff .file-head .status.R { background: #6f42c1; }
  .inline-diff .file-head .status.C { background: #6f42c1; }
  .inline-diff .file-head .status.T { background: #586069; }
  .inline-diff .file-head .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .inline-diff .file-head .dir { color: var(--vscode-descriptionForeground); }
  .inline-diff .file-head .old { color: var(--vscode-descriptionForeground); }
  .inline-diff .hunk { margin: 0; }
  .inline-diff .hunk-head {
    padding: 2px 12px; color: var(--vscode-descriptionForeground); font-size: 11px;
    background: var(--vscode-sideBar-background, rgba(128,128,128,.06));
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .inline-diff table.diff { border-collapse: collapse; width: 100%; table-layout: fixed; }
  .inline-diff table.diff td { padding: 0; vertical-align: top; width: 50%; }
  .inline-diff .line { display: flex; align-items: stretch; }
  .inline-diff .gutter {
    flex: 0 0 48px; width: 48px; min-width: 48px; text-align: right; padding: 0 6px;
    color: var(--vscode-descriptionForeground); user-select: none;
    border-right: 1px solid var(--vscode-panel-border); font-size: 11px;
  }
  .inline-diff .code {
    flex: 1 1 auto; min-width: 0; padding: 0 8px; white-space: pre-wrap; word-break: break-all;
    font-family: var(--vscode-editor-font-family, 'SF Mono', Menlo, Consolas, monospace); tab-size: 4; overflow-wrap: anywhere;
  }
  .inline-diff .col-left { border-right: 1px solid var(--vscode-panel-border); }
  .inline-diff td.del .code { background: rgba(224,108,117,.16); }
  .inline-diff td.del .gutter { background: rgba(224,108,117,.10); }
  .inline-diff td.add .code { background: rgba(152,195,121,.16); }
  .inline-diff td.add .gutter { background: rgba(152,195,121,.10); }
  .inline-diff td.empty .code { background: rgba(128,128,128,.05); }
  .inline-diff .bin { padding: 8px 12px; color: var(--vscode-descriptionForeground); font-style: italic; }
  .inline-diff .empty-diff { padding: 14px 12px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<div class="top">
  <div class="toolbar">
    <span class="toolbar-title">History ·</span>
    <select class="branch-select" id="branch-select" title="Choose which branch's history to show">
      ${(() => {
        // Top entry: the ref the user opened from (always shown, even if remote)
        const opts: string[] = [];
        const seen = new Set<string>();
        opts.push(`<option value="${escapeHtml(ref)}"${scope === ref ? ' selected' : ''}>${escapeHtml(ref)}</option>`);
        seen.add(ref);
        for (const b of branches) {
          if (seen.has(b)) { continue; }
          seen.add(b);
          opts.push(`<option value="${escapeHtml(b)}"${scope === b ? ' selected' : ''}>${escapeHtml(b)}</option>`);
        }
        opts.push(`<option value="${escapeHtml(allSentinel)}"${scope === allSentinel ? ' selected' : ''}>-- ALL --</option>`);
        return opts.join('\n      ');
      })()}
    </select>
    ${filePath ? (() => {
        const short = filePath.split('/').pop() || filePath;
        return `<span class="file-chip" title="File-scoped history: ${escapeHtml(filePath)}"><span class="file-chip-pre">File</span><span class="file-chip-label">${escapeHtml(short)}</span><button type="button" class="file-chip-clear" id="clear-file" title="Show full branch history" aria-label="Clear file filter">×</button></span>`;
    })() : ''}
    <input type="search" class="history-search" id="history-search" placeholder="Filter: subject / author / hash" autocomplete="off" spellcheck="false" />
    <div class="control-group control-group-right">
      <span class="control-label">Graph:</span>
      <div class="pill-switch" id="graph-switch">
        <button type="button" data-graph="left"${(ui.graphPos ?? 'left') === 'left' ? ' class="active"' : ''}>Left</button>
        <button type="button" data-graph="right"${ui.graphPos === 'right' ? ' class="active"' : ''}>Right</button>
        <button type="button" data-graph="off"${ui.graphPos === 'off' ? ' class="active"' : ''}>Off</button>
      </div>
    </div>
  </div>
  <table${ui.graphPos === 'off' ? ' class="graph-off"' : ''}>
    <thead>
      <tr>
        <th id="graph-th" style="min-width:${svgWidth + 16}px"></th>
        <th>Hash</th>
        <th>Message</th>
        <th>Author</th>
        <th style="text-align:right;padding-right:14px">Date</th>
        <th>Refs</th>
      </tr>
    </thead>
    <tbody id="commits">${rows}</tbody>
  </table>
  <div class="load-more" id="load-more">
    ${hasMore
      ? `<button id="load-more-btn">Load more (${commits.length} loaded)</button>`
      : `<span class="end-marker">— end of history (${commits.length} commits) —</span>`}
  </div>
</div>
<div class="splitter" id="splitter"></div>
<div class="bottom"${ui.bottomFlex ? ` style="flex-basis:${escapeHtml(ui.bottomFlex)};"` : ''}>
  <div class="files-toolbar">
    <span>Files Changed</span>
    <span class="commit-info" id="commit-info"></span>
    <div class="view-toggle" id="view-toggle">
      <button type="button" data-view="list" class="active">文件</button>
      <button type="button" data-view="diff">新标签</button>
    </div>
  </div>
  <div id="files"><div class="files-empty">Select a commit to view its changed files.</div></div>
</div>

<div class="ctx-menu" id="commit-ctx-menu">
  <div class="item" data-action="copyHash">Copy hash</div>
  <div class="item" data-action="copyShortHash">Copy short hash</div>
  <div class="item" data-action="copySubject">Copy subject</div>
  <div class="sep"></div>
  <div class="item" data-action="checkout">Checkout this commit</div>
  <div class="item" data-action="createBranch">Create branch from here…</div>
  <div class="item" data-action="cherryPick">Cherry-pick</div>
  <div class="item" data-action="revert">Revert</div>
  <div class="sep"></div>
  <div class="item" data-action="resetSoft">Reset (soft) to here</div>
  <div class="item danger" data-action="resetHard">Reset (hard) to here</div>
  <div class="sep"></div>
  <div class="item" data-action="exportPatch">Export patch…</div>
  <div class="item" data-action="openInBrowser">Open commit in browser</div>
</div>

<div class="ctx-menu" id="multi-ctx-menu">
  <div class="item" data-action="exportPatch">Export as one patch…</div>
  <div class="item" data-action="copyHashes">Copy hashes</div>
</div>

<div class="ctx-menu" id="file-ctx-menu">
  <div class="item" data-action="fileHistory">Show file history</div>
</div>

<script>
window.__initialGraphPos = ${JSON.stringify(ui.graphPos ?? 'left')};
</script>
<script>
(function () {
  const vscode = acquireVsCodeApi();
  const commitsEl = document.getElementById('commits');
  const filesEl = document.getElementById('files');
  const infoEl = document.getElementById('commit-info');
  // Keep the inline-diff file headers docked *below* the sticky files-toolbar
  // (which shows the commit message) so a long message never overlaps the diff.
  const filesToolbarEl = document.querySelector('.files-toolbar');
  function syncToolbarHeight() {
    if (filesToolbarEl) {
      document.documentElement.style.setProperty('--toolbar-h', filesToolbarEl.offsetHeight + 'px');
    }
  }
  syncToolbarHeight();
  window.addEventListener('resize', syncToolbarHeight);
  let currentHash = null;
  let currentParent = null;
  let currentDisplay = null;
  let currentSubject = null;
  let viewMode = 'list'; // 'list' (file picker) | 'diff' (inline side-by-side)

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function splitPath(p) {
    const i = p.lastIndexOf('/');
    if (i === -1) { return { dir: '', name: p }; }
    return { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
  }

  function renderFiles(files) {
    if (!files.length) {
      filesEl.innerHTML = '<div class="files-empty">No files changed.</div>';
      return;
    }
    filesEl.innerHTML = files.map(f => {
      const sp = splitPath(f.path);
      const rename = (f.status === 'R' || f.status === 'C') && f.oldPath
        ? '<span class="rename-from">' + escapeHtml(f.oldPath) + ' →</span>'
        : '';
      return '<div class="file-row" data-path="' + escapeHtml(f.path) + '" data-old="' + escapeHtml(f.oldPath || '') + '" data-status="' + escapeHtml(f.status) + '">' +
        '<span class="status ' + escapeHtml(f.status) + '">' + escapeHtml(f.status) + '</span>' +
        rename +
        '<span class="path"><span class="dir">' + escapeHtml(sp.dir) + '</span>' + escapeHtml(sp.name) + '</span>' +
      '</div>';
    }).join('');
  }

  function setViewMode(mode) {
    viewMode = mode;
    const btns = document.querySelectorAll('#view-toggle button');
    btns.forEach(b => b.classList.toggle('active', b.dataset.view === mode));
  }

  // Inline side-by-side diff for a single commit (double-click a row).
  // Left column = parent (old), right column = commit (latest code); only changed hunks are shown.
  function diffHunkRows(hunk) {
    const rows = [];
    let li = hunk.leftStart, ri = hunk.rightStart;
    let lb = [], rb = [];
    function flush() {
      const n = Math.max(lb.length, rb.length);
      for (let k = 0; k < n; k++) { rows.push({ l: lb[k] || null, r: rb[k] || null }); }
      lb = []; rb = [];
    }
    for (const ln of hunk.lines) {
      if (ln.type === ' ') { flush(); rows.push({ l: { no: li++, text: ln.text, kind: 'ctx' }, r: { no: ri++, text: ln.text, kind: 'ctx' } }); }
      else if (ln.type === '-') { lb.push({ no: li++, text: ln.text, kind: 'del' }); }
      else { rb.push({ no: ri++, text: ln.text, kind: 'add' }); }
    }
    flush();
    return rows;
  }
  function renderDiffHunk(file, hunk) {
    const rows = diffHunkRows(hunk);
    const rowsHtml = rows.map(r => {
      const L = r.l, R = r.r;
      const td = (c, no, t) => '<td class="' + c + '"><div class="line"><div class="gutter">' + no + '</div><div class="code">' + escapeHtml(t) + '</div></div></td>';
      if (L && R) { return '<tr>' + td(L.kind, L.no, L.text) + td(R.kind, R.no, R.text) + '</tr>'; }
      if (L) { return '<tr>' + td(L.kind, L.no, L.text) + '<td class="empty"><div class="line"><div class="gutter"></div><div class="code"></div></div></td></tr>'; }
      return '<tr><td class="empty"><div class="line"><div class="gutter"></div><div class="code"></div></div></td>' + td(R.kind, R.no, R.text) + '</tr>';
    }).join('');
    const isRename = (file.status === 'R' || file.status === 'C') && file.oldPath;
    const head = isRename
      ? escapeHtml(file.oldPath) + ' → ' + escapeHtml(file.path)
      : '@@ -' + hunk.leftStart + ',' + hunk.leftCount + ' +' + hunk.rightStart + ',' + hunk.rightCount + ' @@';
    return '<div class="hunk"><div class="hunk-head"><span>' + head + '</span></div><table class="diff">' + rowsHtml + '</table></div>';
  }
  function renderDiffFile(file) {
    const sp = splitPath(file.path);
    let body;
    if (file.binary) { body = '<div class="bin">二进制文件不同（无法内联显示）</div>'; }
    else if (!file.hunks.length) { body = '<div class="empty-diff">无文本差异</div>'; }
    else { body = file.hunks.map(h => renderDiffHunk(file, h)).join(''); }
    const rename = (file.status === 'R' || file.status === 'C') && file.oldPath
      ? '<span class="old">' + escapeHtml(file.oldPath) + ' → </span>' : '';
    return '<div class="file"><div class="file-head">' +
      '<span class="status ' + escapeHtml(file.status) + '">' + escapeHtml(file.status) + '</span>' +
      rename +
      '<span class="name"><span class="dir">' + escapeHtml(sp.dir) + '</span>' + escapeHtml(sp.name) + '</span>' +
      '</div>' + body + '</div>';
  }
  function renderCommitDiff(files) {
    if (!files || !files.length) { filesEl.innerHTML = '<div class="files-empty">无文件改动。</div>'; return; }
    filesEl.innerHTML = '<div class="inline-diff">' + files.map(renderDiffFile).join('') + '</div>';
  }

  // Selection state — multi-select: plain click = single, ctrl/cmd+click = toggle, shift+click = contiguous range.
  let anchorRow = null; // last explicitly-clicked row, used as shift-range anchor
  let rangeMode = false;
  let rangeFrom = null; // older hash (left side of diff)
  let rangeTo = null;   // newer hash (right side of diff)

  function allRows() {
    return Array.from(commitsEl.querySelectorAll('tr.commit-row'));
  }
  function visibleRows() {
    return allRows().filter(r => !r.classList.contains('filtered-out'));
  }
  function selectedRows() {
    // DOM order: index 0 = newest (topo-order).
    return allRows().filter(r => r.classList.contains('selected'));
  }
  function clearSelection() {
    selectedRows().forEach(r => r.classList.remove('selected'));
    rangeMode = false;
    rangeFrom = null;
    rangeTo = null;
  }

  function updateDetailsFromSelection() {
    const sel = selectedRows();
    rangeMode = false;
    rangeFrom = null;
    rangeTo = null;
    if (sel.length === 0) {
      currentHash = null;
      currentParent = null;
      infoEl.textContent = '';
      filesEl.innerHTML = '<div class="files-empty">Select a commit to view its changed files.</div>';
      return;
    }
    if (sel.length === 1) {
      const row = sel[0];
      currentHash = row.dataset.hash;
      currentParent = row.dataset.parent || '';
      currentDisplay = row.dataset.display;
      currentSubject = row.dataset.subject;
      infoEl.innerHTML = '<span class="hash">' + escapeHtml(row.dataset.display) + '</span><span class="subject" title="' + escapeHtml(row.dataset.subject) + '">' + escapeHtml(row.dataset.subject) + '</span>';
      setViewMode('list');
      filesEl.innerHTML = '<div class="files-empty">Loading…</div>';
      vscode.postMessage({ type: 'selectCommit', hash: currentHash, parent: currentParent });
      return;
    }
    // Multi-selection: show diff between the oldest and the newest selected commit.
    const newerRow = sel[0];
    const olderRow = sel[sel.length - 1];
    rangeMode = true;
    rangeFrom = olderRow.dataset.hash;
    rangeTo   = newerRow.dataset.hash;
    currentHash = null;
    currentParent = null;
    const shortFrom = (olderRow.dataset.display || rangeFrom.slice(0, 8));
    const shortTo   = (newerRow.dataset.display || rangeTo.slice(0, 8));
    infoEl.innerHTML =
      '<span class="hash">' + escapeHtml(shortFrom) + '..' + escapeHtml(shortTo) + '</span>' +
      sel.length + ' commits selected — diff between oldest and newest';
    filesEl.innerHTML = '<div class="files-empty">Loading…</div>';
    vscode.postMessage({ type: 'selectRange', fromHash: rangeFrom, toHash: rangeTo });
  }

  commitsEl.addEventListener('click', (e) => {
    const row = e.target.closest('tr.commit-row');
    if (!row) { return; }
    const ctrl = e.metaKey || e.ctrlKey;
    const shift = e.shiftKey;

    if (shift && anchorRow && anchorRow !== row) {
      // Shift+click: select the contiguous (visible) range between anchor and this row.
      const rows = visibleRows();
      const a = rows.indexOf(anchorRow);
      const b = rows.indexOf(row);
      if (a !== -1 && b !== -1) {
        const lo = Math.min(a, b), hi = Math.max(a, b);
        if (!ctrl) { clearSelection(); }
        for (let i = lo; i <= hi; i++) { rows[i].classList.add('selected'); }
        updateDetailsFromSelection();
        return;
      }
    }

    if (ctrl) {
      // Ctrl/Cmd+click: toggle this row in/out of the selection.
      row.classList.toggle('selected');
      if (row.classList.contains('selected')) { anchorRow = row; }
      updateDetailsFromSelection();
      return;
    }

    // Plain click — single selection.
    clearSelection();
    row.classList.add('selected');
    anchorRow = row;
    updateDetailsFromSelection();
  });

  // Double-click a commit → inline side-by-side diff of all changed files (no file picking).
  commitsEl.addEventListener('dblclick', (e) => {
    const row = e.target.closest('tr.commit-row');
    if (!row) { return; }
    clearSelection();
    row.classList.add('selected');
    anchorRow = row;
    rangeMode = false; rangeFrom = null; rangeTo = null;
    currentHash = row.dataset.hash;
    currentParent = row.dataset.parent || '';
    currentDisplay = row.dataset.display;
    currentSubject = row.dataset.subject;
    infoEl.innerHTML = '<span class="hash">' + escapeHtml(currentDisplay) + '</span><span class="subject" title="' + escapeHtml(currentSubject) + '">' + escapeHtml(currentSubject) + '</span>';
    // Open the commit diff in its own tab instead of inline in this panel.
    vscode.postMessage({ type: 'openCommitDiffTab', hash: currentHash, parent: currentParent, display: currentDisplay, subject: currentSubject });
  });

  // Files-toolbar toggle: list (file picker) ↔ open diff in a new tab.
  const viewToggle = document.getElementById('view-toggle');
  if (viewToggle) {
    viewToggle.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (!btn) { return; }
      const mode = btn.dataset.view;
      if (mode === 'list') {
        setViewMode('list');
        if (currentHash && !rangeMode) {
          filesEl.innerHTML = '<div class="files-empty">Loading…</div>';
          vscode.postMessage({ type: 'selectCommit', hash: currentHash, parent: currentParent });
        }
      } else if (mode === 'diff') {
        if (!currentHash || rangeMode) { return; }
        // Open the commit diff in its own tab instead of inline in this panel.
        vscode.postMessage({ type: 'openCommitDiffTab', hash: currentHash, parent: currentParent, display: currentDisplay, subject: currentSubject });
      }
    });
  }

  filesEl.addEventListener('click', (e) => {
    const row = e.target.closest('.file-row');
    if (!row) { return; }
    if (rangeMode && rangeFrom && rangeTo) {
      vscode.postMessage({
        type: 'openFile',
        fromHash: rangeFrom,
        toHash: rangeTo,
        status: row.dataset.status,
        path: row.dataset.path,
        oldPath: row.dataset.old || undefined,
      });
    } else if (currentHash) {
      vscode.postMessage({
        type: 'openFile',
        hash: currentHash,
        parent: currentParent,
        status: row.dataset.status,
        path: row.dataset.path,
        oldPath: row.dataset.old || undefined,
      });
    }
  });

  const loadMoreEl = document.getElementById('load-more');
  const graphTh = document.getElementById('graph-th');
  let loadedCount = commitsEl.querySelectorAll('tr.commit-row').length;

  function attachLoadMoreHandler() {
    const btn = document.getElementById('load-more-btn');
    if (!btn) { return; }
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = 'Loading…';
      vscode.postMessage({ type: 'loadMore', skip: loadedCount });
    });
  }
  attachLoadMoreHandler();

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m?.type === 'files' && m.hash === currentHash && !rangeMode && viewMode === 'list') {
      if (m.error) {
        filesEl.innerHTML = '<div class="files-empty">' + escapeHtml(m.error) + '</div>';
      } else {
        renderFiles(m.files);
      }
    } else if (m?.type === 'commitDiff' && m.hash === currentHash && !rangeMode && viewMode === 'diff') {
      if (m.error) {
        filesEl.innerHTML = '<div class="files-empty">' + escapeHtml(m.error) + '</div>';
      } else {
        renderCommitDiff(m.files);
      }
    } else if (m?.type === 'rangeFiles' && rangeMode && m.fromHash === rangeFrom && m.toHash === rangeTo) {
      if (m.error) {
        filesEl.innerHTML = '<div class="files-empty">' + escapeHtml(m.error) + '</div>';
      } else {
        renderFiles(m.files);
      }
    } else if (m?.type === 'moreCommits') {
      // Append new rows
      const tmp = document.createElement('tbody');
      tmp.innerHTML = m.rowsHtml;
      while (tmp.firstChild) {
        commitsEl.appendChild(tmp.firstChild);
      }
      loadedCount += m.added;
      if (m.svgWidth && graphTh) {
        graphTh.style.minWidth = (m.svgWidth + 16) + 'px';
      }
      // Re-apply graph position so newly-appended rows match current setting
      applyGraphPosition(graphPos);
      applySearchFilter();
      // Replace load-more area content
      if (m.hasMore) {
        loadMoreEl.innerHTML = '<button id="load-more-btn">Load more (' + loadedCount + ' loaded)</button>';
        attachLoadMoreHandler();
      } else {
        loadMoreEl.innerHTML = '<span class="end-marker">— end of history (' + loadedCount + ' commits) —</span>';
      }
    } else if (m?.type === 'loadMoreError') {
      const btn = document.getElementById('load-more-btn');
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Load more — retry (error: ' + (m.error || 'unknown') + ')';
      }
      if (branchSelect) { branchSelect.disabled = false; }
    } else if (m?.type === 'resetCommits') {
      // Scope changed — replace all rows, reset selection & file panel
      commitsEl.innerHTML = m.rowsHtml;
      loadedCount = m.loadedCount;
      anchorRow = null;
      currentHash = null;
      currentParent = null;
      clearSelection();
      infoEl.textContent = '';
      filesEl.innerHTML = '<div class="files-empty">Select a commit to view its changed files.</div>';
      if (m.svgWidth && graphTh) {
        graphTh.style.minWidth = (m.svgWidth + 16) + 'px';
      }
      // Sync dropdown to confirmed scope, re-enable it
      if (branchSelect) {
        if (branchSelect.value !== m.scope) { branchSelect.value = m.scope; }
        branchSelect.disabled = false;
      }
      // Reset load-more area
      if (m.hasMore) {
        loadMoreEl.innerHTML = '<button id="load-more-btn">Load more (' + loadedCount + ' loaded)</button>';
        attachLoadMoreHandler();
      } else {
        loadMoreEl.innerHTML = '<span class="end-marker">— end of history (' + loadedCount + ' commits) —</span>';
      }
      // Re-apply graph position for the freshly-rendered rows
      applyGraphPosition(graphPos);
      applySearchFilter();
      // Scroll to top of the table for the new scope
      const topPane = document.querySelector('.top');
      if (topPane) { topPane.scrollTop = 0; }
    }
  });

  // Branch dropdown — picks a local branch ref or the "-- ALL --" sentinel.
  const branchSelect = document.getElementById('branch-select');
  if (branchSelect) {
    branchSelect.addEventListener('change', () => {
      const newScope = branchSelect.value;
      branchSelect.disabled = true;
      vscode.postMessage({ type: 'setScope', scope: newScope });
    });
  }

  // File-scope chip — clear the file filter and return to full branch history.
  const clearFileBtn = document.getElementById('clear-file');
  if (clearFileBtn) {
    clearFileBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'clearFileScope' });
    });
  }

  // Search box — client-side filter over already-loaded commits.
  const searchInput = document.getElementById('history-search');
  let searchQuery = '';
  function applySearchFilter(rows) {
    const q = searchQuery.trim().toLowerCase();
    const targets = rows || commitsEl.querySelectorAll('tr.commit-row');
    if (!q) {
      targets.forEach(tr => tr.classList.remove('filtered-out'));
      return;
    }
    targets.forEach(tr => {
      const hash    = (tr.dataset.hash    || '').toLowerCase();
      const display = (tr.dataset.display || '').toLowerCase();
      const subject = (tr.dataset.subject || '').toLowerCase();
      const author  = (tr.dataset.author  || '').toLowerCase();
      const match = hash.includes(q) || display.includes(q) || subject.includes(q) || author.includes(q);
      tr.classList.toggle('filtered-out', !match);
    });
  }
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      applySearchFilter();
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { searchInput.value = ''; searchQuery = ''; applySearchFilter(); }
    });
  }

  // Graph position switcher (left | right | off) — purely client-side DOM mutation.
  let graphPos = window.__initialGraphPos || 'left';
  function applyGraphPosition(pos) {
    graphPos = pos;
    const table = document.querySelector('.top table');
    if (!table) { return; }
    table.classList.toggle('graph-off', pos === 'off');

    const moveToLast = (pos === 'right');
    const moveCell = (row, cell) => {
      if (!cell) { return; }
      if (moveToLast && cell !== row.lastElementChild) {
        row.appendChild(cell);
      } else if (!moveToLast && cell !== row.firstElementChild) {
        row.insertBefore(cell, row.firstElementChild);
      }
    };

    // Header
    const theadRow = table.querySelector('thead tr');
    if (theadRow) { moveCell(theadRow, theadRow.querySelector('#graph-th')); }
    // Body rows
    commitsEl.querySelectorAll('tr.commit-row').forEach(tr => {
      moveCell(tr, tr.querySelector('.col-graph'));
    });

    // Update active button highlighting
    document.querySelectorAll('#graph-switch button').forEach(b => {
      b.classList.toggle('active', b.dataset.graph === pos);
    });
  }

  const graphSwitch = document.getElementById('graph-switch');
  if (graphSwitch) {
    graphSwitch.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-graph]');
      if (!btn || btn.classList.contains('active')) { return; }
      applyGraphPosition(btn.dataset.graph);
      vscode.postMessage({ type: 'saveUiState', patch: { graphPos: btn.dataset.graph } });
    });
  }

  // Right-click context menus (commit rows + file rows)
  const commitCtxMenu = document.getElementById('commit-ctx-menu');
  const multiCtxMenu = document.getElementById('multi-ctx-menu');
  const fileCtxMenu = document.getElementById('file-ctx-menu');
  let ctxTarget = null; // { kind: 'commit'|'multi'|'file', ... }

  function showCtxMenu(menu, x, y) {
    menu.style.display = 'block';
    // Position; clamp to viewport
    const w = menu.offsetWidth, h = menu.offsetHeight;
    const px = Math.min(x, window.innerWidth - w - 4);
    const py = Math.min(y, window.innerHeight - h - 4);
    menu.style.left = px + 'px';
    menu.style.top = py + 'px';
  }
  function hideCtxMenus() {
    commitCtxMenu.style.display = 'none';
    multiCtxMenu.style.display = 'none';
    fileCtxMenu.style.display = 'none';
    ctxTarget = null;
  }
  document.addEventListener('click', hideCtxMenus);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { hideCtxMenus(); } });
  window.addEventListener('blur', hideCtxMenus);

  commitsEl.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('tr.commit-row');
    if (!row) { return; }
    e.preventDefault();

    // If right-clicking a row outside the current selection, make it the sole selection.
    if (!row.classList.contains('selected')) {
      clearSelection();
      row.classList.add('selected');
      anchorRow = row;
      updateDetailsFromSelection();
    }

    const sel = selectedRows();
    if (sel.length > 1) {
      // Multi-selection menu (DOM order: index 0 = newest).
      ctxTarget = {
        kind: 'multi',
        hashes: sel.map(r => r.dataset.hash),
      };
      showCtxMenu(multiCtxMenu, e.clientX, e.clientY);
      return;
    }

    ctxTarget = {
      kind: 'commit',
      hash: row.dataset.hash,
      parent: row.dataset.parent || '',
      subject: row.dataset.subject || '',
      display: row.dataset.display || '',
    };
    showCtxMenu(commitCtxMenu, e.clientX, e.clientY);
  });

  commitCtxMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.item');
    if (!item || !ctxTarget || ctxTarget.kind !== 'commit') { return; }
    if (item.dataset.action === 'exportPatch') {
      vscode.postMessage({ type: 'exportPatch', hashes: [ctxTarget.hash] });
    } else {
      vscode.postMessage({
        type: 'commitAction',
        action: item.dataset.action,
        hash: ctxTarget.hash,
        parent: ctxTarget.parent,
        subject: ctxTarget.subject,
      });
    }
    hideCtxMenus();
  });

  multiCtxMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.item');
    if (!item || !ctxTarget || ctxTarget.kind !== 'multi') { return; }
    if (item.dataset.action === 'exportPatch') {
      vscode.postMessage({ type: 'exportPatch', hashes: ctxTarget.hashes });
    } else if (item.dataset.action === 'copyHashes') {
      vscode.postMessage({ type: 'copyHashes', hashes: ctxTarget.hashes });
    }
    hideCtxMenus();
  });

  filesEl.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.file-row');
    if (!row) { return; }
    e.preventDefault();
    ctxTarget = { kind: 'file', path: row.dataset.path };
    showCtxMenu(fileCtxMenu, e.clientX, e.clientY);
  });

  fileCtxMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.item');
    if (!item || !ctxTarget || ctxTarget.kind !== 'file') { return; }
    if (item.dataset.action === 'fileHistory') {
      vscode.postMessage({ type: 'openFileHistory', path: ctxTarget.path });
    }
    hideCtxMenus();
  });

  // Resizable splitter
  const splitter = document.getElementById('splitter');
  const topEl = document.querySelector('.top');
  const bottomEl = document.querySelector('.bottom');
  let dragging = false;
  splitter.addEventListener('mousedown', () => { dragging = true; document.body.style.cursor = 'row-resize'; });
  window.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false; document.body.style.cursor = '';
      // Persist final splitter position
      const flex = bottomEl.style.flexBasis;
      if (flex) { vscode.postMessage({ type: 'saveUiState', patch: { bottomFlex: flex } }); }
    }
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) { return; }
    const total = window.innerHeight;
    const bottomH = Math.max(80, Math.min(total - 120, total - e.clientY));
    bottomEl.style.flexBasis = bottomH + 'px';
    topEl.style.flexBasis = (total - bottomH - 5) + 'px';
    e.preventDefault();
  });

})();
</script>
</body></html>`;
}

// ---- Multi-file compare (Compare with Current) ----

interface CompareHunk {
    leftStart: number;
    leftCount: number;
    rightStart: number;
    rightCount: number;
    lines: { type: ' ' | '-' | '+'; text: string }[];
}

interface CompareFile {
    status: string;   // single-letter git status
    path: string;     // new path (right side / working tree)
    oldPath?: string;
    binary: boolean;
    hunks: CompareHunk[];
}

// Parse a full unified diff (`git diff -M -U3 <left>`) into per-file hunk lists.
function parseUnifiedDiff(stdout: string): Map<string, CompareFile> {
    const files = new Map<string, CompareFile>();
    const lines = stdout.split('\n');
    let current: CompareFile | null = null;
    let currentHunk: CompareHunk | null = null;

    const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

    for (const raw of lines) {
        if (raw.startsWith('diff --git')) {
            // Reset; actual path comes from the `+++ ` line or rename-to.
            current = null;
            currentHunk = null;
            continue;
        }
        if (raw.startsWith('rename from ') || raw.startsWith('rename to ')) {
            continue;
        }
        if (raw.startsWith('--- ')) {
            // e.g. "--- a/src/foo.ts"  or "--- /dev/null" (added file)
            const m = raw.match(/^--- (?:a\/)?(.+)$/);
            const p = m ? m[1] : '';
            if (p && p !== '/dev/null') {
                const existing = files.get(p);
                current = existing ?? { status: 'M', path: p, binary: false, hunks: [] };
                if (!existing) { files.set(p, current); }
                currentHunk = null;
            }
            continue;
        }
        if (raw.startsWith('+++ ')) {
            // e.g. "+++ b/src/foo.ts"  or "+++ /dev/null" (deleted file → use the --- path)
            const m = raw.match(/^\+\+\+ (?:b\/)?(.+)$/);
            const p = m ? m[1] : '';
            if (p && p !== '/dev/null') {
                const existing = files.get(p);
                current = existing ?? { status: 'M', path: p, binary: false, hunks: [] };
                if (!existing) { files.set(p, current); }
                currentHunk = null;
            }
            continue;
        }
        if (raw.startsWith('Binary files')) {
            if (current) { current.binary = true; }
            continue;
        }
        if (raw.startsWith('\\ No newline')) { continue; }
        if (raw.startsWith('index ') || raw.startsWith('similarity ') || raw.startsWith('dissimilarity ') || raw.startsWith('old mode') || raw.startsWith('new mode') || raw.startsWith('deleted file') || raw.startsWith('new file')) {
            continue;
        }

        const hm = raw.match(hunkRe);
        if (hm && current) {
            const leftStart = parseInt(hm[1], 10);
            const leftCount = hm[2] !== undefined ? parseInt(hm[2], 10) : 1;
            const rightStart = parseInt(hm[3], 10);
            const rightCount = hm[4] !== undefined ? parseInt(hm[4], 10) : 1;
            currentHunk = { leftStart, leftCount, rightStart, rightCount, lines: [] };
            current.hunks.push(currentHunk);
            continue;
        }

        if (currentHunk) {
            const t = raw.charAt(0);
            if (t === '-' || t === '+' || t === ' ') {
                currentHunk.lines.push({ type: t as ' ' | '-' | '+', text: raw.slice(1) });
            }
        }
    }

    return files;
}

// Standalone webview document for a single commit's diff, opened in its own tab.
// Left column = parent (old), right column = commit (latest code); only changed hunks are shown.
function buildCommitDiffHtml(
    display: string,
    subject: string,
    parentDisplay: string,
    files: CompareFile[],
    cspSource: string,
): string {
    const csp = `default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource} 'unsafe-inline';`;
    const filesJson = JSON.stringify(files).replace(/</g, '\\u003c');

    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; }
  html { height: 100%; }
  body {
    font-family: var(--vscode-editor-font-family, 'SF Mono', Menlo, Consolas, monospace);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    display: flex; flex-direction: column; min-height: 100%;
  }
  .toolbar {
    position: sticky; top: 0; z-index: 20; flex: 0 0 auto;
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    padding: 6px 12px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border);
    font-size: 12px;
  }
  .toolbar .title { font-weight: 600; color: var(--vscode-foreground); }
  .toolbar .hash { color: #e5c07b; font-weight: bold; }
  .toolbar .arrow { color: var(--vscode-descriptionForeground); }
  .toolbar .subject { color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .toolbar .legend { margin-left: auto; color: var(--vscode-descriptionForeground); font-size: 11px; }
  .toolbar .legend .l { color: #e06c75; font-weight: 700; }
  .toolbar .legend .r { color: #98c379; font-weight: 700; }

  /* ---- Inline side-by-side commit diff ---- */
  .inline-diff .file { border-bottom: 8px solid var(--vscode-panel-border, #333); }
  .inline-diff .file-head {
    position: sticky; top: var(--toolbar-h, 34px); z-index: 10;
    display: flex; align-items: center; gap: 8px;
    padding: 5px 12px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-top: 1px solid var(--vscode-panel-border);
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .inline-diff .file-head .status {
    flex: 0 0 auto; font-weight: 700; font-size: 11px;
    border-radius: 3px; padding: 0 6px; line-height: 16px; color: #fff;
  }
  .inline-diff .file-head .status.A { background: #28a745; }
  .inline-diff .file-head .status.M { background: #d29922; }
  .inline-diff .file-head .status.D { background: #cb2431; }
  .inline-diff .file-head .status.R { background: #6f42c1; }
  .inline-diff .file-head .status.C { background: #6f42c1; }
  .inline-diff .file-head .status.T { background: #586069; }
  .inline-diff .file-head .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .inline-diff .file-head .dir { color: var(--vscode-descriptionForeground); }
  .inline-diff .file-head .old { color: var(--vscode-descriptionForeground); }
  .inline-diff .hunk { margin: 0; }
  .inline-diff .hunk-head {
    padding: 2px 12px; color: var(--vscode-descriptionForeground); font-size: 11px;
    background: var(--vscode-sideBar-background, rgba(128,128,128,.06));
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .inline-diff table.diff { border-collapse: collapse; width: 100%; table-layout: fixed; }
  .inline-diff table.diff td { padding: 0; vertical-align: top; width: 50%; }
  .inline-diff .line { display: flex; align-items: stretch; }
  .inline-diff .gutter {
    flex: 0 0 48px; width: 48px; min-width: 48px; text-align: right; padding: 0 6px;
    color: var(--vscode-descriptionForeground); user-select: none;
    border-right: 1px solid var(--vscode-panel-border); font-size: 11px;
  }
  .inline-diff .code {
    flex: 1 1 auto; min-width: 0; padding: 0 8px; white-space: pre-wrap; word-break: break-all;
    font-family: var(--vscode-editor-font-family, 'SF Mono', Menlo, Consolas, monospace); tab-size: 4; overflow-wrap: anywhere;
  }
  .inline-diff .col-left { border-right: 1px solid var(--vscode-panel-border); }
  .inline-diff td.del .code { background: rgba(224,108,117,.16); }
  .inline-diff td.del .gutter { background: rgba(224,108,117,.10); }
  .inline-diff td.add .code { background: rgba(152,195,121,.16); }
  .inline-diff td.add .gutter { background: rgba(152,195,121,.10); }
  .inline-diff td.empty .code { background: rgba(128,128,128,.05); }
  .inline-diff .bin { padding: 8px 12px; color: var(--vscode-descriptionForeground); font-style: italic; }
  .inline-diff .empty-diff { padding: 14px 12px; color: var(--vscode-descriptionForeground); }
</style></head>
<body>
  <div class="toolbar">
    <span class="title">Commit</span>
    <span class="hash">${escapeHtml(display)}</span>
    <span class="arrow">·</span>
    <span class="subject" title="${escapeHtml(subject)}">${escapeHtml(subject)}</span>
    <span class="legend"><span class="l">■ ${escapeHtml(parentDisplay)} (old)</span> &nbsp; <span class="r">■ this commit (new)</span></span>
  </div>
  <div id="files"></div>
<script>
(function () {
  const files = ${filesJson};
  const filesEl = document.getElementById('files');
  const tb = document.querySelector('.toolbar');
  function syncToolbarHeight() {
    if (tb) { document.documentElement.style.setProperty('--toolbar-h', tb.offsetHeight + 'px'); }
  }
  syncToolbarHeight();
  window.addEventListener('resize', syncToolbarHeight);

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function splitPath(p) {
    const i = p.lastIndexOf('/');
    if (i === -1) { return { dir: '', name: p }; }
    return { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
  }
  function diffHunkRows(hunk) {
    const rows = [];
    let li = hunk.leftStart, ri = hunk.rightStart;
    let lb = [], rb = [];
    function flush() {
      const n = Math.max(lb.length, rb.length);
      for (let k = 0; k < n; k++) { rows.push({ l: lb[k] || null, r: rb[k] || null }); }
      lb = []; rb = [];
    }
    for (const ln of hunk.lines) {
      if (ln.type === ' ') { flush(); rows.push({ l: { no: li++, text: ln.text, kind: 'ctx' }, r: { no: ri++, text: ln.text, kind: 'ctx' } }); }
      else if (ln.type === '-') { lb.push({ no: li++, text: ln.text, kind: 'del' }); }
      else { rb.push({ no: ri++, text: ln.text, kind: 'add' }); }
    }
    flush();
    return rows;
  }
  function renderDiffHunk(file, hunk) {
    const rows = diffHunkRows(hunk);
    const rowsHtml = rows.map(r => {
      const L = r.l, R = r.r;
      const td = (c, no, t) => '<td class="' + c + '"><div class="line"><div class="gutter">' + no + '</div><div class="code">' + escapeHtml(t) + '</div></div></td>';
      if (L && R) { return '<tr>' + td(L.kind, L.no, L.text) + td(R.kind, R.no, R.text) + '</tr>'; }
      if (L) { return '<tr>' + td(L.kind, L.no, L.text) + '<td class="empty"><div class="line"><div class="gutter"></div><div class="code"></div></div></td></tr>'; }
      return '<tr><td class="empty"><div class="line"><div class="gutter"></div><div class="code"></div></div></td>' + td(R.kind, R.no, R.text) + '</tr>';
    }).join('');
    const isRename = (file.status === 'R' || file.status === 'C') && file.oldPath;
    const head = isRename
      ? escapeHtml(file.oldPath) + ' → ' + escapeHtml(file.path)
      : '@@ -' + hunk.leftStart + ',' + hunk.leftCount + ' +' + hunk.rightStart + ',' + hunk.rightCount + ' @@';
    return '<div class="hunk"><div class="hunk-head"><span>' + head + '</span></div><table class="diff">' + rowsHtml + '</table></div>';
  }
  function renderDiffFile(file) {
    const sp = splitPath(file.path);
    let body;
    if (file.binary) { body = '<div class="bin">Binary file changed (cannot display inline)</div>'; }
    else if (!file.hunks.length) { body = '<div class="empty-diff">No text changes</div>'; }
    else { body = file.hunks.map(h => renderDiffHunk(file, h)).join(''); }
    const rename = (file.status === 'R' || file.status === 'C') && file.oldPath
      ? '<span class="old">' + escapeHtml(file.oldPath) + ' → </span>' : '';
    return '<div class="file"><div class="file-head">' +
      '<span class="status ' + escapeHtml(file.status) + '">' + escapeHtml(file.status) + '</span>' +
      rename +
      '<span class="name"><span class="dir">' + escapeHtml(sp.dir) + '</span>' + escapeHtml(sp.name) + '</span>' +
      '</div>' + body + '</div>';
  }
  if (!files || !files.length) {
    filesEl.innerHTML = '<div class="empty-diff">No files changed.</div>';
  } else {
    filesEl.innerHTML = '<div class="inline-diff">' + files.map(renderDiffFile).join('') + '</div>';
  }
})();
</script>
</body></html>`;
}

function buildCompareHtml(
    leftLabel: string,
    rightLabel: string,
    files: CompareFile[],
    cspSource: string,
): string {
    const csp = `default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource} 'unsafe-inline';`;
    const filesJson = JSON.stringify(files).replace(/</g, '\\u003c');
    const leftJson = JSON.stringify(leftLabel).replace(/</g, '\\u003c');
    const rightJson = JSON.stringify(rightLabel).replace(/</g, '\\u003c');

    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font-family: var(--vscode-editor-font-family, 'SF Mono', Menlo, Consolas, monospace);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    display: flex; flex-direction: column;
  }
  .toolbar {
    position: sticky; top: 0; z-index: 20;
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    padding: 6px 12px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border);
    font-size: 12px;
  }
  .legend { display: inline-flex; align-items: center; gap: 6px; color: var(--vscode-descriptionForeground); }
  .legend .l { color: #e06c75; font-weight: 700; }
  .legend .r { color: #98c379; font-weight: 700; }
  .grow { flex: 1 1 auto; }
  .spacer { flex: 1 1 auto; }
  .hint {
    color: var(--vscode-descriptionForeground); font-size: 11px;
    border: 1px solid var(--vscode-panel-border); border-radius: 4px;
    padding: 2px 8px; white-space: nowrap;
  }
  .hint b { color: var(--vscode-foreground); }
  .filelist {
    position: sticky; top: 37px; z-index: 19;
    display: flex; gap: 6px; flex-wrap: wrap; align-items: center;
    padding: 5px 12px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .filelist .fcount { color: var(--vscode-descriptionForeground); font-size: 11px; margin-right: 4px; }
  .chip {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 1px 8px; border-radius: 999px; cursor: pointer;
    border: 1px solid var(--vscode-panel-border);
    font-size: 11px; background: var(--vscode-editor-background); color: var(--vscode-foreground);
    max-width: 280px;
  }
  .chip:hover { background: var(--vscode-list-hoverBackground); }
  .chip .st { font-weight: 700; }
  .chip .st.A { color: #98c379; }
  .chip .st.M { color: #e5c07b; }
  .chip .st.D { color: #e06c75; }
  .chip .st.R { color: #c678dd; }
  .chip .p { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .scroll { flex: 1 1 auto; overflow: auto; }
  .file {
    border-bottom: 8px solid var(--vscode-panel-border, #333);
  }
  .file-head {
    position: sticky; top: 0; z-index: 10;
    display: flex; align-items: center; gap: 8px;
    padding: 5px 12px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-top: 1px solid var(--vscode-panel-border);
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .file-head .status {
    flex: 0 0 auto; font-weight: 700; font-size: 11px;
    border-radius: 3px; padding: 0 6px; line-height: 16px; color: #fff;
  }
  .file-head .status.A { background: #28a745; }
  .file-head .status.M { background: #d29922; }
  .file-head .status.D { background: #cb2431; }
  .file-head .status.R { background: #6f42c1; }
  .file-head .status.C { background: #6f42c1; }
  .file-head .status.T { background: #586069; }
  .file-head .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file-head .dir { color: var(--vscode-descriptionForeground); }
  .file-head .grow { flex: 1 1 auto; }
  .accept-file {
    flex: 0 0 auto; cursor: pointer; font-size: 11px;
    border: 1px solid var(--vscode-panel-border); border-radius: 4px;
    padding: 1px 8px; color: var(--vscode-foreground);
    background: var(--vscode-button-secondaryBackground, transparent);
  }
  .accept-file:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
  .hunk {
    border-left: 3px solid transparent;
    margin: 0;
  }
  .hunk.current { border-left-color: var(--vscode-focusBorder, #007fd4); background: rgba(0,127,212,0.06); }
  .hunk-head {
    padding: 2px 12px; color: var(--vscode-descriptionForeground); font-size: 11px;
    background: var(--vscode-sideBar-background, rgba(128,128,128,.06));
    display: flex; align-items: center; gap: 8px;
  }
  .hunk-head .accept {
    cursor: pointer; border: 1px solid var(--vscode-panel-border); border-radius: 4px;
    padding: 0 6px; font-size: 10px; color: var(--vscode-foreground);
  }
  .hunk-head .accept:hover { background: var(--vscode-list-hoverBackground); }
  table.diff { border-collapse: collapse; width: 100%; table-layout: fixed; }
  table.diff td { padding: 0; vertical-align: top; width: 50%; }
  .line { display: flex; align-items: stretch; }
  .gutter {
    flex: 0 0 48px; width: 48px; min-width: 48px; text-align: right; padding: 0 6px;
    color: var(--vscode-descriptionForeground); user-select: none;
    border-right: 1px solid var(--vscode-panel-border);
    font-size: 11px;
  }
  .code {
    flex: 1 1 auto; min-width: 0; padding: 0 8px; white-space: pre-wrap; word-break: break-all; tab-size: 4;
    font-family: var(--vscode-editor-font-family, 'SF Mono', Menlo, Consolas, monospace);
    overflow-wrap: anywhere;
  }
  .col-left  { border-right: 1px solid var(--vscode-panel-border); }
  td.del  .code { background: rgba(224,108,117,.16); }
  td.del  .gutter { background: rgba(224,108,117,.10); }
  td.add  .code { background: rgba(152,195,121,.16); }
  td.add  .gutter { background: rgba(152,195,121,.10); }
  td.ctx  .code { color: var(--vscode-foreground); }
  td.empty .code { background: rgba(128,128,128,.05); }
  .bin { padding: 8px 12px; color: var(--vscode-descriptionForeground); font-style: italic; }
  .empty-diff { padding: 14px 12px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<div class="toolbar">
  <span class="legend"><span class="l">◀ ${escapeHtml(leftLabel)}</span> (对比分支) &nbsp;·&nbsp; <span class="r">${escapeHtml(rightLabel)} ▶</span> (当前分支)</span>
  <span class="spacer"></span>
  <span class="hint"><b>Alt</b>+<b>↓</b> 下一处差异 · <b>Alt</b>+<b>↑</b> 上一处 · <b>Alt</b>+<b>→</b> 采纳左侧代码</span>
</div>
<div class="filelist" id="filelist"><span class="fcount">加载中…</span></div>
<div class="scroll" id="scroll"></div>

<script>
(function () {
  const vscode = acquireVsCodeApi();
  const state = {
    files: ${filesJson},
    leftLabel: ${leftJson},
    rightLabel: ${rightJson},
  };
  const scrollEl = document.getElementById('scroll');
  const filelistEl = document.getElementById('filelist');

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function splitPath(p) {
    const i = p.lastIndexOf('/');
    if (i === -1) { return { dir: '', name: p }; }
    return { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
  }

  // Build aligned side-by-side rows from a hunk.
  function renderHunkRows(hunk) {
    const rows = [];
    let li = hunk.leftStart, ri = hunk.rightStart;
    let leftBuf = [], rightBuf = [];
    function flush() {
      const n = Math.max(leftBuf.length, rightBuf.length);
      for (let k = 0; k < n; k++) {
        rows.push({ left: leftBuf[k] || null, right: rightBuf[k] || null });
      }
      leftBuf = []; rightBuf = [];
    }
    for (const ln of hunk.lines) {
      if (ln.type === ' ') {
        flush();
        rows.push({
          left: { no: li++, text: ln.text, kind: 'ctx' },
          right: { no: ri++, text: ln.text, kind: 'ctx' },
        });
      } else if (ln.type === '-') {
        leftBuf.push({ no: li++, text: ln.text, kind: 'del' });
      } else {
        rightBuf.push({ no: ri++, text: ln.text, kind: 'add' });
      }
    }
    flush();
    return rows;
  }

  function renderHunk(file, hunk, globalIdx) {
    const rows = renderHunkRows(hunk);
    const rowsHtml = rows.map(r => {
      const L = r.left, R = r.right;
      let leftTd, rightTd;
      if (L && R) {
        leftTd  = '<td class="' + L.kind + '"><div class="line"><div class="gutter">' + L.no + '</div><div class="code">' + escapeHtml(L.text) + '</div></div></td>';
        rightTd = '<td class="' + R.kind + '"><div class="line"><div class="gutter">' + R.no + '</div><div class="code">' + escapeHtml(R.text) + '</div></div></td>';
      } else if (L) {
        leftTd  = '<td class="' + L.kind + '"><div class="line"><div class="gutter">' + L.no + '</div><div class="code">' + escapeHtml(L.text) + '</div></div></td>';
        rightTd = '<td class="empty"><div class="line"><div class="gutter"></div><div class="code"></div></div></td>';
      } else {
        leftTd  = '<td class="empty"><div class="line"><div class="gutter"></div><div class="code"></div></div></td>';
        rightTd = '<td class="' + R.kind + '"><div class="line"><div class="gutter">' + R.no + '</div><div class="code">' + escapeHtml(R.text) + '</div></div></td>';
      }
      return '<tr>' + leftTd + rightTd + '</tr>';
    }).join('');
    const isRename = (file.status === 'R' || file.status === 'C') && file.oldPath;
    const head = isRename
      ? escapeHtml(file.oldPath) + ' → ' + escapeHtml(file.path)
      : '@@ -' + hunk.leftStart + ',' + hunk.leftCount + ' +' + hunk.rightStart + ',' + hunk.rightCount + ' @@';
    return '<div class="hunk" data-file="' + escapeHtml(file.path) + '" data-index="' + globalIdx + '">' +
      '<div class="hunk-head"><span>' + head + '</span>' +
      '<span class="grow" style="flex:1"></span>' +
      '<span class="accept" data-accept="1">采纳左侧 (Alt→)</span></div>' +
      '<table class="diff">' + rowsHtml + '</table></div>';
  }

  function renderFileSection(file, idxStart) {
    const sp = splitPath(file.path);
    let body;
    if (file.binary) {
      body = '<div class="bin">二进制文件不同（无法内联显示）</div>';
    } else if (!file.hunks.length) {
      body = '<div class="empty-diff">无文本差异</div>';
    } else {
      body = file.hunks.map((h, i) => renderHunk(file, h, idxStart + i)).join('');
    }
    const rename = (file.status === 'R' || file.status === 'C') && file.oldPath
      ? '<span class="dir">' + escapeHtml(file.oldPath) + ' → </span>' : '';
    return '<div class="file" id="file-' + escapeHtml(encodeURIComponent(file.path)) + '">' +
      '<div class="file-head">' +
        '<span class="status ' + escapeHtml(file.status) + '">' + escapeHtml(file.status) + '</span>' +
        rename +
        '<span class="name"><span class="dir">' + escapeHtml(sp.dir) + '</span>' + escapeHtml(sp.name) + '</span>' +
        '<span class="grow"></span>' +
        '<span class="accept-file" data-accept-file="' + escapeHtml(file.path) + '">采纳文件 (取左侧)</span>' +
      '</div>' + body + '</div>';
  }

  let hunksEls = [];
  let currentHunk = -1;

  function renderAll() {
    let gi = 0;
    state.files.forEach(f => { f._hunkBase = gi; gi += f.hunks.length; });
    scrollEl.innerHTML = state.files.map(f => renderFileSection(f, f._hunkBase)).join('');
    reindex();
    renderFileList();
  }

  function renderFileList() {
    filelistEl.innerHTML = '<span class="fcount">' + state.files.length + ' 个文件变更</span>' +
      state.files.map(f => {
        const sp = splitPath(f.path);
        return '<span class="chip" data-jump="' + escapeHtml(encodeURIComponent(f.path)) + '">' +
          '<span class="st ' + escapeHtml(f.status) + '">' + escapeHtml(f.status) + '</span>' +
          '<span class="p">' + escapeHtml(sp.dir + sp.name) + '</span></span>';
      }).join('');
  }

  function reindex() {
    hunksEls = Array.from(scrollEl.querySelectorAll('.hunk'));
    if (currentHunk >= hunksEls.length) { currentHunk = hunksEls.length - 1; }
    if (currentHunk < 0 && hunksEls.length) { currentHunk = 0; setCurrent(0); }
  }

  function setCurrent(idx) {
    if (idx < 0 || idx >= hunksEls.length) { return; }
    hunksEls.forEach(h => h.classList.remove('current'));
    currentHunk = idx;
    const el = hunksEls[idx];
    if (el) { el.classList.add('current'); el.scrollIntoView({ block: 'center' }); }
  }
  function nextHunk() { setCurrent(Math.min(currentHunk + 1, hunksEls.length - 1)); }
  function prevHunk() { setCurrent(Math.max(currentHunk - 1, 0)); }

  function acceptCurrent() {
    const el = hunksEls[currentHunk];
    if (!el) { return; }
    const file = el.dataset.file;
    const index = parseInt(el.dataset.index, 10);
    vscode.postMessage({ type: 'acceptHunk', file: file, index: index });
  }

  scrollEl.addEventListener('click', (e) => {
    const accept = e.target.closest('[data-accept]');
    if (accept) {
      const hunkEl = accept.closest('.hunk');
      if (hunkEl) { vscode.postMessage({ type: 'acceptHunk', file: hunkEl.dataset.file, index: parseInt(hunkEl.dataset.index, 10) }); }
      return;
    }
    const acceptFile = e.target.closest('[data-accept-file]');
    if (acceptFile) {
      vscode.postMessage({ type: 'acceptFile', file: acceptFile.dataset.acceptFile });
      return;
    }
    const hunkEl = e.target.closest('.hunk');
    if (hunkEl) {
      const idx = hunksEls.indexOf(hunkEl);
      if (idx >= 0) { setCurrent(idx); }
    }
  });

  filelistEl.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-jump]');
    if (!chip) { return; }
    const id = 'file-' + chip.dataset.jump;
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView({ block: 'start' });
      const firstHunk = target.querySelector('.hunk');
      if (firstHunk) { const idx = hunksEls.indexOf(firstHunk); if (idx >= 0) { setCurrent(idx); } }
    }
  });

  window.addEventListener('keydown', (e) => {
    if (!e.altKey) { return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); nextHunk(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); prevHunk(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); acceptCurrent(); }
  });

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'fileUpdated' && m.file != null) {
      const f = state.files.find(x => x.path === m.file);
      if (f && m.hunks) {
        f.hunks = m.hunks;
        f.binary = !!m.binary;
        renderAll();
        const target = document.getElementById('file-' + encodeURIComponent(m.file));
        if (target) { target.scrollIntoView({ block: 'start' }); }
      }
    } else if (m.type === 'allUpdated') {
      state.files = m.files || state.files;
      renderAll();
    }
  });

  renderAll();
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body></html>`;
}

async function openComparePanel(repo: Repository, item: BranchItem): Promise<void> {
    const head = repo.state.HEAD?.name ?? 'HEAD';
    const leftRef = item.ref.name!;
    const cwd = repo.rootUri.fsPath;

    // 1) List changed files (left = other branch, right = current working tree)
    let nameStatus: ChangedFile[];
    try {
        const { stdout } = await execFileAsync(
            getGitPath(),
            ['diff', '-M', '--name-status', leftRef],
            { cwd }
        );
        nameStatus = parseNameStatusOutput(stdout);
    } catch (e: any) {
        vscode.window.showErrorMessage(String(e.stderr ?? e.message ?? e).trim());
        return;
    }
    if (nameStatus.length === 0) {
        vscode.window.showInformationMessage(`"${leftRef}" 与当前分支 "${head}" 没有差异。`);
        return;
    }

    // 2) Fetch full unified diff (only the changed parts)
    let patch = '';
    try {
        const { stdout } = await execFileAsync(
            getGitPath(),
            ['diff', '-M', '-U3', leftRef],
            { cwd, maxBuffer: SHOW_MAX_BUFFER }
        );
        patch = stdout;
    } catch (e: any) {
        vscode.window.showErrorMessage(String(e.stderr ?? e.message ?? e).trim());
        return;
    }

    const diffMap = parseUnifiedDiff(patch);
    // Merge status info into the parsed map (status keyed by new path)
    const files: CompareFile[] = nameStatus.map(cf => {
        const parsed = diffMap.get(cf.path) ?? { status: cf.status, path: cf.path, oldPath: cf.oldPath, binary: false, hunks: [] };
        parsed.status = cf.status;
        if (cf.oldPath) { parsed.oldPath = cf.oldPath; }
        return parsed;
    });

    const panel = vscode.window.createWebviewPanel(
        'gitBranchCompare',
        `Compare: ${leftRef} ↔ ${head}`,
        vscode.ViewColumn.Active,
        { enableScripts: true, retainContextWhenHidden: true }
    );

    panel.webview.html = buildCompareHtml(leftRef, head, files, panel.webview.cspSource);

    panel.webview.onDidReceiveMessage(async (msg) => {
        if (msg?.type === 'acceptFile') {
            const p = String(msg.file ?? '');
            if (!p) { return; }
            await applyFileFromLeft(repo, leftRef, p);
            await refreshFileHunks(repo, leftRef, p, panel, files);
        } else if (msg?.type === 'acceptHunk') {
            const p = String(msg.file ?? '');
            const gIdx = Number(msg.index ?? -1);
            if (!p || gIdx < 0) { return; }
            // Convert the global hunk index (across all files) to a per-file index.
            let base = 0;
            let target: CompareFile | undefined;
            let localIdx = -1;
            for (const f of files) {
                if (gIdx < base + f.hunks.length) { target = f; localIdx = gIdx - base; break; }
                base += f.hunks.length;
            }
            if (!target || localIdx < 0) { return; }
            await applyHunkFromLeft(repo, leftRef, target.path, localIdx, files);
            await refreshFileHunks(repo, leftRef, target.path, panel, files);
        }
    });
}

async function applyFileFromLeft(repo: Repository, leftRef: string, filePath: string): Promise<void> {
    const abs = path.join(repo.rootUri.fsPath, filePath);
    try {
        const { stdout } = await execFileAsync(getGitPath(), ['show', `${leftRef}:${filePath}`], { cwd: repo.rootUri.fsPath, maxBuffer: SHOW_MAX_BUFFER });
        await fs.promises.mkdir(path.dirname(abs), { recursive: true });
        await fs.promises.writeFile(abs, stdout, 'utf8');
    } catch {
        // left side has no such file → delete it from working tree
        try { await fs.promises.unlink(abs); } catch { /* ignore */ }
    }
}

async function applyHunkFromLeft(
    repo: Repository,
    leftRef: string,
    filePath: string,
    hunkIndex: number,
    files: CompareFile[],
): Promise<void> {
    const file = files.find(f => f.path === filePath);
    if (!file) { return; }
    // Renames/copies: take the whole file from the left branch.
    if (file.status === 'R' || file.status === 'C') {
        await applyFileFromLeft(repo, leftRef, filePath);
        return;
    }
    const hunk = file.hunks[hunkIndex];
    if (!hunk) { return; }
    const abs = path.join(repo.rootUri.fsPath, filePath);

    const readUtf8 = async (p: string) => (await fs.promises.readFile(p, 'utf8'));
    let rightContent: string;
    try {
        rightContent = await readUtf8(abs);
    } catch {
        rightContent = '';
    }
    let leftContent = '';
    try {
        const { stdout } = await execFileAsync(getGitPath(), ['show', `${leftRef}:${filePath}`], { cwd: repo.rootUri.fsPath, maxBuffer: SHOW_MAX_BUFFER });
        leftContent = stdout;
    } catch {
        leftContent = '';
    }

    const rightLines = rightContent.split('\n');
    const leftLines = leftContent.split('\n');

    const rStart = hunk.rightStart - 1;
    const rEnd = rStart + hunk.rightCount;
    const lStart = hunk.leftStart - 1;
    const lEnd = lStart + hunk.leftCount;

    const newLines = [
        ...rightLines.slice(0, rStart),
        ...leftLines.slice(lStart, lEnd),
        ...rightLines.slice(rEnd),
    ];
    const newContent = newLines.join('\n');

    // Whole-file deletion (e.g. status D with the entire file removed)
    if (newContent === '' && rightContent !== '') {
        try { await fs.promises.unlink(abs); } catch { /* ignore */ }
        return;
    }
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, newContent, 'utf8');
}

async function refreshFileHunks(repo: Repository, leftRef: string, filePath: string, panel: vscode.WebviewPanel, files: CompareFile[]): Promise<void> {
    try {
        let patch = '';
        try {
            const { stdout } = await execFileAsync(getGitPath(), ['diff', '-M', '-U3', leftRef, '--', filePath], { cwd: repo.rootUri.fsPath, maxBuffer: SHOW_MAX_BUFFER });
            patch = stdout;
        } catch {
            patch = '';
        }
        const map = parseUnifiedDiff(patch);
        const parsed = map.get(filePath) ?? { status: 'M', path: filePath, binary: false, hunks: [] };
        // Keep the extension-side model in sync so subsequent accepts use correct indices.
        const f = files.find(x => x.path === filePath);
        if (f) { f.hunks = parsed.hunks; f.binary = parsed.binary; }
        panel.webview.postMessage({ type: 'fileUpdated', file: filePath, hunks: parsed.hunks, binary: parsed.binary });
    } catch (e: any) {
        vscode.window.showErrorMessage(String(e.stderr ?? e.message ?? e).trim());
    }
}

export function registerCommands(
    context: vscode.ExtensionContext,
    gitApi: GitApi,
    refresh: () => Promise<void>,
    hiddenRepos: HiddenRepos,
): void {
    _refresh = refresh;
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
                    await _refresh?.();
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
                    await _refresh?.();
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

    const HISTORY_VIEW_TYPE = 'gitBranches.historyView';

    // Hosts the branch-history commit graph as a docked WebviewView in the
    // bottom panel (alongside Terminal / Output / Problems). The view is reused
    // across invocations: each "View History" call re-scopes the same view
    // instead of opening a new editor tab.
    class HistoryViewProvider implements vscode.WebviewViewProvider {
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
                context.subscriptions,
            );
            webviewView.onDidDispose(() => { this.view = undefined; }, undefined, context.subscriptions);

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

                const initialUi = readHistoryUiState(context);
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
            } else if (msg?.type === 'selectCommitDiff') {
                try {
                    const files = await getCommitDiff(repo, msg.hash, msg.parent, this.filePath);
                    view.webview.postMessage({ type: 'commitDiff', hash: msg.hash, files });
                } catch (e: any) {
                    view.webview.postMessage({ type: 'commitDiff', hash: msg.hash, files: [], error: String(e.stderr ?? e.message ?? e).trim() });
                }
            } else if (msg?.type === 'openCommitDiffTab') {
                // Commit diffs still open as an editor tab (double-click behaviour).
                try {
                    const files = await getCommitDiff(repo, msg.hash, msg.parent, this.filePath);
                    const diffPanel = vscode.window.createWebviewPanel(
                        'gitBranchCommitDiff',
                        `Commit: ${String(msg.display ?? msg.hash)}`,
                        vscode.ViewColumn.Active,
                        { enableScripts: true, retainContextWhenHidden: true }
                    );
                    diffPanel.webview.html = buildCommitDiffHtml(
                        String(msg.display ?? msg.hash),
                        String(msg.subject ?? ''),
                        String(msg.parentDisplay ?? msg.parent ?? ''),
                        files,
                        diffPanel.webview.cspSource
                    );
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
                } else {
                    await openCommitFileDiff(gitApi, repo, msg.hash, msg.parent, msg.status, msg.path, msg.oldPath);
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
                    await writeHistoryUiState(context, sanitized);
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
            } else if (msg?.type === 'copyHashes') {
                const hashes = Array.isArray(msg.hashes) ? msg.hashes.map(String).filter(Boolean) : [];
                if (hashes.length > 0) {
                    await vscode.env.clipboard.writeText(hashes.join('\n'));
                    vscode.window.showInformationMessage(`Copied ${hashes.length} commit hash(es).`);
                }
            }
        }
    }

    const historyView = new HistoryViewProvider();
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

    async function exportPatches(repo: Repository, hashes: string[]): Promise<void> {
        if (hashes.length === 0) { return; }

        // Webview sends hashes in DOM order (newest first) — export oldest first so
        // the merged patch keeps chronological commit order and `git am` applies cleanly.
        const ordered = [...hashes].reverse();

        // Default file name: single commit -> its short hash; multiple -> range.
        const shortFirst = ordered[0].substring(0, 8);
        const shortLast = ordered[ordered.length - 1].substring(0, 8);
        const defaultName = ordered.length === 1
            ? `${shortFirst}.patch`
            : `${shortFirst}..${shortLast}-${ordered.length}-commits.patch`;

        const target = await vscode.window.showSaveDialog({
            saveLabel: 'Export patch',
            title: `Export ${ordered.length} commit(s) into one patch`,
            defaultUri: vscode.Uri.joinPath(repo.rootUri, defaultName),
            filters: { 'Patch files': ['patch'], 'All files': ['*'] },
        });
        if (!target) { return; }
        const outFile = target.fsPath;

        await withProgress(`Exporting ${ordered.length} commit(s) into one patch...`, async () => {
            const parts: string[] = [];
            // Generate each commit's patch separately (works for non-contiguous
            // selections too) and concatenate into a single file.
            for (const h of ordered) {
                const { stdout } = await execFileAsync(
                    getGitPath(),
                    ['format-patch', '-1', '--stdout', h],
                    { cwd: repo.rootUri.fsPath, maxBuffer: 64 * 1024 * 1024 }
                );
                parts.push(stdout.trimEnd());
            }
            await fs.promises.writeFile(outFile, parts.join('\n\n') + '\n', 'utf8');

            const choice = await vscode.window.showInformationMessage(
                `Exported ${ordered.length} commit(s) into ${path.basename(outFile)}`,
                'Open File', 'Reveal'
            );
            if (choice === 'Open File') {
                await vscode.window.showTextDocument(vscode.Uri.file(outFile));
            } else if (choice === 'Reveal') {
                await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(outFile));
            }
        });
    }

    async function handleCommitAction(repo: Repository, msg: any): Promise<void> {
        const hash = String(msg.hash ?? '');
        if (!hash) { return; }
        const shortHash = hash.substring(0, 8);
        const subject = String(msg.subject ?? '');

        switch (msg.action) {
            case 'copyHash':
                await vscode.env.clipboard.writeText(hash);
                vscode.window.showInformationMessage(`Copied: ${hash}`);
                return;
            case 'copyShortHash':
                await vscode.env.clipboard.writeText(shortHash);
                vscode.window.showInformationMessage(`Copied: ${shortHash}`);
                return;
            case 'copySubject':
                await vscode.env.clipboard.writeText(subject);
                vscode.window.showInformationMessage('Copied commit subject.');
                return;
            case 'checkout': {
                const ok = await confirm(`Checkout ${shortHash}? This puts the repo in detached HEAD.`, 'Checkout');
                if (!ok) { return; }
                await withProgress(`Checking out ${shortHash}...`, () => repo.checkout(hash));
                return;
            }
            case 'createBranch': {
                const name = await vscode.window.showInputBox({
                    prompt: `New branch name (from ${shortHash})`,
                    validateInput: v => v.trim() ? undefined : 'Branch name cannot be empty',
                });
                if (!name) { return; }
                await withProgress(`Creating branch ${name.trim()}...`, () => repo.createBranch(name.trim(), true, hash));
                return;
            }
            case 'cherryPick': {
                const ok = await confirm(`Cherry-pick ${shortHash} onto current branch?`, 'Cherry-pick');
                if (!ok) { return; }
                await withProgress(`Cherry-picking ${shortHash}...`, () => runGit(repo, ['cherry-pick', hash]));
                return;
            }
            case 'revert': {
                const ok = await confirm(`Revert ${shortHash}? This creates a new commit that undoes it.`, 'Revert');
                if (!ok) { return; }
                await withProgress(`Reverting ${shortHash}...`, () => runGit(repo, ['revert', '--no-edit', hash]));
                return;
            }
            case 'resetSoft': {
                const ok = await confirm(`Reset --soft to ${shortHash}? Your working tree and index are kept.`, 'Reset Soft');
                if (!ok) { return; }
                await withProgress(`Resetting (soft) to ${shortHash}...`, () => runGit(repo, ['reset', '--soft', hash]));
                return;
            }
            case 'resetHard': {
                const ok = await confirm(`Reset --hard to ${shortHash}? ⚠ Discards ALL uncommitted changes.`, 'Reset Hard');
                if (!ok) { return; }
                await withProgress(`Resetting (hard) to ${shortHash}...`, () => runGit(repo, ['reset', '--hard', hash]));
                return;
            }
            case 'openInBrowser': {
                const url = await transformRemoteToWebCommitUrl(repo, hash);
                if (!url) {
                    vscode.window.showInformationMessage('No web URL could be derived from this repo’s remote.');
                    return;
                }
                await vscode.env.openExternal(vscode.Uri.parse(url));
                return;
            }
        }
    }

    async function transformRemoteToWebCommitUrl(repo: Repository, hash: string): Promise<string | undefined> {
        try {
            const remoteName = repo.state.remotes.find(r => r.name === 'origin')?.name ?? repo.state.remotes[0]?.name;
            if (!remoteName) { return undefined; }
            const { stdout } = await execFileAsync(getGitPath(), ['remote', 'get-url', remoteName], { cwd: repo.rootUri.fsPath });
            let url = stdout.trim();
            const sshMatch = url.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
            if (sshMatch) {
                url = `https://${sshMatch[1]}/${sshMatch[2]}`;
            } else if (url.startsWith('ssh://')) {
                url = url.replace(/^ssh:\/\/(?:[^@]+@)?/, 'https://');
            }
            if (url.endsWith('.git')) { url = url.slice(0, -4); }
            if (/bitbucket\.org/.test(url)) { return `${url}/commits/${hash}`; }
            return `${url}/commit/${hash}`;
        } catch {
            return undefined;
        }
    }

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

    async function getStashList(repo: Repository): Promise<{ label: string; index: number }[]> {
        const { stdout } = await execFileAsync(getGitPath(), ['stash', 'list', '--format=%gd: %s'], { cwd: repo.rootUri.fsPath });
        return stdout.trim().split('\n').filter(Boolean).map((line, i) => ({ label: line, index: i }));
    }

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
