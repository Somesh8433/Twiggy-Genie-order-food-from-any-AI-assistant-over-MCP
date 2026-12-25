# Twiggy Genie

**Live app:** [Open Twiggy Genie on Vercel](https://twiggy-genie-order-food-from-any-ai.vercel.app)

Food ordering through a web chat or any Streamable HTTP MCP client. The commerce service owns the catalogue, user profiles, carts, confirmations and simulated orders.

## Run locally

Requires Node.js 22.13 or newer (Node 22.19 is the deployment version).

~~~sh
npm ci
npm start
~~~

Open http://localhost:3000. The web app creates a guest session on first visit. Use the account button to sign up or sign in, and edit delivery preferences from the sidebar. Guest carts and accounts are separate. The seeded catalogue is imported into SQLite on first start; the default database is var/twiggy.sqlite.

Try “Spicy veg under ₹300”, then “make it two”, and confirm the preview with “yes”. A request that exceeds the default budget or ₹2,000 gets an additional approval step. Use Explore food for menu browsing and My orders for live status and cancellation.

## MCP connection

Get a fresh test user and bearer token:

~~~sh
curl -s http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
~~~

The response is {"token":"..."}. Supply it as the Authorization bearer token to POST /mcp. Use the public HTTPS origin instead of localhost for remote clients. Each token belongs to a fresh isolated user. Supported diets: veg, jain, eggetarian, nonveg. Supported allergens: peanut, tree_nut, dairy, gluten, soy, egg, shellfish. Cities: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.

Example Cursor MCP configuration:

~~~json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://YOUR_HOST/mcp",
      "headers": { "Authorization": "Bearer YOUR_TEST_TOKEN" }
    }
  }
}
~~~

For MCP Inspector, run `npx @modelcontextprotocol/inspector`, select Streamable HTTP, enter the URL and set the Authorization header. For clients that require a local stdio bridge, configure their HTTP bridge with the same URL and bearer header. Keep tokens out of source control.

Tools: search_restaurants, get_menu, add_to_cart, view_cart, preview_order, place_order, track_order, cancel_order. Additional tools: set_cart_item, clear_cart, get_order_history. Each publishes typed input and output schemas. Call preview_order, show its cart and total to the user, then call place_order with the returned confirmation_id only after explicit approval. A confirmation expires in five minutes and is invalid after a cart or profile change. If preview returns HIGH_VALUE or BUDGET, obtain explicit approval of the amount before passing acknowledge_high_value or override_budget respectively; then show the final preview and wait for yes.

## Commerce API

All routes except signup, login, health and eval/token require a bearer token or the HTTP-only session cookie.

| Method | Route | Purpose |
| --- | --- | --- |
| POST | /api/auth/signup, /api/auth/login | Email and password authentication |
| POST | /api/auth/logout | Revoke current session |
| GET, PUT | /api/profile | Read or update profile |
| GET | /api/restaurants | Filter by city, cuisine, query, veg, max_price, min_rating, min_spice, max_eta_minutes |
| GET | /api/menus/:id | Safe menu with ETA and optional filters |
| GET, DELETE | /api/cart | Read or clear cart |
| POST, PUT | /api/cart/items | Add or set dish_id and quantity |
| POST | /api/orders/preview | Create a confirmation |
| POST | /api/orders | Place using confirmation_id |
| GET | /api/orders, /api/orders/:id | Order history or status |
| POST | /api/orders/:id/cancel | Cancel before preparation |
| GET | /api/orders/:id/events | Server sent status events |
| POST | /api/chat | Streaming chat with tool, tool_result, delta and reply events |

Signup accepts {"email":"...","password":"...","profile":{"city":"Pune","address":"...","diet":"jain","allergens":[],"budget":500}}. Optional lat and lng specify the delivery point. Without them the city centre is used. ETA adds dish prep time to straight line travel at 20 km/h; it is an estimate, not a delivery guarantee. Search considers open restaurants and matching safe dishes. One cart contains one restaurant.

