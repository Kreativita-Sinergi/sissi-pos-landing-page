// Skema pengaturan outlet (`outlets.settings`) & bisnis (`business_settings.settings`) yang diedit web.
// Kontrak: sissi-service/docs/api.md "Skema pengaturan bisnis" & "Skema pengaturan outlet".
// Semua kunci opsional: web mengisi nilai bawaan saat membaca (toleran terhadap data lama/rusak) dan saat
// menyimpan menggabungkan bagian yang diedit di atas objek tersimpan, sehingga kunci yang tidak dikenal tetap utuh.
// Persen = basis poin (1000 = 10%); uang = rupiah bulat.

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const int = (v: unknown, d: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d;
const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);

export const ORDER_TYPE_VALUES = ["dine_in", "takeaway", "service", "rental"] as const;
export type OrderType = (typeof ORDER_TYPE_VALUES)[number];
const orderTypes = (v: unknown): OrderType[] =>
  Array.isArray(v) ? ORDER_TYPE_VALUES.filter((t) => v.includes(t)) : [];

// ——— Outlet ———

export type Tax = { id: string; name: string; rate_bp: number; enabled: boolean };
export type ServiceFee = {
  enabled: boolean;
  type: "percent" | "fixed";
  rate_bp: number;
  amount: number;
  order_types: OrderType[];
  taxable: boolean;
};
export type Rounding = { enabled: boolean; unit: 100 | 500 | 1000 };
export type Receipt = {
  header: string;
  footer: string;
  instagram: string;
  paper_mm: 58 | 80;
  show_logo: boolean;
  show_tax_rate: boolean;
};
export type TransactionSettings = {
  /** null = bawaan menurut jenis usaha. */
  order_types: OrderType[] | null;
  queue_number: boolean;
  allow_credit: boolean;
  /** PIN pemilik untuk batal & refund transaksi yang sudah dibayar. */
  pin_for_void: boolean;
  /** PIN pemilik untuk ubah/batal pesanan berjalan; tidak ada di data = mengikuti `pin_for_void` (2026-11-05). */
  pin_for_order_edit: boolean;
  /** Efektif: kasir menutup tanpa melihat angka sistem (lihat [readTransaction]). */
  blind_close: boolean;
  require_customer_name: boolean;
  /** Pemilik sengaja mengizinkan kasir melihat kas seharusnya (2026-10-22). */
  show_expected_cash: boolean;
};

export function readTaxes(settings: unknown): Tax[] {
  const list = obj(settings).taxes;
  if (!Array.isArray(list)) return [];
  return list.filter(isObj).map((t) => ({
    id: str(t.id),
    name: str(t.name),
    rate_bp: int(t.rate_bp, 0, 0, 10000),
    enabled: bool(t.enabled, true),
  }));
}

export function readServiceFee(settings: unknown): ServiceFee {
  const s = obj(obj(settings).service_fee);
  return {
    enabled: bool(s.enabled, false),
    type: s.type === "fixed" ? "fixed" : "percent",
    rate_bp: int(s.rate_bp, 500, 0, 10000),
    amount: int(s.amount, 0, 0, 1_000_000_000),
    order_types: orderTypes(s.order_types),
    taxable: bool(s.taxable, true),
  };
}

export function readRounding(settings: unknown): Rounding {
  const s = obj(obj(settings).rounding);
  const unit = s.unit === 500 || s.unit === 1000 ? s.unit : 100;
  return { enabled: bool(s.enabled, false), unit };
}

export function readReceipt(settings: unknown): Receipt {
  const s = obj(obj(settings).receipt);
  return {
    header: str(s.header),
    footer: str(s.footer),
    instagram: str(s.instagram),
    paper_mm: s.paper_mm === 80 ? 80 : 58,
    show_logo: bool(s.show_logo, true),
    show_tax_rate: bool(s.show_tax_rate, true),
  };
}

// ——— Struk: logo & ukuran kertas (2026-10-21, kontrak "Struk satu sumber: logo & ukuran kertas") ———
// Logo bisa diunggah dari aplikasi ATAU web (2026-11-05, POST /owner/uploads/images); pengolahan hitam-putih tetap di
// aplikasi per printer menurut `logo_style`. Ukuran kertas yang dipakai mencetak = milik printer di aplikasi.
// `readReceipt` sengaja tidak memuat logo: form struk web menambahkan `logo_url`/`logo_style` sendiri (lihat
// ReceiptLogo) sehingga kunci itu hanya ikut ditulis bila form memuatnya; tanpa itu nilai tersimpan tetap utuh (server
// menggabung `receipt` per kunci; web mengirim objek tersimpan + bagian yang diedit).

