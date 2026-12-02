# Project transfer: pipeline report and open items

Branch `feat/project-transfer`. Plan: [`project-transfer.md`](project-transfer.md). Status of each item is
kept here; change it as items are resolved.

Status key: **open** (needs a decision or work), **fixed** (done on the branch), **accepted** (known, kept
as is), **ticket** (moved out of this change).

---

## 1. What was built

| # | Change | Main files |
|:--|:--|:--|
| 1 | A failed owner lookup answers 503 `owner_unavailable` (with `Retry-After`) instead of admitting unchecked. Routines retry admission 3× at 10 s. whoami and boot migration keep today's behaviour. | `server/src/modules/auth/api-keys.ts`, `routines/cloud.ts`, `platform/errors.ts` |
| 2 | Owner caches expire (`OYA_OWNER_CACHE_TTL_MS`, 60 s), serve the old owner during an outage with a 10 s retry backoff, and are cleared on every replica by `pg_notify('oya_owner_changed')`. | `auth/api-keys.ts`, `platform/usage.ts`, `billing/entitlements.ts`, `app/owner-changes.ts`, `platform/storage/postgres.ts` |
| 3 | Transfer: offer, cancel, preview, accept, crash repair; console panels in the project switcher. | `control/http/project-transfer.ts`, `control/membership.ts`, `ui/src/components/dashboard/projects/*` |

Routes (all under `/auth/projects`, signed-in user, "Login as" refused with 403):

| Route | Answers | Errors |
|:--|:--|:--|
| `POST /:id/transfer` | `{ code: 'xfer_…', expiresAt, connected }` | 404 `not_found`, 409 `desktop_connected` |
| `DELETE /:id/transfer` | `{ ok: true }` | 404 `not_found` |
| `POST /transfer/preview { code }` | `{ project, projectName, fromEmail, connected, expiresAt, planRequired }` | 404 `invalid_transfer` / `not_found`, 400 `transfer_to_self`, 503 `owner_unavailable` |
| `POST /transfer/accept { code }` | `{ project, name }` | as preview, plus 409 `plan_mismatch`, 409 `desktop_connected` |

Gates at the end of the pipeline (observed): server 4247/4247, coverage 97.55 / 93.76 / 93.31; ui 1705/1705;
lint, format and typecheck clean in both.

---

## 2. What each stage decided

| Stage | Decision |
|:--|:--|
| pm | Not run: the scope and D1–D12 were set with the person directly. |
| designer | No settings page exists, so transfer lives in the project switcher as panels (like Join). Codes are pasted into "Join with code". Review screen focuses its heading so Enter cannot accept unread; 14 px body. One primary action per panel. |
| principal | Plan stands with 7 gaps fixed: "connected desktop" = `ready`, unmanaged, `oya-desktop`/`oya-selfhosted`; store kind `project_transfer`; transfer fields hidden from members; step 13 cut (accept answers `{ project, name }`); "Login as" refused; accept checks the old owner's key row still exists; codes prefixed `xfer_`; members' emails stay private. |
| reviewer | LGTM with nits. |
| security | 2 Medium (F1, F2 below). No authorization bypass, no code guessing, no NOTIFY injection. |
| reliability | 2 Medium, 2 Low, all fixed. Billing never stays on the old owner permanently. |
| qa | Ship, for the tested scope (unit level, SQLite and fakes). |

### Deviations from the principal's design

| Deviation | Why |
|:--|:--|
| Paid→Free check is `paidToFree` in the transfer code with an injected `planOf`, not `wouldDowngrade` in billing | Keeps billing unchanged; one caller |
| Routes are a factory (`transferRoutes(deps)`) mounted in `app/api.ts` | Deps are injected from the composition root; errors reach the API handler, which keeps `code` and `Retry-After` |
| All 4 routes refuse "Login as", not only offer and accept | Simpler, and harmless |
| Maintenance repair does not broadcast | Other replicas catch up within the cache TTL |
| Listener re-opens on its own 60 s timer | Independent of the usage flush |
| ⑥ is a lasting "Transferred to …" line on the row, no toast | The console has no event feed |

---

## 3. Items

### Decisions waiting on the person

