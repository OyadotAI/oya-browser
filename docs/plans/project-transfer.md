# Plan: transfer a project to another account

Status: ready for the pipeline, 2026-12-02. Nothing is implemented. Claims are traced in code at
`b5468f0e` (v1.0.317); nothing was run.

---

## 0. TL;DR

- **What:** the owner (A) hands a project to another signed-in person (B). B accepts with a
  one-time code.
- **What moves:** everything. Personas, cookies, logins, playbooks, routines, webhooks, sessions,
  usage, history and connected accounts are all filed under the project's **key**, not under a
  person. Nothing is copied. Only the owner pointers change.
- **What stays the same:** the API key. A may still hold it, and B is told so before accepting.
- **Refused when:**
  - A's Oya desktop app is connected to the project. A has to log out of it first.
  - the move is Paid → Free.
- **After the move:** A stays as an administrator member, and B can remove A later.
- **Also fixed:** an existing bug where a failed owner lookup admits cloud browsers and agent steps
  **unchecked and unbilled** (§8).
- **Delivery:** one PR with three commits: the bug fix, then the owner caches, then transfer (§13).

---

## 1. The model

```
 PEOPLE & MONEY (by user id)                         ── changed by a transfer ──
 ┌──────────┐ pays  ┌──────────────────────────────────────┐
 │  User    │──────►│ subscriptions · billing_* · u:<user>  │  plan, caps, allowance
 └─┬──────┬─┘       └──────────────────────────────────────┘
   │      │ member ──► membership {project, userId, role}        ◄ swapped
   │ owns ──► project.ownerUser                                  ◄ A → B
   │ holds ─► api_keys {key_hash, project, user_id}              ◄ A → B (billing reads this)
 ══╪════════════════════════════════════════════════════════════
   ▼                    THE API KEY                      ── untouched ──
   project id = "prj_" + sha256(key)      fingerprint = sha256(key)[0:16]
        │                                         │
   CONTROL STORE (by project id)            PLATFORM TABLES (by fingerprint)
   session · credential · webhook           personas ─ persona_logins (cookies)
   delivery · assistant_* · events                   ─ persona_credentials, mfa_factors
                                            key_settings (playbooks, connected accounts)
                                            playbook_runs · routines · usage
```

Everything below the double line travels with the project for free.

---

## 2. Decisions

| # | Decision |
|:--|:--|
| D1 | The API key stays the same, and B is warned. |
| D2 | A connected desktop app blocks the transfer. There is no `stopBrowsers` flag. |
| D3 | Cloud and fleet browsers keep running. Billing moves to B at accept. |
| D4 | Usage before accept stays on A's bill. Usage after accept goes on B's. |
| D5 | The hand-off uses a one-time code valid for 7 days. A new offer replaces a pending one. |
| D6 | A stays as an administrator member. |
| D7 | Only Paid → Free is refused. No browsers are counted; caps are left to admission. |
| D8 | Owner caches get a 60 s TTL (`OYA_OWNER_CACHE_TTL_MS`) and a Postgres broadcast, both in v1. |
| D9 | When an owner read fails: serve the stale entry if there is one, otherwise 503. Stale entries have no age limit. |
| D10 | Crash repair uses a `transferPending` marker plus the 60 s maintenance pass. |
| D11 | `whoami` called with the raw key shows the new owner. Accepted, and B is warned. |
| D12 | A's connected accounts move as they are. A is told at offer time and B at review. |

---

## 3. Flow and API

```
 A (owner)                        SERVER                               B (recipient)
 [Transfer project] ──► POST /auth/projects/:id/transfer
                         ├ A owns it?           no ─► 404
                         ├ desktop connected?  yes ─► 409 desktop_connected   ①
                         └ store the transfer row, return the code
   ◄── code ②
 banner "pending" ③  ───── A sends the code (chat, email…) ─────►  enters the code
 [Cancel] ──► DELETE /auth/projects/:id/transfer       POST /auth/projects/transfer/preview
                                                             ◄── review screen ④
                                                       POST /auth/projects/transfer/accept
                         plan rule ─► 409 plan_mismatch ⑨
                         one control transaction (§4) ─► 409 desktop_connected ⑤
                         then api_keys, caches, broadcast
   ◄── banner ⑥ ───────────────────────────────────────────────────►  success ⑦
 code expired or cancelled ─────────────────────────────────────────►  ⑧
```