export type PaperSpec = { preset: string; columns: number; dots: number; font: "a" | "b" };

/** Preset kertas (sama dengan app). `custom` = "Lainnya" (kolom & titik bebas dalam rentang). */
export const PAPER_PRESETS: Record<string, PaperSpec> = {
  "58": { preset: "58", columns: 32, dots: 384, font: "a" },
  "58b": { preset: "58b", columns: 42, dots: 384, font: "b" },
  "80": { preset: "80", columns: 48, dots: 576, font: "a" },
  "80b": { preset: "80b", columns: 64, dots: 576, font: "b" },
  "44": { preset: "44", columns: 24, dots: 288, font: "a" },
};
const PAPER_LABELS: Record<string, string> = {
  "58": "58 mm",
  "58b": "58 mm, huruf kecil",
  "80": "80 mm",
  "80b": "80 mm, huruf kecil",
  "44": "Kertas kecil 44–48 mm",
};

/** Label preset untuk ditampilkan (mis. "58 mm, huruf kecil · 42 kolom"). */
export function paperLabel(p: PaperSpec): string {
  const name = PAPER_LABELS[p.preset] ?? `Lainnya${p.font === "b" ? ", huruf kecil" : ""}`;
  return `${name} · ${p.columns} kolom`;
}

/** Keluarga `paper_mm` dari lebar titik (80 bila ≥ 512 titik). */
export const paperFamily = (dots: number): 58 | 80 => (dots >= 512 ? 80 : 58);

/**
 * `receipt.paper` tersimpan (null bila tidak ada/rusak). Preset dikenal = nilai tabel; `custom`/preset versi depan =
 * isian bila dalam rentang. Bila keluarganya ≠ `paper_mm` (app/web lama mengubah 58↔80), `paper_mm` menang → null.
 */
export function readReceiptPaper(settings: unknown): PaperSpec | null {
  const r = obj(obj(settings).receipt);
  const p = r.paper;
  if (!isObj(p)) return null;
  const preset = str(p.preset);
  let spec: PaperSpec | null = PAPER_PRESETS[preset] ?? null;
  if (!spec) {
    const ok = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
    if (!ok(p.columns, 16, 64) || !ok(p.dots, 200, 640)) return null;
    spec = { preset, columns: p.columns as number, dots: p.dots as number, font: p.font === "b" ? "b" : "a" };
  }
  const mm = r.paper_mm === 80 ? 80 : 58;
  return paperFamily(spec.dots) === mm ? spec : null;
}

/** URL logo struk tersimpan ("" = tanpa logo). */
export const readReceiptLogo = (settings: unknown): string => str(obj(obj(settings).receipt).logo_url).trim();

export type LogoStyle = "auto" | "threshold" | "dither";
export const LOGO_STYLES: LogoStyle[] = ["auto", "threshold", "dither"];
/** Cara app mengubah logo jadi hitam-putih; nilai lain dibaca `auto` (sama dengan app). */
export function readReceiptLogoStyle(settings: unknown): LogoStyle {
  const v = str(obj(obj(settings).receipt).logo_style);
  return (LOGO_STYLES as string[]).includes(v) ? (v as LogoStyle) : "auto";
}

/** Pasang logo (URL + gaya) ke `settings` outlet lain tanpa menyentuh kunci struk lainnya ("pakai di semua outlet"). */
export function withReceiptLogo(settings: unknown, logo: { logo_url: string; logo_style: LogoStyle }): Obj {
  return mergeSection(settings, "receipt", { logo_url: logo.logo_url, logo_style: logo.logo_style });
}

/**
 * Bagian struk diedit web → objek `settings` baru. Kunci `receipt` yang tidak dikenal web (logo_url, logo_style,
 * merchant_copy, …) tetap utuh. Bila web mengubah ukuran 58↔80 sehingga keluarga `paper` tidak cocok lagi, `paper`
 * diganti preset dasar ukuran baru (app membaca hal yang sama lewat rekonsiliasi; ini menjaga data tetap selaras).
 */
export function mergeReceipt(settings: unknown, draft: Receipt): Obj {
  const old = obj(obj(settings).receipt);
  const value: Obj = {
    ...draft,
    header: draft.header.trim(),
    footer: draft.footer.trim(),
    instagram: draft.instagram.trim().replace(/^@+/, ""),
  };
  if (isObj(old.paper)) {
    const dots = typeof old.paper.dots === "number" ? old.paper.dots : PAPER_PRESETS[str(old.paper.preset)]?.dots;
    if (dots === undefined || paperFamily(dots) !== draft.paper_mm) value.paper = { ...PAPER_PRESETS[String(draft.paper_mm)] };
  }
  return mergeSection(settings, "receipt", value);
}

