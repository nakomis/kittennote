/**
 * The server-safe subset of @kittennote/core: types, the doc model and ids.
 * No parsers or HTTP client, so the API Lambda stays small and Jest (CJS)
 * never has to load the ESM-only dependencies of the ENEX/Markdown code.
 */
export * from './doc';
export * from './id';
export * from './types';
