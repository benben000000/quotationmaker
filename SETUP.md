# Quotation Maker — Setup

The site is a static website (HTML, CSS, JS). It needs one Google Sheet with an Apps Script Web app as its backend.

## 1. Google Sheet + Apps Script

1. Create a new Google Sheet (for example, "Quotations 2026").
2. Open **Extensions → Apps Script**.
3. Delete the sample code. Paste the contents of `apps-script/Code.gs` (or click **Copy Apps Script code** in the site's Company tab).
4. Change `ADMIN_KEY` in the script to your own private password. Keep it secret.
5. Click **Save**.
6. Click **Deploy → New deployment**. Select type **Web app**.
   - Execute as: **Me**
   - Who has access: **Anyone** (clients must open it without a Google login)
7. Click **Deploy** and approve the permissions. Copy the **Web app URL** (it ends with `/exec`).

The script creates two tabs on first use: **Quotations** and **Settings**.

If you change the script later: **Deploy → Manage deployments → Edit → New version → Deploy**. A deployment with old code will not have the payment check actions.

The script uses `MailApp` to send the payment notice to your Gmail. After you add the new script, approve the Gmail permission when Google asks.

## 2. Connect the site

1. `config.js` holds your Web app URL and the default payment QR image:

   ```js
   window.QM_CONFIG = {
     endpoint: 'https://script.google.com/macros/s/XXXX/exec',
     qrImage: 'assets/payment-qr.jpg'
   };
   ```

2. Open the site and go to **Company**.
3. Enter the same admin key and click **Save key**. The top bar shows **Google Sheet · Connected**.
4. Set your company name, upload your logo (optional), upload a custom QR (optional), then click **Save profile**.
   If no QR is uploaded, the site uses `qrImage` from `config.js` (your MariBank InstaPay QR in `assets/payment-qr.jpg`).

## 3. Host the site

Client links use the address where the site is hosted. Put `index.html`, `styles.css`, `store.js`, `app.js`, `config.js` and the `assets` folder on any static host (Netlify, Cloudflare Pages, GitHub Pages) and share that address.

Test locally:

```
python -m http.server 8080
```

Then open `http://localhost:8080`.

## How the payment works (no bank API)

A QR code cannot tell the site that money arrived. No bank or e-wallet tells your site about a payment unless you use their API or webhook. So the payment check is manual, and the site emails you when a client submits a payment:

1. **Client opens the link**: sees the quotation only. The QR code is not on the quotation.
2. **Pay via QR**: the client clicks **Pay via QR**. A popup opens with your QR code and the amount to send. The client pays with a banking app, then clicks **I have paid — upload receipt**.
3. **Client uploads the receipt**: enters Name, Email, Payment reference number (from the receipt), and attaches a screenshot of the payment receipt.
4. **Sheet row**: status becomes **Awaiting check**. Name, email, reference number, timestamp and a compressed copy of the receipt image are saved.
5. **Gmail notice**: the script sends an email to your Gmail (the Google account that owns the script) with the client details and the receipt image attached. To send it to a different address, set `NOTIFY_EMAIL` in the script. This email only says the client submitted a payment. It does not prove the money arrived.
6. **Client email**: the script also emails the client at the address they entered. It says that the receipt was received, shows the amount and reference number, and says the payment is still being checked.
7. **You check**: open your MariBank app and match the reference number and amount.
8. **You mark it paid**: in the dashboard, open the quotation and click **Mark as paid**. Status becomes **Paid**, and `paidAt` is saved. The script sends the client a follow-up email that says the payment is confirmed.
9. **You mark it complete**: when the order is done, click **Mark as complete**. Status becomes **Completed**, `completedAt` is saved, and the script sends the client an email that says the order is complete.

Automatic detection needs a payment API (a payment gateway such as PayMongo, Xendit or Maya). Without one, a person must confirm the payment in the bank app.

Dashboard totals use paid quotations only:
- **Paid this month** and **All-time paid**
- **Awaiting verification** (client confirmed, payment not checked yet)
- **Open links** (sent, not confirmed yet)
- **Monthly paid totals** table, grouped by the month you marked the payment paid.

You can undo a mistake with **Mark as unpaid** or **Mark as not complete**. **Mark as unpaid** also clears the complete mark. You can only mark an order complete after its payment is marked as paid.

## How the link works

- **New quotation**: enter the client, items/services, optional categories and prices. The live preview shows the black-and-white quotation.
- **Generate client link**: creates a record in the sheet and gives a unique link (`...?q=<id>`).
- **Client page**: shows the quotation and a **Pay via QR** button. The button opens a popup with your QR code and the amount. After payment, the client goes to the receipt upload form.
- **30-minute timer**: starts when the client first opens the link, not before. The server stops confirmations after it expires.
- **Expired link**: the client sees a short message. In the dashboard, open the quotation and click **Renew link** to reset the timer and copy the link again.

## Sheet columns (Quotations)

| Column | Meaning |
| --- | --- |
| id | Unique link id |
| quoteNo | Quotation number |
| date | Quotation date |
| createdAt | When the link was generated |
| client | "Prepared for" name |
| currency | Currency symbol |
| total | Total amount |
| items | Items JSON (categories, names, prices) |
| openedAt | First time the client opened the link |
| expiresAt | openedAt + 30 minutes |
| status | Not opened / Opened / Expired / Awaiting check / Paid / Completed |
| confirmName | Client name on confirmation |
| confirmEmail | Client email on confirmation |
| confirmedAt | Confirmation timestamp |
| paymentRef | Payment reference number from the client's receipt |
| receiptImage | Compressed payment receipt screenshot (data URL) |
| paidAt | When you marked the payment as paid |
| completedAt | When you marked the order as complete |

If an older sheet already exists with fewer columns, the script moves the data to the new columns on the first request. Extra manual columns in the Quotations tab are removed by that move.

Tip: filter the **Status** column by **Paid** to see closed transactions.
