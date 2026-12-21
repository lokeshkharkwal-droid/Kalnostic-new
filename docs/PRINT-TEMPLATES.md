# Print & PDF Templates — Developer Reference

> **Single source of truth for template tags.** This document is generated from
> the actual backend context-builder code (`order.service.ts`,
> `lab-report.service.ts`, `accession-sample.service.ts`) and the rendering
> engine (`pdf-report-template` module). Where it disagrees with
> `prisma/seed-print-templates.ts`, **this document wins** — the seed file is an
> illustrative fixture and some of its tags (`{tests}`, `{sample_group_label}`,
> the `lab_all_report` shape) are stale. Do not copy tags from the seed.
>
> If you add or change a print context builder, update the matching section here.

---

## Table of contents

1. [How rendering works (read this first)](#1-how-rendering-works-read-this-first)
2. [Tag syntax — the four forms](#2-tag-syntax--the-four-forms)
3. [The `meta` blob — page setup, fonts, margins](#3-the-meta-blob--page-setup-fonts-margins)
4. [Hard rules & limitations](#4-hard-rules--limitations)
5. [Template types by module](#5-template-types-by-module)
   - [Order documents](#51-order-documents) — `order_print`, `bill_print`, `accounts_biling`, `trf_print`, `lab_quotation_print`, `order_barcode_print`
   - [Lab reports](#52-lab-reports) — `lab_report`, `lab_panel`, `lab_all_report`
   - [Accession barcode labels](#53-accession-barcode-labels) — `order_label_print`, `multiple_order_label_print`
   - [Inventory documents](#54-inventory-documents) — `inventory_invoice`, `inventory_delivery`, `inventory_transfer`, `inventory_requisition`
   - [Patient consent form](#55-patient-consent-form) — `consent_form`
6. [Full supported type list](#6-full-supported-type-list)

---

## 1. How rendering works (read this first)

A **classic template** is three HTML fragments — `header_html`, `body_html`,
`footer_html` — stored inside a template's `meta` JSON blob, plus `custom_css`
and page settings. At print time the backend:

1. Loads the tenant's **ACTIVE** template for the requested `type` (or the
   `templateId` you pass explicitly).
2. Builds a **context** from the record's real data — a `variables` object
   (flat key→value), optional `sections` (arrays for repeating rows), optional
   `images`, and optional `signatories`.
3. Renders the HTML by substituting tags (see §2), then hands the HTML to
   Puppeteer/Chromium, which produces the PDF.

There are **three rendering engines**. You almost always want the first:

| Engine | Used by | Tag syntax |
| --- | --- | --- |
| **Classic (flat)** | Everything except `lab_all_report` and block templates | `{var}`, `{{#each}}`, `{{image:id}}`, `<signing_authority_tag>` |
| **Latte-subset** | `lab_all_report`, `lab_all_report_with_letterhead` | nested iteration over pre-rendered `body_html` — see [§5.2](#lab_all_report) |
| **Advance / block** | Any template whose `doc` column is non-null | structured JSON, not HTML — **out of scope for this doc** |

> The frontend Print buttons only ever list **classic** templates
> (`doc == null`) — see `kaltros-fe/src/lib/print-templates/print-template.api.ts`.
> Block/advance templates cannot be used for record-bound printing.

---

## 2. Tag syntax — the four forms

There are exactly four tag forms. Getting the brace count right is the single
most common source of "my tag didn't work".

### 2.1 Flat variable — `{key}` (single brace)

```html
<div>Order: {order_code} — {patient_name}</div>
```

- **Single** curly braces. Looks the key up in `context.variables`.
- Allowed characters: letters, digits, `_`, `.` → regex
  `/\{([a-zA-Z0-9_][a-zA-Z0-9_.]*)\}/g`.
- **Case-insensitive fallback:** an exact match is tried first, then a
  case-insensitive scan. So `{PATIENT_NAME}` resolves to `patient_name`. (Legacy
  UPPERCASE tags keep working — but prefer the exact lower-case key.)
- **Values are HTML-escaped automatically.** Don't try to inject markup through a
  variable; it will be escaped.
- **Unknown key → left literal.** `{nope}` stays as the text `{nope}` in the
  output. This is deliberate so typos are visible in the PDF. If a tag prints as
  literal text, you spelled it wrong or it isn't in that type's context.
- `null`/`undefined` → empty string; numbers/booleans stringify; objects/arrays
  → JSON.

### 2.2 Repeating section — `{{#each key}} … {{/each}}` (double brace)

```html
<table>
  <tbody>
  {{#each items}}
    <tr><td>{sr_no}</td><td>{name}</td><td>{price}</td></tr>
  {{/each}}
  </tbody>
</table>
```

- **Double** curly braces on the block markers. `key` is a section name from
  `context.sections` (e.g. `items`, `payments`, `results`, `labels`).
- **Inside the block**, reference each row's fields with the flat `{col}` form
  (single brace, case-insensitive) **or** the explicit `{{this.col}}` form.
- **ONE LEVEL ONLY.** You cannot nest `{{#each}}` inside `{{#each}}`. A nested
  block is left as literal text. (This is why multi-sample labels and
  `lab_all_report` flatten their data into a single top-level section.)
- **No `{{else}}`.** A `{{#if key}}…{{/if}}` inside the block is decided **per row**
  (see 2.2b).
- Missing/empty/non-array section → the whole block collapses to nothing.

### 2.2b Show a block only when a value has content — `{{#if key}}…{{/if}}`

```html
{{#if useful_for}}
<div class="note-block-title">USEFUL FOR</div>
{useful_for}
{{/if}}
```

- The inner markup (heading, box, the tag itself) is kept only when
  `variables[key]` shows something; otherwise the **whole block disappears**,
  heading included.
- "Shows something" = text (HTML tags, `&nbsp;` and spaces do not count, an
  `<img>` does), a number, a true flag, or a non-empty list. A missing, null or
  empty value hides the block, so a blank rich-text box such as `<p>&nbsp;</p>`
  hides too.
- Blocks may be **nested**. There is **no `{{else}}`** (the Latte engine would
  mistake it for its own tag). A block that is never closed is left as literal text.
- **Outside** an `{{#each}}` the key is looked up in the top-level variables.
  **Inside** one it is looked up in **that row's** fields first, then the top-level
  variables (the same fallback a bare `{col}` has), so every row decides for itself:
  `{{#each reports}}…{{#if is_lab_panel}}Panel: {lab_panel_name}{{/if}}…{{/each}}`.
  The decision is made on the template text before the row's values go in, so text
  inside a value is never read as a tag.
- **Use it for the Notes sections.** A technician can leave a Notes section out of
  one report's print (Branch Admin > Branch Settings > Technician Settings > Report Printing: Lab Test / Lab Panel). The tag then
  prints empty. Without an `{{#if}}` wrapper the section's heading and box would
  still print, with nothing in them. Wrap each of `{useful_for}`,
  `{interpretation}`, `{limitations}`, `{remarks}`, `{references}` as above.
  (In a Latte template use `{if $test->useful_for}…{/if}`.)
- **Use it for lab-panel-only blocks.** `{is_lab_panel}` is `Yes` when the test was
  ordered as part of a lab panel and empty otherwise (never `No`, because any text
  counts as true), so `{{#if is_lab_panel}}…{{/if}}` shows a block (a panel header, a
  panel footer, the panel name and code) only for panel tests. It works in the
  header, body and footer. The flat engine has **no `{{else}}` and no "not"**: to show
  something only for a single test, use a Latte template (`{if $test->is_lab_panel}…{else}…{/if}`).

### 2.3 Uploaded image — `{{image:id}}` (double brace)

```html
<img-slot>{{image:logo.png}}</img-slot>
```

- Replaced with a full `<img src="…" alt="id" />` tag.
- Resolves the URL in priority order: runtime `context.images` → this template's
  `meta.images` → the tenant-wide **`PrintTemplateImage` registry** (so an image
  uploaded to one template can be reused in another by pasting its token).
- Unknown id → collapses to empty (no `<img>` emitted).
- **Sizing suffix (optional).** Append `|w=…` and/or `|h=…` after the id to set
  the rendered size as an inline `style` on the emitted `<img>`:

  ```html
  {{image:report_approved_by_signature|w=120}}        <!-- width 120px, height auto -->
  {{image:report_approved_by_signature|w=120,h=60}}   <!-- width 120px, height 60px -->
  {{image:logo.png|width=40%}}                          <!-- w / h aliases + CSS units -->
  ```

  - Keys: `w`/`width` and `h`/`height`. A **bare number is pixels**; an explicit
    whitelisted CSS unit may be given (`px`, `%`, `mm`, `cm`, `em`, `rem`, `pt`,
    `in`). Setting only a width keeps the natural **aspect ratio** (height stays
    `auto`).
  - Only length values reach the tag (validated against a whitelist), so the
    suffix can't inject arbitrary CSS. Unknown keys / invalid values are ignored.
  - Backward-compatible: a plain `{{image:id}}` renders exactly as before, and
    token-id collection ignores the suffix. Works on **both** engines and on the
    Latte `{$id}` context-image fallback (e.g. `report_approved_by_signature`).
- **Works on both engines.** When a template's **body** is Latte, the *whole*
  template (header/body/footer) renders through the Latte-subset engine. It still
  resolves `{{image:id}}` against the same uploaded/registry map **before** Latte
  parsing, so a pasted header logo renders identically to a flat template. A token
  with **no** uploaded/registry match falls back to the Latte `{{image:id}}` →
  `{$id}` behaviour (for image URLs that come from the render *context*, e.g.
  `report_approved_by_signature`). *(Historically the Latte path resolved
  `{{image}}` only as a `{$id}` context variable, so an uploaded logo — whose id
  has `-`/`.` and isn't a valid Latte variable — silently vanished; fixed.)*

### 2.4 Signatories — `<signing_authority_tag> … </signing_authority_tag>`

```html
<!-- footer_html only -->
<signing_authority_tag>
  <div class="sign">
    <img src="{signatureImage}" style="max-height:48px" />
    <div><b>{name}</b></div>
    <div>{designation}</div>
    <div>{report_approved_by_certifications}</div>
  </div>
</signing_authority_tag>
```

- **Use in `footer_html` only.** Repeats the inner block once per entry in
  `context.signatories` (0–3 for lab reports).
- Row keys available inside: `{name}`, `{designation}`, `{registrationNumber}`,
  `{signatureImage}` (URL), `{report_approved_by_certifications}`. Missing ones
  render empty.
- A **bare** `<signing_authority_tag/>` (no inner HTML) emits a built-in default
  block with classes `.signing-authority`, `.sa-signature`, `.sa-name`,
  `.sa-designation`, `.sa-reg`, `.sa-certifications`.
- Only `lab_report` / `lab_panel` / `lab_all_report` populate `signatories`.
  Order/label templates leave it empty (the tag renders nothing).

---

## 3. The `meta` blob — page setup, fonts, margins

Every classic template stores these alongside the HTML. Missing keys are filled
from `PDF_TEMPLATE_META_DEFAULTS`, so you only set what you want to change.

| Field | Default | Purpose |
| --- | --- | --- |
| `header_html` | `''` | Header HTML. **Repeated on every page.** |
| `body_html` | `''` | Main content (flows across pages). |
| `footer_html` | `''` | Footer HTML. **Repeated on every page.** Home of `<signing_authority_tag>`. |
| `custom_css` | `''` | CSS injected into body **and** header/footer (up to 100K chars). |
| `default_font` | `''` | `courier` \| `helvetica` \| `times` \| `dejavusans` \| `dejavuserif` \| `timesb` \| `helveticab`. Empty = sans default. |
| `default_font_size` | `'10'` | Points (string). Always set explicitly for headers/footers (Chromium zeroes it otherwise). |
| `orientation` | `'P'` | `'P'` portrait / `'L'` landscape. |
| `page_size` | `'A4'` | ISO `A0`–`A12`, `B0`–`B12`, `C0`–`C12`/`C76`, barcode `CB1` (100×25mm), `CB2` (50×25mm), or `Letter`/`Legal`. |
| `margin_left` / `margin_right` | `'15'` / `'10'` | mm (string). |
| `margin_top` / `margin_bottom` | `'10'` / `'10'` | mm. The **minimum** top/bottom margin (where the body starts/ends). The renderer measures your header/footer at print time and **automatically grows this margin to fit** them (mPDF `setAutoTopMargin` analogue), so a tall letterhead is never crushed and never collides with the body — you no longer have to size `margin_top` by hand. Growth is capped at 45% of the page height. |
| `margin_header` / `margin_footer` | `'5'` / `'5'` | mm from the page edge to header/footer content (the gap above the header / below the footer). |
| `watermark_text` | `''` | Text watermark (72pt, −30°, ~8% opacity). |
| `watermark_image` | `''` | Image watermark URL. **Takes precedence** over `watermark_text`. |
| `header_image` | `''` | Uploaded header/letterhead image URL (editor: General → **Header Image**). Printed by the `{header_image}` tag in any flat template: in text it becomes a full-width `<img>`, inside an attribute (`<img src="{header_image}">`) it is the URL, and with no image the tag prints nothing. Port of the legacy ezHealthTrack template field of the same name. |
| `images` | `{}` | `{ id: url }` registry backing `{{image:id}}`. |
| `template_version`, `header_name`, `body_name`, `footer_name`, `associate_body_image` | `''` | Labels/metadata (UI only, no render effect). |

**Header/footer gotchas**

- They render in an **isolated Chromium context** and do **not** inherit the body
  stylesheet — `custom_css` is injected into them separately, but body-only
  `<style>` blocks won't apply. Put shared styles in `custom_css`.
- **The band auto-fits the content.** The header/footer HTML is rendered as a
  natural-height flow box; Chromium pins the header to the top edge and the footer
  to the bottom edge and repeats both on every page. At print time the renderer
  measures each one and **grows the top/bottom page margin to fit it** (bounded to
  45% of the page height), so a real letterhead renders at full size and the body
  always starts below it — no manual `margin_top` tuning, and header content can
  never bleed into or overlap the body. Wide tables/long words are still
  constrained to the content width, and images scale down to the page width while
  keeping their aspect ratio (`height: auto`). Only an extreme header taller than
  ~45% of the page is clipped.
- Always give header/footer an explicit font size.
- If both `header_html` and `footer_html` are blank, Puppeteer's
  `displayHeaderFooter` stays off and you get a clean body-only PDF (no Chromium
  date/page chrome).
- For barcode labels, set `page_size` to `CB1`/`CB2` and zero the margins — the
  label templates ship with empty header/footer for exactly this reason.

---

## 4. Hard rules & limitations

- **Classic vs. block.** A template with a non-null `doc` column is a block/advance
  template rendered by a different engine; its `meta.*_html` is ignored, and it
  can't be used for record-bound printing. Everything in this doc is classic
  (`doc == null`).
- **ACTIVE + not soft-deleted.** Only `isActive = true`, `deletedAt = null`
  templates are listed/resolved.
- **Template resolution.** When you print without an explicit `templateId`,
  **barcode labels** (`order_label_print` / `multiple_order_label_print`) and
  **lab reports** resolve in three tiers: (1) the Configuration default for that
  slot (active branch, then tenant-wide), else (2) the **first active template**
  of that `type`, else (3) **zero active → error** (`NoActiveLabelTemplateException`
  / `NoActivePrintTemplateException`). More than one active template is fine — the
  configured (else first) one is used. Order documents still require either a
  single active template of the `type` or a configured default. Set a
  Configuration default per slot, or pass `templateId`, to be explicit.
- **Unique name per tenant** among active templates → 409
  `PDF_REPORT_TEMPLATE_NAME_CONFLICT` on collision.
- **Tenant/branch scoped.** `branchId = null` → tenant-wide; a branch UUID → that
  branch only. Global SITE_ADMIN templates (`tenantId = null`) can be cloned into
  a tenant.
- **Currency values are in minor units.** `price: 100` means ₹1.00. Format for
  display in the template/CSS as needed; the engine does not divide by 100.
- **Dates/times are pre-formatted** to the tenant's locale + timezone by the
  builder. You get display strings, not ISO — print them as-is.
- **Type mismatch** (unknown `type`) → 400 `INVALID_PDF_REPORT_TEMPLATE_TYPE`.
- **Render failure** (bad HTML, Puppeteer error) → 500 `PDF_GENERATION_FAILED`.

---

## 5. Template types by module

Legend for every tag table below:
- **Flat** tags are used as `{tag}` anywhere in header/body/footer.
- **Section** tags are used inside `{{#each sectionName}} … {{/each}}` as `{field}`.

---

### 5.1 Order documents

All six render from one order via **`POST /orders/:id/print`** with a body of
`{ "type": "<type>", "templateId": "<id>" }`.
Context is built in `order.service.ts` (`buildOrderPrintContext` etc.,
around lines 2224–2439).

#### Shared building blocks

Most order documents include the same **patient**, **referral**, and **item**
data, so those are listed once here and referenced by each type.

**Patient flat tags** (from `patientVariables()`):

| Tag | Description |
| --- | --- |
| `{patient_name}` | Full name (first + middle + last). |
| `{patient_salutation}` | Salutation label (Mr/Ms/Dr…). |
| `{client_salutation}` | Legacy alias of `patient_salutation`. |
| `{patient_age}` | Full age: `25 Years, 4 Months, 12 Days` when the patient's date of birth is known; falls back to the single-unit snapshot (e.g. `25 Years`) when DOB is missing, or blank when age is unknown. Shared by every order-document type. |
| `{patient_gender}` | Gender label. |
| `{patient_um_id}` | UHID / UMID. |
| `{patient_mobile}` | Mobile. |
| `{patient_email}` | Email. |
| `{patient_blood_group}` | Blood group. |
| `{patient_address1}` | Address line 1. |
| `{patient_dob}` | Date of birth (locale-formatted). |

**Referral flat tags** (from `referralVariables()`):

| Tag | Description |
| --- | --- |
| `{referred_by}` | Referring doctor name, or `Self`. |
| `{referral_panel}` | Referral panel name, or `Walk-in`. |

**`items` section row** (also used as `tests` in `trf_print`):

| Field | Description |
| --- | --- |
| `{sr_no}` | 1-based row number. |
| `{name}` | Test / panel / direct item name. |
| `{code}` | Test or panel code (empty for direct items). |
| `{type}` | `Test`, `Panel`, or `Direct`. |
| `{price}` | Unit price (minor units). |
| `{discount}` | Item-level discount (minor units). |
| `{panel_tests_name}` | For a panel row, comma-joined member test names. |

---

#### `order_print` — Order slip

**Flat:** all patient + referral tags, plus:
`{order_code}`, `{bill_id}`, `{order_date}`, `{order_time}`, `{status}`,
`{branch_name}`, `{item_count}`, `{panel_tests_name}` (flat, comma-joined across
all items).
**Sections:** `items`.

```html
<!-- header_html -->
<h2>{branch_name}</h2><div>Order Slip</div>

<!-- body_html -->
<div>Order: <b>{order_code}</b> · Bill: {bill_id} · Date: {order_date} {order_time} · Status: {status}</div>
<div class="muted">{patient_name} · {patient_age} · {patient_gender} · UHID: {patient_um_id}</div>
<div class="muted">Referred By: {referred_by} · Panel: {referral_panel} · Items: {item_count}</div>
<table>
  <thead><tr><th>#</th><th>Name</th><th>Code</th><th>Type</th><th>Price</th><th>Disc</th></tr></thead>
  <tbody>
  {{#each items}}
    <tr><td>{sr_no}</td><td>{name}</td><td>{code}</td><td>{type}</td><td>{price}</td><td>{discount}</td></tr>
  {{/each}}
  </tbody>
</table>

<!-- footer_html -->
<div class="muted">Order {order_code}</div>
```

---

#### `bill_print` — Patient bill

**Flat:** all patient + referral tags, plus:
`{bill_id}` (falls back to order code), `{order_code}`, `{order_date}`,
`{order_date_time}` (order date + order time, e.g. `21/09/2026 01:30 PM` —
distinct from `{bill_date_time}`, which is when the bill was generated),
`{bill_date_time}`, `{payment_collected_by}`, `{status}`, `{payment_status}`,
`{bill_status}` (alias of `payment_status`), `{branch_name}`,
`{gross_amount}`, `{discount_amount}`, `{discount_percentage}`, `{net_amount}`,
`{total_amount_in_words}`, `{paid_amount}`, `{balance_amount}`,
`{panel_tests_name}`.
**Sections:** `items`, `payments`.

**`payments` section row:** `{date}`, `{mode}`, `{reference}`, `{amount}`.

```html
<!-- body_html -->
<div>Bill: <b>{bill_id}</b> · Order: {order_code} · {bill_date_time} · {status} ({payment_status})</div>
<div class="muted">{patient_name} · {patient_age}/{patient_gender} · UHID: {patient_um_id}</div>
<table>
  <thead><tr><th>#</th><th>Service</th><th>Code</th><th>Price</th><th>Disc</th></tr></thead>
  <tbody>
  {{#each items}}
    <tr><td>{sr_no}</td><td>{name}</td><td>{code}</td><td>{price}</td><td>{discount}</td></tr>
  {{/each}}
  </tbody>
</table>
<div>Gross: {gross_amount} · Discount: {discount_amount} ({discount_percentage}%) · Net: <b>{net_amount}</b></div>
<div>Paid: {paid_amount} · Balance: {balance_amount}</div>
<div class="muted">In words: {total_amount_in_words}</div>
<h4>Payments</h4>
<table>
  <thead><tr><th>Date</th><th>Mode</th><th>Reference</th><th>Amount</th></tr></thead>
  <tbody>
  {{#each payments}}
    <tr><td>{date}</td><td>{mode}</td><td>{reference}</td><td>{amount}</td></tr>
  {{/each}}
  </tbody>
</table>
```

---

#### `accounts_biling` — Accounts / B2B billing

Everything in `bill_print` (same flat tags + `items` + `payments` sections),
**plus** the referral-panel accounts block:

| Tag | Description |
| --- | --- |
| `{panel_name}` | Referral panel name. |
| `{panel_code}` | Referral panel code. |
| `{panel_accounts_person}` | Accounts contact person. |
| `{panel_accounts_email}` | Accounts contact email. |
| `{panel_accounts_mobile}` | Accounts contact mobile. |

> Note the type string is spelled `accounts_biling` (single "l") in code — match
> it exactly.

---

#### `trf_print` — Test requisition form

**Flat:** all patient + referral tags, plus:
`{trf_ref}` (bill id or order code), `{order_code}`, `{order_date}`,
`{order_date_time}` (order date + order time, e.g. `21/09/2026 01:30 PM`),
`{clinical_notes}`, `{branch_name}`, `{panel_tests_name}`.
**Sections:** `tests` (same row shape as `items`, **plus** `{status}` which is
hard-coded to `REQUESTED`).

```html
<!-- body_html -->
<div>TRF Ref: <b>{trf_ref}</b> · Order: {order_code} · {order_date}</div>
<div class="muted">{patient_name} · {patient_age}/{patient_gender} · UHID: {patient_um_id}</div>
<div class="muted">Referred By: {referred_by} · Panel: {referral_panel}</div>
<table>
  <thead><tr><th>#</th><th>Test / Service</th><th>Code</th><th>Status</th></tr></thead>
  <tbody>
  {{#each tests}}
    <tr><td>{sr_no}</td><td>{name}</td><td>{code}</td><td>{status}</td></tr>
  {{/each}}
  </tbody>
</table>
<h4>Clinical Notes</h4><div>{clinical_notes}</div>
```

---

#### `lab_quotation_print` — Quotation

**Flat:** all patient + referral tags, plus:
`{quote_id}` (order code), `{quote_date}`, `{valid_till}`, `{status}`,
`{branch_name}`, `{gross_amount}`, `{discount_amount}`, `{net_amount}`,
`{panel_tests_name}`.
**Sections:** `items`.

```html
<!-- body_html -->
<div>Quotation: <b>{quote_id}</b> · {quote_date} · Valid till: {valid_till} · {status}</div>
<div class="muted">{patient_name} · {patient_age}/{patient_gender}</div>
<table>
  <thead><tr><th>#</th><th>Service</th><th>Code</th><th>Type</th><th>Price</th></tr></thead>
  <tbody>
  {{#each items}}
    <tr><td>{sr_no}</td><td>{name}</td><td>{code}</td><td>{type}</td><td>{price}</td></tr>
  {{/each}}
  </tbody>
</table>
<div>Gross: {gross_amount} · Discount: {discount_amount} · Net: <b>{net_amount}</b></div>
```

---

#### `order_barcode_print` — Order-level barcode label

A single label for the **whole order** (distinct from the per-sample
`order_label_print` in the Accession module).

**Flat:** `{order_code}`, `{barcode}` (= order code; wrap as `*{barcode}*` for a
Code 39 font), `{order_date}`, `{branch_name}`, `{test_names}` (comma-joined all
items), and the core patient tags (`{patient_name}`, `{patient_age}`,
`{patient_gender}`, `{patient_um_id}`, `{patient_mobile}`, …; **no** `{patient_dob}`).
**Sections:** none.

```html
<!-- body_html; set page_size CB1/CB2, empty header/footer, zero margins -->
<div class="label">
  <div class="barcode">*{barcode}*</div>
  <div><b>{patient_name}</b> ({patient_age}/{patient_gender})</div>
  <div class="muted">UHID: {patient_um_id}</div>
  <div>{order_code} · {order_date}</div>
  <div class="muted">Tests: {test_names}</div>
</div>
```

---

### 5.2 Lab reports

#### `lab_report` and `lab_panel` — single test / panel report

**Endpoint:** `POST /lab-reports/:id/print` with
`{ "type": "lab_report" | "lab_panel", "templateId": "<id>" }`.
Both types share the **exact same context** (`buildPrintContext`,
`lab-report.service.ts:2441`) — the `type` only selects which template to use, so
their tag lists are identical.

**Flat tags:**

| Tag | Description |
| --- | --- |
| `{order_code}` | Order identifier. |
| `{order_date}` | Order date (locale): the order date when an order time was typed, else the day the order was created (tenant timezone). |
| `{order_date_time}` | Order date + time, e.g. `01/10/2026 2:24 PM`: the typed order time when there is one, else the order's creation time (`createdAt`, tenant timezone). A back/advance-dated order with no typed time prints the date only. |
| `{order_external_id}` / `{external_order_id}` | Client's external order id (aliases). |
| `{patient_name}` | Full name. |
| `{patient_salutation}` | Salutation. |
| `{patient_age}` | One unit from the DOB as of today: 0-29 days → `15 Days`, under 1 year → `6 Months`, else `25 Years`. Stored age/age-type fallback when DOB is missing, or blank when age is unknown. |
| `{patient_gender}` | Gender label. |
| `{patient_um_id}` | UHID. |
| `{patient_mobile}` | Mobile. |
| `{patient_address1}` | Address line 1. |
| `{referred_by}` | Referring doctor. |
| `{referral_panel}` | Referring panel. |
| `{test_name}` | Test/panel name being reported. |
| `{is_lab_panel}` | `Yes` when this test belongs to a lab panel (ordered as part of a panel: each member test of a panel, and an old combined panel report), empty otherwise. Use it as `{{#if is_lab_panel}}…{{/if}}` in the header, body or footer. Latte: `{if $test->is_lab_panel}` (a real boolean). |
| `{lab_panel_name}` | The panel's name, empty for a single test. Latte: `$test->lab_panel_name`. |
| `{lab_panel_code}` | The panel's code, empty for a single test. Latte: `$test->lab_panel_code`. |
| `{report_status}` | Report status (SAVED/APPROVED/PUBLISHED…). |
| `{useful_for}` | Clinical "useful for" (report → test-master fallback). Empty when the technician left this Notes section out of this report's print (same for `{interpretation}`, `{limitations}`, `{remarks}`, `{references}`); wrap the block in `{{#if useful_for}}…{{/if}}` so its heading goes too. |
| `{interpretation}` | Interpretation text. |
| `{limitations}` | Limitations text. |
| `{references}` | References text. |
| `{last_report_prepared_on}` | Latest approval time on the order. |
| `{sample_collected_date}` | Sample collection time (branch-local). |
| `{sample_received_date}` | Sample receipt time. |
| `{sample_name}` | Sample name (e.g. "Fasting blood"); blank when the sample has none. |
| `{sample_type}` | Sample type. |
| `{sample_source_label}` | In-House / Supplied label. |
| `{sample_note}` | Most recent sample-category note. |
| `{report_approved_by_name}` | First approving doctor's name. |
| `{report_approved_by_designation}` | First approving doctor's designation. |
| `{report_approved_by_certifications}` | Comma-joined certs (NABL/CAP/ISO). |
| `{report_approved_by_signature}` | Signature image URL. |
| `{patient_image}` | Patient photo URL. |
| `{order_id_barcode}` | Code 128 barcode **image** of the Order ID (`Order.orderCode`, e.g. `ORD-00113`). |
| `{order_id_qr_code}` | Code 128 barcode **image** of the Sample ID (this report's `OrderSample.barcode`) — a barcode despite the name. |
| `{test_file_attachment}` | The PDF(s) uploaded with this test's Test Entry **File +** button, drawn in place (see below). Empty when the test has none. |
| `{test_file_attachment_without_header}` | The SAME File+ uploads, but **appended as extra pages at the end of the report** instead of drawn in place (see below). Empty when the test has none. |

**Image tags** (`{{image:key}}`): `report_approved_by_signature`,
`patient_image`, `order_id_barcode`, `order_id_qr_code`.

**Barcode tags.** `order_id_barcode` and `order_id_qr_code` hold a
`data:image/png;base64,…` src rendered from the ID, so all three forms print the
same barcode image: `{order_id_qr_code}` (bare, in text), `{{image:order_id_qr_code}}`
and `<img src="{order_id_qr_code}" alt="…">`. The other image-valued tags
(`patient_image`, `report_approved_by_signature`) still print their URL when
written bare.

**`{test_file_attachment}` — File+ PDF attachment.** Prints the PDF(s) a
technician uploaded for **this test** with the Test Entry screen's **File +**
button (`LabReportAttachment.kind = 'file'`, oldest first). It is built from the
printed report's own attachments, and a `LabReport` is one test line of one
order, so it can never show another test's or order's file. Non-PDF File+
uploads (sheets, docs, images) are skipped.

- The tag emits `<embed type="application/pdf">` markup and is inserted
  unescaped. Latte `lab_report` bodies: `{test_file_attachment}` or
  `{$test_file_attachment|noescape}`.
- Chromium prints a PDF `<embed>` as an empty grey box, so `PdfService` lays out
  one page-sized slot per page of the file where the tag sits, then draws the
  real pages into those slots after printing (`src/modules/pdf/pdf-embed.util.ts`).
  Each attached page gets its own report page inside the template's
  header/footer; pages stay vector and text stays selectable.
- This applies to **any** `<embed>` whose `type` is `application/pdf` or whose
  URL ends in `.pdf`, so a template can also embed a fixed PDF by URL.
- If a file can't be fetched or parsed (non-2xx, over 15 MB, not a PDF,
  encrypted), the embed prints as an `Attached file: <name>` link instead, and
  the report still generates. At most 50 pages are drawn per file.

**`{test_file_attachment_without_header}` — File+ attachment appended as pages.**
Selects exactly the same File+ uploads as `{test_file_attachment}` (this test's
PDFs **and** images, `kind = 'file'`, oldest first, test-scoped), but instead of
drawing them inside the report it **appends their own pages to the very end of the
finished PDF**, untouched by the template's header/footer. So a 5-page report plus
a 3-page PDF attachment prints **8 pages**, and an image becomes one appended page.

- The tag emits **no visible content** — only a hidden (`display:none`) marker per
  file (`<div class="pdf-append-attachment" …>`). `PdfService` reads the markers
  after layout, prints the report as usual, then merges the files onto the end
  (`src/modules/pdf/pdf-append.util.ts`). It is inserted unescaped, so Latte
  `lab_report` bodies use `{test_file_attachment_without_header}` or
  `{$test_file_attachment_without_header|noescape}`.
- **PDF** attachments are merged page-for-page as-is (vector content and selectable
  text preserved); each keeps its own page size. **Image** attachments are rendered
  to a new page (sized like the report's pages, fitted and centred, never enlarged
  past native pixels) **through the same Chromium the report body uses** — so EXIF
  orientation (phone photos), CMYK/other colour spaces and every browser-supported
  format (png/jpeg/webp/gif) come out identical to the inline `{test_file_attachment}`
  `<img>`.
- Use `{test_file_attachment}` to show a file **in place**, or
  `{test_file_attachment_without_header}` to **append** it — don't use both for the
  same file, or it prints twice. Non-PDF/non-image File+ uploads are skipped.
- **Failures are surfaced, not silent.** A file that can't be downloaded, parsed or
  rendered (404/oversized/corrupt, an encrypted PDF, an undecodable image) is
  replaced by a visible **"Attachment could not be included"** note page (and
  logged), so the report still generates and a missing attachment is never invisible.
- In a `lab_all_report`, it is a per-test `{$report->test_file_attachment_without_header|noescape}`
  (blank at the top level, like `{test_file_attachment}`); every test's appended
  files land after all report pages.

**`results` section row** (parameter rows, sorted by catalogue order):

| Field | Description |
| --- | --- |
| `{parameter_name}` | Analyte / parameter name. |
| `{observed1}` | Primary observed value. For a **Quantitative** parameter whose reading falls below the Lower Limit or above the Upper Limit of its resolved reference range, this is wrapped in the range's configured **Abnormal Flag Logic** styling (bold / red / italic / underline / highlight, from Master Data → Reference Range); in-range and qualitative readings render plain. The value is server-escaped HTML — in a Latte template print it with `|noescape` (`{$row->observed1|noescape}`) to show the styling. |
| `{observed2}` | Secondary observed value. Styled by the same abnormal-flag logic as `{observed1}`, evaluated independently against the same range. |
| `{is_observed_1_abnormal}` / `{is_observed_2_abnormal}` | Boolean — `true` when that reading is a **Quantitative** value outside the Lower/Upper limits of its resolved reference range, else `false`. Same evaluation that drives the abnormal styling. In a classic template it renders the literal `true`/`false`; in a Latte template it is a real boolean, so branch on it (`{if $row->is_observed_1_abnormal}…{/if}`) — e.g. to print a `H`/`L` flag or an arrow column. |
| `{unit}` | Measurement unit. |
| `{methodology}` / `{method_name}` | Method (aliases). |
| `{reference_display}` | Formatted reference range. When it was typed over several lines in Master Data ("Display of Reference Range"), the lines print one under another, as typed. (Latte templates keep the lines too: `{$row->reference_display}` is printed escaped, and `{$row->reference_display|noescape}` raw, each inside a `white-space:pre-wrap` span when the text has line breaks. For any other text, `{$x|nl2br}` escapes it and turns each line break into `<br />`.) |
| `{group_name}` | Parameter group heading. |
| `{result_note}` | Per-parameter note. It is the technician's own text for **this report** when they wrote one (Technician > Reporting > Patient Entry / Test Entry > the Notes icon beside Sync), otherwise the parameter's configured Note from Master Data (Add Test > Add Result > Notes). A note the technician blanked prints nothing (the configured Note does not come back). It is a **rich-text** tag like `{overall_result}`: the technician's formatting prints as formatting, and the configured Note (plain text) is escaped and keeps its line breaks. Wrap it in `{{#if result_note}}…{{/if}}` so a row with no note shows no empty block. In a **Latte** template print it with `|noescape` (`{$row->result_note|noescape}`), otherwise the tags show as text. An unfinished report prints "Result pending" and no note. |

**Signatories:** up to 3 → use `<signing_authority_tag>` in the footer (keys:
`{name}`, `{designation}`, `{registrationNumber}`, `{signatureImage}`,
`{report_approved_by_certifications}`).

```html
<!-- header_html -->
<h2>{branch_name}</h2><div>Laboratory Report</div>

<!-- body_html -->
<div>Order: <b>{order_code}</b> · {order_date_time}</div>
<div class="muted">{patient_name} · {patient_age}/{patient_gender} · UHID: {patient_um_id}</div>
<div>Test: <b>{test_name}</b> · Status: {report_status}</div>
<div>Collected: {sample_collected_date} · Received: {sample_received_date} · Sample: {sample_type} ({sample_source_label})</div>
<table>
  <thead><tr><th>Investigation</th><th>Result</th><th>Unit</th><th>Method</th><th>Reference</th></tr></thead>
  <tbody>
  {{#each results}}
    <tr><td>{parameter_name}</td><td>{observed1}</td><td>{unit}</td><td>{methodology}</td><td>{reference_display}</td></tr>
  {{/each}}
  </tbody>
</table>
<div class="muted">Interpretation: {interpretation}</div>
<div class="muted">Useful For: {useful_for}</div>
<div class="muted">Limitations: {limitations}</div>
<div class="muted">References: {references}</div>

<!-- footer_html -->
<signing_authority_tag>
  <div style="display:inline-block;margin-right:24px">
    <img src="{signatureImage}" style="max-height:48px" /><br/>
    <b>{name}</b><div class="muted">{designation}</div>
    <div class="muted">{report_approved_by_certifications}</div>
  </div>
</signing_authority_tag>
```

<a name="lab_all_report"></a>
#### `lab_all_report` — consolidated all-tests report ⚠️ different engine

**Endpoint:** `POST /lab-reports/order/:orderId/print-all` with
`{ "templateId": "<id>", "orderItemIds?": [...] }`.
Built by `buildAllReportsContext` (`lab-report.service.ts:2762`). This type is
rendered by the **Latte-subset engine**, not the flat engine, and its context has
a **different, nested shape** — do **not** reuse the `lab_report` tags at the top
level, and do **not** trust the seed's `{{#each reports}}` example (it's stale).

The context is:

```
{
  header_fields: { … },          // shared, printed once
  report_tests: {
    groups: [],                  // reserved, currently empty
    tests: [ { body_html, … } ]  // one entry per test; body_html is PRE-RENDERED
  }
}
```

**`header_fields` (printed once):**

| Key | Description |
| --- | --- |
| `header_image` | Letterhead image (currently empty). |
| `patient.salutation` | Salutation. |
| `patient.full_name` | Full name. |
| `client_age` | Same one-unit age as `{patient_age}` (0-29 days → Days, under 1 year → Months, else Years). |
| `client_gender` | Single-char gender. |
| `client_phone` | Mobile. |
| `client_uhid` | UHID. |
| `external_order_id` | External order id. |
| `sample_source_label` | In-House / Supplied. |
| `refer_by_name` | Referring doctor (or ` -- `). |
| `referring_panel_name` | Referring panel (or ` -- `). |
| `order_date_time` | Order date/time — typed order time, else the order's creation time (tenant timezone). |
| `order_id_barcode` | Code 128 barcode image src (`data:` URI) of the Order ID (`Order.orderCode`, e.g. `ORD-00113`). |

**`report_tests.tests[]` (one per test):**

| Key | Description |
| --- | --- |
| `body_html` | **Pre-rendered** result table + interpretation/useful-for/limitations/references/note sections for that test. Emit it as raw HTML — you do not build the results table yourself. |
| `sample_collected_date` | Collection time. |
| `sample_received_date` | Receipt time. |
| `report_prepared_on` | Approval/publish time. |
| `is_lab_panel` | Whether this test belongs to a lab panel: a real boolean for `{if $report->is_lab_panel}`. In a flat `{{#each reports}}` template it is the text `Yes` or empty, and `{{#if is_lab_panel}}` inside the block decides per test. It is empty at the top level (not a property of the whole order). |
| `lab_panel_name` | That test's panel name (empty for a single test). |
| `lab_panel_code` | That test's panel code (empty for a single test). |
| `test_file_attachment` | That test's File+ PDF(s) — `{$report->test_file_attachment\|noescape}`. Already inside `body_html` when that test's own `lab_report` template uses the tag. In a flat `{{#each reports}}` template it is a per-row `{test_file_attachment}`; it is blank at the top level, so one test's file never prints for the whole order. |
| `test_file_attachment_without_header` | That test's File+ files **appended as pages** instead of drawn inline — `{$report->test_file_attachment_without_header\|noescape}`. Same test-scoping/`body_html` notes as `test_file_attachment`; every test's appended files land after all report pages. |
| `lab_test_id` | Tenant-master test id. |
| `tests` | `[{ display_test_sample: '1' }]` visibility gate (mostly unused). |

Because `body_html` is already built by the backend, a `lab_all_report` template
is mostly a wrapper: print the header once, then iterate the tests and drop each
`body_html` in. The per-test result formatting is **not** controlled here — it is
built server-side (`buildTestBodyHtml`, `lab-report.service.ts:2881`).

> Because this engine and shape differ from the flat classic engine, if you need
> to edit a `lab_all_report` layout, start from the tenant's existing active
> `lab_all_report` template rather than authoring one from scratch, and verify by
> rendering a real multi-test order.

---

### 5.3 Accession barcode labels

Rendered from accession **order-samples**, built by `buildLabelVariables`
(`accession-sample.service.ts:1311`). This is the template behind **Print Barcode**
on `/accession/inhouse-orders`.

Both types share the same per-sample fields:

| Tag | Description |
| --- | --- |
| `{accession_no}` | Sample accession number. |
| `{barcode}` | Barcode **value** (text). Wrap as `*{barcode}*` for a Code 39 font. |
| `{orderIdBarcode}` | **S3 URL of the scannable barcode image** — use `<img src="{orderIdBarcode}">`. |
| `{patient_name}` | Full name (first + middle + last). |
| `{patient_age}` | Full age: `25 Years, 4 Months, 12 Days` when the patient's date of birth is known; falls back to the single-unit snapshot (e.g. `25 Years`) when DOB is missing, or blank when age is unknown. |
| `{patient_gender}` | Gender. |
| `{patient_um_id}` | UHID / UMID. |
| `{department_name}` | Department name(s) of the sample's tests. A sample can span multiple departments → distinct names, comma-joined (e.g. `Biochemistry, Hematology`). Blank when no department is assigned. |
| `{order_code}` | Order code. |
| `{test_names}` | Comma-joined test names. |
| `{sample_name}` | Sample name (e.g. "Fasting blood"); blank when the sample has none. |
| `{sample_type}` | Sample type. |
| `{container_type}` | Container / tube type. |
| `{priority}` | Priority. |
| `{collected_at}` | Collection date **and** time, e.g. `21/09/2026 01:30 PM` (date + space + tenant 12h/24h time). Blank when the sample has no collection time. |

> ⚠️ The seed file's label uses `{tests}` and `{sample_group_label}` — **those do
> not exist.** Use `{test_names}`; there is no sample-group-label tag. For a real
> scannable image prefer `{orderIdBarcode}` over the font-rendered `*{barcode}*`.

#### `order_label_print` — one sample per print

**Endpoint:** `POST /accession/order-samples/print-label` with
`{ "sampleId": "<id>", "templateId": "<id>" }`.
Flat tags only (no sections).

```html
<!-- body_html; page_size CB1/CB2, empty header/footer, zero margins -->
<div class="label">
  <div class="barcode-img"><img src="{orderIdBarcode}" alt="{barcode}" /></div>
  <div class="barcode-text">*{barcode}*</div>
  <div><b>{patient_name}</b> ({patient_age}/{patient_gender})</div>
  <div class="muted">UHID: {patient_um_id}</div>
  <div>{order_code} / {accession_no}</div>
  <div class="muted">Dept: {department_name}</div>
  <div class="muted">{sample_type} · {container_type} · {priority}</div>
  <div class="muted">Tests: {test_names}</div>
  <div class="muted">Collected: {collected_at}</div>
</div>
```

Suggested CSS:

```css
.label{display:inline-block;border:1px dashed #333;padding:6px;margin:4px;width:220px;font-size:9pt}
.barcode-img img{width:100%;height:44px;object-fit:contain}
.barcode-text{font-family:monospace;font-size:14pt;letter-spacing:2px;text-align:center}
.muted{color:#555;font-size:8pt}
```

#### `multiple_order_label_print` — many samples, one PDF

**Endpoint:** `POST /accession/order-samples/print-labels` with
`{ "ids": ["<id>", …], "templateId": "<id>" }`.
Every sample is folded into a single top-level **`labels`** section (one level of
`{{#each}}` — remember, no nesting). Inside the block, use the same per-sample
tags.

```html
<!-- body_html -->
{{#each labels}}
<div class="label">
  <div class="barcode-img"><img src="{orderIdBarcode}" alt="{barcode}" /></div>
  <div class="barcode-text">*{barcode}*</div>
  <div><b>{patient_name}</b> ({patient_age}/{patient_gender})</div>
  <div class="muted">UHID: {patient_um_id}</div>
  <div>{order_code} / {accession_no}</div>
  <div class="muted">Dept: {department_name}</div>
  <div class="muted">{sample_type} · Tests: {test_names}</div>
  <div class="muted">Collected: {collected_at}</div>
</div>
{{/each}}
```

### 5.4 Inventory documents

The separate inventory app (`inventory-mono-repo`) renders its documents BY TYPE:
`POST /pdf-report-templates/render-by-type/<type>` resolves the template mapped
on **Old Templates › Configuration** for the caller's tenant/branch (else the
first active template of the type). Each document's context is built by the
inventory backend; values are plain (`toFixed(2)` money, ISO dates, **no
currency symbol** — write `₹ {grand_total}` in the template).

**Image tags (every inventory document)**

| Tag | Value |
| --- | --- |
| `{header_image}` | The template's uploaded Header Image (see §3) — works in every flat template. |
| `{shop_logo}` | Business (tenant) logo `Tenant.logoUrl`, added by render-by-type: an `<img>` in text, the URL inside an attribute (`<img src="{shop_logo}">`), nothing when unset. Guard sized markup with `{{#if shop_logo}}…{{/if}}`. |

#### `inventory_invoice` — Sales "Template Invoice"

**Endpoint (inventory):** `GET /sales/:id/invoice-pdf`. **Context builder:**
inventory-mono-repo `apps/backend/src/modules/sale/sale.service.ts`
`renderInvoicePdf`. **Seeded example:** global "Sample Inventory Sales Invoice"
(`prisma/seed-print-templates.ts`) uses every tag below; it is mapped to a
tenant's slot only when the tenant has none yet.

| Tags | Value |
| --- | --- |
| `{invoice_number}` / `{invoice_date}` | Sale reference / date (`YYYY-MM-DD`). |
| `{customer_name}` / `{customer_phone}` / `{customer_email}` / `{customer_address}` / `{customer_gst}` | Sale customer; blank when missing. |
| `{business_name}` / `{business_address}` / `{business_phone}` / `{business_email}` | Inventory Settings (name falls back to the branch name). |
| `{business_gst}` | Sale GSTIN. |
| `{subtotal}` / `{order_discount}` / `{total_tax}` / `{shipping}` / `{roundoff}` / `{grand_total}` / `{paid}` / `{balance}` / `{payment_status}` / `{note}` | Sale totals / note. |
| `{client_age}` | Legacy age: `16 Year`, `3 Year 2 Month` (months up to 5 years), `10 Day`; from the customer DOB, else the stored age; blank when unknown. |
| `{client_gender}` | `M` / `F`, `-` for Other, `--` when blank. |
| `{referral_name}` | Sale referral (doctor) name. |
| `{warehouse_name}` | The sale's branch (warehouse) name. |
| `{product_discount}` | Σ line discounts. |
| `{quantity_total}` | Σ line quantities (plain number, `40`, `1.5`). |
| `{grand_total_amount}` | Taxable amount + line (product) tax — legacy "TOTAL AMOUNT". |
| `{text_total_amount}` | Grand total in words, Indian system: `One Thousand One Hundred and Five and Fifty Paise Only`. |
| `{tax_statement}` | `GST: 762.71*9%+9% =68.64SGST+68.64CGST …` — one clause per CGST/SGST rate; blank without tax. |

**Section tags**

- `{{#each items}}` — `{no}`, `{product_name}`, `{product_code}`, `{hsn_code}`,
  `{pack_size}`, `{quantity}`, `{unit}`, `{unit_price}` (MRP), `{discount}`
  (line discount amount), `{tax_rate}`, `{tax_amount}`, `{item_cgst}`,
  `{item_sgst}` (blank when zero), `{subtotal}`, `{serial_no}` (batch),
  `{expiry}` (`YYYY-MM-DD`).
- `{{#each tax_items}}` — one row per GST bucket in first-seen order
  (`9% CGST`, `9% SGST`, `18% IGST` …): `{tax_gst_name}`, `{tax_gst_tax}`.

#### Other inventory documents — legacy tags

The legacy tags are also added wherever the document has the data:

| Document (type) | Legacy tags |
| --- | --- |
| Delivery note (`inventory_delivery`) | `{client_age}`, `{client_gender}`, `{referral_name}` (from the sale), `{warehouse_name}`, `{quantity_total}` |
| Transfer (`inventory_transfer`) | `{quantity_total}`, `{text_total_amount}`; row `{pack_size}` |
| Requisition (`inventory_requisition`) | `{client_age}`, `{client_gender}` (requisition customer), `{quantity_total}`, `{grand_total_amount}`, `{text_total_amount}` |

#### Legacy ezHealthTrack tag map

Old pharmacy-invoice tags whose value already existed keep the NEW name (no
duplicate tags). Rewrite old templates with:

| Old | New | Old | New |
| --- | --- | --- | --- |
| `{client_name}` | `{customer_name}` | `{item_name}` | `{product_name}` |
| `{client_address}` | `{customer_address}` | `{item_number}` | `{no}` |
| `{client_phone}` | `{customer_phone}` | `{item_quantity}` | `{quantity}` |
| `{client_email}` | `{customer_email}` | `{item_unit_price}` | `{unit_price}` |
| `{shop_address}` | `{business_address}` | `{item_sub_total}` | row `{subtotal}` |
| `{shop_phone}` | `{business_phone}` | `{item_discount}` | row `{discount}` |
| `{shop_email}` | `{business_email}` | `{total_order_amount}` | `{subtotal}` |
| `{title}` | `{business_name}` | `{roundoff_amount}` | `{roundoff}` |
| `{order_date}` | `{invoice_date}` | `{total_amount}` | `{grand_total}` |
| `{order_id}` | `{invoice_number}` | `{paid_amount}` | `{paid}` |
| | | `{balance_amount}` | `{balance}` |

Legacy `{discount}` (the discount as typed, e.g. `2%`) has no new tag —
`{discount}` already prints the line discount amount.

**Rules:** the legacy `<tr id="item_section">` / `<tr id="tax_section">` row
markers are **not** supported — use the two `{{#each}}` loops. Row tags only
resolve inside their loop.

---

### 5.5 Patient consent form

#### `consent_form` — "Patient Consent Form"

**Where:** Registration › Patients › a patient › **Consent** tab › **Add Form**
(a consent form written in the app from a Business Admin › Templates › Consent
Forms template), then Print / Save & Print on that row. Uploaded signed copies
("Upload Form") are not printed through a template.
**Endpoint:** `POST /patients/:patientId/documents/:id/print {templateId?}` —
omit `templateId` for the Configuration default of the "Patient Consent Form"
slot. **Context builder:** `src/modules/patient/utils/consent-form.util.ts`
`buildConsentPrintVariables`. Legacy: ezHealthTrack
`ConsentFormController::actionGenerateConsentForm`.

The same flat map is passed to both engines: `{tag}` in a flat template,
`{$tag}` in a Latte one (use `{$certificate_data|noescape}` there).

| Tag | Value |
| --- | --- |
| `{certificate_data}` | The consent form body as saved (rich text — printed as HTML, not escaped; it is sanitized when saved). Legacy tag name. |
| `{document_name}` | The form's Document Name. |
| `{valid_upto}` | Its Valid Upto date (tenant date format); blank when none. |
| `{consent_date}` | The date the form was added (tenant date format). |
| `{branch_name}` | The patient's registration branch. |
| `{patient_name}` | First + middle + last name. |
| `{patient_salutation}` / `{client_salutation}` | `Mr.` / `Mrs.` / `Ms.` / `Dr.` / `Prof.`, blank when unset. |
| `{patient_age}` | Same rule as every other print (`36 Years`, `6 Months`, `10 Days`). |
| `{patient_gender}` / `{patient_um_id}` / `{patient_mobile}` / `{patient_email}` / `{patient_blood_group}` / `{patient_address1}` | As on the order documents. |
| `{patient_dob}` | Date of birth (tenant date format); blank when unknown. |

**Consent form TEXT templates** (Business Admin › Templates › Consent Forms,
`/consent-form-templates`) are not print templates: they hold the body only,
with the legacy placeholders `{display_name}`, `{age}`, `{gender}`, `{date}`
(today), filled in by `GET /patients/:patientId/documents/consent-templates/:templateId/prefill`
when staff start a patient's form. The print layout (header, logo, signature
lines) belongs in the `consent_form` print template around `{certificate_data}`.

---

## 6. Full supported type list

The `type` string must be one of `PDF_REPORT_TEMPLATE_TYPES`
(`pdf-report-template/constants/pdf-report-template-types.constant.ts`). The
record-bound Print buttons currently use only the subset documented above:
`order_print`, `bill_print`, `accounts_biling`, `trf_print`,
`lab_quotation_print`, `order_barcode_print`, `lab_report`, `lab_panel`,
`lab_all_report`, `order_label_print`, `multiple_order_label_print`,
`consent_form`.

Many other types exist in the catalogue (patient cards, OPD
visit-note prints, radiology reports, blood-bank labels, pharmacy invoices, etc.)
but their context builders are not yet wired to a print endpoint. When one is
added, document its tags here in the same format: **endpoint → working example →
flat tags → section tags → rules**.

---

### Where the tags come from (for maintainers)

| Types | Context builder |
| --- | --- |
| `order_*`, `bill_print`, `accounts_biling`, `trf_print`, `lab_quotation_print` | `src/modules/order/order.service.ts` (`buildOrderPrintContext` … `buildOrderBarcodeContext`, ~L2224–2439) |
| `lab_report`, `lab_panel` | `src/modules/lab-report/lab-report.service.ts` `buildPrintContext` (L2441) |
| `lab_all_report` | `src/modules/lab-report/lab-report.service.ts` `buildAllReportsContext` (L2762) |
| `order_label_print`, `multiple_order_label_print` | `src/modules/accession/accession-sample.service.ts` `buildLabelVariables` (L1311) |
| `consent_form` | `src/modules/patient/utils/consent-form.util.ts` `buildConsentPrintVariables` (via `PatientConsentFormService.print`) |
| `inventory_invoice`, `inventory_delivery`, `inventory_transfer`, `inventory_requisition` | inventory-mono-repo `SaleService.renderInvoicePdf`, `DeliveryService.renderDeliveryPdf`, `TransferService`/`RequisitionService` render methods (legacy tags: `apps/backend/src/common/utils/legacy-doc-tags.util.ts`); `{shop_logo}` from `PdfReportTemplateService.withTenantBranding` |
| Rendering engine & `meta` | `src/modules/pdf-report-template/` (`template-render.service.ts`, `pdf-document.util.ts`, `constants/pdf-template-meta.constant.ts`) |
