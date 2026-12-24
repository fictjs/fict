import type { Plugin } from 'vite' with { 'resolution-mode': 'import' }

import fict = require('@fictjs/vite-plugin')

const plugin: Plugin = fict.default()
void plugin