export function readTransaction(settings: unknown): TransactionSettings {
  const s = obj(obj(settings).transaction);
  return {
    order_types: Array.isArray(s.order_types) ? orderTypes(s.order_types) : null,
    queue_number: bool(s.queue_number, false),
    allow_credit: bool(s.allow_credit, false),
    pin_for_void: bool(s.pin_for_void, true),
    pin_for_order_edit: bool(s.pin_for_order_edit, bool(s.pin_for_void, true)),
    // Tutup buta aktif bawaan untuk kasir (keputusan pemilik 2026-10-22): aktif bila `blind_close` dinyalakan
    // (app/web lama) atau pemilik belum pernah mengizinkan lewat `show_expected_cash`. Disimpan keduanya agar
    // app lama (hanya membaca `blind_close`) ikut sejalan.
    blind_close: bool(s.blind_close, false) || !bool(s.show_expected_cash, false),
    require_customer_name: bool(s.require_customer_name, false),
    show_expected_cash: !(bool(s.blind_close, false) || !bool(s.show_expected_cash, false)),
  };
}

export type BankAccount = { id: string; bank: string; number: string; holder: string };
export type QrisSettings = { enabled: boolean; merchant_name: string; payload: string; image_url: string | null };
export type PaymentMethods = {
  qris: QrisSettings;
  transfer: { enabled: boolean; accounts: BankAccount[] };
  card: { enabled: boolean };
};

/** Batas rekening tujuan per outlet. */
export const MAX_BANK_ACCOUNTS = 10;

/**
 * Metode pembayaran outlet (`settings.payment_methods`): QRIS statis, transfer (+ rekening), kartu. Tunai selalu aktif
 * (tidak disimpan). Bawaan sama dengan app (`outlet_settings.dart`): semua aktif, isian kosong.
 */
export function readPaymentMethods(settings: unknown): PaymentMethods {
  const pm = obj(obj(settings).payment_methods);
  const q = obj(pm.qris);
  const t = obj(pm.transfer);
  const c = obj(pm.card);
  const img = str(q.image_url).trim();
  return {
    qris: { enabled: bool(q.enabled, true), merchant_name: str(q.merchant_name), payload: str(q.payload), image_url: img || null },
    transfer: {
      enabled: bool(t.enabled, true),
      accounts: (Array.isArray(t.accounts) ? t.accounts : [])
        .filter(isObj)
        .map((a, i) => ({ id: str(a.id) || `idx-${i}`, bank: str(a.bank), number: str(a.number), holder: str(a.holder) })),
    },
    card: { enabled: bool(c.enabled, true) },
  };
}

/** QRIS punya kode (teks payload atau gambar)? */
export const qrisHasCode = (q: QrisSettings) => !!q.payload.trim() || !!q.image_url;

/**
 * Metode pembayaran diedit → objek `settings` baru. Kunci yang tidak dikenal web (di `payment_methods`, tiap metode,
 * dan tiap rekening per `id`) tetap utuh.
 */
export function mergePaymentMethods(settings: unknown, pm: PaymentMethods): Obj {
  const s = obj(settings);
  const old = obj(s.payment_methods);
  const oldT = obj(old.transfer);
  const oldAccounts = (Array.isArray(oldT.accounts) ? oldT.accounts : []).filter(isObj);
  return {
    ...s,
    payment_methods: {
      ...old,
      qris: { ...obj(old.qris), ...pm.qris, image_url: pm.qris.image_url || null },
      transfer: {
        ...oldT,
        enabled: pm.transfer.enabled,
        // Rekening lama tanpa `id` (data rusak) dikenali lewat urutan dan disimpan tanpa id buatan web.
        accounts: pm.transfer.accounts.map((a) => {
          if (a.id.startsWith("idx-")) {
            const { bank, number, holder } = a;
            return { ...(oldAccounts[Number(a.id.slice(4))] ?? {}), bank, number, holder };
          }
          return { ...(oldAccounts.find((o) => o.id === a.id) ?? {}), ...a };
        }),
      },
      card: { ...obj(old.card), ...pm.card },
    },
  };
}

/**
 * Pajak diedit → larik baru. Field pajak yang tidak dikenal web (mis. tambahan versi app baru) dipertahankan per `id`.
 */
export function mergeTaxes(settings: unknown, taxes: Tax[]): Obj[] {
  const old = Array.isArray(obj(settings).taxes) ? (obj(settings).taxes as unknown[]).filter(isObj) : [];
  return taxes.map((t) => ({ ...(old.find((o) => o.id === t.id) ?? {}), ...t }));
}

