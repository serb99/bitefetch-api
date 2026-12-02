# bitefetch-api

Food-delivery learning project (developer: QA → backend/DevOps; Windows, PowerShell 7, Postgres 18).
Two separate repos: `bitefetch-api` (Node 22, Express 5, TypeScript, pg, Zod) and
`bitefetch-web` (Vite, React, TS, react-router-dom; unstyled on purpose, styling pass later).

## How we work
- Claude gives me the code piece by piece, in the order of the logic (schema → service → controller → route),
  and I paste it. Each piece comes with: what it does, why it is built this way (the decision and the
  alternative that was rejected), and a concrete example. One piece per message; I say "next" for the following one.
- Short and clear answers. Explain concepts with examples, not theory.
- When I paste code back, review it and point out bugs, don't rewrite it.
- I run git myself. Never commit or push.
- Do not run the full test suite or the server. Tests for each milestone are written at the end of it.
- Don't change src when writing tests; report bugs instead.

## Where the truth lives
- Milestone tracker: docs/design/implementation-plan.md (git-ignored). "Current state" is the section below.
- Money is integer minor units (EUR cents). Ids are bigint → strings in JSON.
- Errors: AppError(status, code, message, details?), sent as `{ error: { code, message, details } }` (details null when absent).

## Endpoints (src/app.ts mounts src/routes/*)
Paths as Express sees them; the browser calls them through nginx with an `/api` prefix.
- Accounts: POST /customers, /restaurant-owners, /couriers (signupLimiter 5/h per IP, one counter for all three), /account-activations,
  /account-activations/resend { email } (always 202)
- Account lifecycle (accountLifecycleService; email + password because rejected / waiting accounts cannot log in; loginLimiter):
  POST /application-resubmissions { email, password, vehicleType? | osmId? | manualRestaurant? | openingHours? } (A7: only from
  rejected, left-out fields copied from the last application, at most 3 → 201 { application { id, role, status, attemptNo,
  maxAttempts } }; 409 CANNOT_REAPPLY { status } / APPLICATION_LIMIT { maxAttempts } / RESTAURANT_ALREADY_CLAIMED);
  POST /account-deletions { email, password } (A10 for pending_approval / rejected) and DELETE /me { password } (A10 logged in;
  wrong password → 403 WRONG_PASSWORD). Both: 204; active, pending_approval or rejected only (else 403 ACCOUNT_NOT_ACTIVE),
  admins 403, an order in progress → 409 USER_HAS_ACTIVE_ORDERS. A rejected login's 403 details carry { status, reason }.
- Sessions: POST /sessions (login), POST /sessions/refresh (cookie), DELETE /sessions/current
- Password reset: POST /password-resets, POST /password-reset-confirmations
- GET /me (auth)
- Browse: GET /restaurants?lat&lng&radiusKm, GET /restaurants/:id/menu
- OSM: GET /osm/restaurants, GET /osm/addresses?q (rate limited)
- Stripe: POST /webhooks/stripe (raw body, Stripe-Signature header; mounted before express.json; dedupe in stripe_events)
- Owner (restaurant_owner): GET|PATCH /owner/restaurant; GET|POST /owner/menu-items, PATCH /owner/menu-items/:id,
  PUT /owner/menu-items/:id/availability
