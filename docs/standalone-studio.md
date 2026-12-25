# Set up an office without joining the office

Choose **Open Map Studio** on the landing or sign-in page, or visit `/studio` directly. The editor uses the same layout, drafts, preview, saved-version and comparison tools as the in-office editor. Opening, editing, closing or signing out of Studio never creates an avatar, reserves a desk or starts meetings, location detection or media. Choose **Enter office** explicitly to join.

In an authenticated deployment you need an admin or superadmin account under the existing management policy. Google and Microsoft return to the fixed Studio destination; company SSO and hosted email sign-in finish in the originating tab. The server still verifies access on each map request. A development deployment that explicitly disables authentication retains the open map-management policy. An unknown policy, an expired supplied token or a failed revalidation does not imply guest access. Standalone greytHR is intentionally unavailable until its independent attendance-grant ownership is supported; enter the office normally for greytHR.

## Initial setup and major replacements

1. Open standalone Studio and use **Manage floors → Office → New office** to create your own building and entrance.
2. Add the floors, access paths, desks, rooms and floor links. Check the preview and save a draft. Closing Studio keeps local edits only until leaving the page; save or export important work before signing out or entering the office.
3. Publication availability depends on the server's existing rollout safeguards. Default startup remains draft-only. Do not try to activate a plan by bypassing Studio or its server checks.
4. Where publication is available, schedule a suitable empty-office window, review the exact saved draft and live revision, and confirm deliberately. Another person's live session, including your own independently joined office tab, can block removal of an occupied floor or reserved seat. No occupant will be moved or disconnected to make a plan fit. Leaving the old office does not automatically publish anything: reopen the review and make a fresh decision.
5. If the session is unavailable, export the original editor's local work if offered, and retry verification. If the account changes, the previous account's cached editor is discarded. A failed or unconfirmed publication must be reconciled with the live version and saved receipt; never blindly repeat it.

Map Studio does not introduce a separate identity database or permission grant. Access uses the current server-verified claims and expiry; immediate revocation of previously issued tokens is a separate authentication lifecycle concern.
