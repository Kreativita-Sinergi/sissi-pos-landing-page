"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CalendarDays, Check, Lock, LogIn, LogOut, MapPin, MapPinOff, RotateCw } from "lucide-react";
import { Badge, focusRing, Notice, Spinner } from "@/components/admin/ui";
import { Select } from "@/components/owner/Select";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import { missingLocation, viaLabel } from "@/lib/attendanceVia";
import { durationLabel } from "@/lib/duration";
import { newKey, staffApi, StaffApiError } from "@/lib/staff/api";
import {
  clockOffset,
  clockState,
  formatDateLong,
  formatDateShort,
  formatTime,
  nextStep,
  STATUS_LABEL,
  zonedClock,
  zonedDate,
} from "@/lib/staff/clock";
import {
  clockErrorMessage,
  detailNumber,
  detailText,
  formatDistance,
  isNetworkError,
  LATE_REASON_MAX,
  lateAsk as readLateAsk,
  lateAskText,
  type LateAsk,
  type StaffMessage,
} from "@/lib/staff/errors";
import { GEO_FAILURE_TEXT, geoPermission, locate, type GeoFailure } from "@/lib/staff/geo";
import type { ClockInput, StaffAttendance, StaffGeo, StaffToday } from "@/lib/staff/types";
import { LocationHelp } from "./LocationHelp";
import { useStaff } from "./StaffShell";

// Halaman Absen (/karyawan) — mobile-first. Jam besar = waktu server (`today.now`) yang berjalan dengan selisih dari
// jam browser, bukan jam browser mentah. Lokasi diminta hanya saat tombol ditekan; ditolak → `geo: null`.
// Idempotency-Key UUID per percobaan, dipakai ulang saat mengulang karena galat jaringan.

const OUTLET_KEY = "sissi-staff:outlet";
const REFRESH_MS = 5 * 60_000;

type Phase = "idle" | "locating" | "sending";
type Pending = { key: string; body: ClockInput; failure: GeoFailure | null };
type Feedback = { tone: "success" | StaffMessage["tone"]; title?: string; text: string; retry?: boolean };

