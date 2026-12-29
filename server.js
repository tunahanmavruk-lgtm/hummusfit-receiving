const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const QRCode = require("qrcode");
const { freshReceivingPath, currentReceivingEntry } = require('./receiving-entry');
const { countKeys } = require("./receiving-counts");
const { buildReceivingPolicy, receiptCountKey } = require("./receiving-policy");
const { reconciliationStatus, warehouseReviewLines, POS_STORES } = require("./reconciliation-status");
const { cleanExtraLines, verifyExtraLines } = require("./receiving-extra-evidence");
const { retryRetailLines, mergeRetailPostings } = require("./retail-conversion-retry");
const { verifiedCorrection, mergeVerifiedCorrection, readCorrectionProof } = require("./verified-correction");
const { CASES: MANUAL_RETAIL_CASES, verifiedManualRetail, mergeManualRetail } = require('./verified-manual-retail');
const { RELEASE: AUTOMATION_RELEASE, queueReport, retryReport, createReconciliationWorker } = require('./automatic-reconciliation');
const { orderIds, canonicalOrder, submissionIdentity, findSubmission, createSubmissionLock } = require('./receipt-submission');
const withSubmissionLock = createSubmissionLock();
const { verifiedDelivery, requireVerifiedExtras } = require('./structured-receipt');
const { createRouteBoardReadCache } = require('./route-board-read-cache');
const { routeBoardFetch, ROUTE_BOARD_URL } = require('./route-board-fetch');
const FOOD_SHIPMENT_VERSION = 'verified-food-shipment-v1';
const receivingShipmentHeaders = {'X-HF-Receiving-Food-Shipment':FOOD_SHIPMENT_VERSION};
const foodShipmentPilotArmed = process.env.FOOD_SHIPMENT_PILOT === 'Huntington';

function supportsFoodShipment(store, delivery) {
  if (delivery?.shopifyReviewPending) return false;
  if (delivery?.foodShipmentKey) return delivery.foodShipmentVersion===FOOD_SHIPMENT_VERSION &&
    Number.isFinite(Date.parse(delivery.shipmentVerifiedAt));
  return !foodShipmentPilotArmed || store!=='Huntington' || delivery?.foodShipmentVersion===FOOD_SHIPMENT_VERSION;
}

const app = express();
// Saved receipt drafts include catalog metadata; large deliveries exceed 100 KB.
app.use(express.json({ limit: '2mb' }));
const PORT = process.env.PORT || 3000;
const HF_LOGISTICS_HANDOFF_SECRET = process.env.HF_LOGISTICS_HANDOFF_SECRET || "";
const STORE_TRACKING_SECRET = process.env.STORE_TRACKING_SECRET || "";
const HF_LOGISTICS_COOKIE = "hf_logistics_access";

