# Merge Tool — VS Code Copilot Chat Participant

A VS Code extension that automates monthly branch merges directly from **Copilot Chat**. Type `@merge-tool /run` and the tool fetches, merges, resolves conflicts automatically, and prints a full summary — all without leaving VS Code.

---

## What Is This Tool

When maintaining a long-lived feature branch that periodically receives changes from `main`, manual merging is time-consuming and error-prone. This tool automates the entire process:

- **Fetches** the latest remote state
- **Creates a backup branch** before touching anything (safe to abort at any time)
- **Merges** `main` into your feature branch using `--no-commit --no-ff` (nothing is committed until you approve)
- **Auto-resolves** known file patterns via `.gitattributes` merge drivers (e.g. lock files always take `main`, in-house configs always stay yours)
- **Rule-resolves** remaining conflicts using `conflict-map.txt` (path-prefix → `ours`/`theirs`/`manual`)
- **Opens manual files** in the VS Code editor with a single click from the chat panel
- **Prints a summary** of every file: how many auto-resolved, rule-resolved, and still need manual work
- **Blocks commits** via a git hook if any unresolved conflicts remain

### Architecture

```
Copilot Chat (@merge-tool /run)
        │
        ▼
  extension.ts          ← TypeScript: routes commands, spawns subprocess, renders events
        │
        ▼
  merge_monthly.py      ← Python: all git logic, emits newline-delimited JSON events
        │
        ▼
  .gitattributes        ← Layer 1: merge drivers (ours-driver / theirs-driver / binary)
  conflict-map.txt      ← Layer 2: path-prefix rules (ours / theirs / manual)
  hooks/pre-merge-commit← Safety net: blocks git commit if conflicts remain
```

### Conflict Resolution Layers

| Layer | Mechanism | What it handles |
|---|---|---|
| 1 | `.gitattributes` merge drivers | Lock files, binaries, stable config patterns |
| 2 | `conflict-map.txt` rules | Path-prefix based ours/theirs decisions |
| 3 | Manual (you) | Genuinely new source code conflicts |

---

## Requirements

- **VS Code** `1.100.0` or later (required for Chat Participant API)
- **GitHub Copilot** extension installed and signed in
- **Python 3.10+** available as `python` (Windows) or `python3` (Mac/Linux)
- **Git** `2.23+` on PATH
- **Node.js** `18+` and **npm** (only needed to build from source)

---

## Installation

### Option A — Install from VSIX (Recommended)

The pre-built `.vsix` file is committed to this repository. Install it with one command:

```bash
code --install-extension path/to/merge-tool-1.0.0.vsix
```

Or via the VS Code UI:
1. Open the **Extensions** panel (`Ctrl+Shift+X`)
2. Click the `···` menu (top-right of the panel)
3. Select **Install from VSIX...**
4. Pick `merge-tool-1.0.0.vsix`

Restart VS Code after installation.

### Option B — Build from Source

```bash
# 1. Clone / open the repository containing merge-tool/
cd merge-tool

# 2. Install dependencies
npm install

# 3. Compile TypeScript
npm run compile

# 4. Package into a .vsix
echo y | npx vsce package --no-dependencies --allow-missing-repository

# 5. Install the produced .vsix
code --install-extension merge-tool-1.0.0.vsix
```

### Activate the Git Hook (Once Per Repo Clone)

Run this inside the target git repository to enable the safety hook that blocks commits with unresolved conflicts:

```bash
git config core.hooksPath ./merge-tool/hooks
```

### Register Merge Drivers (Once Per Repo Clone)

Add the following to the repository's `.git/config`:

```ini
[merge "ours-driver"]
    name = Always keep ours
    driver = true

[merge "theirs-driver"]
    name = Always take theirs
    driver = sh -c "cp '%B' '%A'"
```

Verify the drivers are working:

```bash
git check-attr merge -- package-lock.json
git check-attr merge -- config/production.env
```

---

## Configuration

### `.gitattributes` — Stable File Pattern Rules

Edit this file in the repository root to define which files always resolve to a specific side:

```gitattributes
# Always keep feature branch version
config/production.env        merge=ours-driver
src/customizations/**        merge=ours-driver

# Always take incoming version from main
package-lock.json            merge=theirs-driver
yarn.lock                    merge=theirs-driver

# Binary files — no merge possible
*.db          merge=binary
*.png         merge=binary
```

### `conflict-map.txt` — Path-Prefix Rules

Edit this file to define resolution rules for files not covered by `.gitattributes`:

```
# Format: <path-prefix> = <ours|theirs|manual>

# In-house configs — keep our version
config/production.env           = ours
src/inhouse/                    = ours

# Upstream files — take main's version
package-lock.json               = theirs
CHANGELOG.md                    = theirs

# Source code — resolve manually
src/app/                        = manual
src/lib/                        = manual
```

**Rules are matched top-down. The first matching prefix wins.**

---

## Usage

Open **Copilot Chat** (`Ctrl+Alt+I`) and use the `@merge-tool` participant.

### Commands

