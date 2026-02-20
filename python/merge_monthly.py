#!/usr/bin/env python3
# merge_monthly.py
# Usage (plain text): python merge_monthly.py --feature my-branch --main origin/main
# Usage (JSON mode):  python merge_monthly.py --feature my-branch --main origin/main --json
# Exit codes: 0 = fully resolved and committed
#             1 = pre-flight error
#             2 = manual resolution required

import argparse
import json
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path

# ── ANSI colours (plain text mode only) ──────────────────────────────────────
CYAN   = "\033[96m"
YELLOW = "\033[93m"
GREEN  = "\033[92m"
RED    = "\033[91m"
GRAY   = "\033[90m"
RESET  = "\033[0m"
BOLD   = "\033[1m"

# Set after arg parse
JSON_MODE = False


def emit(event: dict) -> None:
    """Emit either a JSON event (agent mode) or coloured text (terminal mode)."""
    if JSON_MODE:
        print(json.dumps(event), flush=True)
        return

    t = event.get("type", "")
    if t == "step":
        print(f"\n{YELLOW}[{event['step']}/{event['of']}] {event['msg']}{RESET}")
    elif t == "ok":
        print(f"{GREEN}  OK  {event['msg']}{RESET}")
    elif t == "warn":
        print(f"{RED}  >>  {event['msg']}{RESET}")
    elif t == "info":
        print(f"{GRAY}      {event['msg']}{RESET}")
    elif t == "file":
        res = event.get("resolution", "")
        if res == "manual":
            print(f"{RED}  >>  [manual] {event['file']}{RESET}")
        else:
            print(f"{GREEN}  OK  [{res}] {event['file']}{RESET}")
    elif t == "summary":
        mc = RED if event.get("manual", 0) > 0 else GREEN
        print(f"\n{CYAN}{'='*54}{RESET}")
        print(f"{CYAN}{BOLD}  MERGE SUMMARY{RESET}")
        print(f"{CYAN}{'='*54}{RESET}")
        print(f"  Total files touched      : {BOLD}{event['total']}{RESET}")
        print(f"  {GREEN}Auto-resolved            : {event['auto']}  (by .gitattributes){RESET}")
        print(f"  {GREEN}Rule-resolved            : {event['rule']}  (by conflict-map.txt){RESET}")
        print(f"  {mc}Manual resolution needed : {event['manual']}{RESET}")
        print(f"{CYAN}{'─'*54}{RESET}")
        if event.get("manualFiles"):
            print(f"  {RED}Files requiring manual resolution:{RESET}")
            for f in event["manualFiles"]:
                print(f"    {RED}- {f}{RESET}")
        print(f"{CYAN}{'='*54}{RESET}")
    elif t == "done":
        if event.get("success"):
            print(f"\n{GREEN}{BOLD}[COMPLETE] Merge committed successfully.{RESET}")
        else:
            print(f"\n{RED}{BOLD}[ACTION REQUIRED] Resolve files listed above, then:{RESET}")
            print(f"""
  1.  git add <file>
  2.  git diff --diff-filter=U   (confirm zero unresolved)
  3.  git commit

  To abort: git merge --abort && git checkout {event.get('backupBranch', '')}
""")
    elif t == "error":
        print(f"{RED}{BOLD}ERROR: {event['msg']}{RESET}")
        if event.get("detail"):
            print(f"{RED}{event['detail']}{RESET}")
    elif t == "log":
        print(event.get("msg", ""))


# ── Git helpers ───────────────────────────────────────────────────────────────
def git(args: list[str], check: bool = True, capture: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git"] + args,
        capture_output=capture,
        text=True,
        check=check
    )


def git_lines(args: list[str]) -> list[str]:
    result = git(args, check=False)
    return [ln for ln in result.stdout.splitlines() if ln.strip()]


def git_fail(result: subprocess.CompletedProcess, msg: str) -> None:
    emit({"type": "error", "msg": msg, "detail": result.stderr.strip()})
    sys.exit(1)


