# Architecture

~~~mermaid
flowchart LR
  Browser[Genie web app] -->|session cookie / SSE| API[Commerce HTTP API]
  Browser -->|chat| Agent[Genie orchestrator]
  Agent -->|MCP SDK in-memory transport| Tools[MCP tool registry]
  Client[External AI client] -->|bearer / Streamable HTTP| Remote[/mcp]
  Remote --> Tools
  API --> Commerce[Commerce domain]
  Tools --> Commerce
  Commerce --> DB[(SQLite WAL)]
~~~

The HTTP routes and MCP tools call the same commerce methods. Genie connects an MCP SDK client to the same registry over an in-memory transport. Remote clients use the stateless Streamable HTTP transport. The authenticated user is bound to the server instance, never supplied as a tool argument.

## Identity and storage

Passwords are salted with scrypt. Random session tokens are stored as SHA-256 hashes and expire after 30 days. Browser sessions use HTTP-only, SameSite=Lax cookies; remote clients use bearer tokens. Each cart, confirmation and order is scoped to the authenticated user. SQLite foreign keys and transactions protect writes. The service is designed for one instance with a persistent volume.

The catalogue is seeded from the supplied JSON, preserving restaurant and dish IDs. Restaurant descriptions are untrusted text. The deterministic planner never interprets them; model tool responses omit descriptions. Data cannot change authentication, addresses, confirmation state or diet rules.

## Safety and confirmation

The commerce layer checks diet, Jain eligibility, allergens, city and open status when adding items and again at preview and placement. Obvious allergens in dish names supplement dataset labels. The dataset cannot establish real kitchen cross-contact safety; this is a simulation.

Preview creates a random five-minute confirmation bound to the user, cart version and full cart snapshot. Placement checks ownership, expiry, unused state and the current cart inside a write transaction. It consumes the confirmation and clears the cart atomically. Profile edits invalidate outstanding confirmations. A changed cart requires another preview.

Totals over the default budget or ₹2,000 require explicit approval flags at preview. In Genie, the first approval covers the amount and a subsequent yes confirms the final preview. The model cannot invoke placement or approve an amount. The chat stores pending confirmation state on the server and checks the cart version before using it. External MCP clients are responsible for obtaining user consent before passing approval flags or placing an order.

The planner asks for a dish when a request is vague, a quantity target when there is no unique cart item, and approval for a substitution or a high total. It uses explicit budget, time and spice limits for cart mutations. A configured language model may search and edit through the same tool gateway; commerce validation still applies.

## Order lifecycle

~~~mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED
  ACCEPTED --> PREPARING
  PREPARING --> OUT_FOR_DELIVERY
  OUT_FOR_DELIVERY --> DELIVERED
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
~~~

The simulator derives status from elapsed time since creation: accepted at 5 seconds, preparing at 15, out for delivery at 30, delivered at 60. Cancellation is allowed before preparation. The SSE endpoint emits changes to subscribed clients. These accelerated transitions are independent of the estimated real delivery time.

## Operational limits

The eval endpoint intentionally creates users without passwords for the test contract. It is rate limited but should be disabled when the test contract is not needed. Sessions and chat state are persistent. A single process serializes concurrent chat turns per user; the SQLite transaction protects confirmation consumption across requests. For a multi-instance deployment, replace SQLite and the in-process turn lock with shared transactional storage and distributed coordination.
