/**
 * Opt-in alerts. Off by default. Android wakes us about twice a day; the check renews the sign-in itself
 * (ensureFreshSession: UPPCL renews for 60 days after sign-in), works everything out on the phone and posts
 * local notifications. No password is stored (UX-R39); one saved by an older version is only a fallback.
 * When the 60 days run out, one notification asks the user to sign in again. No server involved.
 *
 *  prepaid : balance lasts ≤ ALERT_DAYS
 *  postpaid: a new bill is ready · an unpaid bill is due within DUE_DAYS
 *  both    : UPPCL announced a planned power cut · the month is heading over the user's budget
 * Each fires at most once (per day, per bill, or per notice).
 */
import "./boot";
import * as BackgroundTask from "expo-background-task";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { useEffect } from "react";
import { ensureFreshSession, getDashboard, getDowntime, getLatestInvoice, login, type ComplaintDetail, type MonthlyInvoice } from "@shared/api";
import { derivePostpaid, derivePrepaid } from "@shared/insights";
import { escalationTimes, officersOf } from "@shared/complaints";
import { billingPeriod, daysBetween, rupees } from "@shared/utils";
import en from "../messages/en.json";
import hi from "../messages/hi.json";
import { FINGERPRINT_KEY, keystore } from "./boot";
import { useI18n } from "./i18n";
import { saveSnapshot } from "./widget";

const TASK = "uppcl-pro-alerts";
const CREDS_KEY = "app_alert_creds"; // only from versions before UX-R39: a fallback, never written now
const ON_KEY = "app_alerts_on";
const SEEN = { low: "app_alert_low_day", bill: "app_alert_bill_id", due: "app_alert_due_day", cut: "app_alert_cut", budget: "app_alert_budget_month", signin: "app_alert_signin", late: "app_alert_late_month", load: "app_alert_load_month" } as const;
const BUDGET_KEY = "app_budget";

/** The user's monthly bill budget in ₹, or null when off. Kept on the phone only. */
export function getBudget(): number | null {
  const n = Number(keystore.getItem(BUDGET_KEY));
  return Number.isFinite(n) && n > 0 ? n : null;
}
export function setBudget(n: number | null): void {
  if (n && n > 0) keystore.setItem(BUDGET_KEY, String(Math.round(n)));
  else keystore.removeItem(BUDGET_KEY);
  keystore.removeItem(SEEN.budget); // a new amount may warn again this month
}
const CHANNEL = "alerts";
/** Prepaid: warn when the balance lasts this many days or fewer. */
export const ALERT_DAYS = 3;
/** Postpaid: remind this many days before an unpaid bill is due. */
export const DUE_DAYS = 3;

export function alertsEnabled(): boolean {
  return keystore.getItem(ON_KEY) === "1" || keystore.getItem(CREDS_KEY) !== null;
}

async function ensureChannel() {
  await Notifications.setNotificationChannelAsync(CHANNEL, {
    name: "Bijli Saathi alerts", importance: Notifications.AndroidImportance.DEFAULT, lightColor: "#3B47A8",
  });
}

/** Ask for notification permission and register the background task; false if notifications are blocked. */
export async function enableAlerts(): Promise<boolean> {
  const { granted } = await Notifications.requestPermissionsAsync();
  if (!granted) return false;
  await ensureChannel();
  keystore.setItem(ON_KEY, "1");
  await BackgroundTask.registerTaskAsync(TASK, { minimumInterval: 12 * 60 }); // minutes
  void checkAlerts(); // first check now, so the first alert doesn't wait half a day
  return true;
}

export async function disableAlerts(): Promise<void> {
  keystore.removeItem(ON_KEY);
  keystore.removeItem(CREDS_KEY);
  Object.values(SEEN).forEach((k) => keystore.removeItem(k));
  if (await TaskManager.isTaskRegisteredAsync(TASK)) await BackgroundTask.unregisterTaskAsync(TASK);
}

/** "Send a test notification" in Settings: lets the user confirm alerts reach them. */
export async function sendTestNotification(): Promise<boolean> {
  const { granted } = await Notifications.requestPermissionsAsync();
  if (!granted) return false;
  await ensureChannel();
  const s = strings();
  await notify(s.test_title, s.test_body);
  return true;
}

function strings() {
  const lang = keystore.getItem("app_lang") === "hi" ? "hi" : "en";
  return { ...(lang === "hi" ? hi : en).app, lang: lang as "en" | "hi", locale: lang === "hi" ? "hi-IN" : "en-IN" };
}
const fill = (t: string, v: Record<string, string | number>) => t.replace(/\{(\w+)\}/g, (_, k) => String(v[k]));

