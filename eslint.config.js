import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules', '.wrangler', '.claude', 'worker-configuration.d.ts', 'public/vendor'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['public/**/*.js'],
    languageOptions: {
      globals: Object.fromEntries(
        ['console', 'document', 'fetch', 'Image', 'location', 'performance', 'requestAnimationFrame', 'setTimeout', 'URLSearchParams', 'window'].map(
          (name) => [name, 'readonly'],
        ),
      ),
    },
  },
);
