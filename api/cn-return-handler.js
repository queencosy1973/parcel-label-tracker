/**
 * QueenCosy Return CN Tracker — LINE Webhook Handler (cn-return-handler.js)
 *
 * Handles LINE events strictly for the registered Return CN Group ("กลุ่ม ของตีกลับ(CN)"):
 * 1. Command "#ตั้งกลุ่มCN" -> Registers event.source.groupId into QC_CN_CONFIG_V1
 * 2. Images from cnGroupId -> Gemini Vision AI classifies into:
 *    - RETURN_MANIFEST (e.g. BSLA delivery parcel note table) -> QC_CN_MANIFEST_<YYYY-MM-DD> + QC_CN_IMG_<id>
 *    - RETURN_LABEL (shipping label on actual returned item)  -> QC_CN_SCAN_<YYYY-MM-DD> + QC_CN_IMG_<id>
 *      + 14-day cross-day auto-matching against QC_CN_MANIFEST_*
 *    - OTHER -> ignored without polluting records
 * 3. Isolated 100% under QC_CN_* namespaces (never modifies parcel-label-tracker outbound records).
 */
'use strict';

const TrackerDB = require('../tracker-db.js');

const SUPABASE_URL = TrackerDB.DEFAULT_SUPABASE_URL;
const SUPABASE_KEY = TrackerDB.DEFAULT_SUPABASE_KEY;
const DEFAULT_GEMINI_MODEL = TrackerDB.DEFAULT_GEMINI_MODEL || 'gemini-flash-latest';

const CN_CONFIG_BATCH_ID = 'QC_CN_CONFIG_V1';
const CROSS_DAY_MATCH_WINDOW_DAYS = 14;
const DEDUP_LOOKBACK_DAYS = 60;

async function supabaseRequest(path, options = {}) {
  const url = process.env.SUPABASE_URL || SUPABASE_URL;
  const key = process.env.SUPABASE_KEY || SUPABASE_KEY;
  const headers = Object.assign(
    {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json'
    },
    options.headers || {}
  );
  return fetch(`${url}/rest/v1/${path}`, Object.assign({}, options, { headers }));
}

function getThailandNow() {
  return new Date(Date.now() + 7 * 3600 * 1000);
}

function getTodayString() {
  return getThailandNow().toISOString().slice(0, 10);
}

function getNowTimeString() {
  return getThailandNow().toISOString().slice(11, 19);
}

function adjustDateString(dateStr, offsetDays) {
  const base = dateStr || getTodayString();
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + offsetDays));
  return dt.toISOString().slice(0, 10);
}

function getIsoWeekId(isoDateStr) {
  const str = String(isoDateStr || getTodayString()).slice(0, 10);
  const parts = str.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], (parts[1] || 1) - 1, parts[2] || 1));
  const dayNum = dt.getUTCDay() || 7; // Mon=1 .. Sun=7
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function normalizeTracking(str) {
  return TrackerDB.normalizeTracking(str || '');
}

function normalizeOrderId(str) {
  return TrackerDB.normalizeOrderId(str || '');
}

function extractJsonFromText(rawText) {
  if (!rawText) throw new Error('Empty response from Gemini AI');
  let text = String(rawText).trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    text = text.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(text);
}

function isRegisterCnGroupCommand(text) {
  const t = String(text || '').trim();
  return /^#ตั้งกลุ่ม\s*cn$/i.test(t);
}

function isCnSummaryCommand(text) {
  const t = String(text || '').trim().toLowerCase();
  return ['สรุปcn', 'สรุป cn', 'เช็คcn', 'เช็ค cn', 'สรุปตีกลับ', 'เช็คตีกลับ', 'สรุปของตีกลับ'].includes(t);
}

// ===========================================================================
// 1. CLOUD CONFIG (QC_CN_CONFIG_V1)
// ===========================================================================

async function fetchCnConfig() {
  const defaults = {
    cnGroupId: '',
    cnGroupName: 'กลุ่ม ของตีกลับ(CN)',
    cnGroupRegisteredAt: '',
    ownerPin: '1973',
    adminName: 'แอดมินคลังสินค้า',
    ownerName: 'ผู้บริหาร QueenCosy',
    updatedAt: ''
  };
  try {
    const res = await supabaseRequest(
      `production_batches?batch_id=eq.${encodeURIComponent(CN_CONFIG_BATCH_ID)}&select=batch_id,items_json`,
      { method: 'GET' }
    );
    if (!res.ok) return defaults;
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows[0] || !rows[0].items_json) return defaults;
    const parsed = typeof rows[0].items_json === 'string'
      ? JSON.parse(rows[0].items_json || '{}')
      : (rows[0].items_json || {});
    return Object.assign({}, defaults, parsed);
  } catch (err) {
    console.warn('fetchCnConfig warning:', err);
    return defaults;
  }
}

async function saveCnConfig(patchObj = {}, updatedBy = 'LINE Webhook') {
  const existing = await fetchCnConfig();
  const merged = Object.assign({}, existing, patchObj, {
    updatedAt: new Date().toISOString(),
    updatedBy
  });

  const payload = {
    batch_id: CN_CONFIG_BATCH_ID,
    batch_name: 'Return CN Tracker Cloud Config',
    source: 'QC_CN_CONFIG',
    status: 'COMPLETED',
    total_skus: 1,
    total_units: 1,
    total_material_cost: 0,
    imported_by: updatedBy,
    items_json: merged,
    updated_at: new Date().toISOString()
  };

  const res = await supabaseRequest('production_batches?on_conflict=batch_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(payload)
  });
  return { ok: res.ok, config: merged };
}

// ===========================================================================
// 2. GEMINI VISION AI CLASSIFIER FOR RETURN CN GROUP
// ===========================================================================

