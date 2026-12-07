import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useMutation } from "@tanstack/react-query";
import { Ionicons } from "@expo/vector-icons";
import {
  draftSalesMessage,
  sendSalesDraftFeedback,
  type SalesDraftInput,
  type SalesDraftResponse,
} from "../lib/api";
import { KIND_CHOICES, situationLabel, type KindChoice } from "../lib/sales-copilot";
import { managerColors } from "./manager-ui";

/**
 * مساعد المبيعات: drafts the next sales message. It NEVER sends. In a
 * conversation the rep taps "استخدم" and the text goes into the composer;
 * in paste mode (no onUse) the rep shares or copies the text out to the
 * WhatsApp Business app themselves.
 */
export function SalesCopilotSheet({
  visible,
  onClose,
  source,
  repName,
  onUse,
  autoGenerate = true,
}: {
  visible: boolean;
  onClose: () => void;
  /** Either { conversationId } or { transcript, restaurantId, repNames, lead }. */
  source: Omit<SalesDraftInput, "kind" | "instruction" | "repName">;
  repName?: string | null;
  onUse?: (text: string, meta: { draftId: string | null; variantIndex: number }) => void;
  /** Generate as soon as the sheet opens (conversation mode). */
  autoGenerate?: boolean;
}) {
  const [kind, setKind] = useState<KindChoice>("auto");
  const [instruction, setInstruction] = useState("");
  const [result, setResult] = useState<SalesDraftResponse | null>(null);
  const [rejected, setRejected] = useState(false);
  const generatedForOpen = useRef(false);

  const mutation = useMutation({
    mutationFn: (k: KindChoice) =>
      draftSalesMessage({
        ...source,
        kind: k === "auto" ? undefined : k,
        instruction: instruction.trim() || undefined,
        repName: repName?.trim() || undefined,
      }),
    onSuccess: (r) => {
      setResult(r);
      setRejected(false);
    },
  });

  useEffect(() => {
    if (!visible) {
      generatedForOpen.current = false;
      return;
    }
    if (autoGenerate && !generatedForOpen.current) {
      generatedForOpen.current = true;
      setResult(null);
      setKind("auto");
      setInstruction("");
      mutation.mutate("auto");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, autoGenerate]);

  const generate = (k: KindChoice = kind) => {
    setKind(k);
    mutation.mutate(k);
  };

  const rejectAll = () => {
    if (result?.draftId) {
      void sendSalesDraftFeedback(result.draftId, { status: "rejected" }).catch(() => {});
    }
    setRejected(true);
  };

  const share = async (text: string, index: number) => {
    try {
      const r = await Share.share({ message: text });
      if (r.action === Share.sharedAction && result?.draftId) {
        void sendSalesDraftFeedback(result.draftId, {
          status: "used",
          chosenVariant: index,
          finalText: text,
        }).catch(() => {});
      }
    } catch {
      // The share sheet failing is not worth an alert: the text is selectable.
    }
  };

  const errorMessage =
    mutation.error instanceof Error ? mutation.error.message : mutation.error ? "تعذّر إنشاء الاقتراح" : null;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={(e) => e.stopPropagation()}>
          <View style={styles.handle} />
          <View style={styles.titleRow}>
            <View style={styles.titleIcon}>
              <Ionicons name="sparkles" size={18} color={managerColors.brand} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>اقتراح رسالة</Text>
              <Text style={styles.subtitle}>
                {result ? situationLabel(result.situation) : "مساعد المبيعات — مسودة فقط، أنت ترسل"}
              </Text>
            </View>
          </View>

          <View style={styles.chipRow}>
            {KIND_CHOICES.map((c) => (
              <Pressable
                key={c.value}
                onPress={() => generate(c.value)}
                disabled={mutation.isPending}
                style={[styles.chip, kind === c.value && styles.chipActive]}
              >
                <Text style={[styles.chipText, kind === c.value && styles.chipTextActive]}>
                  {c.label}
                </Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.instructionRow}>
            <TextInput
              value={instruction}
              onChangeText={setInstruction}
              placeholder="توجيه اختياري: مثلاً اعرض التجربة المجانية"
              placeholderTextColor="#98A2B3"
              style={styles.instructionInput}
              maxLength={300}
              onSubmitEditing={() => generate()}
              returnKeyType="send"
            />
            <Pressable
              onPress={() => generate()}
              disabled={mutation.isPending}
              style={styles.regenButton}
              accessibilityLabel="اقترح من جديد"
            >
              <Ionicons name="refresh" size={18} color="#FFFFFF" />
            </Pressable>
          </View>

          <ScrollView style={styles.results} contentContainerStyle={{ paddingBottom: 8 }}>
            {mutation.isPending ? (
              <View style={styles.center}>
                <ActivityIndicator color={managerColors.brand} />
                <Text style={styles.muted}>نجهّز لك اقتراحات من محادثات ناجحة…</Text>
              </View>
            ) : errorMessage ? (
              <View style={styles.center}>
                <Text style={styles.errorText}>{errorMessage}</Text>
                <Pressable onPress={() => generate()} style={styles.secondaryButton}>
                  <Text style={styles.secondaryButtonText}>حاول مرة أخرى</Text>
                </Pressable>
              </View>
            ) : result ? (
              <>
                {result.warnings.map((w) => (
                  <View key={w} style={styles.warningBox}>
                    <Ionicons name="warning-outline" size={15} color={managerColors.warning} />
                    <Text style={styles.warningText}>{w}</Text>
                  </View>
                ))}
                {result.variants.length === 0 ? (
                  <Text style={styles.muted}>ما طلع اقتراح مناسب. جرّب توجيه أو نوع ثاني.</Text>
                ) : null}
                {result.variants.map((v, i) => (
                  <View key={`${i}-${v.text.slice(0, 12)}`} style={styles.card}>
                    <Text selectable style={styles.cardText}>
                      {v.text}
                    </Text>
                    {v.rationale ? <Text style={styles.rationale}>{v.rationale}</Text> : null}
                    {v.warnings.map((w) => (
                      <Text key={w} style={styles.cardWarning}>
                        ⚠︎ {w}
                      </Text>
                    ))}
                    <View style={styles.cardActions}>
                      {onUse ? (
                        <Pressable
                          onPress={() => onUse(v.text, { draftId: result.draftId, variantIndex: i })}
                          style={styles.useButton}
                        >
                          <Ionicons name="create-outline" size={16} color="#FFFFFF" />
                          <Text style={styles.useButtonText}>استخدم</Text>
                        </Pressable>
                      ) : (
                        <Pressable onPress={() => void share(v.text, i)} style={styles.useButton}>
                          <Ionicons name="share-outline" size={16} color="#FFFFFF" />
                          <Text style={styles.useButtonText}>نسخ / مشاركة</Text>
                        </Pressable>
                      )}
                    </View>
                  </View>
                ))}
                {result.variants.length > 0 ? (
                  rejected ? (
                    <Text style={styles.muted}>شكراً، سجّلنا إن الاقتراحات ما ناسبت.</Text>
                  ) : (
                    <Pressable onPress={rejectAll} style={styles.rejectLink}>
                      <Text style={styles.rejectText}>ولا وحدة مناسبة</Text>
                    </Pressable>
                  )
                ) : null}
              </>
            ) : (
              <View style={styles.center}>
                <Pressable onPress={() => generate()} style={styles.primaryButton}>
                  <Ionicons name="sparkles" size={16} color="#FFFFFF" />
                  <Text style={styles.primaryButtonText}>اقترح</Text>
                </Pressable>
              </View>
            )}
          </ScrollView>

          <Pressable onPress={onClose} style={styles.closeButton}>
            <Text style={styles.closeButtonText}>إغلاق</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(8, 16, 57, 0.42)" },
  sheet: {
    maxHeight: "88%",
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    backgroundColor: managerColors.surface,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 28,
  },
  handle: {
    alignSelf: "center",
    width: 38,
    height: 4,
    borderRadius: 4,
    marginBottom: 18,
    backgroundColor: "#C7D0EA",
  },
  titleRow: { flexDirection: "row-reverse", alignItems: "center", columnGap: 10, marginBottom: 12 },
  titleIcon: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#EEF2FF",
  },
  title: { color: managerColors.ink, fontSize: 18, fontWeight: "800", textAlign: "right" },
  subtitle: { marginTop: 2, color: managerColors.muted, fontSize: 12, textAlign: "right" },
  chipRow: { flexDirection: "row-reverse", flexWrap: "wrap", gap: 8, marginBottom: 10 },
  chip: {
    borderRadius: 999,
    borderWidth: 1,
    borderColor: "#D6DDF8",
    backgroundColor: "#F5F7FF",
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  chipActive: { borderColor: managerColors.brand, backgroundColor: managerColors.brand },
  chipText: { color: managerColors.muted, fontSize: 12, fontWeight: "700" },
  chipTextActive: { color: "#FFFFFF" },
  instructionRow: { flexDirection: "row-reverse", alignItems: "center", gap: 8, marginBottom: 12 },
  instructionInput: {
    flex: 1,
    minHeight: 44,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#E2E7FA",
    backgroundColor: "#F8FAFF",
    paddingHorizontal: 12,
    fontSize: 13,
    color: managerColors.ink,
    textAlign: "right",
  },
  regenButton: {
    width: 44,
    height: 44,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: managerColors.brand,
  },
  results: { flexGrow: 0 },
  center: { alignItems: "center", gap: 10, paddingVertical: 24 },
  muted: { color: managerColors.muted, fontSize: 13, textAlign: "center", marginVertical: 8 },
  errorText: { color: managerColors.danger, fontSize: 13, textAlign: "center" },
  warningBox: {
    flexDirection: "row-reverse",
    alignItems: "flex-start",
    gap: 6,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#FDE68A",
    backgroundColor: "#FFFBEB",
    padding: 10,
    marginBottom: 8,
  },
  warningText: { flex: 1, color: "#92400E", fontSize: 12, lineHeight: 18, textAlign: "right" },
  card: {
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#E2E7FA",
    backgroundColor: "#FFFFFF",
    padding: 14,
    marginBottom: 10,
  },
  cardText: { color: managerColors.ink, fontSize: 15, lineHeight: 24, textAlign: "right" },
  rationale: { marginTop: 8, color: managerColors.muted, fontSize: 12, textAlign: "right" },
  cardWarning: { marginTop: 4, color: "#B45309", fontSize: 12, textAlign: "right" },
  cardActions: { flexDirection: "row-reverse", marginTop: 10 },
  useButton: {
    flexDirection: "row-reverse",
    alignItems: "center",
    gap: 6,
    borderRadius: 12,
    backgroundColor: managerColors.brand,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  useButtonText: { color: "#FFFFFF", fontSize: 13, fontWeight: "800" },
  rejectLink: { alignSelf: "center", paddingVertical: 8 },
  rejectText: { color: managerColors.muted, fontSize: 12, textDecorationLine: "underline" },
  primaryButton: {
    flexDirection: "row-reverse",
    alignItems: "center",
    gap: 6,
    minHeight: 48,
    borderRadius: 15,
    backgroundColor: managerColors.brand,
    paddingHorizontal: 24,
  },
  primaryButtonText: { color: "#FFFFFF", fontSize: 15, fontWeight: "800" },
  secondaryButton: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: managerColors.brand,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  secondaryButtonText: { color: managerColors.brand, fontSize: 13, fontWeight: "700" },
  closeButton: { marginTop: 8, minHeight: 44, alignItems: "center", justifyContent: "center" },
  closeButtonText: { color: managerColors.muted, fontSize: 14, fontWeight: "700" },
});
