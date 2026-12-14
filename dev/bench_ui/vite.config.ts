import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Local only: results.json holds questions, gold answers and email ids.
export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5199, strictPort: true },
})
