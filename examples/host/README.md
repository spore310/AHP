# Host process example

The optional control listener is unauthenticated example scaffolding and must
only be bound to loopback. It is separate from the public protocol listener.
`POST /test-chat` creates the example review session and a chat child for
independent-process routing tests. Its inert driver is registered at startup,
but no test session or child is created unless called. This control is not a
production API.
