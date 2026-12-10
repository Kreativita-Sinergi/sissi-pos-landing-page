// Tim di dasbor pemilik: karyawan + PIN, gaji (payroll), kehadiran (koreksi manual), slip gaji.
// Data dibaca lewat GET /owner/data/{employees,attendances,payslips,business_settings,shift_assignments} dan ditulis lewat
// POST /owner/changes — mesin sync yang sama dengan aplikasi (api.md "Dasbor pemilik › Kelola data › Tahap lanjut").
//
// Rumus rekap & gaji di file ini SALINAN langsung logika aplikasi (Dart → TS) agar angka web = angka app:
//  - sissi-app/lib/features/team/models/attendance.dart     (evaluateClockIn, AttendanceRecap.compute)
//  - sissi-app/lib/features/team/models/payroll_calc.dart   (computePayslip, perMinute, payslipNumber, monthOf)
//  - sissi-app/lib/features/team/widgets/team_labels.dart   (label baris slip, status, peran)
//  - sissi-app/lib/features/team/data/team_repository.dart  (bentuk perubahan yang dikirim)
// Perbedaan yang disengaja: app memakai jam perangkat; web memakai zona usaha (`business.timezone`) — sama bila
// perangkat berada di zona usaha.
//
// PIN: hanya dikirim sekali sebagai `pin` (polos, di-hash server) saat disimpan. `pin_hash` dari pull dibuang segera
// setelah ditarik (yang disimpan di memori hanya `has_pin`), dan PIN tidak pernah disimpan di browser.

import { durationLabel } from "../duration";
import { pullAll, pushChanges } from "./api";
import { toLeave, type LeaveRequest } from "./leavePlan";
import { approvedOvertimeByDay, toOvertime, type OvertimeRequest } from "./overtimePlan";
import { readAttendance, readAttendanceMode, readShiftPatterns, type AttendanceMode, type AttendanceRules, type ShiftPatterns } from "./settings";
import type { AttendanceVia } from "../attendanceVia";
import type { ChangeResult, SyncRecord, WritableEntity } from "./types";
import { zonedDay, zonedHHMM, zoneOffsetMs, zonedToday } from "./tz";

// ——— Tipe record ———

/** `staff` = Karyawan (absen saja): tanpa akses POS; PIN opsional hanya untuk absen (api.md "Peran `staff` & jabatan"). */
export type Role = "owner" | "cashier" | "kitchen" | "staff" | "waiter";
export type PayType = "none" | "daily" | "monthly" | "hourly";
export type AttendanceStatus = "ontime" | "late" | "permit" | "sick" | "leave" | "absent";
export type SlipStatus = "draft" | "issued" | "paid";

/** `employees.payroll` (rupiah bulat; `amount` = per hari / bulan / jam sesuai `type`). */
export type PayrollConfig = {
  type: PayType;
  amount: number;
  late_per_minute: number;
  absent_per_day: number;
  allowance_per_day: number;
  overtime_per_hour: number;
};

/**
 * Akses dari HP pribadi (api.md "Akun karyawan & Ruang Karyawan"): tidak bisa login · Ruang Karyawan (bawaan) ·
 * sesuai tugas. Pemilik selalu `full` (diabaikan server).
 */
export type PersonalAccess = "none" | "staff_space" | "full";
export const PERSONAL_ACCESS: PersonalAccess[] = ["none", "staff_space", "full"];
/** Pilihan akses per peran: `staff` tidak boleh `full` (server menolak). */
export const accessOptionsFor = (role: Role): PersonalAccess[] => (role === "staff" ? ["none", "staff_space"] : PERSONAL_ACCESS);

export type { AttendanceMode };

/**
 * Cara absen efektif (api.md "Absen masuk saja"): nilai karyawan bila berisi, selainnya pengaturan usaha, selainnya
 * `in_out`.
 */
export const effectiveAttendanceMode = (e: Pick<Employee, "attendance_mode">, business: AttendanceMode | null | undefined): AttendanceMode =>
  e.attendance_mode ?? business ?? "in_out";

/** Karyawan tanpa `pin_hash` (diganti `has_pin`). */
export type Employee = {
  id: string;
  updated_at: string;
  created_at: string;
  name: string;
  email: string | null;
  phone: string | null;
  role: Role;
  /** Jabatan (label bebas, 1–40 karakter); tidak memengaruhi izin. */
  job_title: string | null;
  is_active: boolean;
  has_pin: boolean;
  payroll: PayrollConfig | null;
  personal_access: PersonalAccess;
  /** `null` = semua outlet. */
  outlet_ids: string[] | null;
  /** Cara absen khusus karyawan; `null` = ikut pengaturan usaha (`effectiveAttendanceMode`). */
  attendance_mode: AttendanceMode | null;
  /** Hanya baca (server). */
  has_password: boolean;
  invite_expires_at: string | null;
  bound_device_id: string | null;
  bound_at: string | null;
};

export type AttendanceGeo = { lat: number; lng: number; accuracy_m: number; distance_m: number | null; outside_area: boolean; mocked: boolean };

export type Attendance = SyncRecord & {
  outlet_id: string;
  employee_id: string;
  date: string;
  clock_in_at: string | null;
  clock_out_at: string | null;
  status: AttendanceStatus;
  late_minutes: number;
  note: string;
  source: "pin" | "manual" | "self";
  edited_by: string | null;
  edit_reason: string;
  /** Jalur pengisian jam ini (`pin`/`app`/`web`/`manual`), diisi server saja; `null` = baris lama/tanpa jam → dari `source`. */
  clock_in_via?: AttendanceVia | null;
  clock_out_via?: AttendanceVia | null;
  /** Lokasi absen `self` (server menghitung `distance_m`/`outside_area`); `null` = tanpa lokasi. */
  clock_in_geo?: AttendanceGeo | null;
  clock_out_geo?: AttendanceGeo | null;
  /** Pengajuan disetujui yang menghasilkan absen manual ini (null selainnya). */
  leave_request_id?: string | null;
  /** Absen masuk di luar jadwal (sejak 2026-11-11, migrasi 00069; baris lama tidak punya). Tetap terhitung tepat waktu. */
  unscheduled?: boolean;
  /** Alasan telat dari karyawan (≤ 200; hanya bermakna bila `status` = late). */
  late_reason?: string;
};

export type PayslipLine = { label: string; kind: "earning" | "deduction"; amount: number };

export type Payslip = SyncRecord & {
  employee_id: string;
  period_start: string;
  period_end: string;
  number: string;
  lines: PayslipLine[];
  gross: number;
  deductions: number;
  net: number;
  status: SlipStatus;
  issued_at: string | null;
  paid_at: string | null;
  note: string;
};

export type OutletLite = { id: string; name: string; kitchen: boolean | null };

export type TeamData = {
  employees: Employee[];
  attendances: Attendance[];
  payslips: Payslip[];
  /** Pengajuan izin/sakit/cuti (kunci Pro `staff`; kosong bila Gratis). */
  leaves: LeaveRequest[];
  /** Pengajuan/catatan lembur (tahap 2; kunci Pro `staff`). */
  overtime: OvertimeRequest[];
  rules: AttendanceRules;
  /** Cara absen usaha (`business_settings.settings.attendance_mode`; bawaan `in_out`). */
  attendanceMode: AttendanceMode;
  /** Shift tetap mingguan (`shift_patterns`) + jadwal per tanggal (`shift_assignments`). */
  shifts: ShiftSchedule;
  outlets: OutletLite[];
  /** Record `business_settings` mentah (untuk menyimpan shift tetap dengan `base_updated_at`). */
  settingsRecord: SyncRecord | null;
  /** Record `shift_assignments` mentah (termasuk `default`; untuk `base_updated_at` saat mengubah sel jadwal). */
  assignmentRecords: SyncRecord[];
};

export type TeamEntity =
  | "employees"
  | "attendances"
  | "payslips"
  | "leave_requests"
  | "shift_assignments"
  | "business_settings"
  | "overtime_requests";

