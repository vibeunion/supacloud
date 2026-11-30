# ADR: Public GraphQL Uses Postrust Hasura

## Status

Accepted for the hosted `/graphql/v1` route. This record does not deploy or
upgrade a production host.

## Decision

Hosted project GraphQL is the Hasura dialect served by the pinned Postrust
runtime. `GET` and `POST /graphql/v1` are rewritten to loopback
`/v1/graphql`; the gateway does not set `Accept-Profile` or
`Content-Profile: graphql_public`.

`/rest/v1/rpc/graphql` and raw Postrust admin/internal GraphQL paths are closed
at the gateway. `pg_graphql` is retired: new projects do not install or
bootstrap the extension, and the Management API rejects attempts to enable it.
Existing extension objects are not removed implicitly.

Lite implements the same read-only Hasura shape in the caller's database
transaction. It does not call `graphql.resolve` or embed the Postrust binary.
Mutations, aggregates, subscriptions, relationship filters, and Relay
connection documents remain outside the Lite contract.

## Client impact

Clients author Hasura-shaped documents against a role-scoped schema exported
from `/graphql/v1`. Relay fields such as `*Collection`, `edges`, and `node`
belong to the retired `pg_graphql` contract and are rejected by hosted
Postrust.

The public route remains one database-backed contract: PostgreSQL grants and
RLS authorize both REST and GraphQL. Postrust's admin listener is internal and
is exposed only through Management API admin authentication.

## Evidence

The focused unit suites cover the rewrite, blocked paths, runtime configuration,
schema-cache notifications, tracing, and admin proxy. The opt-in Postrust
conformance suite runs real PostgreSQL plus the pinned Postrust binary and
compares the shared read contract with Lite.
