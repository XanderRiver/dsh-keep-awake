/**
 * dsh-keep-awake — package entry shim.
 *
 * The implementation lives in `lib/index.js`; this file only re-exports it so
 * that `import('dsh-keep-awake')` and direct `index.js` imports keep working.
 */
export * from './lib/index.js'