/**
 * Pengecualian jadwal satu karyawan pada satu tanggal (`shift_assignments`, api.md "Jadwal shift per karyawan").
 * `default` (dikosongkan = ikut shift tetap/Jam kerja) tidak disimpan.
 */
export type ShiftAssignmentLite = { kind: "shift" | "off"; name: string; start: string; end: string };

/** Shift tetap + jadwal per tanggal: `assignments[employee_id]["YYYY-MM-DD"]`. */
export type ShiftSchedule = ShiftPatterns & {
  assignments?: Record<string, Record<string, ShiftAssignmentLite>>;
  /** Tanggal ber-baris `kind: "default"` ("Ikut jam kerja", sengaja) per karyawan — hanya untuk `isUnscheduled`. */
  defaults?: Record<string, Record<string, true>>;
};

/** Record `shift_assignments` → tanggal ber-`kind: "default"` per karyawan (tombstone dibuang). */
export function toDefaultDays(rows: SyncRecord[]): Record<string, Record<string, true>> {
  const out: Record<string, Record<string, true>> = {};
  for (const r of rows) {
    if (r.deleted_at || r.kind !== "default") continue;
    const emp = typeof r.employee_id === "string" ? r.employee_id : "";
    const date = typeof r.date === "string" ? r.date.slice(0, 10) : "";
    if (emp && /^\d{4}-\d{2}-\d{2}$/.test(date)) (out[emp] ??= {})[date] = true;
  }
  return out;
}

