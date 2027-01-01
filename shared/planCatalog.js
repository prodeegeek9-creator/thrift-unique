// The plan catalogue as migrations 0056, 0058 and 0062 seed it.
//
// The live one is in the database and edited in the admin console (Plans).
// This copy is only what the Worker and the dashboard use until they have
// read it, or if they can't: worker/lib/plans.js and src/lib/features.js.
// Changing a price or a feature here changes nothing for a store.
export const DEFAULT_CATALOG = {
  plans: [
    {"id": "connect", "name": "Connect", "rank": 10, "price": null, "limits": {"websites": 1}, "on_sale": false, "summary": "For businesses that already have a website.", "features": ["catalog_sync"], "highlights": ["WhatsApp listing bot", "Checkout and payment links", "Your own website kept up to date"], "coming_soon": null, "commission_pct": 8.0, "commission_negotiable": false},
    {"id": "starter", "name": "Starter", "rank": 20, "price": 10000.0, "limits": {}, "on_sale": true, "summary": "Listings shared to your WhatsApp Status and your own store page.", "features": [], "highlights": ["WhatsApp listing bot", "WhatsApp Status posting", "Your own store page", "Checkout and payment links"], "coming_soon": null, "commission_pct": 8.0, "commission_negotiable": false},
    {"id": "storefront", "name": "Storefront", "rank": 30, "price": null, "limits": {}, "on_sale": false, "summary": "For businesses without a website: your own store page, run from WhatsApp.", "features": [], "highlights": ["WhatsApp listing bot", "WhatsApp Status posting", "Your own store page", "Checkout and payment links"], "coming_soon": null, "commission_pct": 8.0, "commission_negotiable": false},
    {"id": "growth", "name": "Growth", "rank": 40, "price": 25000.0, "limits": {}, "on_sale": true, "summary": "Adds buyer protection, your buyer list and dispute handling.", "features": ["contacts", "disputes", "escrow", "photo_review", "publish_facebook", "publish_instagram", "whatsapp_checkout"], "highlights": ["Everything in Starter", "Buyer protection (payment held until the buyer confirms)", "Checkout inside WhatsApp: a cart and one payment link", "Your buyer list", "Dispute handling", "AI photo checks on items people bring you"], "coming_soon": "Instagram and Facebook posting", "commission_pct": 7.0, "commission_negotiable": false},
    {"id": "business", "name": "Business", "rank": 50, "price": 75000.0, "limits": {}, "on_sale": true, "summary": "Adds sales analytics, staff logins and priority support.", "features": ["ai_match", "analytics", "catalog_sync", "contacts", "disputes", "escrow", "photo_review", "priority_support", "publish_facebook", "publish_instagram", "publish_tiktok", "team", "whatsapp_checkout"], "highlights": ["Everything in Growth", "Sales analytics", "Staff accounts", "Priority support", "Your own website kept up to date"], "coming_soon": "TikTok posting", "commission_pct": 7.0, "commission_negotiable": true},
  ],
  features: [
    {"key": "contacts", "name": "Buyer list", "status": "live", "sort_order": 10},
    {"key": "disputes", "name": "Dispute handling", "status": "live", "sort_order": 20},
    {"key": "escrow", "name": "Buyer protection", "status": "live", "sort_order": 30},
    {"key": "ai_listing", "name": "AI listings on WhatsApp", "status": "live", "sort_order": 35},
    {"key": "whatsapp_checkout", "name": "Checkout inside WhatsApp", "status": "live", "sort_order": 40},
    {"key": "photo_review", "name": "AI photo checks", "status": "live", "sort_order": 50},
    {"key": "analytics", "name": "Sales analytics", "status": "live", "sort_order": 60},
    {"key": "team", "name": "Staff accounts", "status": "live", "sort_order": 70},
    {"key": "priority_support", "name": "Priority support", "status": "live", "sort_order": 80},
    {"key": "publish_instagram", "name": "Instagram posting", "status": "soon", "sort_order": 90},
    {"key": "publish_facebook", "name": "Facebook posting", "status": "soon", "sort_order": 100},
    {"key": "publish_tiktok", "name": "TikTok posting", "status": "soon", "sort_order": 110},
    {"key": "catalog_sync", "name": "Website connection", "status": "live", "sort_order": 120},
    {"key": "ai_match", "name": "Stock matching", "status": "soon", "sort_order": 130},
  ],
  meters: [
    {"key": "active_listings", "kind": "level", "name": "Live listings", "status": "live", "sort_order": 10},
    {"key": "team_members", "kind": "level", "name": "Team members", "status": "live", "sort_order": 20},
    {"key": "ai_listings", "kind": "monthly", "name": "AI listings", "status": "live", "sort_order": 30},
    {"key": "ai_images", "kind": "monthly", "name": "AI images", "status": "soon", "sort_order": 40},
    {"key": "assistant_replies", "kind": "monthly", "name": "Assistant replies", "status": "soon", "sort_order": 50},
    {"key": "websites", "kind": "level", "name": "Connected websites", "status": "live", "sort_order": 60},
    {"key": "social_accounts", "kind": "level", "name": "Social accounts", "status": "soon", "sort_order": 70},
  ],
  addons: [
    {"id": "analytics", "name": "Advanced Analytics", "price": null, "active": true, "limits": {}, "features": ["analytics"], "sort_order": 10, "description": "Sales over time and which channel they came from."},
    {"id": "team", "name": "Additional Team Members", "price": null, "active": true, "limits": {"team_members": 1}, "features": ["team"], "sort_order": 20, "description": "Staff logins. Each unit adds one person to the plan's allowance."},
    {"id": "websites", "name": "Additional Website Connections", "price": null, "active": true, "limits": {"websites": 1}, "features": ["catalog_sync"], "sort_order": 30, "description": "Connect your own website. Each unit adds one to the plan's allowance."},
  ],
};

// Questions both sides ask of a catalogue. Plans are in order, smallest first.
export const planById = (catalog, id) => catalog.plans.find((p) => p.id === id) ?? null;

// The smallest plan on sale that includes a feature: what an upsell points at.
export const planForFeature = (catalog, flag) =>
  catalog.plans.find((p) => p.on_sale && p.features.includes(flag)) ?? null;

export const isCatalog = (c) => Array.isArray(c?.plans) && c.plans.length > 0 && Array.isArray(c.features);
