# Local fork notes — `web-quality-audit`

Upstream: `addyosmani/web-quality-skills` (`skills/web-quality-audit`) at commit `afa8da942115f2961fdbfa80807ea0b232ff6c00` (MIT).

## Changes from upstream

- `scripts/analyze.sh`: propagate `find` traversal failures out of the process substitution via an unambiguous `__FIND_FAILED__` sentinel (portable to macOS Bash 3.2+) and call `fail "scan_failed" ...` so unreadable directories or broken scans never report `success: true`.
