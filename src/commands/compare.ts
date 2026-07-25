// "Compare with Current" branch command.
//
// Lists files that differ between the selected branch and the working tree, then
// opens the picked file(s) as a native compare editor via `openCompareWithWorktree`
// (left = other branch, right = editable working-tree file). Single file opens
// directly; multiple files go through a multi-select QuickPick.

import * as vscode from 'vscode';
import { BranchItem } from '../branchTreeProvider';
import { Repository } from '../gitApi';
import { ChangedFile, execFileAsync, getGitPath, parseNameStatusOutput } from '../git/gitClient';
import { openCompareWithWorktree } from '../history/commitFileProvider';

export async function openComparePanel(repo: Repository, item: BranchItem): Promise<void> {
    const head = repo.state.HEAD?.name;
    if (!head) {
        vscode.window.showErrorMessage('No current branch.');
        return;
    }
    const leftRef = item.ref.name;
    if (!leftRef) {
        vscode.window.showErrorMessage('Selected ref has no name.');
        return;
    }

    // Files differing between the other branch (left) and the WORKING TREE (right).
    // The working tree is the editable right side, so changes can be applied inline.
    let files: ChangedFile[];
    try {
        const { stdout } = await execFileAsync(
            getGitPath(),
            ['diff', '-M', '--name-status', leftRef],
            { cwd: repo.rootUri.fsPath }
        );
        files = parseNameStatusOutput(stdout);
    } catch (e: any) {
        vscode.window.showErrorMessage(String(e.stderr ?? e.message ?? e).trim());
        return;
    }
    if (files.length === 0) {
        vscode.window.showInformationMessage(`"${leftRef}" 与当前分支 "${head}" 没有差异。`);
        return;
    }

    // Open each selected file as a NATIVE VS Code compare editor: left = other
    // branch (read-only), right = live working-tree file (editable). This supports
    // the built-in compareEditor.nextChange/previousChange shortcuts and the << / >>
    // transfer arrows for applying changes. With a single changed file skip the picker.
    const openOne = (f: ChangedFile): Promise<void> =>
        openCompareWithWorktree(repo, leftRef, f.status, f.path, f.oldPath);

    if (files.length === 1) {
        await openOne(files[0]);
        return;
    }

    const items = files.map(f => ({
        label: (f.status === 'R' || f.status === 'C') && f.oldPath
            ? `${f.oldPath} → ${f.path}`
            : f.path,
        description: f.status,
        file: f,
    }));
    const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `Compare "${leftRef}" ↔ working tree: pick file(s) to diff (${files.length} changed)`,
        canPickMany: true,
    });
    if (!picked || picked.length === 0) { return; }
    for (const p of picked) {
        await openOne(p.file);
    }
}