## Agent configuration

Without model credentials, Genie uses a deterministic intent planner for common ordering requests and Hinglish phrases. To use a tool calling model, set LLM_API_KEY, LLM_MODEL and optionally LLM_BASE_URL (an OpenAI compatible API base ending in /v1). Model tool calls go through the same MCP server. The application controls previews and placement; the model cannot call place_order. Requests and tool data are sent to the configured model provider when enabled.

## Evaluation

~~~sh
npm test
npm run eval
~~~

The evaluator starts an isolated in-memory service, sends all 40 dataset intents through the HTTP chat endpoint and MCP tools, checks cart constraints and exercises confirmation where expected. It measures wall time and tool calls. It uses the deterministic planner with no paid model, so estimated model cost is ₹0. The script exits nonzero on failures and writes eval-results.json. A snapshot is in reports/eval-results.json.

Latest run: **38/40 (95%)**, **0 constraint violations**, **4.575 average tool calls**, approximately **6 ms average latency**, **₹0 model cost**. Latency varies by machine. Cases 15 and 29 request chicken biryani in Delhi and Pune, where the dataset has no such dish; the agent refuses rather than inventing availability. The strict evaluator expects a preview, so both remain failures. The model enabled path is not included in these numbers.

An early run failed on menus containing spice level 0 because the MCP output schema required 1–5. The dataset includes 0; the schema now accepts 0–5. A second failure involved a large request for an unavailable dish: the agent now offers a real, priced alternative and asks for approval before adding it.

## Deployment

### Vercel

1. Import this GitHub repository into Vercel. Use the repository root and the Express preset. Select Node.js 22.
2. In the Vercel Marketplace, connect a Neon Postgres database to the project. The app accepts DATABASE_URL, POSTGRES_URL or DATABASE_POSTGRES_URL. Set DATABASE_URL to the pooled connection string if the integration does not add one of these.
3. Add the database variable to each environment you intend to deploy. Separate preview and production databases are recommended.
4. Deploy. The first invocation creates the tables and seeds the catalogue. Open /health, then visit / to try Genie. The MCP endpoint is /mcp.

Vercel requires Postgres. Local development continues to use SQLite when no database URL is set. Set LLM_API_KEY, LLM_MODEL and optionally LLM_BASE_URL in Vercel to enable model tool calling. Without them, the deterministic planner is available.

For CLI deployment, link the project with `npx vercel`, add the database environment variable in the project settings, and deploy with `npx vercel --prod`. Use the production URL for external MCP clients if preview protection is enabled.

### Render or Docker

The included Render blueprint provisions a Node web service and persistent disk. Connect the public repository in Render and apply render.yaml. The service exposes /health, / and /mcp. Set LLM_API_KEY and LLM_MODEL as secrets if desired. A persistent disk is required for SQLite; do not scale this deployment to multiple replicas. Render disk plans may incur charges.

Alternatively build and run the container with a persistent volume:

~~~sh
docker build -t twiggy-genie .
docker run --rm -p 3000:3000 -v twiggy-data:/app/var twiggy-genie
~~~

For an HTTPS deployment set COOKIE_SECURE=true and TRUST_PROXY=true only behind a trusted reverse proxy. ALLOWED_ORIGINS is a comma separated list of additional browser origins. The eval token endpoint is enabled for the required test contract and rate limited; set DISABLE_EVAL_TOKEN=true to disable it in a private production deployment. Guest creation in the web app uses this endpoint. Configure backups and TLS at the hosting layer.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the trust boundaries and state transitions.

## Publish the repository

After signing in to GitHub CLI, run from this directory:

~~~sh
gh auth login
gh repo create twiggy-genie-ai-engineer-build --public --source . --remote origin --push
~~~

This creates a public repository from the local commit. Connect that repository to Render to deploy the blueprint.