| ID | Item | Status | Notes |
|:--|:--|:--|:--|
| S-F1 | The new owner (like **any administrator member today**) can set `openai_base_url` to their own server; the next chat sends the old owner's OpenAI key there. | **open** | Copy now warns ("could read their keys"). Proposed fix: clear `openai_api_key` when `openai_base_url` changes without a new key in the same write. Affects everyone, so: this PR or a ticket? Also check whether other connected accounts (captcha, Daytona) are redirectable. |
| C-1 | ⑥ drops "You're now an administrator member; the new owner can remove you". | **open** | Designer choice; confirm. |
| C-2 | ⑦ drops "If you don't fully trust the previous owner, keep sensitive logins in a new project". | **open** | Designer choice (④ carries the trust warning); confirm. |

### Accepted / known

| ID | Item | Status | Notes |
|:--|:--|:--|:--|
| S-F2 | A sleeping laptop (session `disconnected`) passes the desktop check and reconnects under the new owner. | **accepted** | Same class as D1 (the key is unchanged). Blocking on `disconnected` would block forever after a log out. Confirm copy now says to log out on every computer first. |
| R-telemetry | `telemetry/who.ts` caches owners for 1 h; product events name the old owner for up to an hour. | **accepted** | Analytics only, not billing. |
| H-1 | Stale-on-failure has no age cap. | **accepted** | Served only while reads fail; now retried every 10 s. |
| H-2 | Things the old owner set up keep serving them: webhook URL/secret, service credentials with no member, pending invites. | **accepted** | Covered by D1 today; revisit if D1 is ever fixed by rotating the key. |
| H-3 | Codes last 7 days and are not bound to a recipient. | **accepted** | Bearer code by design; consider binding to an email later. |

### Fixed during the pipeline

| ID | Item | Status |
|:--|:--|:--|
| RV-1 | Old owner deletes the key while billing is moving: marker was cleared silently. Now kept and logged. | fixed |
| RV-2 | Accept succeeded but opening failed: retry said "expired". Now closes with the success toast. | fixed |
| RL-M1 | Auth-DB outage: every chat request re-read storage and logged. Now 10 s backoff. | fixed |
| RL-M2 | Owner refresh fanned out over every key ever seen and could overlap. Now active keys only, 5 at a time, one round at a time. | fixed |
| RL-L1 | Repair with no key left logged every minute forever. Now clears once with a warning; deleted projects skipped. | fixed |
| RL-L2 | An in-flight refresh could write the old owner back after `forgetOwner`. | fixed |
| QA-1 | At exactly `expiresAt` the list hid the offer but accept worked. Now both stop. | fixed |
| QA-5 | Server did not trim codes. | fixed |
| M-1 | Manual test: the success toast after accepting vanished before it could be read (3 s for every toast). Toasts now stay 70 ms per character, at least 3 s (about 6.5 s for this one). | fixed |

### Open, Low (QA)

| ID | Item | Status | Where |
|:--|:--|:--|:--|
| QA-2 | Escape or Close during an in-flight accept hides its error. | **open** | `ui/.../projects/actions.ts` `close()` |
| QA-3 | If the list fails to reload after a cancel, the panel still shows "pending". | **open** | `ui/.../projects/transfer.ts` `cancelTransfer` |
| QA-4 | A row keeps "Transferred to B" after B passes the project to C. | **open** | `project-transfer.ts` `swapMembers` |
| QA-6 | A code typed `XFER_…` is treated as an invitation. | **open** | `ui/.../projects/submit.ts` |
| P-preview | `previewTransfer` answers 500 if the project row disappears between two reads. | **open** | `project-transfer.ts` `previewTransfer` |

### Not covered yet

| ID | Item | Status |
|:--|:--|:--|
| T-1 | `pg_notify` across two real Postgres replicas. | fixed: `server/tests/integration/project-transfer.test.js` spawns two replicas on one Postgres with real Supabase sign-up; offer on one, accept on the other, the first names the new owner within 5 s (TTL is 60 s). Passes on the local stack; skips without `OYA_TEST_LIVE`, `DATABASE_URL` and Supabase, so CI does not run it yet. |
| T-2 | The rendered UI, both themes, contrast. | **open** |
| T-3 | Unit tests: `admitAgent` refuses on unavailable owner; boot migration survives it; Free→Free, Free→Paid, Paid→Paid accepted; connected accounts unchanged after accept; broadcast clears all three caches. | **open** |
| T-4 | SDK and API docs for the new routes. | **open** |
| T-5 | UI tests: Escape/Back mid-review, double-click accept, whitespace code in Join. | **open** |

### Separate tickets (from the plan, §14)

