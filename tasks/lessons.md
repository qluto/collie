# Lessons

- 2026-11-28 — When an agent CLI's safe mode blocks something, find the narrow
  per-session grant (settings allowlist, add-dir, env passthrough) before
  proposing a blanket bypass flag (`--dangerously-skip-permissions`). The user
  asked "can't the settings file allow it?" — and it could.
- 2026-11-28 — Probes that launch third-party CLIs must pre-empt their
  interactive prompts (update checks, trust dialogs) per session; never leave a
  prompt for the user to answer.
- 2026-11-28 — Start long-lived test processes with ABSOLUTE script paths so
  `pkill -f <path>` matches; a relative launch silently kept old code running
  through three "fixed" retries.
