/**
 * Dynamic suggested questions (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md
 * §7 A12, §14).
 *
 * Derived deterministically from the vehicle's stored state — no model call,
 * so suggestions are free, instant and can never presuppose data the
 * vehicle does not have. Results are cached per vehicle + data version.
 */
import type { AssistantLanguage } from "@Helpers/assistant-config.ts";
import type { VehicleState } from "@Helpers/assistant-context.ts";

export interface Suggestion {
  text: string;
  category:
    | "diagnostic"
    | "maintenance"
    | "live"
    | "history"
    | "safety"
    | "general";
  reason: string;
}

const LiveSources = new Set([
  "live_data_dashboard",
  "sensor_details",
  "vehicle_health_baseline",
]);

export const buildSuggestions = (
  state: VehicleState,
  language: AssistantLanguage,
  options: { source?: string | null; followUps?: string[] } = {},
): Suggestion[] => {
  const Ar = language === "ar";
  const Items: Suggestion[] = [];
  const add = (
    category: Suggestion["category"],
    ar: string,
    en: string,
    reasonAr: string,
    reasonEn: string,
  ) =>
    Items.push({
      category,
      text: Ar ? ar : en,
      reason: Ar ? reasonAr : reasonEn,
    });

  for (const Text of options.followUps ?? []) {
    Items.push({
      category: "general",
      text: Text,
      reason: Ar ? "متابعة للمحادثة" : "Conversation follow-up",
    });
  }

  const Active = state.activeCodes[0];
  if (Active) {
    add(
      "diagnostic",
      `ما الذي قد يكون سبب العطل ${Active}؟`,
      `What could have caused ${Active}?`,
      "عطل نشط",
      "Active fault",
    );
    add(
      "diagnostic",
      "ما الفحوصات التشخيصية التي يجب إجراؤها؟",
      "Which diagnostic tests should be performed?",
      "عطل نشط",
      "Active fault",
    );
    if (state.recentCodes.length > 1) {
      add(
        "history",
        "هل لهذا العطل علاقة بمشاكل سابقة؟",
        "Is this fault related to previous problems?",
        "سجل أعطال سابق",
        "Previous fault history",
      );
    }
  }

  const Returned = state.returnedCodes[0];
  if (Returned) {
    add(
      "history",
      `لماذا عاد العطل ${Returned}؟`,
      `Why has ${Returned} returned?`,
      "عطل عاد بعد مسحه",
      "Fault returned after clearing",
    );
  }

  if (state.dueItems > 0) {
    add(
      "maintenance",
      "ما الصيانة المستحقة الآن وكم بقي على موعدها؟",
      "Which maintenance is due and how much distance is left?",
      "بند صيانة مستحق",
      "Maintenance item due",
    );
  }

  if (state.deviations > 0) {
    add(
      "history",
      "لماذا تغيّر أداء بعض الحساسات عن المعتاد؟",
      "Why has some sensors' behaviour changed from normal?",
      "انحراف عن خط الأساس",
      "Baseline deviation",
    );
  }

  if (
    state.score !== null &&
    (state.score < 70 ||
      (state.previousScore !== null && state.previousScore - state.score >= 5))
  ) {
    add(
      "history",
      "لماذا انخفضت درجة صحة مركبتي؟",
      "Why has my vehicle's health score decreased?",
      "درجة صحة منخفضة",
      "Low health score",
    );
  }

  if (LiveSources.has(options.source ?? "")) {
    add(
      "live",
      "هل حرارة المحرك الحالية طبيعية؟",
      "Is my current engine temperature normal?",
      "بيانات حية",
      "Live data",
    );
    add(
      "live",
      "هل جهد البطارية طبيعي؟",
      "Is my battery voltage normal?",
      "بيانات حية",
      "Live data",
    );
  }

  if (Active && Items.length < 8) {
    add(
      "safety",
      "هل يجب أن أتوقف عن القيادة بسبب هذا العطل؟",
      "Should I stop driving because of this fault?",
      "عطل نشط",
      "Active fault",
    );
  }

  // General fallbacks that presuppose nothing (§14 "Not enough data").
  add(
    "general",
    "ما الصيانة التي تنصح بها لمركبتي؟",
    "What maintenance do you recommend for my vehicle?",
    "سؤال عام",
    "General question",
  );
  add(
    "general",
    "ماذا يجب أن أخبر الفني عن حالة مركبتي؟",
    "What should I tell my mechanic about my vehicle?",
    "سؤال عام",
    "General question",
  );
  add(
    "general",
    "كيف أحافظ على مركبتي في حالة جيدة؟",
    "How can I keep my vehicle in good condition?",
    "سؤال عام",
    "General question",
  );
  if (!state.sessions) {
    add(
      "general",
      "كيف أبدأ أول فحص لمركبتي؟",
      "How do I run my vehicle's first scan?",
      "لا توجد فحوصات مخزنة",
      "No stored scans",
    );
  }

  const Seen = new Set<string>();
  return Items.filter((item) => {
    if (Seen.has(item.text)) return false;
    Seen.add(item.text);
    return true;
  }).slice(0, 8);
};