- Owner orders (restaurant_owner, M6; the restaurant comes from the owner, another restaurant's order → 404 ORDER_NOT_FOUND):
  - GET /owner/orders: the kitchen board. placed (minus past-deadline ones), accepted, ready_for_pickup; most urgent first
    (placed by accept_deadline, accepted by estimated_ready_at, ready by ready_at). Items as { menuItemId (string | null), name, quantity }, cancelRequestPending (boolean), no customer data.
  - POST /owner/orders/:id/accept { prepMinutes? 10-60 step 5, default prep_minutes_default } (T6; body may be absent)
    → 409 ACCEPT_WINDOW_OVER after accept_deadline.
  - POST /owner/orders/:id/reject { reasonCode: out_of_stock|too_busy|closing_soon|other, note? (required for other),
    unavailableItemIds? (M9: menu item ids OF THIS ORDER → unavailable at this restaurant; others ignored) } (T7).
    T7 and T8 put the items back into the customer's cart (only into an empty cart).
  - POST /owner/orders/:id/ready (T10), POST /owner/orders/:id/cancel { reasonCode: out_of_stock|kitchen_issue|too_busy|other, note? } (T11, only while accepted)
  - All four: 200 with the order's new state, the same body on a repeat (double click); wrong status → 409 ORDER_STATUS_CHANGED with details.status.
  - POST /owner/orders/:id/cancel-request { same body as T11 } (T14 step 1, M9, only while ready_for_pickup) → 201 the pending
    request { id, orderId, status, reasonCode, note, version, createdAt, decidedAt }; again while one is pending → 200 with it.
- Courier (courier role + a courier_profiles row, else 403 NO_COURIER_PROFILE; the services lock the users row, so a
  suspended courier gets 403 ACCOUNT_NOT_ACTIVE; M7):
  - GET /courier: state (availability, vehicleType, positionFresh, ...).
  - PUT /courier/position { lat, lng, accuracyM?, headingDeg?, speedMps?, recordedAt (ISO with offset) } → 204. Strict body,
    one row per courier, received_at = server time. Every 3 s from the app/simulator.
  - POST /courier/availability { online } → state. Online needs a position younger than courier_fresh_position_s
    (409 POSITION_STALE, details.maxAgeS). Offline releases a pending offer (declined with reason went_offline).
  - GET /courier/offers/current → { offer | null }: restaurant, distanceToRestaurantM, deliveryDistanceM, itemCount,
    secondsLeft. No customer data before accepting (decision J).
  - POST /courier/offers/:id/accept → { offerId, orderId, orderCode, status, version, order, route } (route null if OSRM fails).
    POST /courier/offers/:id/decline { reason?: too_far|busy|vehicle_unsuitable|other }. Someone else's offer → 404 OFFER_NOT_FOUND;
    no longer pending → 409 OFFER_CLOSED (details.offerStatus); a late accept (past expires_at, sweep not run yet) →
    409 OFFER_CLOSED {offerStatus: 'expired'} and the offer stays pending until the S4 sweep expires it. Repeats → 200.
  - GET /courier/orders/current → { order | null } (accepted / ready_for_pickup / picked_up): customer first name +
    delivery address, never the phone; items; times.
  - POST /courier/orders/:id/pickup (T12, from accepted or ready_for_pickup) → order + route to the customer;
    POST /courier/orders/:id/deliver (T13, from picked_up). Both check the STORED position: older than
    courier_fresh_position_s → 409 POSITION_STALE, farther than location_check_radius_m (150) → 409 TOO_FAR_AWAY
    { distanceM, maxDistanceM }. A courier who lost the order → 409 ORDER_STATUS_CHANGED; one who never had it → 404 ORDER_NOT_FOUND.
  - POST /courier/orders/:id/problems { category: customer_unreachable|wrong_or_missing_items|vehicle_issue|restaurant_closed|other,
    note? (required for other, max 1000) } (R5, M9) → 201 the courier_problem incident { id, orderId, category, details, openedAt };
    one open per order (again → 200 with it). Own order in accepted/ready_for_pickup/picked_up; never changes the order.
- Admin (admin role + a live session: requireLiveSession; M9, one order at a time, the lists come in M11). Every action needs
  the version the admin saw → 409 VERSION_CONFLICT { status, version }; wrong state → 409 ORDER_STATUS_CHANGED { status,
  dispatchState }; audit actor admin:{id}, the reason in order_status_history. All answer with the admin order view.
  - GET /admin/orders/:id: order + version, dispatchState/Round/Deadline, courierId, times, cancel fields, incidents[], cancelRequests[].
  - POST /admin/orders/:id/cancel { reason (3-500), version } (T15, any non-terminal; cancel_reason admin_cancelled, note = reason).
  - POST /admin/orders/:id/mark-picked-up { reason, version } (T16, a courier assigned, no location check).
  - POST /admin/orders/:id/mark-delivered { reason, version } (T17, from picked_up, captures). An open courier_problem
    customer_unreachable younger than customer_unreachable_wait_s (600) → 409 CUSTOMER_WAIT_NOT_OVER { waitS, secondsLeft } (R6).
  - POST /admin/orders/:id/retry-dispatch { version } (S7, from no_courier: round + 1, new deadline, no_courier incident resolved).
  - POST /admin/orders/:id/reassign-courier { reason, version } (S8, assigned before pickup: offer withdrawn, courier_id NULL,
    searching with a new deadline, courier_problem resolved; the old courier is never offered this order again).
  - POST /admin/cancel-requests/:id/approve|reject { version } (T14 step 2; version = the REQUEST's version). Approve =
    cancelled as by the restaurant (its reason code). Unknown → 404 CANCEL_REQUEST_NOT_FOUND; decided or superseded (the
    courier picked up first) → 409 CANCEL_REQUEST_CLOSED { requestStatus, status }.
- Customer only:
  - GET|POST /addresses, PATCH|DELETE /addresses/:id, PUT /addresses/:id/default
  - GET|DELETE /cart, PUT|DELETE /cart/items/:menuItemId (body { restaurantId, quantity }), PUT /cart/address { addressId }
  - POST /orders (header Idempotency-Key, body { expectedTotalMinor }; 201 new, 200 replay; response = order + clientSecret,
    null if Stripe failed), GET /orders?limit&before, GET /orders/:id (database only, never calls Stripe),
    GET /orders/:id/payment → { clientSecret } (creates or retrieves the PaymentIntent; 409 ORDER_NOT_PAYABLE if not pending_payment),
    POST /orders/:id/cancel { note? (max 500) } (T5 while pending_payment → abandoned_checkout + cart restored; T9 while placed →
    customer_cancelled, no cart restore; M9 T18 while accepted/ready_for_pickup with dispatch_state no_courier and nobody
    assigned → cancel_reason no_courier, offer withdrawn, incident resolved; 200 with the order, also on a repeat; otherwise 409 ORDER_NOT_CANCELLABLE
    { status, dispatchState }, message "A courier just accepted this order" when assigned).
    POST /orders also refuses with 409 NO_COURIER_NEARBY when no online, active HUMAN courier with a fresh position is within
    10 km of the restaurant (T1 guard, human orders only; platform setting checkout_courier_check: 1 on, 0 off; 0 in the test database).
    M9b: body may have deliveryMode 'human' (default) | 'robot'; robot needs a sk_test_ STRIPE_SECRET_KEY (else 409
    ROBOTS_UNAVAILABLE) and expectedTotalMinor = the cart's robotTotalMinor. GET /cart also returns robotDelivery
    { vehicle robot|robot_car, distanceM, feeMinor, etaS } | null and robotTotalMinor. The order view has deliveryMode;
    tracking's courier has isRobot.
    The order view also has paymentAttempts, maxPaymentAttempts, lastPaymentError, cancelReason, cancelNote, dispatchState.
  - GET /orders/:id/tracking (M7b, polled every 3 s, database only) → { orderId, status, leg, restaurant {name,lat,lng},
    destination {lat,lng}, courier { firstName, vehicleType, position { lat, lng, headingDeg, ageS, stale } | null } | null }.
    Courier only while courier_id is set AND status is accepted/ready_for_pickup/picked_up (the status check is in the
    users JOIN's ON); leg 'to_restaurant' before pickup, 'to_customer' after, else null. stale = received_at older than
    courier_fresh_position_s.
  - GET /orders/:id/route (M7b, once per leg) → { leg, route | null }: to_restaurant = courier's position → restaurant,
    to_customer = restaurant → delivery point (cached since checkout). getRouteOrNull: null on no position, OSRM error or > 2.5 s.

## Error codes
- 400: VALIDATION_ERROR, INVALID_INPUT, INVALID_JSON, INVALID_OR_EXPIRED_TOKEN, INVALID_SIGNATURE (Stripe webhook)
- 401: UNAUTHENTICATED, ACCESS_TOKEN_EXPIRED, INVALID_CREDENTIALS, INVALID_REFRESH_TOKEN, SESSION_ENDED
- 403: FORBIDDEN, ACCOUNT_NOT_ACTIVE, NO_RESTAURANT, BRAND_NOT_EDITABLE, NO_COURIER_PROFILE
- 404: NOT_FOUND, USER_NOT_FOUND, RESTAURANT_NOT_FOUND, MENU_ITEM_NOT_FOUND, ADDRESS_NOT_FOUND, ORDER_NOT_FOUND, PLACE_NOT_FOUND,
  OFFER_NOT_FOUND, CANCEL_REQUEST_NOT_FOUND
- M11 + lifecycle: 403 WRONG_PASSWORD · 404 APPLICATION_NOT_FOUND, INCIDENT_NOT_FOUND, SETTING_NOT_FOUND · 409 USER_NOT_READY,
  APPLICATION_CLOSED, USER_STATUS_CHANGED, COURIER_ON_DELIVERY, USER_HAS_ACTIVE_ORDERS, INCIDENT_CLOSED, NOT_CAPTURE_FAILED,
  CAPTURE_RETRY_PENDING, CANNOT_REAPPLY, APPLICATION_LIMIT
- 409 (M9): NO_COURIER_NEARBY, VERSION_CONFLICT, CANCEL_REQUEST_CLOSED, CUSTOMER_WAIT_NOT_OVER; (M9b) ROBOTS_UNAVAILABLE;
  (M10b) CHAT_NOT_AVAILABLE, CONVERSATION_CLOSED, NEW_MESSAGES · 404 (M10b) CONVERSATION_NOT_FOUND
- 409: CONFLICT, CONSTRAINT_VIOLATION, REFERENCE_VIOLATION, EMAIL_TAKEN, REFRESH_IN_PROGRESS, RESTAURANT_ALREADY_CLAIMED,
  RESTAURANT_AUTO_PAUSED, RESTAURANT_UNAVAILABLE, RESTAURANT_CLOSED, ADDRESS_LIMIT, CART_EMPTY, CART_NO_ADDRESS,
  CART_OTHER_RESTAURANT, ITEM_UNAVAILABLE, PRICE_CHANGED, ORDER_NOT_PAYABLE, ORDER_NOT_CANCELLABLE,
  ORDER_STATUS_CHANGED, ACCEPT_WINDOW_OVER, POSITION_STALE, TOO_FAR_AWAY, OFFER_CLOSED (CONSTRAINT_VIOLATION is also what the DB transition guard gives, should a service ever slip)
- 413: PAYLOAD_TOO_LARGE · 422: ADDRESS_OUT_OF_RANGE, MIN_ORDER_NOT_MET, NO_ROUTE · 429: RATE_LIMITED
- 500: INTERNAL_ERROR · 502: OSM_UNAVAILABLE, ROUTING_UNAVAILABLE, PAYMENT_UNAVAILABLE

## Env vars (.env; every process.env read in src and config)
PORT (default 3000), DB_HOST, DB_PORT, DB_NAME, DB_NAME_TEST, DB_USER, DB_PASSWORD, JWT_SECRET (required),
FRONTEND_URL (nginx address, http://localhost:8080 in dev), OSM_USER_AGENT, OSM_COUNTRIES, OSM_MIN_GAP_MS,
OSRM_BASE_URL (default https://router.project-osrm.org), OSRM_MIN_GAP_MS, RATE_LIMIT_DISABLED, LOG_LEVEL, NODE_ENV,
STRIPE_SECRET_KEY (required; must start with sk_test_ outside production), STRIPE_WEBHOOK_SECRET (required; whsec_ from `stripe listen`),
REDIS_URL (required by the API and the worker since M10a; redis://127.0.0.1:6379, the bitefetch-redis container from docker-compose.yml).
MAIL_TRANSPORT (smtp | memory; tests set memory), SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS (both optional: Mailpit has no
login), MAIL_FROM. Dev: Mailpit (docker-compose, 127.0.0.1:1025, inbox http://localhost:8025, dev.ps1 starts it when SMTP_HOST
is local). Production: Brevo (smtp-relay.brevo.com:587, SMTP login + key; MAIL_FROM = a verified Brevo sender).
Required at startup (src/config/requiredEnv.ts, imported first by server.ts and worker.ts; one message lists every missing
name): DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, JWT_SECRET, FRONTEND_URL, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, REDIS_URL,
SMTP_HOST, SMTP_PORT, MAIL_FROM.
Email (M14, 2026-12-02): src/mail/mailer.ts (nodemailer; sendMailInBackground after the commit, not awaited; failures logged
with the kind, never the mail) + src/mail/templates.ts (activation, password reset, chat reply; text + escaped html). Tests read
the links from getSentMails() (tests/helpers/http.ts). Unit tests: tests/unit/mailer, tests/unit/mailTemplates.

# Current state

## Done
- M1–M3: auth (JWT access + refresh, 401 retry on the web), roles (customer, owner, courier, admin),
  restaurants/brands/menus, OSM search + import, owner claim flow, manual restaurant. M3 tests pass.
- M4 (done): delivery addresses CRUD (max 10; deleting the default promotes the newest remaining),
  cart (one per customer, row lock, one restaurant at a time), OSRM route + route_cache (7 days),
  delivery fee (150 cents up to 3 km + 40 per started extra km, max route 7000 m),
  checkout (POST /orders, Idempotency-Key header, expectedTotalMinor → 409 PRICE_CHANGED,
  order_code BF-XXXXX, snapshots, status history), GET /orders and GET /orders/:id.
  Tests: tests/integration/orders/* + tests/unit/deliveryFee.test.ts (helpers in tests/helpers/customer.ts).
- Web: login + session restore, header (profile, cartoon Orders and Cart buttons), address search,
  nearby restaurants, menu page with cartoon "Add", cart context, addresses page, cart page,
  checkout (PlaceOrderButton, per-attempt Idempotency-Key), order page, orders list (Load more).

## Done: M5 Stripe (2026-11-20)
Stripe sandbox "BiteFetch", Stripe CLI, `stripe@23` (create param is `allowed_payment_method_types`).
How to run it locally (keys, `stripe listen`, test cards, troubleshooting): README.md.
- stripeClient.ts (sk_test_ guard, 2 retries, 10 s timeout). paymentService: ensurePaymentIntent (manual capture, card only,
  key order:{id}:pi, created after the checkout COMMIT, client secret never stored), voidPayment (Stripe key
  order:{id}:void:{attempt}, "already canceled" = success → payment_status voided), capturePayment (key
  order:{id}:capture:{attempt}, capture_attempts, gives up after capture_auto_retries → capture_failed + incident, only if delivered).
- Webhook (webhookService): stripe_events dedupe + handler in one transaction, actor system:stripe.
  T3 amount_capturable_updated → placed (+ accept_deadline, outbox order.placed for M10; late after expiry/cancel → void).
  T2 payment_failed → payment_attempts + 1, last_payment_error (200 chars); the 5th → expired too_many_attempts.
- outbox.ts (enqueueOutbox, queuePaymentVoid key order:{id}:void → one void per order) and paymentOutbox.ts
  (processPaymentOutbox: max 10 rows per pass, FOR UPDATE SKIP LOCKED + 120 s lease, backoff 30 s doubling to 1 h).
- paymentExpiry.ts: expireOrder (T4, used by the sweep and the 5th decline) and expirePendingPayments (sweep, one
  transaction per order, SKIP LOCKED, max 50, actor system:expiry).
- orderCancelService.ts: T5 (M6: cancelCustomerOrder, also T9). T4 and T5 restore the cart with cartService.restoreCartFromOrder
  (only into an empty cart; sets carts.restaurant_id BEFORE the items because of the cart_items_brand_check trigger).
- jobs/paymentJobs.ts: 5 s timer (expiry, then outbox), started only in server.ts (not in tests). Moves to the worker in M8.
- Tests: tests/integration/payments/* (45). Stripe is faked for EVERY test file: tests/helpers/fakeStripe.ts +
  stripeMock.ts (setupFilesAfterEnv); signed webhooks and order helpers in tests/helpers/payments.ts.
- Web: Payment Element on OrderPage while pending_payment (PaymentSection + PaymentForm, polling every 3 s,
  time left, attempts left, Cancel), checkout passes the clientSecret in router state.

  Manual test-mode run in the browser done 2026-11-21 (4242 → placed, 9995 → decline, Cancel, expiry). Gotchas:
  `stripe listen --api-key <sk_test_ from .env>` (the CLI login was a different account); restart the API after
  changing .env (tsx watch does not reload it).

## Done: M6 Restaurant order handling (2026-11-21, API only)
- orderTransition.ts: lockOrder(client, id, { customerId } | { restaurantId }) = SELECT ... FOR UPDATE scoped to the
  caller (404 ORDER_NOT_FOUND otherwise) + assertStatus(order, allowed, code?, message?) → 409 with details.status.
  This is the "central transition" helper; each service writes its own UPDATE (the columns differ per T).
- ownerOrderService.ts: listOwnerActiveOrders (board), acceptOrder T6 (accept_deadline > now() in the UPDATE,
  dispatch_after = greatest(now, ready − dispatch_lead_s), dispatch_state not_started), rejectOrder T7, markOrderReady T10
  (dispatch_after = least(dispatch_after, now), resolves kitchen_late), ownerCancelOrder T11 (withdraws a pending offer,
  courier_id NULL, resolves kitchen_late). T6/T7 reset restaurants.consecutive_timeouts unless auto-paused.
  Every action is idempotent for the same actor (repeat → 200 with the stored state). Void via queuePaymentVoid (outbox).
- acceptTimeout.ts: T8 rejectTimedOutOrders (sweep, SKIP LOCKED, max 50, actor system:accept-timeout,
  restaurant_timeout); counts consecutive_timeouts; at AUTO_PAUSE_TIMEOUTS (2) pauses 30 days and opens one
  restaurant_unresponsive incident (ON CONFLICT on order_incidents_restaurant_open_uq). Runs in jobs/paymentJobs.ts
  (expiry → accept timeout → outbox).
- DB guard orders_transition_guard (migration 9) already matched §2.1 1:1; no migration needed.
- Decision: no optimistic version check on owner actions (FOR UPDATE + status check is the right test for "from placed");
  expectedVersion comes with the admin endpoints in M11 (T14-T17), where the admin acts on a page read earlier.
- Tests: tests/integration/restaurantOrders/* (83, helpers in tests/helpers/restaurantOrders.ts):
  transitionGuard (9 x 9 matrix in SQL: 13 allowed, 59 refused, T1 insert rule, T2 self-loop), accept, reject, ready,
  ownerCancel, acceptTimeout, customerCancel (T9), board, races (accept vs cancel/reject, ready vs cancel, sweep vs cancel).
  resetAccountTables now also deletes order_offers. payments/cancel.test.ts: the "409 once placed" case became T9.
  Jest note: testMatch globs skip dot folders, so tests do not run from a checkout under .claude/worktrees.

## Done: M7 Dispatch and courier delivery (2026-11-23, API + 133 tests; D1 happy path passed 2026-11-23)
Scope (decisions A-K, 2026-11-22): S1-S5, T12, T13, simulator, happy path script. S6 no_courier, S9 second round and
missed-offer counting → M9; auto-offline → M8; T1 "fresh courier within 10 km" checkout guard → M9.
- courierService.ts: lockActiveCourier (users row FOR NO KEY UPDATE: the offer insert's FK takes KEY SHARE, so FOR UPDATE
  would deadlock), position upsert, availability. Going offline = commit offline, then release the pending offer in a
  second transaction (closeOfferAsDeclined 'went_offline') and kick dispatch.
- courierSearch.ts: findCourierCandidates = bounding box (BOX_M_PER_DEGREE 111 000, never smaller than the circle) +
  haversine <= SEARCH_RADIUS_M (10 km, constant; the 3/6/10 km rounds became one "nearest" query), fresh position,
  online, user active, no active order, no pending offer, not asked this round; nearest, then went_online_at; limit 5.
- dispatchService.ts: S1 claimOrderToStart, S2 claimOrderToSearch + tryOffer (locks the profile `online FOR NO KEY UPDATE
  SKIP LOCKED`, re-checks, INSERT ... ON CONFLICT DO NOTHING); no candidate → next_search_at backoff 2/5/10/30 s by the
  search age. dispatchDueOrders (timer), dispatchOrderNow and dispatchWaitingOrdersNear (kicks after commit, never throw).
- offerTimeout.ts: S4 expireTimedOutOffers (SKIP LOCKED, max 100). jobs/dispatchJobs.ts: 2 s timer (expiry, then dispatch),
  started in server.ts. Moves to the worker in M8.
- courierOfferService.ts: current offer, decline (S3), accept (S5: lock order user → order → offer; overdue pending → expired + 409).
- courierOrderService.ts: current order, T12 pickup, T13 deliver (proximity on the stored position, queuePaymentCapture,
  resolves incidents, frees the courier → dispatchWaitingOrdersNear). orderTransition.ts: courier scope
  (courier_id = me OR an accepted/withdrawn offer of mine) + assertAssignedCourier. routeService.getRouteOrNull (2.5 s cap).
  utils/geo.ts distanceMeters, utils/deliveryEta.ts (bike 1.5, scooter 1.2, car 1.0 × OSRM car duration; 25 km/h fallback).
- Scripts (`scripts/`, typechecked with src, never imported by it): lib/apiClient (re-login on ACCESS_TOKEN_EXPIRED),
  lib/movement (polyline decode, moveAlong, randomPointNear), lib/courierBot.
  `npm run simulate:courier` (fleet of 2-6 seed couriers, --couriers N, --restaurant, --email, --answer, --speedup, --once).
  `npm run happy-path` (-- --runs 5 for D1): needs the API + `stripe listen`; new customer per run (signup limit 5/h),
  activation token inserted in the dev DB, pays with pm_card_visa via the secret key, local API only.
- Seed: courier1..courier6 (bike, scooter, car, bike, scooter, car).
- Tests: tests/integration/dispatch/* (112, helpers in tests/helpers/dispatch.ts) + tests/unit/courierMath.test.ts (21):
  courierAvailability (36: access per route incl. NO_COURIER_PROFILE/ACCOUNT_NOT_ACTIVE, position upsert + validation,
  online/offline, offline releases the offer), courierSearch (14: nearest, ties, every exclusion, 9.9 vs 10.1 km, box vs
  circle), dispatch (16: S1, S2, backoff 2/5/10/30, kicks, S4), offers (16: no customer data, decline, accept, late accept,
  withdrawn), pickupDeliver (19: T12/T13, proximity, ETA per vehicle + fallback, capture key, lost order 409 vs 404),
  races (9, each run 8 times: accept vs expiry, accept vs T11, two passes, decline vs expiry, offline vs dispatch/accept,
  double accept, double deliver, pickup vs T11), dispatchJobs (2: the real 2 s timer with only setInterval faked).
  No src bugs found. resetAccountTables now also deletes order_cancel_requests, courier_positions and courier_profiles.
  Time travel: passOfferDeadline also moves offered_at back (CHECK order_offers_expiry_after_offer).

## Done: M7b Customer live courier map (2026-11-23, API + web + 26 tests; browser DoD check pending)
Decisions A-H: two endpoints (tracking poll + route per leg), legs, courier = first name + vehicle, stale flag, own order
only (404), no migration and no new error codes, react-leaflet@5, OrderPage polls every non-final status.
- trackingService.ts: getOrderTracking (one SELECT, LEFT JOINs users/courier_profiles/courier_positions, status filter in
  the ON so a finished order still returns its row), getOrderRoute (reuses getOrderTracking, then getRouteOrNull).
  Handlers in orderController, routes in orderRoutes (customer router, validateIdParam).
- Web: see bitefetch-web/CLAUDE.md (CourierMap, LiveTracking on OrderPage).
- Tests: tests/integration/tracking/* (helpers in tests/helpers/tracking.ts: getTracking, getRoute, fetchedUrls).
  tracking (15): 401/403/400/404, no courier when placed or accepted without one, exact courier keys (no leaks),
  legs per status, T11 and delivered hide the courier (courier_id still set), position null / fresh / 40 s stale /
  the boundary, headingDeg. route (11): same access cases, no OSRM call without a leg or a position, the OSRM URL
  from the courier's current position, to_customer from the checkout cache, OSRM 500 → null, a 3 s OSRM → null at 2.5 s
  (the slow test waits for the late answer so it cannot leak into the next test). No src bugs found.

## Done: M8 Worker service and sweepers (2026-11-23, code + 43 tests)
Decisions A-I: separate process, one job runner, graceful shutdown, health log, reconciliation, auto-offline,
settings cache, hourly retention. S6 no_courier stays in M9. Stayed TypeScript (the worker reuses the services).
- The API (server.ts) starts NO timers any more. `npm run worker` → src/worker.ts: SELECT 1 (fail fast), starts every
  job in src/jobs/jobList.ts, health log every 60 s (warn "Job looks stuck" when no pass finished for 5 intervals, min
  1 min), SIGINT/SIGTERM → stop all jobs, wait ≤ 10 s, pool.end(), exit 0 (exit 1 on timeout).
- jobs/jobRunner.ts startJob({name, everyMs, run}): setTimeout chain (next pass planned in finally, so passes never
  overlap; everyMs counts from the END of a pass), first pass at once (schedule(0)), stats per job, stop() waits for
  the running pass. jobs/paymentJobs.ts and jobs/dispatchJobs.ts were deleted.
- jobList.ts: payment-expiry 5 s, accept-timeout 5 s, payment-outbox 5 s, dispatch 2 s (S4 then S1/S2),
  payment-reconciliation 60 s, courier-auto-offline 15 s, retention 1 h.
- settingsService: whole platform_settings table cached 10 s per process (lazy reload, one shared in-flight load,
  a failed load is not cached); clearSettingsCache() (called in tests/helpers/setupDb.ts beforeEach).
- paymentAuthorization.ts placeAuthorizedOrder(client, order, pi, acceptWindowS): T3 rules moved out of
  webhookService.onAuthorized (late → void, not pending → skip, amount ≠ total → refuse, else placed + outbox
  order.placed); returns the outcome. The caller locks the order and reads the setting before the lock.
- paymentReconciliation.ts reconcilePendingPayments: ≤ 20 pending_payment orders with a PI older than
  reconcile_after_s (no lock), paymentIntents.retrieve OUTSIDE any transaction (break on a Stripe error), then per
  order a short transaction (FOR UPDATE SKIP LOCKED, id AND PI match): requires_capture → placeAuthorizedOrder,
  canceled → expireOrder('payment_window'). Actor system:reconcile.
- courierAutoOffline.ts setSilentCouriersOffline: ≤ 50 online active couriers with no position for
  courier_no_position_offline_s (120) and NO active order (design note 17); per courier: users row FOR NO KEY UPDATE
  SKIP LOCKED, UPDATE ... offline 'no_position' with the same SILENT_AND_FREE check under the lock, then
  courierService.releasePendingOffer (extracted from goOffline: give back the pending offer + dispatchOrderNow).
  Actor system:auto-offline. Gotcha: an unused $n parameter fails in Postgres ("could not determine data type").
- retention.ts runRetention: SELECT * FROM run_retention() (SQL rules: outbox 7 d, stripe_events 30 d, tokens,
  offers 12 months, expired caches, stale carts, audit 24 months, A4 never-activated users 7 d; 5000 rows per table
  per call; drops order_status_history partitions > 12 months and creates the next 3).
- Tests (43, helpers in tests/helpers/worker.ts: setSetting/restoreSettings because platform_settings is NOT reset
  between tests, ageOrder): tests/unit/jobRunner (7, jest fake timers incl. Date; afterEach must advance fake time
  while stop() waits for a slow pass), tests/integration/worker/: settingsCache (6), reconciliation (11: placed with
  actor system:reconcile, canceled → expired + cart + one void, young/in-progress untouched, Stripe down stops the
  pass, webhook + reconcile in parallel = one T3, max 20 oldest first), autoOffline (10: silent/no row/young,
  offline or suspended untouched, active delivery in 3 statuses untouched, offer declined went_offline and the next
  courier offered in the same pass, two passes = one offline), retention (3), outboxLease (3 = the DoD: worker died
  before / after the Stripe call, two workers after the lease), jobList (1); dispatch/dispatchJobs rewritten (2, real
  timers, the 'dispatch' entry of JOBS). Also re-ran payments + dispatch + restaurantOrders: 240 green.
  No src bugs found by the tests (the unused-$1 bug in auto-offline was caught and fixed before them).

## Done: M9 Unhappy paths and incidents (2026-11-24, code + 110 tests; written by Claude Code at the developer's request, not piece by piece)
Decisions: admin ACTIONS on one order now (T14 decide, T15, T16, T17, S7, S8 + GET /admin/orders/:id), the admin lists /
queues stay in M11; the admin's version = orders.version (T14: the request's own version); audit actor admin:{id}.
- Migration 1794200000000: platform setting checkout_courier_check (1). Run `npm run migrate:up` on the dev DB.
  With 1, a browser checkout needs a courier online (simulator), else set it to 0 in the dev DB.
- orderCancellation.ts cancelLockedOrder: the one "→ cancelled" for T5/T9/T11/T14/T15/T18 (courier released unless picked
  up, pending offer withdrawn, pending cancel request superseded, void, every open incident resolved). Returns the freed
  courier → dispatchWaitingOrdersNear after the commit. orderTransition: scope { anyOrder: true }, dispatchState in
  LockedOrder, assertVersion (VERSION_CONFLICT), ACTIVE_STATUSES.
- incidents.ts openOrderIncident (ON CONFLICT on the open-per-type index) / resolveOrderIncidents (types or 'all').
- orderCancelService: T18 (no_courier + courier_id NULL → cancel_reason no_courier), optional note → cancel_note.
- ownerOrderService: T7 unavailableItemIds (restaurant_item_availability, only items of the order) + cart restore
  (also T8 in acceptTimeout); T11 via cancelLockedOrder; requestOrderCancellation (T14 step 1).
- Missed offers (flow 3 Q2): offerTimeout S4 is one statement (expire + consecutive_missed_offers + 1, at
  MISSED_OFFERS_LIMIT 2 an online courier goes offline missed_offers); decline (S3) and accept (S5) reset to 0.
- dispatchService: S6 markNoCourierOrders (dispatch job: S4 → S6 → S1/S2; incident no_courier), S9 startSecondRound
  (round 1, searching, second_round_after_s, no candidate at all → round 2 at once; deadline not moved; at most once).
  courierSearch + dispatchWaitingOrdersNear: a courier whose offer for THIS order expired or was withdrawn (S8) is never
  asked again for it, in any round (so round 2 re-asks only decliners). hasCourierNear for the T1 guard.
- incidentSweeps.ts (job incident-sweep, 30 s): kitchen_late (accepted, estimated_ready_at + 600 s) and delivery_overdue
  (picked_up, estimated_delivery_at + 1800 s); one statement each, FOR UPDATE OF o SKIP LOCKED (re-checks the status, so a
  ready/delivered order never gets one), once per order (not reopened after the admin resolved it).
- courierOrderService: markPickedUp / markDelivered shared by T12/T16 and T13/T17 (deliver now resolves every open
  incident but capture_failed); reportProblem (R5).
- adminOrderService.ts + adminRoutes (requireAuth, requireRole('admin'), requireLiveSession) + adminSchema.
- scripts/happyPath.ts: the courier goes online BEFORE the checkout (T1 guard) and the run waits until GET /courier says online.
  Not re-run (needs the API): run `npm run happy-path` once.
- Tests: tests/integration/unhappy/* (110, helpers in tests/helpers/unhappy.ts; createAdmin logs in for real because of
  requireLiveSession): one file per diagram page: restaurantRejects (9), courierDeclines (9), offerTimesOut (9),
  nobodyAccepts (20: S6, kick from no_courier, S9 ×4, S7, two admins, T15, T18 + T18 vs accept ×6), customerCancels (10),
  paymentFails (8); plus incidents (15), adminActions (23), checkoutCourierGuard (7). setupDb sets checkout_courier_check 0.
  Changed for the new behaviour: customerCancel (details has dispatchState), jobList (incident-sweep), dispatch/races
  (accept vs expiry got a 20 s timeout: about 5 s already in M8, flaky at Jest's default 5 s).
  Re-ran unhappy + restaurantOrders + dispatch + payments + worker + orders + tracking + unit: 530 green. No src bugs found.

## Done: M9b Robot couriers (2026-11-25, code + 49 tests; full `npm test` green and happy-path --mode robot passed (DoD))
Decisions A-G (2026-11-25): the worker decides (robot online + position at the restaurant), the runner only drives;
cart keeps `delivery` (human) + robotDelivery/robotTotalMinor; deliveryMode optional (default human); robots only with
sk_test_ (409 ROBOTS_UNAVAILABLE, the runner refuses too); one robot per customer (a second robot order waits);
idle robots offline after robot_idle_offline_s; enum values in their own noTransaction migration.
- Migrations 1794300000000 (vehicle_type robot, robot_car; noTransaction) and 1794300000001 (courier_profiles.is_robot +
  CHECK is_robot = robot vehicle, orders.delivery_mode, settings robot_max_distance_m 2000, robot_fee_discount_pct 50,
  robot_car_fee_discount_pct 30, robot_idle_offline_s 300). Seed robot1-3 (robot), robot4-6 (robot_car), "R1 Robot".
  Run migrate:up, migrate:test:up and seed.
- utils: discountedFeeMinor (floor, pct clamped), deliveryEtaSeconds robot = distance at 6 km/h, robot_car = car x 1.25,
  robotVehicleFor (sidewalk up to robot_max_distance_m). deliveryQuoteService.quoteDeliveryOptions (one route, both
  quotes; robot null unless robotsEnabled()). Checkout: deliveryMode, T1 only for human, fee of the chosen mode, stored.
- courierSearch: SearchInput.robotVehicle (null = humans only, else only robots of that vehicle); hasCourierNear humans
  only. dispatchService: claims read delivery_mode/delivery_distance_m; dispatchWaitingOrdersNear only orders of the
  courier's kind.
- robotDispatch.ts: startRobotsForDueOrders (job robot-start, 2 s: robot order searching, nobody assigned, no pending
  offer, customer has no other robot on an order; skipped if findCourierCandidates already finds a robot; picks the
  least recently started free robot of the vehicle, never one whose offer for this order expired/withdrawn; position at
  the restaurant, online, next_search_at now, then dispatchOrderNow) and setIdleRobotsOffline (job robot-idle, 30 s).
- scripts/robotRunner.ts (`npm run robots`): robot1..6, polls GET /courier; online + offer/order → courierBot in managed
  mode (does not go online itself, one job, offline when no order and no offer). Ctrl+C once = finish deliveries.
  happyPath `--mode robot` (needs worker + robots; checks tracking isRobot).
- Tests (49, helpers in tests/helpers/robots.ts; createCourier now takes vehicle robot/robot_car and sets is_robot):
  tests/unit/robotMath (18: discount rounding/clamp, robot ETA, vehicle by distance incl. exactly 2000 m),
  tests/integration/robots/robotCheckout (13: both quotes 1500 / 3001 m, robots off with a live key, out of range,
  robot checkout stored + order view, default human, PRICE_CHANGED with the human total, ROBOTS_UNAVAILABLE, replay after
  the key changed, bad mode 400, T1 guard: human 409 / robot 201, an online robot does not count, a human does),
  robotDispatch (18: the split both ways and by vehicle, start at the restaurant + offer, no second start, robot car
  beyond 2 km, never for human orders, an online free robot is used instead, busy fleet, one robot per customer, an
  expired robot is not restarted, tracking isRobot, idle job: 5 min idle → offline, young / recent offer / on a
  delivery / human untouched). Changed for the new shapes: orders/cart (empty cart), tracking (courier keys), worker/jobList.
  Full `npm test` green 2026-11-25 (run alone: two runs at once on the test DB give deadlocks and duplicate keys; the
  earlier outbox "flake" was exactly that). No src bugs found.
- dev.ps1 (workspace) starts the robot runner by default ('robots' tab after the API answers; -NoRobots to skip,
  -RobotsArgs to pass options): robot orders are only delivered while it runs, so it is always on like the worker
  (production: one more service in M14). Without it a robot order's offers expire and it ends as no_courier.
- DoD (the developer): no human courier online; API + worker + `npm run robots` + stripe listen;
  `npm run happy-path -- --mode robot` delivers and captures at the robot price.

## Done: M10a Realtime (2026-11-27, code + 77 tests; browser check by the developer pending; M10b chat next)
Decisions (2026-11-26, the developer chose Redis): Redis 7 in Docker (docker-compose.yml, container bitefetch-redis,
127.0.0.1:6379, no persistence; dev.ps1 runs `docker compose up -d --wait redis`); the event SOURCE is Postgres triggers
(pg_notify on channel bf_events, delivered only at COMMIT); ONE relay in the worker LISTENs and publishes with
@socket.io/redis-emitter; every API instance delivers through @socket.io/redis-adapter. Events are nudges (pages refetch
over HTTP) except courier.position. redis@4 pinned (adapter 8.3 / emitter 5.1 predate node-redis 5).
- Migration 1794400000000_realtime-events: triggers orders_notify_event (AFTER UPDATE, WHEN status / dispatch_state /
  courier_id / payment_status / payment_attempts / estimated_ready_at / estimated_delivery_at changed), order_offers
  insert + status update, courier_positions (only while the courier has an active order; carries the position),
  users status. Payload ids are text. Run migrate:up and migrate:test:up.
- src/realtime/: redis.ts (connectRedis: fail fast at startup, retry forever later, 'error' listener; closeRedis),
  rooms.ts (user:{id}, restaurant:{id}, order:{id}, admins), events.ts (typed event maps, copied in bitefetch-web),
  socketServer.ts (createSocketServer on the API's HTTP server, path /socket.io; handshake: checkToken (access JWT in
  handshake.auth.token, disconnect at token exp) + loadAccount (users.status active, owner restaurant ids); codes
  UNAUTHENTICATED / ACCESS_TOKEN_EXPIRED / ACCOUNT_NOT_ACTIVE / INTERNAL_ERROR in err.message and err.data.code; auto rooms;
  order.watch {orderId} with ack { ok } | { ok: false, code VALIDATION_ERROR | ORDER_NOT_FOUND | INTERNAL_ERROR } (customer:
  own order, admin: any, others ORDER_NOT_FOUND); order.unwatch), eventRouting.ts (zod parseDbEvent, pure routeDbEvent:
  order.new to restaurant on pending_payment → placed; order.updated to order/customer/couriers (+ restaurant once paid);
  offer.created / offer.closed to the courier; courier.position to the order room; user not active → disconnectSockets),
  eventRelay.ts (dedicated pg Client with LISTEN, reconnect with backoff, stats, stop()).
- server.ts: createServer(app) → createSocketServer → listen; graceful shutdown (sockets + HTTP, Redis, pool; 10 s).
  worker.ts: relay started after SELECT 1 and before the jobs, stopped after them, relay stats in the health log.
  nginx dev.conf: location /api/socket.io/ with the WebSocket upgrade (map $connection_upgrade), proxy_read_timeout 60s.
- Tests (77; helpers tests/helpers/realtime.ts: startRealtimeServer on a free port, accessToken with ttl/secret,
  connect/refusalCode, watch, roomsOf via io.local, record/waitFor, listenDb with a fence notification for exact
  "nothing else" checks): tests/unit/eventRouting (24), tests/integration/realtime/triggers (10: payment, accept,
  decline, no-op and rollback silent, offers, positions only on a delivery, users), socketServer (31: every refusal code,
  rooms per role, two tabs, leave on disconnect, token expiry → 'io server disconnect', order.watch access and bad
  payloads, watch twice, no ack, unwatch, rooms lost on reconnect), endToEnd (12: the DoD path DB → relay → Redis →
  client for orders, order.new only once paid, offers, positions only to watchers, suspension disconnects every tab,
  junk notification skipped). Needs Redis; do not run them while the dev worker runs (pub/sub channels are global in Redis).
- BUG found by the tests, FIXED in M10b (2026-11-27): checkToken started the token-expiry timer before loadAccount; a
  handshake refused by loadAccount never connected, never fired 'disconnect', and the timer (up to 15 min) held the socket
  and kept the process alive (Jest waited up to 15 min to exit). Now checkToken only keeps socket.data.tokenExpiresAt and
  disconnectAtTokenExpiry starts the timer in the 'connection' handler.

## Done: M10b Chat (2026-11-27, code + web + 78 new tests; written by Claude Code in one go at the developer's request, review together)
Decisions: the design's bold Q1-Q7 (order chat active + 24 h then read-only; a customer reply reopens a resolved chat;
HTTP POST + socket fan-out; email if unread 10 min; admin read-only order chats audited = M11; text only ≤ 2000; emit after
commit + afterSeq gap fill). Email = printed with console.log like the activation links (no mail server yet).
- Migration 1794500000000_chat-realtime: settings chat_order_window_s 86400, chat_support_close_after_s 604800,
  chat_reply_email_after_s 600, chat_reply_email_every_s 3600; triggers messages_notify_insert (kind message: participants
  + seq + senderRole, NEVER the body: pg_notify refuses > 8000 bytes and that would roll back the INSERT) and
  conversations_notify_status. Run migrate:up and migrate:test:up.
- conversationService: participantSql (customer: own; owner: order chats of their restaurant; admin: support chats, typed
  $1 on purpose), getConversation (404 CONVERSATION_NOT_FOUND for outsiders), listConversations (newest first; staff only
  threads with messages), startOrderConversation (own paid order, active or ended < window; existing chat always returned,
  maybe read-only; else 409 CHAT_NOT_AVAILABLE), startSupportConversation (one live per customer, ON CONFLICT on the partial
  unique index). View: id, type, status, orderId, orderCode, restaurant, lastSeq, lastMessageAt, lastReadSeq, unreadCount,
  writable, createdAt.
- messageService: sendMessage (users.status re-checked → 403 ACCOUNT_NOT_ACTIVE; conversation FOR UPDATE; a known clientMsgId
  → 200 with the stored message, even after close; not writable → 409 CONVERSATION_CLOSED; seq = last_seq + 1 under the
  lock; a customer writing in a resolved chat reopens it; the sender's read moves to its seq), listMessages(afterSeq, limit
  ≤ 100) → { messages, lastSeq } (message: id, seq, kind, body, senderRole, mine, createdAt; sender ids never shown), markRead
  (LEAST(seq, last_seq), GREATEST with the old one), resolveConversation (staff only else 403; seenSeq ≠ last_seq → 409
  NEW_MESSAGES { lastSeq }; resolved again → 200; adds a system line "Marked as resolved").
- chatSweeps: closeExpiredConversations (job chat-close 60 s: order chats past the window, support resolved > 7 days;
  SKIP LOCKED) and sendReplyEmails (job chat-reply-email 60 s: a staff message unread by an active customer for 10 min, at
  most one per conversation per hour via last_reply_email_at; prints "Reply email to …").
- Routes: POST /orders/:id/conversation (customer router), POST /support/conversations (customer),
  /conversations (customer, owner, admin; admins need a live session): GET /, GET /:id, GET /:id/messages,
  POST /:id/messages { clientMsgId uuid, body 1-2000 trimmed } (201 / 200 replay; chatMessageLimiter 30/min per user),
  POST /:id/read { seq }, POST /:id/resolve { seenSeq }. Couriers: 403.
- Realtime: eventRouting kinds message → chat.message { conversationId, seq } and conversation → chat.updated
  { conversationId, status }, both to user:{customer} + restaurant:{id} (order) or admins (support). events.ts updated.
- Rate limits now in Redis (middleware/rateLimitStore.ts: RedisRateLimitStore, lazy client 'rate-limit', fixed window with
  INCR + PEXPIRE NX; passOnStoreError so a Redis outage lets requests through; prefix RATE_LIMIT_PREFIX, default rl).
  closeRateLimitStore in server.ts shutdown and in tests/helpers/setupDb afterAll. tests/helpers/env.ts sets a random
  RATE_LIMIT_PREFIX per test file (fresh counters per file, like the old memory store).
- Tests (78 new, helpers tests/helpers/chat.ts; resetAccountTables now deletes conversation_reads, messages, conversations
  first): tests/integration/chat/startChat (15), messages (21: order, idempotent retry also concurrent, 20 parallel sends
  gap-free, validation, 2000 emoji, outsider, suspended, read-only before the sweep, reopen, staff does not reopen, afterSeq
  paging, rate limit 30/min per user), readsResolve (13: GREATEST also concurrent, clamp, per-admin reads, inbox counts,
  resolve, NEW_MESSAGES, resolve vs message race ×5, double resolve, access), chatSweeps (9), chatRealtime (6: trigger
  payloads without body, THE DoD: two sockets, ordering, unread after reconnect; who hears what; resolve events),
  tests/unit/eventRouting (+5 chat). Changed: worker/jobList (two jobs), realtime/endToEnd (position race in the test).
  155 tests in the new and touched files green; full `npm test` not run (the developer runs it, alone, dev worker stopped).
- Web: see bitefetch-web/CLAUDE.md (ChatPanel, /chats, header Chats button, order page "Chat with the restaurant").

## Done: M11 Admin tooling (2026-11-27, API + 39 tests; written by Claude Code in one go at the developer's request)
All under /admin (requireAuth, admin, requireLiveSession). Every change sends the version seen → 409 VERSION_CONFLICT,
and writes admin_audit_log in the same transaction (adminAudit.ts writeAudit).
- Applications (adminApplicationService): GET /admin/applications?status (pending oldest first), GET /:id,
  POST /:id/approve { version } (A5: user must be pending_approval else 409 USER_NOT_READY; owner → restaurants.owner_id +
  opening_hours from the application, 409 RESTAURANT_ALREADY_CLAIMED; courier → courier_profiles offline), POST /:id/reject
  { version, reason } (A6). Decided → 409 APPLICATION_CLOSED; unknown → 404 APPLICATION_NOT_FOUND.
- Users (adminUserService): GET /admin/users?role&status&q, GET /:id, POST /:id/suspend { version, reason } (A8: refresh +
  email tokens revoked, courier offline 'suspended' + pending offer declined in the same transaction, then dispatch kicked;
  courier on a delivery → 409 COURIER_ON_DELIVERY), /reactivate { version } (A9), /delete { version, reason } (A11:
  anonymize email/name/phone/password, delete addresses + cart, owner's restaurant loses owner and closes; active orders →
  409 USER_HAS_ACTIVE_ORDERS). Admin accounts → 403; wrong status → 409 USER_STATUS_CHANGED.
- Queues (adminQueueService): GET /admin/orders?status&code, GET /admin/incidents?state&type, POST /incidents/:id/resolve
  { note } (409 INCIDENT_CLOSED), GET /admin/cancel-requests?status, POST /orders/:id/retry-capture { version } (the Parked
  trap fixed: outbox payload attemptOffset = capture_attempts, so the Stripe key goes on at :4; paymentOutbox/capturePayment
  take the offset; a later successful capture resolves the capture_failed incident; 409 NOT_CAPTURE_FAILED /
  CAPTURE_RETRY_PENDING), GET /admin/couriers/live (idea #1: online couriers, position + stale, active order, pending offer).
- Settings (adminSettingsService): GET /admin/settings (with editable/min/max), PUT /admin/settings/:key { value } (integer
  in the key's range else 400 with details {min,max}; unknown 404 SETTING_NOT_FOUND; keys without a rule 403); clears the cache.
- Also: POST /account-activations/resend { email } (always 202, M2 leftover), GET /osm/addresses/reverse?lat&lng (idea #3,
  customers, cached by 4-decimal key, { place | null }, 502 OSM_UNAVAILABLE).
- Tests: tests/integration/admin/{applications (10), users (10), queues (9 incl. an access sweep over every M11 route)},
  catalog/osmReverse (5), auth/resendActivation (3). resetAccountTables deletes admin_audit_log first.
  Note: auth/rateLimits timed out ONCE in a big mixed run (all 8 tests); green alone and with the whole auth folder. Watch it.
- Web (M12, written in the same go, NOT checked in the browser): signup (3 roles, owner picks the OSM restaurant or types it
  in + opening hours), activate / forgot / reset password pages, login messages per account status + resend, owner menu and
  restaurant pages, courier page (GPS or test position every 3 s, online, offer countdown, pickup/deliver, problems), admin
  pages (applications, users, orders + order detail actions, incidents, cancel requests, settings, fleet map), "Use my
  location" on home and addresses (idea #3). See bitefetch-web/CLAUDE.md.

## Done: finishing pass (2026-11-27, written by Claude Code at the developer's request; everything but M13/M14)
- A7 reapply + A10 self-delete (see Endpoints): accountLifecycleService.ts; authService.checkCredentials (shared with login,
  same answer for an unknown email and a wrong password); accountDeletion.ts (hasActiveOrders, revokeSessions,
  setCourierOffline, anonymizeUser) shared with admin A11, which now also re-dispatches a given-back offer. Deleting withdraws a
  pending application ('Withdrawn: account deleted'). hasActiveOrders locks the cart first: checkout locks the cart, so a
  delete never misses an order a checkout is committing (race test ×5). BUG found by the developer's run, FIXED: the users
  row was locked FOR UPDATE before the cart, and checkout's order INSERT needs KEY SHARE on that row (foreign key) while
  holding the cart → deadlock, 500. Both lockAccount (A10) and adminUserService.lockUser (A11) now use FOR NO KEY UPDATE
  (the M7 courier lesson); admin/users has the same race test ×5 (fails with 500 on the old lock).
- Chat Q5: GET /admin/orders/:id/chat (adminChatService.readOrderChat): { conversation | null, messages (seq, kind, body,
  senderRole, createdAt; no ids), truncated } (newest 500), one admin_audit_log row 'order_chat.read' per read, in the same
  transaction. Admins still cannot open or write order chats through /conversations.
- Signup limit on owners and couriers too (one shared counter). Startup env check (src/config/env.ts + requiredEnv.ts).
- M1: tests/integration/db/orderConstraints.test.ts (16); scripts/migrationRoundTrip.ts (`npm run migrate:roundtrip`:
  throwaway <DB_NAME>_roundtrip, up → fingerprint → down to empty → up → same fingerprint → drop). It found a down bug in
  migration 1 (set_updated_at dropped twice), fixed with ifExists.
- Tests (43 new: +1 admin/users delete vs checkout race; auth/accountLifecycle 18, admin/orderChat 4, db/orderConstraints 16, unit/requiredEnv 4, +1 assertion block in
  auth/rateLimits); changed: auth/login (rejected details carry reason). Re-ran login, rateLimits, signup, admin/users: green.
  Full `npm test` green 2026-11-27 (the developer, after the deadlock fix).
- Web: see bitefetch-web/CLAUDE.md (Reapply and Delete account pages, login links, header Account, admin read-only chat, RoleGate).
- Decided: the courier position input stays HTTP PUT (one validated write path for the page, simulator and robots).
- Left in M0 (design repo, the developer): diagram fixes F1-F8 (no list of them in this repo) and the design-v1 tag.

## Done: OSM import (2026-11-27, written by Claude Code at the developer's request; data, not a milestone)
- `npm run osm:fetch` (scripts/osm/fetchRestaurants.ts): ONE Overpass request for every named amenity=restaurant|fast_food|cafe
  in Romania (or `-- --bbox s,w,n,e`) → data/osm/restaurants-ro.json (git-ignored; places + ODbL attribution). Refuses a partial
  answer (Overpass remark). Cluj centre box 2026-11-27: 538 places in 43 s.
- `npm run osm:import` (scripts/osm/importRestaurants.ts; never calls OSM; safe to re-run): restaurants by osm_id, inserted
  WITHOUT an owner (claimable at owner signup, invisible to customers: browse needs owner_id); unclaimed ones refreshed from OSM,
  claimed ones never touched. Brand tag on 2+ places (or an existing chain) → one chain brand, else a private brand per place
  (same rule as restaurantImportService). Every PRIVATE brand of the import without menu items gets a generated starter menu
  (scripts/osm/lib/menuTemplates.ts: 12 cuisine templates, fictional dishes, EUR prices 90-115% by a stable hash, images
  /menu-images/<name>.svg). Chains get NO generated menu (fixed 2026-11-27): their menu is admin-managed (owners get 403
  BRAND_NOT_EDITABLE) and there is no admin menu editor yet, so a made-up chain menu could never be corrected; a claimed chain
  location shows an empty menu until then (future-ideas #4). Production: `NODE_ENV=production` → no demo owners (asking
  for them is refused), restaurants unowned + private starter menus (checked on a throwaway DB). Existing items without an image get one guessed from the name (the seed menus too). Demo (default
  30, `--demo-count N`, `--demo-center lat,lng`, `--demo-radius-km`; 0 and refused with NODE_ENV=production): unclaimed
  INDEPENDENT places near Cluj (no chain, no OSM brand tag) get demo-owner-node-<id>@bitefetch.local (Password123!) and hours
  08:00-23:59 every day, mixed by cuisine. Their orders need that owner to accept on /owner/orders. Also --no-menus, --database, --file.
- OSM opening_hours → our JSON (scripts/osm/lib/openingHours.ts): the common subset (24/7, day lists, several ranges, off, PH
  skipped, past midnight cut at 23:59); anything else → null (owner sets hours on claim). About half of Cluj parses.
- menuItemSchema.imageUrl: an https URL OR /menu-images/<name>.svg (the web serves these from bitefetch-web/public/menu-images).
- Tests: tests/unit/osmImport.test.ts (43), ownerMenu +3 (built-in image accepted, /etc/passwd and ../ refused). Checked end to
  end on a throwaway database (fetch Cluj box, migrate, seed, import twice: second run adds nothing).

## Next
After the finishing pass (2026-11-27): the developer reviews (docs/review/review-list.md), checks every screen in the browser,
(full `npm test` green 2026-11-27). Then M13 and M14. Older notes below.
Done 2026-11-24: migrate:up on the dev DB, happy-path passed with the changed script, full `npm test` green (D2).
An unhappy-paths script against real Stripe was considered and skipped (flows checked by hand in M5, covered by the
tests; the Playwright e2e in M13 covers them through the UI). Ideas #2 robot couriers and #3 "use my location" are in
docs/design/notes/future-ideas.md.
1. Tag d2-unhappy-paths (the developer).
2. Done 2026-11-25: web owner board (M6); the board now also returns items[].menuItemId and cancelRequestPending.
3. Done 2026-11-25: web for M9 (customer Cancel while placed or no_courier, cancel reason + note, NO_COURIER_NEARBY at checkout).
   Both not yet checked in the browser (step 4).
4. Check the M7b DoD in the browser with `npm run simulate:courier` (the developer). Dev needs `npm run worker` too.
5. D1 note "harder than planned" in the tracker (tag d1-happy-path is on 575e4e4, local only).
6. M9b Robot couriers, API part (tracker; design in future-ideas.md #2), agreed 2026-11-24. Then M10 (realtime) or M11 (admin lists).
Known gaps left on purpose: live updates instead of polling (M10); no socket events for M9 (offer.closed, incident.opened, ...: M10);
owner actions do not re-check users.status (stateless access token, like the other owner routes); T10 ready does not kick
dispatch (the 2 s timer picks it up); the S4 sweep does not kick dispatch either (the order's next_search_at already
equals the offer's expires_at, so the next tick searches it); admin retry-capture (flow 6) is M11 (see Parked).

## Parked
- Retention jobs for osm_search_cache / route_cache (M13).
- browseService.listNearbyRestaurants uses 111.32 km per degree for its box (about 11 m too small at 10 km); courierSearch
  uses 111 000 m on purpose. Harmless, align when touched.
- Dockerfile CMD is `node src/server.js`; the build output is `dist/src/server.js` (fix in M14).
