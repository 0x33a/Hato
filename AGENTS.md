# Project Agent Guidelines

## Commit Co-authors
- Every agent that contributes to a commit must be credited in the final commit message with a separate Git trailer. Keep the human Git author and all existing contributor trailers. Carry the trailers into squash commits as well.
- For Codex (GitHub `@codex`), use `Co-authored-by: Codex <267193182+codex@users.noreply.github.com>`.
- For Gemini (GitHub `@gemini-cli`), use `Co-authored-by: Gemini <218195315+gemini-cli@users.noreply.github.com>`.
- Other agents should use their own verified identity. Include each contributing identity once, separated from the message body by a blank line.

## Private / Environment Rules
- If `agents.private.md` exists in the workspace root, read and follow it as well for environment-specific and private deployment rules.

## Migration & Version Compatibility Rule
- **Do NOT bake legacy data/schema/config migration logic into the main application runtime.** Keep `src/` clean and focused on the current version's schema and config structure.
- Any cross-version upgrade or migration (e.g., SQLite `ALTER TABLE` / backfills, config or prompt directory migrations) must be implemented as an external **sidecar** script or upgrade hook rather than inside the runtime startup path.

## Release & Changelog Rule
- **Every formal release (`vX.Y.Z`) MUST include a curated changelog in its GitHub Release notes.** Summarize user-facing features, improvements, and bug fixes since the previous release tag in clear structured sections (do not leave only empty or raw commit dumps).
- When cutting a release, create or update the GitHub Release via `gh release create` / `gh release edit` with the written changelog so `.github/workflows/release.yml` attaches the build artifacts to the curated release notes.

## Software Engineering Principles
Follow these core software engineering principles when writing, refactoring, or reviewing code in this repository:
- **KISS (Keep It Simple, Stupid)**: Prefer straightforward, direct designs; avoid unnecessary indirection, redundant conversion layers, and accidental complexity.
- **SSOT (Single Source of Truth)**: Define schemas, defaults, shared API contracts/DTOs, allowlists, and domain predicates in one authoritative location so backend, console, and client layers never drift.
- **DRY (Don't Repeat Yourself)**: Consolidate duplicated non-trivial domain logic, shared business actions, and cross-cutting flows (e.g., retry/fallback/telemetry, process management) instead of copying them across modules.
- **SoC / SRP (Separation of Concerns / Single Responsibility Principle)**: Keep each module focused on a single cohesive responsibility and avoid creating God Files; separate transport/routing, business orchestration, persistence, and UI state/rendering cleanly.
- **AHA (Avoid Hasty Abstractions)**: Avoid premature or speculative abstractions; extract shared helpers only when genuine duplication and clear boundaries are established.
- **OCP (Open/Closed Principle)**: Favor extensible, table- or registry-driven dispatch over sprawling centralized conditional chains so new behaviors can be added without repeatedly editing existing branches.
- **Fail-Fast**: Validate inputs, configuration, and invariants at boundaries and fail explicitly as early as possible instead of silently falling back and hiding bugs.
- **YAGNI (You Aren't Gonna Need It)**: Do not build unused compatibility layers, speculative extension points, or dead wrappers for hypothetical future requirements.