| ID | Item | Status |
|:--|:--|:--|
| TK-1 | CDP gateway admission gap: `acquireNative` → `createSandbox` with no `admitCloud`. | **ticket** |
| TK-2 | `cloudKeys()` counts only this replica's browsers. | **ticket** |
| TK-3 | Per-user desktop credentials (pairing hands out the raw key). | **ticket** |

---

## 4. Admin transfer (commit 4: `feat(admin): transfer a project for an account`)

Plan: [`project-transfer.md` §16](project-transfer.md). An Oya admin moves a project from the person lookup:
no code, the owner not asked. Pipeline: pm skipped (scope set by the person), designer, principal,
implementation, reviewer, security, qa.

| Stage | Decision |
|:--|:--|
| designer | "Projects · owned" table in the person lookup; Transfer… opens an inline panel; the recipient is found with a second person lookup (name, email, plan); confirm lists what moves, the Free-plan warning and connected accounts; reason required. No new lime button. |
| principal | One shared core `transferProject` for the owner's accept and the admin's `forceTransfer`; `fromUserId` sent as a precondition so a stale page cannot move a project away from its current owner; lookup adds `projects[]` with two indexed reads; route built by the composition root so admin does not import `app/`. |
| reviewer | Ship after two UI fixes (both fixed: "No account uses ." after Change; a 5xx treated as an unknown outcome). Lead fixed: one unreadable project key no longer fails the whole lookup. |
| security | 2 findings (S1, S2 below, left open by the person's decision), 3 hardening items (fixed). |

Route: `POST /admin/projects/:id/transfer { fromUserId, toUserId, reason }`, behind sign-in and the admin
check. 404 stale owner or unknown recipient, 400 `transfer_to_self` or bad reason, 403 `transfer_to_admin`,
409 `desktop_connected`. Audited as `admin.project.transfer` (outcome `ok` or `refused`, with from, to and
reason); the project's event log marks `by: 'oya_admin'`.

### Items

| ID | Item | Status | Notes |
|:--|:--|:--|:--|
| S1 | **High.** On a self-hosted deployment with `OYA_ADMIN_EMAILS` unset, anyone who can sign up as `x@getoya.ai` (with email confirmation off in Supabase) is an Oya admin, and can now take over any customer's project permanently. The rule predates this change; the transfer makes it worse. | **open** (later change, by decision 2026-12-02) | Proposed fix: the `@getoya.ai` fallback only on the hosted deployment; self-hosted requires `OYA_ADMIN_EMAILS` (fail closed); document the variable in `deployments/ENVIRONMENT.md`. Supabase autoconfirm behaviour not verified against its docs. |
| S2 | **Medium.** A password alone can move any customer's project: `OYA_ADMIN_REQUIRE_MFA` defaults to off. | **open** (later change, by decision 2026-12-02) | Proposed fix: require an `aal2` session on the transfer route whatever the flag says, or default the flag to true. |
| SH-1 | An admin could transfer a project to themselves. | fixed (403 `transfer_to_admin`; another admin must do it) |
| SH-2 | The project log did not show an admin moved it. | fixed (`project.transferred` carries `by: 'oya_admin'`) |
| SH-3 | Refused admin attempts were not audited. | fixed (audited with outcome `refused`) |
| RV4-1 | Change after finding a recipient showed "No account uses ." | fixed |
| RV4-2 | A 502/504 after the move committed said "Nothing changed". | fixed (refreshes, "Couldn't confirm") |
| RV4-3 | One unreadable project key failed the whole lookup with 503. | fixed (that row lists no connected accounts) |
| A-C1 | The old owner gets no notification or reason (A5). | **accepted** |
| QA4-1 | A recipient id that is not a uuid answered 500 (Postgres `22P02`). | fixed (404) |
| QA4-2 | The previous recipient carried over to the next project's panel, one reason away from a second move. | fixed (each panel starts empty) |
| QA4-3 | Desktop block, connected-accounts warning and Paid→Free not exercised live (no desktop session, no connected accounts, no Stripe locally). | **open** (unit-tested only) |
| QA4-4 | Enter in the admin customer lookup field did not start a search (outside this change). | **open** (not investigated) |

QA verdict: ship with known issues, now fixed. Verified live: move and lookups, pending code cancelled,
other replica names the new owner within 43 ms, stale owner 404, duplicate 404, self/owner/unknown
recipient refused, reason bounds, non-admin 403, audit ok and refused rows, `by: 'oya_admin'` in the
event log, and a true race (both replicas at once, 3 runs): one 200, one 404, exactly one event each.

Local admin for manual testing: `admin@getoya.ai` / `admin-test-1` on the local Supabase stack.