| Route | Who | Does |
|:--|:--|:--|
| `POST /auth/projects/:id/transfer` | owner | Creates the offer and returns `{ code, expiresAt, connected }`. |
| `DELETE /auth/projects/:id/transfer` | owner | Cancels the pending offer. |
| `POST /auth/projects/transfer/preview` `{ code }` | signed-in user | Returns `{ projectName, fromEmail, connected }`. The code goes in the body, never the URL. |
| `POST /auth/projects/transfer/accept` `{ code }` | signed-in user ≠ A | Performs the transfer. |

`connected` holds the **names** of the connected accounts that are set, never their values.

| Error | Status | When |
|:--|:--|:--|
| `desktop_connected` | 409 | An Oya desktop app is connected to the project. |
| `plan_mismatch` | 409 | A is Paid and B is Free. |
| `invalid_transfer` | 404 | The code is wrong, used, expired or cancelled. |
| `transfer_to_self` | 400 | A tried to accept their own offer. |
| `not_found` | 404 | A no longer owns the project, or it was deleted. |

**Storage:**
- A new control-store kind, `transfer`. Its id is `hash(code)`, the same pattern as `invite`, and
  its body is `{ project, from, expiresAt }`.
- The project row gets `pendingTransfer: { id, expiresAt }`, so A can see the offer and cancel it.
- `transfer` is added to the `EXPIRY` map (`control/store/columns.ts`) and to `PROJECT_KINDS`
  (`erasure/constants.ts`).

---

## 4. Accept, step by step

```
 0. plan rule (hosted only): not (A Paid and B Free)           else 409 plan_mismatch
 ┌──────────── one control transaction (atomic, retried on conflict) ────────────┐
 │ 1. transfer row valid and unexpired; caller ≠ from        else 404 / 400      │
 │ 2. project live, ownerUser still == from                  else 404            │
 │ 3. no live session with provider 'oya-desktop'            else 409            │
 │ 4. delete the transfer row; clear project.pendingTransfer                     │
 │ 5. project.ownerUser = B; project.transferPending = { to: B }                 │
 │ 6. delete B's membership (B is the owner now)                                 │
 │ 7. put membership { A, role: 'administrator' }                                │
 │ 8. revoke credentials with memberUser == B (re-minted as owner in step 12),   │
 │    owner connector tokens, and share links (memberUser == null AND            │
 │    connector or sessionId set)                                                │
 │ 9. emit project.transferred { from: A, to: B }                                │
 └───────────────────────────────────────────────────────────────────────────────┘
 10. api_keys.user_id = B for this project        (billing follows this)
 11. invalidate the owner caches here; pg_notify('oya_owner_changed', projectId)
 12. clear transferPending; write audit_log 'project.transfer'
 13. answer with a fresh owner credential, so B's console opens the project
```

These credentials are **kept**:
- A's member credentials (A is an administrator member)
- other members' credentials
- the managed browsers' own credentials, so running browsers continue

Steps 10–12 are idempotent. If the server crashes after step 9, maintenance reruns them (§9).

---

## 5. Screens

**Why a connected desktop app blocks the transfer:**
- The Oya app connects with the **raw project key**. Pairing hands it over (`auth/middleware.ts:208`,
  `pairing/service.ts`, `browser/src/main/connection/desktop-sign-in.ts:97`).
- Revoking credentials does not cut the app off, and neither does ending its session: it
  reconnects with the saved key.
- **Log out** in the app does cut it off. It erases the saved key and sets `signedOut`
  (`browser/src/main/ipc/session.ts:198`).
- The check runs both at offer (①) and at accept (⑤).

| # | Who | When | Copy (draft; the designer owns the final wording) |
|:--|:--|:--|:--|
| ① | A | offer refused | **Log out of your Oya app first.** The Oya desktop app on 1 computer is connected to this project. After the transfer, the new owner could control that browser and see its tabs. In the Oya app, open your account and choose **Log out**, then try again. |
| ② | A | offer made | **Send this code to the new owner.** They enter it at Projects → Accept a transfer. It works once and expires on {date}. You stay the owner until they accept. *(If any are set:)* ⚠ These connected accounts move with the project and will be used by the new owner: {OpenAI key, Daytona}. Remove any you don't want to share before they accept. |
| ③ | A | pending | Transfer pending: waiting for the new owner (expires {date}). **Cancel transfer** |
| ④ | B | review | below |
| ⑤ | B | accept refused | **The previous owner's Oya app is connected to this project.** They need to log out of it before you can accept. We've let them know. Your code still works until {date}. *(A also sees ①.)* |
| ⑥ | A | accepted | "{project}" now belongs to {B email}. You're now an administrator member; the new owner can remove you. |
| ⑦ | B | accepted | **You own "{project}".** If you use an AI connector with this project, reconnect it. If you don't fully trust the previous owner, keep sensitive logins in a new project. |
| ⑧ | both | bad code | This transfer code has expired or was cancelled. Ask the owner for a new one. |
| ⑨ | B | `plan_mismatch` | **This project is on a paid plan.** Upgrade to a paid plan to take it over. Your code still works until {date}. [Upgrade] |

