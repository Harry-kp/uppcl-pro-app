/**
 * Pay bill: a bottom sheet over Home (design: "Bijli Saathi Recharge" mockup, postpaid sheet) —
 * bill + due date, the amount due, one Pay button, "Pay a different amount" folded away.
 * Pay the electricity bill inside the app, using UPPCL's own payment flow (BillDesk):
 * bill details → amount → signed BillDesk form, posted in a WebView → UPPCL's result page
 * (pgresponse?refNo=…) → receipt. See docs/payment-reverse-engineering.md.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Linking, Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewNavigation } from "react-native-webview";
import { mutate, useDashboard } from "@shared/api";
import {
  getPaymentReceipt, getPayBillDetails, onTimeSaving, payAmountError, startBillPayment,
  type PayBillHome, type PaymentReceipt, type PayType,
} from "@shared/payment";
import { platform } from "@shared/platform";
import { billingPeriod, parseUppclDate, rupees } from "@shared/utils";
import { UPPCL_SMART_URL } from "../src/boot";
import { ErrorNote } from "../src/errors";
import { useI18n } from "../src/i18n";
import { radius, useColors } from "../src/theme";
import { Spinner, Button, Insight, Segmented, Skeleton, SlowNote, Txt, familyFor, Field } from "../src/ui";
import { Icon } from "../src/icons";
import { appLinkFor, openLink } from "../src/links";
import { JUST_PAID_KEY, keystore } from "../src/boot";
import qrcode from "qrcode-generator";
import Svg, { Path } from "react-native-svg";

type Gateway = { url: string; message: string; trackId: string };

export default function Pay() {
  const c = useColors();
  const { t, locale, lang } = useI18n();
  const { data: dash } = useDashboard();
  const [home, setHome] = useState<PayBillHome | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [type, setType] = useState<PayType>("1");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [gatewayReady, setGatewayReady] = useState(false); // BillDesk's page has drawn: drop our loading screen
  const [payError, setPayError] = useState<unknown>(null);
  const [gateway, setGateway] = useState<Gateway | null>(null);
  const [trackId, setTrackId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<PaymentReceipt | null>(null);
  const [checking, setChecking] = useState(false);
  const [custom, setCustom] = useState(false); // "Pay a different amount" opened
  const gatewayOpen = useRef(false); // BillDesk page showing; guards against handling its return twice
  const [upiNote, setUpiNote] = useState<"opened" | "none" | null>(null); // handed BillDesk's UPI request to a UPI app
  const [upiLink, setUpiLink] = useState<string | null>(null); // that request, for the QR (scan from another phone)
  const [showQr, setShowQr] = useState(false);

  // BillDesk's "pay with a UPI app" sends upi:// or intent:// links. A WebView can't open those (it showed an
  // error page, so UPI apps never opened); hand them to the phone, which opens GPay / PhonePe / Paytm with
  // the amount filled in. The BillDesk page stays open and confirms by itself when the user comes back.
  // The WebView gets originWhitelist ["*"] so every link reaches here: its own whitelist handling asks
  // Linking.canOpenURL first, which says "no" for upi:// on Android 11+ (package visibility), so UPI apps never
  // opened even when installed. openURL itself works. Loads only https pages; never file:/javascript:.
  function allowLoad(url: string): boolean {
    if (/^(https:|about:blank|data:text\/html|blob:https:)/i.test(url)) return true;
    const target = appLinkFor(url);
    if (target && !/^(javascript|file|content|http):/i.test(target)) {
      if (/^upi:/i.test(target)) setUpiLink(target);
      // No UPI app on this phone: show the same request as a QR straight away.
      Linking.openURL(target).then(() => setUpiNote("opened"), () => { setUpiNote("none"); if (/^upi:/i.test(target)) setShowQr(true); });
    }
    return false;
  }

  useEffect(() => {
    getPayBillDetails()
      .then((h) => {
        setHome(h);
        const payable = Math.ceil(Number(h.payableAmt ?? 0));
        setType(payable > 0 ? "1" : "3");
        setAmount(payable > 0 ? String(payable) : "1000");
      })
      .catch((e) => setLoadError(e));
  }, []);

  const payable = Math.ceil(Number(home?.payableAmt ?? 0));
  const n = Number(amount);
  const rule = home && amount ? payAmountError(home, type, n) : null;
  const due = parseUppclDate(home?.customerDetailsDTO?.dueDate);

  async function pay() {
    if (!home || rule) return;
    setBusy(true);
    setPayError(null);
    try {
      const g = await startBillPayment(home, type, n);
      setTrackId(g.trackId);
      gatewayOpen.current = true;
      setGateway(g);
    } catch (e) {
      setPayError(e);
    } finally {
      setBusy(false);
    }
  }

  // UPPCL sends the browser back to its result page; that's our cue to close BillDesk and check.
  function onNav(nav: WebViewNavigation) {
    if (!/pgresponse/i.test(nav.url) || !gatewayOpen.current) return;
    gatewayOpen.current = false; // both WebView callbacks can report the same URL
    const ref = /refNo=([^&#]+)/i.exec(nav.url)?.[1];
    setGateway(null);
    void check(ref ? decodeURIComponent(ref) : trackId);
  }

  async function check(id: string | null) {
    if (!id) return;
    setChecking(true);
    setReceipt((r) => r ?? { status: "pending" });
    // BillDesk can take a few seconds to confirm; ask a few times before calling it pending.
    for (let i = 0; i < 4; i++) {
      const r = await getPaymentReceipt(id).catch(() => null);
      if (r) setReceipt(r);
      if (r?.status === "success") keystore.setItem(JUST_PAID_KEY, JSON.stringify({ amount: Number(r.amount) || n, at: Date.now() }));
      if (r && r.status !== "pending") break;
      if (i < 3) await new Promise((ok) => setTimeout(ok, 4000));
    }
    setChecking(false);
    void mutate((k) => typeof k === "string" && /^\/(dashboard|balance|payments|bills)/.test(k)); // refresh dues and history
  }

  if (receipt) return <Result receipt={receipt} checking={checking} onCheck={() => void check(trackId)} />;
  if (loadError) {
    return (
      <SheetFrame title={t("pay_title")}>
        <ErrorNote error={loadError} />
        <Button label={t("pay_on_smart")} kind="soft" onPress={() => openLink(UPPCL_SMART_URL)} />
      </SheetFrame>
    );
  }
  if (!home) return <SheetFrame title={t("pay_title")}><Skeleton w="45%" h={14} /><Skeleton w="55%" h={40} /><Skeleton h={52} r={14} /><SlowNote loading /></SheetFrame>;

  const ruleText = rule === "min_due" ? t("pay_rule_min", { amount: rupees(payable, { decimals: 0 }) })
    : rule === "part_range" ? t("pay_rule_part", { min: rupees(Math.ceil(payable * (home.customerDetailsDTO?.purposeOfSupply === "LMV1" ? 0.1 : 0.25)), { decimals: 0 }), max: rupees(payable, { decimals: 0 }) })
    : rule === "advance_1000" ? t("pay_rule_advance")
    : rule === "whole" ? t("pay_rule_whole") : null;

  // Real payments post UPPCL's signed form to BillDesk; dev test scenarios can serve a fake gateway page.
  let gatewayHtml = gateway ? autoPostForm(gateway) : "";
  if (gateway) gatewayHtml = (platform.mock?.(`gateway:${gateway.url}`) as string | undefined) ?? gatewayHtml; // data seam: sample data (src/demo.ts)
  const billDate = parseUppclDate(home.customerDetailsDTO?.billDate);
  const billMonth = billDate ? billingPeriod(billDate).from.toLocaleDateString(locale, { month: "long", year: "numeric" }) : null;
  const acctTail = dash ? String(dash.site.connectionId) : "";
  const editing = custom || payable === 0; // nothing due → advance payment needs an amount
  // Nothing due, and the last bill is from an earlier month: last month's bill simply isn't out yet. Say so,
  // or an advance payment reads like paying the bill (the same estimate Home shows).
  const onTime = payable > 0 ? onTimeSaving(home) : null;
  const now = new Date();
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const awaiting = payable === 0 && billDate && billingPeriod(billDate).from < lastMonth
    ? lastMonth.toLocaleDateString(locale, { month: "long" }) : null;

  const dueText = payable > 0 && due ? t("due_on", { date: due.toLocaleDateString(locale, { day: "numeric", month: "short" }) }) : null;
  // One action per sheet: the amount, one Pay button, one quiet "different amount" link. Everything else is a caption.
  return (
    <SheetFrame title={payable > 0 && billMonth ? t("pay_title_month", { month: billMonth }) : t("pay_title")}
      sub={[dueText, t("meter_only", { id: acctTail })].filter(Boolean).join(" · ")} locked={busy}>{/* the full number, as on Home and the bill: the one thing people check before paying (UX-R10) */}
      <View style={{ alignItems: "center", gap: 4, paddingVertical: 8 }}>
        {payable > 0 ? (
          <Txt v="hero" numeric color="big" style={{ fontSize: 48, lineHeight: 52 }}>₹{rupees(payable, { decimals: 0 })}</Txt>
        ) : <Txt v="heading">{t("nothing_due")}</Txt>}
        {/* UPPCL's on-time rebate is already in this amount (bill portal's payableAmt). Its deadline is the due date,
            already in the caption above: don't repeat it. */}
        {!!onTime && (
          <View style={styles.note}>
            <Icon name="savings" size={16} color={c.ok} />
            <Txt v="caption" color="ok">{t("pay_rebate_line", { saving: rupees(onTime.saving, { decimals: 0 }) })}</Txt>
          </View>
        )}
      </View>
      {!!awaiting && <Insight tone="accent" icon="event" text={t("pay_awaiting_bill", { month: awaiting })} />}

      {editing && (
        <View style={{ gap: 8 }}>
          {payable > 0 ? (
            <Segmented<PayType> value={type} onChange={(v) => { setType(v); setAmount(String(payable)); }}
              options={[{ value: "1", label: t("pay_full") }, { value: "2", label: t("pay_part") }]} />
          ) : (
            <Txt v="caption" color="muted">{t("pay_advance_note")}</Txt>
          )}
          <View style={styles.amountRow}>
            <Txt v="title" color="muted">₹</Txt>
            <Field value={amount} onChangeText={(v) => setAmount(v.replace(/[^0-9]/g, "").slice(0, 7))} keyboardType="number-pad"
              accessibilityLabel={t("pay_amount")}
              warn={!!rule} style={[styles.input, { fontFamily: familyFor("bold", lang === "hi") }]} />
          </View>
          {ruleText && (
            <View style={styles.note}>
              <Icon name="warning" size={16} color={c.warn} />
              <Txt v="caption" color="warn" style={{ flex: 1 }}>{ruleText}</Txt>
            </View>
          )}
        </View>
      )}

      {!!payError && <ErrorNote error={payError} compact />}
      {/* Busy says what's happening ("Opening BillDesk…"), and the sheet can't be dismissed mid-request. */}
      <Button label={busy ? t("pay_opening") : t("pay_cta", { amount: rupees(n || 0, { decimals: 0 }) })} onPress={pay} busy={busy} disabled={!!rule || !n} />
      <View style={styles.foot}>
        <View style={[styles.note, { flex: 1 }]}>
          <Icon name="lock" size={14} color={c.muted} />
          <Txt v="caption" color="muted" style={{ flexShrink: 1 }}>{t("pay_billdesk_short")}</Txt>
        </View>
        {!editing && !busy && (
          <Pressable accessibilityRole="button" onPress={() => setCustom(true)} hitSlop={10} style={{ minHeight: 48, justifyContent: "center" }}>
            <Txt v="label" color="primary" weight="semibold">{t("pay_other_amount")}</Txt>
          </Pressable>
        )}
      </View>

      <Modal visible={!!gateway} animationType="slide" onRequestClose={() => setGateway(null)} onShow={() => { setGatewayReady(false); setUpiNote(null); setUpiLink(null); setShowQr(false); }}>
        <View style={[styles.sheetHead, { backgroundColor: c.surface, borderBottomColor: c.line }]}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} onPress={() => setGateway(null)} hitSlop={10} style={styles.close}>
            <Icon name="arrowBack" size={22} color={c.text} />
          </Pressable>
          <Icon name="lock" size={16} color={c.ok} />
          <Txt v="label" weight="semibold" style={{ flex: 1 }}>{t("pay_secure_billdesk")}</Txt>
        </View>
        {gateway && gatewayReady && (
          <View style={[styles.tip, { backgroundColor: upiNote === "none" ? c.criticalSoft : c.pill }]}>
            <Icon name={upiNote === "opened" ? "schedule" : upiNote === "none" ? "warning" : "info"} size={16} color={upiNote === "none" ? c.critical : c.pillText} />
            <Txt v="caption" color={upiNote === "none" ? "critical" : "pillText"} style={{ flex: 1 }}>
              {upiNote === "opened" ? t("pay_upi_back") : upiNote === "none" ? t("pay_upi_none") : t("pay_upi_tip")}
            </Txt>
            {!!upiLink && !showQr && (
              <Pressable accessibilityRole="button" onPress={() => setShowQr(true)} hitSlop={10} style={{ minHeight: 48, justifyContent: "center" }}>
                <Txt v="label" weight="semibold" color={upiNote === "none" ? "critical" : "pillText"}>{t("pay_show_qr")}</Txt>
              </Pressable>
            )}
          </View>
        )}
        {!!upiLink && showQr && <UpiQrCard link={upiLink} onClose={() => setShowQr(false)} />}
        {gateway && (
          <WebView
            source={{ html: gatewayHtml }}
            originWhitelist={["*"]} // every link goes through allowLoad (see above)
            // Catch UPPCL's result URL before it loads: we show our own result instead of their page.
            onShouldStartLoadWithRequest={(req) => {
              if (/pgresponse/i.test(req.url)) { onNav({ url: req.url } as WebViewNavigation); return false; }
              return allowLoad(req.url);
            }}
            onNavigationStateChange={onNav}
            // Our auto-post form loads instantly; BillDesk's page then shows a grey screen for seconds while its
            // script starts. Keep our own loading screen until BillDesk's page has loaded and had a moment to draw.
            // ponytail: fixed 700 ms after load; a message from BillDesk's page would be exact, add if it flickers.
            onLoadEnd={(e) => { if (/^https:/.test(e.nativeEvent.url)) setTimeout(() => setGatewayReady(true), 700); }}
            javaScriptEnabled
            setSupportMultipleWindows={false}
          />
        )}
        {gateway && !gatewayReady && (
          <View style={[StyleSheet.absoluteFill, styles.loading, { top: 100, backgroundColor: c.bg }]}>
            <Spinner size={36} />
            <Txt v="body" weight="semibold">{t("pay_opening")}</Txt>
            <Txt v="caption" color="muted">{t("pay_opening_sub")}</Txt>
          </View>
        )}
      </Modal>
    </SheetFrame>
  );
}

