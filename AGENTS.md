## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues (`ElliottZhao/dsh-copilot`). See `docs/agents/issue-tracker.md`.

### Triage labels

Canonical roles map to same-named labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Architecture after Spec #67

Domain logic lives only in Rust: memory is the in-process napi-rs crate `crates/dsh-copilot-memory-core`, media is the plugin-owned stdio worker `crates/dsh-copilot-media-worker`, and Strategy Lab is the plugin-owned Rust worker `crates/dsh-copilot-strategy-worker` with DuckDB as its exclusive financial database. TypeScript under `packages/*/src` and `src/` is the thin host adapter; never add business SQL, domain spawns, network fetches or a production legacy/fallback switch there. Strategy Lab talks to the existing memory module only through its public service API. ADR-0015 is the architecture baseline; `docs/architecture/*.md` describes the current seams; `docs/implementation/`, `docs/design/` and `docs/research/` are **historical pre-migration material** unless a file says otherwise. Current acceptance evidence is in `docs/acceptance/`.