def get_repo_root(repo_root_arg: str | None) -> Path:
    if repo_root_arg:
        return Path(repo_root_arg)
    result = git(["rev-parse", "--show-toplevel"], check=False)
    if result.returncode != 0:
        emit({"type": "error", "msg": "Not inside a git repository."})
        sys.exit(1)
    return Path(result.stdout.strip())


def get_unresolved_files() -> list[str]:
    return git_lines(["diff", "--name-only", "--diff-filter=U"])


def get_staged_files() -> list[str]:
    return git_lines(["diff", "--cached", "--name-only"])


# ── Conflict map ──────────────────────────────────────────────────────────────
def load_conflict_map(repo_root: Path) -> list[tuple[str, str]]:
    map_file = repo_root / "conflict-map.txt"
    if not map_file.exists():
        return []
    rules: list[tuple[str, str]] = []
    for line in map_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split("=", 1)
        if len(parts) < 2:
            continue
        rules.append((parts[0].strip().rstrip("/"), parts[1].strip().lower()))
    return rules


def match_rule(file_path: str, rules: list[tuple[str, str]]) -> str | None:
    normalized = file_path.replace("\\", "/")
    for prefix, strategy in rules:
        if normalized == prefix or normalized.startswith(prefix + "/"):
            return strategy
    return None


