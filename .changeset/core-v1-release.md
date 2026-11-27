---
'fict': major
'@fictjs/runtime': major
'@fictjs/compiler': major
'@fictjs/vite-plugin': major
'@fictjs/eslint-plugin': major
'@fictjs/ssr': minor
'@fictjs/router': minor
'@fictjs/webpack-plugin': minor
---

Freeze the Core 1.x public API and compiler ABI. Upgrade the Core packages together.
Applications using SSR, the router, or the webpack adapter should upgrade those
companions to the 0.37 line in the same install.

This release includes the fixes reviewed since 0.36.0. The runtime preserves list
mount ordering, conditional scope identity, controlled form state, hydration ranges,
and Suspense updates. The compiler preserves logical and fragment rendering semantics,
reactive event dispatch, and immutable array provenance, and tightens hook and escape
diagnostics. See `docs/bug-review-2026-11-10.md` for the itemized regressions.
An option with an explicit empty value keeps that value when its label is rendered.
Links retain their navigation destination when their click handler removes the owning VNode.
Removing an HTML link destination clears its href attribute in production builds.
A once event handler stays consumed across unrelated prop updates. Replacing handlers
reuses their disposal registrations.
TypeScript accepts string and number keys on components with application-defined props.
Live VNodes respect later spread overrides and restore the latest underlying value
when an override is disposed. Customized built-in elements retain their setters.
Reactive option values fall back to the option label when removed. Controlled
selects synchronize once per option update, and falsy handlers release listeners.
Direct JSX factory calls check required and unknown component props.
Independent spreads preserve shared refs until their last owner releases them,
keep consumed once handlers inactive when an override is removed, and preserve
detached link destinations and label associations. Imperatively created customized built-ins receive
reflected values through their setters. Repeated boolean attribute writes repair
external DOM changes.
