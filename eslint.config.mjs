// flat config, ESM so it does not trip no-require-imports on itself.
// deliberately small: this project has no style religion, it just wants unused
// variables and floating promises caught before they reach a user's house.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'homebridge-ui/public/**'],
  },
  ...tseslint.configs.recommended,
  {
    // tests are plain CommonJS and run against dist/, so they require() it.
    files: ['test/**/*.js'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': 'error',
      eqeqeq: ['error', 'always'],
      curly: ['error', 'multi-line'],
    },
  },
);
