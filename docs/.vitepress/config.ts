import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'pi-freeflow Docs',
  description: '28 verified baseline models plus dynamically discovered Zen and Kilo models. Up to 1M context. Zero API keys.',
  themeConfig: {
    sidebar: [
      { text: 'Home', link: '/' },
      { text: 'Architecture', link: '/pages/architecture' },
      { text: 'Model Catalog', link: '/pages/models' },
      { text: 'Stealth Models Watchlist', link: '/pages/stealth-models' },
      { text: 'Multi-Cloud Relays', link: '/pages/relays' },
      { text: 'Commands & Troubleshooting', link: '/pages/commands' },
      { text: 'OpenCode Free-Tier Gate', link: '/pages/free-tier-gate' },
    ],
    nav: [
      { text: 'Home', link: '/' },
      { text: 'GitHub', link: 'https://github.com/trefeon/pi-freeflow' },
    ],
  },
  lang: 'en-US',
})