/** Gabungkan satu bagian objek (`receipt`, `rounding`, …) di atas yang tersimpan; kunci lain tetap utuh. */
/**
 * Menyimpan aturan absensi: toleransi `null` ("telat tidak dihitung") ditulis sebagai `late_counting: false` di tingkat
 * atas, sedangkan `attendance.late_tolerance_min` tetap angka (nilai lama atau 10) agar app lama tidak rusak.
 */
export function mergeAttendance(settings: unknown, rules: AttendanceRules): Obj {
  const prev = obj(obj(settings).attendance).late_tolerance_min;
  const tolerance = rules.late_tolerance_min ?? (typeof prev === "number" && prev >= 0 ? prev : 10);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- turunan baca saja, bukan kunci pengaturan.
  const { has_work_hours, ...section } = rules;
  return {
    ...mergeSection(settings, "attendance", { ...section, late_tolerance_min: tolerance }),
    late_counting: rules.late_tolerance_min !== null,
  };
}

/**
 * Cara absen usaha (api.md "Absen masuk saja", 2026-12-10): kunci **tingkat atas** `attendance_mode` — bukan di dalam
 * `attendance`, karena keberadaan `attendance` berarti Jam kerja sudah disimpan. Tidak ada/nilai lain = `in_out`.
 */
export type AttendanceMode = "in_out" | "in_only";

export const readAttendanceMode = (settings: unknown): AttendanceMode => (obj(settings).attendance_mode === "in_only" ? "in_only" : "in_out");

/** Simpan cara absen usaha; kunci lain (termasuk ada/tidaknya `attendance`) tetap utuh. */
export const mergeAttendanceMode = (settings: unknown, mode: AttendanceMode): Obj => ({ ...obj(settings), attendance_mode: mode });

export function mergeSection(settings: unknown, key: string, value: Obj): Obj {
  const s = obj(settings);
  return { ...s, [key]: { ...obj(s[key]), ...value } };
}

// ——— Bisnis ———

export type Tier = { id: string; name: string; min_points: number; discount_bp: number };
export type Loyalty = {
  enabled: boolean;
  points_per_thousand: number;
  min_redeem: number;
  point_value: number;
  tiers: Tier[];
};
export type AttendanceRules = {
  work_start: string;
  work_end: string;
  /** `null` (sejak 2026-11-02) = telat tidak dihitung — absen masuk selalu tepat waktu. */
  late_tolerance_min: number | null;
  /** 1 = Senin … 7 = Minggu. */
  off_days: number[];
  /**
   * `false` = Jam kerja belum pernah disimpan (kunci `attendance` tidak ada): hari yang ikut Jam kerja global tidak
   * dihitung telat (api.md "Absen di luar jadwal & konfirmasi telat", server `HasWorkHours`). Nilai form tetap bawaan.
   * Tidak ditulis ke pengaturan (`mergeAttendance` membuangnya; menyimpan selalu menulis kunci `attendance`).
   */
  has_work_hours?: boolean;
};

export function readLoyalty(settings: unknown): Loyalty {
  const s = obj(obj(settings).loyalty);
  return {
    enabled: bool(s.enabled, false),
    points_per_thousand: int(s.points_per_thousand, 1, 0, 1_000_000),
    min_redeem: int(s.min_redeem, 100, 0, 1_000_000_000),
    point_value: int(s.point_value, 100, 0, 1_000_000_000),
    tiers: (Array.isArray(s.tiers) ? s.tiers : []).filter(isObj).map((t) => ({
      id: str(t.id),
      name: str(t.name),
      min_points: int(t.min_points, 0, 0, 1_000_000_000),
      discount_bp: int(t.discount_bp, 0, 0, 10000),
    })),
  };
}

