# Contributing to Fict

Thank you for your interest in contributing to Fict!

## Prerequisites

- Node.js 22.18.0 or newer. CI tests the native compiler on Node 22.18.0 and 24.
- pnpm 9.1.1, as pinned in `package.json`
- Rust via rustup and a system linker. [rust-toolchain.toml](./rust-toolchain.toml)
  selects the toolchain, Clippy and rustfmt.

## Development Setup

```bash
# Clone the repository
git clone https://github.com/fictjs/fict.git
cd fict

# Install dependencies and Git hooks, then build the native compiler and workspace
pnpm install --frozen-lockfile
pnpm build

# Run the counter example with the local compiler
pnpm dev --filter=fict-example-counter-basic
```

## Project Structure

- `packages/fict` - Public API and resource helpers
- `packages/runtime` - Core reactive runtime
- `crates/` - Rust compiler, including the OXC frontend and Node-API binding
- `packages/compiler` - JavaScript compiler facade and native package loader
- `packages/vite-plugin` - Vite integration
- `packages/webpack-plugin` - Webpack integration
- `packages/eslint-plugin` - ESLint rules
- `packages/devtools` - Browser DevTools
- `packages/docs-site` - Documentation website
- `packages/testing-library` - Testing library
- `packages/router` - Client and server routing
- `packages/ssr` - Server-side rendering
- `examples/` - Example applications

## Development Workflow

### Reviewing compiler changes for v1.0

Follow the [inference freeze](./docs/reactivity-guarantee-matrix.md#v10-inference-freeze).
For a correctness fix, name the existing guarantee and include a failing example.
For a code generation optimization, compare the same program on both paths
and include a case that must retain the general behavior. Keep development-only
metadata out of production builds.

### Running Tests

```bash
pnpm test                          # Workspace tests
pnpm test:watch                    # Packages with a watch script
pnpm test:coverage                 # Coverage reports
pnpm test:compiler:native-runtime   # Native compiler and runtime integration
pnpm exec playwright install chromium
pnpm test:e2e                      # Browser tests
```

For release checks, follow the [release guide](./.github/RELEASE.md) from a clean commit.

### Testing rendering modes

The compiler emits fine-grained DOM bindings by default. To reproduce an issue
on the VNode path, pass `fict({ fineGrainedDom: false })` in `vite.config.ts`.
Keep the same input and optimization settings when comparing the two paths.

### Code Quality

```bash
pnpm lint          # ESLint
pnpm typecheck     # TypeScript
pnpm format        # Prettier
```

### Building

```bash
pnpm build                             # Build the native compiler and workspace
pnpm --filter @fictjs/runtime build     # Rebuild the runtime alone
```

Workspace commands run Turbo through `scripts/run-turbo.mjs`. The wrapper selects
the local native compiler and includes its binary digest in the cache key; Turbo
also hashes the Rust sources, build manifests, diagnostic registry, and compiler
capabilities. Replacing an addon at the same path invalidates dependent builds.

To select a custom addon, set `FICT_COMPILER_NATIVE_PATH`. Relative paths resolve
from the workspace root. Commands that first build the native compiler also
replace the addon at that path; use `node scripts/run-turbo.mjs run build` to test
an already prepared binary. The selected path is passed to compiler hosts, while
the binary digest identifies it for caching. If the default
addon has not been built, non-native commands can run with caching disabled. An
explicit missing addon path is an error. Use the workspace commands so this
selection step also runs for tests, typechecking, and development builds.

After building, `pnpm size` measures the distributed ESM/CJS modules with production
constants and Brotli compression. It disables workspace TypeScript path aliases
and checks esbuild's actual module inputs so a published-package budget cannot
silently measure `src` files. Separate imports track synchronous and asynchronous
memo costs. `pnpm test:size-boundaries` exercises this boundary against conflicting
source aliases without requiring a repository build.

Use `pnpm test:csr-size` for application transfer size. It builds each TSX
entry with Vite, measures gzip bytes and checks the result in Chromium.
Keep the local counters, the imported component and the `counter-basic`
example separate. Measure the keyed table with and without its exported
root. An export may require a general renderer for callers outside the
entry module. See the [CSR measurements](./docs/csr-application-size.md)
for the Vite versions, external admin results and verification commands.

## Commit Convention

```bash
pnpm commit
```

Examples:

- `feat(runtime): add batch update support`
- `fix(compiler): handle edge case in JSX transform`
- `docs: update API reference`

## Creating a Changeset

When making changes that should be released:

```bash
pnpm changeset
```

Follow the prompts to:

1. Select changed packages
2. Choose version bump type
3. Write a summary

## Pull Request Process

1. Fork the repository
2. Create a feature branch (`git checkout -b feat/amazing-feature`)
3. Make your changes
4. Add tests for new functionality
5. Ensure all tests pass (`pnpm test`)
6. Add a changeset if needed (`pnpm changeset`)
7. Commit your changes
8. Push to your fork
9. Open a Pull Request

## Code of Conduct

Please be respectful and constructive in all interactions.

## Questions?

Open an issue or start a discussion on GitHub.
