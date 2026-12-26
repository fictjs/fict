import '../../scripts/exit-with-test-runner.mjs'
import { preview } from 'vite'

await preview({
  preview: { host: '127.0.0.1', port: Number(process.env.PORT), strictPort: true },
})