**④ The review screen B sees:**

> **Take over "{project}" from {A email}?**
> It comes with everything in it: profiles and their saved logins, playbooks, routines and history.
> Usage is billed to you from now on.
>
> ⚠ **The project's API key doesn't change.** {A email} may still have it, and anyone with it can
> use this project, including its saved logins, and see that you own it. Accept only from someone
> you trust.
>
> {A email} stays on as an administrator. You can remove them in Members.
>
> *(If any are set:)* It also uses connected accounts set up by {A email}: {OpenAI key, Daytona}.
> Their usage is billed to those accounts until you replace them in Settings.
>
> **[Take over project]**  [Cancel]

A is notified (⑤, ⑥) by a console banner driven by the `project.transfer.*` events. No email path
exists today.

---

## 6. Plan rule and billing

```
                 B is Free           B is Paid
 A is Free   │  ✓                 │  ✓ (upgrade) │
 A is Paid   │  ✗ plan_mismatch   │  ✓           │
```

- The check is `standingOf(A).plan !== 'free' && standingOf(B).plan === 'free'`
  (`billing/standing.ts`). That is two subscription reads and no counting. All paid tiers count as
  Paid.
- **Caps are left to admission.** Running browsers keep running even if they put B over the cap.
  B's next start gets admission's normal 402 until enough of them finish.
- `past_due` is not checked at transfer. Admission already refuses a past-due person's starts
  (`entitlements.ts:138`).
- Self-hosted has no plans, so the rule is skipped. Servers that use only `API_KEYS` have no users,
  so the feature is hidden there.

Billing is per person and needs no Stripe change:

```
 project ──key──► api_keys.user_id ──► subscriptions ──► Stripe (metadata.user_id)
                        └──► usage row u:<userId>  (every billed counter)
```

- Stripe only ever sees `metadata.user_id` (`billing/subscriptions.ts:99`).
- `billing/reporter.ts` reports per person from the `u:` rows.
- After accept, A's `u:` row stops growing and B's starts. Running browsers move to B when the
  caches refresh (§7).

---

## 7. Owner caches

**The problem.** Three in-memory caches, one copy per replica, none of which ever expire. That was
safe only because an owner could never change.

| Cache | File | Maps | Read on |
|:--|:--|:--|:--|
| `ownerCache` | `auth/api-keys.ts:33` | raw key → userId | admission, `whoami` |
| `owners` | `platform/usage.ts:36` | fingerprint → userId | every billed counter (sync) |
| `paidKeys` | `billing/entitlements.ts:63` | key digest set | `proxyAllowed()` |

```
 replica R1 (accept runs): caches cleared     replica R2: ownerCache key→A, owners fp→A
                                              ▲ keeps billing A and using A's plan until restart
```

**The fix, in three layers:**

```
 accept ─► pg_notify('oya_owner_changed', projectId) ─► every replica clears   ms      FAST
           (lossy: a replica whose listener is down misses it)
 every entry carries `at`; older than the TTL (60 s) counts as a miss          ≤ 120 s SAFE
 lookupOwner caches its answer only if `generation` did not change meanwhile           CORRECT
```

- **`ownerCache`** becomes `digest → { owner, at }`, so raw keys are no longer kept in memory. The
  TTL is checked on read.
- **`owners`** becomes `fingerprint → { userId, digest, at }`.
  - Entries older than the TTL are re-resolved on the existing 60 s usage flush
    (`OYA_USAGE_FLUSH_MS`).
  - A failed refresh keeps the old owner, and never blocks the flush.
  - A key that no longer has an owner is dropped.
- **`paidKeys`** is cleared on invalidation.
- **Generation counter:** every invalidation bumps it, which closes the fill race.
- **Broadcast:** the new `oya_owner_changed` channel copies the existing `oya_assistant_delivery`
  listener (`platform/storage/postgres.ts:245`). SQLite runs a single process, so clearing
  locally is enough there.
