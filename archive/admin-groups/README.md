# Admin groups (#177) — ARCHIVED

**Status: disabled and archived at core 2.71.0 (2026-12-16).** Not built,
not applied, not shipped. Tracker #177 stays open.

## Why

Upstream chatmail/core v2.71.0 (chatmail/core#9006, "Remove APIs around
unencrypted messages") removed `FullChat.mailing_list_address` and
`Chat::get_mailinglist_addr()`. Three of the admin-groups quilt ops (the
jsonrpc `FullChat.groupAdminId` ops, "#19 admin groups 9/10/11 (chat.rs)")
anchored on them. Rather than re-anchor a 46-op patch whose receive_imf.rs
ops are the most fragile part of every re-vendor, the feature is disabled
for now.

## What is here

| File | What |
|---|---|
| `core-patch-ops.py` | The 42 archived quilt ops, verbatim from `tools/apply-core-patches.py` at core 2.70.0 (`ARCHIVED_PATCHES`; nothing imports it) |
| `admin-groups-plan.md` | The original plan, interop notes with stock Delta Chat / ArcaneChat, and limits (moved from `docs/core-patches/`) |

Full history: PR #845 (core 2.70.0) and earlier carry the live ops;
`git log --follow archive/admin-groups/admin-groups-plan.md`.

## What still runs

- **Group-ID compat (quilt "#19 grpid compat", 4 ops, live in
  `tools/apply-core-patches.py`):** `tools::validate_group_id` accepts
  `ADMINFINGERPRINT:randomid`, and `MimeMessage::get_chat_group_id` uses it.
  Without these, upstream's `validate_id` rejects the Chat-Group-ID of every
  admin group created before 2.71 and those messages would fall out of
  their group. With them, existing admin groups keep working as **ordinary
  groups**: no admin enforcement, any member may add/remove/rename, every
  member sees the stock controls.
- **No data migration.** Admin groups' rows, members and grpids are
  untouched; the feature can be restored on the same data.

## What is disabled

- Core: `create_group_with_admin` and `FullChat.groupAdminId` are gone;
  receivers no longer enforce admin-only changes; admin invites (`z=`) and
  the admin delete-for-everyone path are gone.
- Web / Tauri: `ADMIN_GROUPS_ENABLED = false` in `app/js/admin-group.js`
  hides the "Admin group" switch in the New group dialog;
  `rpc-core.js` / `mock-core.js` (`ADMIN_GROUPS_RPC` /
  `MOCK_ADMIN_GROUPS`) never report an admin, so no admin chip, badge,
  "Moderated group" line or admin-only gating shows. An "admin-group"
  create request makes an ordinary group.
- KMP: `ADMIN_GROUPS_ENABLED = false` in
  `velta-kmp/.../ui/AdminGroupsFlag.kt` hides the switch; `groupAdminIdOf()`
  always returns null, so the rules (ChatMenuRules, MessageSheetRules,
  EphemeralRules, GroupManageRules, ProfileEditRules) treat every group as
  ordinary.

The UI rules and their unit tests stay in place for a restore. Grep
`ADMIN_GROUPS_DISABLED` for every disable point.

## Known side effects

- Peers still on a 2.70-or-older Velta, and ArcaneChat, keep enforcing the
  admin rules for those groups. A change by a non-admin on 2.71 (rename,
  add/remove, avatar, timer, pins) is ignored there, so group state can
  diverge between old and new clients until everyone is on the same build.
- Invites to an existing admin group carry `x=ADMINFINGERPRINT:randomid`,
  which upstream's QR parser does not accept as a group ID: joining such a
  group by QR does not work. Add members from inside the group instead.

## Restoring

1. Move the ops from `ARCHIVED_PATCHES` back into `PATCHES` in
   `tools/apply-core-patches.py` next to the "#19 grpid compat" ops (rename
   those back to "#19 admin groups 1 (tools.rs)" etc. or keep both names).
2. Re-anchor "#19 admin groups 9/10/11 (chat.rs)": FullChat no longer has
   `mailing_list_address`; anchor on the neighbouring field instead.
3. Restore the `is_group_admin_contact` check in the #479 receive_imf.rs
   timer op ("an explicit timer change records its timestamp").
4. `python3 tools/apply-core-patches.py apply && verify && tree-check --fetch`,
   then the Rust tests `test_velta_*` (chat_tests.rs, tools_tests.rs) and
   the securejoin/qr/ephemeral modules.
5. Flip the three UI flags back on and update `tests/admin-groups.test.mjs`
   and `Core271CompatTest.kt`.