function decodeBase64Url(value) {
  return Buffer.from(String(value || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function parseCookies(req) {
  return String(req.get("cookie") || "").split(";").reduce((cookies, part) => {
    const separator = part.indexOf("=");
    if (separator < 0) return cookies;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
    return cookies;
  }, {});
}

function verifyLogisticsToken(token, requiredScope) {
  if (!HF_LOGISTICS_HANDOFF_SECRET || typeof token !== "string") return null;
  const separator = token.lastIndexOf(".");
  if (separator < 1) return null;
  const payloadPart = token.slice(0, separator);
  const signaturePart = token.slice(separator + 1);
  const expected = crypto.createHmac("sha256", HF_LOGISTICS_HANDOFF_SECRET).update(payloadPart).digest();
  const supplied = decodeBase64Url(signaturePart);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const payload = JSON.parse(decodeBase64Url(payloadPart).toString("utf8"));
    if (!payload.sub || !Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    if (!Array.isArray(payload.scope) || !payload.scope.includes(requiredScope)) return null;
    return payload;
  } catch (error) {
    return null;
  }
}

function reportsManager(req) {
  const authorization = String(req.get("authorization") || "");
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  return verifyLogisticsToken(bearer || parseCookies(req)[HF_LOGISTICS_COOKIE], "reports.manage");
}

function requireReportsManager(req, res, next) {
  if (!HF_LOGISTICS_HANDOFF_SECRET) return res.status(503).json({ error: "Secure HF Logistics access is not configured" });
  const identity = reportsManager(req);
  if (!identity || !["owner", "administrator", "manager"].includes(identity.role)) {
    return res.status(401).json({ error: "Open report administration from HF Logistics" });
  }
  req.hfLogisticsIdentity = identity;
  next();
}

function signStoreToken(store) {
  if (!STORE_TRACKING_SECRET) return null;
  const payloadPart = Buffer.from(JSON.stringify({ v: 1, scope: "receiving.store", store }), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", STORE_TRACKING_SECRET).update(payloadPart).digest("base64url");
  return `${payloadPart}.${signature}`;
}

function verifyStoreToken(token, expectedStore) {
  if (!STORE_TRACKING_SECRET || typeof token !== "string") return null;
  const separator = token.lastIndexOf(".");
  if (separator < 1) return null;
  const payloadPart = token.slice(0, separator);
  const supplied = Buffer.from(token.slice(separator + 1), "base64url");
  const expected = crypto.createHmac("sha256", STORE_TRACKING_SECRET).update(payloadPart).digest();
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    if (payload.v !== 1 || payload.scope !== "receiving.store" || payload.store !== expectedStore) return null;
    return payload;
  } catch {
    return null;
  }
}

function requireStoreAccess(req, res, next) {
  const store = req.params.store || req.body?.store;
  const access = String(req.query.access || req.body?.access || "");
  if (!ALL_STORES.includes(store)) return res.status(404).json({ error: "Unknown store" });
  if (!verifyStoreToken(access, store)) {
    return res.status(403).json({ error: "This store receiving link is invalid. Ask Hummus Fit for a new QR code." });
  }
  next();
}

function signVehicleTrackingToken(store, imei) {
  if (!STORE_TRACKING_SECRET) return null;
  const payloadPart = Buffer.from(JSON.stringify({
    v: 1, scope: "store.vehicle.track", store, imei,
    exp: Math.floor(Date.now() / 1000) + (12 * 60 * 60),
  }), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", STORE_TRACKING_SECRET).update(payloadPart).digest("base64url");
  return `${payloadPart}.${signature}`;
}

function safeReturnPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : "/reports";
}

app.get("/auth/hf-logistics", (req, res) => {
  const token = String(req.query.token || "");
  const identity = verifyLogisticsToken(token, "reports.manage");
  if (!HF_LOGISTICS_HANDOFF_SECRET) return res.status(503).send("Secure HF Logistics access is not configured.");
  if (!identity || !["owner", "administrator", "manager"].includes(identity.role)) {
    return res.status(403).send("This HF Logistics management link is invalid or expired.");
  }
  res.cookie(HF_LOGISTICS_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  });
  res.redirect(302, safeReturnPath(req.query.returnTo));
});

app.get("/api/admin-session", (req, res) => {
  const identity = reportsManager(req);
  res.json({ canManageReports: Boolean(identity && ["owner", "administrator", "manager"].includes(identity.role)) });
});

// Route Board remains the authority for picked quantities and Shopify
// inventory. Receiving reads the pick summary and, after a store confirms
// physical cases, sends a short-lived signed receipt to the isolated POS
// conversion endpoint. This service never holds Shopify credentials.
const readRouteBoard = createRouteBoardReadCache(routeBoardFetch);

// Pulled directly from Route Board's real local store list, so this
// never drifts out of sync with the actual stops. If a store shouldn't
// get a QR code, just remove it here.
const STORES = [
  "Lindenhurst", "Lynbrook", "Island Park", "Bellmore", "Islip",
  "Farmingdale", "Deer Park", "Woodbury", "Huntington", "Ozone Park",
  "Hicksville", "Total Nutrition Syosset", "Selden", "Miller Place", "Lake Grove", "Holbrook", "Ronkonkoma",
];

// The B2B / out-of-state customer list — same idea as STORES above,
// just for the accounts on Route Board's Out of State board instead
// of the local daily routes. The receiving-check flow underneath
// (picked-summary, scanning, reports) already works identically for
// these — it was never actually local-store-specific — this list is
// the only real gap that kept them from getting their own QR codes.
const OUT_OF_STATE_STORES = [
  "Harrison", "Brookfield", "Fishkill", "Carmel", "Yorktown", "Nourish'd", "Rochelle",
  "PWRBLD Philadelphia", "Ares Philadelphia", "Ares Hamilton",
  "Wyomissing", "Bethlehem", "Meriden", "Orange", "Shelton", "Fairfield",
  "New Castle", "Ares Sewell", "King of Gains", "Ares Mt Laurel",
  "PWRBLD KOP", "Powerhouse East Norriton", "PWRBLD Warrington",
];
const ALL_STORES = STORES.concat(OUT_OF_STATE_STORES);

// Railway containers are replaced on deploy. Keep the receiving audit trail
// on the mounted volume when present, with a local-file fallback for tests.
const DATA_FILE = path.join(fs.existsSync("/data") ? "/data" : __dirname, "reports.json");
function loadReports() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e; // Never turn an unreadable audit trail into an empty file.
  }
}
function saveReports(reports) {
  const temporary = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(reports, null, 2));
  fs.renameSync(temporary, DATA_FILE);
}

app.get("/api/stores", requireReportsManager, (req, res) => {
  res.json({ stores: STORES, outOfStateStores: OUT_OF_STATE_STORES });
});

// Generates a permanent QR code for the store. The QR intentionally points
// at the stable store URL instead of embedding a signature. On first open,
// /receiving/:store upgrades it to a currently signed URL. That keeps every
// printed code working if the signing secret changes while the signed URL
// still scopes all API calls to exactly one store.
app.get("/api/qr/:store", requireReportsManager, async (req, res) => {
  const store = req.params.store;
  if (!ALL_STORES.includes(store)) return res.status(404).send("Unknown store");
  if (!STORE_TRACKING_SECRET) return res.status(503).send("Secure store QR access is not configured");
  const targetUrl = `${req.protocol}://${req.get("host")}/receiving/${encodeURIComponent(store)}`;
  try {
    const buffer = await QRCode.toBuffer(targetUrl, { width: 500, margin: 2 });
    res.set("Content-Type", "image/png");
    res.send(buffer);
  } catch (err) {
    res.status(500).send("Could not generate QR code: " + err.message);
  }
});

