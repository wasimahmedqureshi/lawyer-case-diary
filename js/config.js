// ============================================================
//  SUBSCRIPTION & PAYMENT SETTINGS  –  edit this file only
// ============================================================

export const TRIAL_DAYS = 180;  // free trial length = 6 months (also set in firestore.rules → hasAccess())

// Safety: log the user out automatically after this many minutes without any activity.
// Useful on shared / office computers. Set to 0 to switch it off.
export const INACTIVITY_MINUTES = 30;

// Upload rule: a PDF may be at most this many KB for EVERY page (e.g. 5 pages = up to 500 KB).
export const PDF_MAX_KB_PER_PAGE = 100;

// Link shown to users whose PDF is too big (opens in a new tab). Must start with https://
export const COMPRESS_PDF_URL = "https://bigpdf.11zon.com/en/compress-pdf/compress-pdf-to-200kb.php";

// Payment switch: false = payment / UPI / checkout is OFF (plans show "Coming soon").
// Set to true (and fill in PAYMENT below) when you are ready to accept payments.
export const PAYMENTS_ENABLED = false;

// Features shown on every plan card
export const FEATURES = [
  "Unlimited cases & clients",
  "Document upload for every case",
  "Date-wise hearing report (PDF)",
  "Auto case numbers",
  "Works on mobile, tablet & computer"
];

// Prices are in INR. Change them freely.
export const PLANS = [
  { id: "monthly", name: "Monthly", price: 199,  days: 30,  period: "month", tag: "",                      best: false },
  { id: "yearly",  name: "Yearly",  price: 1499, days: 365, period: "year",  tag: "Best value · Save 37%", best: true  }
];

// Where customers send money. Subscriptions are activated after you verify the payment.
export const PAYMENT = {
  upiId: "yourupiid@bank",          // ← put your real UPI ID here
  payeeName: "Your Name",            // ← name shown in the UPI app
  paymentLink: "",                   // optional: Razorpay / Cashfree / PhonePe payment-link URL
  supportWhatsApp: "",               // optional: e.g. "919876543210" (country code + number, no +)
  supportEmail: ""                   // optional
};
