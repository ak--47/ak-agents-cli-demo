import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

// Added by sync_hooks --setup (ak-scripts) on 2026-12-14. Rules marked "baseline" had findings when
// oxlint arrived, so they run as warnings and the edit hook flags only new problems. A lint pass fixes a
// rule's findings and deletes its line, or turns the rule off with the reason beside it.
export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: [...cloudflare.ignorePatterns, 'dist/**', 'build/**', 'coverage/**', 'tmp/**', '**/*.min.js'],
	// typeCheck starts off: with no tsconfig.json or jsconfig.json, checking one file at a time (as the edit
	// hook does) reports errors a whole-repo run does not, such as a missing 'process'. Add a config, then turn it on.
	options: { typeAware: true, typeCheck: false },
	rules: {
		'curly': 'warn', // baseline: 14 findings
		'unicorn/no-hex-escape': 'warn', // baseline: 3 findings
		'unicorn/numeric-separators-style': 'warn', // baseline: 2 findings
		'no-console': 'warn', // baseline: 1 findings
		'unicorn/prefer-string-replace-all': 'warn', // baseline: 1 findings
	},
});
