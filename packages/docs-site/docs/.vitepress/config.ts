import { defineConfig } from 'vitepress'

function resolveBase(rawBase: string | undefined): string {
  const trimmed = rawBase?.trim()
  if (!trimmed || trimmed === '/') return '/'
  return `/${trimmed.replace(/^\/+|\/+$/g, '')}/`
}

const base = resolveBase(process.env.DOCS_BASE)

export default defineConfig({
  base,
  title: 'Fict',
  description: 'Reactive UI with zero boilerplate',

  head: [['link', { rel: 'icon', type: 'image/png', href: `${base}logo.png` }]],

  themeConfig: {
    logo: '/logo.png',

    nav: [
      { text: 'Guide', link: '/guide/' },
      { text: 'Versions', link: '/guide/versions' },
      { text: 'API', link: '/api/' },
      { text: 'Examples', link: '/examples/' },
      {
        text: 'Links',
        items: [
          { text: 'GitHub', link: 'https://github.com/fictjs/fict' },
          {
            text: 'Changelog',
            link: 'https://github.com/fictjs/fict/blob/main/packages/fict/CHANGELOG.md',
          },
        ],
      },
    ],

    sidebar: {
      '/guide/': [
        {
          text: 'Introduction',
          items: [
            { text: 'What is Fict?', link: '/guide/' },
            { text: 'Getting Started', link: '/guide/getting-started' },
            { text: 'Versions and support', link: '/guide/versions' },
            { text: 'v1.0 RC Validation', link: '/guide/v1-rc-validation' },
            { text: 'Fiction UI Philosophy', link: '/guide/fiction-ui' },
          ],
        },
        {
          text: 'Core Concepts',
          items: [
            { text: '$state', link: '/guide/state' },
            { text: 'Derived Values', link: '/guide/derived' },
            { text: '$effect', link: '/guide/effect' },
            { text: 'Components', link: '/guide/components' },
            { text: 'Strict Guarantees & Diagnostics', link: '/guide/strict-guarantees' },
          ],
        },
        {
          text: 'Async & State',
          items: [
            { text: 'Async Work & $async', link: '/guide/async' },
            { text: 'Deep Reactivity', link: '/guide/deep-reactivity' },
            { text: 'Performance', link: '/guide/performance' },
          ],
        },
        {
          text: 'Ecosystem',
          items: [
            { text: 'SSR & Hydration', link: '/guide/ssr' },
            { text: 'Routing', link: '/guide/router' },
            { text: 'Testing', link: '/guide/testing' },
            { text: 'Tooling & ESLint', link: '/guide/tooling' },
          ],
        },
      ],
      '/api/': [
        {
          text: 'Core (fict)',
          items: [
            { text: '$state', link: '/api/state' },
            { text: '$effect', link: '/api/effect' },
            { text: '$async', link: '/api/async' },
            { text: '$store', link: '/api/store' },
            { text: 'Rendering & Utilities', link: '/api/render' },
            { text: 'Suspense & ErrorBoundary', link: '/api/boundaries' },
            { text: 'onMount', link: '/api/on-mount' },
            { text: 'onDestroy', link: '/api/on-destroy' },
            { text: 'Transitions', link: '/api/transition' },
          ],
        },
        {
          text: 'Async & Code Splitting (fict/plus)',
          items: [
            { text: 'resource', link: '/api/resource' },
            { text: 'lazy', link: '/api/lazy' },
          ],
        },
        {
          text: 'Advanced (fict/advanced)',
          items: [
            { text: 'createSignal', link: '/api/signal' },
            { text: 'Context', link: '/api/context' },
          ],
        },
      ],
    },

    socialLinks: [{ icon: 'github', link: 'https://github.com/fictjs/fict' }],

    footer: {
      message: 'Released under the MIT License.',
      copyright: 'Copyright © 2024-present',
    },

    search: {
      provider: 'local',
    },
  },
})