// Pulls real "what was actually picked" data from Route Board — this
// is the ground truth the receiving employee's scans get checked
// against, not just the original order.
function validReviewDraftOrderId(value) {
  try {return typeof value==='string'&&canonicalOrder(value).length>0;}catch{return false;}
}
app.get("/api/expected/:store", requireStoreAccess, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const store = req.params.store;
  try {
    const draftToken = signReceivingReviewToken(store);
    const headers = draftToken ? {...receivingShipmentHeaders,
      'X-HF-Receiving-Review-Draft':'v1',Authorization:`Bearer ${draftToken}`} : receivingShipmentHeaders;
    const r = await readRouteBoard(`picked:${store}`, `${ROUTE_BOARD_URL}/api/picked-summary/${encodeURIComponent(store)}`, { headers }, 30000);
    const rawText = r.text;
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (parseErr) {
      if (r.status === 429) {
        res.set('Retry-After', '30');
        return res.status(503).json({ code: 'route_board_rate_limited', error: 'Delivery connection is busy. This page will retry automatically.' });
      }
      // Route Board sent back something that isn't JSON at all — most
      // likely means the request never reached our actual endpoint
      // (a 404/500 HTML page, a redirect, etc). Surface exactly what
      // came back instead of a generic parse error, so the real cause
      // is visible instead of having to guess at it.
      return res.status(502).json({
        error: "Route Board didn't return valid data for this store.",
        rawResponseStart: rawText.slice(0, 200),
        routeBoardStatus: r.status,
      });
    }
    if (!r.ok) return res.status(r.status).json(data);
    if (!supportsFoodShipment(store,data) && !(
      draftToken && data.shopifyReviewPending === true &&
      data.foodShipmentVersion===FOOD_SHIPMENT_VERSION &&
      /^[a-f0-9]{64}$/.test(data.foodShipmentKey||'') && !data.shipmentVerifiedAt &&
      data.stopName===store && validReviewDraftOrderId(data.orderId) &&
      Array.isArray(data.items)
    )) return res.status(503).json({
      code:'current_delivery_unavailable',error:'Receiving is waiting for the compatible shipping service.'
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: "Could not reach Route Board: " + err.message });
  }
});

app.get("/api/eta/:store", requireStoreAccess, async (req, res) => {
  const store = req.params.store;
  try {
    const upstream = await readRouteBoard(`eta:${store}`, `${ROUTE_BOARD_URL}/api/store-eta/${encodeURIComponent(store)}`, {}, 60000);
    const data = JSON.parse(upstream.text);
    if (!upstream.ok) return res.status(upstream.status).json({ error: data.error || "Delivery status unavailable" });
    const fleetTrackerUrl = data.fleetTrackerUrl;
    const vanImei = data.vanImei;
    delete data.fleetTrackerUrl;
    delete data.vanImei;
    if (data.started && data.trackingAvailable && fleetTrackerUrl && vanImei) {
      const trackingAccess = signVehicleTrackingToken(store, vanImei);
      if (trackingAccess) data.trackUrl = `${fleetTrackerUrl}/track.html?access=${encodeURIComponent(trackingAccess)}`;
    }
    res.set("Cache-Control", "private, no-store");
    res.json(data);
  } catch {
    res.status(502).json({ error: "Could not load delivery status" });
  }
});