function savedOutlet(): string | undefined {
  try {
    return localStorage.getItem(OUTLET_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function ClockView() {
  const { session } = useStaff();
  const tz = session.business.timezone;
  const outlets = session.outlets;
  const [today, setToday] = useState<StaffToday | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState<number | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const pending = useRef<Pending | null>(null);
  /** 409 OUTSIDE_AREA_CONFIRM menunggu jawaban karyawan. */
  // Izin lokasi browser diblokir → panduan membuka izin (dibaca saat halaman dibuka & setelah absen ditolak lokasi).
  const [geoBlocked, setGeoBlocked] = useState(false);
  useEffect(() => {
    let live = true;
    void geoPermission().then((p) => {
      if (live) setGeoBlocked(p === "denied");
    });
    // Tidak memantau perubahan izin: status bisa "granted" sementara halaman ini masih ditolak sampai dimuat ulang.
    return () => {
      live = false;
    };
  }, []);
  // Lokasi tidak terbaca di outlet beraturan "Boleh" → tanya dulu sebelum tercatat tanpa lokasi (2026-11-13).
  const [noGeoAsk, setNoGeoAsk] = useState<Pending | null>(null);
  const [outsideAsk, setOutsideAsk] = useState<{ p: Pending; distance: number | null; radius: number | null } | null>(null);
  /** 409 UNSCHEDULED_CONFIRM / LATE_CONFIRM menunggu jawaban (bisa menyusul OUTSIDE_AREA_CONFIRM: lokasi → jadwal). */
  const [unschedAsk, setUnschedAsk] = useState<{ p: Pending; workStart: string | null } | null>(null);
  /** 409 OFF_DAY_CONFIRM: hari libur yang ditetapkan pemilik. */
  const [offDayAsk, setOffDayAsk] = useState<Pending | null>(null);
  const [lateAsk, setLateAsk] = useState<{ p: Pending; info: LateAsk } | null>(null);
  const [lateReason, setLateReason] = useState("");
  /** Absen terbuka tanggal sebelumnya + pilih "Absen masuk sekarang": konfirmasi dulu (yang lama jadi Tidak absen pulang). */
  const [skipAsk, setSkipAsk] = useState<string | null>(null);
  const reqId = useRef(0);
  /** Outlet pilihan karyawan (undefined = bawaan server). */
  const outletRef = useRef<string | undefined>(undefined);

  const load = useCallback(
    async (outlet: string | undefined, opts: { quiet?: boolean } = {}) => {
      const id = ++reqId.current;
      if (!opts.quiet) setLoadError(null);
      try {
        const api = await staffApi();
        const t0 = Date.now();
        const t = await api.today({ outlet_id: outlet });
        const t1 = Date.now();
        if (id !== reqId.current) return;
        setOffset(clockOffset(t.now, t0, t1));
        setToday(t);
        setLoadError(null);
      } catch (err) {
        if (id !== reqId.current) return;
        if (err instanceof StaffApiError && err.status === 401) return; // StaffShell mengarahkan ke masuk.
        // Outlet tersimpan tidak lagi diizinkan → kembali ke bawaan server.
        if (err instanceof StaffApiError && err.code === "FORBIDDEN" && outlet) {
          try {
            localStorage.removeItem(OUTLET_KEY);
          } catch {}
          outletRef.current = undefined;
          return load(undefined, opts);
        }
        if (!opts.quiet) setLoadError(err);
      }
    },
    []
  );

  // Muat pertama (outlet tersimpan, bila masih termasuk outlet milik karyawan).
  useEffect(() => {
    const saved = savedOutlet();
    const initial = saved && outlets.some((o) => o.id === saved) ? saved : undefined;
    outletRef.current = initial;
    load(initial);
  }, [load, outlets]);

  // Jam berjalan: waktu server = jam browser + selisih.
  useEffect(() => {
    if (!today) return;
    const tick = () => setNow(Date.now() + offset);
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [today, offset]);

  // Segarkan berkala, saat tab kembali aktif, dan saat tanggal berganti (lewat tengah malam zona usaha).
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible" && phase === "idle") load(outletRef.current, { quiet: true });
    };
    const id = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load, phase]);
  const serverDate = now !== null ? zonedDate(now, tz) : null;
  useEffect(() => {
    if (today && serverDate && serverDate > today.date && phase === "idle") load(outletRef.current, { quiet: true });
  }, [serverDate, today, phase, load]);

  function chooseOutlet(id: string) {
    outletRef.current = id;
    setFeedback(null);
    pending.current = null;
    try {
      localStorage.setItem(OUTLET_KEY, id);
    } catch {}
    load(id);
  }

  async function send(p: Pending, autoRetry: boolean) {
    setPhase("sending");
    const api = await staffApi();
    try {
      const row = await api.clock(p.body, p.key);
      pending.current = null;
      setToday((t) => (t ? { ...t, attendance: row } : t));
      const at = formatTime(p.body.action === "in" ? row.clock_in_at : row.clock_out_at, tz);
      const late =
        p.body.action === "in" && row.status === "late"
          ? ` · terlambat ${durationLabel(row.late_minutes)}`
          : p.body.action === "in" && row.unscheduled
            ? " · di luar jadwal"
            : "";
      setFeedback({
        tone: "success",
        title: p.body.action === "in" ? `Absen masuk tercatat ${at}` : `Absen pulang tercatat ${at}`,
        text: p.failure ? `${GEO_FAILURE_TEXT[p.failure]} — tercatat tanpa lokasi${late}.` : `Lokasi ikut tercatat${late}.`,
      });
      setPhase("idle");
      load(outletRef.current, { quiet: true });
    } catch (err) {
      if (isNetworkError(err)) {
        if (autoRetry) {
          await new Promise((r) => setTimeout(r, 1500));
          return send(p, false);
        }
        // Simpan percobaan: "Coba lagi" memakai Idempotency-Key & isi yang sama (server memutar ulang hasil pertama).
        pending.current = p;
        const m = clockErrorMessage(err, { action: p.body.action, sentGeo: !!p.body.geo });
        setFeedback({ ...m, retry: true });
        setPhase("idle");
        return;
      }
      pending.current = null;
      if (err instanceof StaffApiError && err.code === "OUTSIDE_AREA_CONFIRM") {
        // Aturan "Boleh, dengan tanda": tanya dulu (cermin dialog app), kirim ulang dengan confirm_outside.
        setOutsideAsk({ p, distance: detailNumber(err, "distance_m"), radius: detailNumber(err, "radius_m") });
        setPhase("idle");
        return;
      }
      if (err instanceof StaffApiError && err.code === "UNSCHEDULED_CONFIRM") {
        setUnschedAsk({ p, workStart: detailText(err, "work_start") });
        setPhase("idle");
        return;
      }
      if (err instanceof StaffApiError && err.code === "OFF_DAY_CONFIRM") {
        setOffDayAsk(p);
        setPhase("idle");
        return;
      }
      if (err instanceof StaffApiError && err.code === "LATE_CONFIRM") {
        setLateReason("");
        setLateAsk({ p, info: readLateAsk(err) });
        setPhase("idle");
        return;
      }
      const m = clockErrorMessage(err, { action: p.body.action, sentGeo: !!p.body.geo });
      setFeedback(m);
      setPhase("idle");
      if (err instanceof StaffApiError) {
        // ALREADY_CLOCKED tidak membawa baris → muat ulang GET /staff/today.
        if (
          err.code === "ALREADY_CLOCKED" ||
          err.code === "NOT_CLOCKED_IN" || err.code === "ATTENDANCE_DAY_CLOSED" || err.code === "PRO_REQUIRED") {
          load(outletRef.current, { quiet: true });
        }
      }
    }
  }

  function confirmOutside() {
    const ask = outsideAsk;
    if (!ask) return;
    setOutsideAsk(null);
    // Body berbeda (confirm_outside) → Idempotency-Key baru (kontrak).
    const p: Pending = { key: newKey(), body: { ...ask.p.body, confirm_outside: true }, failure: ask.p.failure };
    pending.current = p;
    void send(p, true);
  }

  /** Kirim ulang body yang sama + flag konfirmasi (flag sebelumnya ikut) dengan Idempotency-Key baru (kontrak). */
  function resend(prev: Pending, extra: Partial<ClockInput>) {
    const p: Pending = { key: newKey(), body: { ...prev.body, ...extra }, failure: prev.failure };
    pending.current = p;
    void send(p, true);
  }

  function confirmUnscheduled() {
    const ask = unschedAsk;
    if (!ask) return;
    setUnschedAsk(null);
    resend(ask.p, { confirm_unscheduled: true });
  }

  function confirmOffDay() {
    const p = offDayAsk;
    if (!p) return;
    setOffDayAsk(null);
    resend(p, { confirm_off_day: true });
  }

  function confirmLate() {
    const ask = lateAsk;
    if (!ask) return;
    setLateAsk(null);
    resend(ask.p, { confirm_late: true, late_reason: lateReason.trim().slice(0, LATE_REASON_MAX) });
  }

  async function clock(action: "in" | "out") {
    if (!today || !today.outlet_id || phase !== "idle") return;
    const outletId = today.outlet_id;
    setFeedback(null);
    // Percobaan sebelumnya gagal jaringan → ulangi dengan Idempotency-Key & isi yang sama (bisa saja sudah tercatat).
    const prev = pending.current;
    if (prev && prev.body.action === action && prev.body.outlet_id === today.outlet_id) return send(prev, false);
    setPhase("locating");
    const loc = await locate();
    if (loc.failure === "denied") setGeoBlocked(true);
    else if (!loc.failure) setGeoBlocked(false);
    const p: Pending = { key: newKey(), body: { outlet_id: outletId, action, geo: loc.geo }, failure: loc.failure };
    const g = today.geo;
    if (loc.failure && g.enabled && g.has_location && g.outside === "flag") {
      setNoGeoAsk(p);
      setPhase("idle");
      return;
    }
    pending.current = p;
    await send(p, true);
  }

  function retry() {
    const p = pending.current;
    if (!p || phase !== "idle") return;
    setFeedback(null);
    send(p, false);
  }

  if (!today) {
    return loadError ? (
      <Notice tone="danger" role="alert" title="Gagal memuat absen hari ini">
        <p>{clockErrorMessage(loadError, { action: "in", sentGeo: false }).text}</p>
        <button type="button" onClick={() => load(outletRef.current)} className={`mt-2 font-semibold underline underline-offset-2 ${focusRing}`}>
          Coba lagi
        </button>
      </Notice>
    ) : (
      <ClockSkeleton />
    );
  }

  const locked = today.locked || session.locked;
  // Absen masuk saja (api.md "Absen masuk saja"): data hari ini lebih baru dari sesi.
  const inOnly = (today.attendance_mode ?? session.user.attendance_mode) === "in_only";
  const step = nextStep({ ...today, attendance_mode: inOnly ? "in_only" : "in_out" });
  const a = today.attendance;
  const clockNow = now !== null ? zonedClock(now, tz) : null;
  const first = session.user.name.split(/\s+/)[0];
  const busy = phase !== "idle";
  const outletName = outlets.find((o) => o.id === today.outlet_id)?.name;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <p className="text-[14px] text-text-body">{greeting(clockNow?.hm)},</p>
          <h1 className="text-[22px] leading-tight font-bold tracking-tight break-words text-text-heading">{first}</h1>
        </div>
        {outlets.length > 1 ? (
          <div className="w-full min-[420px]:w-auto">
            <label htmlFor="outlet" className="mb-1 inline-block text-[12.5px] font-semibold text-text-heading">
              Outlet
            </label>
            <Select
              id="outlet"
              value={today.outlet_id ?? ""}
              onChange={(v) => chooseOutlet(v)}
              disabled={busy}
              className="min-h-11 font-semibold min-[420px]:w-[230px]"
              options={outlets.map((o) => ({ value: o.id, label: o.name }))}
            />
          </div>
        ) : (
          outletName && (
            <p className="inline-flex max-w-full items-center gap-1.5 text-[13.5px] font-semibold text-text-body">
              <MapPin size={15} aria-hidden className="shrink-0 text-brand-primary" />
              <span className="truncate">{outletName}</span>
            </p>
          )
        )}
      </div>

      {/* Jam & jadwal */}
      <section aria-labelledby="jam-title" className="overflow-hidden rounded-[18px] border border-border-subtle bg-white">
        <h2 id="jam-title" className="sr-only">
          Jam sekarang dan jadwal
        </h2>
        <div className="px-5 pt-5 pb-4 text-center">
          <p className="text-[13.5px] font-semibold text-text-body">{formatDateLong(today.date)}</p>
          <p className="mt-1 leading-none font-bold tracking-[-0.04em] text-text-heading tabular-nums" aria-label={clockNow ? `Pukul ${clockNow.hm}` : undefined}>
            <span className="text-[clamp(52px,17vw,76px)]">{clockNow?.hm ?? "--:--"}</span>
            <span aria-hidden className="ml-1 align-top text-[clamp(18px,5vw,24px)] text-text-muted">
              {clockNow?.s ?? "--"}
            </span>
          </p>
          <p className="mt-2 text-[12px] text-text-muted">Waktu server · {tzLabel(tz)}</p>
        </div>
        <dl className="grid grid-cols-2 border-t border-border-subtle bg-bg-muted/60 text-center">
          {today.rules.off_day ? (
            <div className="col-span-2 px-3 py-3">
              <dt className="text-[12px] text-text-muted">Jadwal</dt>
              <dd className="text-[15px] font-semibold text-text-heading">Hari libur</dd>
            </div>
          ) : !today.rules.shift && today.rules.work_hours_set === false ? (
            // Jam kerja bawaan 08:00 bukan pilihan pemilik → jangan tampilkan sebagai jadwal.
            <div className="col-span-2 px-3 py-3">
              <dt className="text-[12px] text-text-muted">Jadwal</dt>
              <dd className="text-[15px] font-semibold text-text-heading">Jam kerja belum diatur pemilik</dd>
              <dd className="mt-0.5 text-[12.5px] text-text-muted">Absen tetap tercatat, tidak dihitung telat.</dd>
            </div>
          ) : today.rules.unscheduled ? (
            // Di luar jadwal: jangan tampilkan Jam kerja global seolah-olah shift (kontrak 2026-11-11).
            <div className="col-span-2 px-3 py-3">
              <dt className="text-[12px] text-text-muted">Jadwal</dt>
              <dd className="text-[15px] font-semibold text-text-heading">Tidak ada shift hari ini</dd>
              <dd className="mt-0.5 text-[12.5px] text-text-muted">Bila tetap masuk, absen tercatat &ldquo;di luar jadwal&rdquo;.</dd>
            </div>
          ) : (
            <>
              {today.rules.shift ? (
                <div className="col-span-2 border-b border-border-subtle px-3 py-2">
                  <dt className="sr-only">Shift</dt>
                  <dd className="text-[13px] font-semibold text-text-heading">Shift {today.rules.shift.name}</dd>
                </div>
              ) : null}
              <div className={inOnly ? "col-span-2 px-3 py-3" : "border-r border-border-subtle px-3 py-3"}>
                <dt className="text-[12px] text-text-muted">Jadwal masuk</dt>
                <dd className="text-[17px] font-semibold text-text-heading tabular-nums">{today.rules.work_start}</dd>
              </div>
              {!inOnly && (
                <div className="px-3 py-3">
                  <dt className="text-[12px] text-text-muted">Jadwal pulang</dt>
                  <dd className="text-[17px] font-semibold text-text-heading tabular-nums">{today.rules.work_end}</dd>
                </div>
              )}
            </>
          )}
        </dl>
        {!today.rules.off_day &&
          !today.rules.unscheduled &&
          !(!today.rules.shift && today.rules.work_hours_set === false) &&
          today.rules.late_tolerance_min !== 0 && (
          <p className="border-t border-border-subtle px-4 py-2 text-center text-[12.5px] text-text-muted">
            {today.rules.late_tolerance_min === null ? "Telat tidak dihitung" : `Toleransi terlambat ${today.rules.late_tolerance_min} menit`}
          </p>
        )}
      </section>

      {/* Status hari ini */}
      <section aria-labelledby="status-title" className="rounded-[18px] border border-border-subtle bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-5 py-3">
          <h2 id="status-title" className="text-[15px] font-semibold text-text-heading">
            {step.kind === "out" && step.carried && a ? `Absen ${formatDateLong(a.date)}` : "Status hari ini"}
          </h2>
          {/* Keadaan selalu tampil (Belum absen / Sedang bekerja / Selesai) + lencana telat di sampingnya. */}
          <span className="flex flex-wrap items-center justify-end gap-1">
            <StatusBadge row={a} step={step.kind} now={now ?? Date.now()} inOnly={inOnly} />
            {a?.status === "late" && a.late_minutes > 0 && step.kind !== "closed" && <Badge tone="warning">Telat {durationLabel(a.late_minutes)}</Badge>}
          </span>
        </div>
        <ul className="divide-y divide-border-subtle">
          <ClockLine
            label="Masuk"
            at={a?.clock_in_at ?? null}
            tz={tz}
            source={a?.source}
            via={a?.clock_in_via ?? null}
            geo={a?.clock_in_geo ?? null}
            unscheduled={!!a?.unscheduled}
          />
          {inOnly ? (
            <li className="px-5 py-3 text-[13px] text-text-muted">Cukup absen masuk — tidak perlu absen pulang.</li>
          ) : (
            <ClockLine label="Pulang" at={a?.clock_out_at ?? null} tz={tz} source={a?.source} via={a?.clock_out_via ?? null} geo={a?.clock_out_geo ?? null} />
          )}
        </ul>
        {a && a.outlet_id !== today.outlet_id && a.outlet_name && (
          <p className="border-t border-border-subtle px-5 py-2.5 text-[12.5px] text-text-muted">Tercatat di {a.outlet_name}.</p>
        )}
        {a?.status === "late" && a.late_reason && (
          <p className="border-t border-border-subtle px-5 py-2.5 text-[13px] break-words text-text-body">Alasan telat: {a.late_reason}</p>
        )}
        {a?.note && <p className="border-t border-border-subtle px-5 py-2.5 text-[13px] text-text-body">Catatan: {a.note}</p>}
      </section>

      {/* Aksi */}
      <div aria-live="polite" className="flex flex-col gap-3">
        {feedback && (
          <Notice
            tone={feedback.tone === "success" ? "success" : feedback.tone}
            role={feedback.tone === "success" ? "status" : "alert"}
            icon={feedback.tone === "success" ? <Check size={18} aria-hidden /> : undefined}
            title={feedback.title}
          >
            <p>{feedback.text}</p>
            {feedback.retry && (
              <button type="button" onClick={retry} className={`mt-2 inline-flex min-h-9 items-center gap-1.5 font-semibold underline underline-offset-2 ${focusRing}`}>
                <RotateCw size={15} aria-hidden /> Coba lagi
              </button>
            )}
          </Notice>
        )}
      </div>

      {locked ? (
        <section className="rounded-[18px] border border-warning/25 bg-warning-tint px-5 py-4 text-warning" aria-labelledby="locked-title">
          <p id="locked-title" className="flex items-center gap-2 text-[15px] font-semibold">
            <Lock size={17} aria-hidden /> Fitur ini butuh Sissi Pro — hubungi pemilik
          </p>
          <p className="mt-1 text-[13.5px] leading-relaxed">Absen dari website aktif lagi setelah pemilik usaha berlangganan Sissi Pro. Riwayat tetap bisa dilihat.</p>
          <button type="button" disabled className="mt-3 inline-flex min-h-14 w-full cursor-not-allowed items-center justify-center gap-2 rounded-[14px] bg-border-subtle text-[17px] font-bold text-text-muted">
            <Lock size={18} aria-hidden /> Absen tidak tersedia
          </button>
        </section>
      ) : !today.outlet_id ? (
        <Notice tone="warning" role="status" title="Belum terdaftar di outlet">
          <p>Akunmu belum ditempatkan di outlet aktif mana pun. Minta pemilik mengatur outlet untukmu di menu Tim.</p>
        </Notice>
      ) : step.kind === "closed" ? (
        <Notice tone="info" title={`Hari ini tercatat ${(STATUS_LABEL[step.status] ?? step.status).toLowerCase()}`}>
          <p>Absen masuk/pulang ditutup untuk hari ini. Hubungi pemilik bila keliru.</p>
        </Notice>
      ) : step.kind === "done" ? (
        <div className="flex items-center gap-3 rounded-[18px] border border-success/25 bg-success-tint px-5 py-4 text-success">
          <Check size={22} aria-hidden className="shrink-0" />
          <div>
            <p className="text-[15px] font-semibold">Absen hari ini selesai</p>
            <p className="text-[13.5px]">Terima kasih, sampai jumpa besok.</p>
          </div>
        </div>
      ) : (
        <div>
          {geoBlocked && today.geo.enabled && (
            <div className="mb-3">
              <LocationHelp required={today.geo.outside === "reject"} />
            </div>
          )}
          <button
            type="button"
            onClick={() => clock(step.kind)}
            disabled={busy}
            aria-describedby="geo-hint"
            className={`inline-flex min-h-16 w-full items-center justify-center gap-2.5 rounded-[16px] px-5 text-[19px] font-bold text-white transition-colors disabled:cursor-wait disabled:opacity-70 ${
              step.kind === "in" ? "bg-brand-deep shadow-[0_8px_20px_-10px_rgba(190,88,35,0.6)] hover:bg-brand-deeper" : "bg-brand-dark hover:bg-black"
            } ${focusRing}`}
          >
            {busy ? <Spinner size={20} /> : step.kind === "in" ? <LogIn size={22} aria-hidden /> : <LogOut size={22} aria-hidden />}
            {phase === "locating"
              ? "Mencari lokasi…"
              : phase === "sending"
                ? "Mengirim…"
                : step.kind === "in"
                  ? "Absen Masuk"
                  : step.carried && a
                    ? `Absen pulang (shift ${formatDateShort(a.date)})`
                    : "Absen Pulang"}
          </button>
          {step.kind === "out" && step.carried && a && today.can_clock_in !== false && (
            // Absen sebelumnya masih terbuka tidak menghalangi masuk hari ini; yang lama lalu menjadi Tidak absen pulang.
            <button
              type="button"
              onClick={() => setSkipAsk(a.date)}
              disabled={busy}
              className={`mt-2 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-[14px] border border-border-subtle bg-white px-4 text-[15px] font-semibold text-text-heading hover:border-border-active disabled:opacity-60 ${focusRing}`}
            >
              <LogIn size={18} aria-hidden /> Absen masuk sekarang
            </button>
          )}
          <p id="geo-hint" className="mt-2.5 flex items-start gap-1.5 text-[12.5px] leading-relaxed text-text-muted">
            {today.geo.enabled && today.geo.outside === "reject" ? (
              <>
                <MapPin size={14} aria-hidden className="mt-0.5 shrink-0 text-brand-primary" />
                Outlet ini hanya menerima absen di lokasi (radius {today.geo.radius_m}{"\u00a0"}m). Izinkan akses lokasi saat browser meminta.
              </>
            ) : (
              <>
                <MapPin size={14} aria-hidden className="mt-0.5 shrink-0" />
                Browser akan meminta lokasi; lokasi ikut dicatat untuk pemilik bila kamu izinkan.
              </>
            )}
          </p>
        </div>
      )}

      <Link href="/karyawan/riwayat" className={`inline-flex min-h-11 items-center gap-2 self-start rounded-[10px] text-[14px] font-semibold text-brand-ink hover:underline ${focusRing}`}>
        <CalendarDays size={16} aria-hidden /> Lihat riwayat kehadiran
      </Link>

      <ConfirmDialog
        open={!!noGeoAsk}
        title="Lokasi tidak terbaca"
        confirmLabel={noGeoAsk?.body.action === "out" ? "Tetap absen pulang" : "Tetap absen masuk"}
        cancelLabel={noGeoAsk?.failure === "denied" ? "Izinkan lokasi dulu" : "Coba lagi nanti"}
        onConfirm={() => {
          const p = noGeoAsk;
          setNoGeoAsk(null);
          if (!p) return;
          pending.current = p;
          void send(p, true);
        }}
        onClose={() => {
          if (noGeoAsk?.failure === "denied") setGeoBlocked(true);
          setNoGeoAsk(null);
        }}
      >
        <p>
          {noGeoAsk?.failure ? `${GEO_FAILURE_TEXT[noGeoAsk.failure]}.` : ""} Absen akan dicatat{" "}
          <span className="font-semibold text-text-heading">tanpa lokasi</span> dan pemilik bisa melihat tandanya. Tetap absen?
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={!!outsideAsk}
        title="Kamu di luar area outlet"
        confirmLabel={outsideAsk?.p.body.action === "out" ? "Tetap absen pulang" : "Tetap absen masuk"}
        onConfirm={confirmOutside}
        onClose={() => setOutsideAsk(null)}
      >
        <p>
          {outsideAsk?.distance != null ? `Lokasimu sekitar ${formatDistance(outsideAsk.distance)} dari ` : "Lokasimu di luar area "}
          <span className="font-semibold text-text-heading">{outletName ?? "outlet"}</span>
          {outsideAsk?.radius != null ? ` (batas ${outsideAsk.radius}\u00a0m).` : "."} Tetap absen?
        </p>
        <p className="mt-2">Absen tercatat dengan tanda &ldquo;di luar area&rdquo; dan pemilik bisa melihatnya.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={!!unschedAsk}
        title="Tidak ada shift hari ini"
        confirmLabel="Tetap catat masuk"
        onConfirm={confirmUnscheduled}
        onClose={() => setUnschedAsk(null)}
      >
        <p>Kamu tidak punya shift hari ini. Tetap catat masuk kerja?</p>
        <p className="mt-2">
          Absen tercatat dengan tanda &ldquo;di luar jadwal&rdquo;
          {unschedAsk?.workStart ? ` memakai jam kerja umum (mulai ${unschedAsk.workStart}), tidak dihitung telat` : ", tidak dihitung telat"}. Pemilik bisa
          melihatnya.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={!!skipAsk}
        title="Absen masuk sekarang?"
        confirmLabel="Absen masuk sekarang"
        onConfirm={() => {
          setSkipAsk(null);
          void clock("in");
        }}
        onClose={() => setSkipAsk(null)}
      >
        <p>Absen {skipAsk ? formatDateLong(skipAsk) : ""} akan tercatat tidak absen pulang.</p>
        <p className="mt-2">Hanya pemilik yang bisa mengoreksinya nanti.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={!!offDayAsk}
        title="Hari ini jadwalmu libur"
        confirmLabel="Tetap catat masuk"
        onConfirm={confirmOffDay}
        onClose={() => setOffDayAsk(null)}
      >
        <p>Hari ini jadwalmu libur. Tetap catat masuk kerja?</p>
        <p className="mt-2">Absen tercatat dengan tanda &ldquo;di luar jadwal&rdquo;, tidak dihitung telat. Pemilik bisa melihatnya.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={!!lateAsk}
        title="Kamu terlambat"
        confirmLabel="Catat absen masuk"
        onConfirm={confirmLate}
        onClose={() => setLateAsk(null)}
      >
        <p>{lateAsk ? lateAskText(lateAsk.info) : ""}</p>
        <label htmlFor="late-reason" className="mt-3 mb-1 block text-[13px] font-semibold text-text-heading">
          Alasan telat <span className="font-normal text-text-muted">(opsional)</span>
        </label>
        <textarea
          id="late-reason"
          value={lateReason}
          onChange={(e) => setLateReason(e.target.value.slice(0, LATE_REASON_MAX))}
          maxLength={LATE_REASON_MAX}
          rows={3}
          aria-describedby="late-reason-count"
          placeholder="Mis. ban bocor di jalan"
          className={`w-full resize-none rounded-[10px] border border-border-subtle bg-white px-3 py-2 text-[14px] text-text-heading placeholder:text-text-muted hover:border-border-active ${focusRing}`}
        />
        <p id="late-reason-count" className="mt-1 text-right text-[12px] text-text-muted tabular-nums">
          {lateReason.length}/{LATE_REASON_MAX}
        </p>
        <p className="mt-1">Pemilik melihat alasanmu bersama catatan telat.</p>
      </ConfirmDialog>
    </div>
  );
}