function buildCnVisionPrompt() {
  const skuHintList = (TrackerDB.QUEENCOSY_SKU_CATALOG || [])
    .map((s) => `${s.code.toUpperCase()} (${s.name})`)
    .join(', ');

  return `คุณคือระบบ AI ตรวจสอบสินค้าตีกลับ (Return CN Tracker) ของโรงงานผลิตโซฟาและเฟอร์นิเจอร์ "QueenCosy"
ในกลุ่ม LINE "กลุ่ม ของตีกลับ(CN)" พนักงานคลังสินค้าจะส่งภาพเข้ามา 2 ประเภทหลัก หน้าที่ของคุณคือแยกประเภทภาพ (imageCategory) อย่างแม่นยำ 100% และสกัดข้อมูลให้ครบถ้วนที่สุด:

ประเภทภาพ (imageCategory):
1. "RETURN_MANIFEST" = รูปเอกสาร "ใบนำส่งสินค้าตีกลับ / ใบส่งมอบพัสดุตีกลับ (Return Manifest / Delivery Parcel Note)" เช่น ใบ BSLA delivery parcel note ที่มีตารางหลายแถว (คอลัมน์ No., Waybill number เช่น 66771019667257, Employee's sender Name, Remark, จำนวนพัสดุ, ทะเบียนรถ/ชื่อคนขับ) หรือใบรายการส่งคืนสินค้าที่มีเลข Waybill/Tracking เรียงเป็นตารางหรือรายการหลายชิ้นในแผ่นเดียว
2. "RETURN_LABEL" = รูปถ่าย "ใบปะหน้าพัสดุ / ลาเบลขนส่ง" ที่ติดอยู่บนตัวสินค้าตีกลับ (ถุง/กล่องโซฟา) มีบาร์โค้ด Tracking No. / Waybill, Order ID, ขนส่ง, แพลตฟอร์ม (TikTok Shop / Shopee / Lazada), ชื่อรุ่น/SKU
3. "OTHER" = รูปทั่วไปที่ไม่ใช่ทั้งใบนำส่งสินค้าตีกลับและไม่ใช่ใบปะหน้าพัสดุ (เช่น รูปสติกเกอร์ รูปแชท หรือรูปที่ไม่มีข้อมูลพัสดุใดๆ)

รหัสสินค้าหลักของโรงงาน QueenCosy สำหรับช่วยสังเกต SKU:
${skuHintList}

กฎเหล็กสำหรับโหมด "RETURN_MANIFEST":
- ต้องอ่านเลข Waybill / Tracking **ทุกแถว** ที่ปรากฏในตารางออกมาให้ครบ 100% ห้ามข้ามแถวและห้ามตัดหลักตัวเลขเด็ดขาด!
- ตรวจสอบจำนวนแถวที่อ่านได้เทียบกับเลขลำดับ (No.) หรือยอดรวมท้ายใบ (ถ้ามี)
- เลข Waybill ของ BEST/BSLA มักเป็นตัวเลข 14 หลักขึ้นต้นด้วย 66 (เช่น 66771019667257) หรือ 15 หลักขึ้นต้นด้วย 330
- เลข SPX มักขึ้นต้นด้วย SPXTH..., Flash ขึ้นต้นด้วย TH..., J&T เป็นตัวเลข 12 หลัก (82.../61...)
- สกัดชื่อคนขับ/ผู้ส่ง (driverName / Employee's sender Name), ทะเบียนรถ (vehiclePlate), ชื่อขนส่ง (carrier เช่น BEST Express / BSLA, SPX, Flash, J&T), วันที่บนเอกสาร (manifestDate รูปแบบ YYYY-MM-DD แปลง พ.ศ. เป็น ค.ศ. ถ้ามี)

กฎเหล็กสำหรับโหมด "RETURN_LABEL":
- อ่านเลขพัสดุหลักใต้บาร์โค้ดใส่ใน "trackingNo" (ตัวพิมพ์ใหญ่ติดกันไม่มีเว้นวรรค) และใส่ใน "waybillNo" ด้วย
- หากเป็นใบแยกชิ้น BEST Inc. (1/2, 2/2 บาร์โค้ดขึ้นต้น 330...) ต้องอ่านบรรทัด "หมายเหตุ:" (เช่น 66857237834109) ใส่ใน "referenceTrackingNo" ด้วย!
- หากเป็นใบ Flash Express แยกกล่อง (TH...-1) ให้ใส่เลขแม่ลงใน "referenceTrackingNo"
- อ่าน "orderId" (TikTok 18-20 หลักขึ้นต้น 5..., Shopee 14 หลัก เช่น 261027..., Lazada 15-16 หลัก)
- ระบุ "carrier" และ "platform" ("TikTok Shop" | "Shopee" | "Lazada" | "เพจร้าน / LINE")
- อ่าน "sku" / "productName" และ "qty"

ตอบกลับมาเป็น JSON Object เท่านั้น ตามโครงสร้างนี้:
{
  "imageCategory": "RETURN_MANIFEST | RETURN_LABEL | OTHER",
  "manifest": {
    "documentTitle": "ชื่อเอกสาร เช่น BSLA Delivery Parcel Note",
    "manifestNo": "เลขที่เอกสาร (ถ้ามี)",
    "manifestDate": "YYYY-MM-DD (ถ้ามีบนเอกสาร หากไม่มีให้ค่าว่าง)",
    "carrier": "ชื่อขนส่ง เช่น BEST Express (BSLA), Shopee Xpress (SPX), Flash Express, J&T Express",
    "driverName": "ชื่อคนขับ / พนักงานส่งของ (Employee's sender Name)",
    "vehiclePlate": "ทะเบียนรถ (ถ้ามี)",
    "declaredTotalCount": 0,
    "items": [
      {
        "rowNo": 1,
        "waybillNo": "66771019667257",
        "senderName": "ชื่อผู้ส่งในแถว (ถ้ามี)",
        "remark": "หมายเหตุในแถว (ถ้ามี)"
      }
    ],
    "notes": "ข้อสังเกตเพิ่มเติม"
  },
  "label": {
    "trackingNo": "เลขพัสดุใต้บาร์โค้ดหลัก (ตัวพิมพ์ใหญ่ติดกัน)",
    "waybillNo": "เลข Waybill (ถ้าเหมือน trackingNo ให้ใส่ค่าเดียวกัน)",
    "referenceTrackingNo": "เลขพัสดุเดิมจากบรรทัด 'หมายเหตุ:' กรณีใบแยกชิ้น (ถ้าไม่มีให้ค่าว่าง)",
    "orderId": "หมายเลขคำสั่งซื้อ (ถ้ามี)",
    "carrier": "ชื่อขนส่ง",
    "platform": "TikTok Shop | Shopee | Lazada | เพจร้าน / LINE",
    "sku": "รหัส SKU / ชื่อรุ่นสินค้าและสี",
    "productName": "ชื่อสินค้าเต็ม",
    "qty": 1,
    "customerName": "ชื่อผู้รับ (ถ้ามี)",
    "province": "จังหวัด (ถ้ามี)",
    "confidence": "HIGH | MEDIUM | LOW",
    "notes": "ข้อสังเกตเพิ่มเติม"
  }
}`;
}

function detectCnCarrier(rawTracking, explicitCarrier) {
  const exp = String(explicitCarrier || '').trim();
  if (/BSLA|BEST/i.test(exp)) return 'BEST Express';
  return TrackerDB.detectCarrier(rawTracking, explicitCarrier);
}