| Command | Description |
|---|---|
| `@merge-tool /run` | Start a merge using defaults (`feature-branch` ← `origin/main`) |
| `@merge-tool /run <feature> <main>` | Start a merge with custom branch names |
| `@merge-tool /status` | Show unresolved conflicts and current git state |
| `@merge-tool /abort` | Abort the running merge and print restore instructions |
| `@merge-tool` | Show the help/command reference |

### Examples

```
@merge-tool /run
@merge-tool /run dev/payments origin/release
@merge-tool /status
@merge-tool /abort
```

### What the Chat Panel Shows

During `/run`, the panel streams live output:

```
[1/6] Checking working tree is clean...
✅ Working tree is clean.

[2/6] Creating backup branch...
✅ Backup branch created: backup/feature-branch-202602

[3/6] Fetching remote and checking out feature-branch...
✅ On branch: feature-branch

[4/6] Merging origin/main (--no-commit --no-ff)...
> Conflicts in 8 file(s). Applying rules...

[5/6] Resolving conflicts via conflict-map.txt...
✅ [theirs]  package-lock.json
✅ [ours]    config/production.env
⚠️  [manual] src/app/Dashboard.tsx
⚠️  [manual] src/lib/api.ts

---
## Merge Summary
| | Count | Resolved by |
|---|---|---|
| ✅ Total files touched | 14 | |
| ✅ Auto-resolved | 6 | .gitattributes drivers |
| ✅ Rule-resolved | 6 | conflict-map.txt |
| 🔴 Manual needed | 2 | Action required |

Files requiring manual resolution (click to open):
- src/app/Dashboard.tsx
- src/lib/api.ts
```

Clicking a file link opens it directly in the VS Code editor.

### After Manual Resolution

Once you have resolved all remaining conflict markers:

```bash
git add src/app/Dashboard.tsx
git add src/lib/api.ts
git diff --diff-filter=U        # should return nothing
git commit
```

### Aborting and Restoring

If anything goes wrong, abort cleanly:

```bash
git merge --abort
git checkout backup/feature-branch-202602   # printed in the chat panel
```

---

## Using the Python Script Directly (Without VS Code)

The Python script works standalone in any terminal:

```bash
# Default branches
python merge-tool/python/merge_monthly.py

# Custom branches
python merge-tool/python/merge_monthly.py --feature dev/my-feature --main origin/release

# JSON output mode (used internally by the extension)
python merge-tool/python/merge_monthly.py --feature feature-branch --main origin/main --json

# All options
python merge-tool/python/merge_monthly.py --help
```

**Exit codes:**

| Code | Meaning |
|---|---|
| `0` | Merge fully resolved and committed |
| `1` | Pre-flight error (dirty tree, bad branch name, not a git repo) |
| `2` | Manual resolution required — files printed to stdout |

---

## Development

```bash
cd merge-tool

# Watch mode — recompiles on save
npm run watch

# Press F5 in VS Code to launch Extension Development Host
# Type @merge-tool in Copilot Chat to test

# Rebuild and repackage after changes
npm run compile
echo y | npx vsce package --no-dependencies --allow-missing-repository
code --install-extension merge-tool-1.0.0.vsix
```

### Project Structure

```
merge-tool/
├── merge-tool-1.0.0.vsix       ← installable package (committed to repo)
├── package.json                ← extension manifest, chatParticipants contribution
├── tsconfig.json               ← TypeScript config
├── LICENSE                     ← MIT
├── .vscodeignore               ← files excluded from the VSIX
├── .gitattributes              ← merge drivers for this repository
├── conflict-map.txt            ← path-prefix conflict resolution rules
├── .vscode/
│   ├── launch.json             ← F5 debug configuration
│   └── tasks.json              ← build and watch tasks
├── src/
│   └── extension.ts            ← VS Code extension entry point
│                                  registers @merge-tool chat participant
│                                  spawns Python subprocess
│                                  renders JSON events into chat panel
├── out/
│   └── extension.js            ← compiled output (generated, do not edit)
├── python/
│   └── merge_monthly.py        ← all git logic
│                                  plain text mode (terminal) + --json mode (extension)
└── hooks/
    └── pre-merge-commit        ← git hook: blocks commit if conflicts remain
```

---

## Troubleshooting

**`@merge-tool` does not appear in Copilot Chat**
- Ensure GitHub Copilot extension is installed and you are signed in
- Reload VS Code after installing the `.vsix`
- Check VS Code version is `≥ 1.100.0`

**`python: command not found` / `python3: command not found`**
- On Windows the extension tries `python`, on Mac/Linux it tries `python3`
- Verify with: `python --version` or `python3 --version`
- Ensure Python is on your system PATH

**Merge drivers not working (`.gitattributes` rules ignored)**
- Verify drivers are registered: `git check-attr merge -- package-lock.json`
- Re-add the `[merge "ours-driver"]` and `[merge "theirs-driver"]` sections to `.git/config`

**Hook not blocking commits**
- Verify: `git config core.hooksPath` — should return `./merge-tool/hooks`
- Re-run: `git config core.hooksPath ./merge-tool/hooks`

---

## License

MIT License

Copyright (c) 2026

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