/** The route renders as a transparent modal (see app/_layout.tsx): dimmed Home behind, sheet at the bottom. */
function SheetFrame({ title, sub, locked, children }: { title: string; sub?: string; locked?: boolean; children: ReactNode }) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, justifyContent: "flex-end" }}>
      <Pressable accessibilityLabel="Close" onPress={() => !locked && router.back()} style={[StyleSheet.absoluteFill, { backgroundColor: c.scrim }]} />
      <View style={[styles.sheet, { backgroundColor: c.surface, paddingBottom: 16 + insets.bottom }]}>
        <View style={[styles.grabber, { backgroundColor: c.line }]} />
        <ScrollView keyboardShouldPersistTaps="handled" bounces={false} contentContainerStyle={{ gap: 12 }}>
          <View style={{ gap: 2 }}>
            <Txt v="heading">{title}</Txt>
            {!!sub && <Txt v="caption" color="muted" numeric>{sub}</Txt>}
          </View>
          {children}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}

/** The same one-field form the official site posts to BillDesk. */
function autoPostForm({ url, message }: Gateway): string {
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<!doctype html><html><body onload="document.forms[0].submit()"><form method="POST" action="${esc(url)}"><input type="hidden" name="msg" value="${esc(message)}"/></form></body></html>`;
}

function Result({ receipt, checking, onCheck }: { receipt: PaymentReceipt; checking: boolean; onCheck: () => void }) {
  const c = useColors();
  const { t } = useI18n();
  const tone = receipt.status === "success" ? "ok" : receipt.status === "failed" ? "critical" : "warn";
  return (
    <SheetFrame title={t("pay_title")}>
      <View style={{ alignItems: "center", gap: 10, paddingVertical: 12 }}>
        {checking ? <Spinner size={28} /> : (
          <Icon name={receipt.status === "success" ? "checkCircle" : receipt.status === "pending" ? "schedule" : "warning"} size={48} color={c[tone]} />
        )}
        <Txt v="title" style={{ textAlign: "center" }}>
          {checking ? t("pay_checking") : receipt.status === "success" ? t("pay_done") : receipt.status === "failed" ? t("pay_failed") : t("pay_pending")}
        </Txt>
        {!!receipt.amount && <Txt v="value" numeric>₹{rupees(Number(receipt.amount), { decimals: 0 })}</Txt>}
        {!!receipt.ref && <Txt v="caption" color="muted">{t("pay_ref", { ref: receipt.ref })}</Txt>}
        <Txt v="caption" color="muted" style={{ textAlign: "center" }}>
          {receipt.status === "success" ? t("pay_done_desc") : receipt.status === "failed" ? t("pay_failed_desc") : t("pay_pending_desc")}
        </Txt>
      </View>
      {receipt.status === "success" && receipt.pdfBase64 && (
        <Button label={t("receipt_pdf")} kind="soft" onPress={() => platform.savePdf(receipt.pdfBase64!, `uppcl-receipt-${receipt.ref ?? "payment"}.pdf`)} />
      )}
      {receipt.status === "pending" && !checking && <Button label={t("pay_check_again")} kind="soft" onPress={onCheck} />}
      <Button label={t("done")} kind={receipt.status === "success" ? "primary" : "soft"} onPress={() => router.back()} />
    </SheetFrame>
  );
}

const styles = StyleSheet.create({
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 16, paddingTop: 8, maxHeight: "92%" },
  grabber: { width: 36, height: 4, borderRadius: 2, alignSelf: "center", marginBottom: 8 },
  amountRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  input: { flex: 1, borderWidth: 1.5, fontSize: 24, minHeight: 56 },
  note: { flexDirection: "row", alignItems: "center", gap: 6 },
  foot: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 40 },
  qrWrap: { position: "absolute", left: 0, right: 0, bottom: 0, top: 100, alignItems: "center", justifyContent: "center", padding: 16, zIndex: 2 },
  qrCard: { alignItems: "center", gap: 10, padding: 20, borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, width: "100%", maxWidth: 360 },
  tip: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 10 },
  loading: { alignItems: "center", justifyContent: "center", gap: 10, padding: 24 },
  sheetHead: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 48, paddingBottom: 10, paddingHorizontal: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  close: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
});

/**
 * BillDesk's own UPI request for this order (upi://pay?pa=…&am=…&tr=…) as a QR: scan it with any UPI app on
 * another phone. Same payment as tapping the UPI app; BillDesk's page underneath confirms it by itself.
 */
function UpiQrCard({ link, onClose }: { link: string; onClose: () => void }) {
  const c = useColors();
  const { t } = useI18n();
  const q = new URLSearchParams(link.split("?")[1] ?? "");
  const qr = qrcode(0, "M");
  qr.addData(link);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
  return (
    <View style={[styles.qrWrap, { backgroundColor: c.bg }]}>
      <View style={[styles.qrCard, { backgroundColor: c.surface, borderColor: c.line }]}>
        <Txt v="heading" style={{ textAlign: "center" }}>{t("pay_qr_title")}</Txt>
        <View style={{ backgroundColor: "#FFFFFF", padding: 8, borderRadius: 12 }}>
          <Svg width={240} height={240} viewBox={`0 0 ${n + 8} ${n + 8}`}>
            <Path d={d} fill="#000000" />
          </Svg>
        </View>
        <Txt v="value" numeric>₹{q.get("am") ?? ""}</Txt>
        <Txt v="caption" color="muted" style={{ textAlign: "center" }}>{t("pay_qr_to", { name: q.get("pn") ?? "UPPCL", vpa: q.get("pa") ?? "" })}</Txt>
        <Txt v="caption" color="muted" style={{ textAlign: "center" }}>{t("pay_qr_note")}</Txt>
        <Button kind="soft" label={t("pay_qr_hide")} onPress={onClose} />
      </View>
    </View>
  );
}
