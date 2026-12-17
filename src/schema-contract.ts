// Internal on-disk schema contract shared by storage owners and diagnostics.
//
// This module is intentionally absent from package.json exports: the values
// coordinate implementation modules but are not a public package subpath.

/**
 * Current on-disk FTS5 schema version.
 *
 * v8 carries the absolute-root ownership identity: an index stamped below v8
 * was written by a build that could store a working-directory-dependent
 * `vault_root`, so it is never admitted as current — a synchronizing open
 * rebuilds it from the live vault and the read-only paths leave it unopened.
 */
export const FTS_SCHEMA_VERSION = 8;

/** Current on-disk embedding database schema version. */
export const EMBED_DB_SCHEMA_VERSION = 5;
