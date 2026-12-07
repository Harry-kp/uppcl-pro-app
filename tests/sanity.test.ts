// Basic sanity for the pure logic. Run: bun test
import { describe, expect, mock, test } from "bun:test";

// expo-secure-store is a native module; the dev scenarios read it at import time.
const store = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  deleteItemAsync: async (k: string) => void store.delete(k),
}));

mock.module("react-native", () => ({ Linking: { openURL: async () => {} }, Platform: { OS: "android", Version: 28 } }));
mock.module("expo-router", () => ({ router: { push: () => {} } }));
mock.module("react-native-android-widget", () => ({ FlexWidget: () => null, TextWidget: () => null, requestWidgetUpdate: async () => {} }));
mock.module("expo-file-system", () => ({ File: class { exists = false; write() {} textSync() { return ""; } delete() {} }, Paths: { document: "" } }));

import { ProxyError, type DashboardResponse } from "@shared/api";
import { onTimeSaving, payAmountError, paymentRef, type PayBillHome } from "@shared/payment";
import { newVaultKey, openJson, rsaOaepEncrypt, sealJson, wssDecrypt, wssEncrypt } from "@shared/crypto";
import { billRebate, busiestHours, withPaymentsFeed, derivePostpaid, derivePrepaid, hourlyUnits, monthFromDaily } from "@shared/insights";
import { billingPeriod, hindiHour, kwh, parseUppclDate, pickPlural, rupees, tariffKey, tidyRemark } from "@shared/utils";
import enStrings from "../messages/en.json";
import hiStrings from "../messages/hi.json";
const { DEMO, mockFor, SCENARIOS, setScenario } = await import("../src/demo");
const { appLinkFor, isInAppUrl } = await import("../src/links");
const { cgrfNodalUrl, cgrfStatusFrom, claimFrom, cleanRemarks, complaintNoIn, latestPlannedCutPdf, mobile10, openFor, outageFromRow, parseByChild, personName, save9212Xml, sourceKind } = await import("@shared/complaints");

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}T00:00:00`;
const row = (t: string, v: number) => ({ energyImportKWH: { unit: "kWh", value: v, measureTime: t } });

function dash(p: Partial<DashboardResponse> = {}): DashboardResponse {
  return {
    site: { connectionId: "9000012345", sanctionedLoad: "3" },
    balance: { inr: 540, updated_at: null, meter_status: "ACTIVE", arrears_inr: 0, last_recharge: 1000 },
    runway: { days: 540 / 61, avg_daily_spend: 61, basis_days: 30 },
    consumption_30d: { kwh: 0, avg_daily_kwh: 6, effective_rate: null, daily: [] },
    subsidy_ytd_inr: 0, recharge_lifespans: [], recent_bills: [], recent_payments: [],
    ...p,
  } as DashboardResponse;
}

describe("utils", () => {
  test("parseUppclDate formats", () => {
    expect(parseUppclDate("30/09/2026 10:15:00 PM")).toEqual(new Date(2026, 8, 30, 22, 15, 0));
    expect(parseUppclDate("01/10/2026 12:05:00 AM")).toEqual(new Date(2026, 9, 1, 0, 5, 0));
    expect(parseUppclDate("05-SEP-2026 10:30:00")).toEqual(new Date(2026, 8, 5, 10, 30, 0));
    expect(parseUppclDate("05-09-2026")).toEqual(new Date(2026, 8, 5));
    expect(parseUppclDate("2026-09-05T00:00:00")?.getDate()).toBe(5);
    expect(parseUppclDate("not a date")).toBeNull();
    expect(parseUppclDate(null)).toBeNull();
  });

  test("rupees / kwh formatting", () => {
    expect(rupees(1234.5)).toBe("1,234.50");
    expect(rupees(100000, { decimals: 0 })).toBe("1,00,000");
    expect(rupees(5, { sign: true })).toBe("+5.00");
    expect(rupees(null)).toBe("—");
    expect(rupees("abc")).toBe("—");
    expect(kwh("3.456")).toBe("3.46");
    expect(kwh(undefined)).toBe("—");
  });

  test("billingPeriod covers the month before the bill date", () => {
    const p = billingPeriod(new Date(2026, 5, 3));
    expect(p.from).toEqual(new Date(2026, 4, 1));
    expect(p.to).toEqual(new Date(2026, 5, 1));
    expect(p.label).toBe("May 2026");
  });
});

describe("insights", () => {
  test("derivePrepaid: recharge advice and empty ETA", () => {
    const now = at(2026, 9, 20);
    const bills = [3, 2, 1].map((ago, i) => ({
      billDate: new Date(now - ago * 86400_000).toISOString(),
      dailyBill: { units_billed_daily: String(6 + i), daily_chg: String(40 + i) },
    })) as DashboardResponse["recent_bills"];
    const r = derivePrepaid(dash({ recent_bills: bills }), undefined, undefined, undefined, now);
    expect(r.todayKwh).toBe(8);
    expect(r.yestKwh).toBe(7);
    // 40 days × ₹61 − ₹540 = ₹1,900 → rounded up to ₹2,000
    expect(r.recommendedAmount).toBe(2000);
    expect(r.emptyEta?.getTime()).toBe(new Date(now + (540 / 61) * 86400_000).getTime());
    expect(r.anomaly).toBe(false);
  });

  test("derivePostpaid: month rolled over, bill not out yet → pendingBill", () => {
    const yearly = [row(iso(2026, 8, 1), 180), row(iso(2026, 9, 1), 200)];
    const inv = { bill_dt: iso(2026, 9, 2), due_dt: iso(2026, 9, 16), bill_amt: "1260", payment_dt: iso(2026, 9, 10) };
    const r = derivePostpaid(dash(), { outstandingAmount: "0", inv, yearly } as never, at(2026, 10, 1));
    expect(r.effectiveRate).toBe(7); // ₹1,260 ÷ 180 kWh (August)
    expect(r.pendingBill?.month).toEqual(new Date(2026, 8, 1));
    expect(r.pendingBill?.kwh).toBe(200);
    expect(r.pendingBill?.amount).toBe(1400);
    expect(r.pendingBill?.vsLast).toBe(11);
    expect(r.billPaid).toBe(true);
  });

  test("derivePostpaid: September's bill not out after the 10th → billLate (never without an invoice)", () => {
    const inv = { bill_dt: iso(2026, 9, 2), due_dt: iso(2026, 9, 16), bill_amt: "1260", payment_dt: iso(2026, 9, 10) };
    const late = (i: object | undefined, day: number) => derivePostpaid(dash(), { outstandingAmount: "0", inv: i } as never, at(2026, 10, day)).billLate;
    expect(late(inv, 10)).toBe(false); // UPPCL has until the 10th
    expect(late(inv, 11)).toBe(true);
    expect(late({ ...inv, bill_dt: iso(2026, 10, 3) }, 11)).toBe(false); // September's bill came
    expect(late(undefined, 25)).toBe(false); // bill history down proves nothing
  });

  test("derivePostpaid: no invoice (UPPCL bill history down) on 1 Oct → September's bill from daily readings", () => {
    // 29 of September's 30 days reported (daily lag), 7 units each; no monthly rollup for September yet.
    const daily = Array.from({ length: 29 }, (_, i) => row(iso(2026, 9, i + 1), 7));
    const r = derivePostpaid(dash({ consumption_30d: { kwh: 203, avg_daily_kwh: 7, effective_rate: null, daily } } as never),
      { outstandingAmount: "0", yearly: [row(iso(2026, 8, 1), 180)] } as never, at(2026, 10, 1));
    expect(r.rateFrom).toBe("typical");
    expect(r.effectiveRate).toBe(6.5);
    expect(r.pendingBill?.month).toEqual(new Date(2026, 8, 1));
    expect(r.pendingBill?.kwh).toBe(210); // 29 days × 7, scaled to 30 days
    expect(r.pendingBill?.amount).toBe(1365);
    // Late in the month with still no invoice: don't keep guessing last month's bill.
    expect(derivePostpaid(dash({ consumption_30d: { kwh: 203, avg_daily_kwh: 7, effective_rate: null, daily } } as never),
      { outstandingAmount: "0" } as never, at(2026, 10, 25)).pendingBill).toBeNull();
  });

  test("monthFromDaily: scales a lagging month, ignores other months", () => {
    const daily = [row(iso(2026, 8, 31), 99), ...Array.from({ length: 29 }, (_, i) => row(iso(2026, 9, i + 1), 7)), row(iso(2026, 10, 1), 99)];
    expect(monthFromDaily(daily, new Date(2026, 8, 1))).toBe(210);
    expect(monthFromDaily([], new Date(2026, 8, 1))).toBe(0);
  });

  test("derivePostpaid: peak load is the highest daily peak (kW) against the sanctioned load", () => {
    const daily = [1.2, 3.1, 2.4].map((kw, i) => ({ ...row(iso(2026, 9, i + 1), 7), power: { unit: "KW", value: kw, measureTime: iso(2026, 9, i + 1) } }));
    const r = derivePostpaid(dash({ site: { connectionId: "9000012345", sanctionedLoad: "4" }, consumption_30d: { kwh: 21, avg_daily_kwh: 7, effective_rate: null, daily } } as never), { outstandingAmount: "0" } as never, at(2026, 9, 20));
    expect(r.peakKw).toBe(3.1);
    expect(r.demandPct).toBe(78);
  });

  test("hour by hour: 15-min readings summed per local hour; the busiest 3-hour stretch", () => {
    const at15 = (h: number, q: number) => new Date(2026, 8, 29, h, q * 15).toISOString();
    const rows = [...Array(24).keys()].flatMap((h) => [0, 1, 2, 3].map((q) => row(at15(h, q), h >= 19 && h < 22 ? 0.5 : 0.05)));
    const hours = hourlyUnits(rows as never);
    expect(hours[20]).toBeCloseTo(2, 5);
    expect(hours[3]).toBeCloseTo(0.2, 5);
    expect(busiestHours(hours)).toEqual({ start: 19, share: Math.round((6 / (6 + 21 * 0.2)) * 100) });
    expect(busiestHours(Array(24).fill(0))).toBeNull();
  });

  test("derivePostpaid: rate source is named honestly", () => {
    const yearly = [row(iso(2026, 8, 1), 180)];
    const inv = { bill_dt: iso(2026, 9, 2), bill_amt: "1260", payment_dt: iso(2026, 9, 10) };
    expect(derivePostpaid(dash(), { outstandingAmount: "0", inv, yearly } as never, at(2026, 9, 20)).rateFrom).toBe("bill");
    const recent = dash({ consumption_30d: { kwh: 0, avg_daily_kwh: 6, effective_rate: 7.25, daily: [] } } as never);
    const r = derivePostpaid(recent, { outstandingAmount: "0" } as never, at(2026, 9, 20));
    expect(r.rateFrom).toBe("recent");
    expect(r.effectiveRate).toBe(7.25);
  });

  test("derivePostpaid: no pendingBill once the bill is out, or while dues are open", () => {
    const yearly = [row(iso(2026, 9, 1), 200)];
    const out = { bill_dt: iso(2026, 10, 2), bill_amt: "1400", payment_dt: "" };
    expect(derivePostpaid(dash(), { outstandingAmount: "1400", inv: out, yearly } as never, at(2026, 10, 5)).pendingBill).toBeNull();
    const old = { bill_dt: iso(2026, 9, 2), bill_amt: "1260", payment_dt: "" };
    const r = derivePostpaid(dash(), { outstandingAmount: "1260", inv: old, yearly } as never, at(2026, 10, 1));
    expect(r.hasDues).toBe(true);
    expect(r.pendingBill).toBeNull();
  });
});

describe("payAmountError", () => {
  const due = { payableAmt: "1000", customerDetailsDTO: { purposeOfSupply: "LMV1" } } as PayBillHome;
  const clear = { payableAmt: "0" } as PayBillHome;
  test.each([
    [due, "1", 10.5, "whole"], [due, "1", 0, "whole"], [due, "1", 10_000_000, "whole"],
    [due, "1", 999, "min_due"], [due, "1", 1000, null], [due, "1", 1500, null],
    [due, "2", 99, "part_range"], [due, "2", 100, null], [due, "2", 1001, "part_range"],
    [{ payableAmt: "1000" } as PayBillHome, "2", 249, "part_range"],
    // The live pay DTO says purposeOfSupply "10" (a code) and supplyType "LMV1": still domestic, 10%.
    [{ payableAmt: "1000", customerDetailsDTO: { purposeOfSupply: "10", supplyType: "LMV1" } } as PayBillHome, "2", 100, null],
    [due, "3", 1000, "advance_1000"], [clear, "3", 1500, "advance_1000"], [clear, "3", 2000, null],
  ] as const)("%#: type %s ₹%d → %s", (home, type, amount, want) => {
    expect(payAmountError(home, type, amount)).toBe(want);
  });
});

test("wss crypto round-trip", async () => {
  const plain = JSON.stringify({ kno: "9000012345", note: "बिल ₹" });
  const c = await wssEncrypt(plain);
  expect(c).toMatch(/^[0-9a-f]{96}/);
  expect(await wssDecrypt(c)).toBe(plain);
  expect(await wssEncrypt(plain)).not.toBe(c); // fresh salt + IV each time
});

describe("sample data (demo mode + dev scenarios)", () => {
  const pay = { outcome: "success" as const };
  test("no scenario → real network", () => {
    setScenario(null);
    expect(mockFor("/dashboard", pay)).toBeUndefined();
  });

  test.each(SCENARIOS.map((s) => s.id))("%s answers with the right shapes", (id) => {
    setScenario(id);
    if (id === "offline") {
      expect(() => mockFor("/dashboard", pay)).toThrow(ProxyError);
      return;
    }
    const d = mockFor("/dashboard", pay) as DashboardResponse;
    expect(d.site.connectionType).toBe(id.startsWith("prepaid") ? "prepaid" : "postpaid");
    expect(Array.isArray(d.consumption_30d.daily)).toBe(true);
    expect((mockFor("/bills/invoices", pay) as { data: unknown[] }).data).toHaveLength(id === "post_late" ? 5 : 6); // post_late: this month's bill not out
    expect((mockFor("/unknown", pay) as { data: unknown[] }).data).toEqual([]);
    if (id === "portal_down") {
      expect(() => mockFor("wss:v2/InstaPayment/GetPayBillDetails", pay)).toThrow(ProxyError);
      expect(() => mockFor("/complaints?phone=9000000001", pay)).toThrow(ProxyError);
      return;
    }
    expect((mockFor("/complaints?phone=9000000001", pay) as { complaints: unknown[] }).complaints.length).toBeGreaterThan(0);
    const home = (mockFor("wss:v2/InstaPayment/GetPayBillDetails", pay) as { PayBillHomeDTO: PayBillHome }).PayBillHomeDTO;
    expect(Number(home.payableAmt)).toBe(id === "post_due" || id === "post_overdue" ? 1922 : 0);
    expect((mockFor("wss:receipt:failed", pay) as { status: string }).status).toBe("failed");
  });
});

describe("vault (sealed on-device store)", () => {
  test("round-trips a JSON map", () => {
    const k = newVaultKey();
    const map = { uppcl_session: JSON.stringify({ jwt: "x".repeat(4000) }), app_lang: "hi" };
    expect(openJson(k, sealJson(k, map))).toEqual(map);
  });
  test("rejects a wrong key", () => {
    const sealed = sealJson(newVaultKey(), { a: "1" });
    expect(() => openJson(newVaultKey(), sealed)).toThrow();
  });
  test("rejects tampered data", () => {
    const k = newVaultKey();
    const sealed = sealJson(k, { a: "1" });
    const flipped = sealed.slice(0, -2) + (sealed.endsWith("00") ? "11" : "00");
    expect(() => openJson(k, flipped)).toThrow();
  });
});

describe("in-app web page (deep-linkable, so allowlisted)", () => {
  test("opens the app's own links", () => {
    expect(isInAppUrl("https://github.com/Harry-kp/uppcl-pro-app/issues/new?title=x")).toBe(true);
    expect(isInAppUrl("https://uppcl.sem.jio.com/uppclsmart/signup")).toBe(true);
  });
  test("refuses anything else", () => {
    for (const u of ["https://evil.example/login", "http://github.com/", "javascript:alert(1)", "https://github.com.evil.example/", "", undefined])
      expect(isInAppUrl(u)).toBe(false);
  });
});

describe("1912 complaint fields (as UPPCL sends them)", () => {
  test("officer phones: 00-padded → 10 digits; junk → null", () => {
    expect(mobile10("009000000022")).toBe("9000000022");
    expect(mobile10("9000000021")).toBe("9000000021");
    expect(mobile10("12345")).toBeNull();
    expect(mobile10(null)).toBeNull();
  });
  test("officer names: tidy, and not a line name", () => {
    expect(personName("SHRI RAM KUMAR (RAMPUR KHURD")).toBe("Ram Kumar (Rampur Khurd)");
    expect(personName("SHRI MOHAN LAL SINGH")).toBe("Mohan Lal Singh");
    expect(personName("11 KV LT 9000000021")).toBeNull();
    expect(personName("")).toBeNull();
  });
  test("how it was filed, and how long it took", () => {
    expect(sourceKind("1912")).toBe("call");
    expect(sourceKind("1912 Web")).toBe("web");
    expect(sourceKind("WhatsApp")).toBe("whatsapp");
    expect(sourceKind(null)).toBeNull();
    const closed = { entry_date: "19/05/2026 03:31:30 PM", closing_date: "19/05/2026 06:53:18 PM", is_open: false };
    expect(openFor(closed)).toBe((3 * 60 + 21) * 60_000 + 48_000);
    const open = { entry_date: "30/09/2026 10:00:00 PM", closing_date: null, is_open: true };
    expect(openFor(open, new Date(2026, 9, 1, 1, 0, 0).getTime())).toBe(3 * 3600_000);
    // The signed-in list gives dates only ("19-May-2026"): no "fixed in 0 min".
    expect(openFor({ entry_date: "19-May-2026", closing_date: "19-May-2026", is_open: false })).toBeNull();
  });
});

describe("1912 sign-in payload (RSA-OAEP, SHA-256)", () => {
  test("the server's private key opens what the app sealed, Hindi included", async () => {
    const { generateKeyPairSync, privateDecrypt, constants } = await import("node:crypto");
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const spki = (publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64");
    const msg = "9000000001|com.mobi.UPPCLConsumer|नमस्ते|1761300000";
    const sealed = rsaOaepEncrypt(spki, msg);
    expect(Buffer.from(sealed, "base64").length).toBe(256);
    const opened = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(sealed, "base64"));
    expect(opened.toString("utf8")).toBe(msg);
    expect(rsaOaepEncrypt(spki, msg)).not.toBe(sealed); // random seed: never the same twice
  });
});

describe("dates sent to UPPCL are India's day, not UTC's (Dec 2026)", () => {
  test("istStamp keeps the phone's (India's) wall clock, also between midnight and 05:30", async () => {
    const { istStamp } = await import("@shared/utils");
    expect(istStamp(new Date(2026, 11, 6, 0, 0, 0))).toBe("2026-12-06T00:00:00+05:30"); // toISOString's day: 5 Dec in India
    expect(istStamp(new Date(2026, 11, 6, 5, 29, 59))).toBe("2026-12-06T05:29:59+05:30");
    expect(istStamp(new Date(2026, 0, 1, 23, 59, 59))).toBe("2026-01-01T23:59:59+05:30");
  });
  test("the day view asks for that day, start to end", async () => {
    const { dayBody } = await import("@shared/api");
    expect(dayBody("jeu", "2026-12-06", "D", "C")).toEqual({ deviceId: "D", groupBy: "day", uom: "kWh", date: "2026-12-06",
      fromDate: "2026-12-06T00:00:00+05:30", toDate: "2026-12-06T23:59:59+05:30", consumerId: "C", periodicity: "IN" });
    expect(dayBody("hes", "2026-03-01", "D", "C")).toEqual({ deviceId: "D", groupBy: "day", uom: "kWh", date: "2026-03-01",
      from: "2026-02-28T23:59:59+05:30", to: "2026-03-01T23:59:59+05:30" }); // day start − 1 s, across a month
    expect(dayBody("jiostreams", "2026-12-06", "D", "C")).toBeNull();
  });
});

describe("late against UPPCL's own time limit", () => {
  const base = { limit_hours: 6, entry_date: "19/05/2026 03:31:00 PM", closing_remarks: "DT FUSE REPAIRED", is_open: false };
  test("fixed in 17 h with a 6 h limit: 11 hours late", async () => {
    const { lateBy } = await import("@shared/complaints");
    expect(lateBy({ ...base, closing_date: "20/05/2026 08:31:00 AM" })).toBe(11);
  });
  test("within the limit, or only past it by UPPCL's paperwork hour: not late", async () => {
    const { lateBy } = await import("@shared/complaints");
    expect(lateBy({ ...base, closing_date: "19/05/2026 06:53:00 PM" })).toBeNull(); // 3 h 22 min
    expect(lateBy({ ...base, closing_date: "19/05/2026 10:20:00 PM" })).toBeNull(); // 6 h 49 min: inside the grace hour
  });
  test("can't be measured honestly: never called late", async () => {
    const { lateBy } = await import("@shared/complaints");
    expect(lateBy({ ...base, entry_date: "19-May-2026", closing_date: "21-May-2026" })).toBeNull(); // dates only
    expect(lateBy({ ...base, closing_date: "20/05/2026 08:31:00 AM", closing_remarks: "Issue already resolved confirm by lineman" })).toBeNull();
    expect(lateBy({ ...base, limit_hours: null, closing_date: "20/05/2026 08:31:00 AM" })).toBeNull(); // no chart
  });
  test("still open past the limit counts at once (no grace: that's when calling the JE helps)", async () => {
    const { lateBy, } = await import("@shared/complaints");
    const { parseUppclDate } = await import("@shared/utils");
    const now = parseUppclDate("19/05/2026 09:45:00 PM")!.getTime(); // 6 h 14 min open
    expect(lateBy({ ...base, is_open: true, closing_date: null }, undefined, now)).toBe(1);
  });
});

describe("who to call when (one officer per limit passed)", () => {
  test("JE at the limit, AE at twice it, XEN at three times; nothing when closed or dates-only", async () => {
    const { escalationTimes } = await import("@shared/complaints");
    const { parseUppclDate } = await import("@shared/utils");
    const open = { limit_hours: 4, entry_date: "19/05/2026 03:00:00 PM", closing_date: null, is_open: true };
    const h = (n: number) => parseUppclDate("19/05/2026 03:00:00 PM")!.getTime() + n * 3_600_000;
    expect(escalationTimes(open, 3)).toEqual([h(4), h(8), h(12)]);
    expect(escalationTimes(open, 1)).toEqual([h(4)]); // only a JE assigned
    expect(escalationTimes({ ...open, is_open: false }, 3)).toEqual([]);
    expect(escalationTimes({ ...open, entry_date: "19-May-2026" }, 3)).toEqual([]);
    expect(escalationTimes({ ...open, limit_hours: null }, 3)).toEqual([]);
  });
});

describe("a 'Duplicate' closing note counts only if another complaint was open (Dec 2026)", () => {
  // Synthetic: NO SUPPLY, 4 h urban limit. Field staff close real complaints as "Duplicate" with nothing else open.
  const dup = { limit_hours: 4, closing_remarks: "Duplicate", is_open: false };
  test("closed 9 min after filing with nothing else open, and refiled when the power stayed off: false duplicate", async () => {
    const { closedAsDuplicate, lateBy, realDuplicate } = await import("@shared/complaints");
    const first = { ...dup, complaint_no: "T1", entry_date: "03/11/2026 12:01:00 PM", closing_date: "03/11/2026 12:10:00 PM" };
    const again = { complaint_no: "T2", entry_date: "03/11/2026 12:36:00 PM", closing_date: null, is_open: true };
    expect(closedAsDuplicate(first)).toBe(true);
    expect(realDuplicate(first, [first, again])).toBe(false); // the later one doesn't make the first a duplicate
    expect(lateBy(first, [first, again])).toBeNull(); // 9 min: not past the limit, just a false note
  });
  test("6 h 19 min with nothing else open: 2 hours late, not exempt", async () => {
    const { lateBy, realDuplicate } = await import("@shared/complaints");
    const c = { ...dup, complaint_no: "T3", entry_date: "05/11/2026 12:05:00 PM", closing_date: "05/11/2026 06:24:00 PM" };
    const older = { complaint_no: "T0", entry_date: "01/11/2026 09:00:00 AM", closing_date: "01/11/2026 11:00:00 AM", is_open: false };
    expect(realDuplicate(c, [c, older])).toBe(false);
    expect(lateBy(c, [c, older])).toBe(2);
    expect(lateBy(c)).toBeNull(); // without the list the note is trusted, as before
    expect(lateBy({ ...c, closing_remarks: "Duplicate complaint already registered" }, [c, older])).toBe(2); // "already" doesn't hide it
    expect(lateBy({ ...c, closing_remarks: "Issue already resolved" }, [c, older])).toBeNull(); // other notes: unchanged
  });
  test("no chart limit: never late, but still a false duplicate", async () => {
    const { lateBy, realDuplicate } = await import("@shared/complaints");
    const c = { ...dup, limit_hours: null, complaint_no: "T4", entry_date: "07/11/2026 03:11:00 PM", closing_date: "07/11/2026 05:40:00 PM" };
    expect(lateBy(c, [c])).toBeNull();
    expect(realDuplicate(c, [c])).toBe(false);
  });
  test("filed while another complaint was still open: a true duplicate stays exempt", async () => {
    const { lateBy, realDuplicate } = await import("@shared/complaints");
    const a = { complaint_no: "TA", entry_date: "09/11/2026 10:00:00 AM", closing_date: "09/11/2026 11:00:00 AM", is_open: false };
    const b = { ...dup, complaint_no: "TB", entry_date: "09/11/2026 10:30:00 AM", closing_date: "09/11/2026 05:30:00 PM" };
    expect(realDuplicate(b, [a, b])).toBe(true);
    expect(lateBy(b, [a, b])).toBeNull();
    expect(lateBy(b, [b])).toBe(3); // the same complaint with nothing else open: 7 h against 4
    const stillOpen = { ...a, closing_date: null, is_open: true };
    expect(realDuplicate(b, [stillOpen, b])).toBe(true);
    const closedBefore = { ...a, closing_date: "09/11/2026 10:20:00 AM" };
    expect(realDuplicate(b, [closedBefore, b])).toBe(false);
  });
  test("an open complaint is measured as before, whatever its notes say", async () => {
    const { lateBy } = await import("@shared/complaints");
    const c = { ...dup, complaint_no: "T5", is_open: true, entry_date: "11/11/2026 01:00:00 PM", closing_date: null };
    expect(lateBy(c, [c], parseUppclDate("11/11/2026 06:10:00 PM")!.getTime())).toBe(1);
  });
  test("missing clock times or dates: an overlap that can't be ruled out counts, so nothing is called late on a guess", async () => {
    const { realDuplicate } = await import("@shared/complaints");
    const c = { ...dup, complaint_no: "T6", entry_date: "13/11/2026 02:00:00 PM", closing_date: "13/11/2026 08:00:00 PM" };
    const sameDay = { complaint_no: "T7", entry_date: "13-Nov-2026", closing_date: "13-Nov-2026", is_open: false }; // list row: dates only
    expect(realDuplicate(c, [c, sameDay])).toBe(true);
    const dayBefore = { complaint_no: "T8", entry_date: "12-Nov-2026", closing_date: "12-Nov-2026", is_open: false };
    expect(realDuplicate(c, [c, dayBefore])).toBe(false);
    const dayAfter = { complaint_no: "T9", entry_date: "14-Nov-2026", closing_date: null, is_open: true };
    expect(realDuplicate(c, [c, dayAfter])).toBe(false);
    expect(realDuplicate(c, [c, { complaint_no: "TX", entry_date: null, closing_date: null, is_open: false }])).toBe(true);
    expect(realDuplicate(c, [c, { ...dayBefore, closing_date: null }])).toBe(true); // closed, but no closing date
    expect(realDuplicate({ ...c, entry_date: null }, [c])).toBe(true);
  });
});

describe("UPPCL SMART payload sealing (Nov 2026)", () => {
  test("UPPCL's private key opens the wrapped key, and that key opens the sealed body (AES-GCM, base64url)", async () => {
    const { generateKeyPairSync, privateDecrypt, createDecipheriv, constants } = await import("node:crypto");
    const { newSealKey, sealBody } = await import("@shared/crypto");
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const spki = (publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64");
    const k = newSealKey(spki);
    expect(k.kid).toMatch(/^[0-9a-f]{32}$/);
    const raw = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(k.wrappedKey, "base64"));
    expect(Buffer.compare(raw, Buffer.from(k.key))).toBe(0);
    const json = JSON.stringify({ username: "test@example.com", password: "नमस्ते-123", roleType: "user" });
    const { payload, iv } = JSON.parse(sealBody(k.key, json)) as { payload: string; iv: string };
    expect(payload + iv).not.toMatch(/[+/=]/); // base64url, unpadded
    const bytes = Buffer.from(payload, "base64url");
    const d = createDecipheriv("aes-256-gcm", raw, Buffer.from(iv, "base64url"));
    d.setAuthTag(bytes.subarray(bytes.length - 16));
    expect(Buffer.concat([d.update(bytes.subarray(0, bytes.length - 16)), d.final()]).toString("utf8")).toBe(json);
  });
});

describe("session", () => {
  test("a session that runs out on its own is reported as expired, not silently dropped", async () => {
    const { configurePlatform } = await import("@shared/platform");
    const { getSession, saveSession, sessionWasExpired } = await import("@shared/session");
    const mem = new Map<string, string>();
    configurePlatform({ storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) } });
    saveSession({ jwt: "x", jwtExpiresMs: Date.now() + 60_000, tenant: "t" });
    expect(getSession()).not.toBeNull();
    expect(sessionWasExpired()).toBe(false);
    // Past UPPCL's 60-day renewal window: gone, and the sign-in screen says why.
    saveSession({ jwt: "x", jwtExpiresMs: Date.now() - 1, renewUntilMs: Date.now() - 1, tenant: "t" });
    expect(getSession()).toBeNull();
    expect(sessionWasExpired()).toBe(true);
  });

  test("an expired 24 h session inside the 60-day window is kept for renewal, not dropped (UX-R39)", async () => {
    const { configurePlatform } = await import("@shared/platform");
    const { canRenew, getSession, peekSession, saveSession, sessionWasExpired } = await import("@shared/session");
    const mem = new Map<string, string>();
    configurePlatform({ storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) } });
    const day = 86_400_000;
    saveSession({ jwtExpiresMs: Date.now() - 1, renewUntilMs: Date.now() + 30 * day, tenant: "t" });
    expect(getSession()).toBeNull(); // not usable until renewed…
    expect(peekSession()).not.toBeNull(); // …but still there to renew
    expect(sessionWasExpired()).toBe(false);
    // Saved before renewUntilMs existed: the window is counted from its first expiry - 24 h.
    expect(canRenew({ jwtExpiresMs: Date.now() - 10 * day, tenant: "t" })).toBe(true);
    expect(canRenew({ jwtExpiresMs: Date.now() - 61 * day, tenant: "t" })).toBe(false);
    expect(canRenew({ jwtExpiresMs: Number.NaN, tenant: "t" })).toBe(false); // fail closed
  });
});

describe("due-date rebate (bill portal's payAmtBeforeDueDt)", () => {
  const home = (cd: Record<string, string>) => ({ payableAmt: "1612", customerDetailsDTO: { dueDate: "18-SEP-2026", dueAmount: "1612.00", ...cd } }) as PayBillHome;
  test("before the due date: the on-time amount and the saving", () => {
    expect(onTimeSaving(home({ payAmtBeforeDueDt: "1597.00" }), new Date(2026, 8, 10))).toEqual({ by: new Date(2026, 8, 18), amount: 1597, saving: 15 });
    expect(onTimeSaving(home({ payAmtBeforeDueDt: "1597.00" }), new Date(2026, 8, 18, 20))?.saving).toBe(15); // the due day itself counts
  });
  test("nothing when it can't be right", () => {
    expect(onTimeSaving(home({ payAmtBeforeDueDt: "1597.00" }), new Date(2026, 8, 19))).toBeNull(); // too late
    expect(onTimeSaving(home({}), new Date(2026, 8, 10))).toBeNull(); // field missing
    expect(onTimeSaving(home({ payAmtBeforeDueDt: "1612.00" }), new Date(2026, 8, 10))).toBeNull(); // no saving
    expect(onTimeSaving(home({ payAmtBeforeDueDt: "1000" }), new Date(2026, 8, 10))).toBeNull(); // 38% off: not a rebate
  });
});

describe("billRebate", () => {
  const b = (o: object) => ({ bill_amt: "1612", payment_amt: "1597", payment_dt: "2026-09-11T00:00:00+05:30", due_dt: "2026-09-18T00:00:00+05:30", ...o });
  test("paid on time, a little less: that's the rebate", () => expect(billRebate(b({}))).toBe(15));
  test("paid on the due date itself counts", () => expect(billRebate(b({ payment_dt: "2026-09-18T00:00:00+05:30" }))).toBe(15));
  test("late, unpaid, credit, full or odd amounts: nothing", () => {
    expect(billRebate(b({ payment_dt: "2026-09-20T00:00:00+05:30" }))).toBeNull();
    expect(billRebate(b({ payment_amt: "", payment_dt: "" }))).toBeNull();
    expect(billRebate(b({ bill_amt: "-638" }))).toBeNull();
    expect(billRebate(b({ payment_amt: "1612" }))).toBeNull();
    expect(billRebate(b({ payment_amt: "1000" }))).toBeNull(); // part payment, not a rebate
  });
  test("paid on the UPPCL site: the payments feed fills the bill, so Home sees the rebate, not a due", () => {
    const bill = b({ bill_dt: "2026-09-01T00:00:00+05:30", payment_amt: "", payment_dt: "" });
    const fed = withPaymentsFeed([bill], [{ payment_dt: "2026-09-11T00:00:00+05:30", amt: "1597" }])[0];
    expect(billRebate(fed)).toBe(15);
  });
});

describe("1912 supply complaint (signed-in form 9212)", () => {
  // Made-up values only.
  const controls: Record<string, string> = { 94160: "CT019", 94158: "CST120", 95914: "Individual", 94163: "1234567890", 94159: "1001",
    94167: "Test User", 94166: "A-1, Test Nagar & Co", 145725: "9000000000", 95916: "CST120", 95915: "Y", 147231: "0" };
  const draft = {
    problem: "no_power" as const, outage: "Individual" as const, account: "1234567890", district: { id: "1001", name: "TESTPUR" },
    name: "Test User", mobile: "9000000000", substation: "Test SS", subdivision: "Test SD", divisions: [], substations: [], blocked: null, controls, form: "9212",
  };
  const who = { login: "9000000000", role: "1450" };
  const xml = save9212Xml(draft, `No supply since 9 pm, <b>"pole" | $ 'fuse'`, who, new Date(2026, 9, 1, 21, 5, 9));

  test("the page's FORM envelope, as the signed-in user, date and Register event", () => {
    expect(xml.startsWith('<?xml version="1.0"?><FORM IUVLOGINID="9000000000" USERID="9000000000" ROLE_ID="1450" ID="9212" COMPANY_ID="64" EventControlID="94164" SRC="W">')).toBe(true);
    expect(xml).toContain('<DATA DATE="01-Oct-2026 21:05:09"><UNIQUEID VALUE="');
    expect(xml.endsWith("</DATA></FORM>")).toBe(true);
    expect(xml).not.toContain('CONTROL ID="94164"'); // the button itself isn't data
  });
  test("all 28 saved controls, once each, with values", () => {
    expect(xml.split("<CONTROL ID=").length - 1).toBe(28);
    for (const id of ["94160", "94158", "95914", "94162", "94163", "94159", "94166", "145725"]) expect(xml.split(`<CONTROL ID="${id}" `).length).toBe(2);
    expect(xml).toContain('<CONTROL ID="94158" VALUE="CST120" />');
    expect(xml).toContain('<CONTROL ID="94166" VALUE="A-1, Test Nagar &amp; Co" />'); // XML-escaped
  });
  test("remarks lose the characters 1912 refuses; Hindi is kept as entities", () => {
    expect(cleanRemarks(`No supply since 9 pm, <b>"pole" | $ 'fuse'`)).toBe("No supply since 9 pm b pole fuse");
    expect(xml).toContain('<CONTROL ID="94162" VALUE="No supply since 9 pm b pole fuse" />');
    expect(save9212Xml(draft, "बिजली नहीं", who)).toContain('VALUE="&#2348;&#2367;');
    expect(save9212Xml(draft, "बिजली नहीं", who)).toMatch(/^[\x20-\x7e]*$/); // ASCII on the wire
  });
  test("SMS for someone else's connection: their account, no discom guessed", async () => {
    const { noPowerSms } = await import("@shared/complaints");
    expect(noPowerSms({ connectionId: "1234567890" })).toBe("NO POWER 1234567890");
    expect(noPowerSms({ connectionId: "1234567890", tenantId: "pvvnl" })).toBe("NO POWER 1234567890 PVVNL");
  });
  test("complaint number from 1912's message", () => {
    expect(complaintNoIn("Your complaint for SUPPLY RELATED has been registered successfully. Your Complaint No. is MV01012600001")).toBe("MV01012600001");
    expect(complaintNoIn("Your complaint has been registered successfully")).toBeNull();
  });
  test("answers split per requested control", () => {
    const raw = '<RESULT EVENT_CONTROL="0.0"><RESULTS CHILDCONTROLID="59929" AC_ID="60180" SECCONTROLID=""><Rowset><DATA_ID>1001</DATA_ID><DISTRICT>TESTPUR</DISTRICT></Rowset></RESULTS>' +
      '<RESULTS CHILDCONTROLID="151532" AC_ID="210295" SECCONTROLID=""><Rowset><VAL>0</VAL></Rowset></RESULTS><RESULTS CHILDCONTROLID="59941" AC_ID="85043" SECCONTROLID=""></RESULTS></RESULT>';
    const r = parseByChild(raw);
    expect(r["59929"]).toEqual([{ DATA_ID: "1001", DISTRICT: "TESTPUR" }]);
    expect(r["151532"][0].VAL).toBe("0");
    expect(r["59941"]).toEqual([]);
  });
});

describe("demo mode never reaches UPPCL", () => {
  test("signed in, complaint 'filed' locally, 1912 refused", async () => {
    const { configurePlatform } = await import("@shared/platform");
    const { fileSupplyComplaint, prepareSupplyComplaint } = await import("@shared/complaints");
    const calls: string[] = [];
    configurePlatform({ mock: (k) => mockFor(k, { outcome: "success" }), request: async (u, p) => { calls.push(`${u}:${p}`); throw new Error("network used"); } });
    setScenario(DEMO);
    expect((mockFor("/health", { outcome: "success" }) as { authenticated: boolean }).authenticated).toBe(true);
    const draft = await prepareSupplyComplaint({ account: "1234567890", problem: "no_power", outage: "Individual" });
    expect(draft.substation).toBeTruthy();
    expect((await fileSupplyComplaint(draft, "No power")).complaintNo).toBe("SAMPLE-0001");
    const { primarySite } = await import("@shared/api");
    expect((await primarySite()).connectionId).toBeTruthy(); // payments / PDFs start here
    // Every complaint in the sample list opens in full (BUG-030: the detail key once fell through to an empty list).
    const list = mockFor("/complaints?action=my&phone=9000000001", { outcome: "success" }) as { complaints: { complaint_no: string }[] };
    for (const c of list.complaints) expect((mockFor(`/complaints/detail/${c.complaint_no}`, { outcome: "success" }) as { complaint_no: string }).complaint_no).toBe(c.complaint_no);
    expect(calls).toEqual([]); // nothing went to the network
    setScenario(null);
    configurePlatform({ mock: undefined });
  });
});

describe("UPPCL dates read as India's calendar date on any phone time zone", () => {
  test("bill dated 1 Oct covers September; due 16 Oct stays 16 Oct (run with TZ=America/New_York too)", async () => {
    const { billingPeriod, indiaTime, parseUppclDate } = await import("@shared/utils");
    const inv = JSON.parse('{"bill_dt":"2026-10-01T00:00:00+05:30","due_dt":"2026-10-16T00:00:00+05:30","n":"+05:30"}', indiaTime);
    expect(inv.bill_dt).toBe("2026-10-01T00:00:00");
    expect(inv.n).toBe("+05:30"); // only full timestamps change
    expect(billingPeriod(inv.bill_dt).from.getMonth()).toBe(8); // September
    expect(new Date(inv.due_dt).getDate()).toBe(16);
    expect(parseUppclDate("2026-10-16T00:00:00+05:30")?.getDate()).toBe(16);
    expect(parseUppclDate("2026-09-30T00:00:00")?.getDate()).toBe(30); // meter readings: unchanged
  });
});

describe("paymentRef", () => {
  test("trackId when UPPCL sends one", () => expect(paymentRef({ trackId: "PV123", message: "M|999|NA" })).toBe("PV123"));
  test("trackId null (Oct 2026): BillDesk's order id from the message", () =>
    expect(paymentRef({ trackId: null, message: "UPPCLX|123456789012345678901234|NA|1485.00|NA" })).toBe("123456789012345678901234"));
});

describe("appLinkFor (BillDesk's UPI links → the phone)", () => {
  test("upi:// and app schemes pass through", () => {
    expect(appLinkFor("upi://pay?pa=x@bank&am=1485.00")).toBe("upi://pay?pa=x@bank&am=1485.00");
    expect(appLinkFor("phonepe://pay?pa=x@bank")).toBe("phonepe://pay?pa=x@bank");
  });
  test("Chrome intent:// links become the scheme URL", () =>
    expect(appLinkFor("intent://pay?pa=x@bank&am=1485.00#Intent;scheme=upi;package=com.phonepe.app;end")).toBe("upi://pay?pa=x@bank&am=1485.00"));
  test("intent without a scheme, or not a link: null", () => {
    expect(appLinkFor("intent://pay#Intent;package=com.x;end")).toBeNull();
    expect(appLinkFor("not a url")).toBeNull();
  });
});

describe("withPaymentsFeed (bill record lags the payments feed)", () => {
  const bills = [
    { bill_dt: "2026-10-01T00:00:00", bill_amt: "1500", payment_dt: "", payment_amt: "" },
    { bill_dt: "2026-09-03T00:00:00", bill_amt: "1612", payment_dt: "2026-09-11T00:00:00", payment_amt: "1597" },
  ];
  test("a payment after the bill marks it paid, flagged", () => {
    const [oct] = withPaymentsFeed(bills, [{ payment_dt: "2026-10-07T13:04:06", amt: "1485.00" }, { payment_dt: "2026-09-11T01:04:06", amt: "1597" }]);
    expect(oct.payment_dt).toBe("2026-10-07T13:04:06");
    expect(oct.fromPayments).toBe(true);
  });
  test("too little paid, or nothing: stays unpaid; already-paid bills untouched", () => {
    expect(withPaymentsFeed(bills, [{ payment_dt: "2026-10-07T00:00:00", amt: "149" }])[0].payment_dt).toBe("");
    expect(withPaymentsFeed(bills, [])[0].payment_dt).toBe("");
    expect(withPaymentsFeed(bills, [])[1].payment_amt).toBe("1597");
  });
});

describe("home-screen widget: what it may show", async () => {
  const { shown } = await import("../src/widget");
  const now = new Date(2026, 9, 28, 12).getTime();
  const due = { label: "Amount due", big: "₹1,485", unit: "", line: "by Thu, 30 Oct", tone: "warn" as const, lang: "en" as const,
    status: "Bill due", pay: true, updated: new Date(now - 3600_000).toISOString() };
  test("fresh: the amount and the Pay button", () => {
    expect(shown(due, now)).toMatchObject({ big: "₹1,485", line: "by Thu, 30 Oct", muted: false, pay: true });
  });
  test("over a day old: greyed, 'tap to refresh', no Pay (no paying twice off old data)", () => {
    expect(shown({ ...due, updated: new Date(now - 30 * 3600_000).toISOString() }, now)).toMatchObject({ big: "₹1,485", line: "Tap to refresh", muted: true, pay: false });
  });
  test("over three days: no number at all", () => {
    expect(shown({ ...due, updated: new Date(now - 4 * 86_400_000).toISOString() }, now)).toMatchObject({ big: "Open to update", wordy: true, pay: false });
  });
  test("app lock on: a word, never an amount", () => {
    const s = shown({ ...due, locked: true }, now);
    expect(s.big).toBe("Bill due");
    expect(JSON.stringify(s)).not.toContain("₹");
  });
});

describe("UX remodel copy rules (ux/findings.md)", () => {
  test("a number var of 1 picks the _one text; others keep the plural (UX-R17)", () => {
    const s = { sh_count: "{n} people", sh_count_one: "1 person", more: "{pct}% more than the {n} days before" };
    expect(pickPlural(s, "sh_count", { n: 1 })).toBe("1 person");
    expect(pickPlural(s, "sh_count", { n: 2 })).toBe("{n} people");
    expect(pickPlural(s, "more", { pct: 1, n: 30 })).toBe(s.more); // no _one key: unchanged
  });

  test("every _one key has its base key, in both languages (UX-R17)", () => {
    for (const app of [enStrings.app, hiStrings.app] as Record<string, string>[]) {
      for (const k of Object.keys(app).filter((k) => k.endsWith("_one"))) expect(app[k.slice(0, -4)]).toBeDefined();
    }
  });

  test("Hindi hours read as Hindi parts of the day, not '8 am' (UX-R24)", () => {
    expect(hindiHour(0)).toBe("रात 12");
    expect(hindiHour(8)).toBe("सुबह 8");
    expect(hindiHour(12)).toBe("दोपहर 12");
    expect(hindiHour(17)).toBe("शाम 5");
    expect(hindiHour(21)).toBe("रात 9");
  });

  test("tariff codes we're sure of get a name; the rest stay as UPPCL wrote them (UX-R20)", () => {
    expect(tariffKey("LMV1")).toEqual({ key: "tariff_lmv1", code: "LMV-1" });
    expect(tariffKey("lmv-2")).toEqual({ key: "tariff_lmv2", code: "LMV-2" });
    expect(tariffKey("LMV6")).toBeNull();
    expect(tariffKey("HV2")).toBeNull();
  });

  test("'can't file' notes don't name a channel the sheet may not offer (UX-R34)", () => {
    for (const app of [enStrings.app, hiStrings.app] as Record<string, string>[]) {
      for (const k of ["rp_1912_login", "rp_1912_link", "rp_filing_paused"]) expect(app[k]).not.toMatch(/SMS/);
    }
  });

  test("the app-feedback row and the complaint form no longer share a name (UX-R15)", () => {
    expect(enStrings.app.report_problem).not.toBe(enStrings.app.rp_form_title);
    expect(hiStrings.app.report_problem).not.toBe(hiStrings.app.rp_form_title);
  });
});

describe("sample data shows the hour-by-hour card (UX-R05)", () => {
  test("a day of 15-minute readings whose busiest 3 hours don't contain the single tallest hour", () => {
    setScenario(DEMO);
    const res = mockFor("/day?date=2026-11-16", { outcome: "success" }) as { data: Parameters<typeof hourlyUnits>[0] };
    setScenario(null);
    expect(res.data.length).toBe(96);
    const hours = hourlyUnits(res.data);
    const peak = busiestHours(hours)!;
    expect(peak.start).toBe(8); // 8–11 am
    const tallest = hours.indexOf(Math.max(...hours));
    expect(tallest < peak.start || tallest > peak.start + 2).toBe(true); // why the band is needed
  });
});

describe("1912 outage information (form 9252)", () => {
  // The real "no outage" answer, as 1912 sent it (Nov 2026), and the same grid with one row in its column names.
  const none = `<RESULT EVENT_CONTROL="0.0"><RESULTS CHILDCONTROLID="94516" AC_ID="84673" SECCONTROLID=""></RESULTS><RESULTS CHILDCONTROLID="149498" AC_ID="205772" SECCONTROLID=""><Rowset><VAL>Currently No Outage in your area.</VAL></Rowset></RESULTS><RESULTS CHILDCONTROLID="99155" AC_ID="93696" SECCONTROLID=""></RESULTS></RESULT>`;
  const one = `<RESULT EVENT_CONTROL="0.0"><RESULTS CHILDCONTROLID="94516" AC_ID="84673" SECCONTROLID=""><Rowset><BREAKDOWN_ID>77</BREAKDOWN_ID><FEEDER>RAJPUR 11 KV</FEEDER><SUBSTATION>PALLAVPURAM</SUBSTATION><DOWNTYPE>Breakdown</DOWNTYPE><DOWN_INFO>Cable fault &amp; jointing</DOWN_INFO><DOWN_TO>17-11-2026 22:30</DOWN_TO><DOWN_FROM>17-11-2026 19:30</DOWN_FROM></Rowset></RESULTS></RESULT>`;
  test("'no outage' is an empty list, never a claim", () => {
    expect((parseByChild(none)["94516"] ?? []).map(outageFromRow)).toEqual([]);
  });
  test("a listed outage maps every column", () => {
    const [o] = (parseByChild(one)["94516"] ?? []).map(outageFromRow);
    expect(o).toEqual({ id: "77", feeder: "RAJPUR 11 KV", substation: "PALLAVPURAM", kind: "Breakdown", info: "Cable fault & jointing", from: "17-11-2026 19:30", to: "17-11-2026 22:30" });
  });
  test("1912's '0' placeholders read as unknown", () => {
    expect(outageFromRow({ FEEDER: "0", DOWN_INFO: " " }).feeder).toBeNull();
  });
  test("an outage with no end time yet is current; one that has ended isn't", async () => {
    const { currentOutage } = await import("@shared/complaints");
    const [o] = (parseByChild(one)["94516"] ?? []).map(outageFromRow); // 19:30 → 22:30
    const at = (h: number, m = 0) => new Date(2026, 10, 17, h, m);
    expect(currentOutage([o], at(21))).toBe(o);
    expect(currentOutage([o], at(23))).toBeUndefined(); // ended: 1912 keeps listing it
    const ongoing = { ...o, to: null };
    expect(currentOutage([o, ongoing], at(23))).toBe(ongoing); // no end time: still on (was always hidden)
    expect(currentOutage([{ ...o, to: "not known" }], at(23))?.to).toBe("not known");
    expect(currentOutage(undefined)).toBeUndefined();
  });
});

describe("planned cuts and escalation (public pages)", () => {
  test("the newest 'Scheduled Supply Outage Information' PDF on PVVNL's page, made absolute", () => {
    const html = `<a href="/en/28/66/x">STATUS OF CGRFS</a>
      <a href="uploads/news/2.pdf"><span>Scheduled Supply Outage Information 16.11.2026</span> (PDF)</a>
      <a href="https://pvvnl.org/uploads/news/1.pdf">Scheduled Supply Outage Information 15.11.2026</a>
      <a href="uploads/news/3.pdf">Tariff order</a>`;
    expect(latestPlannedCutPdf(html)).toBe("https://pvvnl.org/uploads/news/2.pdf");
    expect(latestPlannedCutPdf("<a href='x.pdf'>Tariff</a>")).toBeNull();
  });
  test("nodal officers: the forum's own page, at the discom's section (no copied names or numbers)", () => {
    expect(cgrfNodalUrl("PVVNL")).toBe("https://cgrf.uppcl.org/nodal_officers.php#pvvnl");
  });
});

describe("1912 compensation pre-check (form 14047)", () => {
  // Real answers, Nov 2026: a 28 Apr complaint (too old) and a 1 Nov one (1912 would take a claim).
  const old = `<RESULT EVENT_CONTROL="153074.0"><RESULTS CHILDCONTROLID="153100" AC_ID="214551" SECCONTROLID=""><Rowset><temp1>N</temp1></Rowset></RESULTS><RESULTS CHILDCONTROLID="153124" AC_ID="214571" SECCONTROLID=""><Rowset><SNo TYPE="TEXT" CAPTION="SNo">1</SNo><Reason TYPE="TEXT" CAPTION="Reason">Complaint is More Than 60 days old</Reason></Rowset></RESULTS></RESULT>`;
  const recent = `<RESULT EVENT_CONTROL="153074.0"><RESULTS CHILDCONTROLID="153100" AC_ID="214551" SECCONTROLID=""><Rowset><temp1>Y</temp1></Rowset></RESULTS><RESULTS CHILDCONTROLID="153124" AC_ID="214571" SECCONTROLID=""></RESULTS></RESULT>`;
  test("too old: not possible, with 1912's reason", () => {
    expect(claimFrom(parseByChild(old))).toEqual({ possible: false, reasons: ["Complaint is More Than 60 days old"] });
  });
  test("recent: 1912 would take the claim (not a promise of payment)", () => {
    expect(claimFrom(parseByChild(recent))).toEqual({ possible: true, reasons: [] });
  });
});

describe("consumer forum grievance status (cgrf.uppcl.org)", () => {
  test("not found: the forum's own message (real page, Nov 2026)", () => {
    const html = `<div class="card"><h5>View Grievance Status</h5></div><div class="alert alert-danger mt-3">No complaint found for this Complaint No and Mobile No. Please check both and try again.</div>`;
    expect(cgrfStatusFrom(html)).toEqual({ found: false, message: "No complaint found for this Complaint No and Mobile No. Please check both and try again." });
  });
  test("found: two-cell rows become label/value pairs", () => {
    const html = `<table><tr><th>Complaint No :</th><td>PU2099010100000</td></tr><tr><th>Status</th><td>Hearing on&nbsp;25-11-2026</td></tr><tr><td colspan="2">ignored</td></tr></table>`;
    expect(cgrfStatusFrom(html)).toEqual({ found: true, fields: [{ label: "Complaint No", value: "PU2099010100000" }, { label: "Status", value: "Hearing on 25-11-2026" }] });
  });
  test("a page it can't read is null (the app offers the site instead)", () => {
    expect(cgrfStatusFrom("<html><body>Maintenance</body></html>")).toBeNull();
  });
});


test("UPPCL closing notes read as a sentence; acronyms and plain sentences untouched", () => {
  expect(tidyRemark("Resolved : Supply Restored After Attending Local Fault/Tripping")).toBe("Resolved: Supply restored after attending local fault/tripping");
  expect(tidyRemark("DT Damaged. Replaced By New DT")).toBe("DT damaged. Replaced by new DT");
  expect(tidyRemark("supply restored by lineman")).toBe("supply restored by lineman");
});

import { nameCase } from "../shared/utils";
test("nameCase: capitals from UPPCL lists read as names, codes stay", () => {
  expect(nameCase("TEST NAGAR")).toBe("Test Nagar");
  expect(nameCase("33/11 KV MEERUT-1 SS")).toBe("33/11 KV Meerut-1 SS");
  expect(nameCase("Pallavpuram Ph-2")).toBe("Pallavpuram Ph-2");
  expect(nameCase("FEEDER NO-2")).toBe("Feeder No-2");
});
