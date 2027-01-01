# @fictjs/compiler-win32-x64-msvc

## 0.40.1

### Patch Changes

- Provide the win32-x64-msvc native binding for `@fictjs/compiler@0.40.1`. Keep optional dependencies enabled so your package manager selects the matching binding.

## 0.40.0

### Minor Changes

- Ship the matching native binding for the 0.40 compiler, including template mount optimizations and static reader metadata. Keep optional dependencies enabled so the compiler can select this binding on your platform.

## 0.39.0

### Patch Changes

- c58a15f: Ship the native binding that matches this Core compiler release. Generated effects run after mount, and strict compilation reports stale setup values and hook returns. Upgrade the runtime and compiler together and keep optional dependencies enabled so `@fictjs/compiler` installs the binding for your platform.
- 23c5c23: Reduce the native compiler download and installed size on Linux x64 (glibc and musl) and Windows x64. Host and release builds use the same size optimizations.

## 0.38.0

### Minor Changes

- fix

## 0.37.0

### Minor Changes

- Ship the win32-x64-msvc native binding for `@fictjs/compiler@0.37.0`. It carries the matching compiler fixes and supports module metadata schema 2. Install the compiler package to select this binding automatically.

### Patch Changes

- 1202aa3: Reduce the installed size of the native compiler on Windows x64 while preserving the release package size limits.

## 0.36.0

### Minor Changes

- fix

## 0.35.0

### Minor Changes

- fix

## 0.34.0

### Minor Changes

- Ship the 0.34 native compiler for Windows x64 MSVC with frontend reuse, faster alias analysis,
  and indexed reactive-region construction.

### Patch Changes

- Include compiler fixes for expression evaluation, pure-scope exceptions and allocation
  identity, and function and class name inference in reactive assignments.
- Keep unchanged native binaries intact during package assembly.

## 0.33.0

### Minor Changes

- Ship the 0.33 native compiler for Windows x64 MSVC with module-qualified resume registration,
  corrected keyed `.map()` lowering, and fail-closed diagnostics for inert Preview handlers.
- Bind compiler review evidence to the exact source revision and keep native-package assembly
  deterministic across platform line endings.

## 0.32.0

### Patch Changes

- Ship a revision-bound SPDX SBOM and bind the platform binary to signed release attestations.
- Publish the capability-identified and frozen-corpus-certified Rust compiler for Windows x64 MSVC.

## 0.31.0

## 0.30.1

## 0.30.0

## 0.29.0
