# AGENTS.md — signeting/tenex-internal

Canonical baseline: https://github.com/signeting/.github/blob/main/AGENTS.md

This repository is the private Signet integration repo for TENEX. Upstream source
lives at https://github.com/tenex-chat/tenex. Use this repo for fast local
iteration and Athena runtime testing; upstream stable slices separately.

## Bootstrap Non-Negotiables (Required)

- No secrets in git or chat logs: tokens, private keys, kubeconfigs, credentials.
- Set `GH_TOKEN` before using `gh` against GitHub:
  - `export GH_TOKEN="$GITHUB_TOKEN_SIGNET_BOT_CODEX"`
  - `gh api user --jq .login`
- Verify git identity before pushing:
  - `git config user.name && git config user.email`
- Use heredocs or `--body-file` for multi-line CLI content.
- Never post rendered GitHub text with literal transport escapes like `\n`, `\t`, `\r`, or `\"` unless they are intentionally inside code blocks.
- Use Conventional Commits and keep changes reviewable.

## Repo Role

- `origin` is `signeting/tenex-internal`: the private fast-moving integration repo.
- `upstream` is `tenex-chat/tenex`: the public source repo to sync from regularly.
- `public-fork` is `signet-bot-codex/tenex`: the public PR lane when upstreaming.
- Do not block Athena/runtime iteration on upstream review latency.
- Keep Signet-only operational changes isolated and keep upstreamable product changes easy to replay onto the public fork.

## TENEX Development Standards

- No temporary solutions: no TODO/FIXME/HACK/placeholder comments, no "quick fix" framing, no legacy compatibility shims, and no wrapper naming like `*V2` or `Enhanced*`.
- Prefer the right long-term fix over the fast fix. If the design is unclear, investigate before writing code.
- No over-engineering: do the minimal coherent change, avoid speculative abstractions, and do not add features beyond scope.
- Search before creating. Reuse existing patterns and keep changes aligned with the file you are modifying.
- Delete unused code instead of prefixing it with `_` or leaving dead compatibility paths behind.
- Tools in `src/tools/implementations/` should stay single-purpose and delegate business logic to services.

## Commands

```bash
bun test                   # Run all tests
bun run typecheck          # TypeScript strict check
bun run lint               # ESLint
bun run lint:architecture  # Layer violation check
```

## Layer Architecture

Dependencies flow DOWN only. Violations are blocking errors.

```
Layer 4: commands/ daemon/ event-handler/
Layer 3: services/ agents/ conversations/ tools/
Layer 2: llm/ nostr/ prompts/ events/
Layer 1: utils/
Layer 0: lib/  (ZERO @/ imports)
```

## Key Rules

- Use `@/` alias for all cross-module imports. No barrel imports, no deep relative paths.
- Use `src/nostr/` wrappers (`AgentPublisher`, `AgentEventEncoder/Decoder`, `ndkClient`) for publishing/decoding. Import NDK types only for typing.
- Use `ConfigService` for all config/path access. Never construct `~/.tenex` paths manually.
- Tools delegate to services, never hold state.
- Event kinds live in `src/nostr/kinds.ts`. Never hardcode kind numbers.
- `MODULE_INVENTORY.md` is the canonical map of components. Consult before writing code.

## Naming

- Services and classes: PascalCase files, `*Service` suffix
- Utilities: kebab-case files
- Tools: `<domain>_<action>.ts`
- Tests: `*.test.ts` in `__tests__/` subdirectories