function notify(title: string, body: string, href?: string) {
  return Notifications.scheduleNotificationAsync({
    content: { title, body, data: href ? { href } : {} },
    trigger: { channelId: CHANNEL },
  });
}

const reminderId = (no: string, i: number) => `cx:${no}:${i}`;

/**
 * An open complaint's reminders: one notification per officer, when UPPCL's limit passes (JE), then twice it (AE), and
 * so on; a tap opens the complaint. Re-set each time the complaint is seen, gone once it shows closed. Needs only
 * notification permission (given by default before Android 13), not the opt-in alerts: a complaint is short-lived.
 */
export function useComplaintReminders(x: ComplaintDetail | null | undefined) {
  const { t } = useI18n();
  const officers = x ? officersOf(x) : [];
  const times = x ? escalationTimes(x, officers.length) : [];
  useEffect(() => {
    if (!x || (x.is_open && x.limit_hours === undefined)) return; // a list row (no limit yet): keep what is set
    void (async () => {
      await Promise.all([0, 1, 2].map((i) => Notifications.cancelScheduledNotificationAsync(reminderId(x.complaint_no, i))));
      if (!times.length || !(await Notifications.getPermissionsAsync()).granted) return;
      await ensureChannel();
      await Promise.all(times.map((at, i) => at > Date.now() && Notifications.scheduleNotificationAsync({
        identifier: reminderId(x.complaint_no, i),
        content: {
          title: t("cx_alert_title", { who: t(officers[i].role) }),
          body: t("cx_alert_body", { no: x.complaint_no, h: x.limit_hours! * (i + 1) }),
          data: { href: `/complaint/${x.complaint_no}` },
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: at, channelId: CHANNEL },
      })));
    })().catch(() => {}); // a reminder is a nicety; never break the screen over it
  }, [x?.complaint_no, times.join()]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Drop reminders of complaints the list now shows closed (they may close without being opened again). */
export async function dropClosedReminders(closed: readonly string[]): Promise<void> {
  if (!closed.length) return;
  const gone = new Set(closed);
  const all = await Notifications.getAllScheduledNotificationsAsync();
  await Promise.all(all.filter((n) => gone.has(/^cx:(.+):\d$/.exec(n.identifier)?.[1] ?? "")).map((n) => Notifications.cancelScheduledNotificationAsync(n.identifier)));
}

export async function checkAlerts(now: number = Date.now()): Promise<void> {
  if (!alertsEnabled()) return;
  const s = strings();
  if (!(await ensureFreshSession())) {
    const raw = keystore.getItem(CREDS_KEY); // an older version's saved password: still honoured
    if (raw) {
      const { username, password } = JSON.parse(raw) as { username: string; password: string };
      await login(username, password);
    } else {
      // UPPCL's 60 days are up: say so once, instead of reminders silently stopping.
      if (keystore.getItem(SEEN.signin) !== "1") { await notify(s.signin_again_title, s.signin_again_body, "/"); keystore.setItem(SEEN.signin, "1"); }
      return;
    }
  }
  keystore.removeItem(SEEN.signin);
  const today = new Date(now).toDateString();
  const ym = new Date(now).toISOString().slice(0, 7);
  const day = (d: Date | string) => new Date(d).toLocaleDateString(s.locale, { weekday: "short", day: "numeric", month: "short" });
  const data = await getDashboard();
  let estimate = 0; // this month's projected bill (postpaid) or 30-day spend estimate (prepaid)

  if (data.site.connectionType === "postpaid") {
    const resp = await getLatestInvoice().catch(() => null);
    const inv = (resp?.data as MonthlyInvoice | undefined)?.invoice_id ? (resp!.data as MonthlyInvoice) : null;
    const q = derivePostpaid(data, { inv: inv ?? undefined }, now);
    estimate = q.projectedBill;
    // Last month's bill not out by the 10th: once a month (UPPCL bills every smart meter monthly since May 2026).
    if (q.billLate && keystore.getItem(SEEN.late) !== ym) {
      const prev = new Date(new Date(now).getFullYear(), new Date(now).getMonth() - 1, 1).toLocaleDateString(s.locale, { month: "long" });
      await notify(fill(s.bill_late_title, { month: prev }), fill(s.bill_late, { month: prev }), "/");
      keystore.setItem(SEEN.late, ym);
    }
    // Load above the sanctioned load: UPPCL then raises it, and the fixed charge with it. Once a month.
    if (q.demandPct !== null && q.demandPct >= 100 && keystore.getItem(SEEN.load) !== ym) {
      await notify(s.load_over_title, fill(s.load_over, { kw: q.sanctioned, peak: q.peakKw.toFixed(1) }), "/details");
      keystore.setItem(SEEN.load, ym);
    }
    if (inv) {
      const month = billingPeriod(inv.bill_dt).from.toLocaleDateString(s.locale, { month: "long" });
      const amount = rupees(Math.abs(Number(inv.bill_amt)), { decimals: 0 });
      // New bill: only when the id changes after we've seen one (never alert on the first check).
      const seenBill = keystore.getItem(SEEN.bill);
      if (seenBill && seenBill !== inv.invoice_id) {
        await notify(fill(s.bill_ready_title, { month }), fill(s.bill_ready_body, { amount, date: day(inv.due_dt) }), "/bills");
      }
      keystore.setItem(SEEN.bill, inv.invoice_id);
      // Due soon and still unpaid: once a day.
      const paid = Boolean((inv.payment_dt || "").trim());
      const daysLeft = daysBetween(new Date(now), inv.due_dt);
      if (!paid && daysLeft >= 0 && daysLeft <= DUE_DAYS && keystore.getItem(SEEN.due) !== today) {
        // "Bill due today" / "Bill due tomorrow", not "in 0 days" / "in 1 days" (UX-R17).
        await notify(daysLeft === 0 ? s.due_today_title : fill(daysLeft === 1 ? s.due_soon_title_one : s.due_soon_title, { n: daysLeft }), fill(s.due_soon_body, { amount, month, date: day(inv.due_dt) }), "/");
        keystore.setItem(SEEN.due, today);
      }
    }
  } else {
    const days = data.runway.days;
    estimate = derivePrepaid(data, undefined, undefined, undefined, now).next;
    if (days !== null && days <= ALERT_DAYS && keystore.getItem(SEEN.low) !== today) {
      const { recommendedAmount } = derivePrepaid(data, undefined, undefined, undefined, now);
      const coverUntil = new Date(now + ((data.balance.inr + recommendedAmount) / data.runway.avg_daily_spend) * 86400_000);
      await notify(
        fill(Math.floor(days) === 1 ? s.notif_title_one : s.notif_title, { n: Math.max(0, Math.floor(days)) }),
        fill(s.notif_body, { balance: rupees(data.balance.inr, { decimals: 0 }), amount: rupees(recommendedAmount, { decimals: 0 }), date: day(coverUntil) }),
        "/",
      );
      keystore.setItem(SEEN.low, today);
    }
    // Keep the widget fresh while the app is closed.
    if (days !== null) {
      const tone = Math.floor(days) <= 2 ? "critical" : Math.floor(days) <= ALERT_DAYS ? "warn" : "ok";
      const status = tone === "critical" ? s.widget_recharge_now : tone === "warn" ? s.widget_recharge_soon : s.widget_balance_ok;
      const balance = fill(s.balance_only, { balance: rupees(data.balance.inr, { decimals: 0 }) });
      saveSnapshot({
        label: s.balance_lasts, big: String(Math.floor(days)), unit: Math.floor(days) === 1 ? s.day : s.days,
        line: tone === "ok" ? balance : `${status} · ${balance}`, status, pay: tone !== "ok",
        tone, updated: new Date(now).toISOString(), lang: s.lang, locked: keystore.getItem(FINGERPRINT_KEY) === "1",
      });
    }
  }

  // Budget: once a month, when the estimate first goes over the user's amount.
  const budget = getBudget();
  if (budget && estimate > budget && keystore.getItem(SEEN.budget) !== ym) {
    await notify(fill(s.budget_notif_title, { amount: rupees(budget, { decimals: 0 }) }), fill(s.budget_notif_body, { proj: rupees(estimate, { decimals: 0 }) }), "/usage");
    keystore.setItem(SEEN.budget, ym);
  }

  // Planned power cut: once per distinct notice.
  const cut = await getDowntime().catch(() => null);
  const notice = String(cut?.data?.body || cut?.data?.title || "").trim();
  if (notice && keystore.getItem(SEEN.cut) !== notice) {
    await notify(s.cut_title, notice, "/");
    keystore.setItem(SEEN.cut, notice);
  }
}

// Must be defined at module scope so Android can run it with the app closed.
TaskManager.defineTask(TASK, async () => {
  try {
    await checkAlerts();
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false }),
});