function normalizeManifestResult(rawManifest) {
  const m = rawManifest || {};
  const rawItems = Array.isArray(m.items) ? m.items : [];
  const seen = new Set();
  const items = [];

  rawItems.forEach((it, idx) => {
    if (!it) return;
    const rawWb = String(it.waybillNo || it.waybill_no || it.trackingNo || it.tracking_no || it.waybill || '').trim();
    const cleanWb = normalizeTracking(rawWb);
    if (!cleanWb || cleanWb.length < 6) return;
    if (seen.has(cleanWb)) return;
    seen.add(cleanWb);
    items.push({
      rowNo: parseInt(it.rowNo || it.no, 10) || (idx + 1),
      waybillNo: rawWb || cleanWb,
      cleanWaybill: cleanWb,
      senderName: String(it.senderName || it.employeeSenderName || '').trim(),
      remark: String(it.remark || it.note || '').trim(),
      carrier: detectCnCarrier(cleanWb, m.carrier || '')
    });
  });

  const firstWb = items[0] ? items[0].cleanWaybill : '';
  const detectedCarrier = detectCnCarrier(firstWb, m.carrier || '');
  const rawDate = String(m.manifestDate || '').trim();
  const parsedDocDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : (TrackerDB.parseDateCell(rawDate) || '');

  return {
    documentTitle: String(m.documentTitle || 'ใบนำส่งสินค้าตีกลับ (Return Manifest)').trim(),
    manifestNo: String(m.manifestNo || '').trim(),
    documentDate: parsedDocDate,
    carrier: detectedCarrier !== 'ไม่ระบุขนส่ง' ? detectedCarrier : (String(m.carrier || 'BEST Express').trim()),
    driverName: String(m.driverName || (items[0] && items[0].senderName) || '').trim(),
    vehiclePlate: String(m.vehiclePlate || '').trim(),
    declaredTotalCount: parseInt(m.declaredTotalCount, 10) || items.length,
    totalRows: items.length,
    items,
    notes: String(m.notes || '').trim()
  };
}

function normalizeReturnLabelResult(rawLabel) {
  const l = rawLabel || {};
  const rawTrk = String(l.trackingNo || l.tracking_no || l.trackingId || l.waybillNo || '').trim();
  const cleanTrk = normalizeTracking(rawTrk);
  const rawWb = String(l.waybillNo || l.waybill_no || rawTrk).trim();
  const cleanWb = normalizeTracking(rawWb) || cleanTrk;
  let cleanRef = normalizeTracking(l.referenceTrackingNo || l.reference_tracking_no || l.referenceTrackingId || '');

  if (!cleanRef && rawTrk) {
    const mFlash = rawTrk.toUpperCase().match(/^(TH[A-Z0-9]{10,18})[\-\/_](\d{1,2})$/);
    if (mFlash) cleanRef = normalizeTracking(mFlash[1]);
  }
  if (!cleanRef && l.notes) {
    const mNote = String(l.notes).match(/\b(66\d{12,14}|SPXTH[A-Z0-9]{8,16}|TH[A-Z0-9]{10,16})\b/i);
    if (mNote && normalizeTracking(mNote[1]) !== cleanTrk) {
      cleanRef = normalizeTracking(mNote[1]);
    }
  }
  if (cleanRef === cleanTrk) cleanRef = '';

  const cleanOrd = normalizeOrderId(l.orderId || l.order_id || l.orderSn || '');
  const carrier = detectCnCarrier(cleanTrk || cleanRef, l.carrier || '');
  const platform = TrackerDB.detectPlatform(cleanOrd, l.platform || '', carrier);
  const sku = String(l.sku || l.productName || '').trim();

  return {
    trackingNo: cleanTrk || cleanWb,
    cleanTracking: cleanTrk || cleanWb,
    waybillNo: cleanWb || cleanTrk,
    cleanWaybill: cleanWb || cleanTrk,
    referenceTrackingNo: cleanRef,
    orderId: cleanOrd,
    cleanOrderId: cleanOrd,
    carrier,
    platform,
    sku,
    productName: String(l.productName || sku).trim(),
    qty: Math.max(1, parseInt(l.qty || l.quantity || 1, 10) || 1),
    customerName: String(l.customerName || '').trim(),
    province: String(l.province || '').trim(),
    confidence: l.confidence || (cleanTrk ? 'HIGH' : 'LOW'),
    notes: String(l.notes || '').trim()
  };
}

