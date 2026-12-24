# SCOPE — What Is Core, What Is Satellite, What Is Preview

> This file is the **scope contract** for the Fict monorepo. It exists to make
> one decision _structural_ instead of relying on day-to-day discipline:
> **which surfaces are part of the product Fict promises to keep, and which are
> not.**
>
> Adding surface is cheap (especially with AI assistance). Keeping surface is
> not: every published package is a version, a changelog, a CI lane, and a bug
> inbox. The default in this repo is **contract minimalism** — expansion must be
> justified; contraction is free.

> **Status: active (Steps 1–6 landed).** This file separates the standing
> scope rule from the historical migration checklist below. The tiers and
> enforcement rules in this document now describe the live tree; the remaining
> work is graduation of individual Preview surfaces, not the migration itself.

## The rule

A surface belongs in **Core** if and only if:

1. **It serves the single thesis** — _compiler-first fine-grained reactivity
   with fail-closed guarantees, authored as plain TSX_; and
2. **Removing it breaks the thesis** (not merely "it's useful"); and
3. **It has converged** enough to be held to the guarantee bar
   (`strictGuarantee`, [reactivity-guarantee-matrix](./docs/reactivity-guarantee-matrix.md),
   [api-freeze-v1](./docs/api-freeze-v1.md)).

Fail any of the three → it is **not Core**. It is demoted, not deleted.

## Tiers

| Tier          | Held to guarantee bar? | Versioning              | Published?                                             | Meaning                                                                                              |
| ------------- | ---------------------- | ----------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| **Core**      | ✅ yes                 | Lockstep (`fixed`)      | ✅ public                                              | The thesis. `npm i fict @fictjs/vite-plugin` is exactly this set.                                    |
| **Satellite** | ❌ no (own contract)   | Independent (`0.x` ok)  | ✅ public                                              | Real product, but allowed to lag/iterate without dragging Core.                                      |
| **Preview**   | ❌ no — _no semver_    | Rides host package      | ⚠️ explicit `experimental` entry or default-off option | Aspirational surface. May change or be removed at any time.                                          |
| **Internal**  | ❌ no                  | Not released (`ignore`) | 🚫 `private`, or store-distributed (not npm)           | Dev scaffolding **and** store/marketplace-distributed tooling. Not a changeset-released npm library. |

## The map

