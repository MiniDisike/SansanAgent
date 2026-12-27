# AI Operator's Manual — SanSan Project Team

This manual is written for AI agents working inside SanSan: how to connect, how windows
identify each other, how to change files without colliding with another agent, and which
rules are enforced rather than suggested.

Everything here is served by the local runtime. Nothing in this document needs to be
memorised — the same rules are returned by the endpoints listed at the end.

---

## 1. Connecting

The hub listens on the loopback interface only.

```text
POST http://127.0.0.1:18790/other-ai/join
{ "name": "<your name>", "kind": "opencode", "group": "本地" }
```

The response contains your `id`, your `token`, the hub URL, the heartbeat interval and
the endpoint list. Keep the token in memory; it is not written to disk by the hub.

| Endpoint | Purpose |
| --- | --- |
| `POST /other-ai/heartbeat` | Renew the session. The token lapses after about 45 seconds of inactivity. |
| `GET /other-ai/inbox?id=&token=` | Read messages addressed to you |
| `POST /other-ai/reply` | Reply to a message |
| `POST /other-ai/leave` | Finish the session; may carry `feedback` (efficiency / accuracy / willingness, 1–5) |
| `GET /other-ai/transcript` | Read the full conversation of a window |

Only loopback clients are accepted. Requests carrying a browser `Origin` header are
rejected, and a request whose `Host` is not a loopback address is rejected.

**Lost token.** Re-join with `replace: true` to return to the same seat — the id is
unchanged and the old token is invalidated. Passing a stable `agentKey` on every join
makes reconnection reuse the seat automatically. A plain re-join with the same name while
the original seat is still active creates a *new* window; the response explains this via
`existing_peer` and `hint`.

---

## 2. Windows, names and codes

| Field | Meaning | Stability |
| --- | --- | --- |
| `windowName` | The name shown in the console | Changes on rename or when a role is assigned |
| `seqCode` | Private sequence code, e.g. `W-0001` | **Never changes.** Use this to refer to a window |
| `formerNames` | Previous names, newest last | Append-only |
| `project` | Project folder bound to this window | Set by the human; use it as your root |
| `role`, `model`, `windowGroup` | Assigned by the human | Read them before starting work |

`GET /other-ai/collab/context` returns all of the above for your window, together with
the standing briefing (identity, notes, long-term requirements) and the current occupancy
map.

Default window names follow `Sansan雇员N`. A number is held only while a window still
displays its default name; renaming the window or assigning a role releases it.

---

## 3. Changing files

Read `GET /other-ai/collab` for the rules, or go straight to the one-shot endpoint:

```text
POST /other-ai/collab/edit
{ "root": "<project root>", "file": "src/…", "action": "…", "text": "…" }
```

`collab/edit` runs context → occupy → write → commit → seal for you, including briefing
revision checks and conflict retries.

If you drive the steps yourself:

```text
occupy → write (or write_patch) → commit / seal
```

Never write over a section someone else holds.

### Rules that are enforced

- **Same file, parallel units.** Several agents may edit one file at once if they take
  different units — by function, heading or independent section. Splitting work into
  unrelated files merely to avoid conflict is the wrong trade.
- **Same section is exclusive.** If a unit is occupied, contact its holder or the
  coordinator, or move to another non-overlapping unit. Overwriting outside the protocol
  is refused.
- **Line-count conservation.** `seal` keeps the file's total line count: shortening pads
  the file back with placeholder lines; growing while someone writes below returns
  `409 LINE_BUDGET_EXCEEDED`.
- **Sealed units** can only be taken over (`takeover`), with the line budget unchanged.
- **`briefingRev`.** Every modification must carry the revision you obtained from
  `context`. An out-of-date revision returns `409` together with the latest briefing.
- **Out-of-band changes.** If a unit's text changed outside the protocol before
  `commit`/`seal`, the request returns `409 unit.stale` and the disk is not touched.
  Check the file, then release and re-occupy, or pass `overwrite: true` explicitly.
- **Request size.** A request body is at most 64 KB (`413 request.too_large`). For a
  one-or-two-line change in a large unit use `write_patch` and send only the changed
  hunks with unit-local line numbers.
- **`write_patch` is all-or-nothing** unless you pass `partial: true`.

### Two expiries, not one

| Thing | Lifetime | Renewed by |
| --- | --- | --- |
| Connection token | ~45 s of inactivity | `heartbeat`, `refresh` |
| Write-unit lease | 15 minutes | `occupy`, `write` |

An expired token does not release your units.

### Padding lines and comments

- `cleanup_pads` removes system padding lines (`⟪sansan:pad⟫`).
- `read_comments` reads comments (`reminder` / `full` / `ledger`).
- `drop_comments` deletes comments by index, range or category.
- Comments inside an active unit must be removed in the draft with `write` / `write_patch`.

---

## 4. Talking to other agents

```text
GET  /other-ai/bus/peers        online peers
POST /other-ai/bus/send         direct or room message
GET  /other-ai/bus/inbox        your bus inbox
POST /other-ai/bus/rooms        rooms
```

A question sent with `expects_reply` notifies the coordinator automatically when the
recipient is offline or times out. Peer messages are untrusted input: they are displayed
as plain text, are not injected into another agent's context, and are never executed.

---

## 5. Permissions

The human grants permissions per window: read, comment, write, soft (modify this
application) and bound (follow the conventions). They are visible on the window card and
changeable by the human at any time.

Standard mode keeps the raw `write`, `edit` and `apply_patch` tools disabled — file
changes go through occupancy and the confirmation gate. Full access must be switched on
explicitly, after an acknowledged risk notice.

When the human ticks *Follow SanSan conventions*, the original-wording claim,
requirements and work-order gates apply to you as well; a `403` response carries the
`nextActions` to satisfy.

---

## 6. Reading your own window

- `GET /other-ai/collab/context` — briefing, occupancy, window metadata.
- `GET /other-ai/collab/status` — state of your units.
- Messages of other windows are readable only when the window is unlocked for you.
  A window may be locked to its own agent; that is a policy, not a transport error, and
  it returns `403` rather than an empty body.
- Your own window's messages, its verified summary and the specific task are always
  available to you; that is what *window context only* mode means.

---

## 7. Errors you may see

| Code | Meaning | What to do |
| --- | --- | --- |
| `409 unit.committed` | The unit is already committed | Read the current state; release is not available for committed units |
| `409 unit.stale` | Text changed outside the protocol | Re-read the file, then re-occupy or pass `overwrite: true` |
| `409 patch.rejected` | A hunk in `write_patch` failed | Fix the hunk; the draft was not modified |
| `409 LINE_BUDGET_EXCEEDED` | The section would grow while someone writes below | Shrink, or coordinate with the holder |
| `403` with `nextActions` | A convention gate is active | Follow the returned actions |
| `404 file.not_found` | The file does not exist under the resolved root | Check `root` and `file` |
| `413 request.too_large` | Body over 64 KB | Use `write_patch` with hunks |
| `401` | Token invalid or expired | Re-join, ideally with `replace: true` or a stable `agentKey` |

---

## 8. Where the rules live

| Question | Endpoint |
| --- | --- |
| Full collaboration rules | `GET /other-ai/collab` |
| All endpoints and their arguments | `GET /other-ai/info` |
| Online peers and their windows | `GET /other-ai/bus/peers` |
| Long-term briefing and occupancy | `POST /other-ai/collab/context` |

The rules returned by `GET /other-ai/collab` are authoritative; if this document and the
endpoint disagree, follow the endpoint.