# ── Main ──────────────────────────────────────────────────────────────────────
def main() -> None:
    global JSON_MODE

    parser = argparse.ArgumentParser(description="Monthly branch merge tool")
    parser.add_argument("--feature",   default="feature-branch",  help="Feature branch name")
    parser.add_argument("--main",      default="origin/main",     help="Main branch ref")
    parser.add_argument("--repo-root", default=None,              help="Repo root path (optional)")
    parser.add_argument("--json",      action="store_true",       help="Emit newline-delimited JSON events")
    args = parser.parse_args()

    JSON_MODE      = args.json
    feature_branch = args.feature
    main_branch    = args.main

    # counters
    auto_resolved   = 0
    rule_resolved   = 0
    manual_files:   list[str] = []
    backup_branch   = ""

    if not JSON_MODE:
        print(f"\n{CYAN}{BOLD}{'='*54}{RESET}")
        print(f"{CYAN}{BOLD}  Monthly Merge: {main_branch}  -->  {feature_branch}{RESET}")
        print(f"{CYAN}{BOLD}{'='*54}{RESET}")

    # ── Step 0: Repo root — fail fast ─────────────────────────────────────────
    repo_root = get_repo_root(args.repo_root)

    # ── Step 1: Dirty check ───────────────────────────────────────────────────
    emit({"type": "step", "step": 1, "of": 6, "msg": "Checking working tree is clean..."})
    dirty = git(["status", "--porcelain", "-uno"], check=False).stdout.strip()
    if dirty:
        emit({"type": "error", "msg": "Working tree has uncommitted changes.", "detail": dirty})
        sys.exit(1)
    emit({"type": "ok", "msg": "Working tree is clean."})

    # ── Step 2: Backup branch ─────────────────────────────────────────────────
    emit({"type": "step", "step": 2, "of": 6, "msg": "Creating backup branch..."})
    datestamp     = datetime.now().strftime("%Y%m")
    backup_branch = f"backup/{feature_branch}-{datestamp}"
    result = git(["branch", backup_branch, feature_branch], check=False)
    if result.returncode != 0:
        emit({"type": "info", "msg": f"Backup '{backup_branch}' already exists — skipping."})
    else:
        emit({"type": "ok", "msg": f"Backup branch created: {backup_branch}"})

    # ── Step 3: Fetch + checkout ──────────────────────────────────────────────
    emit({"type": "step", "step": 3, "of": 6, "msg": f"Fetching remote and checking out {feature_branch}..."})
    result = git(["fetch", "origin"], check=False, capture=True)
    if result.returncode != 0:
        git_fail(result, "git fetch failed. Check network/remote.")

    result = git(["checkout", feature_branch], check=False)
    if result.returncode != 0:
        git_fail(result, f"Could not checkout '{feature_branch}'.")
    emit({"type": "ok", "msg": f"On branch: {feature_branch}"})

    # ── Step 4: Merge ─────────────────────────────────────────────────────────
    emit({"type": "step", "step": 4, "of": 6, "msg": f"Merging {main_branch} (--no-commit --no-ff)..."})
    merge_result = git(["merge", main_branch, "--no-commit", "--no-ff"], check=False)
    merge_exit   = merge_result.returncode

    # capture once — reused in step 5 (no duplicate subprocess calls)
    staged_after_merge  = get_staged_files()
    unresolved_at_start = get_unresolved_files()
    total_files         = len(set(staged_after_merge + unresolved_at_start))
    auto_resolved       = len(staged_after_merge)    # git diff --cached excludes conflicted files

    if merge_exit == 0:
        emit({"type": "ok", "msg": "Merge applied with zero conflicts (.gitattributes drivers handled all files)."})
    else:
        if merge_result.stderr.strip():
            emit({"type": "info", "msg": merge_result.stderr.strip()})
        emit({"type": "info", "msg": f"Conflicts in {len(unresolved_at_start)} file(s). Applying rules..."})

    # ── Step 5: Apply conflict-map.txt ────────────────────────────────────────
    emit({"type": "step", "step": 5, "of": 6, "msg": "Resolving conflicts via conflict-map.txt..."})
    rules = load_conflict_map(repo_root)

    # reuse unresolved_at_start — no new subprocess call needed
    still_unresolved = unresolved_at_start

    if still_unresolved:
        ours_files:   list[str] = []
        theirs_files: list[str] = []

        for f in still_unresolved:
            strategy = match_rule(f, rules) if rules else None
            if strategy == "ours":
                ours_files.append(f)
            elif strategy == "theirs":
                theirs_files.append(f)
            else:
                manual_files.append(f)   # covers "manual" and no-rule

        # Batch all git calls — one call per resolution type
        if ours_files:
            result = git(["checkout", "--ours",   "--"] + ours_files, check=False)
            if result.returncode != 0:
                emit({"type": "warn", "msg": f"git checkout --ours failed: {result.stderr.strip()}"})
            for f in ours_files:
                emit({"type": "file", "file": f, "resolution": "ours"})

        if theirs_files:
            result = git(["checkout", "--theirs", "--"] + theirs_files, check=False)
            if result.returncode != 0:
                emit({"type": "warn", "msg": f"git checkout --theirs failed: {result.stderr.strip()}"})
            for f in theirs_files:
                emit({"type": "file", "file": f, "resolution": "theirs"})

        if ours_files or theirs_files:
            git(["add", "--"] + ours_files + theirs_files)

        for f in manual_files:
            emit({"type": "file", "file": f, "resolution": "manual"})

        rule_resolved = len(ours_files) + len(theirs_files)

    # ── Step 6: Final state ───────────────────────────────────────────────────
    emit({"type": "step", "step": 6, "of": 6, "msg": "Checking final state..."})
    final_unresolved = get_unresolved_files()

    # emit summary event
    emit({
        "type":        "summary",
        "total":       total_files,
        "auto":        auto_resolved,
        "rule":        rule_resolved,
        "manual":      len(manual_files),
        "manualFiles": manual_files
    })

    if not final_unresolved and not manual_files:
        git(["commit", "--no-edit"], check=False, capture=False)
        emit({"type": "done", "success": True, "backupBranch": backup_branch})
        # show last 5 commits in plain mode
        if not JSON_MODE:
            git(["log", "--oneline", "-5"], capture=False)
        sys.exit(0)
    else:
        emit({"type": "done", "success": False, "backupBranch": backup_branch})
        # in plain mode, open files in VS Code
        if not JSON_MODE and manual_files:
            subprocess.run(
                ["code"] + [str(repo_root / f) for f in manual_files],
                check=False
            )
        sys.exit(2)


if __name__ == "__main__":
    main()