// Called once the receiving employee finishes scanning everything —
// compares what they actually scanned against the expected picked
// quantities, builds the report, and saves it permanently.
function signReceivingReviewToken(store) {
  if (!HF_LOGISTICS_HANDOFF_SECRET || !POS_STORES.has(store)) return null;
  const payloadPart=Buffer.from(JSON.stringify({sub:'hummusfit-receiving',store,scope:['receiving.review.read'],
    exp:Math.floor(Date.now()/1000)+60})).toString('base64url');
  const signature=crypto.createHmac('sha256',HF_LOGISTICS_HANDOFF_SECRET).update(payloadPart).digest('base64url');
  return `${payloadPart}.${signature}`;
}
function signPosReceiptToken() {
  if (!HF_LOGISTICS_HANDOFF_SECRET) return null;
  const payloadPart = Buffer.from(JSON.stringify({
    sub: "hummusfit-receiving", scope: ["essentials.receive"],
    exp: Math.floor(Date.now() / 1000) + 60,
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", HF_LOGISTICS_HANDOFF_SECRET).update(payloadPart).digest("base64url");
  return `${payloadPart}.${signature}`;
}

// Identify an off-order physical barcode without changing inventory.
// Only an exact, unique catalog match can be displayed to store staff.
app.post("/api/lookup-received-barcode", requireStoreAccess, async (req, res) => {
  const store = String(req.body?.store || "");
  const code = String(req.body?.code || "").trim();
  if (!POS_STORES.has(store) || !/^[A-Za-z0-9_-]{5,60}$/.test(code)) {
    return res.status(400).json({ error: "A valid Hummus Fit store and barcode are required" });
  }
  const token = signPosReceiptToken();
  if (!token) return res.status(503).json({ error: "Secure barcode lookup is unavailable" });
  try {
    const response = await routeBoardFetch(`${ROUTE_BOARD_URL}/api/receiving-barcode-lookup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ store, code }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    return res.status(response.status).json(result);
  } catch {
    return res.status(502).json({ error: "Catalog barcode lookup is temporarily unavailable" });
  }
});

// Read-only recovery after a reload or a lost response. Never queues inventory.
app.get('/api/receiving-receipt/:store', requireStoreAccess, (req, res) => {
  if (!POS_STORES.has(req.params.store)) return res.status(404).json({error:'Not available'});
  res.set('Cache-Control', 'private, no-store');
  try {
    const ids = orderIds(req.query.orderId);
    const reports = loadReports().filter(r => r.store === req.params.store && !r.supersededBy &&
      String(r.orderId || '').split(',').some(id => ids.includes(id.trim())));
    if (!reports.length) return res.json({ok:true,report:null});
    if (reports.length !== 1 || canonicalOrder(reports[0].orderId) !== ids.join(',')) {
      return res.status(409).json({error:'An overlapping receipt already exists. Logistics must confirm the authoritative counts; do not submit again.'});
    }
    return res.json({ok:true,report:{...reports[0],inventoryReconciliation:reconciliationStatus(reports[0])}});
  } catch (e) { return res.status(400).json({error:e.message}); }
});

app.post("/api/submit-receiving-check", requireStoreAccess, async (req, res) => {
  try {
    if (/^(Isolated browser check|Local browser check(?: — not submitted)?|Local UI verification)$/i.test(String(req.body?.receivedBy||'').trim())) {
      return res.status(400).json({notSaved:true,code:'diagnostic_submission_blocked',error:'Diagnostic checks cannot create a store receiving receipt.'});
    }
    if (POS_STORES.has(req.body.store)) return await withSubmissionLock(req.body.store, () => submitReceipt(req, res));
    return await submitReceipt(req, res);
  } catch (e) {
    console.error('[receiving-submit]', e.message);
    // The client retains the immutable submission and safely checks/retries it.
    if (!res.headersSent) res.status(500).json({error:'Receipt confirmation could not be returned. Keep your saved draft and retry safely.'});
  }
});

async function submitReceipt(req, res) {
  let { store, orderId, orderName, pickedBy, receivedBy, expectedItems, scannedCounts, extraScans, extraDetails } = req.body;
  if (!store || !expectedItems || !scannedCounts) {
    return res.status(400).json({ error: "store, expectedItems, and scannedCounts are required" });
  }
  let identity, delivery;
  if (POS_STORES.has(store)) {
    try { identity = submissionIdentity(req.body); }
    catch (e) { return res.status(400).json({error:e.message,notSaved:true}); }
    const previous = findSubmission(loadReports(), store, identity);
    if (previous) {
      if (previous.conflict) return res.status(409).json({code:'receipt_conflict',
        error:'A receipt already exists with different or overlapping counts. Your draft is preserved. Contact logistics; no additional inventory correction was started.',
        reportId:previous.report?.id});
      return res.json({ok:true,replayed:true,report:{...previous.report,inventoryReconciliation:reconciliationStatus(previous.report)}});
    }
    try {
      const upstream = await routeBoardFetch(`${ROUTE_BOARD_URL}/api/picked-summary/${encodeURIComponent(store)}`, {
        headers:receivingShipmentHeaders,signal:AbortSignal.timeout(10000)
      });
      if (!upstream.ok) throw new Error('Delivery verification unavailable');
      delivery = await upstream.json();
      if (!supportsFoodShipment(store,delivery)) throw new Error('Compatible shipping service required');
    } catch {
      return res.status(400).json({notSaved:true,error:'Delivery verification is temporarily unavailable. Your draft is preserved; try again when logistics is available.'});
    }
    try {
      delivery = verifiedDelivery(req.body, delivery);
      expectedItems = delivery.items;
      orderId = delivery.orderId;
      orderName = delivery.orderName;
      pickedBy = delivery.pickedBy;
    } catch(e) { return res.status(400).json({notSaved:true,code:"delivery_details_changed",error:e.message}); }
  }

  let countKeyMap;
  try { countKeyMap = countKeys(expectedItems); }
  catch (e) { return res.status(400).json({error:e.message,notSaved:true}); }
  const hasSharedCountKeys=expectedItems.some(item=>countKeyMap.get(item)!==(item.sku||item.title));
  if(hasSharedCountKeys && expectedItems.some(item=>
    Object.hasOwn(scannedCounts,item.sku||item.title)&&countKeyMap.get(item)!==(item.sku||item.title))) {
    return res.status(400).json({error:'Reopen Receiving and recount the rows with shared product codes.',notSaved:true,code:'delivery_details_changed'});
  }
  let totalExpected = 0;
  let totalDiscrepant = 0;
  const itemResults = expectedItems.map((item) => {
    const countKey = countKeyMap.get(item);
    const scannedQty = Object.hasOwn(scannedCounts,countKey) ? scannedCounts[countKey] : 0;
    const diff = scannedQty - item.pickedQty; // negative = short, positive = extra
    const orderedQty = Number.isSafeInteger(Number(item.expectedQty)) && Number(item.expectedQty) >= 0
      ? Number(item.expectedQty) : null;
    const orderDiff = orderedQty === null ? null : scannedQty - orderedQty;
    const receivingPolicy = buildReceivingPolicy(item);
    totalExpected += item.pickedQty;
    totalDiscrepant += POS_STORES.has(store) && orderDiff !== null
      ? Math.max(Math.abs(diff), Math.abs(orderDiff)) : Math.abs(diff);
    return {
      title: item.title,
      sku: item.sku || "",
      ...(countKey!==(item.sku||item.title)?{countKey}:{}),
      orderedQty,
      expectedFromPicking: item.pickedQty,
      ...(delivery?.foodShipmentKey&&item.foodIdentityReview===true?{foodIdentityReview:true}:{}),
      actuallyReceived: scannedQty,
      diff,
      orderDiff,
      receivingCategory: receivingPolicy.category,
      inventoryPolicy: receivingPolicy.inventoryPolicy,
      unitsPerCase: receivingPolicy.unitsPerCase,
      projectedPosUnits: receivingPolicy.projectedPosUnits,
      posInventoryWriteEnabled: false,
    };
  });

  // Barcodes scanned that never matched anything on the order at all —
  // wrong item, someone else's delivery, a shelf tag, etc. These have no
  // "expected" counterpart in expectedItems, so they can't be folded into
  // itemResults above; they get their own list instead, and they count
  // toward the error rate the same way a short/over count on a real item
  // would — a wrong item showing up is exactly as much of a receiving
  // discrepancy as a missing one.
  let extraItems;
  try {
    const submittedExtras = cleanExtraLines(extraScans, extraDetails);
    extraItems = await verifyExtraLines(submittedExtras, async (code) => {
      const token = signPosReceiptToken();
      if (!token) throw new Error("Catalog lookup is unavailable");
      const response = await routeBoardFetch(`${ROUTE_BOARD_URL}/api/receiving-barcode-lookup`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ store, code }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("Catalog lookup failed");
      return response.json();
    });
    if (POS_STORES.has(store)) requireVerifiedExtras(extraItems, expectedItems);
  } catch (error) {
    return res.status(400).json({ error: error.message, notSaved:true });
  }
  const extraQtyTotal = extraItems.reduce((sum, e) => sum + e.qty, 0);
  totalDiscrepant += extraQtyTotal;

  const errorPercent = totalExpected > 0 ? Math.round((totalDiscrepant / totalExpected) * 1000) / 10 : 0;

  const report = {
    id: store + "::" + Date.now() + ':' + crypto.randomUUID(),
    store,
    orderId: orderId || "",
    orderName: orderName || "",
    pickedBy: pickedBy || "Unknown",
    receivedBy: receivedBy || "Unknown",
    submittedAt: new Date().toISOString(),
    items: itemResults,
    extraItems,
    hasErrors: totalDiscrepant > 0,
    errorPercent,
    posInventoryWritesEnabled: false,
    posInventoryResults: [],
    ...(hasSharedCountKeys ? {sharedProductCodeReview:true} : {}),
    ...(delivery?.foodShipmentKey ? {foodShipmentKey:delivery.foodShipmentKey,shipmentVerifiedAt:delivery.shipmentVerifiedAt} : {}),
    // Only server-verified Shopify adjustment groups may populate this.
    // A discrepancy is never marked solved merely because a scan was saved.
    inventoryCorrections: [],
  };
  if (identity) {
    report.submissionId = identity.submissionId;
    report.submissionFingerprint = identity.fingerprint;
  }

  const reports = loadReports();
  queueReport(report);
  reports.push(report);
  saveReports(reports);

  if (report.automation) {
    receivingWorker.kick();
    return res.json({ ok: true, report: { ...report, inventoryReconciliation: reconciliationStatus(report) } });
  }

  const retail = expectedItems.filter((item) => buildReceivingPolicy(item).category === "retail_essentials");
  if (!report.sharedProductCodeReview && STORES.includes(store) && retail.length) {
    const token = signPosReceiptToken();
    if (!token || !orderId) {
      report.posInventoryResults = [{ status: "requires_review", error: "Secure POS receipt or order ID is not configured" }];
    } else {
      try {
        const receivedCounts = Object.fromEntries(retail.map((item) => {
          const key = receiptCountKey(item);
          return [key, Number(scannedCounts[key]) || 0];
        }));
        const response = await routeBoardFetch(`${ROUTE_BOARD_URL}/api/essentials-pos-receipt`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ store, orderId, receivedCounts }),
          signal: AbortSignal.timeout(15000),
        });
        const result = await response.json();
        report.posInventoryResults = result.results || [{ status: "requires_review", error: result.error || `Route Board returned ${response.status}` }];
        report.posInventoryWritesEnabled = Boolean(result.ok);
        for (const item of report.items) {
          const posted = report.posInventoryResults.find((entry) => entry.sku === item.sku &&
            ["posted", "already_posted"].includes(entry.status));
          if (posted) {
            item.posInventoryWriteEnabled = true;
            item.posInventoryPostedUnits = posted.units;
          }
        }
      } catch (error) {
        report.posInventoryResults = [{ status: "requires_review", error: `POS inventory needs review: ${error.message}` }];
      }
    }
    // Replace the just-created report with the authoritative posting result.
    const currentReports=loadReports();
    const currentIndex=currentReports.findIndex(r=>r.id===report.id);
    if(currentIndex>=0) { currentReports[currentIndex]=report; saveReports(currentReports); }
  }
  res.json({ ok: true, report: { ...report, inventoryReconciliation: reconciliationStatus(report) } });
}

// For the picking-crew dashboard — every report, most recent first.
app.get("/api/reports", requireReportsManager, (req, res) => {
  const reports = loadReports();
  res.json({ reports: reports.slice().reverse().map((report) => ({
    ...report, inventoryReconciliation: reconciliationStatus(report),
    warehouseReview: warehouseReviewLines(report),
  })) });
});

app.post('/api/retry-automatic-reconciliation',requireReportsManager,(req,res)=>{
  const reports=loadReports(),report=reports.find(r=>r.id===String(req.body?.reportId||''));
  try {
    const queued=retryReport(report,req.hfLogisticsIdentity.sub);
    if(queued) { saveReports(reports);receivingWorker.kick(); }
    return res.status(queued?202:200).json({ok:true,reportId:report.id,status:report.automation.status});
  } catch(e) { return res.status(409).json({error:e.message}); }
});

app.post('/api/confirm-retail-pack-count',requireReportsManager,(req,res)=>{
  try {
    const reports=loadReports(),report=reports.find(r=>r.id===String(req.body?.reportId||''));
    const changed=require('./retail-pack-confirmation').confirmRetailPackCount(report,req.body,req.hfLogisticsIdentity.sub);
    if(changed)saveReports(reports);
    res.json({ok:true,changed,report:{...report,inventoryReconciliation:reconciliationStatus(report)}});
  }catch(error){res.status(409).json({error:error.message});}
});

// Retry previously saved, verified Retail Essentials lines after
// an approved case-to-unit mapping is added. Only the exact saved counts are
// submitted; Route Board owns the Shopify write and its idempotency ledger.
app.post("/api/retry-retail-conversion", requireReportsManager, async (req, res) => {
  const reportId = String(req.body?.reportId || "");
  const report = loadReports().find((entry) => entry.id === reportId);
  let retail;
  try { retail = retryRetailLines(report); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const caseSkus=req.body?.caseSkus;
  if(caseSkus!==undefined&&(!Array.isArray(caseSkus)||!caseSkus.length||new Set(caseSkus).size!==caseSkus.length||
      caseSkus.some(s=>retail.filter(i=>i.sku===s).length!==1)))return res.status(400).json({error:'Exact unique saved retail SKUs required'});
  const token = signPosReceiptToken();
  if (!token) return res.status(503).json({ error: "Secure POS receipt is unavailable" });
  try {
    const response = await routeBoardFetch(`${ROUTE_BOARD_URL}/api/essentials-pos-receipt`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        store: report.store, orderId: report.orderId,
        ...(caseSkus===undefined?{}:{caseSkus}),
        receivedCounts: Object.fromEntries(retail.map((item) => [item.sku, item.actuallyReceived])),
        receiptEvidence: {id:report.id,store:report.store,orderId:report.orderId,orderName:report.orderName,
          submittedAt:report.submittedAt,items:retail.map(({sku,orderedQty,expectedFromPicking,actuallyReceived})=>({sku,orderedQty,expectedFromPicking,actuallyReceived}))},
      }),
      signal: AbortSignal.timeout(60000),
    });
    const result = await response.json();
    const postings = Array.isArray(result.results) ? result.results : [];
    const reports = loadReports();
    const index = reports.findIndex((entry) => entry.id === reportId &&
      entry.submittedAt === report.submittedAt && entry.orderId === report.orderId);
    if (index < 0 || JSON.stringify(retryRetailLines(reports[index])) !== JSON.stringify(retail)) {
      return res.status(409).json({ error: "Saved report changed during retry", results: postings });
    }
    const confirmed = mergeRetailPostings(reports[index], retail, result);
    saveReports(reports);
    if (!confirmed) return res.status(409).json({
      error: "Some retail conversions still need review; confirmed Shopify postings were saved",
      results: reports[index].posInventoryResults,
      report: { ...reports[index], inventoryReconciliation: reconciliationStatus(reports[index]) },
    });
    res.json({ ok: true, report: { ...reports[index], inventoryReconciliation: reconciliationStatus(reports[index]) } });
  } catch (error) {
    res.status(502).json({ error: `POS conversion retry failed: ${error.message}` });
  }
});

// Import the two independently verified Shopify groups from the confirmed
// legacy-to-active Sour Drops case migration. This only records proof; it
// never performs another inventory adjustment or replays the conversion.
app.post('/api/import-verified-manual-retail', requireReportsManager, async (req, res) => {
  const {reportId, sku, adjustmentId} = req.body || {};
  if (!MANUAL_RETAIL_CASES[sku] || adjustmentId !== MANUAL_RETAIL_CASES[sku].groupId) {
    return res.status(400).json({error:'Exact approved retail conversion group required'});
  }
  const report = loadReports().find(r => r.id === reportId);
  if (!report) return res.status(404).json({error:'Saved report not found'});
  try {
    const proof = await readCorrectionProof(adjustmentId, report.orderId);
    const posting = verifiedManualRetail(report, sku, proof.node, proof.order);
    const reports = loadReports();
    const current = reports.find(r => r.id === reportId && r.submittedAt === report.submittedAt && r.orderId === report.orderId);
    if (!current || JSON.stringify(current.items.find(i => i.sku === sku)) !== JSON.stringify(report.items.find(i => i.sku === sku))) {
      throw new Error('Saved retail line changed during verification');
    }
    mergeManualRetail(current, posting);
    saveReports(reports);
    return res.json({ok:true,report:{...current,inventoryReconciliation:reconciliationStatus(current)}});
  } catch (error) {
    return res.status(409).json({error:error.message});
  }
});

// History for one specific store, most recent first — for the
// per-location trend view.
async function importVerifiedReceiptCorrection(req,res,kind='food') {
  const { reportId, sku, adjustmentId } = req.body || {};
  const report = loadReports().find(r => r.id === reportId);
  if (!report || typeof sku !== "string" || !/^gid:\/\/shopify\/InventoryAdjustmentGroup\/\d+$/.test(adjustmentId || "")) {
    return res.status(400).json({ error: "Exact report, SKU and Shopify adjustment ID required" });
  }
  try {
    const extra=kind==='extra' ? (report.extraItems||[]).filter(e=>e.sku===sku) : [];
    if(kind==='extra' && extra.length!==1) throw new Error('One exact scanned extra required');
    const proof = await readCorrectionProof(adjustmentId, report.orderId,extra[0]?.variantId);
    const reports = loadReports();
    const current = reports.find(r => r.id === reportId);
    if (!current || current.orderId !== report.orderId || current.store !== report.store) throw new Error("Report changed during verification");
    const correction = verifiedCorrection(current, sku, proof.node, proof.order,kind,proof.variant);
    mergeVerifiedCorrection(current, correction);
    saveReports(reports);
    res.json({ ok: true, correction, reconciliation: reconciliationStatus(current) });
  } catch (error) {
    res.status(409).json({ error: error.message });
  }
}
app.post('/api/import-verified-food-correction',requireReportsManager,(req,res)=>importVerifiedReceiptCorrection(req,res,'food'));
app.post('/api/import-verified-case-shortage',requireReportsManager,(req,res)=>importVerifiedReceiptCorrection(req,res,'zero_case'));
app.post('/api/import-verified-extra-correction',requireReportsManager,(req,res)=>importVerifiedReceiptCorrection(req,res,'extra'));
app.post('/api/confirm-extra-count',requireReportsManager,async(req,res)=>{
  try {
    const {reportId,sku,quantity,adjustmentId}=req.body||{};
    const initial=loadReports().find(r=>r.id===reportId);
    const extra=(initial?.extraItems||[]).find(e=>e.sku===sku);
    const previous=(initial?.inventoryCorrections||[]).find(c=>c.sku===sku&&c.catalogVerified);
    if(!extra||!previous||!/^gid:\/\/shopify\/InventoryAdjustmentGroup\/\d+$/.test(adjustmentId||''))throw new Error('Exact posted extra correction required');
    const originalProof=await readCorrectionProof(previous.adjustmentId,initial.orderId,extra.variantId);
    const deltaProof=await readCorrectionProof(adjustmentId,initial.orderId,extra.variantId);
    const reports=loadReports(),current=reports.find(r=>r.id===reportId);
    if(!current)throw new Error('Report no longer exists');
    const confirmation=require('./extra-count-confirmation').confirmExtraCount(current,sku,quantity,originalProof,deltaProof,req.hfLogisticsIdentity?.sub||'authorized-manager');
    saveReports(reports);res.json({ok:true,confirmation,reconciliation:reconciliationStatus(current)});
  }catch(error){res.status(409).json({error:error.message});}
});

app.post('/api/confirm-latest-receipt',requireReportsManager,(req,res)=>{
  try {
    const reports=loadReports();
    const superseded=require('./receipt-supersession').supersedeEarlierReports(reports,req.body?.reportId,req.body?.physicalCounts,req.hfLogisticsIdentity?.sub||'authorized-manager');
    saveReports(reports);
    res.json({ok:true,superseded});
  } catch(error) { res.status(409).json({error:error.message}); }
});

app.get("/api/reports/:store", requireReportsManager, (req, res) => {
  const reports = loadReports().filter((r) => r.store === req.params.store);
  res.json({ reports: reports.slice().reverse().map((report) => ({
    ...report, inventoryReconciliation: reconciliationStatus(report),
  })) });
});

// Clears reports either for one specific store (test data cleanup) or
// everything, if store is omitted/"all". Reports otherwise persist
// forever with no automatic expiration — this is the only way they
// get removed.
app.post("/api/clear-reports", requireReportsManager, (req, res) => {
  const { store } = req.body;
  const before = loadReports();
  const after = store && store !== "all" ? before.filter((r) => r.store !== store) : [];
  saveReports(after);
  res.json({ ok: true, removed: before.length - after.length });
});

// Store-specific install metadata for iPhone/Android home screens. The
// stable start URL deliberately omits the access signature; opening the app
// goes through /receiving/:store, which safely issues the current signature.
app.get("/manifest/:store.webmanifest", (req, res) => {
  const store = req.params.store;
  if (!ALL_STORES.includes(store)) return res.sendStatus(404);
  res.set("Cache-Control", "public, max-age=3600");
  res.type("application/manifest+json").json({
    id: `/receiving/${encodeURIComponent(store)}`,
    name: `Hummus Fit Receiving — ${store}`,
    short_name: "Receiving",
    description: "Hummus Fit store delivery receiving and discrepancy reporting",
    start_url: `/receiving/${encodeURIComponent(store)}`,
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#245b57",
    icons: [
      { src: "/assets/receiving-icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/assets/receiving-icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  });
});

// All entry points, including the original printed QR codes and old signed
// bookmarks, use the same current-day, unique-visit redirect.
function redirectFreshReceiving(store, res) {
  const access = signStoreToken(store);
  if (!access) return res.status(503).send('Store access is unavailable');
  res.set({'Cache-Control':'private, no-store, no-cache, max-age=0, must-revalidate', 'Pragma':'no-cache', 'Expires':'0', 'Referrer-Policy':'no-referrer'});
  return res.redirect(303, freshReceivingPath(store, access));
}
app.get('/today/:store',(req,res)=>{
  const store=req.params.store;
  if(!ALL_STORES.includes(store))return res.status(404).send('Unknown store');
  return redirectFreshReceiving(store, res);
});

app.get("/receiving/:store", (req, res) => {
  const store = req.params.store;
  if (!ALL_STORES.includes(store)) {
    return res.status(404).type("html").send("<!doctype html><meta name=viewport content='width=device-width'><title>Store not found</title><style>body{font-family:Arial,sans-serif;background:#edf5f2;color:#173b38;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:420px;margin:24px;padding:32px;border-radius:18px;background:white;box-shadow:0 18px 50px #174b4722;text-align:center}h1{font-size:24px}p{line-height:1.6;color:#667b78}</style><main class=card><h1>Store not found</h1><p>This receiving code does not match a Hummus Fit delivery location.</p></main>");
  }

  const access = String(req.query.access || "");
  if (!access) {
    return redirectFreshReceiving(store, res);
  }

  if (!verifyStoreToken(access, store)) {
    return res.status(403).type("html").send("<!doctype html><meta name=viewport content='width=device-width'><title>Secure receiving link required</title><style>body{font-family:Arial,sans-serif;background:#edf5f2;color:#173b38;display:grid;place-items:center;min-height:100vh;margin:0}.card{max-width:420px;margin:24px;padding:32px;border-radius:18px;background:white;box-shadow:0 18px 50px #174b4722;text-align:center}h1{font-size:24px}p{line-height:1.6;color:#667b78}</style><main class=card><h1>Secure receiving link required</h1><p>Please scan the current QR code supplied by Hummus Fit. This link cannot open another store’s orders.</p></main>");
  }
  if (!currentReceivingEntry(req.query)) return redirectFreshReceiving(store, res);
  res.set("Cache-Control", "private, no-store, no-cache, max-age=0, must-revalidate");
  res.set("Referrer-Policy", "no-referrer");
  res.sendFile(path.join(__dirname, "public", "receiving.html"));
});
app.get(["/reports", "/reports.html"], requireReportsManager, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "reports.html"));
});
app.get(["/out-of-state", "/out-of-state.html"], requireReportsManager, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "out-of-state.html"));
});

app.get(["/", "/index.html"], requireReportsManager, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.get("/receiving.html", (req, res) => res.status(404).send("Not found"));

require('./facts-report-export').registerFactsReportExport(app, {readReports:loadReports,verifyToken:verifyLogisticsToken});
app.get("/receiving-counts.js", (_req, res) => res.sendFile(path.join(__dirname, "receiving-counts.js")));
app.use(express.static(path.join(__dirname, "public")));

const receivingWorker=createReconciliationWorker({
  loadReports,saveReports,readProof:readCorrectionProof,
  async request(endpoint,body) {
    if(process.env.RECEIVING_AUTOMATION_ENABLED==='false') throw new Error('Automatic receiving corrections are paused');
    if(process.env.RAILWAY_ENVIRONMENT_ID && !fs.existsSync('/data')) throw new Error('Persistent receiving volume is unavailable');
    const token=signPosReceiptToken();
    if(!token) throw new Error('Secure receiving service access is unavailable');
    const response=await routeBoardFetch(`${ROUTE_BOARD_URL}${endpoint}`,{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
      body:JSON.stringify(body),signal:AbortSignal.timeout(60000),
    });
    const result=await response.json();
    if(!response.ok) { const error=new Error(result.error||`Receiving service returned ${response.status}`);
      error.review=[400,403,409].includes(response.status);throw error; }
    return result;
  },
});
app.get('/api/receiving-automation-health',(_req,res)=>res.json({version:AUTOMATION_RELEASE,stores:14,durableQueue:true,
  foodShipmentVersion:FOOD_SHIPMENT_VERSION,
  foodIdentityVersion:'food-variant-inventory-v1',
  foodShipmentStores:POS_STORES.size,
  foodShipmentReady:foodShipmentPilotArmed && !!HF_LOGISTICS_HANDOFF_SECRET && process.env.RECEIVING_AUTOMATION_ENABLED!=='false' &&
    (!process.env.RAILWAY_ENVIRONMENT_ID || fs.existsSync('/data')),
  receivingProgress:'draft-retry-2026-10-14-v1',idempotentSubmission:true,
  structuredReceipts:'verified-delivery-2026-10-17-v1',deliveryItemSearch:true,currentDeliveryRefresh:"2026-10-27-v1"}));
receivingWorker.start();

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Receiving check app running on port ${PORT}`);
});
