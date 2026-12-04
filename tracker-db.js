/**
 * QueenCosy Parcel Label AI Tracker & 3-Way Re-Check Database Engine (tracker-db.js)
 * Works in both Browser (window.TrackerDB) and Node.js Serverless (module.exports)
 *
 * Features:
 * 1. Read-Only integration with daily-parcel-checker (QC_PARCEL_DATA_<YYYY-MM-DD>)
 * 2. Isolated Cloud Namespaces:
 *    - QC_LABEL_CONFIG_V1          (source: QC_LABEL_CONFIG)
 *    - QC_LABEL_SCAN_<YYYY-MM-DD>  (source: QC_LABEL_SCAN)
 *    - QC_LABEL_ORDERS_<YYYY-MM-DD>(source: QC_LABEL_ORDERS)
 *    - QC_LABEL_IMG_<scanId>       (source: QC_LABEL_IMAGE) - Separated from metadata for < 0.5s sync
 * 3. Strict 1 Tracking = 1 Record per day deduplication (deduplicateLabelScans)
 * 4. 3-Way Reconciliation Engine (reconcileThreeWayStatus):
 *    - VERIFIED_ALL    (ครบ 3 ทาง: มีออเดอร์ + ยิง QR แล้ว + มีรูปถ่ายใบลาเบล)
 *    - PHOTO_ONLY      (มีรูปถ่ายลาเบล แต่ยังไม่ยิง QR)
 *    - QR_ONLY         (ยิง QR แล้ว แต่ยังไม่มีรูปถ่ายลาเบล)
 *    - ORDER_PENDING   (มีออเดอร์ แต่ยังไม่ยิง QR และยังไม่มีรูปถ่าย)
 *    - UNMATCHED_PHOTO (มีรูปถ่ายลาเบล แต่ไม่พบในไฟล์คำสั่งซื้อ)
 * 5. Gemini Vision AI OCR for Thai Shipping Labels (SPX, Flash, J&T, KEX, LEX, BEST, Thailand Post)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TrackerDB = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_SUPABASE_URL = 'https://yercmidyvfetvbbrewlf.supabase.co';
  const DEFAULT_SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InllcmNtaWR5dmZldHZiYnJld2xmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg2MTA4MzUsImV4cCI6MjEwNDE4NjgzNX0.7tGbXNoogdLh6UQOJBJe9MABmY7W5J1aixPLJSXGSGk';
  const DEFAULT_GEMINI_MODEL = 'gemini-flash-latest';

  const STORAGE_KEYS = {
    CONFIG: 'qc_label_tracker_config_v1',
    DAILY_CACHE_PREFIX: 'qc_label_tracker_daily_v1_'
  };

  // Follow-up Delivery Status Definitions (for Tab 3 Next-Day Follow-up Staff)
  const FOLLOW_UP_STATUSES = {
    PENDING_PICKUP: {
      code: 'PENDING_PICKUP',
      label: '⏳ รอขนส่งรับเข้าระบบ',
      shortLabel: 'รอเข้าระบบ',
      badgeClass: 'bg-slate-100 text-slate-700 border-slate-300'
    },
    IN_TRANSIT: {
      code: 'IN_TRANSIT',
      label: '🚚 ส่งออกแล้ว / กำลังเดินทาง',
      shortLabel: 'กำลังเดินทาง',
      badgeClass: 'bg-sky-50 text-sky-700 border-sky-300'
    },
    OUT_FOR_DELIVERY: {
      code: 'OUT_FOR_DELIVERY',
      label: '📦 กำลังนำจ่ายปลายทาง',
      shortLabel: 'กำลังนำจ่าย',
      badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-300'
    },
    DELIVERED: {
      code: 'DELIVERED',
      label: '✅ จัดส่งสำเร็จ',
      shortLabel: 'จัดส่งสำเร็จ',
      badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-300'
    },
    ISSUE: {
      code: 'ISSUE',
      label: '🚨 ติดปัญหา / พัสดุค้าง / ต้องติดตามด่วน',
      shortLabel: 'ติดปัญหา/ตามด่วน',
      badgeClass: 'bg-rose-100 text-rose-800 border-rose-400'
    },
    RETURNED: {
      code: 'RETURNED',
      label: '↩️ ตีกลับ',
      shortLabel: 'พัสดุตีกลับ',
      badgeClass: 'bg-amber-100 text-amber-900 border-amber-400'
    }
  };

  // QueenCosy Sofa & Furniture Master SKU Catalog for smart product matching
  const QUEENCOSY_SKU_CATALOG = [
    { code: 'mn', name: 'โซฟาตัวแอลมินิมอล (MN)', keywords: ['mn', 'mnh', 'mncf', 'mnn', 'mnpy', 'แอลมินิมอล', 'ตัวแอล'] },
    { code: 'ln3', name: 'โซฟา 3 ที่นั่งกระดุมวางแก้ว (LN3)', keywords: ['ln3', 'กระดุมวางแก้ว'] },
    { code: 'rcs', name: 'โซฟาเบดปรับนอนเรียบ (RCS)', keywords: ['rcs', 'ปรับนอนเรียบ', 'เบดเรียบ'] },
    { code: 'rc', name: 'โซฟาเบดปรับนอนดึงกระดุม (RC)', keywords: ['rc', 'rcii', 'rch', 'rcn', 'rcw', 'เบดปรับนอน'] },
    { code: 'bs3s', name: 'โซฟา 3 ที่นั่งเรียบมีแขน (BS3S)', keywords: ['bs3s', '3ที่นั่งเรียบมีแขน'] },
    { code: 'bs3', name: 'โซฟา 3 ที่นั่งท้าวแขน (BS3)', keywords: ['bs3', '3ที่นั่งท้าวแขน', '311'] },
    { code: 'rss', name: 'โซฟาเบดหัวกระดกเรียบ (RSS)', keywords: ['rss', 'หัวกระดกเรียบ'] },
    { code: 'rs', name: 'โซฟาเบดหัวกระดก (RS)', keywords: ['rs', 'rsii', 'rsh', 'rsn', 'rsw', 'หัวกระดก'] },
    { code: 'lz', name: 'โซฟา 3 ที่นั่งเบาะกระดุมเล็ก (LZ)', keywords: ['lz', 'กระดุมเล็ก'] },
    { code: 'lu3', name: 'โซฟา 3 ที่นั่งวางแก้วเรียบ (LU3)', keywords: ['lu3', 'วางแก้วเรียบ'] },
    { code: 'bs2', name: 'โซฟา 2 ที่นั่งท้าวแขน (BS2)', keywords: ['bs2', '2ที่นั่งท้าวแขน'] },
    { code: 'cs3', name: 'โซฟา 3 ที่นั่งเรียบเบาะใหญ่ (CS3)', keywords: ['cs3', 'เรียบเบาะใหญ่ 3'] },
    { code: 'cs2', name: 'โซฟา 2 ที่นั่งเรียบเบาะใหญ่ (CS2)', keywords: ['cs2', 'เรียบเบาะใหญ่ 2'] },
    { code: 'cu', name: 'เก้าอี้สตูลเหลี่ยม (CU)', keywords: ['cu', 'สตูลเหลี่ยม', 'สตูลสี่เหลี่ยม'] },
    { code: 'cl', name: 'เก้าอี้สตูลกลม (CL)', keywords: ['cl', 'สตูลกลม'] },
    { code: 'rv3', name: 'ผ้าเปลี่ยนผิวโซฟา 3 ที่นั่ง (RV3)', keywords: ['rv3', 'ผ้าคลุม 3'] },
    { code: 'rv2', name: 'ผ้าเปลี่ยนผิวโซฟา 2 ที่นั่ง (RV2)', keywords: ['rv2', 'ผ้าคลุม 2'] },
    { code: 'pl', name: 'หมอนอิง (PL)', keywords: ['pl', 'plcf', 'plh', 'pln', 'plpy', 'หมอนอิง'] }
  ];

  // In-memory Image Cache for ultra-fast repeated previews
  const memoryImageCache = new Map();

  // ===========================================================================
  // 1. DATE, TRACKING & CARRIER UTILITIES
  // ===========================================================================

  function getTodayString() {
    // Use Thailand timezone (UTC+7) safely in both Browser and Vercel Node.js
    const now = new Date(Date.now() + 7 * 3600 * 1000);
    return now.toISOString().slice(0, 10);
  }

  function adjustDateString(dateStr, offsetDays) {
    const base = dateStr || getTodayString();
    const parts = base.split('-').map(Number);
    const dt = new Date(Date.UTC(parts[0], (parts[1] || 1) - 1, (parts[2] || 1) + offsetDays));
    return dt.toISOString().slice(0, 10);
  }

  function formatThaiDateDisplay(isoDateStr) {
    if (!isoDateStr) return '-';
    const parts = String(isoDateStr).slice(0, 10).split('-');
    if (parts.length < 3) return isoDateStr;
    const y = parseInt(parts[0], 10);
    const beYear = y < 2400 ? y + 543 : y;
    const m = parseInt(parts[1], 10) - 1;
    const d = parseInt(parts[2], 10);
    const thaiMonths = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
    return `${d} ${thaiMonths[m] || ''} ${beYear}`;
  }

  function normalizeYearToCE(rawYearNum) {
    let y = parseInt(rawYearNum, 10);
    if (isNaN(y)) return new Date().getFullYear();
    if (y > 200000) {
      // Fix typo like 202569 -> 2569
      y = parseInt(String(y).slice(-4), 10);
    }
    if (y >= 2400) {
      return y - 543; // 4-digit Buddhist Era (e.g. 2569 -> 2026)
    }
    if (y >= 1900 && y < 2400) {
      return y; // 4-digit Christian Era (e.g. 2026 -> 2026)
    }
    if (y >= 60 && y <= 99) {
      return y + 2500 - 543; // 2-digit Buddhist Era (e.g. 69 -> 2569 -> 2026)
    }
    if (y >= 0 && y < 60) {
      return y + 2000; // 2-digit Christian Era (e.g. 26 -> 2026)
    }
    return y;
  }

  /**
   * Smart Auto-Date Detector from Filename or Sheet Name (supports both พ.ศ. and ค.ศ.)
   * Examples supported:
   *  - "3.11.69.xlsx", "คำสั่งซื้อ 3.11.69.xlsx", "03.11.2569.xlsx" -> "2026-11-03"
   *  - "3.11.26.xlsx", "03-11-2026.csv", "3_11_69.xlsx" -> "2026-11-03"
   *  - "2026-11-03.xlsx", "2569-11-03.xlsx" -> "2026-11-03"
   *  - "3 พ.ย. 69", "3 พฤศจิกายน 2569" -> "2026-11-03"
   */
  function extractDateFromFilename(filename) {
    if (!filename) return null;
    // Strip common file extensions first
    const cleanName = String(filename)
      .trim()
      .replace(/\.(xlsx|xls|csv|txt|jpg|jpeg|png|webp)$/i, '');

    // Pattern 1: YYYY-MM-DD or YYYY.MM.DD or YYYY_MM_DD (4-digit year first, CE or BE)
    const mYMD = cleanName.match(/(?:^|[^\d])(20\d{2}|25\d{2})[\.\-_\/](\d{1,2})[\.\-_\/](\d{1,2})(?:$|[^\d])/);
    if (mYMD) {
      const y = normalizeYearToCE(mYMD[1]);
      const m = parseInt(mYMD[2], 10);
      const d = parseInt(mYMD[3], 10);
      if (d >= 1 && d <= 31 && m >= 1 && m <= 12) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    // Pattern 2: D.M.YY or DD.MM.YYYY or D-M-YY or D_M_YY (e.g. 3.11.69, 3.11.2569, 3.11.26, 3.11.2026, 2.10.202569)
    const mDMY = cleanName.match(/(?:^|[^\d])(\d{1,2})[\.\-_\/](\d{1,2})[\.\-_\/](\d{2,6})(?:$|[^\d])/);
    if (mDMY) {
      const d = parseInt(mDMY[1], 10);
      const m = parseInt(mDMY[2], 10);
      const y = normalizeYearToCE(mDMY[3]);
      if (d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 2020 && y <= 2040) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    // Pattern 3: Thai month names (e.g. "3 พ.ย. 69", "3 พย 2569", "3 พฤศจิกายน 2026")
    const thaiMonthMap = [
      { m: 1, kws: ['ม.ค.', 'มค', 'มกรา'] },
      { m: 2, kws: ['ก.พ.', 'กพ', 'กุมภา'] },
      { m: 3, kws: ['มี.ค.', 'มีค', 'มีนา'] },
      { m: 4, kws: ['เม.ย.', 'เมย', 'เมษา'] },
      { m: 5, kws: ['พ.ค.', 'พค', 'พฤษภา'] },
      { m: 6, kws: ['มิ.ย.', 'มิย', 'มิถุนา'] },
      { m: 7, kws: ['ก.ค.', 'กค', 'กรกฎา'] },
      { m: 8, kws: ['ส.ค.', 'สค', 'สิงหา'] },
      { m: 9, kws: ['ก.ย.', 'กย', 'กันยา'] },
      { m: 10, kws: ['ต.ค.', 'ตค', 'ตุลา'] },
      { m: 11, kws: ['พ.ย.', 'พย', 'พฤศจิกา'] },
      { m: 12, kws: ['ธ.ค.', 'ธค', 'ธันวา'] }
    ];
    for (const tm of thaiMonthMap) {
      for (const kw of tm.kws) {
        const escapedKw = kw.replace(/\./g, '\\.');
        const re = new RegExp(`(\\d{1,2})\\s*${escapedKw}[\\S\\s]{0,6}?(\\d{2,4})`);
        const match = cleanName.match(re);
        if (match) {
          const d = parseInt(match[1], 10);
          const y = normalizeYearToCE(match[2]);
          if (d >= 1 && d <= 31 && y >= 2020 && y <= 2040) {
            return `${y}-${String(tm.m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          }
        }
      }
    }

    return null;
  }

  function parseDateCell(cellVal) {
    if (cellVal === null || cellVal === undefined || cellVal === '') return '';
    // Excel serial date number (e.g. 46000)
    if (typeof cellVal === 'number' && cellVal > 35000 && cellVal < 65000) {
      const utcDays = Math.floor(cellVal - 25569);
      const dt = new Date(utcDays * 86400 * 1000);
      if (!isNaN(dt.getTime())) {
        let y = dt.getUTCFullYear();
        if (y >= 2400) y -= 543;
        const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
        const d = String(dt.getUTCDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
      }
    }

    const str = String(cellVal).trim();
    if (!str) return '';

    // YYYY-MM-DD or YYYY/MM/DD
    const ym = str.match(/^(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})/);
    if (ym) {
      const y = normalizeYearToCE(ym[1]);
      const m = parseInt(ym[2], 10);
      const d = parseInt(ym[3], 10);
      if (d >= 1 && d <= 31 && m >= 1 && m <= 12) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    // DD/MM/YYYY or D.M.YY or DD-MM-YYYY
    const dm = str.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})/);
    if (dm) {
      const d = parseInt(dm[1], 10);
      const m = parseInt(dm[2], 10);
      const y = normalizeYearToCE(dm[3]);
      if (d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 2020 && y <= 2040) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    return extractDateFromFilename(str) || '';
  }

  function normalizeTracking(str) {
    if (!str) return '';
    return String(str)
      .replace(/[\s\u00A0\u200B-\u200D\uFEFF\-]/g, '')
      .toUpperCase();
  }

  function normalizeOrderId(str) {
    if (!str) return '';
    return String(str)
      .replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, '')
      .toUpperCase();
  }

  function detectCarrier(rawTracking, explicitCarrier) {
    if (explicitCarrier) {
      const exp = String(explicitCarrier).trim();
      const upper = exp.toUpperCase();
      if (upper.includes('SPX') || upper.includes('SHOPEE')) return 'Shopee Xpress (SPX)';
      if (upper.includes('FLASH')) return 'Flash Express';
      if (upper.includes('J&T') || upper.includes('JNT') || upper.includes('JT')) return 'J&T Express';
      if (upper.includes('KEX') || upper.includes('KERRY')) return 'KEX Express';
      if (upper.includes('LEX') || upper.includes('LAZADA')) return 'LEX (Lazada Express)';
      if (upper.includes('BEST')) return 'BEST Express';
      if (upper.includes('POST') || upper.includes('ไปรษณีย์') || upper.includes('EMS')) return 'ไปรษณีย์ไทย';
      if (upper.includes('DHL')) return 'DHL eCommerce';
      if (exp && !/^\d+$/.test(exp) && !exp.startsWith('Qs-') && exp !== '1') {
        return exp;
      }
    }

    const clean = normalizeTracking(rawTracking);
    if (!clean) return 'ไม่ระบุขนส่ง';
    if (/^SPXTH/i.test(clean)) return 'Shopee Xpress (SPX)';
    if (/^(THT|TH\d{9,}|TH[A-Z0-9]{8,})/i.test(clean)) return 'Flash Express';
    if (/^(66\d{12}|\d{14})$/.test(clean) && clean.startsWith('66')) return 'BEST Express';
    if (/^330\d{12}$/.test(clean)) return 'BEST Express';
    if (/^(82\d{10}|61\d{10}|7\d{11}|JNT|JT)/i.test(clean)) return 'J&T Express';
    if (/^(KER|KEX|SDOF|SHP\d+)/i.test(clean)) return 'KEX Express';
    if (/^(LEX|LXAD)/i.test(clean)) return 'LEX (Lazada Express)';
    if (/^(E[A-Z]\d{9}TH|R[A-Z]\d{9}TH|P[A-Z]\d{9}TH|JA\d+TH)/i.test(clean)) return 'ไปรษณีย์ไทย';
    return 'Flash Express';
  }

  function detectPlatform(orderId, explicitPlatform, rawCarrier) {
    if (explicitPlatform) {
      const p = String(explicitPlatform).trim();
      const u = p.toUpperCase();
      if (u.includes('SHOPEE')) return 'Shopee';
      if (u.includes('TIKTOK')) return 'TikTok Shop';
      if (u.includes('LAZADA')) return 'Lazada';
      if (u.includes('LINE') || u.includes('FACEBOOK') || u.includes('FB') || u.includes('เพจ')) return 'เพจร้าน / LINE';
      if (p) return p;
    }
    const cleanOrd = normalizeOrderId(orderId);
    if (/^\d{18,20}$/.test(cleanOrd) && cleanOrd.startsWith('5')) return 'TikTok Shop';
    if (/^\d{6}[A-Z0-9]{8}$/.test(cleanOrd)) return 'Shopee';
    if (/^\d{15,16}$/.test(cleanOrd)) return 'Lazada';
    const c = String(rawCarrier || '').toUpperCase();
    if (c.includes('SPX') || c.includes('SHOPEE')) return 'Shopee';
    if (c.includes('LEX') || c.includes('LAZADA')) return 'Lazada';
    return 'ทั่วไป';
  }

  function getCarrierTrackingUrl(carrier, trackingId) {
    const clean = normalizeTracking(trackingId);
    const c = String(carrier || '').toUpperCase();

    if (c.includes('SPX') || c.includes('SHOPEE') || clean.startsWith('SPXTH')) {
      return `https://spx.co.th/th/track?${encodeURIComponent(clean)}`;
    }
    if (c.includes('FLASH') || clean.startsWith('TH')) {
      return `https://www.flashexpress.co.th/fle/tracking?se=${encodeURIComponent(clean)}`;
    }
    if (c.includes('J&T') || c.includes('JNT') || c.includes('JT')) {
      return `https://www.jtexpress.co.th/service/track?waybillNo=${encodeURIComponent(clean)}`;
    }
    if (c.includes('KEX') || c.includes('KERRY')) {
      return `https://th.kex-express.com/th/track/?track=${encodeURIComponent(clean)}`;
    }
    if (c.includes('BEST')) {
      return `https://www.best-inc.co.th/track?bills=${encodeURIComponent(clean)}`;
    }
    if (c.includes('LEX') || c.includes('LAZADA')) {
      return `https://tracker.lel.asia/tracker?trackingNumber=${encodeURIComponent(clean)}`;
    }
    if (c.includes('ไปรษณีย์') || c.includes('POST') || c.includes('EMS')) {
      return `https://track.thailandpost.co.th/?trackNumber=${encodeURIComponent(clean)}`;
    }
    return `https://www.google.com/search?q=${encodeURIComponent((carrier || 'เช็คพัสดุ') + ' ' + clean)}`;
  }

  // ===========================================================================
  // 2. DEDUPLICATION & 3-WAY RECONCILIATION ENGINE
  // ===========================================================================

  function deduplicateOrderArray(arr) {
    if (!Array.isArray(arr)) return [];
    const byKey = new Map();

    arr.forEach((o) => {
      if (!o) return;
      const cleanTrk = normalizeTracking(o.cleanTracking || o.trackingId || '');
      const cleanOrd = normalizeOrderId(o.orderId || '');
      const sku = String(o.sku || '').trim();
      if (!cleanTrk && !cleanOrd && !sku) return;

      const key = cleanTrk
        ? `TRK:${cleanTrk}|${sku}`
        : `ORD:${cleanOrd}|${sku}`;

      if (!byKey.has(key)) {
        byKey.set(key, Object.assign({}, o, {
          cleanTracking: cleanTrk,
          trackingId: o.trackingId ? String(o.trackingId).trim() : cleanTrk,
          orderId: o.orderId ? String(o.orderId).trim() : '',
          carrier: detectCarrier(cleanTrk, o.carrier),
          platform: detectPlatform(o.orderId, o.platform, o.carrier)
        }));
      } else {
        const existing = byKey.get(key);
        if (!existing.cleanTracking && cleanTrk) {
          existing.cleanTracking = cleanTrk;
          existing.trackingId = o.trackingId || cleanTrk;
        }
        if (!existing.orderId && o.orderId) existing.orderId = String(o.orderId).trim();
        if (!existing.customerName && o.customerName) existing.customerName = o.customerName;
        if (!existing.province && o.province) existing.province = o.province;
        if (!existing.sku && o.sku) existing.sku = o.sku;
        if (o.isCancelled !== undefined) existing.isCancelled = o.isCancelled;
      }
    });

    return Array.from(byKey.values());
  }

  /**
   * Enforces strict rule: 1 Tracking Number (or Order ID if tracking unreadable) = 1 Record per day.
   * If a parcel label is photographed again on the same day, updates the existing entry in-place
   * while preserving existing ID and follow-up tracking notes unless newer data is provided.
   */
  function deduplicateLabelScans(scans) {
    if (!Array.isArray(scans)) return [];
    const mapByKey = new Map();

    scans.forEach((raw) => {
      if (!raw) return;
      const cleanTrk = normalizeTracking(raw.cleanTracking || raw.trackingId || '');
      const cleanOrd = normalizeOrderId(raw.orderId || '');
      const fallbackId = String(raw.id || '').trim();

      const dedupKey = cleanTrk
        ? `TRK:${cleanTrk}`
        : (cleanOrd ? `ORD:${cleanOrd}` : `ID:${fallbackId || Math.random()}`);

      const normalizedItem = Object.assign({}, raw, {
        id: raw.id || `LBL-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
        trackingId: raw.trackingId ? String(raw.trackingId).trim() : cleanTrk,
        cleanTracking: cleanTrk,
        referenceTrackingId: normalizeTracking(raw.referenceTrackingId || raw.parentTracking || ''),
        masterWaybill: normalizeTracking(raw.masterWaybill || ''),
        splitBoxLabel: String(raw.splitBoxLabel || '').trim(),
        orderId: raw.orderId ? String(raw.orderId).trim() : '',
        cleanOrderId: cleanOrd,
        carrier: detectCarrier(cleanTrk, raw.carrier),
        platform: detectPlatform(raw.orderId, raw.platform, raw.carrier),
        sku: String(raw.sku || raw.productName || '').trim(),
        productName: String(raw.productName || raw.sku || '').trim(),
        qty: parseInt(raw.qty, 10) || 1,
        customerName: String(raw.customerName || '').trim(),
        province: String(raw.province || '').trim(),
        followUpStatus: raw.followUpStatus || 'PENDING_PICKUP',
        currentHub: String(raw.currentHub || '').trim(),
        followUpNote: String(raw.followUpNote || '').trim(),
        checkedBy: String(raw.checkedBy || '').trim(),
        checkedAt: raw.checkedAt || '',
        duplicateCount: parseInt(raw.duplicateCount, 10) || 0,
        firstScanTime: raw.firstScanTime || raw.scanTime || '',
        duplicateHistory: Array.isArray(raw.duplicateHistory) ? raw.duplicateHistory : []
      });

      if (!mapByKey.has(dedupKey)) {
        mapByKey.set(dedupKey, normalizedItem);
      } else {
        const prev = mapByKey.get(dedupKey);
        const isDistinctScanId = Boolean(prev.id && normalizedItem.id && prev.id !== normalizedItem.id);
        const mergedDupCount = isDistinctScanId
          ? (prev.duplicateCount || 0) + (normalizedItem.duplicateCount || 0) + 1
          : Math.max(prev.duplicateCount || 0, normalizedItem.duplicateCount || 0);
        const firstTime = prev.firstScanTime || prev.scanTime || normalizedItem.firstScanTime || normalizedItem.scanTime || '';

        let mergedHistory = Array.isArray(normalizedItem.duplicateHistory) && normalizedItem.duplicateHistory.length > 0
          ? normalizedItem.duplicateHistory
          : (Array.isArray(prev.duplicateHistory) ? prev.duplicateHistory : []);
        if (isDistinctScanId && mergedHistory.length === 0) {
          mergedHistory = [
            { time: prev.scanTime || '', sender: prev.senderName || 'ระบบ' },
            { time: normalizedItem.scanTime || '', sender: normalizedItem.senderName || 'ระบบ' }
          ];
        }

        const merged = Object.assign({}, prev, normalizedItem, {
          // Keep the latest scan ID if it has a new image, or keep existing if updating metadata
          id: normalizedItem.hasCloudImage || normalizedItem.imageDataUrl ? normalizedItem.id : prev.id,
          trackingId: normalizedItem.trackingId || prev.trackingId,
          cleanTracking: cleanTrk || prev.cleanTracking,
          referenceTrackingId: normalizedItem.referenceTrackingId || prev.referenceTrackingId || '',
          masterWaybill: normalizedItem.masterWaybill || prev.masterWaybill || '',
          splitBoxLabel: normalizedItem.splitBoxLabel || prev.splitBoxLabel || '',
          orderId: normalizedItem.orderId || prev.orderId,
          cleanOrderId: cleanOrd || prev.cleanOrderId,
          carrier: normalizedItem.carrier !== 'ไม่ระบุขนส่ง' ? normalizedItem.carrier : prev.carrier,
          platform: normalizedItem.platform !== 'ทั่วไป' ? normalizedItem.platform : prev.platform,
          sku: normalizedItem.sku || prev.sku,
          productName: normalizedItem.productName || prev.productName,
          qty: normalizedItem.qty || prev.qty || 1,
          customerName: normalizedItem.customerName || prev.customerName,
          province: normalizedItem.province || prev.province,
          // Preserve follow-up progress if the new item is just a re-photo with default PENDING_PICKUP
          followUpStatus:
            normalizedItem.followUpStatus && normalizedItem.followUpStatus !== 'PENDING_PICKUP'
              ? normalizedItem.followUpStatus
              : (prev.followUpStatus || 'PENDING_PICKUP'),
          currentHub: normalizedItem.currentHub || prev.currentHub || '',
          followUpNote: normalizedItem.followUpNote || prev.followUpNote || '',
          checkedBy: normalizedItem.checkedBy || prev.checkedBy || '',
          checkedAt: normalizedItem.checkedAt || prev.checkedAt || '',
          hasCloudImage: Boolean(normalizedItem.hasCloudImage || prev.hasCloudImage || normalizedItem.imageDataUrl || prev.imageDataUrl),
          imageDataUrl: normalizedItem.imageDataUrl || prev.imageDataUrl || '',
          duplicateCount: mergedDupCount,
          firstScanTime: firstTime,
          duplicateHistory: mergedHistory,
          updatedAt: normalizedItem.updatedAt || new Date().toISOString()
        });
        mapByKey.set(dedupKey, merged);
      }
    });

    return Array.from(mapByKey.values());
  }

  /**
   * 3-Way Reconciliation Engine:
   * Compares:
   *  1. orders     (from daily-parcel-checker + direct Excel imports)
   *  2. qrScans    (from daily-parcel-checker barcode gun / mobile QR scanner)
   *  3. labelScans (from LINE Bot photo AI + Web AI label uploads)
   *
   * Classifies each parcel into:
   *  - VERIFIED_ALL    (ครบ 3 ทาง: มีออเดอร์ + ยิง QR แล้ว + มีรูปถ่ายใบลาเบล)
   *  - PHOTO_ONLY      (มีรูปถ่ายลาเบล แต่ยังไม่ยิง QR)
   *  - QR_ONLY         (ยิง QR แล้ว แต่ยังไม่มีรูปถ่ายลาเบล)
   *  - ORDER_PENDING   (มีออเดอร์ แต่ยังไม่ยิง QR และยังไม่มีรูปถ่าย)
   *  - UNMATCHED_PHOTO (มีรูปถ่ายลาเบล แต่ไม่พบในไฟล์คำสั่งซื้อ)
   */
  function reconcileThreeWayStatus(orders = [], qrScans = [], labelScans = [], date = '') {
    const cleanOrders = deduplicateOrderArray(orders);
    const allCleanLabels = deduplicateLabelScans(labelScans);
    const pendingLineScans = allCleanLabels.filter((ls) => ls && ls.approvalStatus === 'PENDING_LINE');
    const cleanLabels = allCleanLabels.filter((ls) => !ls || ls.approvalStatus !== 'PENDING_LINE');
    const safeQrScans = Array.isArray(qrScans) ? qrScans.filter((s) => !s.isBlocked && !s.isPulledBack) : [];

    // Helper: derive Flash Express parent tracking from hyphenated sub-box (e.g. tH63039CEPV61d-1 -> TH63039CEPV61D)
    const extractFlashParent = (rawVal) => {
      const rawStr = String(rawVal || '').trim().toUpperCase();
      const m = rawStr.match(/^(TH[A-Z0-9]{10,18})[\-\/_](\d{1,2})$/);
      return m ? normalizeTracking(m[1]) : '';
    };

    // 1. Index QR Scans by cleanTracking, parentTracking (Admin split / Flash sub-box), and matchedOrderId
    const qrByTracking = new Map();
    const qrByOrderId = new Map();
    safeQrScans.forEach((qs) => {
      if (!qs) return;
      const trk = normalizeTracking(qs.cleanTracking || qs.trackingId || '');
      const parentTrk = normalizeTracking(qs.parentTracking || '') || extractFlashParent(qs.trackingId);
      const ord = normalizeOrderId(qs.matchedOrderId || '');
      if (trk && !qrByTracking.has(trk)) qrByTracking.set(trk, qs);
      if (parentTrk && !qrByTracking.has(parentTrk)) qrByTracking.set(parentTrk, qs);
      if (ord && !qrByOrderId.has(ord)) qrByOrderId.set(ord, qs);
    });

    // 2. Index Label Photo Scans by cleanTracking, referenceTrackingId (BEST "หมายเหตุ:"), cleanOrderId, and 8-digit Order ID tail
    const labelByTracking = new Map();
    const labelByOrderId = new Map();
    const labelByOrderTail = new Map();
    cleanLabels.forEach((ls) => {
      const trk = normalizeTracking(ls.cleanTracking || ls.trackingId || '');
      const refTrk = normalizeTracking(ls.referenceTrackingId || ls.parentTracking || '') || extractFlashParent(ls.trackingId);
      const ord = normalizeOrderId(ls.cleanOrderId || ls.orderId || '');
      if (trk && !labelByTracking.has(trk)) labelByTracking.set(trk, ls);
      if (refTrk && !labelByTracking.has(refTrk)) labelByTracking.set(refTrk, ls);
      if (ord && !labelByOrderId.has(ord)) labelByOrderId.set(ord, ls);
      if (ord && ord.length >= 10) {
        const tail = ord.slice(-8);
        if (!labelByOrderTail.has(tail)) labelByOrderTail.set(tail, ls);
      }
    });

    // 3. Consolidate orders by parcel (Tracking ID or Order ID) so 1 parcel = 1 row in dashboard
    //    (If an order has multiple SKUs in the same parcel box, combine SKU text & sum qty)
    const parcelGroups = new Map();
    cleanOrders.forEach((o) => {
      let trk = normalizeTracking(o.cleanTracking || o.trackingId || '');
      const ord = normalizeOrderId(o.orderId || '');

      // If order doesn't have tracking yet, check if a label scan or QR scan matched by Order ID provides tracking!
      if (!trk && ord) {
        const matchedLbl = labelByOrderId.get(ord);
        if (matchedLbl && matchedLbl.cleanTracking) {
          trk = matchedLbl.cleanTracking;
        } else {
          const matchedQr = qrByOrderId.get(ord);
          if (matchedQr) {
            trk = normalizeTracking(matchedQr.cleanTracking || matchedQr.trackingId || '');
          }
        }
      }

      const groupKey = trk ? `TRK:${trk}` : `ORD:${ord || o.id || Math.random()}`;
      if (!parcelGroups.has(groupKey)) {
        parcelGroups.set(groupKey, {
          key: groupKey,
          shipDate: o.shipDate || date || getTodayString(),
          orderId: o.orderId || '',
          cleanOrderId: ord,
          trackingId: o.trackingId || trk || '',
          cleanTracking: trk,
          carrier: detectCarrier(trk, o.carrier),
          platform: detectPlatform(o.orderId, o.platform, o.carrier),
          skuList: o.sku ? [String(o.sku).trim()] : [],
          qty: parseInt(o.qty, 10) || 1,
          customerName: o.customerName || '',
          province: o.province || '',
          packer: o.packer || '',
          isCancelled: Boolean(o.isCancelled || (o.orderStatus && (String(o.orderStatus).includes('ยกเลิก') || String(o.orderStatus).toLowerCase().includes('cancel')))),
          rawOrders: [o]
        });
      } else {
        const g = parcelGroups.get(groupKey);
        const skuStr = o.sku ? String(o.sku).trim() : '';
        if (skuStr && !g.skuList.includes(skuStr)) {
          g.skuList.push(skuStr);
        }
        g.qty += (parseInt(o.qty, 10) || 1);
        if (!g.orderId && o.orderId) {
          g.orderId = o.orderId;
          g.cleanOrderId = ord;
        }
        if (!g.customerName && o.customerName) g.customerName = o.customerName;
        if (!g.province && o.province) g.province = o.province;
        g.rawOrders.push(o);
      }
    });

    const usedLabelIds = new Set();
    const assignedLabelByGroupKey = new Map();

    // Pass 1: Claim all EXACT matches (Tracking ID or Order ID) first so 1 label photo is strictly bound to 1 parcel
    parcelGroups.forEach((group) => {
      const trk = group.cleanTracking;
      const ord = group.cleanOrderId;
      const exactLbl = (trk && labelByTracking.get(trk)) || (ord && labelByOrderId.get(ord)) || null;
      if (exactLbl && exactLbl.id && !usedLabelIds.has(exactLbl.id)) {
        usedLabelIds.add(exactLbl.id);
        assignedLabelByGroupKey.set(group.key, exactLbl);
      }
    });

    // Pass 2: For remaining unmatched orders, allow 8-digit Order ID tail match only for unclaimed label photos
    parcelGroups.forEach((group) => {
      if (assignedLabelByGroupKey.has(group.key)) return;
      const ord = group.cleanOrderId;
      if (ord && ord.length >= 10) {
        const tailLbl = labelByOrderTail.get(ord.slice(-8));
        if (tailLbl && tailLbl.id && !usedLabelIds.has(tailLbl.id)) {
          usedLabelIds.add(tailLbl.id);
          assignedLabelByGroupKey.set(group.key, tailLbl);
        }
      }
    });

    const reconciledItems = [];

    // 4. Evaluate 3-Way Status for each Order Parcel
    parcelGroups.forEach((group) => {
      const trk = group.cleanTracking;
      const ord = group.cleanOrderId;

      const qrScan = (trk && qrByTracking.get(trk)) || (ord && qrByOrderId.get(ord)) || null;
      const labelScan = assignedLabelByGroupKey.get(group.key) || null;

      const hasOrder = true;
      const hasQr = Boolean(qrScan);
      const hasPhoto = Boolean(labelScan);

      let threeWayStatus = 'ORDER_PENDING';
      if (hasQr && hasPhoto) {
        threeWayStatus = 'VERIFIED_ALL';
      } else if (hasPhoto && !hasQr) {
        threeWayStatus = 'PHOTO_ONLY';
      } else if (hasQr && !hasPhoto) {
        threeWayStatus = 'QR_ONLY';
      } else {
        threeWayStatus = 'ORDER_PENDING';
      }

      const effectiveTracking = group.trackingId || (labelScan ? labelScan.trackingId : '') || (qrScan ? qrScan.trackingId : '');
      const effectiveCleanTracking = normalizeTracking(effectiveTracking);
      const effectiveOrderId = group.orderId || (labelScan ? labelScan.orderId : '') || (qrScan ? qrScan.matchedOrderId : '');
      const effectiveCarrier = detectCarrier(effectiveCleanTracking, group.carrier !== 'ไม่ระบุขนส่ง' ? group.carrier : (labelScan ? labelScan.carrier : ''));
      const effectivePlatform = detectPlatform(effectiveOrderId, group.platform !== 'ทั่วไป' ? group.platform : (labelScan ? labelScan.platform : ''), effectiveCarrier);
      const combinedSku = group.skuList.length > 0 ? group.skuList.join(' + ') : (labelScan ? labelScan.sku : '-');

      reconciledItems.push({
        id: labelScan ? labelScan.id : `ITEM-${effectiveCleanTracking || effectiveOrderId || Math.random().toString(36).slice(2, 8)}`,
        shipDate: group.shipDate,
        orderId: effectiveOrderId,
        cleanOrderId: normalizeOrderId(effectiveOrderId),
        trackingId: effectiveTracking,
        cleanTracking: effectiveCleanTracking,
        carrier: effectiveCarrier,
        platform: effectivePlatform,
        sku: combinedSku,
        qty: group.qty || (labelScan ? labelScan.qty : 1),
        customerName: group.customerName || (labelScan ? labelScan.customerName : ''),
        province: group.province || (labelScan ? labelScan.province : ''),
        isCancelled: group.isCancelled,

        // 3-Way Check Flags
        threeWayStatus: threeWayStatus,
        hasOrder: hasOrder,
        hasQr: hasQr,
        hasPhoto: hasPhoto,

        // QR Scan Details
        qrScanTime: qrScan ? (qrScan.scanTime || '') : '',
        qrScanner: qrScan ? (qrScan.scanner || '') : '',
        qrSource: qrScan ? (qrScan.source || '') : '',

        // Label Photo Scan Details
        labelScanId: labelScan ? labelScan.id : '',
        labelScanTime: labelScan ? (labelScan.scanTime || '') : '',
        labelFirstScanTime: labelScan ? (labelScan.firstScanTime || labelScan.scanTime || '') : '',
        labelDuplicateCount: labelScan ? (parseInt(labelScan.duplicateCount, 10) || 0) : 0,
        labelDuplicateHistory: labelScan && Array.isArray(labelScan.duplicateHistory) ? labelScan.duplicateHistory : [],
        labelSource: labelScan ? (labelScan.sourceChannel || 'WEB') : '',
        labelSender: labelScan ? (labelScan.senderName || '') : '',
        hasCloudImage: labelScan ? Boolean(labelScan.hasCloudImage || labelScan.imageDataUrl) : false,
        imageDataUrl: labelScan ? (labelScan.imageDataUrl || '') : '',
        aiConfidence: labelScan ? (labelScan.confidence || 'HIGH') : '',

        // Next-Day Follow-up Tracking Details
        followUpStatus: labelScan && labelScan.followUpStatus ? labelScan.followUpStatus : 'PENDING_PICKUP',
        currentHub: labelScan ? (labelScan.currentHub || '') : '',
        followUpNote: labelScan ? (labelScan.followUpNote || '') : '',
        checkedBy: labelScan ? (labelScan.checkedBy || '') : '',
        checkedAt: labelScan ? (labelScan.checkedAt || '') : ''
      });
    });

    // 5. Append any Label Photo Scans that were NOT matched to any Order (UNMATCHED_PHOTO)
    //    Also check if there are QR scans without orders that match these label photos!
    cleanLabels.forEach((ls) => {
      if (usedLabelIds.has(ls.id)) return;
      const trk = ls.cleanTracking;
      const ord = ls.cleanOrderId;
      const qrScan = (trk && qrByTracking.get(trk)) || (ord && qrByOrderId.get(ord)) || null;

      reconciledItems.push({
        id: ls.id,
        shipDate: ls.scanDate || date || getTodayString(),
        orderId: ls.orderId || (qrScan ? qrScan.matchedOrderId : '') || '',
        cleanOrderId: ord,
        trackingId: ls.trackingId || ls.cleanTracking || '',
        cleanTracking: trk,
        carrier: detectCarrier(trk, ls.carrier),
        platform: detectPlatform(ls.orderId, ls.platform, ls.carrier),
        sku: ls.sku || ls.productName || (qrScan ? qrScan.matchedSku : '') || 'รอนำเข้าข้อมูลออเดอร์',
        qty: ls.qty || (qrScan ? parseInt(qrScan.matchedQty, 10) : 1) || 1,
        customerName: ls.customerName || '',
        province: ls.province || '',
        isCancelled: false,

        threeWayStatus: 'UNMATCHED_PHOTO',
        hasOrder: false,
        hasQr: Boolean(qrScan),
        hasPhoto: true,

        qrScanTime: qrScan ? (qrScan.scanTime || '') : '',
        qrScanner: qrScan ? (qrScan.scanner || '') : '',
        qrSource: qrScan ? (qrScan.source || '') : '',

        labelScanId: ls.id,
        labelScanTime: ls.scanTime || '',
        labelFirstScanTime: ls.firstScanTime || ls.scanTime || '',
        labelDuplicateCount: parseInt(ls.duplicateCount, 10) || 0,
        labelDuplicateHistory: Array.isArray(ls.duplicateHistory) ? ls.duplicateHistory : [],
        labelSource: ls.sourceChannel || 'LINE_GROUP',
        labelSender: ls.senderName || '',
        hasCloudImage: Boolean(ls.hasCloudImage || ls.imageDataUrl),
        imageDataUrl: ls.imageDataUrl || '',
        aiConfidence: ls.confidence || 'HIGH',

        followUpStatus: ls.followUpStatus || 'PENDING_PICKUP',
        currentHub: ls.currentHub || '',
        followUpNote: ls.followUpNote || '',
        checkedBy: ls.checkedBy || '',
        checkedAt: ls.checkedAt || ''
      });
    });

    // 6. Also check if there are QR scans that have neither an Order nor a Label Photo yet
    //    (e.g., warehouse scanned QR on this target date before importing orders) -> show as QR_ONLY so nothing is hidden!
    const existingTrackingsInReconciled = new Set(reconciledItems.map((i) => i.cleanTracking).filter(Boolean));
    safeQrScans.forEach((qs) => {
      if (qs.isCrossDateScan) return; // Cross-date scans are only used to match against orders/photos of this view
      const trk = normalizeTracking(qs.cleanTracking || qs.trackingId || '');
      if (!trk || existingTrackingsInReconciled.has(trk)) return;
      existingTrackingsInReconciled.add(trk);

      reconciledItems.push({
        id: `QRONLY-${trk}`,
        shipDate: qs.scanDate || date || getTodayString(),
        orderId: qs.matchedOrderId || '',
        cleanOrderId: normalizeOrderId(qs.matchedOrderId || ''),
        trackingId: qs.trackingId || trk,
        cleanTracking: trk,
        carrier: detectCarrier(trk, qs.matchedCarrier),
        platform: detectPlatform(qs.matchedOrderId, '', qs.matchedCarrier),
        sku: qs.matchedSku || 'สแกน QR แล้ว (รอนำเข้าออเดอร์)',
        qty: parseInt(qs.matchedQty, 10) || 1,
        customerName: '',
        province: '',
        isCancelled: false,

        threeWayStatus: 'QR_ONLY',
        hasOrder: false,
        hasQr: true,
        hasPhoto: false,

        qrScanTime: qs.scanTime || '',
        qrScanner: qs.scanner || '',
        qrSource: qs.source || '',

        labelScanId: '',
        labelScanTime: '',
        labelFirstScanTime: '',
        labelDuplicateCount: 0,
        labelDuplicateHistory: [],
        labelSource: '',
        labelSender: '',
        hasCloudImage: false,
        imageDataUrl: '',
        aiConfidence: '',

        followUpStatus: 'PENDING_PICKUP',
        currentHub: '',
        followUpNote: '',
        checkedBy: '',
        checkedAt: ''
      });
    });

    // Sort so items with Label Photos and/or QR Scans appear at the very top of the dashboard
    const statusPriority = {
      VERIFIED_ALL: 1,
      PHOTO_ONLY: 2,
      UNMATCHED_PHOTO: 3,
      QR_ONLY: 4,
      ORDER_PENDING: 5
    };
    reconciledItems.sort((a, b) => {
      const pa = statusPriority[a.threeWayStatus] || 9;
      const pb = statusPriority[b.threeWayStatus] || 9;
      if (pa !== pb) return pa - pb;
      return 0;
    });

    // 7. Compute Summary KPIs
    let totalOrders = 0;
    let totalUnits = 0;
    let qrScannedCount = 0;
    let labelPhotoCount = 0;
    let verifiedAllCount = 0;
    let photoOnlyCount = 0;
    let qrOnlyCount = 0;
    let orderPendingCount = 0;
    let unmatchedPhotoCount = 0;
    let duplicateLabelScansCount = 0;
    let duplicateLabelItemsCount = 0;

    const followUpCounts = {
      PENDING_PICKUP: 0,
      IN_TRANSIT: 0,
      OUT_FOR_DELIVERY: 0,
      DELIVERED: 0,
      ISSUE: 0,
      RETURNED: 0
    };

    reconciledItems.forEach((item) => {
      if (item.hasOrder) {
        totalOrders++;
        totalUnits += (parseInt(item.qty, 10) || 1);
      }
      if (item.hasQr) qrScannedCount++;
      if (item.hasPhoto) {
        labelPhotoCount++;
        const dupCnt = parseInt(item.labelDuplicateCount, 10) || 0;
        if (dupCnt > 0) {
          duplicateLabelScansCount += dupCnt;
          duplicateLabelItemsCount++;
        }
      }

      if (item.threeWayStatus === 'VERIFIED_ALL') verifiedAllCount++;
      else if (item.threeWayStatus === 'PHOTO_ONLY') photoOnlyCount++;
      else if (item.threeWayStatus === 'QR_ONLY') qrOnlyCount++;
      else if (item.threeWayStatus === 'ORDER_PENDING') orderPendingCount++;
      else if (item.threeWayStatus === 'UNMATCHED_PHOTO') unmatchedPhotoCount++;

      const fStatus = item.followUpStatus || 'PENDING_PICKUP';
      if (followUpCounts[fStatus] !== undefined) {
        followUpCounts[fStatus]++;
      } else {
        followUpCounts.PENDING_PICKUP++;
      }
    });

    const issuesToFollowCount = photoOnlyCount + qrOnlyCount + orderPendingCount + unmatchedPhotoCount;
    const totalRawLabelUploads = labelPhotoCount + duplicateLabelScansCount;
    const pendingLineCount = pendingLineScans.length;

    return {
      date: date || getTodayString(),
      items: reconciledItems,
      pendingLineScans,
      summary: {
        totalItems: reconciledItems.length,
        totalOrders,
        totalUnits,
        qrScannedCount,
        labelPhotoCount,
        totalRawLabelUploads,
        duplicateLabelScansCount,
        duplicateLabelItemsCount,
        pendingLineCount,
        verifiedAllCount,
        photoOnlyCount,
        qrOnlyCount,
        orderPendingCount,
        unmatchedPhotoCount,
        issuesToFollowCount,
        followUpCounts
      }
    };
  }

  // ===========================================================================
  // 3. GEMINI VISION AI OCR FOR SHIPPING LABELS ON REAL PARCELS
  // ===========================================================================

  function buildParcelLabelPrompt() {
    const skuHintList = QUEENCOSY_SKU_CATALOG.map((s) => `${s.code.toUpperCase()} (${s.name})`).join(', ');
    return `คุณคือระบบ AI ตรวจสอบใบปะหน้าพัสดุ (Shipping Label OCR) ของโรงงานผลิตโซฟาและเฟอร์นิเจอร์ "QueenCosy"
หน้าที่ของคุณคืออ่านรูปถ่าย "ใบปะหน้าพัสดุที่ติดอยู่บนตัวสินค้าจริง" แล้วสกัดข้อมูลสำคัญออกมาเป็น JSON ที่แม่นยำ 100%

รหัสสินค้าหลักของโรงงาน QueenCosy สำหรับช่วยสังเกตในช่องรายการสินค้า (SKU):
${skuHintList}

กฎเหล็กในการอ่านใบปะหน้าพัสดุ:
1. เลขพัสดุ / หมายเลขติดตามพัสดุ (trackingId):
   - อ่านตัวอักษรและตัวเลขใต้บาร์โค้ดหลักของขนส่งอย่างแม่นยำ ห้ามเว้นวรรค เช่น:
     * Shopee Xpress (SPX): มักขึ้นต้นด้วย "SPXTH..." (เช่น SPXTH06812345678A)
     * Flash Express: มักขึ้นต้นด้วย "TH..." (เช่น TH010158A9123B หรือ THT...)
     * J&T Express: มักเป็นตัวเลข 12 หลัก (เช่น 821234567890 หรือ 61...)
     * BEST Express: มักเป็นตัวเลข 14 หลักขึ้นต้นด้วย 66 (เช่น 66850123456789) หรือกรณีใบแยกชิ้น BEST Inc. (1/2, 2/2) จะเป็นตัวเลข 15 หลักขึ้นต้นด้วย 330 (เช่น 330101962451001, 330101942451002)
     * KEX / Kerry Express: มักขึ้นต้นด้วย KEX..., KER..., SHP..., SDOF...
     * LEX (Lazada Express): มักขึ้นต้นด้วย LEX... หรือ LXAD...
     * ไปรษณีย์ไทย (EMS): เช่น ED123456789TH, JA...TH
1.1 กรณีใบปะหน้าแยกชิ้นที่ขนส่งออกให้ใหม่ (สำคัญมาก! เช่น BEST Inc. ที่หัวใบเขียน "1/2" หรือ "2/2" และบาร์โค้ดเป็นเลข 330...001 / 330...002):
   - ให้ใส่เลขใต้บาร์โค้ดแท่ง (เช่น 330101962451001) ลงใน "trackingId"
   - **ต้องอ่านบรรทัด "หมายเหตุ:" (เช่น "หมายเหตุ: 66857237834109")** แล้วนำเลขพัสดุเดิม (66..., SPXTH..., TH...) มาใส่ใน "referenceTrackingId" ห้ามข้ามเด็ดขาด!
   - อ่านบรรทัด "เวย์บิลหลัก:" (เช่น 330101982451000) ใส่ใน "masterWaybill" และอ่านป้ายกล่องบนหัวใบ (เช่น "1/2", "2/2") ใส่ใน "splitBoxLabel"
   - หากเป็นใบ Flash Express แยกกล่องที่มีขีดท้าย เช่น TH63039CEPV61D-1 ให้ใส่เลขเต็มลงใน "trackingId" และใส่เลขแม่ "TH63039CEPV61D" ลงใน "referenceTrackingId"
2. ชื่อขนส่ง (carrier):
   - ระบุชื่อขนส่งจากโลโก้หรือหัวใบปะหน้า เช่น "Shopee Xpress (SPX)", "Flash Express", "J&T Express", "KEX Express", "LEX (Lazada Express)", "BEST Express", "ไปรษณีย์ไทย"
3. เลขคำสั่งซื้อ (orderId) และช่องทางขาย (platform):
   - อ่าน Order ID / Order SN บนใบปะหน้า เช่น:
     * Shopee: รหัส 14 หลัก เช่น "261027ABC12345" (platform: "Shopee")
     * TikTok Shop: ตัวเลขล้วน 18-20 หลัก ขึ้นต้นด้วย 57/58 (เช่น "579123456789012345", platform: "TikTok Shop")
     * Lazada: ตัวเลข 15-16 หลัก (platform: "Lazada")
4. ชื่อลูกค้า (customerName) และ จังหวัดปลายทาง (province):
   - อ่านชื่อผู้รับ (ถึง / To / ผู้รับ) และจังหวัดปลายทาง (เช่น "กรุงเทพมหานคร", "ชลบุรี", "เชียงใหม่", "สมุทรปราการ")
5. รายละเอียดสินค้า / รหัส SKU / สี / จำนวน (sku, productName, qty):
   - อ่านรายการสินค้าที่พิมพ์อยู่ด้านล่างของใบปะหน้า (ถ้าไม่ถูกตัดออก) เช่น รุ่นโซฟา รหัส SKU สี และจำนวนชิ้น (qty)

ตอบกลับมาเป็น JSON Object เท่านั้น ตามโครงสร้างนี้:
{
  "trackingId": "เลขพัสดุตัวพิมพ์ใหญ่ติดกันไม่มีเว้นวรรค (เลขใต้บาร์โค้ดหลัก)",
  "referenceTrackingId": "เลขพัสดุเดิมจากบรรทัด 'หมายเหตุ:' บนใบแยกชิ้นของขนส่ง เช่น 66857237834109 (ถ้าไม่มีให้เป็นค่าว่าง)",
  "masterWaybill": "เลขเวย์บิลหลักบนใบแยกชิ้น เช่น 330101982451000 (ถ้าไม่มีให้เป็นค่าว่าง)",
  "splitBoxLabel": "ลำดับกล่องบนหัวใบแยกชิ้น เช่น 1/2 หรือ 2/2 (ถ้าไม่มีให้เป็นค่าว่าง)",
  "orderId": "หมายเลขคำสั่งซื้อ (ถ้ามีบนใบปะหน้า)",
  "carrier": "ชื่อขนส่ง",
  "platform": "Shopee | TikTok Shop | Lazada | เพจร้าน",
  "customerName": "ชื่อผู้รับสินค้า",
  "province": "จังหวัดปลายทาง",
  "sku": "รหัส SKU และสี หรือชื่อสินค้าที่ปรากฏบนใบลาเบล",
  "productName": "ชื่อรุ่นสินค้าเต็ม",
  "qty": 1,
  "confidence": "HIGH | MEDIUM | LOW",
  "notes": "ข้อสังเกตเพิ่มเติม เช่น บาร์โค้ดชัดเจน หรือใบปะหน้ายับบางส่วน"
}`;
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

  function normalizeExtractedLabelData(rawParsed) {
    const p = rawParsed || {};
    const rawTrkStr = String(p.trackingId || p.tracking_id || p.trackingNumber || '').trim();
    const cleanTrk = normalizeTracking(rawTrkStr);
    let cleanRefTrk = normalizeTracking(p.referenceTrackingId || p.reference_tracking_id || p.remarkTracking || '');
    // Fallback: extract original 66... / SPXTH... / TH... from notes if Gemini wrote it in notes
    if (!cleanRefTrk && p.notes) {
      const mNote = String(p.notes).match(/\b(66\d{12,14}|SPXTH[A-Z0-9]{8,16}|TH[A-Z0-9]{10,16})\b/i);
      if (mNote && normalizeTracking(mNote[1]) !== cleanTrk) {
        cleanRefTrk = normalizeTracking(mNote[1]);
      }
    }
    // Fallback: derive Flash Express parent from hyphenated TH...-1 / TH...-2
    if (!cleanRefTrk && rawTrkStr) {
      const mFlash = rawTrkStr.toUpperCase().match(/^(TH[A-Z0-9]{10,18})[\-\/_](\d{1,2})$/);
      if (mFlash) cleanRefTrk = normalizeTracking(mFlash[1]);
    }
    if (cleanRefTrk === cleanTrk) cleanRefTrk = '';

    const masterWaybill = normalizeTracking(p.masterWaybill || p.master_waybill || '');
    const splitBoxLabel = String(p.splitBoxLabel || p.split_box_label || '').trim();
    const cleanOrd = normalizeOrderId(p.orderId || p.order_id || p.orderSn || '');
    const carrier = detectCarrier(cleanTrk, p.carrier || '');
    const platform = detectPlatform(cleanOrd, p.platform || '', carrier);
    const skuText = String(p.sku || p.productName || p.product_name || '').trim();
    const productName = String(p.productName || p.sku || '').trim();
    const qty = Math.max(1, parseInt(p.qty || p.quantity || 1, 10) || 1);

    return {
      trackingId: cleanTrk,
      cleanTracking: cleanTrk,
      referenceTrackingId: cleanRefTrk,
      masterWaybill: masterWaybill,
      splitBoxLabel: splitBoxLabel,
      orderId: cleanOrd,
      cleanOrderId: cleanOrd,
      carrier: carrier,
      platform: platform,
      customerName: String(p.customerName || p.customer_name || '').trim(),
      province: String(p.province || '').trim(),
      sku: skuText,
      productName: productName,
      qty: qty,
      confidence: p.confidence || (cleanTrk ? 'HIGH' : 'LOW'),
      notes: String(p.notes || '').trim()
    };
  }

  async function scanLabelImageWithGemini(base64Data, mimeType, apiKey, preferredModel) {
    if (!apiKey) {
      throw new Error('ยังไม่ได้ตั้งค่า Gemini API Key กรุณาไปที่แท็บ "ตั้งค่า LINE Bot & Gemini API" เพื่อใส่คีย์');
    }

    const cleanBase64 = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
    const cleanMime = mimeType || 'image/jpeg';
    const modelsToTry = [
      preferredModel || DEFAULT_GEMINI_MODEL,
      'gemini-flash-latest',
      'gemini-2.0-flash',
      'gemini-1.5-flash'
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

    const promptText = buildParcelLabelPrompt();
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
        return normalizeExtractedLabelData(parsed);
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || new Error('ไม่สามารถเชื่อมต่อ Gemini Vision API ได้');
  }

  /**
   * Smart 3-Way LINE Image Classifier & OCR (PARCEL_LABEL vs TRUCK_CLOSING vs OTHER)
   * Used by /api/webhook-line so LINE group photos containing both shipping labels and
   * truck closing / container seal photos are automatically separated!
   */
  function buildLineImageClassifierPrompt() {
    const skuHintList = QUEENCOSY_SKU_CATALOG.map((s) => `${s.code.toUpperCase()} (${s.name})`).join(', ');
    return `คุณคือระบบ AI ตรวจสอบภาพในกลุ่ม LINE "รายงานขนส่งประจำวัน" ของโรงงานโซฟาและเฟอร์นิเจอร์ "QueenCosy"
ในกลุ่ม LINE นี้ พนักงานจะส่งรูปภาพเข้ามาหลายประเภทปนกัน หน้าที่แรกของคุณคือแยกแยะประเภทรูปภาพ (imageCategory) ให้แม่นยำ 100% ออกเป็น 3 หมวดดังนี้:

1. "PARCEL_LABEL" = รูปถ่ายใบปะหน้าพัสดุขนส่ง (Shipping Label ที่มีบาร์โค้ด/QR Code เลขพัสดุ เช่น TikTok Shop, Shopee, Lazada, BEST Express, SPX, Flash, J&T, KEX) ที่แปะอยู่บนห่อสินค้า
2. "TRUCK_CLOSING" = รูปถ่ายรถบรรทุกขนส่งที่เข้ามารับสินค้า, รูปท้ายตู้คอนเทนเนอร์/ตู้ทึบที่มีกล่องพัสดุเรียงอยู่ข้างใน, รูปประตูปิดตู้รถบรรทุก, หรือรูปถ่ายคู่กับสายซีลล็อกตู้สีเหลือง/พลาสติกล็อกตู้ (Seal Tag) เพื่อปิด Book งานขนส่ง
3. "OTHER" = รูปอื่นๆ ที่ไม่ใช่ทั้งใบปะหน้าพัสดุและไม่ใช่รูปรถขนส่ง/ปิดตู้ (เช่น รูปถุงพลาสติกเปล่าๆ ที่ไม่มีใบปะหน้า, รูปสติกเกอร์การ์ตูน, รูปแชททั่วไป)

รหัสสินค้าหลักของโรงงาน QueenCosy สำหรับช่วยสังเกตกรณีเป็น PARCEL_LABEL:
${skuHintList}

หากเป็น "PARCEL_LABEL" ให้สกัดข้อมูลใบปะหน้าพัสดุ:
- trackingId (ตัวอักษร/ตัวเลขใต้บาร์โค้ดหลัก ห้ามเว้นวรรค เช่น 6677..., SPXTH..., TH..., 82..., หรือ 330...001 / 330...002 กรณีใบแยกชิ้น BEST Inc.)
- referenceTrackingId (สำคัญมาก! หากเป็นใบแยกชิ้นที่ขนส่ง BEST Inc. ออกให้ใหม่ เช่น หัวใบมี 1/2 หรือ 2/2 และบาร์โค้ดเป็น 330... ให้ดูบรรทัด "หมายเหตุ:" เช่น "หมายเหตุ: 66857237834109" แล้วดึงเลขพัสดุเดิมนั้นมาใส่ที่นี่! หรือถ้าเป็น Flash TH...-1 ให้ใส่เลขแม่ TH... ที่นี่)
- masterWaybill (เลข "เวย์บิลหลัก:" เช่น 330101982451000 ถ้ามีบนใบแยกชิ้น)
- splitBoxLabel (ป้ายลำดับกล่องบนหัวใบ เช่น "1/2", "2/2" ถ้ามี)
- orderId (เลขคำสั่งซื้อ เช่น 586..., 261...)
- carrier (ชื่อขนส่ง เช่น BEST Express, Shopee Xpress (SPX), Flash Express, J&T Express, KEX Express)
- platform (TikTok Shop, Shopee, Lazada, เพจร้าน)
- customerName, province, sku, productName, qty

หากเป็น "TRUCK_CLOSING" ให้สกัดข้อมูลรถขนส่งและซีลปิดตู้:
- truckPlate: ป้ายทะเบียนรถ หรือรหัสข้างตู้รถ (เช่น "SW.9...", "70-1234" ถ้ามองเห็น)
- sealNumber: เลขซีลล็อกตู้สีเหลือง/บาร์โค้ดบนสายล็อกตู้ (ถ้ามีในรูป)
- carrier: ชื่อขนส่งของรถคันนั้น (ถ้าระบุหรือสังเกตได้ เช่น BEST Express, SPX, J&T, รถเหมาขนส่ง)
- photoTimestamp: วันและเวลาที่พิมพ์อยู่มุมภาพ (Timestamp เช่น "5 พ.ย. 2569 11:21:22" ถ้ามี)
- estimatedBoxesNote: ลักษณะการเรียงของในตู้ เช่น "เรียงกล่องโซฟาเต็มตู้", "ถ่ายคู่สายซีลสีเหลือง + ท้ายรถตู้ทึบ"

ตอบกลับมาเป็น JSON Object เท่านั้น ตามโครงสร้างนี้:
{
  "imageCategory": "PARCEL_LABEL | TRUCK_CLOSING | OTHER",
  "trackingId": "เลขพัสดุใต้บาร์โค้ดหลัก (เฉพาะ PARCEL_LABEL)",
  "referenceTrackingId": "เลขพัสดุเดิมจากบรรทัด 'หมายเหตุ:' บนใบแยกชิ้นของขนส่ง เช่น 66857237834109 (ถ้าไม่มีให้ว่าง)",
  "masterWaybill": "เลขเวย์บิลหลัก เช่น 330101982451000 (ถ้าไม่มีให้ว่าง)",
  "splitBoxLabel": "ลำดับกล่อง เช่น 1/2 หรือ 2/2 (ถ้าไม่มีให้ว่าง)",
  "orderId": "เลขคำสั่งซื้อ (เฉพาะ PARCEL_LABEL)",
  "carrier": "ชื่อขนส่ง",
  "platform": "Shopee | TikTok Shop | Lazada | เพจร้าน",
  "customerName": "ชื่อผู้รับ",
  "province": "จังหวัดปลายทาง",
  "sku": "รหัส SKU / รุ่นสี",
  "productName": "ชื่อสินค้า",
  "qty": 1,
  "truckPlate": "ทะเบียนรถหรือรหัสตู้ (เฉพาะ TRUCK_CLOSING)",
  "sealNumber": "เลขซีลล็อกตู้สีเหลือง (เฉพาะ TRUCK_CLOSING)",
  "photoTimestamp": "เวลาที่ปรากฏในภาพ (ถ้ามี)",
  "estimatedBoxesNote": "คำอธิบายรูปรถขนส่ง/การปิดตู้ (เฉพาะ TRUCK_CLOSING)",
  "confidence": "HIGH | MEDIUM | LOW",
  "notes": "คำอธิบายเพิ่มเติม"
}`;
  }

  async function classifyAndExtractLineImageWithGemini(base64Data, mimeType, apiKey, preferredModel) {
    if (!apiKey) {
      throw new Error('ยังไม่ได้ตั้งค่า Gemini API Key');
    }
    const cleanBase64 = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
    const cleanMime = mimeType || 'image/jpeg';
    const modelsToTry = [
      preferredModel || DEFAULT_GEMINI_MODEL,
      'gemini-flash-latest',
      'gemini-2.0-flash',
      'gemini-1.5-flash'
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

    const promptText = buildLineImageClassifierPrompt();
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
        const category = String(parsed.imageCategory || 'PARCEL_LABEL').toUpperCase();

        if (category === 'TRUCK_CLOSING') {
          return {
            imageCategory: 'TRUCK_CLOSING',
            truckData: {
              truckPlate: String(parsed.truckPlate || '').trim(),
              sealNumber: String(parsed.sealNumber || '').trim(),
              carrier: String(parsed.carrier || 'รถขนส่งเข้ารับสินค้า').trim(),
              photoTimestamp: String(parsed.photoTimestamp || '').trim(),
              estimatedBoxesNote: String(parsed.estimatedBoxesNote || parsed.notes || 'รูปรถขนส่ง/ปิดตู้').trim(),
              confidence: parsed.confidence || 'HIGH'
            }
          };
        }

        if (category === 'OTHER') {
          return {
            imageCategory: 'OTHER',
            notes: String(parsed.notes || 'รูปทั่วไปที่ไม่ใช่ใบปะหน้าพัสดุและไม่ใช่รูปรถขนส่ง').trim()
          };
        }

        const labelData = normalizeExtractedLabelData(parsed);
        return {
          imageCategory: 'PARCEL_LABEL',
          labelData
        };
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || new Error('ไม่สามารถเชื่อมต่อ Gemini Vision API ได้');
  }

  // ===========================================================================
  // 4. INDEXEDDB LOCAL IMAGE & DATA CACHE (BROWSER ONLY)
  // ===========================================================================

  const IDB_NAME = 'qc_parcel_label_tracker_idb_v1';
  const IDB_VERSION = 1;
  let idbInstance = null;

  function getIDB() {
    if (typeof window === 'undefined' || !window.indexedDB) return Promise.resolve(null);
    if (idbInstance) return Promise.resolve(idbInstance);
    return new Promise((resolve) => {
      try {
        const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains('images')) {
            db.createObjectStore('images');
          }
          if (!db.objectStoreNames.contains('daily_state')) {
            db.createObjectStore('daily_state');
          }
        };
        req.onsuccess = (e) => {
          idbInstance = e.target.result;
          resolve(idbInstance);
        };
        req.onerror = () => resolve(null);
      } catch (err) {
        resolve(null);
      }
    });
  }

  async function idbGet(storeName, key) {
    const db = await getIDB();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function idbSet(storeName, key, val) {
    const db = await getIDB();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(val, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (e) {
        resolve(false);
      }
    });
  }

  // ===========================================================================
  // 5. SUPABASE CLOUD REST API & REAL-TIME MULTI-NAMESPACE PERSISTENCE
  // ===========================================================================

  function getLocalConfig() {
    if (typeof localStorage === 'undefined') {
      return {
        supabaseUrl: DEFAULT_SUPABASE_URL,
        supabaseKey: DEFAULT_SUPABASE_KEY,
        geminiApiKey: '',
        geminiModel: DEFAULT_GEMINI_MODEL,
        lineChannelId: '',
        lineChannelSecret: '',
        lineChannelAccessToken: '',
        staffName: 'ฝ่ายติดตามพัสดุ'
      };
    }
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.CONFIG) || '{}');
      return {
        supabaseUrl: raw.supabaseUrl || DEFAULT_SUPABASE_URL,
        supabaseKey: raw.supabaseKey || DEFAULT_SUPABASE_KEY,
        geminiApiKey: raw.geminiApiKey || '',
        geminiModel: raw.geminiModel || DEFAULT_GEMINI_MODEL,
        lineChannelId: raw.lineChannelId || '',
        lineChannelSecret: raw.lineChannelSecret || '',
        lineChannelAccessToken: raw.lineChannelAccessToken || '',
        staffName: raw.staffName || 'ฝ่ายติดตามพัสดุ'
      };
    } catch (e) {
      return {
        supabaseUrl: DEFAULT_SUPABASE_URL,
        supabaseKey: DEFAULT_SUPABASE_KEY,
        geminiApiKey: '',
        geminiModel: DEFAULT_GEMINI_MODEL,
        lineChannelId: '',
        lineChannelSecret: '',
        lineChannelAccessToken: '',
        staffName: 'ฝ่ายติดตามพัสดุ'
      };
    }
  }

  function saveLocalConfig(newCfg) {
    const merged = Object.assign({}, getLocalConfig(), newCfg);
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(STORAGE_KEYS.CONFIG, JSON.stringify(merged));
      } catch (e) {}
    }
    return merged;
  }

  async function supabaseRequest(path, options = {}, customUrl, customKey) {
    const localCfg = getLocalConfig();
    const sUrl = customUrl || localCfg.supabaseUrl || DEFAULT_SUPABASE_URL;
    const sKey = customKey || localCfg.supabaseKey || DEFAULT_SUPABASE_KEY;
    const headers = Object.assign(
      {
        'apikey': sKey,
        'Authorization': `Bearer ${sKey}`,
        'Content-Type': 'application/json'
      },
      options.headers || {}
    );

    const res = await fetch(`${sUrl}/rest/v1/${path}`, Object.assign({}, options, { headers }));
    return res;
  }

  /**
   * Fetches config from QC_LABEL_CONFIG_V1, and seamlessly inherits Gemini API Key
   * from QC_BUDGET_CONFIG_V1 / QC_PAYROLL_CONFIG_V1 if not overridden yet.
   */
  async function fetchCloudConfig(customUrl, customKey) {
    try {
      const res = await supabaseRequest(
        'production_batches?batch_id=in.(QC_LABEL_CONFIG_V1,QC_BUDGET_CONFIG_V1,QC_PAYROLL_CONFIG_V1)&select=batch_id,items_json',
        { method: 'GET' },
        customUrl,
        customKey
      );
      if (!res.ok) return getLocalConfig();
      const rows = await res.json();
      if (!Array.isArray(rows)) return getLocalConfig();

      let labelCfg = {};
      let budgetCfg = {};
      let payrollCfg = {};

      for (const r of rows) {
        const data = typeof r.items_json === 'string' ? JSON.parse(r.items_json || '{}') : (r.items_json || {});
        if (r.batch_id === 'QC_LABEL_CONFIG_V1') labelCfg = data;
        if (r.batch_id === 'QC_BUDGET_CONFIG_V1') budgetCfg = data;
        if (r.batch_id === 'QC_PAYROLL_CONFIG_V1') payrollCfg = data;
      }

      const localCfg = getLocalConfig();
      const resolved = {
        supabaseUrl: localCfg.supabaseUrl || DEFAULT_SUPABASE_URL,
        supabaseKey: localCfg.supabaseKey || DEFAULT_SUPABASE_KEY,
        geminiApiKey:
          labelCfg.geminiApiKey ||
          localCfg.geminiApiKey ||
          budgetCfg.geminiApiKey ||
          payrollCfg.geminiApiKey ||
          '',
        geminiModel:
          labelCfg.geminiModel ||
          localCfg.geminiModel ||
          budgetCfg.geminiModel ||
          payrollCfg.geminiModel ||
          DEFAULT_GEMINI_MODEL,
        lineChannelId: labelCfg.lineChannelId || localCfg.lineChannelId || '',
        lineChannelSecret: labelCfg.lineChannelSecret || localCfg.lineChannelSecret || '',
        lineChannelAccessToken: labelCfg.lineChannelAccessToken || localCfg.lineChannelAccessToken || '',
        lineBotPendingMode: labelCfg.lineBotPendingMode !== undefined ? Boolean(labelCfg.lineBotPendingMode) : true,
        lineBotSilentMode: labelCfg.lineBotSilentMode !== undefined ? Boolean(labelCfg.lineBotSilentMode) : false,
        staffName: labelCfg.staffName || localCfg.staffName || 'ฝ่ายติดตามพัสดุ',
        adminPassword: labelCfg.adminPassword || localCfg.adminPassword || '1973'
      };

      saveLocalConfig(resolved);
      return resolved;
    } catch (e) {
      console.warn('fetchCloudConfig warning:', e);
      return getLocalConfig();
    }
  }

  async function saveCloudConfig(configObj, customUrl, customKey) {
    try {
      const existing = await fetchCloudConfig(customUrl, customKey);
      const merged = Object.assign({}, existing, configObj, { updatedAt: new Date().toISOString() });
      saveLocalConfig(merged);

      const payload = {
        batch_id: 'QC_LABEL_CONFIG_V1',
        batch_name: 'Parcel Label Tracker LINE Bot & Gemini AI Config',
        source: 'QC_LABEL_CONFIG',
        status: 'COMPLETED',
        total_skus: 1,
        total_units: 1,
        total_material_cost: 0,
        items_json: merged,
        updated_at: new Date().toISOString()
      };

      const res = await supabaseRequest(
        'production_batches?on_conflict=batch_id',
        {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(payload)
        },
        customUrl,
        customKey
      );
      return res.ok;
    } catch (e) {
      console.warn('saveCloudConfig error:', e);
      return false;
    }
  }

  /**
   * Saves separate image row in QC_LABEL_IMG_<scanId> so main table sync stays < 0.5s
   */
  async function saveLabelImageToCloud(scanId, imageDataUrl, meta = {}, customUrl, customKey) {
    if (!scanId || !imageDataUrl) return false;
    memoryImageCache.set(scanId, imageDataUrl);
    await idbSet('images', scanId, imageDataUrl);

    try {
      const payload = {
        batch_id: `QC_LABEL_IMG_${scanId}`,
        batch_name: `Label Image ${meta.trackingId || scanId} (${meta.scanDate || ''})`,
        source: 'QC_LABEL_IMAGE',
        status: 'COMPLETED',
        total_skus: 1,
        total_units: 1,
        total_material_cost: 0,
        items_json: {
          scanId: scanId,
          trackingId: meta.trackingId || '',
          orderId: meta.orderId || '',
          scanDate: meta.scanDate || '',
          imageDataUrl: imageDataUrl
        },
        updated_at: new Date().toISOString()
      };

      const res = await supabaseRequest(
        'production_batches?on_conflict=batch_id',
        {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(payload)
        },
        customUrl,
        customKey
      );
      return res.ok;
    } catch (e) {
      console.warn('saveLabelImageToCloud error:', e);
      return false;
    }
  }

  async function fetchLabelImage(scanId, customUrl, customKey) {
    if (!scanId) return '';
    if (memoryImageCache.has(scanId)) {
      return memoryImageCache.get(scanId);
    }
    const idbImg = await idbGet('images', scanId);
    if (idbImg) {
      memoryImageCache.set(scanId, idbImg);
      return idbImg;
    }

    try {
      const res = await supabaseRequest(
        `production_batches?batch_id=eq.${encodeURIComponent('QC_LABEL_IMG_' + scanId)}&select=items_json`,
        { method: 'GET' },
        customUrl,
        customKey
      );
      if (!res.ok) return '';
      const rows = await res.json();
      const row = rows && rows[0];
      if (!row || !row.items_json) return '';
      const parsed = typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json;
      const imgUrl = parsed?.imageDataUrl || '';
      if (imgUrl) {
        memoryImageCache.set(scanId, imgUrl);
        await idbSet('images', scanId, imgUrl);
      }
      return imgUrl;
    } catch (e) {
      console.warn('fetchLabelImage error:', e);
      return '';
    }
  }

  /**
   * Saves daily label scan list (slim metadata without base64 images) to QC_LABEL_SCAN_<date>
   */
  async function saveLabelScansToCloud(date, labelScans, updatedBy = 'ระบบ AI', customUrl, customKey) {
    const targetDate = date || getTodayString();
    const deduplicated = deduplicateLabelScans(labelScans);

    // Strip heavy base64 strings from metadata row (keep SVG sample URLs only if tiny, or store in image table)
    const slimScans = deduplicated.map((s) => {
      const hasImg = Boolean(s.hasCloudImage || s.imageDataUrl);
      if (s.imageDataUrl && s.id) {
        memoryImageCache.set(s.id, s.imageDataUrl);
        idbSet('images', s.id, s.imageDataUrl);
      }
      return Object.assign({}, s, {
        scanDate: s.scanDate || targetDate,
        imageDataUrl: '',
        hasCloudImage: hasImg
      });
    });

    try {
      // Group scans by their scanDate so continuous cross-day edits save back to their original batch cleanly
      const byDate = new Map();
      byDate.set(targetDate, []);
      slimScans.forEach((s) => {
        const dKey = s.scanDate || targetDate;
        if (!byDate.has(dKey)) byDate.set(dKey, []);
        byDate.get(dKey).push(s);
      });

      const requests = [];
      for (const [dKey, dateScans] of byDate.entries()) {
        // Only write other dates if they actually have scans in slimScans, and always write targetDate
        if (dKey !== targetDate && dateScans.length === 0) continue;
        const payload = {
          batch_id: `QC_LABEL_SCAN_${dKey}`,
          batch_name: `Parcel Label Scans ${dKey}`,
          source: 'QC_LABEL_SCAN',
          status: 'COMPLETED',
          total_skus: dateScans.length,
          total_units: dateScans.reduce((sum, x) => sum + (parseInt(x.qty, 10) || 1), 0),
          total_material_cost: 0,
          imported_by: updatedBy,
          items_json: {
            date: dKey,
            scans: dateScans,
            updatedAt: new Date().toISOString(),
            updatedBy: updatedBy
          },
          updated_at: new Date().toISOString()
        };

        requests.push(
          supabaseRequest(
            'production_batches?on_conflict=batch_id',
            {
              method: 'POST',
              headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify(payload)
            },
            customUrl,
            customKey
          )
        );
      }

      const results = await Promise.all(requests);
      cachedCrossDateData.fetchedAt = 0;
      return results.every((r) => r.ok);
    } catch (e) {
      console.warn('saveLabelScansToCloud error:', e);
      return false;
    }
  }

  /**
   * Saves extra orders imported directly in parcel-label-tracker to QC_LABEL_ORDERS_<date>
   * (100% isolated from QC_PARCEL_DATA_<date> so daily-parcel-checker is never overwritten)
   */
  async function saveExtraOrdersToCloud(date, extraOrders, updatedBy = 'ฝ่ายจัดส่ง', customUrl, customKey) {
    const targetDate = date || getTodayString();
    const cleanOrders = deduplicateOrderArray(extraOrders);
    try {
      const payload = {
        batch_id: `QC_LABEL_ORDERS_${targetDate}`,
        batch_name: `Parcel Label Extra Orders ${targetDate}`,
        source: 'QC_LABEL_ORDERS',
        status: 'COMPLETED',
        total_skus: cleanOrders.length,
        total_units: cleanOrders.reduce((sum, o) => sum + (parseInt(o.qty, 10) || 1), 0),
        total_material_cost: 0,
        imported_by: updatedBy,
        items_json: {
          date: targetDate,
          orders: cleanOrders,
          updatedAt: new Date().toISOString(),
          updatedBy: updatedBy
        },
        updated_at: new Date().toISOString()
      };

      const res = await supabaseRequest(
        'production_batches?on_conflict=batch_id',
        {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(payload)
        },
        customUrl,
        customKey
      );
      cachedCrossDateData.fetchedAt = 0;
      return res.ok;
    } catch (e) {
      console.warn('saveExtraOrdersToCloud error:', e);
      return false;
    }
  }

  /**
   * Deletes uploaded orders and/or label scans & images in parcel-label-tracker.
   * Never touches QC_PARCEL_DATA_<date> from daily-parcel-checker.
   */
  async function deleteDailyDataFromCloud(date, options = { clearOrders: true, clearLabelScans: true }, scanIdsToDelete = [], customUrl, customKey) {
    const targetDate = date || getTodayString();
    try {
      const requests = [];
      if (options.clearOrders) {
        requests.push(
          supabaseRequest(
            'production_batches?batch_id=like.QC_LABEL_ORDERS_*',
            { method: 'DELETE' },
            customUrl,
            customKey
          )
        );
      }
      if (options.clearLabelScans) {
        if (Array.isArray(scanIdsToDelete)) {
          scanIdsToDelete.forEach((id) => {
            if (id) memoryImageCache.delete(id);
          });
        }
        requests.push(
          supabaseRequest(
            'production_batches?or=(batch_id.like.QC_LABEL_SCAN_*,batch_id.like.QC_LABEL_IMG_*)',
            { method: 'DELETE' },
            customUrl,
            customKey
          )
        );
      }

      if (requests.length === 0) return true;
      await Promise.all(requests);
      cachedCrossDateData = { fetchedAt: 0, qrScans: [], labelScans: [], extraOrders: [] };
      await idbSet('daily_state', targetDate, null);
      return true;
    } catch (e) {
      console.warn('deleteDailyDataFromCloud error:', e);
      return false;
    }
  }

  /**
   * Deletes a single label scan and/or single order across QC_LABEL_SCAN_* and QC_LABEL_ORDERS_* batches
   * without touching QC_PARCEL_DATA_*.
   */
  async function deleteSingleItemFromCloud(payload = {}, updatedBy = 'แอดมิน', customUrl, customKey) {
    const { scanId, cleanTracking, cleanOrderId } = payload;
    try {
      if (scanId) {
        await deleteLabelImageFromCloud(scanId, customUrl, customKey);
      }
      const res = await supabaseRequest(
        'production_batches?or=(batch_id.like.QC_LABEL_SCAN_*,batch_id.like.QC_LABEL_ORDERS_*)&select=batch_id,items_json',
        { method: 'GET' },
        customUrl,
        customKey
      );
      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const bid = String(row.batch_id || '');
            const parsed = typeof row.items_json === 'string'
              ? JSON.parse(row.items_json || '{}')
              : (row.items_json || {});

            if (scanId && bid.startsWith('QC_LABEL_SCAN_')) {
              const batchDate = bid.replace('QC_LABEL_SCAN_', '');
              const scans = Array.isArray(parsed.scans) ? parsed.scans : [];
              const filtered = scans.filter((s) => s && s.id !== scanId);
              if (filtered.length !== scans.length) {
                await saveLabelScansToCloud(batchDate, filtered, updatedBy, customUrl, customKey);
              }
            } else if ((cleanTracking || cleanOrderId) && bid.startsWith('QC_LABEL_ORDERS_')) {
              const batchDate = bid.replace('QC_LABEL_ORDERS_', '');
              const ords = Array.isArray(parsed.orders) ? parsed.orders : [];
              const filtered = ords.filter((o) => {
                if (!o) return false;
                const oTrk = normalizeTracking(o.cleanTracking || o.trackingId || '');
                const oOrd = normalizeOrderId(o.orderId || '');
                if (cleanTracking && oTrk === cleanTracking) return false;
                if (cleanOrderId && oOrd === cleanOrderId) return false;
                return true;
              });
              if (filtered.length !== ords.length) {
                await saveExtraOrdersToCloud(batchDate, filtered, updatedBy, customUrl, customKey);
              }
            }
          }
        }
      }
      cachedCrossDateData = { fetchedAt: 0, qrScans: [], labelScans: [], extraOrders: [] };
      return true;
    } catch (e) {
      console.warn('deleteSingleItemFromCloud error:', e);
      return false;
    }
  }

  async function deleteLabelImageFromCloud(scanId, customUrl, customKey) {
    if (!scanId) return false;
    memoryImageCache.delete(scanId);
    try {
      const res = await supabaseRequest(
        `production_batches?batch_id=eq.${encodeURIComponent('QC_LABEL_IMG_' + scanId)}`,
        { method: 'DELETE' },
        customUrl,
        customKey
      );
      cachedCrossDateData.fetchedAt = 0;
      return res.ok;
    } catch (e) {
      return false;
    }
  }

  // Cache for cross-date QR scans, label scans & weekly uploaded orders so repeated syncs are instant (< 0.2s)
  let cachedCrossDateData = {
    fetchedAt: 0,
    qrScans: [],
    labelScans: [],
    extraOrders: [],
    qrOrdersByDate: {},
    extraOrdersByDate: {},
    labelScansByDate: {}
  };

  async function fetchCrossDateScansFromCloud(customUrl, customKey) {
    const now = Date.now();
    if (now - cachedCrossDateData.fetchedAt < 12000 && (cachedCrossDateData.qrScans.length > 0 || cachedCrossDateData.extraOrders.length > 0)) {
      return cachedCrossDateData;
    }
    try {
      const query = 'production_batches?or=(batch_id.like.QC_PARCEL_DATA_*,batch_id.like.QC_LABEL_SCAN_*,batch_id.like.QC_LABEL_ORDERS_*)&select=batch_id,items_json,updated_at&order=updated_at.desc&limit=90';
      const res = await supabaseRequest(query, { method: 'GET' }, customUrl, customKey);
      if (!res.ok) return cachedCrossDateData;
      const rows = await res.json();
      if (!Array.isArray(rows)) return cachedCrossDateData;

      const allQrScans = [];
      const allLabelScans = [];
      const allExtraOrders = [];
      const qrOrdersByDate = {};
      const extraOrdersByDate = {};
      const labelScansByDate = {};
      const seenQrTrackings = new Set();

      for (const row of rows) {
        const bid = String(row.batch_id || '');
        const parsed = typeof row.items_json === 'string'
          ? JSON.parse(row.items_json || '{}')
          : (row.items_json || {});

        if (bid.startsWith('QC_PARCEL_DATA_')) {
          const batchDate = bid.replace('QC_PARCEL_DATA_', '').slice(0, 10);
          const ords = Array.isArray(parsed.orders) ? parsed.orders : [];
          if (/^\d{4}-\d{2}-\d{2}$/.test(batchDate) && ords.length > 0) {
            if (!qrOrdersByDate[batchDate]) qrOrdersByDate[batchDate] = [];
            for (const o of ords) {
              if (o) qrOrdersByDate[batchDate].push(Object.assign({}, o, { shipDate: o.shipDate || batchDate }));
            }
          }
          const scans = Array.isArray(parsed.scans) ? parsed.scans : [];
          for (const s of scans) {
            if (!s || s.isBlocked || s.isPulledBack) continue;
            const trk = normalizeTracking(s.cleanTracking || s.trackingId || '');
            if (trk && !seenQrTrackings.has(trk)) {
              seenQrTrackings.add(trk);
              allQrScans.push(Object.assign({}, s, {
                cleanTracking: trk,
                scanDate: s.scanDate || batchDate
              }));
            }
          }
        } else if (bid.startsWith('QC_LABEL_SCAN_')) {
          const batchDate = bid.replace('QC_LABEL_SCAN_', '').slice(0, 10);
          const scans = Array.isArray(parsed.scans) ? parsed.scans : [];
          for (const ls of scans) {
            if (ls) {
              const dKey = (ls.scanDate || batchDate || '').slice(0, 10);
              const normalizedLs = Object.assign({}, ls, { scanDate: dKey || batchDate });
              allLabelScans.push(normalizedLs);
              if (/^\d{4}-\d{2}-\d{2}$/.test(dKey)) {
                if (!labelScansByDate[dKey]) labelScansByDate[dKey] = [];
                labelScansByDate[dKey].push(normalizedLs);
              }
            }
          }
        } else if (bid.startsWith('QC_LABEL_ORDERS_')) {
          const batchDate = bid.replace('QC_LABEL_ORDERS_', '').slice(0, 10);
          const ords = Array.isArray(parsed.orders) ? parsed.orders : [];
          for (const o of ords) {
            if (o) {
              const dKey = (o.shipDate || batchDate || '').slice(0, 10);
              const normalizedOrd = Object.assign({}, o, { shipDate: dKey || batchDate });
              allExtraOrders.push(normalizedOrd);
              if (/^\d{4}-\d{2}-\d{2}$/.test(dKey)) {
                if (!extraOrdersByDate[dKey]) extraOrdersByDate[dKey] = [];
                extraOrdersByDate[dKey].push(normalizedOrd);
              }
            }
          }
        }
      }

      cachedCrossDateData = {
        fetchedAt: now,
        qrScans: allQrScans,
        labelScans: deduplicateLabelScans(allLabelScans),
        extraOrders: deduplicateOrderArray(allExtraOrders),
        qrOrdersByDate,
        extraOrdersByDate,
        labelScansByDate
      };
      return cachedCrossDateData;
    } catch (e) {
      console.warn('fetchCrossDateScansFromCloud warning:', e);
      return cachedCrossDateData;
    }
  }

  function buildDailyBreakdown(crossData, combinedQrScans, activeDate, activeDayOrders, activeDayLabelScans) {
    const dateSet = new Set();
    if (activeDate) dateSet.add(activeDate);
    Object.keys(crossData.qrOrdersByDate || {}).forEach((d) => dateSet.add(d));
    Object.keys(crossData.extraOrdersByDate || {}).forEach((d) => dateSet.add(d));
    Object.keys(crossData.labelScansByDate || {}).forEach((d) => dateSet.add(d));

    const sortedDates = Array.from(dateSet)
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort((a, b) => b.localeCompare(a))
      .slice(0, 35);

    return sortedDates.map((d) => {
      const dayOrders = d === activeDate
        ? activeDayOrders
        : deduplicateOrderArray([
            ...((crossData.extraOrdersByDate && crossData.extraOrdersByDate[d]) || []),
            ...((crossData.qrOrdersByDate && crossData.qrOrdersByDate[d]) || [])
          ]);
      const dayLabels = d === activeDate
        ? activeDayLabelScans
        : deduplicateLabelScans((crossData.labelScansByDate && crossData.labelScansByDate[d]) || []);

      const rec = reconcileThreeWayStatus(dayOrders, combinedQrScans, dayLabels, d);
      const s = rec.summary;
      return {
        date: d,
        orderCount: s.totalOrders || 0,
        totalUnits: s.totalUnits || 0,
        labelPhotoCount: s.labelPhotoCount || 0,
        pendingLineCount: s.pendingLineCount || 0,
        qrScannedCount: s.qrScannedCount || 0,
        verifiedAllCount: s.verifiedAllCount || 0,
        photoOnlyCount: s.photoOnlyCount || 0,
        qrOnlyCount: s.qrOnlyCount || 0,
        orderPendingCount: s.orderPendingCount || 0,
        unmatchedPhotoCount: s.unmatchedPhotoCount || 0,
        issueCount: (s.photoOnlyCount || 0) + (s.qrOnlyCount || 0) + (s.unmatchedPhotoCount || 0) + (s.orderPendingCount || 0),
        verifiedPct: s.totalOrders > 0 ? Math.round(((s.verifiedAllCount || 0) / s.totalOrders) * 100) : 0
      };
    }).filter((row) => row.orderCount > 0 || row.labelPhotoCount > 0 || row.pendingLineCount > 0 || row.date === activeDate);
  }

  /**
   * Fetches cloud rows for targetDate + cross-date QR scans & builds BOTH:
   * - dailyOnly: Strictly orders & label photos for targetDate (Default view!)
   * - allDays: Cumulative across all days (when user switches to "สะสมทั้งหมด")
   * - dailyBreakdown: Per-day summary rows sorted newest-first for Daily Report table & 1-click daily Excel export
   */
  async function syncDailyDataFromCloud(date, customUrl, customKey, options = {}) {
    const targetDate = date || getTodayString();
    const viewMode = options.viewMode === 'all' ? 'all' : 'daily';
    const bParcel = `QC_PARCEL_DATA_${targetDate}`;
    const bLabelOrders = `QC_LABEL_ORDERS_${targetDate}`;
    const bLabelScan = `QC_LABEL_SCAN_${targetDate}`;
    const bTruckLog = `QC_TRUCK_LOG_${targetDate}`;

    let qrSystemOrders = [];
    let sameDateQrScans = [];
    let extraOrders = [];
    let labelScans = [];
    let truckLogs = [];

    try {
      const query = `production_batches?batch_id=in.(${encodeURIComponent(bParcel)},${encodeURIComponent(bLabelOrders)},${encodeURIComponent(bLabelScan)},${encodeURIComponent(bTruckLog)})&select=batch_id,items_json,updated_at,imported_by`;
      const [res, crossData] = await Promise.all([
        supabaseRequest(query, { method: 'GET' }, customUrl, customKey),
        fetchCrossDateScansFromCloud(customUrl, customKey)
      ]);

      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const parsed = typeof row.items_json === 'string'
              ? JSON.parse(row.items_json || '{}')
              : (row.items_json || {});

            if (row.batch_id === bParcel) {
              qrSystemOrders = (Array.isArray(parsed.orders) ? parsed.orders : []).map((o) =>
                Object.assign({}, o, { shipDate: o.shipDate || targetDate })
              );
              sameDateQrScans = Array.isArray(parsed.scans) ? parsed.scans : [];
            } else if (row.batch_id === bLabelOrders) {
              extraOrders = (Array.isArray(parsed.orders) ? parsed.orders : []).map((o) =>
                Object.assign({}, o, { shipDate: o.shipDate || targetDate })
              );
            } else if (row.batch_id === bLabelScan) {
              labelScans = (Array.isArray(parsed.scans) ? parsed.scans : []).map((s) =>
                Object.assign({}, s, { scanDate: s.scanDate || targetDate })
              );
            } else if (row.batch_id === bTruckLog) {
              truckLogs = Array.isArray(parsed.trucks) ? parsed.trucks : [];
            }
          }
        }
      }

      // Cross-date QR scans strictly as lookup reference so next-morning scans always match!
      const sameDateQrTrackings = new Set(
        sameDateQrScans.map((s) => normalizeTracking(s.cleanTracking || s.trackingId || '')).filter(Boolean)
      );
      const lookupSameDateQrScans = sameDateQrScans.map((s) => Object.assign({}, s, { isCrossDateScan: true }));
      const crossQrScans = (crossData.qrScans || [])
        .filter((s) => !sameDateQrTrackings.has(s.cleanTracking))
        .map((s) => Object.assign({}, s, { isCrossDateScan: true }));
      const combinedQrScans = [...lookupSameDateQrScans, ...crossQrScans];

      // 1. STRICT DAILY-ONLY DATASET (Orders from targetDate QC_LABEL_ORDERS + QC_PARCEL_DATA, Photos strictly from targetDate)
      const dailyOrders = deduplicateOrderArray([...extraOrders, ...qrSystemOrders]);
      const dailyLabelScans = deduplicateLabelScans(
        labelScans.filter((s) => !s.scanDate || String(s.scanDate).slice(0, 10) === targetDate)
      );
      const dailyReconciled = reconcileThreeWayStatus(dailyOrders, combinedQrScans, dailyLabelScans, targetDate);

      // 2. CUMULATIVE ALL-DAYS DATASET (Available when user switches to "สะสมทั้งหมด")
      const allQrOrdersFlat = Object.values(crossData.qrOrdersByDate || {}).flat();
      const allOrders = deduplicateOrderArray([...(crossData.extraOrders || []), ...allQrOrdersFlat, ...extraOrders, ...qrSystemOrders]);
      const allLabelScans = deduplicateLabelScans([...(crossData.labelScans || []), ...labelScans]);
      const allReconciled = reconcileThreeWayStatus(allOrders, combinedQrScans, allLabelScans, targetDate);

      // 3. DAILY BREAKDOWN TABLE (Per-day metrics across recent days)
      const dailyBreakdown = buildDailyBreakdown(crossData, combinedQrScans, targetDate, dailyOrders, dailyLabelScans);

      const activeOrders = viewMode === 'all' ? allOrders : dailyOrders;
      const activeLabels = viewMode === 'all' ? allLabelScans : dailyLabelScans;
      const activeReconciled = viewMode === 'all' ? allReconciled : dailyReconciled;

      const result = {
        date: targetDate,
        viewMode,
        qrSystemOrders,
        extraOrders: activeOrders,
        orders: activeOrders,
        qrScans: combinedQrScans,
        labelScans: activeLabels,
        truckLogs,
        reconciled: activeReconciled,
        dailyOnly: { orders: dailyOrders, labelScans: dailyLabelScans, reconciled: dailyReconciled },
        allDays: { orders: allOrders, labelScans: allLabelScans, reconciled: allReconciled },
        dailyBreakdown
      };

      await idbSet('daily_state', targetDate, result);
      return result;
    } catch (e) {
      console.warn('syncDailyDataFromCloud warning:', e);
      const dailyOrders = deduplicateOrderArray([...extraOrders, ...qrSystemOrders]);
      const dailyLabelScans = deduplicateLabelScans(labelScans);
      const lookupSameDateQrScans = sameDateQrScans.map((s) => Object.assign({}, s, { isCrossDateScan: true }));
      const reconciled = reconcileThreeWayStatus(dailyOrders, lookupSameDateQrScans, dailyLabelScans, targetDate);
      return {
        date: targetDate,
        viewMode,
        qrSystemOrders,
        extraOrders: dailyOrders,
        orders: dailyOrders,
        qrScans: lookupSameDateQrScans,
        labelScans: dailyLabelScans,
        truckLogs,
        reconciled,
        dailyOnly: { orders: dailyOrders, labelScans: dailyLabelScans, reconciled },
        allDays: { orders: dailyOrders, labelScans: dailyLabelScans, reconciled },
        dailyBreakdown: []
      };
    }
  }

  /**
   * Used by LINE Webhook & Web Upload to record a single scanned label photo,
   * automatically matching against today's (or recent days') orders & QR scans,
   * enforcing 1 tracking = 1 record per day, and saving both image & metadata.
   */
  async function recordIncomingLabelScan(extractedData, imageDataUrl, options = {}, customUrl, customKey) {
    const today = options.date || getTodayString();
    const sourceChannel = options.sourceChannel || 'LINE_GROUP';
    const senderName = options.senderName || 'ทีมแพ็ค/ส่งของ';

    // 1. Check today's data first; if not matched, also check yesterday's orders in case of cross-day packing
    const todayData = await syncDailyDataFromCloud(today, customUrl, customKey);
    let targetDate = today;
    let targetData = todayData;

    const cleanTrk = normalizeTracking(extractedData.trackingId || '');
    const cleanRefTrk = normalizeTracking(extractedData.referenceTrackingId || '');
    const cleanOrd = normalizeOrderId(extractedData.orderId || '');

    const matchInData = (dataObj) => {
      if (!dataObj) return { order: null, qrScan: null };
      const allOrdersPool = [...(dataObj.orders || []), ...(dataObj.qrSystemOrders || [])];
      const ord = allOrdersPool.find((o) => {
        const oTrk = normalizeTracking(o.cleanTracking || o.trackingId);
        const oOrd = normalizeOrderId(o.orderId);
        return (
          (cleanTrk && oTrk === cleanTrk) ||
          (cleanRefTrk && oTrk === cleanRefTrk) ||
          (cleanOrd && oOrd === cleanOrd)
        );
      }) || null;
      const qr = (dataObj.qrScans || []).find((s) => {
        const sTrk = normalizeTracking(s.cleanTracking || s.trackingId);
        const sParent = normalizeTracking(s.parentTracking || '');
        const sOrd = normalizeOrderId(s.matchedOrderId);
        return (
          (cleanTrk && sTrk === cleanTrk) ||
          (cleanRefTrk && (sTrk === cleanRefTrk || sParent === cleanRefTrk)) ||
          (cleanOrd && sOrd === cleanOrd)
        );
      }) || null;
      return { order: ord, qrScan: qr };
    };

    let matched = matchInData(todayData);

    // If not found in today's orders/QR scans and user didn't force a specific date, check yesterday
    if (!matched.order && !matched.qrScan && !options.strictDate && (cleanTrk || cleanRefTrk || cleanOrd)) {
      const yesterday = adjustDateString(today, -1);
      const yestData = await syncDailyDataFromCloud(yesterday, customUrl, customKey);
      const yestMatch = matchInData(yestData);
      if (yestMatch.order || yestMatch.qrScan) {
        targetDate = yesterday;
        targetData = yestData;
        matched = yestMatch;
      }
    }

    // If still not found in today/yesterday, check recent cross-day orders (already in memory — zero extra fetch)
    if (!matched.order && todayData && todayData.allDays && Array.isArray(todayData.allDays.orders) && (cleanTrk || cleanRefTrk || cleanOrd)) {
      const crossOrd = todayData.allDays.orders.find((o) => {
        const oTrk = normalizeTracking(o.cleanTracking || o.trackingId);
        const oOrd = normalizeOrderId(o.orderId);
        return (
          (cleanTrk && oTrk === cleanTrk) ||
          (cleanRefTrk && oTrk === cleanRefTrk) ||
          (cleanOrd && oOrd === cleanOrd)
        );
      }) || null;
      if (crossOrd) {
        matched = { order: crossOrd, qrScan: matched.qrScan };
      }
    }

    // Check if this tracking/order was already photographed (Deduplication & Duplicate Alerting!)
    const existingScan = targetData.labelScans.find((ls) =>
      (cleanTrk && ls.cleanTracking === cleanTrk) ||
      (cleanOrd && ls.cleanOrderId === cleanOrd)
    );

    const scanId = existingScan
      ? existingScan.id
      : `LBL-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;

    const nowTime = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(11, 19);
    const effectiveScanDate = existingScan && existingScan.scanDate ? existingScan.scanDate : targetDate;
    const prevDupCount = existingScan ? (parseInt(existingScan.duplicateCount, 10) || 0) : 0;
    const newDupCount = existingScan ? prevDupCount + 1 : 0;
    const firstScanTime = existingScan ? (existingScan.firstScanTime || existingScan.scanTime || nowTime) : nowTime;

    let duplicateHistory = [];
    if (existingScan) {
      const baseHist = Array.isArray(existingScan.duplicateHistory) && existingScan.duplicateHistory.length > 0
        ? existingScan.duplicateHistory
        : [{ time: firstScanTime, sender: existingScan.senderName || 'ระบบ', fileName: existingScan.fileName || '' }];
      duplicateHistory = [...baseHist, { time: nowTime, sender: senderName, fileName: options.fileName || '' }];
    }

    const requestedMode = options.approvalStatus || (sourceChannel === 'LINE_GROUP' ? 'SMART_AUTO' : 'APPROVED');
    const approvalDecision = resolveSmartApprovalStatus({
      requestedMode,
      existingApproval: existingScan ? existingScan.approvalStatus : '',
      matchedOrder: matched.order,
      cleanTrk,
      cleanRefTrk
    });
    const resolvedApproval = approvalDecision.approvalStatus;

    const newScanObj = {
      id: scanId,
      scanDate: effectiveScanDate,
      scanTime: nowTime,
      firstScanTime: firstScanTime,
      duplicateCount: newDupCount,
      duplicateHistory: duplicateHistory,
      approvalStatus: resolvedApproval,
      approvedBy: approvalDecision.smartAutoApproved ? 'Smart Auto-Approve (ตรงออเดอร์จริง)' : (existingScan ? existingScan.approvedBy || '' : ''),
      approvedAt: approvalDecision.smartAutoApproved ? new Date().toISOString() : (existingScan ? existingScan.approvedAt || '' : ''),
      pendingReason: approvalDecision.pendingReason || '',
      fileName: options.fileName || (existingScan ? existingScan.fileName : '') || '',
      trackingId: cleanTrk || (matched.order ? matched.order.trackingId : '') || '',
      cleanTracking: cleanTrk || (matched.order ? normalizeTracking(matched.order.trackingId) : '') || '',
      referenceTrackingId: cleanRefTrk || '',
      masterWaybill: normalizeTracking(extractedData.masterWaybill || ''),
      splitBoxLabel: String(extractedData.splitBoxLabel || '').trim(),
      orderId: extractedData.orderId || (matched.order ? matched.order.orderId : '') || (matched.qrScan ? matched.qrScan.matchedOrderId : '') || '',
      cleanOrderId: cleanOrd || (matched.order ? normalizeOrderId(matched.order.orderId) : '') || '',
      carrier: detectCarrier(cleanTrk, extractedData.carrier || (matched.order ? matched.order.carrier : '')),
      platform: detectPlatform(extractedData.orderId || (matched.order ? matched.order.orderId : ''), extractedData.platform, extractedData.carrier),
      sku: (matched.order && matched.order.sku) ? matched.order.sku : (extractedData.sku || extractedData.productName || ''),
      productName: extractedData.productName || (matched.order ? matched.order.sku : '') || '',
      qty: (matched.order && matched.order.qty) ? (parseInt(matched.order.qty, 10) || 1) : (extractedData.qty || 1),
      customerName: extractedData.customerName || (matched.order ? matched.order.customerName : '') || '',
      province: extractedData.province || (matched.order ? matched.order.province : '') || '',
      confidence: extractedData.confidence || 'HIGH',
      notes: extractedData.notes || '',
      sourceChannel: sourceChannel,
      senderName: senderName,
      hasCloudImage: Boolean(imageDataUrl || (existingScan && existingScan.hasCloudImage)),
      followUpStatus: existingScan ? existingScan.followUpStatus : 'PENDING_PICKUP',
      currentHub: existingScan ? existingScan.currentHub : '',
      followUpNote: existingScan ? existingScan.followUpNote : '',
      checkedBy: existingScan ? existingScan.checkedBy : '',
      checkedAt: existingScan ? existingScan.checkedAt : '',
      updatedAt: new Date().toISOString()
    };

    // 2. Save Image in isolated row QC_LABEL_IMG_<scanId>
    if (imageDataUrl) {
      await saveLabelImageToCloud(scanId, imageDataUrl, newScanObj, customUrl, customKey);
    }

    // 3. Deduplicate & Save Label Scans list
    const updatedList = deduplicateLabelScans([...targetData.labelScans, newScanObj]);
    await saveLabelScansToCloud(effectiveScanDate, updatedList, senderName, customUrl, customKey);

    // 3b. Bridge to QC_SPLIT_PAIRINGS if this split-parcel photo is APPROVED & references a real non-cancelled order
    let splitPairingSynced = false;
    if (resolvedApproval === 'APPROVED' && newScanObj.cleanTracking && newScanObj.referenceTrackingId && matched.order && !matched.order.isCancelled) {
      splitPairingSynced = await syncApprovedSplitPairingToCloud(newScanObj, matched.order, senderName, customUrl, customKey);
    }

    // 4. Determine 3-Way Verification Result for instant LINE Bot reply / UI feedback
    const hasOrder = Boolean(matched.order);
    const hasQr = Boolean(matched.qrScan);
    let threeWayStatus = 'UNMATCHED_PHOTO';
    if (hasOrder && hasQr) threeWayStatus = 'VERIFIED_ALL';
    else if (hasOrder && !hasQr) threeWayStatus = 'PHOTO_ONLY';
    else if (!hasOrder && hasQr) threeWayStatus = 'VERIFIED_ALL'; // QR was scanned and photo taken

    return {
      scan: newScanObj,
      targetDate: effectiveScanDate,
      isUpdatedExisting: Boolean(existingScan),
      previousScan: existingScan || null,
      duplicateCount: newDupCount,
      hasOrder,
      hasQr,
      splitPairingSynced,
      smartAutoApproved: approvalDecision.smartAutoApproved,
      pendingReason: approvalDecision.pendingReason,
      threeWayStatus,
      matchedOrder: matched.order,
      matchedQrScan: matched.qrScan
    };
  }

  /**
   * Smart Auto-Approve Decision Engine:
   * - Auto-approves LINE label photos that strictly match a real, non-cancelled order (including BEST split "หมายเหตุ:")
   * - Holds unreadable, unmatched, or cancelled orders in PENDING_LINE for owner/admin inspection!
   */
  function resolveSmartApprovalStatus({ requestedMode, existingApproval, matchedOrder, cleanTrk, cleanRefTrk }) {
    if (existingApproval === 'APPROVED') {
      return { approvalStatus: 'APPROVED', smartAutoApproved: false, pendingReason: '' };
    }
    if (requestedMode === 'APPROVED') {
      return { approvalStatus: 'APPROVED', smartAutoApproved: false, pendingReason: '' };
    }
    if (requestedMode === 'PENDING_LINE') {
      return { approvalStatus: 'PENDING_LINE', smartAutoApproved: false, pendingReason: 'รอแอดมินตรวจสอบ' };
    }
    // SMART_AUTO mode
    const hasReadableTrk = Boolean(cleanTrk || cleanRefTrk);
    if (!hasReadableTrk) {
      return { approvalStatus: 'PENDING_LINE', smartAutoApproved: false, pendingReason: 'AI อ่านเลขพัสดุไม่ชัด' };
    }
    if (!matchedOrder) {
      return { approvalStatus: 'PENDING_LINE', smartAutoApproved: false, pendingReason: 'ไม่พบในไฟล์คำสั่งซื้อ (กักตรวจกันลาเบลแปลกปลอม)' };
    }
    const isCancelled = Boolean(
      matchedOrder.isCancelled ||
      /ยกเลิก|cancel|unpaid|ยังไม่ชำระ|void/i.test(String(matchedOrder.orderStatus || ''))
    );
    if (isCancelled) {
      return { approvalStatus: 'PENDING_LINE', smartAutoApproved: false, pendingReason: '🚨 ออเดอร์ถูกยกเลิกแล้ว!' };
    }
    return { approvalStatus: 'APPROVED', smartAutoApproved: true, pendingReason: '' };
  }

  /**
   * Anti-Fraud OCR-to-FastScan Bridge:
   * When a trusted admin approves a split-parcel label photo (e.g. BEST 330...001 with "หมายเหตุ: 66857237834109"),
   * validates same BEST waybill group + qty cap + non-cancelled parent order, and syncs to QC_SPLIT_PAIRINGS
   * so Fast Scan & daily-parcel-checker recognize it immediately with the LINE photo as evidence!
   */
  function parseBestSplitCode(raw) {
    const clean = normalizeTracking(raw);
    const m = clean.match(/^(330\d{3})(\d{2})(\d{4})(\d{3})$/);
    if (!m) return null;
    const boxIndex = parseInt(m[4], 10);
    if (boxIndex < 1 || boxIndex > 50) return null;
    return { clean, groupSignature: `${m[1]}:${m[3]}`, boxIndex };
  }

  async function syncApprovedSplitPairingToCloud(scanObj, matchedOrder, approvedBy = 'แอดมิน', customUrl, customKey) {
    try {
      const childTrk = normalizeTracking(scanObj.cleanTracking || scanObj.trackingId || '');
      const parentTrk = normalizeTracking(scanObj.referenceTrackingId || '');
      if (!childTrk || !parentTrk || childTrk === parentTrk) return false;
      // Only bridge split-parcel child labels (e.g. BEST 330...001/002)
      const bestInfo = parseBestSplitCode(childTrk);
      if (!bestInfo) return false;
      if (matchedOrder && matchedOrder.isCancelled) return false;

      // 1. Fetch existing QC_SPLIT_PAIRINGS from Supabase
      let existingPairings = [];
      let adminPin = '1973';
      try {
        const res = await supabaseRequest('production_batches?batch_id=eq.QC_SPLIT_PAIRINGS', { method: 'GET' }, customUrl, customKey);
        if (res.ok) {
          const rows = await res.json();
          if (Array.isArray(rows) && rows[0] && rows[0].items_json) {
            const parsed = typeof rows[0].items_json === 'string' ? JSON.parse(rows[0].items_json) : rows[0].items_json;
            if (Array.isArray(parsed.pairings)) existingPairings = parsed.pairings;
            if (parsed.adminPin) adminPin = parsed.adminPin;
          }
        }
      } catch (e) {}

      // Anti-fraud check: child cannot already belong to a DIFFERENT parent order
      const conflictingOwner = existingPairings.find((p) =>
        p && normalizeTracking(p.parentTracking) !== parentTrk &&
        Array.isArray(p.childTrackings) && p.childTrackings.includes(childTrk)
      );
      if (conflictingOwner) return false;

      const maxQty = Math.max(2, parseInt(matchedOrder && matchedOrder.qty, 10) || 2);
      const existingIdx = existingPairings.findIndex((p) => p && normalizeTracking(p.parentTracking) === parentTrk);

      if (existingIdx !== -1) {
        const prev = existingPairings[existingIdx];
        const prevChildren = Array.isArray(prev.childTrackings) ? [...prev.childTrackings] : [];
        if (!prevChildren.includes(childTrk)) {
          // Enforce same BEST waybill group & qty cap
          if (prev.groupSignature && prev.groupSignature !== bestInfo.groupSignature) return false;
          if (prevChildren.length >= Math.max(maxQty, prev.expectedQty || 2)) return false;
          prevChildren.push(childTrk);
          prevChildren.sort();
          existingPairings[existingIdx] = Object.assign({}, prev, {
            childTrackings: prevChildren,
            groupSignature: prev.groupSignature || bestInfo.groupSignature,
            pairedBy: `LINE OCR + อนุมัติโดย ${approvedBy}`,
            pairedAt: new Date().toISOString(),
            hasEvidencePhoto: true,
            evidenceImageId: prev.evidenceImageId || scanObj.id
          });
        } else {
          return true; // Already paired
        }
      } else {
        existingPairings.unshift({
          id: 'PAIR-OCR-' + Date.now(),
          parentTracking: parentTrk,
          rawParentTracking: (matchedOrder && matchedOrder.trackingId) || parentTrk,
          orderId: (matchedOrder && matchedOrder.orderId) || scanObj.orderId || '',
          sku: (matchedOrder && matchedOrder.sku) || scanObj.sku || '',
          platform: (matchedOrder && matchedOrder.platform) || scanObj.platform || 'Shopee',
          carrier: 'BEST Express',
          shipDate: (matchedOrder && matchedOrder.shipDate) || scanObj.scanDate || getTodayString(),
          expectedQty: maxQty,
          childTrackings: [childTrk],
          groupSignature: bestInfo.groupSignature,
          pairedBy: `LINE OCR + อนุมัติโดย ${approvedBy}`,
          pairedAt: new Date().toISOString(),
          hasEvidencePhoto: true,
          evidenceImageId: scanObj.id
        });
      }

      const payload = {
        batch_id: 'QC_SPLIT_PAIRINGS',
        batch_name: 'Admin Split-Parcel Pairings (Anti-Fraud Pair-Lock)',
        source: 'DAILY_PARCEL_SPLIT_PAIRINGS',
        status: 'COMPLETED',
        total_skus: existingPairings.length,
        total_units: existingPairings.reduce((s, p) => s + ((p.childTrackings || []).length), 0),
        total_material_cost: 0,
        imported_by: `LINE OCR (${approvedBy})`,
        items_json: JSON.stringify({
          pairings: existingPairings.slice(0, 2000),
          adminPin: adminPin,
          updatedAt: new Date().toISOString(),
          updatedBy: `LINE OCR (${approvedBy})`
        })
      };
      const putRes = await supabaseRequest(
        'production_batches?on_conflict=batch_id',
        {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(payload)
        },
        customUrl,
        customKey
      );
      return putRes.ok;
    } catch (e) {
      console.warn('syncApprovedSplitPairingToCloud error:', e);
      return false;
    }
  }

  /**
   * Approves one or multiple Pending LINE Label Scans so they immediately appear on Tab 1 Dashboard
   * AND automatically bridges approved BEST split-parcel photos (with หมายเหตุ: parent tracking) to QC_SPLIT_PAIRINGS!
   */
  async function approvePendingLineScans(date, scanIds = [], approvedBy = 'แอดมิน', customUrl, customKey) {
    const targetDate = date || getTodayString();
    const dailyData = await syncDailyDataFromCloud(targetDate, customUrl, customKey);
    const idSet = new Set(Array.isArray(scanIds) ? scanIds : []);
    const approveAll = idSet.size === 0;
    const nowIso = new Date().toISOString();
    const allOrdersPool = [...(dailyData.orders || []), ...(dailyData.qrSystemOrders || [])];
    const newlyApprovedSplits = [];

    const updatedScans = (dailyData.labelScans || []).map((s) => {
      if (!s) return s;
      if (s.approvalStatus === 'PENDING_LINE' && (approveAll || idSet.has(s.id))) {
        const nextObj = Object.assign({}, s, {
          approvalStatus: 'APPROVED',
          approvedBy: approvedBy,
          approvedAt: nowIso
        });
        if (nextObj.cleanTracking && nextObj.referenceTrackingId) {
          newlyApprovedSplits.push(nextObj);
        }
        return nextObj;
      }
      return s;
    });

    await saveLabelScansToCloud(targetDate, updatedScans, approvedBy, customUrl, customKey);

    for (const sp of newlyApprovedSplits) {
      const refTrk = normalizeTracking(sp.referenceTrackingId);
      const matchedOrd = allOrdersPool.find((o) => normalizeTracking(o.cleanTracking || o.trackingId) === refTrk) || null;
      if (matchedOrd && !matchedOrd.isCancelled) {
        await syncApprovedSplitPairingToCloud(sp, matchedOrd, approvedBy, customUrl, customKey);
      }
    }

    return updatedScans;
  }

  /**
   * Truck Pickup & Container Closing Log (`QC_TRUCK_LOG_<date>`)
   * Separates truck/seal photos sent in LINE Group from parcel labels, and counts daily pickup trucks!
   */
  async function saveTruckLogsToCloud(date, truckLogs = [], updatedBy = 'ระบบ LINE Bot', customUrl, customKey) {
    const targetDate = date || getTodayString();
    const slimTrucks = (Array.isArray(truckLogs) ? truckLogs : []).map((t) => {
      const hasImg = Boolean(t.hasCloudImage || t.imageDataUrl);
      if (t.imageDataUrl && t.id) {
        memoryImageCache.set(t.id, t.imageDataUrl);
        idbSet('images', t.id, t.imageDataUrl);
      }
      return Object.assign({}, t, {
        logDate: t.logDate || targetDate,
        imageDataUrl: '',
        hasCloudImage: hasImg
      });
    });

    try {
      const payload = {
        batch_id: `QC_TRUCK_LOG_${targetDate}`,
        batch_name: `Truck Pickup & Closing Log ${targetDate}`,
        source: 'QC_TRUCK_LOG',
        status: 'COMPLETED',
        total_skus: slimTrucks.length,
        total_units: slimTrucks.length,
        total_material_cost: 0,
        imported_by: updatedBy,
        items_json: {
          date: targetDate,
          trucks: slimTrucks,
          updatedAt: new Date().toISOString(),
          updatedBy: updatedBy
        },
        updated_at: new Date().toISOString()
      };

      const res = await supabaseRequest(
        'production_batches?on_conflict=batch_id',
        {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(payload)
        },
        customUrl,
        customKey
      );
      return res.ok;
    } catch (e) {
      console.warn('saveTruckLogsToCloud error:', e);
      return false;
    }
  }

  async function recordIncomingTruckLog(truckData = {}, imageDataUrl = '', options = {}, customUrl, customKey) {
    const targetDate = options.date || getTodayString();
    const senderName = options.senderName || 'กลุ่ม LINE รายงานขนส่ง';
    const sourceChannel = options.sourceChannel || 'LINE_GROUP';
    const dailyData = await syncDailyDataFromCloud(targetDate, customUrl, customKey);
    const existingTrucks = Array.isArray(dailyData.truckLogs) ? dailyData.truckLogs : [];

    const truckId = `TRKLOG-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
    const nowTime = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(11, 19);

    const newTruckObj = {
      id: truckId,
      logDate: targetDate,
      logTime: nowTime,
      truckNumberOrder: existingTrucks.length + 1,
      carrier: truckData.carrier || 'รถขนส่งเข้ารับสินค้า',
      truckPlate: truckData.truckPlate || '',
      sealNumber: truckData.sealNumber || '',
      photoTimestamp: truckData.photoTimestamp || '',
      estimatedBoxesNote: truckData.estimatedBoxesNote || 'รูปรถขนส่ง / ปิดตู้ขนส่ง',
      sourceChannel: sourceChannel,
      senderName: senderName,
      approvalStatus: options.approvalStatus || 'APPROVED',
      hasCloudImage: Boolean(imageDataUrl),
      createdAt: new Date().toISOString()
    };

    if (imageDataUrl) {
      await saveLabelImageToCloud(truckId, imageDataUrl, {
        trackingId: newTruckObj.truckPlate || newTruckObj.sealNumber || 'TRUCK',
        orderId: newTruckObj.carrier,
        scanDate: targetDate
      }, customUrl, customKey);
    }

    const updatedTrucks = [newTruckObj, ...existingTrucks];
    await saveTruckLogsToCloud(targetDate, updatedTrucks, senderName, customUrl, customKey);

    return {
      truckLog: newTruckObj,
      totalTrucksToday: updatedTrucks.length,
      targetDate
    };
  }

  async function deleteTruckLogFromCloud(date, truckId, updatedBy = 'แอดมิน', customUrl, customKey) {
    const targetDate = date || getTodayString();
    if (!truckId) return false;
    try {
      await deleteLabelImageFromCloud(truckId, customUrl, customKey);
      const dailyData = await syncDailyDataFromCloud(targetDate, customUrl, customKey);
      const existingTrucks = Array.isArray(dailyData.truckLogs) ? dailyData.truckLogs : [];
      const filtered = existingTrucks.filter((t) => t && t.id !== truckId);
      await saveTruckLogsToCloud(targetDate, filtered, updatedBy, customUrl, customKey);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Fetches multiple days of data for Tab 3 Follow-Up Monitor
   */
  async function fetchMultiDayDataFromCloud(dates = [], customUrl, customKey) {
    if (!Array.isArray(dates) || dates.length === 0) return [];
    const results = await Promise.all(dates.map((d) => syncDailyDataFromCloud(d, customUrl, customKey)));
    return results;
  }

  // ===========================================================================
  // 6. EXCEL / CSV PARSERS (ORDERS & CARRIER FOLLOW-UP STATUS BULK UPDATE)
  // ===========================================================================

  function parseOrderRows(rows, targetDate) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const fixedFileDate = targetDate || getTodayString();

    // Find header row within first 10 rows
    let headerIdx = 0;
    for (let i = 0; i < Math.min(10, rows.length); i++) {
      const rowStr = (rows[i] || []).join(' ').toLowerCase();
      if (
        rowStr.includes('tracking') ||
        rowStr.includes('พัสดุ') ||
        rowStr.includes('order') ||
        rowStr.includes('คำสั่งซื้อ') ||
        rowStr.includes('sku')
      ) {
        headerIdx = i;
        break;
      }
    }

    const headers = (rows[headerIdx] || []).map((h) =>
      String(h !== null && h !== undefined ? h : '').trim().toLowerCase()
    );

    const findCol = (keywords, excludes = []) => {
      for (const kw of keywords) {
        const idx = headers.findIndex((h) => {
          if (!h) return false;
          if (excludes.some((ex) => h.includes(ex))) return false;
          return h === kw || h.includes(kw);
        });
        if (idx !== -1) return idx;
      }
      return -1;
    };

    const idxTrack = findCol(['หมายเลขติดตามพัสดุ', 'tracking', 'เลขพัสดุ', 'เลขติดตาม', 'waybill'], ['วัน', 'date', 'เวลา']);
    const idxOrder = findCol(['หมายเลขคำสั่งซื้อ', 'order id', 'รหัสคำสั่งซื้อ', 'order sn', 'order no', 'คำสั่งซื้อ', 'เลขออเดอร์'], ['วัน', 'date', 'status', 'สถานะ', 'tracking']);
    const idxSku = findCol(['seller sku', 'เลขอ้างอิง sku', 'รหัสสินค้า', 'sku', 'ชื่อสินค้า', 'product name'], ['quantity', 'จำนวน']);
    const idxVar = findCol(['ชื่อตัวเลือก', 'variation', 'ตัวเลือก', 'สี', 'ขนาด']);
    const idxQty = findCol(['จำนวน', 'quantity', 'qty'], ['คืน', 'ยกเลิก', 'return', 'cancel']);
    const idxCarrier = findCol(['ผู้ให้บริการจัดส่ง', 'shipping provider', 'ขนส่ง', 'carrier', 'delivery']);
    const idxCustomer = findCol(['ชื่อผู้รับ', 'recipient', 'buyer', 'ชื่อลูกค้า', 'ลูกค้า', 'receiver']);
    const idxProvince = findCol(['จังหวัด', 'province', 'state']);
    const idxPlatform = findCol(['ช่องทาง', 'platform', 'channel', 'ร้านค้า']);
    const idxStatus = findCol(['สถานะคำสั่งซื้อ', 'order status', 'สถานะ']);

    const parsedOrders = [];

    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row) || row.every((c) => !String(c || '').trim())) continue;

      let rawTrack = idxTrack !== -1 ? String(row[idxTrack] || '').trim() : '';
      let rawOrder = idxOrder !== -1 ? String(row[idxOrder] || '').trim() : '';
      let rawSku = idxSku !== -1 ? String(row[idxSku] || '').trim() : '';
      const rawVar = idxVar !== -1 ? String(row[idxVar] || '').trim() : '';
      const rawQty = idxQty !== -1 ? parseInt(row[idxQty], 10) || 1 : 1;
      const rawCarrier = idxCarrier !== -1 ? String(row[idxCarrier] || '').trim() : '';
      const rawCustomer = idxCustomer !== -1 ? String(row[idxCustomer] || '').trim() : '';
      const rawProvince = idxProvince !== -1 ? String(row[idxProvince] || '').trim() : '';
      const rawPlatform = idxPlatform !== -1 ? String(row[idxPlatform] || '').trim() : '';
      const rawStatus = idxStatus !== -1 ? String(row[idxStatus] || '').trim() : '';

      // Skip instructional / template description rows (e.g. TikTok row 2 descriptions)
      const lowerOrd = rawOrder.toLowerCase();
      const lowerTrk = rawTrack.toLowerCase();
      if (
        lowerOrd.includes('unique order id') ||
        lowerOrd.includes('platform unique') ||
        lowerTrk.includes('tracking number') ||
        lowerTrk.includes("order's tracking")
      ) {
        continue;
      }

      // Heuristic fallback if header wasn't standard
      if (idxTrack === -1 && idxOrder === -1) {
        row.forEach((cell) => {
          const val = String(cell || '').trim();
          if (!rawTrack && /^(SPXTH|TH\d{8,}|THT|66\d{12}|82\d{10}|KEX|KER|LEX)/i.test(val)) {
            rawTrack = val;
          } else if (!rawOrder && /^(\d{14,20}|\d{6}[A-Z0-9]{8})$/i.test(val)) {
            rawOrder = val;
          }
        });
      }

      if (!rawTrack && !rawOrder) continue;

      if (rawVar && rawSku && !rawSku.includes(rawVar)) {
        rawSku = `${rawSku} (${rawVar})`;
      } else if (rawVar && !rawSku) {
        rawSku = rawVar;
      }

      const cleanTrk = normalizeTracking(rawTrack);
      const isCancelled = rawStatus.includes('ยกเลิก') || rawStatus.toLowerCase().includes('cancel');

      // IMPORTANT: Never read order date columns inside the file to scatter rows across days!
      // All orders in the file strictly belong to fixedFileDate (from filename or activeDate).
      parsedOrders.push({
        id: `ORD-${Date.now()}-${r}`,
        shipDate: fixedFileDate,
        orderId: rawOrder,
        trackingId: rawTrack || cleanTrk,
        cleanTracking: cleanTrk,
        sku: rawSku || 'ไม่ระบุ SKU',
        qty: rawQty,
        carrier: detectCarrier(cleanTrk, rawCarrier),
        platform: detectPlatform(rawOrder, rawPlatform, rawCarrier),
        customerName: rawCustomer,
        province: rawProvince,
        orderStatus: rawStatus,
        isCancelled: isCancelled
      });
    }

    return deduplicateOrderArray(parsedOrders);
  }

  /**
   * Parses carrier tracking export Excel/CSV to bulk-update followUpStatus & currentHub
   */
  function parseCarrierStatusRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    let headerIdx = 0;
    for (let i = 0; i < Math.min(10, rows.length); i++) {
      const s = (rows[i] || []).join(' ').toLowerCase();
      if (s.includes('tracking') || s.includes('พัสดุ') || s.includes('สถานะ') || s.includes('status')) {
        headerIdx = i;
        break;
      }
    }

    const headers = (rows[headerIdx] || []).map((h) => String(h || '').trim().toLowerCase());
    const findCol = (kws) => headers.findIndex((h) => kws.some((k) => h.includes(k)));

    const idxTrack = findCol(['tracking', 'พัสดุ', 'waybill', 'เลขติดตาม']);
    const idxStatus = findCol(['สถานะขนส่ง', 'สถานะการติดตาม', 'สถานะ', 'status', 'delivery']);
    const idxHub = findCol(['ศูนย์คัดแยก', 'จังหวัดปัจจุบัน', 'ตำแหน่ง', 'hub', 'location']);
    const idxNote = findCol(['หมายเหตุ', 'note', 'remark']);

    const updates = [];
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row)) continue;
      const rawTrk = idxTrack !== -1 ? String(row[idxTrack] || '').trim() : String(row[0] || '').trim();
      const cleanTrk = normalizeTracking(rawTrk);
      if (!cleanTrk) continue;

      const rawSt = idxStatus !== -1 ? String(row[idxStatus] || '').trim() : String(row[1] || '').trim();
      const rawHub = idxHub !== -1 ? String(row[idxHub] || '').trim() : '';
      const rawNote = idxNote !== -1 ? String(row[idxNote] || '').trim() : '';

      let mappedStatus = 'IN_TRANSIT';
      const stLower = rawSt.toLowerCase();
      if (stLower.includes('สำเร็จ') || stLower.includes('delivered') || stLower.includes('เซ็นรับ')) {
        mappedStatus = 'DELIVERED';
      } else if (stLower.includes('นำจ่าย') || stLower.includes('out for delivery')) {
        mappedStatus = 'OUT_FOR_DELIVERY';
      } else if (stLower.includes('ตีกลับ') || stLower.includes('return')) {
        mappedStatus = 'RETURNED';
      } else if (stLower.includes('ปัญหา') || stLower.includes('ตกค้าง') || stLower.includes('ไม่สำเร็จ') || stLower.includes('issue')) {
        mappedStatus = 'ISSUE';
      } else if (stLower.includes('รอรับ') || stLower.includes('pending')) {
        mappedStatus = 'PENDING_PICKUP';
      }

      updates.push({
        cleanTracking: cleanTrk,
        followUpStatus: mappedStatus,
        currentHub: rawHub,
        followUpNote: rawNote || rawSt
      });
    }
    return updates;
  }

  // ===========================================================================
  // 7. REALISTIC SAMPLE PARCEL LABEL SVG GENERATOR (FOR INSTANT TESTING)
  // ===========================================================================

  function svgToDataUrl(svgString) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgString.trim());
  }

  function createSampleLabelSvg({ carrier, trackingId, orderId, platform, customerName, province, sku, qty, sortCode }) {
    const isSpx = carrier.includes('SPX') || carrier.includes('Shopee');
    const isFlash = carrier.includes('Flash');
    const headerBg = isSpx ? '#ee4d2d' : (isFlash ? '#eab308' : '#0284c7');
    const headerText = isFlash ? '#0f172a' : '#ffffff';

    return svgToDataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="560" height="720" viewBox="0 0 560 720">
      <!-- Sofa bubble-wrap parcel background -->
      <rect width="560" height="720" fill="#cbd5e1"/>
      <rect x="14" y="14" width="532" height="692" rx="16" fill="#94a3b8" stroke="#64748b" stroke-width="2" stroke-dasharray="8,6"/>
      <!-- Thermal Label Sticker -->
      <rect x="38" y="34" width="484" height="652" rx="8" fill="#ffffff" stroke="#1e293b" stroke-width="2.5"/>
      <!-- Header Banner -->
      <rect x="38" y="34" width="484" height="68" rx="6" fill="${headerBg}"/>
      <text x="60" y="76" font-family="Inter, Sarabun, sans-serif" font-size="24" font-weight="bold" fill="${headerText}">${carrier}</text>
      <rect x="370" y="48" width="132" height="40" rx="6" fill="#0f172a"/>
      <text x="436" y="75" font-family="Inter, sans-serif" font-size="18" font-weight="bold" fill="#ffffff" text-anchor="middle">${platform}</text>

      <!-- Sort Code & Barcode Area -->
      <rect x="56" y="118" width="448" height="145" fill="#f8fafc" stroke="#334155" stroke-width="1.5"/>
      <text x="280" y="146" font-family="Inter, monospace" font-size="15" font-weight="bold" fill="#475569" text-anchor="middle">SORT CODE: ${sortCode || 'BKK-04-A2'}</text>
      <!-- Simulated Barcode Bars -->
      <g fill="#0f172a">
        <rect x="88" y="158" width="6" height="58"/><rect x="100" y="158" width="3" height="58"/><rect x="108" y="158" width="9" height="58"/>
        <rect x="122" y="158" width="4" height="58"/><rect x="132" y="158" width="8" height="58"/><rect x="146" y="158" width="3" height="58"/>
        <rect x="155" y="158" width="10" height="58"/><rect x="170" y="158" width="4" height="58"/><rect x="180" y="158" width="6" height="58"/>
        <rect x="192" y="158" width="11" height="58"/><rect x="208" y="158" width="3" height="58"/><rect x="216" y="158" width="7" height="58"/>
        <rect x="228" y="158" width="5" height="58"/><rect x="238" y="158" width="9" height="58"/><rect x="252" y="158" width="4" height="58"/>
        <rect x="262" y="158" width="8" height="58"/><rect x="275" y="158" width="3" height="58"/><rect x="284" y="158" width="10" height="58"/>
        <rect x="300" y="158" width="5" height="58"/><rect x="310" y="158" width="7" height="58"/><rect x="322" y="158" width="4" height="58"/>
        <rect x="332" y="158" width="9" height="58"/><rect x="346" y="158" width="3" height="58"/><rect x="355" y="158" width="8" height="58"/>
        <rect x="368" y="158" width="6" height="58"/><rect x="380" y="158" width="10" height="58"/><rect x="396" y="158" width="4" height="58"/>
        <rect x="406" y="158" width="7" height="58"/><rect x="418" y="158" width="5" height="58"/><rect x="428" y="158" width="9" height="58"/>
        <rect x="442" y="158" width="4" height="58"/><rect x="452" y="158" width="8" height="58"/><rect x="465" y="158" width="5" height="58"/>
      </g>
      <text x="280" y="245" font-family="Inter, monospace" font-size="22" font-weight="bold" fill="#0f172a" text-anchor="middle" letter-spacing="2">${trackingId}</text>

      <!-- Sender & Recipient Box -->
      <rect x="56" y="278" width="448" height="195" fill="none" stroke="#334155" stroke-width="1.5"/>
      <text x="72" y="306" font-family="Sarabun, sans-serif" font-size="14" fill="#475569">ผู้ส่ง (From): <tspan font-weight="bold" fill="#0f172a">QueenCosy โรงงานผลิตโซฟา (ปทุมธานี)</tspan></text>
      <line x1="56" y1="320" x2="504" y2="320" stroke="#cbd5e1" stroke-width="1.5"/>
      <text x="72" y="350" font-family="Sarabun, sans-serif" font-size="16" font-weight="bold" fill="#1e3a8a">ผู้รับ (To): ${customerName}</text>
      <text x="72" y="382" font-family="Sarabun, sans-serif" font-size="16" fill="#1e293b">จังหวัดปลายทาง: <tspan font-weight="bold" font-size="20" fill="#b91c1c">${province}</tspan></text>
      <text x="72" y="420" font-family="Inter, Sarabun, sans-serif" font-size="15" font-weight="bold" fill="#0f172a">Order ID: ${orderId}</text>
      <text x="72" y="452" font-family="Sarabun, sans-serif" font-size="13" fill="#047857" font-weight="bold">✓ ติดบนสินค้าจริง: โซฟาห่อบับเบิ้ลกันกระแทกเรียบร้อย</text>

      <!-- SKU & Item Details Table -->
      <rect x="56" y="488" width="448" height="170" fill="#f8fafc" stroke="#334155" stroke-width="1.5"/>
      <rect x="56" y="488" width="448" height="34" fill="#1e293b"/>
      <text x="72" y="510" font-family="Sarabun, sans-serif" font-size="14" font-weight="bold" fill="#ffffff">รายการสินค้า (Seller SKU / รุ่น-สี)</text>
      <text x="485" y="510" font-family="Sarabun, sans-serif" font-size="14" font-weight="bold" fill="#ffffff" text-anchor="end">จำนวน</text>
      <text x="72" y="555" font-family="Sarabun, sans-serif" font-size="18" font-weight="bold" fill="#0f172a">${sku}</text>
      <rect x="430" y="532" width="56" height="36" rx="6" fill="#fef2f2" stroke="#dc2626" stroke-width="2"/>
      <text x="458" y="557" font-family="Inter, sans-serif" font-size="20" font-weight="bold" fill="#dc2626" text-anchor="middle">x${qty}</text>
      <text x="72" y="635" font-family="Sarabun, sans-serif" font-size="13" fill="#64748b">QueenCosy QC Verified Label • ถ่ายจากจุดแพ็คสินค้าขาออก</text>
    </svg>`);
  }

  function getSampleDataset(dateStr) {
    const d = dateStr || getTodayString();
    const sampleOrders = [
      {
        id: 'ORD-SMP-1',
        shipDate: d,
        orderId: '261027SPX8801A',
        trackingId: 'SPXTH06899123456A',
        cleanTracking: 'SPXTH06899123456A',
        carrier: 'Shopee Xpress (SPX)',
        platform: 'Shopee',
        sku: 'MN-ครีมลินิน (โซฟาตัวแอลมินิมอล)',
        qty: 1,
        customerName: 'คุณพิมพ์ชนก วงศ์สวัสดิ์',
        province: 'กรุงเทพมหานคร'
      },
      {
        id: 'ORD-SMP-2',
        shipDate: d,
        orderId: '579881234567890102',
        trackingId: 'TH010168A99881B',
        cleanTracking: 'TH010168A99881B',
        carrier: 'Flash Express',
        platform: 'TikTok Shop',
        sku: 'LN3-เทาเข้ม (โซฟา 3 ที่นั่งกระดุมวางแก้ว)',
        qty: 1,
        customerName: 'คุณณัฐพงศ์ เจริญสุข',
        province: 'ชลบุรี'
      },
      {
        id: 'ORD-SMP-3',
        shipDate: d,
        orderId: '579881234567890103',
        trackingId: '828991234567',
        cleanTracking: '828991234567',
        carrier: 'J&T Express',
        platform: 'TikTok Shop',
        sku: 'RC-น้ำตาลหนัง (โซฟาเบดปรับนอน)',
        qty: 1,
        customerName: 'คุณศิริพร รัตนโชติ',
        province: 'สมุทรปราการ'
      },
      {
        id: 'ORD-SMP-4',
        shipDate: d,
        orderId: '261027SPX8804D',
        trackingId: 'KEX9012345678TH',
        cleanTracking: 'KEX9012345678TH',
        carrier: 'KEX Express',
        platform: 'Shopee',
        sku: 'BS3-เขียวพาสเทล (โซฟา 3 ที่นั่งท้าวแขน)',
        qty: 1,
        customerName: 'คุณกิตติศักดิ์ แสงทอง',
        province: 'เชียงใหม่'
      },
      {
        id: 'ORD-SMP-5',
        shipDate: d,
        orderId: '880012345678905',
        trackingId: '66850998877665',
        cleanTracking: '66850998877665',
        carrier: 'BEST Express',
        platform: 'Lazada',
        sku: 'CU-ดำหนัง (เก้าอี้สตูลเหลี่ยม)',
        qty: 2,
        customerName: 'คุณอารยา สุขสมบูรณ์',
        province: 'นนทบุรี'
      }
    ];

    // Simulate QR scans from daily-parcel-checker (Items 1, 2, 4 scanned QR; Item 3 forgot QR; Item 5 pending)
    const sampleQrScans = [
      {
        id: 'QR-SMP-1',
        scanDate: d,
        scanTime: '10:15:22',
        trackingId: 'SPXTH06899123456A',
        cleanTracking: 'SPXTH06899123456A',
        scanner: 'มือถือจุดโหลด 1',
        source: 'กล้องมือถือ',
        matchedOrderId: '261027SPX8801A',
        matchedSku: 'MN-ครีมลินิน (โซฟาตัวแอลมินิมอล)',
        matchedQty: 1,
        matchedCarrier: 'Shopee Xpress (SPX)',
        matchResult: 'พบในรายการส่ง'
      },
      {
        id: 'QR-SMP-2',
        scanDate: d,
        scanTime: '10:18:45',
        trackingId: 'TH010168A99881B',
        cleanTracking: 'TH010168A99881B',
        scanner: 'มือถือจุดโหลด 1',
        source: 'กล้องมือถือ',
        matchedOrderId: '579881234567890102',
        matchedSku: 'LN3-เทาเข้ม (โซฟา 3 ที่นั่งกระดุมวางแก้ว)',
        matchedQty: 1,
        matchedCarrier: 'Flash Express',
        matchResult: 'พบในรายการส่ง'
      },
      {
        id: 'QR-SMP-4',
        scanDate: d,
        scanTime: '10:25:10',
        trackingId: 'KEX9012345678TH',
        cleanTracking: 'KEX9012345678TH',
        scanner: 'ปืนสแกนคลัง',
        source: 'ปืนสแกน',
        matchedOrderId: '261027SPX8804D',
        matchedSku: 'BS3-เขียวพาสเทล (โซฟา 3 ที่นั่งท้าวแขน)',
        matchedQty: 1,
        matchedCarrier: 'KEX Express',
        matchResult: 'พบในรายการส่ง'
      }
    ];

    // Simulate Label Photo Scans (Items 1, 2 -> VERIFIED_ALL; Item 3 -> PHOTO_ONLY; Item 6 -> UNMATCHED_PHOTO)
    const sampleLabelScans = [
      {
        id: 'LBL-SMP-1',
        scanDate: d,
        scanTime: '10:14:05',
        trackingId: 'SPXTH06899123456A',
        cleanTracking: 'SPXTH06899123456A',
        orderId: '261027SPX8801A',
        cleanOrderId: '261027SPX8801A',
        carrier: 'Shopee Xpress (SPX)',
        platform: 'Shopee',
        sku: 'MN-ครีมลินิน (โซฟาตัวแอลมินิมอล)',
        productName: 'โซฟาตัวแอลมินิมอล (MN) สีครีมลินิน',
        qty: 1,
        customerName: 'คุณพิมพ์ชนก วงศ์สวัสดิ์',
        province: 'กรุงเทพมหานคร',
        sourceChannel: 'LINE_GROUP',
        senderName: 'ทีมแพ็ค (LINE กลุ่มส่งรูปพัสดุ)',
        confidence: 'HIGH',
        followUpStatus: 'IN_TRANSIT',
        currentHub: 'ศูนย์คัดแยกบางพลี',
        followUpNote: 'ขนส่งเข้ารับแล้ว กำลังเดินทางเข้าศูนย์คัดแยกบางพลี',
        checkedBy: 'แอดมินฝ้าย',
        checkedAt: '11:30',
        hasCloudImage: true,
        imageDataUrl: createSampleLabelSvg({
          carrier: 'Shopee Xpress (SPX)',
          trackingId: 'SPXTH06899123456A',
          orderId: '261027SPX8801A',
          platform: 'Shopee',
          customerName: 'คุณพิมพ์ชนก วงศ์สวัสดิ์',
          province: 'กรุงเทพมหานคร',
          sku: 'MN-ครีมลินิน (โซฟาตัวแอลมินิมอล)',
          qty: 1,
          sortCode: 'BKK-SPX-01'
        })
      },
      {
        id: 'LBL-SMP-2',
        scanDate: d,
        scanTime: '10:17:30',
        trackingId: 'TH010168A99881B',
        cleanTracking: 'TH010168A99881B',
        orderId: '579881234567890102',
        cleanOrderId: '579881234567890102',
        carrier: 'Flash Express',
        platform: 'TikTok Shop',
        sku: 'LN3-เทาเข้ม (โซฟา 3 ที่นั่งกระดุมวางแก้ว)',
        productName: 'โซฟา 3 ที่นั่งกระดุมวางแก้ว (LN3) สีเทาเข้ม',
        qty: 1,
        customerName: 'คุณณัฐพงศ์ เจริญสุข',
        province: 'ชลบุรี',
        sourceChannel: 'LINE_GROUP',
        senderName: 'ทีมแพ็ค (LINE กลุ่มส่งรูปพัสดุ)',
        confidence: 'HIGH',
        followUpStatus: 'OUT_FOR_DELIVERY',
        currentHub: 'สาขาเมืองชลบุรี',
        followUpNote: 'พนักงานขนส่งโทรนัดลูกค้าแล้ว กำลังนำจ่ายวันนี้',
        checkedBy: 'แอดมินฝ้าย',
        checkedAt: '11:35',
        hasCloudImage: true,
        imageDataUrl: createSampleLabelSvg({
          carrier: 'Flash Express',
          trackingId: 'TH010168A99881B',
          orderId: '579881234567890102',
          platform: 'TikTok Shop',
          customerName: 'คุณณัฐพงศ์ เจริญสุข',
          province: 'ชลบุรี',
          sku: 'LN3-เทาเข้ม (โซฟา 3 ที่นั่งกระดุมวางแก้ว)',
          qty: 1,
          sortCode: 'CBI-FL-09'
        })
      },
      {
        id: 'LBL-SMP-3',
        scanDate: d,
        scanTime: '10:21:12',
        trackingId: '828991234567',
        cleanTracking: '828991234567',
        orderId: '579881234567890103',
        cleanOrderId: '579881234567890103',
        carrier: 'J&T Express',
        platform: 'TikTok Shop',
        sku: 'RC-น้ำตาลหนัง (โซฟาเบดปรับนอน)',
        productName: 'โซฟาเบดปรับนอน (RC) สีน้ำตาลหนัง',
        qty: 1,
        customerName: 'คุณศิริพร รัตนโชติ',
        province: 'สมุทรปราการ',
        sourceChannel: 'LINE_GROUP',
        senderName: 'ทีมแพ็ค (LINE กลุ่มส่งรูปพัสดุ)',
        confidence: 'HIGH',
        followUpStatus: 'PENDING_PICKUP',
        currentHub: 'คลังสินค้า QueenCosy',
        followUpNote: 'ถ่ายรูปติดลาเบลแล้ว รอตามยิง QR ก่อนขึ้นรถ',
        checkedBy: '',
        checkedAt: '',
        hasCloudImage: true,
        imageDataUrl: createSampleLabelSvg({
          carrier: 'J&T Express',
          trackingId: '828991234567',
          orderId: '579881234567890103',
          platform: 'TikTok Shop',
          customerName: 'คุณศิริพร รัตนโชติ',
          province: 'สมุทรปราการ',
          sku: 'RC-น้ำตาลหนัง (โซฟาเบดปรับนอน)',
          qty: 1,
          sortCode: 'SPK-JT-04'
        })
      }
    ];

    return {
      orders: sampleOrders,
      qrScans: sampleQrScans,
      labelScans: sampleLabelScans
    };
  }

  // ===========================================================================
  // 8. GLOBAL RETURN & FAILED DELIVERY RE-CHECK ENGINE (CROSS-DATE MATCHER)
  // ===========================================================================

  const RETURN_BATCH_ID = 'QC_LABEL_RETURNS_ALL';

  function deduplicateReturnRecords(records) {
    if (!Array.isArray(records)) return [];
    const map = new Map();

    records.forEach((raw) => {
      if (!raw) return;
      const cleanTrk = normalizeTracking(raw.cleanTracking || raw.trackingId || '');
      const cleanOrd = normalizeOrderId(raw.cleanOrderId || raw.orderId || '');
      if (!cleanTrk && !cleanOrd) return;

      const key = cleanTrk ? `TRK:${cleanTrk}` : `ORD:${cleanOrd}`;
      const normalized = {
        id: raw.id || `RET-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
        trackingId: raw.trackingId ? String(raw.trackingId).trim() : cleanTrk,
        cleanTracking: cleanTrk,
        orderId: raw.orderId ? String(raw.orderId).trim() : cleanOrd,
        cleanOrderId: cleanOrd,
        returnType: raw.returnType === 'FAILED_DELIVERY' ? 'FAILED_DELIVERY' : 'RETURNED',
        warehouseStatus: raw.warehouseStatus || (raw.returnType === 'FAILED_DELIVERY' ? 'IN_RETURN_TRANSIT' : 'IN_RETURN_TRANSIT'),
        reason: String(raw.reason || '').trim(),
        reportedDate: raw.reportedDate || getTodayString(),
        carrier: raw.carrier || '',
        platform: raw.platform || '',
        sku: String(raw.sku || '').trim(),
        qty: parseInt(raw.qty, 10) || 0,
        customerName: String(raw.customerName || '').trim(),
        province: String(raw.province || '').trim(),
        shipDate: raw.shipDate || '',
        updatedBy: raw.updatedBy || 'ฝ่ายติดตามพัสดุ',
        updatedAt: raw.updatedAt || new Date().toISOString()
      };

      if (!map.has(key)) {
        map.set(key, normalized);
      } else {
        const prev = map.get(key);
        map.set(key, Object.assign({}, prev, normalized, {
          id: prev.id,
          trackingId: normalized.trackingId || prev.trackingId,
          cleanTracking: cleanTrk || prev.cleanTracking,
          orderId: normalized.orderId || prev.orderId,
          cleanOrderId: cleanOrd || prev.cleanOrderId,
          returnType: normalized.returnType || prev.returnType,
          warehouseStatus:
            normalized.warehouseStatus && normalized.warehouseStatus !== 'IN_RETURN_TRANSIT'
              ? normalized.warehouseStatus
              : (prev.warehouseStatus || 'IN_RETURN_TRANSIT'),
          reason: normalized.reason || prev.reason,
          sku: normalized.sku || prev.sku,
          qty: normalized.qty || prev.qty,
          customerName: normalized.customerName || prev.customerName,
          province: normalized.province || prev.province,
          shipDate: normalized.shipDate || prev.shipDate
        }));
      }
    });

    return Array.from(map.values());
  }

  /**
   * Fetches all uploaded order batches (QC_LABEL_ORDERS_*) and label scans (QC_LABEL_SCAN_*)
   * across all dates so returns/failed deliveries can automatically match orders from any past date.
   */
  async function fetchAllUploadedOrdersIndexFromCloud(customUrl, customKey) {
    const byTracking = new Map();
    const byOrderId = new Map();
    const labelByTracking = new Map();
    const labelByOrderId = new Map();
    const uniqueOrderKeys = new Set();
    let totalOrderUnits = 0;

    try {
      const query = 'production_batches?or=(batch_id.like.QC_LABEL_ORDERS_*,batch_id.like.QC_LABEL_SCAN_*)&select=batch_id,items_json,updated_at&order=updated_at.desc&limit=90';
      const [res, crossQrData] = await Promise.all([
        supabaseRequest(query, { method: 'GET' }, customUrl, customKey),
        fetchCrossDateScansFromCloud(customUrl, customKey)
      ]);

      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const bid = String(row.batch_id || '');
            const parsed = typeof row.items_json === 'string'
              ? JSON.parse(row.items_json || '{}')
              : (row.items_json || {});

            if (bid.startsWith('QC_LABEL_ORDERS_')) {
              const batchDate = bid.replace('QC_LABEL_ORDERS_', '');
              const orders = Array.isArray(parsed.orders) ? parsed.orders : [];
              for (const o of orders) {
                if (!o) continue;
                const trk = normalizeTracking(o.cleanTracking || o.trackingId || '');
                const ord = normalizeOrderId(o.orderId || '');
                if (!trk && !ord) continue;

                const parcelKey = trk ? `TRK:${trk}` : `ORD:${ord}`;
                const qty = parseInt(o.qty, 10) || 1;
                if (!uniqueOrderKeys.has(parcelKey)) {
                  uniqueOrderKeys.add(parcelKey);
                  totalOrderUnits += qty;
                }

                const enriched = Object.assign({}, o, {
                  shipDate: o.shipDate || batchDate,
                  cleanTracking: trk,
                  cleanOrderId: ord
                });

                if (trk && !byTracking.has(trk)) byTracking.set(trk, enriched);
                if (ord && !byOrderId.has(ord)) byOrderId.set(ord, enriched);
              }
            } else if (bid.startsWith('QC_LABEL_SCAN_')) {
              const batchDate = bid.replace('QC_LABEL_SCAN_', '');
              const scans = Array.isArray(parsed.scans) ? parsed.scans : [];
              for (const ls of scans) {
                if (!ls) continue;
                const trk = normalizeTracking(ls.cleanTracking || ls.trackingId || '');
                const ord = normalizeOrderId(ls.cleanOrderId || ls.orderId || '');
                const enrichedLbl = Object.assign({}, ls, {
                  scanDate: ls.scanDate || batchDate,
                  cleanTracking: trk,
                  cleanOrderId: ord
                });
                if (trk && !labelByTracking.has(trk)) labelByTracking.set(trk, enrichedLbl);
                if (ord && !labelByOrderId.has(ord)) labelByOrderId.set(ord, enrichedLbl);
              }
            }
          }
        }
      }

      const qrByTracking = new Map();
      const qrByOrderId = new Map();
      (crossQrData.qrScans || []).forEach((qs) => {
        const trk = normalizeTracking(qs.cleanTracking || qs.trackingId || '');
        const ord = normalizeOrderId(qs.matchedOrderId || '');
        if (trk && !qrByTracking.has(trk)) qrByTracking.set(trk, qs);
        if (ord && !qrByOrderId.has(ord)) qrByOrderId.set(ord, qs);
      });

      return {
        byTracking,
        byOrderId,
        labelByTracking,
        labelByOrderId,
        qrByTracking,
        qrByOrderId,
        totalUploadedOrders: uniqueOrderKeys.size,
        totalUploadedUnits: totalOrderUnits
      };
    } catch (e) {
      console.warn('fetchAllUploadedOrdersIndexFromCloud warning:', e);
      return {
        byTracking,
        byOrderId,
        labelByTracking,
        labelByOrderId,
        qrByTracking: new Map(),
        qrByOrderId: new Map(),
        totalUploadedOrders: 0,
        totalUploadedUnits: 0
      };
    }
  }

  async function fetchGlobalReturnsFromCloud(customUrl, customKey) {
    try {
      const res = await supabaseRequest(
        `production_batches?batch_id=eq.${encodeURIComponent(RETURN_BATCH_ID)}&select=items_json,updated_at`,
        { method: 'GET' },
        customUrl,
        customKey
      );
      if (!res.ok) return [];
      const rows = await res.json();
      const row = rows && rows[0];
      if (!row || !row.items_json) return [];
      const parsed = typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json;
      return deduplicateReturnRecords(Array.isArray(parsed?.returns) ? parsed.returns : []);
    } catch (e) {
      console.warn('fetchGlobalReturnsFromCloud warning:', e);
      return [];
    }
  }

  async function saveGlobalReturnsToCloud(returnRecords, updatedBy = 'ฝ่ายติดตามพัสดุ', customUrl, customKey) {
    const clean = deduplicateReturnRecords(returnRecords);
    try {
      const payload = {
        batch_id: RETURN_BATCH_ID,
        batch_name: 'Global Parcel Returns & Failed Deliveries',
        source: 'QC_LABEL_RETURNS',
        status: 'COMPLETED',
        total_skus: clean.length,
        total_units: clean.reduce((sum, r) => sum + (parseInt(r.qty, 10) || 1), 0),
        total_material_cost: 0,
        imported_by: updatedBy,
        items_json: {
          returns: clean,
          updatedAt: new Date().toISOString(),
          updatedBy
        },
        updated_at: new Date().toISOString()
      };

      const res = await supabaseRequest(
        'production_batches?on_conflict=batch_id',
        {
          method: 'POST',
          headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(payload)
        },
        customUrl,
        customKey
      );
      return res.ok;
    } catch (e) {
      console.warn('saveGlobalReturnsToCloud error:', e);
      return false;
    }
  }

  async function clearGlobalReturnsFromCloud(customUrl, customKey) {
    try {
      const res = await supabaseRequest(
        `production_batches?batch_id=eq.${encodeURIComponent(RETURN_BATCH_ID)}`,
        { method: 'DELETE' },
        customUrl,
        customKey
      );
      return res.ok;
    } catch (e) {
      console.warn('clearGlobalReturnsFromCloud error:', e);
      return false;
    }
  }

  /**
   * Parses Excel / CSV rows of returned or failed-delivery parcels from Shopee, TikTok, Lazada, or Carrier reports
   */
  function parseReturnFileRows(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];

    let headerIdx = -1;
    for (let i = 0; i < Math.min(12, rows.length); i++) {
      const rowStr = (rows[i] || []).join(' ').toLowerCase();
      if (
        rowStr.includes('tracking') ||
        rowStr.includes('พัสดุ') ||
        rowStr.includes('order') ||
        rowStr.includes('คำสั่งซื้อ') ||
        rowStr.includes('ตีกลับ') ||
        rowStr.includes('สถานะ') ||
        rowStr.includes('waybill')
      ) {
        headerIdx = i;
        break;
      }
    }

    const headers = headerIdx !== -1
      ? (rows[headerIdx] || []).map((h) => String(h !== null && h !== undefined ? h : '').trim().toLowerCase())
      : [];

    const findCol = (keywords, excludes = []) => {
      if (headers.length === 0) return -1;
      for (const kw of keywords) {
        const idx = headers.findIndex((h) => {
          if (!h) return false;
          if (excludes.some((ex) => h.includes(ex))) return false;
          return h === kw || h.includes(kw);
        });
        if (idx !== -1) return idx;
      }
      return -1;
    };

    const idxTrack = findCol(['หมายเลขติดตามพัสดุ', 'tracking', 'เลขพัสดุ', 'เลขติดตาม', 'waybill'], ['วัน', 'date', 'เวลา']);
    const idxOrder = findCol(['หมายเลขคำสั่งซื้อ', 'order id', 'รหัสคำสั่งซื้อ', 'order sn', 'order no', 'คำสั่งซื้อ', 'เลขออเดอร์'], ['วัน', 'date', 'status', 'สถานะ', 'tracking']);
    const idxStatus = findCol(['สถานะการคืน', 'สถานะพัสดุ', 'สถานะคำสั่งซื้อ', 'สถานะ', 'status', 'ประเภท']);
    const idxReason = findCol(['สาเหตุ', 'เหตุผล', 'หมายเหตุ', 'reason', 'remark', 'note', 'รายละเอียด']);
    const idxSku = findCol(['seller sku', 'เลขอ้างอิง sku', 'รหัสสินค้า', 'sku', 'ชื่อสินค้า', 'product name'], ['quantity', 'จำนวน']);
    const idxVar = findCol(['ชื่อตัวเลือก', 'variation', 'ตัวเลือก', 'สี', 'ขนาด']);
    const idxQty = findCol(['จำนวน', 'quantity', 'qty']);
    const idxCarrier = findCol(['ผู้ให้บริการจัดส่ง', 'shipping provider', 'ขนส่ง', 'carrier']);
    const idxCustomer = findCol(['ชื่อผู้รับ', 'recipient', 'buyer', 'ชื่อลูกค้า', 'ลูกค้า']);
    const idxProvince = findCol(['จังหวัด', 'province', 'state']);
    const idxPlatform = findCol(['ช่องทาง', 'platform', 'channel']);

    const startRow = headerIdx !== -1 ? headerIdx + 1 : 0;
    const parsed = [];

    for (let r = startRow; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row) || row.every((c) => !String(c || '').trim())) continue;

      let rawTrack = idxTrack !== -1 ? String(row[idxTrack] || '').trim() : '';
      let rawOrder = idxOrder !== -1 ? String(row[idxOrder] || '').trim() : '';
      let rawStatus = idxStatus !== -1 ? String(row[idxStatus] || '').trim() : '';
      let rawReason = idxReason !== -1 ? String(row[idxReason] || '').trim() : '';
      let rawSku = idxSku !== -1 ? String(row[idxSku] || '').trim() : '';
      const rawVar = idxVar !== -1 ? String(row[idxVar] || '').trim() : '';
      const rawQty = idxQty !== -1 ? parseInt(row[idxQty], 10) || 0 : 0;
      const rawCarrier = idxCarrier !== -1 ? String(row[idxCarrier] || '').trim() : '';
      const rawCustomer = idxCustomer !== -1 ? String(row[idxCustomer] || '').trim() : '';
      const rawProvince = idxProvince !== -1 ? String(row[idxProvince] || '').trim() : '';
      const rawPlatform = idxPlatform !== -1 ? String(row[idxPlatform] || '').trim() : '';

      // Heuristic extraction if columns weren't standard or user dropped a 1-2 column sheet
      if (!rawTrack && !rawOrder) {
        row.forEach((cell) => {
          const val = String(cell || '').trim();
          if (!val) return;
          if (!rawTrack && /^(SPXTH|TH\d{8,}|THT|66\d{11,14}|82\d{9,12}|KEX|KER|LEX|E[A-Z]\d{9}TH)/i.test(val)) {
            rawTrack = val;
          } else if (!rawOrder && /^(\d{14,20}|\d{6}[A-Z0-9]{8})$/i.test(val)) {
            rawOrder = val;
          } else if (!rawReason && val.length >= 3) {
            rawReason = val;
          }
        });
      }

      const cleanTrk = normalizeTracking(rawTrack);
      const cleanOrd = normalizeOrderId(rawOrder);
      if (!cleanTrk && !cleanOrd) continue;

      if (rawVar && rawSku && !rawSku.includes(rawVar)) {
        rawSku = `${rawSku} (${rawVar})`;
      } else if (rawVar && !rawSku) {
        rawSku = rawVar;
      }

      const combinedStatusText = `${rawStatus} ${rawReason}`.toLowerCase();
      let returnType = 'RETURNED';
      if (
        combinedStatusText.includes('ไม่สำเร็จ') ||
        combinedStatusText.includes('ติดต่อไม่ได้') ||
        combinedStatusText.includes('เลื่อน') ||
        combinedStatusText.includes('ตกค้าง') ||
        combinedStatusText.includes('failed') ||
        combinedStatusText.includes('attempt')
      ) {
        if (!combinedStatusText.includes('ตีกลับ') && !combinedStatusText.includes('return')) {
          returnType = 'FAILED_DELIVERY';
        }
      }

      let warehouseStatus = 'IN_RETURN_TRANSIT';
      if (
        combinedStatusText.includes('รับคืนแล้ว') ||
        combinedStatusText.includes('ถึงโกดัง') ||
        combinedStatusText.includes('ถึงคลัง') ||
        combinedStatusText.includes('คืนผู้ส่งสำเร็จ')
      ) {
        warehouseStatus = 'RECEIVED_AT_WAREHOUSE';
      }

      parsed.push({
        id: `RET-${Date.now()}-${r}`,
        trackingId: rawTrack || cleanTrk,
        cleanTracking: cleanTrk,
        orderId: rawOrder || cleanOrd,
        cleanOrderId: cleanOrd,
        returnType,
        warehouseStatus,
        reason: rawReason || rawStatus || (returnType === 'RETURNED' ? 'พัสดุตีกลับจากขนส่ง' : 'ขนส่งนำจ่ายไม่สำเร็จ'),
        reportedDate: getTodayString(),
        carrier: rawCarrier,
        platform: rawPlatform,
        sku: rawSku,
        qty: rawQty,
        customerName: rawCustomer,
        province: rawProvince
      });
    }

    return deduplicateReturnRecords(parsed);
  }

  function calculateDaysBetween(startDateStr, endDateStr) {
    if (!startDateStr) return 0;
    const d1 = new Date(`${startDateStr}T00:00:00Z`);
    const d2 = new Date(`${endDateStr || getTodayString()}T00:00:00Z`);
    if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return 0;
    return Math.max(0, Math.round((d2.getTime() - d1.getTime()) / (24 * 3600 * 1000)));
  }

  /**
   * Matches all return / failed delivery records against the global multi-day order index
   */
  function reconcileGlobalReturns(returnRecords = [], globalIndex = {}, fallbackOrders = [], fallbackLabels = []) {
    const cleanReturns = deduplicateReturnRecords(returnRecords);
    const byTracking = new Map(globalIndex.byTracking || []);
    const byOrderId = new Map(globalIndex.byOrderId || []);
    const labelByTracking = new Map(globalIndex.labelByTracking || []);
    const labelByOrderId = new Map(globalIndex.labelByOrderId || []);
    const qrByTracking = new Map(globalIndex.qrByTracking || []);
    const qrByOrderId = new Map(globalIndex.qrByOrderId || []);

    // Ensure any current active-date orders & labels in memory are also indexed immediately
    (fallbackOrders || []).forEach((o) => {
      const trk = normalizeTracking(o.cleanTracking || o.trackingId || '');
      const ord = normalizeOrderId(o.orderId || '');
      if (trk && !byTracking.has(trk)) byTracking.set(trk, o);
      if (ord && !byOrderId.has(ord)) byOrderId.set(ord, o);
    });
    (fallbackLabels || []).forEach((ls) => {
      const trk = normalizeTracking(ls.cleanTracking || ls.trackingId || '');
      const ord = normalizeOrderId(ls.cleanOrderId || ls.orderId || '');
      if (trk && !labelByTracking.has(trk)) labelByTracking.set(trk, ls);
      if (ord && !labelByOrderId.has(ord)) labelByOrderId.set(ord, ls);
    });

    const today = getTodayString();
    let returnedCount = 0;
    let failedDeliveryCount = 0;
    let inReturnTransitCount = 0;
    let receivedWarehouseCount = 0;
    let resolvedCount = 0;
    let matchedOrderCount = 0;
    let unmatchedOrderCount = 0;

    const items = cleanReturns.map((ret) => {
      const trk = ret.cleanTracking;
      const ord = ret.cleanOrderId;

      const matchedOrder = (trk && byTracking.get(trk)) || (ord && byOrderId.get(ord)) || null;
      const matchedLabel = (trk && labelByTracking.get(trk)) || (ord && labelByOrderId.get(ord)) || null;
      const matchedQr = (trk && qrByTracking.get(trk)) || (ord && qrByOrderId.get(ord)) || null;

      const effectiveTracking = ret.trackingId || (matchedOrder ? matchedOrder.trackingId : '') || (matchedLabel ? matchedLabel.trackingId : '') || '';
      const effectiveCleanTracking = normalizeTracking(effectiveTracking);
      const effectiveOrderId = ret.orderId || (matchedOrder ? matchedOrder.orderId : '') || (matchedLabel ? matchedLabel.orderId : '') || (matchedQr ? matchedQr.matchedOrderId : '') || '';
      const effectiveShipDate = (matchedOrder && matchedOrder.shipDate) || (matchedLabel && matchedLabel.scanDate) || (matchedQr && matchedQr.scanDate) || ret.shipDate || '';
      const effectiveCarrier = detectCarrier(
        effectiveCleanTracking,
        ret.carrier || (matchedOrder ? matchedOrder.carrier : '') || (matchedLabel ? matchedLabel.carrier : '')
      );
      const effectivePlatform = detectPlatform(
        effectiveOrderId,
        ret.platform || (matchedOrder ? matchedOrder.platform : '') || (matchedLabel ? matchedLabel.platform : ''),
        effectiveCarrier
      );
      const effectiveSku = (matchedOrder && matchedOrder.sku) || ret.sku || (matchedLabel && matchedLabel.sku) || (matchedQr && matchedQr.matchedSku) || 'ไม่พบในไฟล์คำสั่งซื้อเดิม';
      const effectiveQty = (matchedOrder && parseInt(matchedOrder.qty, 10)) || ret.qty || (matchedLabel && parseInt(matchedLabel.qty, 10)) || 1;
      const effectiveCustomer = (matchedOrder && matchedOrder.customerName) || ret.customerName || (matchedLabel && matchedLabel.customerName) || '';
      const effectiveProvince = (matchedOrder && matchedOrder.province) || ret.province || (matchedLabel && matchedLabel.province) || '';

      const isMatchedOrder = Boolean(matchedOrder || matchedLabel || matchedQr);
      if (isMatchedOrder) matchedOrderCount++;
      else unmatchedOrderCount++;

      if (ret.returnType === 'FAILED_DELIVERY') failedDeliveryCount++;
      else returnedCount++;

      if (ret.warehouseStatus === 'RECEIVED_AT_WAREHOUSE') receivedWarehouseCount++;
      else if (ret.warehouseStatus === 'RESOLVED_DELIVERED') resolvedCount++;
      else inReturnTransitCount++;

      return {
        id: ret.id,
        trackingId: effectiveTracking,
        cleanTracking: effectiveCleanTracking,
        orderId: effectiveOrderId,
        cleanOrderId: normalizeOrderId(effectiveOrderId),
        shipDate: effectiveShipDate,
        daysElapsed: effectiveShipDate ? calculateDaysBetween(effectiveShipDate, today) : 0,
        reportedDate: ret.reportedDate || today,
        carrier: effectiveCarrier,
        platform: effectivePlatform,
        sku: effectiveSku,
        qty: effectiveQty,
        customerName: effectiveCustomer,
        province: effectiveProvince,
        returnType: ret.returnType || 'RETURNED',
        warehouseStatus: ret.warehouseStatus || 'IN_RETURN_TRANSIT',
        reason: ret.reason || '',
        isMatchedOrder,
        hasOrder: Boolean(matchedOrder),
        hasQr: Boolean(matchedQr),
        hasPhoto: Boolean(matchedLabel),
        labelScanId: matchedLabel ? matchedLabel.id : '',
        updatedBy: ret.updatedBy || 'ฝ่ายติดตามพัสดุ',
        updatedAt: ret.updatedAt || ''
      };
    });

    const totalUploadedOrders = Math.max(globalIndex.totalUploadedOrders || 0, byTracking.size, byOrderId.size);
    const totalUploadedUnits = Math.max(globalIndex.totalUploadedUnits || 0, totalUploadedOrders);
    const totalReturnAndFailed = items.length;
    const returnRatePct = totalUploadedOrders > 0
      ? Number(((totalReturnAndFailed / totalUploadedOrders) * 100).toFixed(1))
      : 0;

    return {
      items,
      summary: {
        totalUploadedOrders,
        totalUploadedUnits,
        totalReturnAndFailed,
        returnRatePct,
        returnedCount,
        failedDeliveryCount,
        inReturnTransitCount,
        receivedWarehouseCount,
        resolvedCount,
        matchedOrderCount,
        unmatchedOrderCount
      }
    };
  }

  function getSampleReturnDataset(dateStr) {
    const d = dateStr || getTodayString();
    return [
      {
        id: 'RET-SMP-1',
        trackingId: 'KEX9012345678TH',
        cleanTracking: 'KEX9012345678TH',
        orderId: '261027SPX8804D',
        cleanOrderId: '261027SPX8804D',
        returnType: 'RETURNED',
        warehouseStatus: 'IN_RETURN_TRANSIT',
        reason: 'ลูกค้าปฏิเสธการรับสินค้า (เปลี่ยนใจ) ขนส่งกำลังตีกลับต้นทาง',
        reportedDate: d
      },
      {
        id: 'RET-SMP-2',
        trackingId: '66850998877665',
        cleanTracking: '66850998877665',
        orderId: '880012345678905',
        cleanOrderId: '880012345678905',
        returnType: 'FAILED_DELIVERY',
        warehouseStatus: 'IN_RETURN_TRANSIT',
        reason: 'ขนส่งโทรติดต่อลูกค้าไม่ได้ 2 ครั้ง รอแอดมินโทรตามลูกค้าด่วน',
        reportedDate: d
      }
    ];
  }

  return {
    DEFAULT_SUPABASE_URL,
    DEFAULT_SUPABASE_KEY,
    DEFAULT_GEMINI_MODEL,
    FOLLOW_UP_UPDATES: FOLLOW_UP_STATUSES,
    FOLLOW_UP_STATUSES,
    QUEENCOSY_SKU_CATALOG,
    getTodayString,
    adjustDateString,
    formatThaiDateDisplay,
    normalizeYearToCE,
    extractDateFromFilename,
    parseDateCell,
    normalizeTracking,
    normalizeOrderId,
    detectCarrier,
    detectPlatform,
    getCarrierTrackingUrl,
    deduplicateOrderArray,
    deduplicateLabelScans,
    reconcileThreeWayStatus,
    scanLabelImageWithGemini,
    classifyAndExtractLineImageWithGemini,
    normalizeExtractedLabelData,
    getLocalConfig,
    saveLocalConfig,
    fetchCloudConfig,
    saveCloudConfig,
    saveLabelImageToCloud,
    fetchLabelImage,
    saveLabelScansToCloud,
    saveExtraOrdersToCloud,
    deleteDailyDataFromCloud,
    deleteSingleItemFromCloud,
    deleteLabelImageFromCloud,
    syncDailyDataFromCloud,
    recordIncomingLabelScan,
    resolveSmartApprovalStatus,
    approvePendingLineScans,
    saveTruckLogsToCloud,
    recordIncomingTruckLog,
    deleteTruckLogFromCloud,
    fetchMultiDayDataFromCloud,
    parseOrderRows,
    parseCarrierStatusRows,
    createSampleLabelSvg,
    getSampleDataset,
    deduplicateReturnRecords,
    fetchAllUploadedOrdersIndexFromCloud,
    fetchGlobalReturnsFromCloud,
    saveGlobalReturnsToCloud,
    clearGlobalReturnsFromCloud,
    parseReturnFileRows,
    reconcileGlobalReturns,
    getSampleReturnDataset
  };
});
