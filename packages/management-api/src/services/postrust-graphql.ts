/**
 * Postrust serves GraphQL beside its REST surface. The public Supabase-shaped
 * route remains /graphql/v1 at the gateway and is rewritten to this tenant
 * listener path.
 */
export const POSTRUST_GRAPHQL_UPSTREAM_URI = "/v1/graphql";