/** Record `shift_assignments` → peta per karyawan per tanggal; tombstone & `default` dibuang. */
export function toAssignments(rows: SyncRecord[]): Record<string, Record<string, ShiftAssignmentLite>> {
  const out: Record<string, Record<string, ShiftAssignmentLite>> = {};
  for (const r of rows) {
    if (r.deleted_at || (r.kind !== "shift" && r.kind !== "off")) continue;
    const emp = typeof r.employee_id === "string" ? r.employee_id : "";
    const date = typeof r.date === "string" ? r.date.slice(0, 10) : "";
    if (!emp || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    (out[emp] ??= {})[date] = { kind: r.kind, name: s(r.name), start: s(r.start), end: s(r.end) };
  }
  return out;
}

// ——— Normalisasi data tarikan ———

const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const PAY_TYPES: PayType[] = ["none", "daily", "monthly", "hourly"];

/** Cermin `PayrollConfig.parse`: `null` bila belum diatur/rusak. */
export function parsePayroll(v: unknown): PayrollConfig | null {
  if (!isObj(v)) return null;
  const type = PAY_TYPES.includes(v.type as PayType) ? (v.type as PayType) : "none";
  return {
    type,
    amount: int(v.amount),
    late_per_minute: int(v.late_per_minute),
    absent_per_day: int(v.absent_per_day),
    allowance_per_day: int(v.allowance_per_day),
    overtime_per_hour: int(v.overtime_per_hour),
  };
}

/** Karyawan ikut penggajian (`PayrollConfig.isPaid`). */
export const isPaid = (c: PayrollConfig | null): c is PayrollConfig => !!c && c.type !== "none" && c.amount > 0;

/** Record `employees` → Employee; `pin_hash` dibuang di sini (tidak pernah disimpan di state). */
export function toEmployee(r: SyncRecord): Employee {
  const role: Role = r.role === "owner" || r.role === "kitchen" || r.role === "staff" || r.role === "waiter" ? r.role : "cashier";
  const access = PERSONAL_ACCESS.includes(r.personal_access as PersonalAccess) ? (r.personal_access as PersonalAccess) : "staff_space";
  return {
    id: r.id,
    updated_at: r.updated_at,
    created_at: typeof r.created_at === "string" ? r.created_at : r.updated_at,
    name: String(r.name ?? ""),
    email: typeof r.email === "string" ? r.email : null,
    phone: typeof r.phone === "string" ? r.phone : null,
    role,
    job_title: normalizeJobTitle(r.job_title),
    is_active: r.is_active !== false,
    has_pin: typeof r.pin_hash === "string" && r.pin_hash !== "",
    payroll: parsePayroll(r.payroll),
    // Baris lama (sebelum migrasi server) = Ruang Karyawan, semua outlet.
    personal_access: role === "owner" ? "full" : role === "staff" && access === "full" ? "staff_space" : access,
    outlet_ids: Array.isArray(r.outlet_ids) ? r.outlet_ids.filter((x): x is string => typeof x === "string") : null,
    attendance_mode: r.attendance_mode === "in_only" || r.attendance_mode === "in_out" ? r.attendance_mode : null,
    has_password: r.has_password === true,
    invite_expires_at: typeof r.invite_expires_at === "string" ? r.invite_expires_at : null,
    bound_device_id: typeof r.bound_device_id === "string" ? r.bound_device_id : null,
    bound_at: typeof r.bound_at === "string" ? r.bound_at : null,
  };
}

function toPayslip(r: SyncRecord): Payslip {
  const lines = (Array.isArray(r.lines) ? r.lines : []).filter(isObj).map((l) => ({
    label: String(l.label ?? ""),
    kind: l.kind === "deduction" ? ("deduction" as const) : ("earning" as const),
    amount: int(l.amount),
  }));
  return { ...(r as Payslip), lines, note: typeof r.note === "string" ? r.note : "" };
}

function toAttendance(r: SyncRecord): Attendance {
  return { ...(r as Attendance), late_minutes: int(r.late_minutes), note: typeof r.note === "string" ? r.note : "" };
}

function toOutlet(r: SyncRecord): OutletLite {
  const s = isObj(r.settings) ? r.settings : {};
  const f = isObj(s.features) ? s.features : {};
  return { id: r.id, name: String(r.name ?? ""), kitchen: typeof f.kitchen === "boolean" ? f.kitchen : null };
}

/** Tarik semua data tim. `staff=false` (paket Gratis) → kehadiran & slip tidak ditarik. */
export async function loadTeam(staff: boolean, signal?: AbortSignal): Promise<TeamData> {
  const [emp, att, slips, leaves, settings, outlets, assigns, overtime] = await Promise.all([
    pullAll("employees", signal),
    staff ? pullAll("attendances", signal) : Promise.resolve([]),
    staff ? pullAll("payslips", signal) : Promise.resolve([]),
    staff ? pullAll("leave_requests", signal) : Promise.resolve([]),
    pullAll("business_settings", signal),
    pullAll("outlets", signal),
    staff ? pullAll("shift_assignments", signal) : Promise.resolve([]),
    staff ? pullAll("overtime_requests", signal) : Promise.resolve([]),
  ]);
  return {
    employees: emp.map(toEmployee),
    attendances: att.map(toAttendance),
    payslips: slips.map(toPayslip),
    leaves: leaves.map(toLeave),
    overtime: overtime.filter((r) => !r.deleted_at).map(toOvertime),
    rules: readAttendance(settings[0]?.settings),
    attendanceMode: readAttendanceMode(settings[0]?.settings),
    shifts: { ...readShiftPatterns(settings[0]?.settings), assignments: toAssignments(assigns), defaults: toDefaultDays(assigns) },
    outlets: outlets.map(toOutlet),
    settingsRecord: settings[0] ?? null,
    assignmentRecords: assigns,
  };
}

/** Ganti/ tambah satu record hasil simpan ke data lokal (tanpa tarik ulang semuanya). */
export function mergeRecord(data: TeamData, entity: TeamEntity, rec: SyncRecord): TeamData {
  const upsert = <T extends { id: string }>(list: T[], item: T) => {
    const i = list.findIndex((x) => x.id === item.id);
    if (i < 0) return [...list, item];
    const next = [...list];
    next[i] = item;
    return next;
  };
  if (entity === "employees") return { ...data, employees: upsert(data.employees, toEmployee(rec)) };
  if (entity === "attendances") return { ...data, attendances: upsert(data.attendances, toAttendance(rec)) };
  if (entity === "leave_requests") return { ...data, leaves: upsert(data.leaves, toLeave(rec)) };
  if (entity === "overtime_requests") return { ...data, overtime: upsert(data.overtime, toOvertime(rec)) };
  if (entity === "shift_assignments") {
    const assignmentRecords = upsert(data.assignmentRecords, rec);
    return { ...data, assignmentRecords, shifts: { ...data.shifts, assignments: toAssignments(assignmentRecords), defaults: toDefaultDays(assignmentRecords) } };
  }
  if (entity === "business_settings") {
    return {
      ...data,
      settingsRecord: rec,
      rules: readAttendance(rec.settings),
      attendanceMode: readAttendanceMode(rec.settings),
      shifts: { ...readShiftPatterns(rec.settings), assignments: data.shifts.assignments, defaults: data.shifts.defaults },
    };
  }
  return { ...data, payslips: upsert(data.payslips, toPayslip(rec)) };
}

// ——— Tanggal (zona usaha) ———

const DAY_MS = 86_400_000;

/** "HH:MM" / "H.MM" → menit sejak tengah malam; null bila tidak sah (`parseClockMinutes` app). */
export function parseClockMinutes(text: string): number | null {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(text.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** `YYYY-MM-DD` → hari ISO (1 = Senin … 7 = Minggu). */
export function isoWeekday(day: string): number {
  const d = new Date(`${day}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

/** Tanggal + menit lokal (zona usaha) → milidetik UTC. */
export function zonedAt(day: string, minutes: number): number {
  return Date.parse(`${day}T00:00:00Z`) - zoneOffsetMs() + minutes * 60_000;
}

/** `YYYY-MM` → { start, end } tanggal pertama & terakhir bulan (keduanya termasuk) — `monthOf` app. */
export function monthOf(month: string): { start: string; end: string } {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, "0")}` };
}

/** Daftar tanggal [start..end] (termasuk) — `daysBetween` app. */
export function daysBetween(start: string, end: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${start}T00:00:00Z`), e = Date.parse(`${end}T00:00:00Z`); t <= e; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** 12 bulan terakhir (terbaru dulu) — `recentMonths` app. */
export function recentMonths(count = 12, today = zonedToday()): string[] {
  const [y, m] = today.split("-").map(Number);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    return d.toISOString().slice(0, 7);
  });
}

const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

/** Batas paling awal absen manual: 3 bulan ke belakang (pemilih tanggal di `manual_attendance_sheet.dart`). */
export function manualMinDay(today = zonedToday()): string {
  const [y, m, d] = today.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 - 3, d)).toISOString().slice(0, 10);
}

/** Jam lokal "07:58" dari waktu tersimpan (UTC); "—" bila kosong. */
export function clockLabel(at: string | null | undefined): string {
  return at ? zonedHHMM(at) || "—" : "—";
}

// ——— Aturan kehadiran (attendance.dart) ———

const startMinute = (r: AttendanceRules) => parseClockMinutes(r.work_start) ?? 8 * 60;
const endMinute = (r: AttendanceRules) => parseClockMinutes(r.work_end) ?? 17 * 60;

/**
 * Rencana kerja efektif satu tanggal: `start`/`end` = menit lokal sejak tengah malam `day` (`end` bisa > 1440 bila
 * selesai esok hari).
 */
export type DayPlan = { off: boolean; start: number; end: number; source: "assignment" | "pattern" | "global"; name?: string };

/** Selesai ≤ mulai = lewat tengah malam (selesai esok hari) — `workEndOn` app. */
const spanEnd = (start: number, end: number) => (end <= start ? end + 1440 : end);

/**
 * Aturan efektif karyawan `employeeId` pada `day` (api.md "Aturan efektif per karyawan per tanggal"), urutan:
 * (1) jadwal tanggal itu `shift_assignments`: `shift` → jam shift itu (selesai ≤ mulai = esok hari; jam tidak sah →
 * diabaikan), `off` → libur; (2) shift tetap `shift_patterns` hari ISO itu; (3) Jam kerja global.
 * Hari tanpa shift di shift tetap = libur; semua id templat hari itu hilang → Jam kerja global; beberapa shift sehari =
 * satu rentang dari mulai paling awal sampai selesai paling akhir. Cermin `ShiftSchedule.planOn`/`patternPlan`.
 */
export function dayPlan(rules: AttendanceRules, day: string, shifts?: ShiftSchedule | null, employeeId?: string | null): DayPlan {
  const a = employeeId && shifts?.assignments ? shifts.assignments[employeeId]?.[day] : undefined;
  if (a?.kind === "shift") {
    const s = parseClockMinutes(a.start);
    const e = parseClockMinutes(a.end);
    if (s !== null && e !== null) return { off: false, start: s, end: spanEnd(s, e), source: "assignment", name: a.name };
  }
  if (a?.kind === "off") {
    return { off: true, start: startMinute(rules), end: spanEnd(startMinute(rules), endMinute(rules)), source: "assignment" };
  }
  const weekday = isoWeekday(day);
  const p = employeeId && shifts ? shifts.patterns[employeeId] : undefined;
  if (p) {
    const ids = p[String(weekday)] ?? [];
    if (ids.length === 0) return { off: true, start: startMinute(rules), end: spanEnd(startMinute(rules), endMinute(rules)), source: "pattern" };
    const byId = new Map(shifts!.templates.map((t) => [t.id, t]));
    const spans = ids.flatMap((id) => {
      const t = byId.get(id);
      const s = t ? parseClockMinutes(t.start) : null;
      const e = t ? parseClockMinutes(t.end) : null;
      return s !== null && e !== null ? [{ s, e: spanEnd(s, e) }] : [];
    });
    if (spans.length > 0) {
      return { off: false, start: Math.min(...spans.map((x) => x.s)), end: Math.max(...spans.map((x) => x.e)), source: "pattern" };
    }
  }
  const start = startMinute(rules);
  return { off: rules.off_days.includes(weekday), start, end: spanEnd(start, endMinute(rules)), source: "global" };
}

/**
 * Hari libur yang ditetapkan pemilik (api.md "Absen di luar jadwal" butir 3): jadwal `off`, libur di shift tetap, atau
 * `off_days` Jam kerja yang pernah disimpan. Libur Minggu bawaan (Jam kerja belum disimpan) → `false`. Hadir di hari
 * ini → ontime + `unscheduled: true` (tanda "Di luar jadwal").
 */
export function isOwnerOffDay(plan: DayPlan, rules: AttendanceRules): boolean {
  return plan.off && (plan.source !== "global" || rules.has_work_hours !== false);
}

/**
 * Pengingat pemilik: ada templat shift, tetapi belum ada shift tetap dan belum ada penugasan `shift` pada
 * [today−7, today+14] → "Templat shift sudah dibuat, tetapi belum ditugaskan ke karyawan." (api.md).
 */
export function shiftsUnassigned(shifts: ShiftSchedule | null | undefined, today: string): boolean {
  if (!shifts || shifts.templates.length === 0 || Object.keys(shifts.patterns).length > 0) return false;
  const from = shiftDay(today, -7);
  const to = shiftDay(today, 14);
  for (const days of Object.values(shifts.assignments ?? {})) {
    for (const [d, a] of Object.entries(days)) if (a.kind === "shift" && d >= from && d <= to) return false;
  }
  return true;
}

/** Rentang hari sebelum & sesudah tanggal yang menandai karyawan "memakai jadwal" (server `scheduleWindow`). */
const SCHEDULE_WINDOW = 7;

/**
 * Di luar jadwal (api.md "Absen di luar jadwal & konfirmasi telat"; cermin `unscheduled` di service
 * `internal/staffweb/rules.go`): karyawan memakai jadwal (punya shift tetap, atau jadwal `shift`/`off` dalam ±7 hari
 * selain `day`, atau bisnis punya ≥ 1 templat shift sah) tetapi `day` jatuh ke Jam kerja global — tanpa baris `shift`/`off`/`default` di `day` dan shift tetap
 * tidak berlaku (pola yang semua templat hari itu terhapus juga di luar jadwal). Hari tanpa shift di pola = libur,
 * bukan di luar jadwal. Jadwal ±7 hari di tepi periode ikut dibaca dari `shifts.assignments` (semua tanggal).
 */
export function isUnscheduled(day: string, shifts: ShiftSchedule | null | undefined, employeeId: string): boolean {
  const as = shifts?.assignments?.[employeeId];
  const a = as?.[day];
  if (a?.kind === "shift" || a?.kind === "off" || shifts?.defaults?.[employeeId]?.[day]) return false;
  const p = shifts?.patterns[employeeId];
  if (p) {
    const ids = p[String(isoWeekday(day))] ?? [];
    if (ids.length === 0) return false;
    const known = new Set(shifts!.templates.map((t) => t.id));
    return !ids.some((id) => known.has(id));
  }
  // Bisnis yang sudah membuat templat shift (sah) dianggap memakai jadwal, walau belum ditugaskan (2026-11-11 lanjutan).
  if ((shifts?.templates.length ?? 0) > 0) return true;
  if (!as) return false;
  for (let i = -SCHEDULE_WINDOW; i <= SCHEDULE_WINDOW; i++) {
    if (i === 0) continue;
    const k = as[shiftDay(day, i)]?.kind;
    if (k === "shift" || k === "off") return true;
  }
  return false;
}

const shiftDay = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

const hhmm = (min: number) => {
  const m = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

/**
 * Label jadwal satu karyawan untuk daftar Tim: "Libur", "Shift Malam 22:00–06:00" (jadwal tanggal itu), atau
 * "Shift 07:00–15:00" (shift tetap). `null` bila ikut Jam kerja global dan bukan hari libur.
 */
export function planLabel(plan: DayPlan): string | null {
  if (plan.off) return plan.source === "global" ? null : "Libur";
  if (plan.source === "global") return null;
  const span = `${hhmm(plan.start)}–${hhmm(plan.end)}`;
  return plan.name ? `Shift ${plan.name} ${span}` : `Shift ${span}`;
}

/**
 * Jam absen manual (menit lokal sejak tengah malam `day`, bisa ≥ 1440 = esok hari) — cermin `_inAt`/`_outAt`
 * `manual_attendance_sheet.dart`. Shift malam (selesai ≤ mulai, mis. 22:00–06:00) dengan jam masuk sebelum jam
 * selesainya = esok hari (masuk 00:30 → D+1 00:30, telat dihitung dari 22:00). Jam pulang lebih awal dari jam masuk =
 * esok hari (relatif terhadap jam masuk). Hari libur tidak digeser.
 */
export function manualClockMinutes(plan: DayPlan, inMin: number, outMin: number | null): { inAt: number; outAt: number | null } {
  const inAt = !plan.off && inMin < plan.end - 1440 ? inMin + 1440 : inMin;
  const outAt = outMin === null ? null : outMin < inAt ? outMin + 1440 : outMin;
  return { inAt, outAt };
}

/** Karyawan untuk kartu "Kehadiran hari ini": aktif & bukan pemilik. */
type StaffLite = Pick<Employee, "id" | "role" | "is_active">;

/**
 * Keterangan jam kerja kartu "Kehadiran hari ini" (cermin `_ClockCard` `attendance_today.dart`): per karyawan aktif
 * selain pemilik menurut `dayPlan` (tanpa karyawan → Jam kerja global). "Hari libur" hanya bila tidak ada yang bekerja;
 * jam sama semua → "Jam kerja HH:MM–HH:MM"; berbeda → "Jam kerja beda per shift".
 */
export function todayHoursLabel(rules: AttendanceRules, day: string, shifts: ShiftSchedule | null | undefined, employees: StaffLite[]): string {
  const staff = employees.filter((e) => e.is_active && e.role !== "owner");
  const plans = staff.length === 0 ? [dayPlan(rules, day)] : staff.map((e) => dayPlan(rules, day, shifts, e.id));
  const working = plans.filter((p) => !p.off);
  if (working.length === 0) return "Hari libur";
  const hours = new Set(working.map((p) => `${hhmm(p.start)}–${hhmm(p.end)}`));
  return hours.size > 1 ? "Jam kerja beda per shift" : `Jam kerja ${[...hours][0]}`;
}

/**
 * Absen masuk pada menit lokal `minute` hari `day`: terlambat bila lewat jam mulai efektif + toleransi; menit telat
 * dihitung dari jam mulai. Hari libur tidak pernah terlambat; toleransi `null` = telat tidak dihitung. Cermin
 * `evaluateClockIn`. `plan` bawaan = Jam kerja global. `has_work_hours: false` + Jam kerja global = tidak telat.
 */
export function evaluateClockIn(
  rules: AttendanceRules,
  day: string,
  minute: number,
  plan: DayPlan = dayPlan(rules, day),
  unscheduled = false
): { status: "ontime" | "late"; late_minutes: number } {
  // Di luar jadwal (`isUnscheduled`) → tepat waktu, tidak dihitung telat (api.md "Absen di luar jadwal").
  if (unscheduled) return { status: "ontime", late_minutes: 0 };
  // Jam kerja belum pernah disimpan → hari ikut Jam kerja global tidak dihitung telat (shift tetap dihitung).
  if (plan.off || rules.late_tolerance_min === null || (plan.source === "global" && rules.has_work_hours === false))
    return { status: "ontime", late_minutes: 0 };
  const late = minute - plan.start;
  if (late > rules.late_tolerance_min) return { status: "late", late_minutes: Math.min(late, 1440) };
  return { status: "ontime", late_minutes: 0 };
}

export type DayKind = AttendanceStatus | "off" | "upcoming";

export type Recap = {
  /** `overtime` = menit lembur disetujui bertanggal itu (tahap 2). */
  days: { day: string; kind: DayKind; row: Attendance | null; overtime?: number }[];
  late_minutes: number;
  /** Menit kerja nyata (masuk → pulang). */
  worked_minutes: number;
  /**
   * Menit kerja biasa untuk gaji per jam (api.md "Absen pulang terlupa"): dibatasi sampai jam selesai baris; baris
   * Tidak/Belum absen pulang = sampai jam selesai bila ada jadwal/Jam kerja, 0 bila tanpa.
   */
  regular_minutes: number;
  /** Lembur disetujui (Σ `minutes` `overtime_requests` approved di periode) — bukan dari jam pulang (tahap 2). */
  overtime_minutes: number;
  /** Jumlah baris Tidak absen pulang (ada absen masuk di tanggal sesudahnya). */
  missed_clock_out: number;
};

export type ClockOutState = "working" | "due" | "missed" | "done";

const EXCUSED = new Set(["permit", "sick", "leave", "absent"]);

/**
 * Jam selesai baris absen (ms) = jam selesai aturan efektif tanggal baris (shift lewat tengah malam → esok hari);
 * `null` bila hari libur atau Jam kerja belum disimpan tanpa shift. Cermin `annotate` service (`due_out_at`).
 */
export function dueOutAt(row: Pick<Attendance, "date">, plan: DayPlan, rules: AttendanceRules): number | null {
  if (plan.off || (plan.source === "global" && rules.has_work_hours === false)) return null;
  return zonedAt(row.date, plan.end);
}

/** Tanggal absen masuk terakhir karyawan (`null` bila belum pernah). */
export function latestClockInDate(rows: Attendance[], employeeId: string): string | null {
  let out: string | null = null;
  for (const r of rows) if (r.employee_id === employeeId && r.clock_in_at && (out === null || r.date > out)) out = r.date;
  return out;
}

/**
 * Keadaan absen pulang (api.md "Absen pulang terlupa"): Selesai = sudah pulang; Tidak absen pulang = belum pulang dan
 * ada absen masuk di tanggal sesudahnya; Belum absen pulang = belum pulang dan lewat jam selesai; selainnya Bekerja.
 * `null` = tanpa jam masuk atau izin/sakit/cuti/alpa. `mode: "in_only"` (absen masuk saja): sudah masuk = Selesai
 * (tidak pernah Belum/Tidak absen pulang).
 */
export function clockOutState(
  row: Pick<Attendance, "date" | "status" | "clock_in_at" | "clock_out_at">,
  due: number | null,
  latestIn: string | null,
  now = Date.now(),
  mode: AttendanceMode = "in_out"
): ClockOutState | null {
  if (!row.clock_in_at || EXCUSED.has(row.status)) return null;
  if (row.clock_out_at || mode === "in_only") return "done";
  if (latestIn !== null && latestIn > row.date) return "missed";
  if (due !== null && now >= due) return "due";
  return "working";
}

/**
 * Absen terbuka sebelum `today` yang belum ditutup dan belum ada absen masuk sesudahnya (≤ 31 hari) — cermin
 * `current` service. Untuk papan hari ini: "Belum absen pulang (kemarin)". Absen masuk saja → selalu `null`.
 */
export function openPreviousAttendance(rows: Attendance[], employeeId: string, today: string, mode: AttendanceMode = "in_out"): Attendance | null {
  if (mode === "in_only") return null;
  const min = shiftDayBack(today, 31);
  let last: Attendance | null = null;
  for (const r of rows) {
    if (r.employee_id !== employeeId || !r.clock_in_at || r.date >= today || r.date < min) continue;
    if (!last || r.date > last.date) last = r;
  }
  if (!last || last.clock_out_at || EXCUSED.has(last.status)) return null;
  const latest = latestClockInDate(rows, employeeId);
  return latest !== null && latest > last.date ? null : last;
}

const shiftDayBack = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
};

export const recapCount = (r: Recap, kind: DayKind) => r.days.filter((d) => d.kind === kind).length;
export const recapPresent = (r: Recap) => recapCount(r, "ontime") + recapCount(r, "late");

/**
 * Rekap satu karyawan untuk tiap hari di `days`. Hari tanpa catatan: libur bila hari libur mingguan, "belum tiba" bila
 * setelah hari ini / sebelum karyawan ada (`since`), hari ini belum berakhir = belum tiba, selain itu alpa. Hari libur
 * yang tetap masuk dihitung hadir. Hari di luar jadwal (`unscheduledOf`, lihat `isUnscheduled`) tanpa catatan = libur,
 * bukan alpa (keputusan pemilik 2026-11-11; juga tidak dipotong "alpa × hari"). Cermin `AttendanceRecap.compute`.
 * `attendanceMode: "in_only"` (absen masuk saja): baris tanpa pulang tidak pernah Tidak absen pulang dan dibayar
 * masuk … jam selesai setelah jam itu lewat (tanpa jam selesai = 0).
 */
export function computeRecap(
  days: string[],
  rows: Attendance[],
  rules: AttendanceRules,
  today: string,
  since: string | null,
  planOf: (day: string) => DayPlan = (day) => dayPlan(rules, day),
  unscheduledOf: (day: string) => boolean = () => false,
  opts: { now?: number; latestClockIn?: string | null; overtimeByDay?: Map<string, number>; attendanceMode?: AttendanceMode } = {}
): Recap {
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const now = opts.now ?? Date.now();
  const inOnly = opts.attendanceMode === "in_only";
  // Absen masuk saja: absen masuk sesudahnya tidak membuat baris terbuka jadi Tidak absen pulang.
  const latestIn = inOnly ? null : opts.latestClockIn !== undefined ? opts.latestClockIn : rows.reduce<string | null>((a, r) => (r.clock_in_at && (a === null || r.date > a) ? r.date : a), null);
  const out: Recap = { days: [], late_minutes: 0, worked_minutes: 0, regular_minutes: 0, overtime_minutes: 0, missed_clock_out: 0 };
  // Jam kerja belum pernah disimpan: hari ikut Jam kerja global tidak dihitung alpa & lembur (api.md "Jam kerja belum
  // pernah disimpan"); hari ber-shift tetap seperti biasa.
  const unsetGlobal = (day: string) => rules.has_work_hours === false && planOf(day).source === "global";
  for (const day of days) {
    const row = byDate.get(day) ?? null;
    if (!row) {
      let kind: DayKind;
      if (day > today || (since !== null && day < since)) kind = "upcoming";
      else if (planOf(day).off || unscheduledOf(day)) kind = "off";
      else if (day === today) kind = "upcoming";
      // Tanpa catatan & tanpa aturan dari pemilik → "belum ada catatan" (bukan alpa, tidak dipotong).
      else if (unsetGlobal(day)) kind = "upcoming";
      else kind = "absent";
      out.days.push({ day, kind, row: null });
      continue;
    }
    const status: AttendanceStatus = (["ontime", "late", "permit", "sick", "leave", "absent"] as const).includes(row.status) ? row.status : "ontime";
    out.days.push({ day, kind: status, row });
    if (status !== "ontime" && status !== "late") continue;
    if (status === "late") out.late_minutes += row.late_minutes;
    const inAt = row.clock_in_at ? Date.parse(row.clock_in_at) : NaN;
    const outAt = row.clock_out_at ? Date.parse(row.clock_out_at) : NaN;
    const due = dueOutAt(row, planOf(day), rules);
    const state = clockOutState(row, due, latestIn, now);
    if (state === "missed") out.missed_clock_out++;
    if (Number.isNaN(inAt)) continue;
    if (Number.isNaN(outAt)) {
      // Tidak/Belum absen pulang (absen masuk saja: lewat jam selesai = "due"): dibayar sampai jam selesai bila ada;
      // tanpa jam selesai = 0; tanpa lembur.
      if ((state === "missed" || state === "due") && due !== null && due > inAt) out.regular_minutes += Math.floor((due - inAt) / 60_000);
      continue;
    }
    if (outAt < inAt) continue;
    const worked = Math.floor((outAt - inAt) / 60_000);
    out.worked_minutes += worked;
    // Menit biasa: sampai jam selesai baris (pulang lebih lambat tidak menambah upah biasa); tanpa jam selesai = masuk …
    // pulang. Lembur tidak lagi dihitung dari jam pulang (tahap 2: lembur = pengajuan disetujui).
    out.regular_minutes += due !== null ? Math.max(0, Math.floor(((outAt > due ? due : outAt) - inAt) / 60_000)) : worked;
  }
  // Lembur disetujui bertanggal di periode.
  if (opts.overtimeByDay) {
    const inPeriod = new Set(days);
    for (const [d, m] of opts.overtimeByDay) if (inPeriod.has(d)) out.overtime_minutes += m;
    for (const d of out.days) {
      const m = opts.overtimeByDay.get(d.day);
      if (m) d.overtime = m;
    }
  }
  return out;
}

// ——— Gaji (payroll_calc.dart) ———

export type PayItemType = "base" | "allowance" | "overtime" | "late" | "absent";
export type PayItem = { type: PayItemType; amount: number; quantity: number; rate: number };
export type PayslipDraft = { items: PayItem[]; gross: number; deductions: number; net: number };

export const EMPTY_DRAFT: PayslipDraft = { items: [], gross: 0, deductions: 0, net: 0 };
export const isDeduction = (t: PayItemType) => t === "late" || t === "absent";
export const amountOf = (d: PayslipDraft, t: PayItemType) => d.items.filter((i) => i.type === t).reduce((a, i) => a + i.amount, 0);

/** (menit × tarif per jam) / 60, dibulatkan half-up (`perMinute`). */
export const perMinute = (minutes: number, ratePerHour: number) => Math.floor((minutes * ratePerHour + 30) / 60);

/**
 * Slip dari pengaturan gaji & rekap (fungsi murni; cermin `computePayslip`):
 * - bulanan: gaji pokok tetap; harian: upah × hari hadir; per jam: upah × menit biasa (`regular_minutes`: masuk …
 *   min(pulang, jam selesai); tanpa jam selesai = masuk … pulang).
 * - tunjangan hadir × hari hadir.
 * - lembur (tahap 2) = Σ lembur disetujui di periode × tarif lembur / 60. Per jam: tarif lembur 0 → dibayar tarif per
 *   jam biasa; harian/bulanan: tarif lembur 0 → tidak dibayar (tetap tercatat di rekap).
 * - potongan: telat × menit, alpa × hari (izin/sakit/cuti tidak dipotong).
 * - total potongan dibatasi pendapatan (gaji bersih tidak pernah negatif).
 */
export function computePayslip(c: PayrollConfig, recap: Recap): PayslipDraft {
  if (c.type === "none") return EMPTY_DRAFT;
  const present = recapPresent(recap);
  const regular = recap.regular_minutes;
  const items: PayItem[] = [
    c.type === "monthly"
      ? { type: "base", amount: c.amount, quantity: 0, rate: 0 }
      : c.type === "daily"
        ? { type: "base", amount: present * c.amount, quantity: present, rate: c.amount }
        : { type: "base", amount: perMinute(regular, c.amount), quantity: regular, rate: c.amount },
  ];
  if (c.allowance_per_day > 0 && present > 0) {
    items.push({ type: "allowance", amount: present * c.allowance_per_day, quantity: present, rate: c.allowance_per_day });
  }
  const otRate = c.overtime_per_hour > 0 ? c.overtime_per_hour : c.type === "hourly" ? c.amount : 0;
  if (otRate > 0 && recap.overtime_minutes > 0) {
    items.push({ type: "overtime", amount: perMinute(recap.overtime_minutes, otRate), quantity: recap.overtime_minutes, rate: otRate });
  }
  const gross = items.reduce((a, i) => a + i.amount, 0);
  let room = gross;
  const deduct = (type: PayItemType, quantity: number, rate: number) => {
    const amount = Math.min(quantity * rate, room);
    if (amount <= 0) return;
    room -= amount;
    items.push({ type, amount, quantity, rate });
  };
  if (c.late_per_minute > 0) deduct("late", recap.late_minutes, c.late_per_minute);
  if (c.absent_per_day > 0) deduct("absent", recapCount(recap, "absent"), c.absent_per_day);
  return { items, gross, deductions: gross - room, net: room };
}

/** Nomor slip: satu per karyawan per bulan (`GJ-202609-1A2B3C`) — `payslipNumber`. */
export function payslipNumber(periodStart: string, employeeId: string): string {
  const short = employeeId.replace(/-/g, "");
  return `GJ-${periodStart.slice(0, 4)}${periodStart.slice(5, 7)}-${short.slice(Math.max(0, short.length - 6)).toUpperCase()}`;
}

// ——— Label (app_id.arb / team_labels.dart) ———

export const ROLE_LABEL: Record<Role, string> = { owner: "Pemilik", cashier: "Kasir", kitchen: "Dapur", staff: "Karyawan (absen saja)", waiter: "Pelayan" };

/**
 * Pilihan jabatan umum (disusun klien; hanya mengisi `job_title` teks). "Lainnya" = ketik sendiri.
 * "Pelayan" bukan jabatan lagi — sudah jadi peran `waiter`; jabatan lama tetap tersimpan apa adanya.
 */
export const JOB_TITLE_PRESETS = ["CS", "Barista", "Kurir", "Admin", "Kebersihan", "Keamanan"] as const;
export const JOB_TITLE_MAX = 40;

/** `job_title` → string ter-trim atau `null` (kosong/spasi = null, cermin server). */
export function normalizeJobTitle(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t : null;
}

/** "Kasir · Barista" — peran + jabatan (bila ada) untuk daftar. */
export const roleLine = (e: Pick<Employee, "role" | "job_title">): string => (e.job_title ? `${ROLE_LABEL[e.role]} · ${e.job_title}` : ROLE_LABEL[e.role]);
export const ACCESS_LABEL: Record<PersonalAccess, string> = {
  none: "Tidak bisa login",
  staff_space: "Ruang Karyawan",
  full: "Sesuai tugas",
};
export const ACCESS_HINT: Record<PersonalAccess, string> = {
  none: "Karyawan hanya memakai PIN di perangkat toko. Sesi di HP pribadinya dihentikan.",
  staff_space: "Dari HP pribadi hanya absen, riwayat absen, slip gaji, dan pengajuan izin miliknya.",
  full: "Dari HP pribadi bisa bekerja sesuai tugasnya (kasir/dapur/pelayan) di outlet yang dipilih.",
};

/** Keadaan akun HP pribadi karyawan (untuk daftar & lembar ubah). */
export type AccountState = "owner" | "disabled" | "bound" | "active" | "invited" | "none";
export function accountState(e: Employee, now = Date.now()): AccountState {
  if (e.role === "owner") return "owner";
  if (e.personal_access === "none") return "disabled";
  if (e.bound_device_id) return "bound";
  const invited = !!e.invite_expires_at && Date.parse(e.invite_expires_at) > now;
  if (invited) return "invited";
  return e.has_password ? "active" : "none";
}
export const ACCOUNT_LABEL: Record<AccountState, string> = {
  owner: "Pemilik",
  disabled: "Tidak bisa login",
  bound: "Terhubung ke HP",
  active: "Akun dibuat",
  invited: "Undangan terkirim",
  none: "Belum diundang",
};

export const ROLE_HINT: Record<Role, string> = {
  owner: "Pemilik: semua menu, termasuk produk, laporan, tim, dan pengaturan.",
  cashier: "Kasir: transaksi, pesanan, riwayat, pelanggan, dan absen.",
  kitchen: "Dapur: layar dapur dan pesanan.",
  waiter: "Mencatat pesanan meja & mengirim ke dapur. Tidak menerima pembayaran.",
  staff: "Karyawan (absen saja): tanpa akses kasir. Absen, slip gaji, dan pengajuan dari HP pribadi (Ruang Karyawan), atau absen dengan PIN di perangkat toko lewat Tim › Absen.",
};
/**
 * Catatan peran Pelayan (urutan rilis, docs/api.md "Peran Pelayan"): aplikasi lama membuka peran tak dikenal sebagai
 * Kasir (bisa menerima pembayaran) — pemilik memperbarui semua perangkat dulu.
 */
export const WAITER_APP_NOTE = "Peran Pelayan butuh aplikasi versi terbaru di semua perangkat. Perbarui aplikasi di semua tablet/HP toko dulu — aplikasi lama membukanya sebagai Kasir.";
export const PAY_TYPE_LABEL: Record<PayType, string> = { monthly: "Bulanan", daily: "Harian", hourly: "Per jam", none: "Tidak digaji" };
export const PAY_TYPE_HINT: Record<PayType, string> = {
  monthly: "Gaji tetap per bulan; alpa bisa dipotong.",
  daily: "Dibayar per hari hadir (tepat waktu atau terlambat).",
  hourly: "Dibayar per jam dari absen masuk sampai pulang.",
  none: "Tidak ikut perhitungan gaji (mis. pemilik).",
};
export const PAY_AMOUNT_LABEL: Record<Exclude<PayType, "none">, string> = {
  monthly: "Gaji per bulan",
  daily: "Upah per hari hadir",
  hourly: "Upah per jam kerja",
};
export const STATUS_LABEL: Record<DayKind, string> = {
  ontime: "Tepat waktu",
  late: "Terlambat",
  permit: "Izin",
  sick: "Sakit",
  leave: "Cuti",
  absent: "Alpa",
  off: "Libur",
  upcoming: "",
};
export const DAY_LETTER: Record<DayKind, string> = { ontime: "H", late: "T", permit: "I", sick: "S", leave: "C", absent: "A", off: "L", upcoming: "" };
export const SLIP_STATUS_LABEL: Record<SlipStatus, string> = { paid: "Dibayar", issued: "Terbit", draft: "Belum terbit" };

/** Rupiah gaya app (`formatRupiah` di money.dart: "Rp 150.000") — dipakai di label baris slip yang tersimpan. */
export function appRupiah(n: number): string {
  return `${n < 0 ? "-" : ""}Rp ${Math.abs(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

/** "1 j 30 mnt" / "45 mnt" — `durationLabel` (fungsi bersama `src/lib/duration.ts`). */
export { durationLabel };

/** Ringkasan satu baris: "Harian · Rp 150.000/hari" — `payrollSummary`. */
export function payrollSummary(c: PayrollConfig): string {
  if (c.type === "monthly") return `Bulanan · ${appRupiah(c.amount)}/bulan`;
  if (c.type === "daily") return `Harian · ${appRupiah(c.amount)}/hari`;
  if (c.type === "hourly") return `Per jam · ${appRupiah(c.amount)}/jam`;
  return PAY_TYPE_LABEL.none;
}

/** Label baris slip dari komponen hitungan — `payItemLabel`. */
export function payItemLabel(item: PayItem, type: PayType): string {
  switch (item.type) {
    case "base":
      if (type === "monthly") return "Gaji pokok (bulanan)";
      if (type === "daily") return `Upah harian · ${item.quantity} hari × ${appRupiah(item.rate)}`;
      return `Upah per jam · ${durationLabel(item.quantity)} × ${appRupiah(item.rate)}`;
    case "allowance":
      return `Tunjangan hadir · ${item.quantity} hari`;
    case "overtime":
      return `Lembur · ${durationLabel(item.quantity)} × ${appRupiah(item.rate)}/jam`;
    case "late":
      return `Terlambat · ${durationLabel(item.quantity)}`;
    case "absent":
      return `Alpa · ${item.quantity} hari`;
  }
}

export function payslipLinesOf(draft: PayslipDraft, type: PayType): PayslipLine[] {
  return draft.items.map((i) => ({ label: payItemLabel(i, type), kind: isDeduction(i.type) ? "deduction" : "earning", amount: i.amount }));
}

/** Fakta rekap untuk lencana ("Hadir 20 hari", "Terlambat 2× · 35 mnt", …); fakta bernilai 0 disembunyikan kecuali Hadir. */
export function recapFacts(r: Recap): [string, string][] {
  const all: [string, string][] = [
    ["Hadir", `${recapPresent(r)} hari`],
    ["Terlambat", `${recapCount(r, "late")}× · ${durationLabel(r.late_minutes)}`],
    ["Izin", `${recapCount(r, "permit")}`],
    ["Sakit", `${recapCount(r, "sick")}`],
    ["Cuti", `${recapCount(r, "leave")}`],
    ["Alpa", `${recapCount(r, "absent")}`],
    ["Tidak absen pulang", `${r.missed_clock_out}`],
    ["Libur", `${recapCount(r, "off")}`],
  ];
  return all.filter((f, i) => i === 0 || !f[1].startsWith("0"));
}

// ——— Validasi (validators.dart / pin_setup_dialog.dart) ———

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const isEmail = (v: string) => EMAIL.test(v.trim());

/** `0812…`, `62812…`, `+62812…`, `812…` → `+62…`; null bila tidak sah — `PhoneNumber.tryParse`. */
export function normalizePhone(input: string): string | null {
  let d = input.replace(/[\s\-().]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (!/^\d+$/.test(d)) return null;
  if (d.startsWith("62")) d = d.slice(2);
  else if (d.startsWith("0")) d = d.slice(1);
  if (d.startsWith("0")) return null;
  if (!/^8\d{7,12}$/.test(d)) return null;
  return `+62${d}`;
}

/** PIN mudah ditebak: semua angka sama atau berurutan naik/turun — `_isTrivial`. */
export function isTrivialPin(pin: string): boolean {
  const d = [...pin].map((c) => c.charCodeAt(0));
  const same = d.every((c) => c === d[0]);
  let up = true;
  let down = true;
  for (let i = 1; i < d.length; i++) {
    up &&= d[i] === d[i - 1] + 1;
    down &&= d[i] === d[i - 1] - 1;
  }
  return same || up || down;
}

export const isPinFormat = (pin: string) => /^\d{6}$/.test(pin);

// ——— Id deterministik (UUID v5, namespace URL — sama dengan app) ———

const NS_URL = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";

async function uuidV5(name: string, namespace = NS_URL): Promise<string> {
  const ns = namespace.replace(/-/g, "").match(/../g)!.map((h) => parseInt(h, 16));
  const bytes = new Uint8Array([...ns, ...new TextEncoder().encode(name)]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)).slice(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Id baris kehadiran yang sama di semua perangkat — `attendanceIdFor`. */
export const attendanceIdFor = (businessId: string, employeeId: string, date: string) =>
  uuidV5(`sissi-attendance:${businessId}:${employeeId}:${date}`);

/** Id jadwal shift satu karyawan pada satu tanggal — `shiftAssignmentIdFor` app. */
export const shiftAssignmentIdFor = (businessId: string, employeeId: string, date: string) =>
  uuidV5(`sissi-shift-assignment:${businessId}:${employeeId}:${date}`);

/** Id slip: satu per karyawan per periode — `issuePayslip`. */
export const payslipIdFor = (businessId: string, employeeId: string, from: string, to: string) =>
  uuidV5(`sissi-payslip:${businessId}:${employeeId}:${from}:${to}`);

// ——— Simpan (POST /owner/changes) ———

export type TeamOutcome =
  | { status: "applied"; record: SyncRecord | null }
  | { status: "conflict"; record: SyncRecord | null; message: string }
  | { status: "rejected"; record: SyncRecord | null; message: string; fields: Record<string, string> };

const CONFLICT = "Data ini baru diubah di perangkat lain — sudah dimuat ulang. Periksa lalu simpan lagi.";

/** Pesan server → bahasa layar app bila dikenali. */
function friendly(msg: string): string {
  if (/Email sudah terdaftar/i.test(msg)) return "Email ini sudah dipakai karyawan lain.";
  if (/Nomor HP sudah terdaftar/i.test(msg)) return "Nomor HP ini sudah dipakai karyawan lain.";
  if (/sudah terbit/i.test(msg)) return "Slip gaji ini sudah terbit dan tidak dapat diubah.";
  return msg;
}

export function outcome(r: ChangeResult | undefined): TeamOutcome {
  if (!r) return { status: "rejected", record: null, message: "Server tidak mengembalikan hasil.", fields: {} };
  if (r.status === "applied") return { status: "applied", record: r.record ?? null };
  if (r.status === "conflict") return { status: "conflict", record: r.record ?? null, message: CONFLICT };
  const fields: Record<string, string> = {};
  for (const d of r.details ?? []) if (d.field && !fields[d.field]) fields[d.field] = friendly(d.message);
  const first = Object.values(fields)[0];
  return { status: "rejected", record: r.record ?? null, message: friendly(first ?? r.message ?? "Perubahan tidak tersimpan."), fields };
}

async function pushOne(entity: WritableEntity, id: string, data: Record<string, unknown>, base?: string): Promise<TeamOutcome> {
  const [r] = await pushChanges([base ? { entity, op: "upsert", id, data, base_updated_at: base } : { entity, op: "upsert", id, data }]);
  return outcome(r);
}

export type EmployeeDraft = {
  name: string;
  role: Role;
  email: string | null;
  phone: string | null;
  is_active: boolean;
  /** Hanya dikirim bila diisi (berubah dari data tersimpan); `null` = hapus jabatan. */
  job_title?: string | null;
  /** Hanya dikirim bila diisi (berubah dari data tersimpan). */
  personal_access?: PersonalAccess;
  outlet_ids?: string[] | null;
  /** Hanya dikirim bila diisi (berubah dari data tersimpan); `null` = ikut pengaturan usaha. */
  attendance_mode?: AttendanceMode | null;
};

/**
 * Tambah (`base` null; `pin` opsional ikut dikirim sekali) atau ubah data karyawan. Hanya field form yang dikirim
 * (PIN & gaji tidak tersentuh) — `saveEmployee`.
 */
export function saveEmployee(id: string, d: EmployeeDraft, base: Employee | null, pin?: string): Promise<TeamOutcome> {
  const data: Record<string, unknown> = { name: d.name, email: d.email, phone: d.phone, role: d.role, is_active: d.is_active };
  if (d.job_title !== undefined) data.job_title = d.job_title;
  if (d.personal_access !== undefined) data.personal_access = d.personal_access;
  if (d.outlet_ids !== undefined) data.outlet_ids = d.outlet_ids;
  if (d.attendance_mode !== undefined) data.attendance_mode = d.attendance_mode;
  if (!base && pin) data.pin = pin;
  return pushOne("employees", id, data, base?.updated_at);
}

/** Lepas ikatan HP pribadi (`bound_device_id: null`) — karyawan bisa masuk lagi dari HP baru; sesi lama dicabut server. */
export function unbindDevice(e: Employee): Promise<TeamOutcome> {
  return pushOne("employees", e.id, { bound_device_id: null }, e.updated_at);
}

/** Setel/ganti PIN 6 digit (`setPin`) atau cabut (`pin: null`, `revokePin`). */
export function savePin(e: Employee, pin: string | null): Promise<TeamOutcome> {
  return pushOne("employees", e.id, { pin }, e.updated_at);
}

/** Pengaturan gaji (`savePayroll`; semua kunci, tanpa null — `toWire`). */
export function savePayroll(e: Employee, c: PayrollConfig): Promise<TeamOutcome> {
  return pushOne("employees", e.id, { payroll: { ...c } }, e.updated_at);
}

export type ManualAttendance = {
  employee_id: string;
  /** Tanggal di luar jadwal (`isUnscheduled`) dan hadir dengan jam masuk → ontime + `unscheduled: true`. */
  day_unscheduled?: boolean;
  date: string;
  status: AttendanceStatus;
  clock_in_at: string | null;
  clock_out_at: string | null;
  late_minutes: number;
  note: string;
  reason: string;
  edited_by: string;
};

/**
 * Tanda di luar jadwal & alasan telat untuk absen manual: `unscheduled` hanya untuk `ontime` — dari tanggal di luar
 * jadwal, atau dipertahankan dari baris lama yang sudah `unscheduled`; `late_reason` baris lama dipertahankan bila
 * tetap `late`, selainnya `""` (server juga memaksa begitu).
 */
export function manualFlags(
  status: AttendanceStatus,
  dayUnscheduled: boolean,
  existing: Pick<Attendance, "status" | "unscheduled" | "late_reason"> | null
): { unscheduled: boolean; late_reason: string } {
  return {
    unscheduled: status === "ontime" && (dayUnscheduled || existing?.unscheduled === true),
    late_reason: status === "late" && existing?.status === "late" ? (existing.late_reason ?? "") : "",
  };
}

/** Absen manual / koreksi (pemilik; alasan wajib) — `saveManual`. */
export async function saveManualAttendance(
  m: ManualAttendance,
  ctx: { businessId: string; outletId: string; existing: Attendance | null }
): Promise<TeamOutcome> {
  const id = ctx.existing?.id ?? (await attendanceIdFor(ctx.businessId, m.employee_id, m.date));
  const late = m.status === "late" ? m.late_minutes : 0;
  const clockOut = m.clock_in_at ? m.clock_out_at : null;
  return pushOne(
    "attendances",
    id,
    {
      source: "manual",
      outlet_id: ctx.existing?.outlet_id ?? ctx.outletId,
      employee_id: m.employee_id,
      date: m.date,
      status: m.status,
      clock_in_at: m.clock_in_at,
      clock_out_at: clockOut,
      late_minutes: late,
      ...manualFlags(m.status, !!m.day_unscheduled && !!m.clock_in_at, ctx.existing),
      note: m.note,
      edit_reason: m.reason,
      edited_by: m.edited_by,
    },
    ctx.existing?.updated_at
  );
}

/** Terbitkan slip (beku setelah ini) — `issuePayslip`. Slip draf yang sudah ada untuk periode itu ditimpa. */
export async function issuePayslip(p: {
  businessId: string;
  employeeId: string;
  start: string;
  end: string;
  lines: PayslipLine[];
  existing: Payslip | null;
}): Promise<TeamOutcome> {
  if (p.existing && p.existing.status !== "draft") {
    return { status: "rejected", record: null, message: "Slip gaji ini sudah terbit dan tidak dapat diubah.", fields: {} };
  }
  const id = p.existing?.id ?? (await payslipIdFor(p.businessId, p.employeeId, p.start, p.end));
  const gross = p.lines.filter((l) => l.kind === "earning").reduce((a, l) => a + l.amount, 0);
  const deductions = p.lines.filter((l) => l.kind === "deduction").reduce((a, l) => a + l.amount, 0);
  return pushOne(
    "payslips",
    id,
    {
      employee_id: p.employeeId,
      period_start: p.start,
      period_end: p.end,
      number: p.existing?.number ?? payslipNumber(p.start, p.employeeId),
      lines: p.lines,
      gross,
      deductions,
      net: gross - deductions,
      status: "issued",
      issued_at: new Date().toISOString(),
    },
    p.existing?.updated_at
  );
}

/** Tandai slip sudah dibayar (final) — `markPaid`. Web tidak mencatat kas keluar laci (kas = perangkat). */
export function markPayslipPaid(slip: Payslip): Promise<TeamOutcome> {
  return pushOne("payslips", slip.id, { status: "paid", paid_at: new Date().toISOString() }, slip.updated_at);
}

// ——— Baris Gaji (team_providers.dart › payrollRowsProvider) ———

export type PayrollRow = {
  employee: Employee;
  config: PayrollConfig | null;
  recap: Recap;
  draft: PayslipDraft;
  slip: Payslip | null;
  configured: boolean;
  net: number;
  /** Kehadiran berubah setelah slip terbit (hitungan ≠ slip). */
  changedAfterIssue: boolean;
};

/** Rekap satu karyawan untuk bulan `month` (`recapFor`), memakai aturan efektifnya (shift tetap > Jam kerja). */
export function recapFor(
  e: Employee,
  month: string,
  data: Pick<TeamData, "attendances" | "rules" | "shifts"> & { overtime?: OvertimeRequest[]; attendanceMode?: AttendanceMode },
  today = zonedToday()
): Recap {
  const m = monthOf(month);
  return computeRecap(
    daysBetween(m.start, m.end),
    data.attendances.filter((r) => r.employee_id === e.id && r.date >= m.start && r.date <= m.end),
    data.rules,
    today,
    zonedDay(e.created_at) || null,
    (day) => dayPlan(data.rules, day, data.shifts, e.id),
    (day) => isUnscheduled(day, data.shifts, e.id),
    {
      latestClockIn: latestClockInDate(data.attendances, e.id),
      overtimeByDay: approvedOvertimeByDay(data.overtime ?? [], e.id),
      attendanceMode: effectiveAttendanceMode(e, data.attendanceMode),
    }
  );
}

/** Baris Gaji: karyawan aktif + yang punya slip bulan itu; pemilik tanpa pengaturan gaji tidak ikut. */
export function payrollRows(data: TeamData, month: string, today = zonedToday()): PayrollRow[] {
  const m = monthOf(month);
  const slips = new Map(data.payslips.filter((s) => s.period_start === m.start && s.period_end === m.end).map((s) => [s.employee_id, s]));
  return [...data.employees]
    .sort((a, b) => a.name.localeCompare(b.name, "id-ID", { sensitivity: "base" }))
    .filter((e) => (e.is_active || slips.has(e.id)) && (e.role !== "owner" || e.payroll !== null || slips.has(e.id)))
    .map((e) => {
      const config = e.payroll;
      const recap = recapFor(e, month, data, today);
      const draft = config ? computePayslip(config, recap) : EMPTY_DRAFT;
      const slip = slips.get(e.id) ?? null;
      const configured = isPaid(config);
      return {
        employee: e,
        config,
        recap,
        draft,
        slip,
        configured,
        net: slip?.net ?? draft.net,
        changedAfterIssue: !!slip && slip.status !== "draft" && configured && (slip.net !== draft.net || slip.gross !== draft.gross),
      };
    });
}
