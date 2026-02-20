"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const child_process_1 = require("child_process");
const path = __importStar(require("path"));
// ── State ────────────────────────────────────────────────────────────────────
let activeMergeProcess;
let lastBackupBranch = '';
// ── Helpers ───────────────────────────────────────────────────────────────────
function getRepoRoot() {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}
function getPythonCmd() {
    // Use 'python' on Windows, 'python3' on Mac/Linux
    return process.platform === 'win32' ? 'python' : 'python3';
}
function getScriptPath(context) {
    return context.asAbsolutePath(path.join('python', 'merge_monthly.py'));
}
function parseBranches(prompt) {
    const parts = prompt.trim().split(/\s+/).filter(Boolean);
    return {
        feature: parts[0] || 'feature-branch',
        main: parts[1] || 'origin/main'
    };
}
// ── Event → chat response renderer ───────────────────────────────────────────
function renderEvent(event, stream, repoRoot) {
    switch (event.type) {
        case 'step':
            stream.progress(`[${event.step}/${event.of}] ${event.msg}`);
            break;
        case 'ok':
            stream.markdown(`✅ ${event.msg}\n\n`);
            break;
        case 'warn':
            stream.markdown(`⚠️ ${event.msg}\n\n`);
            break;
        case 'info':
            stream.markdown(`> ${event.msg}\n\n`);
            break;
        case 'file':
            if (event.resolution === 'manual') {
                const fileUri = vscode.Uri.file(path.join(repoRoot, event.file));
                stream.markdown(`⚠️ **[manual]** `);
                stream.anchor(fileUri, event.file);
                stream.markdown(`\n\n`);
            }
            else {
                stream.markdown(`✅ **[${event.resolution}]** \`${event.file}\`\n\n`);
            }
            break;
        case 'summary':
            renderSummary(event, stream, repoRoot);
            break;
        case 'done':
            if (event.success) {
                stream.markdown(`\n---\n🎉 **Merge committed successfully.**\n\n`);
            }
            else {
                stream.markdown(`\n---\n❌ **Manual resolution required.** Resolve the files above, then:\n`);
                stream.markdown([
                    '```',
                    'git add <file>',
                    'git diff --diff-filter=U   # confirm zero unresolved',
                    'git commit',
                    '```',
                    '',
                    `To abort: \`git merge --abort && git checkout ${lastBackupBranch}\``,
                    ''
                ].join('\n'));
            }
            break;
        case 'error':
            stream.markdown(`\n❌ **Error:** ${event.msg}\n\n`);
            if (event.detail) {
                stream.markdown(`\`\`\`\n${event.detail}\n\`\`\`\n\n`);
            }
            break;
    }
}
function renderSummary(event, stream, repoRoot) {
    const manualColour = event.manual > 0 ? '🔴' : '🟢';
    stream.markdown([
        '\n---',
        '## Merge Summary',
        '',
        '| | Count | Resolved by |',
        '|---|---|---|',
        `| ✅ Total files touched | **${event.total}** | |`,
        `| ✅ Auto-resolved | **${event.auto}** | \`.gitattributes\` drivers |`,
        `| ✅ Rule-resolved | **${event.rule}** | \`conflict-map.txt\` |`,
        `| ${manualColour} Manual needed | **${event.manual}** | Action required |`,
        ''
    ].join('\n'));
    if (event.manualFiles.length > 0) {
        stream.markdown(`\n**Files requiring manual resolution** (click to open):\n\n`);
        for (const f of event.manualFiles) {
            const fileUri = vscode.Uri.file(path.join(repoRoot, f));
            stream.markdown(`- `);
            stream.anchor(fileUri, f);
            stream.markdown(`\n`);
        }
        stream.markdown('\n');
    }
}
// ── /run handler ──────────────────────────────────────────────────────────────
async function handleRun(request, stream, token, context) {
    const repoRoot = getRepoRoot();
    if (!repoRoot) {
        stream.markdown('❌ No workspace folder open. Open your git repository in VS Code first.');
        return { metadata: { command: 'run', success: false } };
    }
    if (activeMergeProcess) {
        stream.markdown('⚠️ A merge is already running. Use `@merge-tool /abort` to cancel it first.');
        return { metadata: { command: 'run', success: false } };
    }
    const { feature, main } = parseBranches(request.prompt);
    stream.markdown(`**Starting merge:** \`${main}\` → \`${feature}\`\n\n`);
    const scriptPath = getScriptPath(context);
    const pythonCmd = getPythonCmd();
    let summaryEvent;
    let doneEvent;
    await new Promise((resolve) => {
        const proc = (0, child_process_1.spawn)(pythonCmd, [
            scriptPath,
            '--feature', feature,
            '--main', main,
            '--repo-root', repoRoot,
            '--json'
        ]);
        activeMergeProcess = proc;
        let buffer = '';
        proc.stdout.on('data', (chunk) => {
            buffer += chunk.toString();
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? ''; // keep incomplete line for next chunk
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) {
                    continue;
                }
                try {
                    const event = JSON.parse(trimmed);
                    if (event.type === 'summary') {
                        summaryEvent = event;
                    }
                    if (event.type === 'done') {
                        doneEvent = event;
                        lastBackupBranch = event.backupBranch;
                    }
                    renderEvent(event, stream, repoRoot);
                }
                catch {
                    stream.markdown(`> ${trimmed}\n\n`);
                }
            }
        });
        proc.stderr.on('data', (chunk) => {
            stream.markdown(`> ⚠️ ${chunk.toString().trim()}\n\n`);
        });
        proc.on('close', () => {
            activeMergeProcess = undefined;
            resolve();
        });
        token.onCancellationRequested(() => {
            proc.kill();
            stream.markdown('\n⛔ Merge cancelled by user.\n');
            resolve();
        });
    });
    return {
        metadata: {
            command: 'run',
            success: doneEvent?.success ?? false,
            summary: summaryEvent,
            feature,
            main
        }
    };
}
// ── /abort handler ────────────────────────────────────────────────────────────
async function handleAbort(stream) {
    stream.progress('Aborting merge...');
    if (activeMergeProcess) {
        activeMergeProcess.kill();
        activeMergeProcess = undefined;
        stream.markdown('⛔ Running merge process killed.\n\n');
    }
    await new Promise((resolve) => {
        const proc = (0, child_process_1.spawn)('git', ['merge', '--abort'], {
            cwd: getRepoRoot()
        });
        proc.on('close', () => resolve());
    });
    stream.markdown('✅ `git merge --abort` completed.\n\n');
    if (lastBackupBranch) {
        stream.markdown(`To restore your branch from backup:\n\`\`\`\ngit checkout ${lastBackupBranch}\n\`\`\`\n`);
    }
    return { metadata: { command: 'abort' } };
}
// ── /status handler ───────────────────────────────────────────────────────────
async function handleStatus(stream, repoRoot) {
    stream.progress('Checking merge status...');
    const unresolved = await new Promise((resolve) => {
        let out = '';
        const proc = (0, child_process_1.spawn)('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: repoRoot });
        proc.stdout.on('data', (d) => { out += d.toString(); });
        proc.on('close', () => resolve(out.trim()));
    });
    const statusOutput = await new Promise((resolve) => {
        let out = '';
        const proc = (0, child_process_1.spawn)('git', ['status', '--short', '-uno'], { cwd: repoRoot });
        proc.stdout.on('data', (d) => { out += d.toString(); });
        proc.on('close', () => resolve(out.trim()));
    });
    if (!unresolved) {
        stream.markdown('✅ **No unresolved conflicts.** Working tree is clean.\n\n');
    }
    else {
        stream.markdown(`⚠️ **Unresolved conflicts (${unresolved.split('\n').length} files):**\n\n`);
        for (const f of unresolved.split('\n').filter(Boolean)) {
            const fileUri = vscode.Uri.file(path.join(repoRoot, f));
            stream.markdown(`- `);
            stream.anchor(fileUri, f);
            stream.markdown('\n');
        }
        stream.markdown('\n');
    }
    if (statusOutput) {
        stream.markdown('**Git status:**\n```\n' + statusOutput + '\n```\n');
    }
    return { metadata: { command: 'status' } };
}
// ── Activate ──────────────────────────────────────────────────────────────────
function activate(context) {
    const participant = vscode.chat.createChatParticipant('merge-tool.merge-tool', async (request, _context, stream, token) => {
        const repoRoot = getRepoRoot();
        switch (request.command) {
            case 'run':
                return handleRun(request, stream, token, context);
            case 'abort':
                return handleAbort(stream);
            case 'status':
                if (!repoRoot) {
                    stream.markdown('❌ No workspace folder open.');
                    return { metadata: { command: 'status' } };
                }
                return handleStatus(stream, repoRoot);
            default:
                stream.markdown([
                    '### Merge Tool',
                    '',
                    'Available commands:',
                    '',
                    '| Command | Description |',
                    '|---|---|',
                    '| `@merge-tool /run` | Start the monthly merge (defaults: `feature-branch` ← `origin/main`) |',
                    '| `@merge-tool /run my-branch origin/release` | Merge with custom branches |',
                    '| `@merge-tool /abort` | Abort the running merge and restore backup |',
                    '| `@merge-tool /status` | Show unresolved conflicts and git state |',
                    ''
                ].join('\n'));
                return { metadata: { command: 'help' } };
        }
    });
    // ── Followup chips ────────────────────────────────────────────────────────
    participant.followupProvider = {
        provideFollowups(result, _context, _token) {
            const cmd = result.metadata?.command;
            const success = result.metadata?.success;
            if (cmd === 'run' && !success) {
                return [
                    { prompt: '@merge-tool /status', label: '🔍 Check remaining conflicts' },
                    { prompt: '@merge-tool /abort', label: '⛔ Abort and restore backup' }
                ];
            }
            if (cmd === 'run' && success) {
                return [
                    { prompt: '@merge-tool /status', label: '🔍 Verify merge state' }
                ];
            }
            if (cmd === 'abort') {
                return [
                    { prompt: '@merge-tool /run', label: '🔄 Retry the merge' }
                ];
            }
            return [];
        }
    };
    context.subscriptions.push(participant);
}
function deactivate() {
    activeMergeProcess?.kill();
}
//# sourceMappingURL=extension.js.map