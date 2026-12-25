# Local fork notes — `web-quality-audit`

Upstream: `addyosmani/web-quality-skills` (`skills/web-quality-audit`) at commit `afa8da942115f2961fdbfa80807ea0b232ff6c00` (MIT).

## Changes from upstream

- `scripts/analyze.sh`: propagate `find` traversal failures and per-file `grep` read errors (`[ -r "$file" ]`, `grep_has` exit status `> 1` including the `alt=` predicate, and draining capped `<img>`/`http://` process substitutions until EOF to observe `__GREP_FAILED__` sentinels, portable to macOS Bash 3.2+) to `fail "scan_failed" ...` so unreadable directories, unreadable HTML files, or late `grep` errors never report `success: true`.
