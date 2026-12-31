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
 *
 * v9 carries the extraction semantics of the rows (audit M4-36 ≡ E1-15, plan 4.0.1 PR 1): the
 * physical tables are the v8 tables, but an index stamped v8 was written by a parser that
 * classified a fence inside a list item or a block quote differently, so its wikilink targets,
 * tags and heading breadcrumbs are not what this parser admits. A synchronizing open rebuilds
 * such an index; a read path that cannot synchronize leaves it unopened instead of answering
 * from rows the current parser would not produce.
 */
export const FTS_SCHEMA_VERSION = 9;

/** Current on-disk embedding database schema version. */
export const EMBED_DB_SCHEMA_VERSION = 5;