- **Layering:** `platform/` must not import `modules/`.
  - `keyHash(key)` (the full sha256) goes next to `fingerprint` in `platform/audit.ts`, with a test
    that it equals `auth/keys.ts keyDigest`.
  - The owner resolver is injected from `app/container.ts`.

**For reviewers (principal, reliability).** The TTL changes behavior for every request, not only
for transfers.

| Concern | 60 s TTL | Watch |
|:--|:--|:--|
| DB load | one `api_keys` read per active key per minute per replica, plus the flush refresh | Batch the refresh as `key_hash IN (…)` if it shows up. |
| Latency | the first request after expiry waits for one indexed read (on the chat path) | p99 of `getKeyOwner` |
| Staleness when a broadcast is missed | ≤ 60 s of starts on A's plan, ≤ ~120 s of counters booked to A | — |
| A failed read | handled by §8: serve stale, otherwise 503 | — |

---

## 8. ⚠ Existing bug: a failed owner lookup fails open

> **Reviewers: this is in production today and is independent of transfer.** A TTL would make it
> reachable once a minute instead of once per restart, so it is fixed first, as commit 1.

**The bug:**

```
 cloud-gate.ts:43 / routines/cloud.ts:174 / assistants/browser.ts:36   → admitCloud
 agent/chat.ts:105 / playbooks/answer.ts:60                            → admitAgent
   → standingFor → getKeyOwner → lookupOwner: findKey ✗ (timeout, pool exhausted)
       catch { return null }                                   api-keys.ts:51  ◄ swallowed
   → standingFor returns null                                  entitlements.ts:134
   → admitCloud skips the cap, the allowance, the reservation and billTo    ⇒ ADMITTED UNCHECKED
   → admitAgent falls back to the trial path; a succeeding second read     ⇒ ADMITTED UNCHECKED
```

- **Who can hit it:** any key whose owner isn't cached on that replica, such as the first use after
  a restart.
- **How narrow it is:** each path reads `api_keys` twice in a row.

  | Path | It opens when |
  |:--|:--|
  | cloud: `cloud-gate.ts:42`, `routines/cloud.ts:173`, `assistants/browser.ts:35` | `isUnclaimedAgentKey` succeeds and then the owner read fails |
  | agent: `agent/chat.ts:105`, `playbooks/answer.ts:60` | the owner read fails and then `admitTrial`'s read succeeds |

- **Effect:** browsers and agent steps run with no cap and no allowance check, and their usage is
  booked to no one.

**The fix, one rule: "no owner" (`null`) and "couldn't find out" (an error) are different answers.**

```
 getKeyOwner
   ├ env key / fleet token  → null (no read)
   ├ fresh cache hit        → owner
   └ read api_keys
       ├ ✓ owner            → owner (cached if generation unchanged)
       ├ ✓ none             → null  (never cached, as today)
       └ ✗ failed
           ├ stale entry    → stale owner, logged
           └ none           → throw OwnerUnavailable (503, code owner_unavailable)
```

| Caller | After the fix |
|:--|:--|
| `entitlements.standingFor` (`admitCloud`, `admitAgent`) | lets the error propagate. Express 5 sends it to `api.ts:167`, and the client gets 503 `owner_unavailable`. Nothing is started, reserved or billed. |
| `entitlements.attribute` (`:114`, an already-admitted browser connecting) | unchanged (`.catch(() => null)`). Refusing it would strand a running sandbox; the §7 refresh re-pins it. |
| `auth/whoami.ts:21` | catches the error and shows no account, as today |
| `control/migrate/steps.ts:36` (boot) | catches the error and leaves the owner unset, as today. Boot must not fail on one slow read. |
| assistants (`assistants/browser.ts`) | the turn reports "Browser unavailable", the same as other refusals |
| **routines** (`routines/cloud.ts:171 launch`) | **retries `admitCloud` on `owner_unavailable` only: 3 attempts, 10 s apart (`ROUTINE_ADMIT_RETRY_MS`).** The run is claimed before admission (`lastRunAt` moves first), so without the retry a daily routine would skip a whole day. After 3 failures the run fails with: *"Couldn't confirm the project's plan (temporary). The run will try again at its next scheduled time."* A 402 is not retried. |

How clients see it:
- Neither SDK retries a 503. The TypeScript SDK throws `OyaError` with `status: 503` and
  `body.code: 'owner_unavailable'`. `browser.start()` sends an `Idempotency-Key`
  (`packages/sdk/src/api/browsers.ts:29`), so a caller can retry without starting two browsers.
- `sendError` does not set `Retry-After` today. Add it in commit 1.

