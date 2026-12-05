# PropertyIQ (PIQ) public API — what we know

Researched 2026-12-05. Sources: the vendor's *PropertyIQ API Summary V3 (04 Sep 2024)* + Postman
collection (from the Macquarie secure data room), and PropertyIQ's public release notes
(<https://www.propertyiq.com.au/resources/release-notes.html>), Feb 2025 – Dec 2026.

**There is no public, up-to-date API reference.** The July 2026 release notes say: *"For clients and
third-party providers using PropertyIQ public APIs, please contact us at support@propertyiq.com.au if you
need an updated copy of the PIQ API documentation."* V3 (Sep 2024) is the latest full document we have;
ask support for the current one.

## Access

- OAuth 2.0 at `POST /oauth/access_token`, form-encoded body (`grant_type=client_credentials`,
  `client_id`, `client_secret`, `scope`). Also `password` and `refresh_token` grants.
- Documented scopes: `arrears buildings lots suppliers`. The app asks for `buildings lots suppliers`.
- Read-only (all GET), ~30 endpoints; credentials are per client.
- An OAuth access-token hardening was announced for Nov 2026 (not in the public release notes).

## Endpoints the app uses

| Endpoint | Used for |
|---|---|
| `GET /api/buildings` | match a site to its PIQ building by address |
| `GET /api/buildings/{id}/lots` | owner emails for "Send report to owners" |
| `GET /api/buildings/{id}/invoices` | supplier invoices → gardening price per visit |
| `GET /api/suppliers` | supplier id → name, so gardening keywords match |

Lists are paged (`number`, `page`; `links.next`). Most endpoints take an `include` parameter that adds
optional sections.

## API changes in the release notes since V3

- **Dec 2026**
  - Suppliers (`/api/suppliers`, `/{id}`): `compliant` now reflects all compliance items;
    `include=compliance` returns the compliance line items.
  - Invoices (`/api/invoices`, `/{id}`, `/api/buildings/{buildingId}/invoices`,
    `/api/suppliers/{supplierId}/invoices`): `include=documentDetails` returns the invoice file's
    `location` and `id`. Fetch the file itself with `GET /api/documents/{location}/{id}/file`.
  - Lots: `include=correspondenceAddress|levyNotice|utilityNotice|meetingNotice` (recipient details,
    with `recipientType` agent/owner/tenant/other); `include=bidd` on a single lot; new fields `category`
    (primary/secondary) and `secondarySubType`.
  - Buildings: `include=onsiteManager|caretaker`; a `meta` object with `totalPrimaryLots`,
    `totalSecondaryLots` and `totalLots`; bank account type (main/investment).
  - Folios: managing agent supplier id.
- **Oct 2026**
  - Lots: `relatedLots` parameter.
  - Buildings: last AGM date, levy discount settings, invoice-approvals flag; the committee parameter
    now includes `external approver`; the budget parameter now includes account id and fund name.
- **Jul 2026**
  - Lots: `contributions` (UOE/UOE2 per schedule) and `meetingNotice` parameters.
  - Buildings: `schedule` (UOE totals); insurance commission figures; agency agreement details;
    `splitFees`.
- Feb 2025 – May 2026, Aug 2026: no public API changes listed.

## Still unknown (check with Preview on the Prices page, or ask PIQ support)

- Invoice record field names: amount, date, supplier and line items/accounts. The app reads them
  tolerantly.
- Whether invoice endpoints accept date filters (the app filters dates itself).
- Which scope the invoice endpoints need.