async function classifyAndExtractCnImageWithGemini(base64Data, mimeType, apiKey, preferredModel) {
  if (!apiKey) {
    throw new Error('ยังไม่ได้ตั้งค่า Gemini API Key');
  }
  const cleanBase64 = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
  const cleanMime = mimeType || 'image/jpeg';
  const modelsToTry = [
    preferredModel || DEFAULT_GEMINI_MODEL,
    'gemini-flash-latest',
    'gemini-2.5-flash',
    'gemini-2.0-flash'
  ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

  const promptText = buildCnVisionPrompt();
  let lastError = null;

  for (const model of modelsToTry) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: promptText },
                {
                  inline_data: {
                    mime_type: cleanMime,
                    data: cleanBase64
                  }
                }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json'
          }
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Gemini HTTP ${response.status}: ${errText.slice(0, 200)}`);
      }

      const json = await response.json();
      const candidateText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const parsed = extractJsonFromText(candidateText);
      const category = String(parsed.imageCategory || '').toUpperCase();

      if (category === 'RETURN_MANIFEST') {
        return {
          imageCategory: 'RETURN_MANIFEST',
          manifestData: normalizeManifestResult(parsed.manifest || parsed)
        };
      }
      if (category === 'OTHER') {
        return {
          imageCategory: 'OTHER',
          notes: String(parsed.notes || 'รูปทั่วไปที่ไม่ใช่ใบนำส่งและไม่ใช่ลาเบลพัสดุ').trim()
        };
      }

      // Default / RETURN_LABEL
      return {
        imageCategory: 'RETURN_LABEL',
        labelData: normalizeReturnLabelResult(parsed.label || parsed)
      };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error('ไม่สามารถเชื่อมต่อ Gemini Vision API ได้');
}

// ===========================================================================
// 3. SUPABASE STORAGE FOR QC_CN_IMG_*, QC_CN_MANIFEST_*, QC_CN_SCAN_*
// ===========================================================================

async function saveCnImageToCloud(imgId, imageDataUrl, meta = {}) {
  if (!imgId || !imageDataUrl) return false;
  try {
    const payload = {
      batch_id: `QC_CN_IMG_${imgId}`,
      batch_name: `Return CN Image ${meta.imageType || ''} ${meta.trackingNo || imgId}`,
      source: 'QC_CN_IMAGE',
      status: 'COMPLETED',
      total_skus: 1,
      total_units: 1,
      total_material_cost: 0,
      imported_by: meta.senderName || 'LINE CN Bot',
      items_json: {
        imgId,
        imageType: meta.imageType || 'LABEL',
        date: meta.date || getTodayString(),
        trackingNo: meta.trackingNo || '',
        orderId: meta.orderId || '',
        carrier: meta.carrier || '',
        imageDataUrl,
        createdAt: new Date().toISOString()
      },
      updated_at: new Date().toISOString()
    };

    const res = await supabaseRequest('production_batches?on_conflict=batch_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(payload)
    });
    return res.ok;
  } catch (err) {
    console.warn('saveCnImageToCloud error:', err);
    return false;
  }
}

async function fetchCnBatchById(batchId) {
  try {
    const res = await supabaseRequest(
      `production_batches?batch_id=eq.${encodeURIComponent(batchId)}&select=batch_id,items_json,updated_at`,
      { method: 'GET' }
    );
    if (!res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows[0] || !rows[0].items_json) return null;
    return typeof rows[0].items_json === 'string'
      ? JSON.parse(rows[0].items_json || '{}')
      : (rows[0].items_json || {});
  } catch (err) {
    console.warn(`fetchCnBatchById(${batchId}) warning:`, err);
    return null;
  }
}

async function fetchRecentCnManifests(windowDays = CROSS_DAY_MATCH_WINDOW_DAYS, refDate = '') {
  const today = refDate || getTodayString();
  const minDate = adjustDateString(today, -(windowDays - 1));
  const limitCount = Math.max(30, Math.min(90, windowDays + 15));
  try {
    const res = await supabaseRequest(
      `production_batches?batch_id=like.QC_CN_MANIFEST_*&select=batch_id,items_json,updated_at&order=batch_id.desc&limit=${limitCount}`,
      { method: 'GET' }
    );
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];

    const manifests = [];
    for (const row of rows) {
      const bid = String(row.batch_id || '');
      const d = bid.replace('QC_CN_MANIFEST_', '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < minDate) continue;
      const parsed = typeof row.items_json === 'string'
        ? JSON.parse(row.items_json || '{}')
        : (row.items_json || {});
      const list = Array.isArray(parsed.manifests) ? parsed.manifests : [];
      for (const m of list) {
        if (m) manifests.push(Object.assign({}, m, { date: m.date || d }));
      }
    }
    return manifests;
  } catch (err) {
    console.warn('fetchRecentCnManifests warning:', err);
    return [];
  }
}

async function fetchRecentCnScans(windowDays = CROSS_DAY_MATCH_WINDOW_DAYS, refDate = '') {
  const today = refDate || getTodayString();
  const minDate = adjustDateString(today, -(windowDays - 1));
  const limitCount = Math.max(30, Math.min(90, windowDays + 15));
  try {
    const res = await supabaseRequest(
      `production_batches?batch_id=like.QC_CN_SCAN_*&select=batch_id,items_json,updated_at&order=batch_id.desc&limit=${limitCount}`,
      { method: 'GET' }
    );
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];

    const scans = [];
    for (const row of rows) {
      const bid = String(row.batch_id || '');
      const d = bid.replace('QC_CN_SCAN_', '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < minDate) continue;
      const parsed = typeof row.items_json === 'string'
        ? JSON.parse(row.items_json || '{}')
        : (row.items_json || {});
      const list = Array.isArray(parsed.scans) ? parsed.scans : [];
      for (const s of list) {
        if (s) scans.push(Object.assign({}, s, { scanDate: s.scanDate || d }));
      }
    }
    return scans;
  } catch (err) {
    console.warn('fetchRecentCnScans warning:', err);
    return [];
  }
}

// ===========================================================================
// 3B. STRICT QUALITY GATE & CROSS-DAY ANTI-DUPLICATE ENGINE
// ===========================================================================

function isValidTrackingCode(code) {
  const clean = normalizeTracking(code);
  if (!clean || clean.length < 8) return false;
  if (/^(UNKNOWN|NULL|NONE|N\/A|ERROR|TEST|0+|12345678+)$/i.test(clean)) return false;
  if (!/\d{4,}/.test(clean)) return false;
  return true;
}

function assessLabelReadability(labelData, ocrError) {
  if (ocrError) {
    return { readable: false, reason: 'ระบบ AI ประมวลผลภาพไม่สำเร็จ' };
  }
  const l = labelData || {};
  const trk = normalizeTracking(l.cleanTracking || l.trackingNo || '');
  const wb = normalizeTracking(l.cleanWaybill || l.waybillNo || '');
  const ord = normalizeOrderId(l.cleanOrderId || l.orderId || '');
  const hasValidTrk = isValidTrackingCode(trk) || isValidTrackingCode(wb);

  if (!hasValidTrk) {
    return { readable: false, reason: 'ไม่พบเลข Tracking / Waybill ที่สมบูรณ์บนใบลาเบล' };
  }
  if (String(l.confidence || '').toUpperCase() === 'LOW' && !ord) {
    return { readable: false, reason: 'ภาพไม่ชัดเจนหรือบาร์โค้ด/ตัวเลขเลือน (ความมั่นใจต่ำ)' };
  }
  return { readable: true, reason: '' };
}

function findDuplicateScanAcrossHistory(labelData, historicalScans = []) {
  const l = labelData || {};
  const cleanTrk = normalizeTracking(l.cleanTracking || l.trackingNo || '');
  const cleanWb = normalizeTracking(l.cleanWaybill || l.waybillNo || '');
  if (!cleanTrk && !cleanWb) return { isDuplicate: false, existingScan: null };

  for (const s of (historicalScans || [])) {
    if (!s) continue;
    const sTrk = normalizeTracking(s.cleanTracking || s.trackingNo || '');
    const sWb = normalizeTracking(s.cleanWaybill || s.waybillNo || '');
    const match =
      (cleanTrk && (sTrk === cleanTrk || sWb === cleanTrk)) ||
      (cleanWb && (sTrk === cleanWb || sWb === cleanWb));
    if (match) {
      return { isDuplicate: true, existingScan: s };
    }
  }
  return { isDuplicate: false, existingScan: null };
}

function partitionManifestDuplicates(items = [], historicalManifests = []) {
  const existingMap = new Map();
  (historicalManifests || []).forEach((m) => {
    if (!m) return;
    const mDate = m.date || '';
    (Array.isArray(m.items) ? m.items : []).forEach((it) => {
      const wb = normalizeTracking(it && (it.cleanWaybill || it.waybillNo));
      if (wb && !existingMap.has(wb)) {
        existingMap.set(wb, { date: mDate, carrier: m.carrier || '' });
      }
    });
  });

  const newItems = [];
  const duplicateItems = [];
  const seenInCurrent = new Set();

  (items || []).forEach((it) => {
    if (!it) return;
    const wb = normalizeTracking(it.cleanWaybill || it.waybillNo || '');
    if (!isValidTrackingCode(wb)) return;
    if (seenInCurrent.has(wb)) return;
    seenInCurrent.add(wb);

    if (existingMap.has(wb)) {
      const prev = existingMap.get(wb);
      duplicateItems.push(Object.assign({}, it, {
        cleanWaybill: wb,
        existingDate: prev.date,
        existingCarrier: prev.carrier
      }));
    } else {
      newItems.push(Object.assign({}, it, { cleanWaybill: wb }));
    }
  });

  return { newItems, duplicateItems };
}

async function recordCnManifest(manifestData, imageDataUrl, options = {}) {
  const targetDate = options.date || getTodayString();
  const nowTime = getNowTimeString();
  const rand3 = Math.floor(Math.random() * 900 + 100);
  const imgId = `CNM-${Date.now()}-${rand3}`;
  const manifestId = `MAN-${Date.now()}-${rand3}`;
  const senderName = options.senderName || 'กลุ่ม ของตีกลับ(CN)';

  const rawItems = Array.isArray(manifestData && manifestData.items) ? manifestData.items : [];
  if (rawItems.length === 0) {
    return {
      saved: false,
      rejectedReason: 'UNREADABLE_MANIFEST',
      manifest: manifestData || { date: targetDate, items: [] },
      newItems: [],
      duplicateItems: [],
      matchedCount: 0,
      unmatchedCount: 0
    };
  }

  // Strict Cross-Day Anti-Duplicate Check across past 60 days
  const [historicalManifests, recentScans] = await Promise.all([
    fetchRecentCnManifests(DEDUP_LOOKBACK_DAYS, targetDate),
    fetchRecentCnScans(CROSS_DAY_MATCH_WINDOW_DAYS, targetDate)
  ]);

  const { newItems, duplicateItems } = partitionManifestDuplicates(rawItems, historicalManifests);

  // If ALL waybills in this sheet already exist -> REJECT completely! Do NOT save duplicate!
  if (newItems.length === 0) {
    return {
      saved: false,
      rejectedReason: duplicateItems.length > 0 ? 'ALL_DUPLICATE' : 'UNREADABLE_MANIFEST',
      manifest: Object.assign({ date: targetDate }, manifestData, { items: [] }),
      newItems: [],
      duplicateItems,
      totalReadCount: rawItems.length,
      declaredTotalCount: parseInt(manifestData.declaredTotalCount, 10) || 0,
      matchedCount: 0,
      unmatchedCount: 0
    };
  }

  if (imageDataUrl) {
    await saveCnImageToCloud(imgId, imageDataUrl, {
      imageType: 'MANIFEST',
      date: targetDate,
      carrier: manifestData.carrier,
      senderName
    });
  }

  const batchId = `QC_CN_MANIFEST_${targetDate}`;
  const existingBatch = await fetchCnBatchById(batchId);
  const existingManifests = Array.isArray(existingBatch && existingBatch.manifests)
    ? existingBatch.manifests
    : [];

  const manifestEntry = {
    id: manifestId,
    date: targetDate,
    weekId: getIsoWeekId(targetDate),
    time: nowTime,
    manifestImgId: imageDataUrl ? imgId : '',
    hasCloudImage: Boolean(imageDataUrl),
    documentTitle: manifestData.documentTitle || 'ใบนำส่งสินค้าตีกลับ',
    manifestNo: manifestData.manifestNo || '',
    documentDate: manifestData.documentDate || targetDate,
    carrier: manifestData.carrier || 'BEST Express',
    driverName: manifestData.driverName || '',
    vehiclePlate: manifestData.vehiclePlate || '',
    declaredTotalCount: manifestData.declaredTotalCount || rawItems.length,
    totalRows: newItems.length,
    items: newItems,
    notes: manifestData.notes || '',
    sourceChannel: options.sourceChannel || 'LINE_CN_GROUP',
    senderName,
    createdAt: new Date().toISOString()
  };

  const updatedManifests = [...existingManifests, manifestEntry];
  const totalWaybillsInBatch = updatedManifests.reduce((sum, m) => sum + ((m.items || []).length), 0);

  const payload = {
    batch_id: batchId,
    batch_name: `Return CN Manifests ${targetDate}`,
    source: 'QC_CN_MANIFEST',
    status: 'COMPLETED',
    total_skus: updatedManifests.length,
    total_units: totalWaybillsInBatch,
    total_material_cost: 0,
    imported_by: senderName,
    items_json: {
      date: targetDate,
      weekId: getIsoWeekId(targetDate),
      manifests: updatedManifests,
      updatedAt: new Date().toISOString(),
      updatedBy: senderName
    },
    updated_at: new Date().toISOString()
  };

  await supabaseRequest('production_batches?on_conflict=batch_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(payload)
  });

  // Check 14-day cross-day label scans to report instant match counts
  const scannedSet = new Set();
  recentScans.forEach((s) => {
    const t1 = normalizeTracking(s.cleanTracking || s.trackingNo || '');
    const t2 = normalizeTracking(s.cleanWaybill || s.waybillNo || '');
    const t3 = normalizeTracking(s.referenceTrackingNo || '');
    if (t1) scannedSet.add(t1);
    if (t2) scannedSet.add(t2);
    if (t3) scannedSet.add(t3);
  });

  let matchedCount = 0;
  newItems.forEach((it) => {
    if (scannedSet.has(it.cleanWaybill)) matchedCount++;
  });

  return {
    saved: true,
    rejectedReason: '',
    manifest: manifestEntry,
    newItems,
    duplicateItems,
    totalReadCount: rawItems.length,
    declaredTotalCount: parseInt(manifestData.declaredTotalCount, 10) || 0,
    matchedCount,
    unmatchedCount: Math.max(0, newItems.length - matchedCount)
  };
}

async function recordCnLabelScan(labelData, imageDataUrl, options = {}) {
  const targetDate = options.date || getTodayString();
  const nowTime = getNowTimeString();
  const rand3 = Math.floor(Math.random() * 900 + 100);
  const imgId = `CNL-${Date.now()}-${rand3}`;
  const senderName = options.senderName || 'กลุ่ม ของตีกลับ(CN)';

  // 1. Strict Quality Gate: Reject unreadable/incomplete labels (DO NOT pollute DB!)
  const quality = assessLabelReadability(labelData, options.ocrError);
  if (!quality.readable) {
    return {
      saved: false,
      rejectedReason: 'UNREADABLE_LABEL',
      unreadableReason: quality.reason,
      scan: labelData || {},
      isMatched: false,
      isDuplicate: false
    };
  }

  // 2. Strict Cross-Day Anti-Duplicate Gate (60-day lookback — NEVER insert duplicate!)
  const [historicalScans, recentManifests] = await Promise.all([
    fetchRecentCnScans(DEDUP_LOOKBACK_DAYS, targetDate),
    fetchRecentCnManifests(CROSS_DAY_MATCH_WINDOW_DAYS, targetDate)
  ]);

  const dupCheck = findDuplicateScanAcrossHistory(labelData, historicalScans);
  if (dupCheck.isDuplicate) {
    return {
      saved: false,
      rejectedReason: 'DUPLICATE_LABEL',
      isDuplicate: true,
      existingScan: dupCheck.existingScan,
      scan: labelData,
      isMatched: false
    };
  }

  const batchId = `QC_CN_SCAN_${targetDate}`;
  const existingBatch = await fetchCnBatchById(batchId);
  const existingScans = Array.isArray(existingBatch && existingBatch.scans)
    ? existingBatch.scans
    : [];

  const cleanTrk = normalizeTracking(labelData.cleanTracking || labelData.trackingNo || '');
  const cleanWb = normalizeTracking(labelData.cleanWaybill || labelData.waybillNo || cleanTrk);
  const cleanRef = normalizeTracking(labelData.referenceTrackingNo || '');
  const cleanOrd = normalizeOrderId(labelData.cleanOrderId || labelData.orderId || '');
  const scanId = `CNSCAN-${Date.now()}-${rand3}`;

  if (imageDataUrl) {
    await saveCnImageToCloud(imgId, imageDataUrl, {
      imageType: 'LABEL',
      date: targetDate,
      trackingNo: cleanTrk,
      orderId: cleanOrd,
      carrier: labelData.carrier,
      senderName
    });
  }

  // 3. 14-day cross-day match against QC_CN_MANIFEST_*
  let matchedManifest = null;
  let matchedManifestItem = null;

  for (const m of recentManifests) {
    const found = (m.items || []).find((it) => {
      const wb = normalizeTracking(it.cleanWaybill || it.waybillNo || '');
      if (!wb) return false;
      return (cleanTrk && wb === cleanTrk) || (cleanWb && wb === cleanWb) || (cleanRef && wb === cleanRef);
    });
    if (found) {
      matchedManifest = m;
      matchedManifestItem = found;
      break;
    }
  }

  const scanEntry = {
    id: scanId,
    scanDate: targetDate,
    weekId: getIsoWeekId(targetDate),
    scanTime: nowTime,
    firstScanTime: nowTime,
    trackingNo: cleanTrk || cleanWb,
    cleanTracking: cleanTrk || cleanWb,
    waybillNo: (matchedManifestItem && matchedManifestItem.cleanWaybill) || cleanWb || cleanTrk,
    cleanWaybill: (matchedManifestItem && matchedManifestItem.cleanWaybill) || cleanWb || cleanTrk,
    referenceTrackingNo: cleanRef,
    orderId: cleanOrd || '',
    cleanOrderId: cleanOrd || '',
    carrier: labelData.carrier || (matchedManifest && matchedManifest.carrier) || 'ไม่ระบุขนส่ง',
    platform: labelData.platform || 'ทั่วไป',
    sku: labelData.sku || '',
    productName: labelData.productName || '',
    qty: labelData.qty || 1,
    customerName: labelData.customerName || '',
    province: labelData.province || '',
    confidence: labelData.confidence || 'HIGH',
    notes: labelData.notes || '',
    labelImgId: imageDataUrl ? imgId : '',
    hasCloudImage: Boolean(imageDataUrl),
    matchedManifestId: matchedManifest ? matchedManifest.id : '',
    matchedManifestDate: matchedManifest ? matchedManifest.date : '',
    matchedManifestImgId: matchedManifest ? (matchedManifest.manifestImgId || '') : '',
    sourceChannel: options.sourceChannel || 'LINE_CN_GROUP',
    senderName,
    updatedAt: new Date().toISOString()
  };

  const nextScans = [...existingScans, scanEntry];

  const payload = {
    batch_id: batchId,
    batch_name: `Return CN Label Scans ${targetDate}`,
    source: 'QC_CN_SCAN',
    status: 'COMPLETED',
    total_skus: nextScans.length,
    total_units: nextScans.reduce((sum, s) => sum + (parseInt(s.qty, 10) || 1), 0),
    total_material_cost: 0,
    imported_by: senderName,
    items_json: {
      date: targetDate,
      weekId: getIsoWeekId(targetDate),
      scans: nextScans,
      updatedAt: new Date().toISOString(),
      updatedBy: senderName
    },
    updated_at: new Date().toISOString()
  };

  await supabaseRequest('production_batches?on_conflict=batch_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(payload)
  });

  return {
    saved: true,
    rejectedReason: '',
    scan: scanEntry,
    isMatched: Boolean(matchedManifest),
    matchedManifest,
    matchedManifestDate: matchedManifest ? matchedManifest.date : '',
    isDuplicate: false
  };
}

// ===========================================================================
// 4. LINE REPLY BUILDERS & EVENT HANDLERS
// ===========================================================================

function buildManifestReplyText(result) {
  if (result.rejectedReason === 'UNREADABLE_MANIFEST') {
    return [
      `❌ บอทอ่านเลข Waybill จากใบนำส่งนี้ไม่สำเร็จ!`,
      `━━━━━━━━━━━━━━`,
      `📸 กรุณาถ่ายรูป/ส่งไฟล์ "ใบนำส่งสินค้าตีกลับ (BSLA)" ให้ชัดเจน เต็มแผ่น ไม่เบลอ แล้วส่งเข้ามาใหม่อีกครั้งครับ`,
      `⛔ (ระบบยังไม่บันทึกรูปนี้ เพื่อป้องกันข้อมูลผิดพลาด)`
    ].join('\n');
  }

  const dups = Array.isArray(result.duplicateItems) ? result.duplicateItems : [];
  if (result.rejectedReason === 'ALL_DUPLICATE') {
    const dupLines = dups.slice(0, 20).map((d, i) =>
      `${i + 1}. ${d.cleanWaybill}${d.existingDate ? ` (เคยลง ${TrackerDB.formatThaiDateDisplay(d.existingDate)})` : ''}`
    );
    return [
      `🚫 แจ้งเตือนใบนำส่งซ้ำทั้งหมด! (ระบบไม่บันทึกซ้ำ)`,
      `━━━━━━━━━━━━━━`,
      `📋 เลข Waybill ทั้ง ${dups.length} รายการในใบนี้มีอยู่ในระบบแล้ว:`,
      ...dupLines,
      dups.length > 20 ? `... และอีก ${dups.length - 20} รายการ` : null,
      `━━━━━━━━━━━━━━`,
      `⛔ ระบบคัดกรองข้อมูลซ้ำออกให้เรียบร้อยแล้ว ไม่มีการลงซ้ำครับ`
    ].filter(Boolean).join('\n');
  }

  const m = result.manifest;
  const items = Array.isArray(m.items) ? m.items : [];
  const declared = parseInt(result.declaredTotalCount || m.declaredTotalCount, 10) || 0;
  const totalRead = parseInt(result.totalReadCount, 10) || (items.length + dups.length);
  const countMismatchLine = declared > 0 && totalRead !== declared
    ? `⚠️ คำเตือน: ท้ายใบระบุ ${declared} ชิ้น แต่ AI อ่านเลขได้ ${totalRead} รายการ — กรุณาตรวจเช็กความครบถ้วนหรือถ่ายส่งใหม่ครับ!`
    : null;

  const headerLines = [
    dups.length > 0
      ? `📋 บันทึก "ใบนำส่งสินค้าตีกลับ" สำเร็จ (คัดกรองเลขซ้ำออก ${dups.length} รายการ)`
      : `📋 บันทึก "ใบนำส่งสินค้าตีกลับ (Return Manifest)" สำเร็จ!`,
    `━━━━━━━━━━━━━━`,
    `📅 วันที่รับเข้า: ${TrackerDB.formatThaiDateDisplay(m.date)}`,
    `🚚 ขนส่ง: ${m.carrier || '-'}`,
    (m.driverName || m.vehiclePlate)
      ? `👤 คนขับ/ผู้ส่ง: ${m.driverName || '-'}${m.vehiclePlate ? ` • 🪪 ทะเบียน: ${m.vehiclePlate}` : ''}`
      : null,
    `📦 บันทึกเลข Waybill ใหม่ทั้งหมด: ${items.length} รายการ`,
    countMismatchLine,
    `━━━━━━━━━━━━━━`
  ].filter(Boolean);

  const waybillLines = items.map((it, i) => {
    const remarkPart = it.remark ? ` (${it.remark})` : '';
    return `${i + 1}. ${it.cleanWaybill}${remarkPart}`;
  });

  const dupSection = dups.length > 0
    ? [
        `━━━━━━━━━━━━━━`,
        `🚫 คัดกรองเลขซ้ำออก (ห้ามนำลงซ้ำ): ${dups.length} รายการ`,
        ...dups.slice(0, 10).map((d) => `• ${d.cleanWaybill}${d.existingDate ? ` (เคยลง ${TrackerDB.formatThaiDateDisplay(d.existingDate)})` : ''}`),
        dups.length > 10 ? `... และซ้ำอีก ${dups.length - 10} รายการ` : null
      ].filter(Boolean)
    : [];

  const footerLines = [
    `━━━━━━━━━━━━━━`,
    `✅ จับคู่กับรูปลาเบลแล้ว: ${result.matchedCount} รายการ`,
    `⏳ รอถ่ายรูปลาเบลบนตัวสินค้า: ${result.unmatchedCount} รายการ`
  ];

  const fullText = [...headerLines, ...waybillLines, ...dupSection, ...footerLines].join('\n');
  if (fullText.length <= 4800) return fullText;
  return fullText.slice(0, 4700) + `\n... (แสดงเพิ่มเติมทั้งหมดบนเว็บ Return CN Tracker)`;
}

function buildLabelReplyText(result, ocrError) {
  if (ocrError || result.rejectedReason === 'UNREADABLE_LABEL') {
    const reason = result.unreadableReason || (ocrError ? String(ocrError.message || '').slice(0, 90) : 'อ่านเลข Tracking บนใบลาเบลไม่ชัด');
    return [
      `❌ บอทอ่านใบลาเบลนี้ไม่ออก / ข้อมูลไม่สมบูรณ์!`,
      `━━━━━━━━━━━━━━`,
      `⚠️ สาเหตุ: ${reason}`,
      `📸 กรุณาถ่ายรูป "ใบลาเบลที่สมบูรณ์" ให้เห็นบาร์โค้ดและเลข Tracking ชัดเจน (ไม่เบลอ ไม่พับ ไม่ย้อนแสง) แล้วส่งมาใหม่อีกครั้งครับ`,
      `⛔ (ระบบยังไม่บันทึกรูปนี้ลงฐานข้อมูล เพื่อป้องกันข้อมูลผิดพลาด)`
    ].join('\n');
  }

  if (result.rejectedReason === 'DUPLICATE_LABEL' || result.isDuplicate) {
    const ex = result.existingScan || {};
    const trk = (result.scan && (result.scan.trackingNo || result.scan.cleanTracking)) || ex.trackingNo || '-';
    const prevDate = ex.scanDate ? TrackerDB.formatThaiDateDisplay(ex.scanDate) : 'ก่อนหน้านี้';
    const prevTime = ex.firstScanTime || ex.scanTime ? ` เวลา ${String(ex.firstScanTime || ex.scanTime).slice(0, 5)} น.` : '';
    return [
      `🚫 แจ้งเตือนข้อมูลซ้ำ! (ระบบคัดกรองออกแล้ว ไม่บันทึกซ้ำ)`,
      `━━━━━━━━━━━━━━`,
      `🔢 เลขพัสดุ: ${trk}`,
      ex.orderId ? `🧾 Order ID: ${ex.orderId}` : null,
      `📅 เคยบันทึกไว้แล้วเมื่อ: ${prevDate}${prevTime}`,
      `━━━━━━━━━━━━━━`,
      `⛔ ห้ามนำข้อมูลซ้ำลงระบบ (ข้อมูลเดิมยังคงอยู่ในระบบเรียบร้อยครับ)`
    ].filter(Boolean).join('\n');
  }

  const s = result.scan;
  const matchLine = result.isMatched
    ? `✅ จับคู่ตรงกับใบนำส่งแล้ว${result.matchedManifestDate ? ` (ใบนำส่งวันที่ ${TrackerDB.formatThaiDateDisplay(result.matchedManifestDate)})` : ''}`
    : `⚠️ จับคู่กับใบนำส่งไม่ได้! ยังไม่พบเลขนี้ในใบนำส่งตีกลับย้อนหลัง ${CROSS_DAY_MATCH_WINDOW_DAYS} วัน\n💡 กรุณาตรวจสอบว่าส่งใบนำส่ง (BSLA) รอบนี้เข้ามาแล้วหรือยัง หรือตรวจเลขพัสดุบนลาเบลอีกครั้งครับ`;

  const missingInfoHint = (!s.orderId && !s.sku)
    ? `ℹ️ หมายเหตุ: อ่าน Order ID / รุ่นสินค้าไม่ได้ (หากลาเบลขาด/เลือน แอดมินสามารถรีเช็กเติมเพิ่มบนหน้าเว็บได้ครับ)`
    : null;

  const lines = [
    `🏷️ บันทึกรูปลาเบลสินค้าตีกลับสำเร็จ!`,
    `━━━━━━━━━━━━━━`,
    `🔢 Tracking / Waybill: ${s.trackingNo || '-'}`,
    s.referenceTrackingNo ? `🔗 อ้างอิงเลขเดิม: ${s.referenceTrackingNo}` : null,
    `🧾 Order ID: ${s.orderId || '-'}`,
    `🚚 ขนส่ง: ${s.carrier || '-'} (${s.platform || 'ทั่วไป'})`,
    `🛋 รุ่น/SKU: ${s.sku || '-'} (x${s.qty || 1})`,
    `━━━━━━━━━━━━━━`,
    matchLine,
    missingInfoHint
  ].filter(Boolean);

  return lines.join('\n');
}

async function handleCnSummaryCommand() {
  const today = getTodayString();
  const weekId = getIsoWeekId(today);
  const [manifests, scans] = await Promise.all([
    fetchRecentCnManifests(CROSS_DAY_MATCH_WINDOW_DAYS, today),
    fetchRecentCnScans(CROSS_DAY_MATCH_WINDOW_DAYS, today)
  ]);

  const weekManifestWaybills = new Set();
  manifests.filter((m) => getIsoWeekId(m.date) === weekId).forEach((m) => {
    (m.items || []).forEach((it) => {
      if (it.cleanWaybill) weekManifestWaybills.add(it.cleanWaybill);
    });
  });

  const allRecentManifestWaybills = new Set();
  manifests.forEach((m) => {
    (m.items || []).forEach((it) => {
      if (it.cleanWaybill) allRecentManifestWaybills.add(it.cleanWaybill);
    });
  });

  const weekScans = scans.filter((s) => getIsoWeekId(s.scanDate) === weekId);
  const weekScanSet = new Set();
  weekScans.forEach((s) => {
    if (s.cleanTracking) weekScanSet.add(s.cleanTracking);
    if (s.cleanWaybill) weekScanSet.add(s.cleanWaybill);
    if (s.referenceTrackingNo) weekScanSet.add(s.referenceTrackingNo);
  });

  let matched = 0;
  let manifestOnly = 0;
  weekManifestWaybills.forEach((wb) => {
    if (weekScanSet.has(wb)) matched++;
    else manifestOnly++;
  });

  let labelOnly = 0;
  weekScans.forEach((s) => {
    const hit = allRecentManifestWaybills.has(s.cleanTracking) ||
      allRecentManifestWaybills.has(s.cleanWaybill) ||
      (s.referenceTrackingNo && allRecentManifestWaybills.has(s.referenceTrackingNo));
    if (!hit) labelOnly++;
  });

  return [
    `📦 สรุปสินค้าตีกลับ (Return CN) รอบสัปดาห์ ${weekId}`,
    `━━━━━━━━━━━━━━`,
    `📋 เลขพัสดุในใบนำส่งตีกลับ: ${weekManifestWaybills.size} ชิ้น`,
    `🏷️ รูปลาเบลสินค้าตีกลับที่ถ่ายแล้ว: ${weekScans.length} ชิ้น`,
    `━━━━━━━━━━━━━━`,
    `✅ ครบคู่ (มีใบนำส่ง + มีรูปลาเบล): ${matched} ชิ้น`,
    `⚠️ มีในใบนำส่ง แต่ขาดรูปลาเบล: ${manifestOnly} ชิ้น`,
    `⚠️ มีรูปลาเบล แต่ไม่พบในใบนำส่ง: ${labelOnly} ชิ้น`
  ].join('\n');
}

async function handleCnImageBuffer(base64Data, contentType, { geminiApiKey, geminiModel, senderName } = {}) {
  const imageDataUrl = `data:${contentType};base64,${base64Data}`;
  let classified = null;
  let ocrError = null;

  try {
    classified = await classifyAndExtractCnImageWithGemini(base64Data, contentType, geminiApiKey, geminiModel);
  } catch (err) {
    ocrError = err;
    return {
      category: 'UNREADABLE',
      result: { saved: false, rejectedReason: 'UNREADABLE_LABEL', unreadableReason: `AI ประมวลผลไม่สำเร็จ (${String(err.message || '').slice(0, 70)})` },
      replyText: buildLabelReplyText({ rejectedReason: 'UNREADABLE_LABEL', unreadableReason: 'ระบบ AI อ่านภาพไม่สำเร็จชั่วคราว' }, err)
    };
  }

  if (classified.imageCategory === 'OTHER') {
    return {
      category: 'OTHER',
      result: { saved: false, rejectedReason: 'OTHER_IMAGE' },
      replyText: ''
    };
  }

  if (classified.imageCategory === 'RETURN_MANIFEST') {
    const manifestResult = await recordCnManifest(classified.manifestData, imageDataUrl, {
      sourceChannel: 'LINE_CN_GROUP',
      senderName: senderName || 'กลุ่ม ของตีกลับ(CN)'
    });
    return {
      category: 'RETURN_MANIFEST',
      result: manifestResult,
      replyText: buildManifestReplyText(manifestResult)
    };
  }

  const labelResult = await recordCnLabelScan(classified.labelData, imageDataUrl, {
    sourceChannel: 'LINE_CN_GROUP',
    senderName: senderName || 'กลุ่ม ของตีกลับ(CN)',
    ocrError
  });
  return {
    category: 'RETURN_LABEL',
    result: labelResult,
    replyText: buildLabelReplyText(labelResult, ocrError)
  };
}

module.exports = {
  CN_CONFIG_BATCH_ID,
  CROSS_DAY_MATCH_WINDOW_DAYS,
  DEDUP_LOOKBACK_DAYS,
  getTodayString,
  getIsoWeekId,
  isRegisterCnGroupCommand,
  isCnSummaryCommand,
  isValidTrackingCode,
  assessLabelReadability,
  findDuplicateScanAcrossHistory,
  partitionManifestDuplicates,
  fetchCnConfig,
  saveCnConfig,
  classifyAndExtractCnImageWithGemini,
  normalizeManifestResult,
  normalizeReturnLabelResult,
  saveCnImageToCloud,
  fetchRecentCnManifests,
  fetchRecentCnScans,
  recordCnManifest,
  recordCnLabelScan,
  buildManifestReplyText,
  buildLabelReplyText,
  handleCnSummaryCommand,
  handleCnImageBuffer
};
