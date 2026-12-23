/*
 * Quotation Maker configuration
 *
 * endpoint: your Google Apps Script Web app URL (ends with /exec).
 *           Leave empty to use local demo mode (data stays in this browser).
 * qrImage:  default payment QR image shown on the client payment page
 *           (after the client clicks "Pay via QR"). Upload a different QR
 *           in the Company tab to replace it.
 */
window.QM_CONFIG = {
  endpoint: 'https://script.google.com/macros/s/AKfycbyEGahyKflSVP23EtYnWvP-QMEhutR4ecNniRPnHDlbfwSl-bxE1KykWXZ5MymF0gU/exec',
  qrImage: 'assets/payment-qr.jpg'
};