function greeting(hm: string | undefined): string {
  const h = hm ? Number(hm.slice(0, 2)) : 12;
  if (h < 11) return "Selamat pagi";
  if (h < 15) return "Selamat siang";
  if (h < 18) return "Selamat sore";
  return "Selamat malam";
}

function tzLabel(tz: string): string {
  if (tz === "Asia/Jakarta") return "WIB";
  if (tz === "Asia/Makassar") return "WITA";
  if (tz === "Asia/Jayapura") return "WIT";
  return tz;
}

function StatusBadge({ row, step, now, inOnly }: { row: StaffAttendance | null; step: string; now: number; inOnly: boolean }) {
  if (step === "closed" && row) return <Badge tone="brand">{STATUS_LABEL[row.status] ?? row.status}</Badge>;
  const state = clockState(row, now, inOnly ? "in_only" : undefined);
  if (state === null) return <Badge>Belum absen</Badge>;
  if (state === "done") return inOnly ? <Badge tone="success">Hadir</Badge> : <Badge>Selesai</Badge>;
  if (state === "missed") return <Badge tone="danger">Tidak absen pulang</Badge>;
  if (state === "due") return <Badge tone="warning">Belum absen pulang</Badge>;
  return <Badge tone="success">Sedang bekerja</Badge>;
}

