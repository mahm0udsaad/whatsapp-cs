import { useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { router } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useSessionStore } from "../../../lib/session-store";
import { managerColors } from "../../../components/manager-ui";
import { SalesCopilotSheet } from "../../../components/sales-copilot-sheet";
import { clampTranscript, parseRepNames } from "../../../lib/sales-copilot";
import type { SalesDraftInput } from "../../../lib/api";

/**
 * Paste mode for the sales copilot. The sales chats live in the WhatsApp
 * Business app, not in our inbox, so the rep copies the chat (or the text of
 * an "Export chat" without media) and pastes it here. Nothing is stored
 * except the draft log; nothing is sent.
 */
export default function SalesCopilotPasteScreen() {
  const member = useSessionStore((s) => s.activeMember);
  const restaurantId = member?.restaurant_id ?? "";
  const [transcript, setTranscript] = useState("");
  const [repNames, setRepNames] = useState(member?.full_name ?? "");
  const [notes, setNotes] = useState("");
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<Omit<SalesDraftInput, "kind" | "instruction" | "repName">>({});

  const start = () => {
    setSource({
      transcript: clampTranscript(transcript),
      restaurantId,
      repNames: parseRepNames(repNames),
      lead: notes.trim() ? { notes: notes.trim() } : undefined,
    });
    setOpen(true);
  };

  const firstRepName = parseRepNames(repNames)[0] ?? member?.full_name ?? null;

  return (
    <SafeAreaView style={styles.screen} edges={["top"]}>
      <View style={styles.header}>
        <Pressable onPress={() => router.back()} style={styles.backButton} accessibilityLabel="رجوع">
          <Ionicons name="arrow-forward" size={18} color="#FFFFFF" />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>مساعد المبيعات</Text>
          <Text style={styles.subtitle}>الصق محادثة من واتساب للأعمال واحصل على اقتراح للرسالة التالية</Text>
        </View>
      </View>

      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={{ flex: 1 }}
      >
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          <Text style={styles.label}>المحادثة</Text>
          <TextInput
            value={transcript}
            onChangeText={setTranscript}
            placeholder={"اضغط مطولاً والصق المحادثة هنا.\nاتركها فاضية إذا تبي أول رسالة لعميل جديد."}
            placeholderTextColor="#98A2B3"
            style={[styles.input, styles.transcript]}
            multiline
            textAlignVertical="top"
          />
          <Text style={styles.hint}>
            من واتساب للأعمال: حدد الرسائل ← نسخ، أو المزيد ← تصدير الدردشة ← بدون وسائط ثم انسخ النص.
            لا تلصق كلمات مرور أو رموز تحقق.
          </Text>

          <Text style={styles.label}>اسمك كما يظهر في المحادثة</Text>
          <TextInput
            value={repNames}
            onChangeText={setRepNames}
            placeholder="مثلاً: سلمى، Nehgz Hub"
            placeholderTextColor="#98A2B3"
            style={styles.input}
          />
          <Text style={styles.hint}>نستخدمه لنعرف أي الرسائل منك وأيها من العميل. افصل بين الأسماء بفاصلة.</Text>

          <Text style={styles.label}>ملاحظة عن العميل (اختياري)</Text>
          <TextInput
            value={notes}
            onChangeText={setNotes}
            placeholder="مثلاً: صالون نسائي في الرياض، كلمتها اليوم"
            placeholderTextColor="#98A2B3"
            style={styles.input}
            maxLength={400}
          />

          <Pressable
            onPress={start}
            disabled={!restaurantId}
            style={[styles.primaryButton, !restaurantId && { opacity: 0.5 }]}
          >
            <Ionicons name="sparkles" size={16} color="#FFFFFF" />
            <Text style={styles.primaryButtonText}>
              {transcript.trim() ? "اقترح الرسالة التالية" : "اقترح أول رسالة"}
            </Text>
          </Pressable>
          <Text style={styles.hint}>المساعد يقترح فقط. أنت تراجع الرسالة وترسلها بنفسك من واتساب.</Text>
        </ScrollView>
      </KeyboardAvoidingView>

      <SalesCopilotSheet
        visible={open}
        onClose={() => setOpen(false)}
        source={source}
        repName={firstRepName}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: managerColors.bg },
  header: {
    flexDirection: "row-reverse",
    alignItems: "center",
    columnGap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: managerColors.brand,
  },
  backButton: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255,255,255,0.16)",
  },
  title: { color: "#FFFFFF", fontSize: 17, fontWeight: "800", textAlign: "right" },
  subtitle: { marginTop: 2, color: "#D6DDF8", fontSize: 12, textAlign: "right" },
  body: { padding: 16, paddingBottom: 40 },
  label: {
    marginTop: 14,
    marginBottom: 6,
    color: managerColors.ink,
    fontSize: 13,
    fontWeight: "800",
    textAlign: "right",
  },
  input: {
    minHeight: 46,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: managerColors.border,
    backgroundColor: "#FFFFFF",
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: managerColors.ink,
    textAlign: "right",
  },
  transcript: { minHeight: 220, maxHeight: 360 },
  hint: { marginTop: 6, color: managerColors.muted, fontSize: 12, lineHeight: 18, textAlign: "right" },
  primaryButton: {
    marginTop: 22,
    minHeight: 52,
    flexDirection: "row-reverse",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderRadius: 15,
    backgroundColor: managerColors.brand,
  },
  primaryButtonText: { color: "#FFFFFF", fontSize: 15, fontWeight: "800" },
});