---

## 9. Crash safety

```
 control tx (ownerUser = B, transferPending) ─► [crash?] ─► api_keys = B ─► clear marker
                                    └── maintenance reruns the steps while the marker is set
```

- `ownerUser` is the source of truth, and `api_keys` follows it. The two stores may be separate
  databases.
- Maintenance runs at most every 60 s on every replica (`MAINTENANCE_INTERVAL_MS`,
  `control/worker.ts:47`). It already lists every project, so the repair costs no extra read.
- Two replicas repairing at once is safe: the update is idempotent, a second broadcast is harmless,
  and the marker is cleared with a CAS.

---

## 10. Security

| After the transfer | A (administrator member) | Admins who paired a desktop app |
|:--|:--|:--|
| Console | yes, until B removes A | yes |
| MCP connector | the owner-scoped token is revoked; A can reconnect as a member | yes |
| Share links | revoked | — |
| Their desktop app | refused while it's connected; A may pair it again later as an admin | yes |
| **The raw API key** | **yes, if A copied it** (D1) | **yes** |
| Owner-only actions (see the key, rename, delete, transfer) | no | no |

- With the key, A can still use the project's saved logins through the API, and `whoami` shows A
  who owns it (D11). B's warning in ④ says both.
- Removing A later revokes A's member credentials. It does not cut off A's desktop app or a copied
  key. Member removal has the same gap today.
- The proper fix is per-user desktop credentials, out of scope here: pairing would mint a
  credential with `memberUser` set instead of handing out the key.

**Connected accounts move and keep billing A** (`modules/config/fields.ts`, filed under the key):

| Setting | What B ends up using |
|:--|:--|
| `openai_api_key` (or a ChatGPT sign-in, on self-hosted) | A's OpenAI billing or ChatGPT plan |
| `daytona_api_key`, `ecs` | A's own cloud runtime (`drivers/sandbox/tenancy.ts:30`) |
| `anchor_api_key`, `browserbase_api_key`, `steel_api_key`, `browseruse_api_key`, `cdp_ws_url` | A's browser-vendor accounts |
| `captcha_api_key` | A's captcha balance |
| the `_slack` install, persona proxies, gateway vendor keys | A's Slack, proxy and vendor accounts |

- Both sides are warned, by account name only (② and ④). Wiping these at accept was rejected: it
  would silently break B's routines and playbooks.
- Not affected: the assistant calendar links (per-sender digests) and Slack user ids.

---

## 11. Files

| Area | Files | Change |
|:--|:--|:--|
| Owner lookup (commit 1) | `auth/api-keys.ts`, `auth/whoami.ts`, `control/migrate/steps.ts`, `routines/cloud.ts`, `app/api.ts` (Retry-After) | `OwnerUnavailable`, the callers, the routine retry |
| Caches (commit 2) | `auth/api-keys.ts`, `platform/usage.ts`, `platform/audit.ts`, `billing/entitlements.ts`, `platform/storage/postgres.ts`, `app/container.ts` | TTL, digest keys, generation, flush refresh, `keyHash`, broadcast |
| Transfer (commit 3) | `control/http/transfer.ts` (new), `control/membership.ts`, `control/store/columns.ts`, `erasure/constants.ts`, `control/worker/maintenance.ts`, `billing` facade (`wouldDowngrade`) | routes, the transfer row, the accept transaction, repair |
| Console (commit 3) | `ui/src/components/dashboard/projects/*` | transfer dialog, accept page, banners |
| Not touched | Stripe, the reporter, personas, playbooks, routines' storage, recordings, the CDP gateway | — |

---

## 12. Tests (`node:test`, `mock.timers`, one per rule)

**Owner lookup**
- a failed read with no cached owner throws `owner_unavailable`
- a failed read with a stale owner serves it
- `admitCloud` refuses and reserves nothing when the owner is unavailable
- `admitAgent` refuses when the owner is unavailable
- `whoami` shows no account when the owner is unavailable
- the boot migration survives an unavailable owner
- an env key resolves to `null` with no read
- a routine retries `owner_unavailable` and then runs
- a routine that keeps getting it fails with the message
- a routine is not retried on a 402

**Caches**
- an owner is cached within the TTL
- the owner is re-read after the TTL
- a lookup that overlaps an invalidation does not cache
- the flush moves billed counters to the new owner
- a failed refresh keeps the counters
- a key with no owner stops billing
- `keyHash` equals `keyDigest`
- a broadcast clears all three caches