function ClockLine({
  label,
  at,
  tz,
  source,
  via,
  geo,
  unscheduled = false,
}: {
  label: string;
  at: string | null;
  tz: string;
  source: string | undefined;
  via: string | null;
  geo: StaffGeo | null;
  unscheduled?: boolean;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3">
      <span className="w-14 shrink-0 text-[13px] font-semibold text-text-muted">{label}</span>
      <span className="text-[20px] font-bold text-text-heading tabular-nums">{formatTime(at, tz)}</span>
      {at && (
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1.5">
          {unscheduled && <Badge tone="neutral">Di luar jadwal</Badge>}
          {source && <Badge>{viaLabel(source, via)}</Badge>}
          {source && missingLocation(source, via, geo) && (
            <Badge tone="warning">
              <MapPinOff size={12} aria-hidden /> tanpa lokasi
            </Badge>
          )}
          {geo?.outside_area && (
            <Badge tone="danger">{geo.distance_m !== null ? `di luar area · ${formatDistance(geo.distance_m)}` : "di luar area"}</Badge>
          )}
        </span>
      )}
    </li>
  );
}

function ClockSkeleton() {
  return (
    <div role="status" aria-label="Memuat absen hari ini" className="flex animate-pulse flex-col gap-4">
      <div className="h-12 w-40 rounded bg-border-subtle" />
      <div className="h-[220px] rounded-[18px] border border-border-subtle bg-white" />
      <div className="h-[120px] rounded-[18px] border border-border-subtle bg-white" />
      <div className="h-16 rounded-[16px] bg-border-subtle" />
    </div>
  );
}
