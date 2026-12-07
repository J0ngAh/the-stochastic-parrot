import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules', '.wrangler', '.claude', '.plans', 'worker-configuration.d.ts', 'public/vendor'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['public/**/*.js'],
    languageOptions: {
      globals: Object.fromEntries(
        ['AbortSignal', 'btoa', 'console', 'crypto', 'document', 'fetch', 'Image', 'localStorage', 'location', 'navigator', 'performance', 'requestAnimationFrame', 'setTimeout', 'URLSearchParams', 'window'].map(
          (name) => [name, 'readonly'],
        ),
      ),
    },
  },
);
