# Post-v1 Roadmap

This file tracks the P2 items that are intentionally out of scope for the v1.0 RC hardening gate. Each item needs its own implementation plan, tests, and release note before it can move into a stable release milestone.

## State-Preserving HMR

The [experimental Vite option](../packages/vite-plugin/README.md#experimental-tsx-state-preservation) preserves local scalar state across compatible edits to named TSX leaves. It checks the existing compiler output and module metadata. [The browser test](../scripts/native-vite-state-hmr-e2e.mjs) exercises independent forms, handler and memo replacement, cleanup, syntax recovery, the entry point and reloads. [Plain CSS](../scripts/native-vite-hmr-e2e.mjs) keeps its existing Vite behavior.

Before promoting TSX state preservation to the default, qualify the remaining cases.

- Define an explicit versioned compiler contract for slot and branch identity before widening acceptance to custom hooks, nested component trees, keyed lists or conditional control flow.
- Cover state ownership across file moves, re-exports, asynchronous setup, suspended roots and serialized resume metadata. Preserve full reloads wherever compatibility is uncertain.
- Measure the cost of dev instrumentation and update latency in a larger application, including rapid saves and overlapping requests. Keep production output independent of this setting.

## DevTools Signal And Branch Graph

Goal: let developers inspect how signals, memos, effects, components, and conditional/list branches relate at runtime.

Acceptance criteria:

- Extend the DevTools protocol with branch nodes, owner/root IDs, dependency edges, and lifecycle state without breaking the current protocol version negotiation.
- Show signal-to-consumer edges and branch ownership in the panel graph view with filtering for component, signal, memo, effect, branch, and root nodes.
- Link graph nodes to timeline events so a signal update can be traced to affected branches and DOM work.
- Add runtime/devtools tests for missing-node tolerance, protocol compatibility, branch disposal, and graph updates after conditional flips.
- Keep graph collection dev-only and prove production bundles do not include the collector.

Risk notes:

- The protocol should remain append-only within a minor line; incompatible graph payloads require a protocol version bump.
- Large apps need graph virtualization or filtering before enabling all edges by default.

## Compiler Explain Visualization

Goal: turn compiler explain output into an inspectable visual artifact for reactive regions, dependencies, generated handlers, and diagnostics.

Acceptance criteria:

- Emit a stable JSON explain schema that includes source spans, region IDs, dependency keys, generated handler IDs, warnings, and optimization decisions.
- Add a renderer for the schema in the playground or docs site that overlays source code with region/dependency highlights.
- Support a CLI path that writes the explain JSON and an HTML artifact for offline debugging.
- Add snapshot tests for the JSON schema and browser smoke tests for the visual artifact.
- Document how to attach explain artifacts to compiler bug reports.

Risk notes:

- The schema should be versioned separately from human-readable debug text.
- Visualization must not become part of the production transform path or affect sourcemaps.

## Real-World Templates

Goal: expand beyond counters and focused fixtures with maintained templates that exercise common app architecture.

Acceptance criteria:

- Add templates for dashboard CRUD, authenticated shell, form-heavy workflow, SSR streaming page, and library-author hook package.
- Keep templates small enough to run in release verification while still covering routing, forms, async data, error boundaries, and resumable handlers.
- Share a common verification command so each template can be built and smoke-tested from CI.
- Document template intent, covered features, and known exclusions in each template README.
- Add an ownership rule that templates must be updated when compiler/runtime public contracts change.

Risk notes:

- Templates should stay product-like but not become large demo apps that slow release gates.
- Fixtures used only for regressions should remain in tests; templates should represent recommended app structure.

## Migration Guides

Goal: provide practical migration paths from React, Solid, Svelte, and Vue to Fict without overselling one-to-one compatibility.

Acceptance criteria:

- Publish framework-specific guides for state, effects, props, events, lists, conditional rendering, async data, SSR, and testing.
- Include side-by-side examples that compile in Fict tests or docs-site examples.
- Call out unsupported patterns and recommended rewrites, especially around hooks, prop destructuring, stores, lifecycle cleanup, and compiler macros.
- Add a glossary mapping common source-framework concepts to Fict concepts.
- Keep guides versioned with API freeze changes so stale migration advice fails docs review before release.

Risk notes:

- Guides must be framed as migration help, not compatibility promises.
- Examples should prefer idiomatic Fict code over mechanical transliteration.

## Bundler And Edge Runtime Matrix

Goal: make bundler and edge-runtime support explicit, tested, and release-gated instead of anecdotal.

Acceptance criteria:

- Expand the runtime matrix to cover Vite, Webpack, library mode, Node SSR, Web Streams edge SSR, Vercel Edge, Cloudflare Workers, Bun, and Deno Deploy.
- Define support states for each row: automated gate, manual smoke, external certification, experimental, or unsupported.
- Add minimal smoke projects for every automated row and make their commands discoverable from `package.json`.
- Record required manifest form, stream runtime mode, CSP requirements, and filesystem assumptions for each runtime.
- Add release checklist entries so a row cannot move to "supported" without a build command, runtime smoke, and owner.

Risk notes:

- External platforms should stay "certification required" until their deployment-specific constraints are tested outside local emulation.
- Matrix rows should describe guarantees precisely; "works in Vite" does not imply every SSR host or edge runtime is covered.