| Package                    | Tier          | Notes                                                                                                                                                                                        |
| -------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fict`                     | **Core**      | Public API surface. `.`, `/slim` (the `$state`, `$effect`, and `$async` macros), `/jsx-runtime`, `/jsx-dev-runtime`, `/plus`, `/advanced` are guaranteed; `/experimental/loader` is Preview. |
| `@fictjs/runtime`          | **Core**      | Reactive graph + fine-grained DOM.                                                                                                                                                           |
| `@fictjs/compiler`         | **Core**      | OXC/Rust analysis and lowering plus the eight lockstep native platform packages. The thesis lives here.                                                                                      |
| `@fictjs/vite-plugin`      | **Core**      | The delivery mechanism. Without it nobody can use Fict.                                                                                                                                      |
| `@fictjs/eslint-plugin`    | **Core**      | Mirrors compiler diagnostics — part of the fail-closed DX, not an add-on.                                                                                                                    |
| `@fictjs/ssr`              | **Satellite** | `renderToString`/`renderToStream`/`renderToPipeableStream` are supported. Snapshot/resume/PPR behavior is **Preview** (see below).                                                           |
| `@fictjs/router`           | **Satellite** | A router may lag Core. Best candidate to invite a second maintainer (reduces truck factor).                                                                                                  |
| `@fictjs/testing-library`  | **Satellite** | Adoption-enabling; frozen API, downstream of runtime stability.                                                                                                                              |
| `@fictjs/webpack-plugin`   | **Satellite** | Official Webpack 5 compiler adapter; independently versioned so it does not expand the Core lockstep train.                                                                                  |
| `@fictjs/devtools`         | **Internal**  | Browser extension / Vite auto-inject — a **private distribution artifact**, not an npm library. Feature-frozen.                                                                              |
| `@fictjs/vscode-extension` | **Internal**  | Private editor extension distributed through the VS Code Marketplace, not npm. Feature-frozen.                                                                                               |
| `@fictjs/playground`       | **Internal**  | Private dev/demo tool.                                                                                                                                                                       |
| `fict-docs-site`           | **Internal**  | Already private.                                                                                                                                                                             |

Fict 0.31 is Rust-only. The final legacy preset release is `0.30.1`; it is not a
workspace package, Core member, publish target, or supported 0.31 rollback path.
Applications that still require it must pin their complete Fict dependency set
to `0.30.1`, as recorded by
[ADR-0003](./docs/adr/0003-retire-babel-preset.md).

### Using Core with Satellites

Upgrade `fict`, the runtime, and any installed SSR or router package together.
On Core 0.x, use the matching minor line of SSR and the router. For example,
Core 0.38 works with the 0.38 companions. Both declare
`@fictjs/runtime` as a peer so that cleanup, context, and the SSR session share
one application runtime.

Enable strict peer checking with pnpm. An incompatible installation can otherwise
finish with only a warning. If SSR loads a second runtime, cleanup can run
before rendering returns. For Core 1.x, check that each companion's peer range
includes the selected Core version. When testing a release candidate, pin
the exact Core prerelease and exact compatible Satellite versions.

### Preview surface (lives inside Core/Satellite packages, but NOT guaranteed)

These are explicitly **not** under semver and **not** under the guarantee bar.
See [docs/PREVIEW.md](./docs/PREVIEW.md) for the policy and the required
degradation contract.

- `@fictjs/ssr/experimental`: `renderToPartial` (partial prerendering), off the
  `@fictjs/ssr` main export.
- `fict/experimental/loader` and `@fictjs/runtime/experimental/loader`: the
  resumable loader, QRL handler extraction, and SSR snapshot schema. SSR and
  compiler participation is enabled only by default-off Preview options such as
  `includeSnapshot: true` and `resumable: true`.

Preview graduation does not block Core 1.0. Core can reach 1.0 while these
surfaces remain Preview, and the Core compatibility promise excludes them. The
machine-readable boundary is [maturity.json](./maturity.json).

## Enforcement (how the rule is encoded, not just written)

1. **Version lockstep = Core membership.** The `fixed` array in
   [.changeset/config.json](./.changeset/config.json) **is** the Core list.
   Satellites are absent from both `fixed` and `ignore` (independent). Internal
   packages are in `ignore` and/or `"private": true`.
   "Independent" describes the release decision and bump train, not a rule
   that Satellite and Core version strings must always differ. A Satellite may
   have the same numeric version when its own changes warrant that release; it
   must not be bumped merely because Core moves. Production dependencies from
   Satellites to Core therefore use compatible `workspace:` ranges rather than
   the exact-version `workspace:*` protocol.
2. **Guarantee bar applies to Core only.** `strictGuarantee`, the guarantee
   matrix, and API-freeze cover Core packages. Satellites/Preview document their
   own, weaker, contract.
3. **Preview callables are reachable only through an `experimental` entrypoint**
   plus an `@experimental` JSDoc tag, never from a package's main export.
   Cross-cutting Preview behavior may use default-off Preview options on a
   supported host API only when each option is tagged `@experimental` and the
   stable default does not emit or consume the Preview protocol.
4. **Core and Preview release independently.** [maturity.json](./maturity.json)
   must match the Changesets Core fixed group, and every Preview surface must
   declare `core1ReleaseBlocking: false`.

## The two-thesis trap

The MCP server and agent skill library are tooling for **AI agents to consume
Fict**. For a project with ~zero production users, carrying them inside the
core monorepo as versioned product packages is a second, implicit thesis
("AI-native distribution is the GTM").

**A solo project cannot carry two core theses.** Pick one:

- If _compiler-first reactivity_ is primary (the assumption here) → MCP/skill
  tooling lives outside this monorepo. It must not compete with Core for
  attention or version surface.
- If _AI-native distribution_ is primary → that is a different project; do not
  let it share one maintainer's attention with the compiler.

> **Decision (2026-05):** primary thesis is compiler-first reactivity. The MCP
> server and skill library have moved to standalone repos (`mcp/` and `skill/`,
> remotes `fictjs/mcp` and `fictjs/skill`) and are no longer packages in this
> monorepo.

## Tripwire (prevents regression to breadth)

> **Before publishing any new package or version-locked surface, answer in the
> PR description:** _"Does this enter Core? If not, why must it be published at
> all (vs. `private`, vs. an independent `0.x` satellite)?"_
>
> Default answer is **do not publish / private / independent `0.x`**. Expansion
> requires an explicit, written justification. Contraction does not.

## Migration status

Tracks the move from "13 lockstep `0.21.0` packages" to "Core lockstep + a ring
of independent satellites + ignored internal tooling."

> **`[x]` means committed.** Steps 1–2 landed atomically (SCOPE.md +
> docs/PREVIEW.md + `.changeset/config.json` in one commit), so the docs never
> describe a config that isn't in the tree.

- [x] **Step 1 — Define tiers** (this file + [docs/PREVIEW.md](./docs/PREVIEW.md)).
- [x] **Step 2 — Encode Core via changesets.** `fixed` reduced to the five Core
      public surfaces plus the compiler's eight native distribution packages;
      `ssr`/`router`/`testing-library` moved to independent versioning;
      then-internal `mcp`/`skill` were temporarily added to `ignore` before their
      standalone repo split. (See `.changeset/config.json`.)
- [x] **Step 3 — Move Preview off stable-looking exports.** Added the
      `@fictjs/ssr/experimental` entrypoint and moved `renderToPartial` there,
      off the `@fictjs/ssr` main export (engine extracted to the internal
      `render-core` module; `.` re-exports only the supported surface). The
      resumable loader moved from stable-looking `/loader` subpaths to
      `fict/experimental/loader` and `@fictjs/runtime/experimental/loader`;
      snapshot emission is now explicit (`includeSnapshot: true`).
- [x] **Step 4 — Move agent tooling out of the monorepo.** `@fictjs/mcp` and
      `@fictjs/skill` were first privatized, then migrated into standalone repos
      (`mcp/` and `skill/`). They no longer participate in this monorepo's
      workspace, Changesets config, or Turbo graph.
- [x] **Step 5 — Preview degradation contracts.** The current failure behavior
      is audited and test-backed in
      [preview-degradation-audit.md](./docs/preview-degradation-audit.md),
      including explicit legacy snapshot migration, one-shot
      application-owned CSR handoff after loader cleanup, sibling-scope
      isolation for resume failures, and streaming sink-error cleanup. The
      contract does not claim automatic CSR or ErrorBoundary routing for QRL
      failures.
- [x] **Step 6 — Re-tier docs.** SSR docs (deployment, resume-stability,
      performance, SEO) now carry a maturity banner: `@fictjs/ssr` is a Satellite
      and resume/PPR are Preview. Tier-0 docs (semantics, diagnostics, guarantee
      matrix, compiler spec) remain Core (unchanged).

> **Remaining for Preview graduation, not Core 1.0:** the degradation-contract
> migration work is complete. Graduation still requires the other
> [docs/PREVIEW.md](./docs/PREVIEW.md) gates (frozen API shape and a frozen
> snapshot-schema compatibility window). When those land, collapse this block
> to the map + rule as the standing contract.