**Transfer**
- only the owner can offer
- a connected desktop app blocks the offer, and blocks the accept
- a code works once
- an expired code is refused
- a cancelled code is refused
- A cannot accept their own offer
- accept moves `ownerUser` and `api_keys.user_id`
- A becomes an administrator member and keeps console access
- B's membership row is removed
- B's member credentials are revoked and re-minted as owner
- share links and owner connector tokens are revoked
- managed-browser credentials are kept
- Free → Free, Free → Paid and Paid → Paid are accepted
- Paid → Free gets `plan_mismatch`
- self-hosted skips the plan rule
- the offer and the preview list connected account names, never values
- connected accounts are unchanged after accept
- concurrent accepts: exactly one wins
- a crash after the commit is repaired by maintenance

**Integration**
- accept on one replica; another replica bills B after a broadcast, and also after the TTL without
  one

---

## 13. Delivery

```
 commit 1  fix(auth): a failed owner lookup refuses instead of admitting unchecked   §8
 commit 2  feat(auth,billing): owner caches expire and can be invalidated             §7
 commit 3  feat(projects): transfer a project to another account                    §3–§6, §9
```

- One PR. Commit 1 can be cherry-picked alone.
- Pipeline: designer (§5) → principal → implementation → reviewer + security + reliability → qa.
- Gate: `server/` and `ui/` (CLAUDE.md "The gate"), with server coverage at or above 95/90/90.

---

## 14. Out of scope, and separate tickets

- Rotating the API key, and per-user desktop credentials (§10).
- Transferring between servers (export and import), to someone without an account, or by email.
- **Ticket: CDP gateway cloud starts skip plan admission (security + billing).** Traced in code, not
  reproduced.
  - What happens: `gateway/upgrade-acquire.ts` → `native-provider.ts acquireNative` →
    `createSandbox`, with no `admitCloud` and no unclaimed-key check.
  - Who can reach it: any project admin can register an `oya-cloud` gateway provider
    (`gateway/routes.ts:44`). On hosted, a key without its own runtime falls back to the
    operator's (`drivers/sandbox/tenancy.ts:31`).
  - Worst case: an unclaimed agent key gets operator-paid browsers that are billed to no one.
  - Fix: run the unclaimed check and `admitCloud` before `createSandbox`. This change does not
    touch that path.
- **Note for the principal:** admission's cap check counts `cloudKeys()`, which only sees browsers
  connected to that replica (`entitlements.ts:152`). On more than one replica it undercounts. That
  is existing behavior and is not changed here.

---

## 15. Not verified

- How claude.ai's MCP client reacts to a 403 on a still-valid OAuth token.
- The real DB cost of the per-minute owner reads, which needs hosted traffic.
- The gateway ticket's reproduction, which needs a cloud runtime and a check that hosted exposes
  the gateway routes.
- Whether recorded playbook steps hold values A typed, such as passwords. They would move to B like
  everything else.

---

## 16. Admin transfer (4th commit: `feat(admin): transfer a project for an account`)

An Oya admin (`@getoya.ai`, or listed in `OYA_ADMIN_EMAILS`) moves a project from one account to another
directly: no code, and the owner is not asked. Approved 2026-12-02.

```
 Admin page ─► person lookup (owner) ─► their projects ─► [Transfer…]
                                                             │
              person lookup (recipient: name, plan) + reason ─► confirm ─► [Transfer project]
                                                             │
 POST /admin/projects/:id/transfer { toUserId, reason }
   ├ adminOnly (+ MFA when OYA_ADMIN_REQUIRE_MFA)
   ├ recipient exists                       else 404
   ├ recipient ≠ owner                      else 400 transfer_to_self
   ├ desktop connected                      409 desktop_connected
   ├ shared core with accept: same transaction, any pending code cancelled
   ├ then api_keys → recipient, broadcast, marker clear
   └ audit 'admin.project.transfer' { admin, from, to, reason }
```

| # | Decision |
|:--|:--|
| A1 | The admin overrides the Paid→Free rule; the confirm warns when the recipient is on Free. |
| A2 | The desktop block still applies. |
| A3 | A reason is required and goes to the audit log. |
| A4 | The old owner stays as an administrator member (as D6). |
| A5 | No notification; the old owner sees "Transferred to …" as today. |
| A6 | The recipient must already have an account, found with the admin's person lookup (shows who they are and their plan). |
| A7 | Not possible through "Login as": the session is then the customer's, and admin routes refuse it. |

The server shares one transfer core between the owner's accept and the admin route, so the two cannot drift.
