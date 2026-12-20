# Host process example

The optional control listener is unauthenticated example scaffolding and must
only be bound to loopback. It is separate from the public protocol listener.
`POST /test-chat` creates the example review session and a chat child for
independent-process routing tests. Its inert driver is registered at startup,
but no test session or child is created unless called. This control is not a
production API. `POST /test-remove-binding?session=...&subject=pm` (or
`subject=observer`) removes that subject's example binding for one local
session, only when called. It is likewise test-only and unauthenticated.

For test fixtures, `AHP_EXAMPLE_AUTHZ_CAPS` sets both the example reference
authorizer's resource and binding caps to one integer from 1 through 1,024.
When unset, both retain the authorizer's default of 128. This setting does not
change any production configuration. `AHP_EXAMPLE_MAX_LINKS` optionally sets the
per-connection routing link limit to an integer from 1 through 64; when unset,
the routing default is 8.

For opt-in TLS routing, set `AHP_ROUTING_TLS_CERT`, `AHP_ROUTING_TLS_KEY`, and
`AHP_ROUTING_TLS_CA` together to PEM file paths. Partial configuration fails at
startup. The CA is trusted when dialing routing endpoints; the link verifies the
certificate and endpoint hostname. TLS configuration also enables the SDK's
`requireTls` policy, which rejects plaintext routing endpoints. With all three
variables unset, routing retains its existing behavior.

This is server-authenticated TLS: the routing link carries no client
certificate, so client-certificate checks are not tested. Hosts authenticate
one another using membership credentials inside the encrypted link. Protect
private keys.
