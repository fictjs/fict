---
'@fictjs/compiler': patch
'@fictjs/compiler-linux-x64-gnu': patch
'@fictjs/compiler-linux-x64-musl': patch
'@fictjs/compiler-win32-x64-msvc': patch
---

Reduce the native compiler download and installed size on Linux x64 (glibc and musl) and Windows x64. Host and release builds use the same size optimizations.
