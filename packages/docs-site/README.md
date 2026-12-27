# Fict documentation

Run the site checks from the repository root with Node.js 24 and pnpm 9.1.1.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter fict-docs-site test
DOCS_BASE=/fict pnpm --filter fict-docs-site build
```

The [docs workflow](../../.github/workflows/docs.yml) tests and builds changes on `main`. If Pages is disabled or publishes from a branch, it reports a warning and skips deployment.

To publish the site, select **GitHub Actions** under **Settings → Pages → Build and deployment → Source** in the repository. Then run **Deploy Docs** on `main` from the Actions tab. The workflow reads the configured base path and deploys through the `github-pages` environment.
