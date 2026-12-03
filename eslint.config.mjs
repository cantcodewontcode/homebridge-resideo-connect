// flat config, ESM so it does not trip no-require-imports on itself.
// deliberately small: this project has no style religion, it just wants unused
// variables and floating promises caught before they reach a user's house.
//
// ORDER MATTERS. Later objects win, and an object with no `files` applies to
// everything - so the general rules come first and the per-directory
// exemptions come last, or they are silently overridden.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'homebridge-ui/public/**'],
  },

  ...tseslint.configs.recommended,

  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': 'error',
      eqeqeq: ['error', 'always'],
      curly: ['error', 'multi-line'],
    },
  },

  {
    // tests are plain CommonJS and run against dist/, so they require() it.
    files: ['test/**/*.js'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  {
    // the settings-UI server ships uncompiled and runs in its own process with
    // no homebridge Logging, so console is its only channel.
    files: ['homebridge-ui/**/*.js'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      'no-console': 'off',
    },
  },
);