export function mergeTiers(settings: unknown, tiers: Tier[]): Obj[] {
  const l = obj(obj(settings).loyalty);
  const old = Array.isArray(l.tiers) ? l.tiers.filter(isObj) : [];
  return tiers.map((t) => ({ ...(old.find((o) => o.id === t.id) ?? {}), ...t }));
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isHHMM = (v: string) => HHMM.test(v);

export function readAttendance(settings: unknown): AttendanceRules {
  const root = obj(settings);
  const s = obj(root.attendance);
  const ws = str(s.work_start);
  const we = str(s.work_end);
  return {
    work_start: isHHMM(ws) ? ws : "08:00",
    work_end: isHHMM(we) ? we : "17:00",
    // "Telat tidak dihitung" = kunci tingkat atas `late_counting: false` (app lama menimpa `attendance` utuh, tapi
    // mempertahankan kunci tingkat atas). `late_tolerance_min` selalu angka; null/rusak → 10.
    late_tolerance_min: root.late_counting === false ? null : int(s.late_tolerance_min, 10, 0, 1440),
    off_days: Array.isArray(s.off_days)
      ? [...new Set(s.off_days.filter((d): d is number => Number.isInteger(d) && d >= 1 && d <= 7))].sort()
      : [7],
    has_work_hours: isObj(root.attendance),
  };
}

/** Templat shift (`shift_rules.templates`) yang jamnya sah. */
export type ShiftTemplateLite = { id: string; name: string; start: string; end: string };
/**
 * Shift tetap mingguan (kunci tingkat atas `shift_patterns`, 2026-11-03):
 * `{ "<employee_id>": { "1": ["<template_id>", …], … } }` (kunci hari ISO). Web hanya membaca.
 */
export type ShiftPatterns = { templates: ShiftTemplateLite[]; patterns: Record<string, Record<string, string[]>> };

export function readShiftPatterns(settings: unknown): ShiftPatterns {
  const s = obj(obj(settings).shift_rules);
  const templates = (Array.isArray(s.templates) ? s.templates : []).filter(isObj).flatMap((t) => {
    const start = str(t.start);
    const end = str(t.end);
    const id = str(t.id);
    return id && isHHMM(start) && isHHMM(end) ? [{ id, name: str(t.name), start, end }] : [];
  });
  const patterns: Record<string, Record<string, string[]>> = {};
  for (const [emp, days] of Object.entries(obj(obj(settings).shift_patterns))) {
    if (!isObj(days)) continue;
    const week: Record<string, string[]> = {};
    for (const [d, ids] of Object.entries(days)) {
      if (Array.isArray(ids)) week[d] = ids.filter((x): x is string => typeof x === "string");
    }
    patterns[emp] = week;
  }
  return { templates, patterns };
}

// ——— Zona waktu usaha ———

/** Pilihan zona di web (Pontianak = WIB, ditampilkan sebagai Jakarta). */
export const TIMEZONE_CHOICES = ["Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura"] as const;
export type TimezoneChoice = (typeof TIMEZONE_CHOICES)[number];

/** `settings.timezone` → pilihan web; kosong/tidak dikenal/Pontianak → WIB (`Asia/Jakarta`). */
export function readTimezone(settings: unknown): TimezoneChoice {
  const v = str(obj(settings).timezone);
  return (TIMEZONE_CHOICES as readonly string[]).includes(v) ? (v as TimezoneChoice) : "Asia/Jakarta";
}

/** Zona waktu pernah dipilih (`settings.timezone` terisi). Kosong → tampil "Belum dipilih (memakai WIB)". */
export function hasTimezone(settings: unknown): boolean {
  return str(obj(settings).timezone) !== "";
}

/**
 * Nilai balik loyalti efektif: poin per Rp 1.000 × nilai 1 poin (Rp) / 1.000 → persen belanja yang kembali ke
 * pelanggan. `null` bila isian tidak sah.
 */
export function loyaltyReturnPercent(pointsPerThousand: number, pointValue: number): number | null {
  if (!Number.isFinite(pointsPerThousand) || !Number.isFinite(pointValue) || pointsPerThousand < 0 || pointValue < 0) return null;
  return (pointsPerThousand * pointValue) / 10;
}

/** "≈ 10% belanja kembali ke pelanggan" (maks. 2 desimal, format Indonesia). */
export function loyaltyReturnText(pointsPerThousand: number, pointValue: number): string | null {
  const p = loyaltyReturnPercent(pointsPerThousand, pointValue);
  if (p === null) return null;
  return `≈ ${p.toLocaleString("id-ID", { maximumFractionDigits: 2 })}% belanja kembali ke pelanggan`;
}

// ——— Angka ———

/** Basis poin → teks persen Indonesia: 1000 → "10", 1150 → "11,5". */
export function bpToPercentText(bp: number): string {
  return (bp / 100).toLocaleString("id-ID", { maximumFractionDigits: 2, useGrouping: false });
}

/** Teks persen ("11,5" / "11.5") → basis poin; null bila tidak sah. */
export function percentTextToBp(text: string): number | null {
  const t = text.trim().replace(",", ".");
  if (!/^\d+(\.\d{0,2})?$/.test(t)) return null;
  const bp = Math.round(Number(t) * 100);
  return Number.isFinite(bp) ? bp : null;
}

/** Teks bilangan bulat (titik ribuan diabaikan) → angka; null bila tidak sah. */
export function intText(text: string): number | null {
  const t = text.trim().replace(/\./g, "");
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}
