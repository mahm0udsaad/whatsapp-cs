import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionSheetIOS,
  Alert,
  FlatList,
  Linking,
  Modal,
  Platform,
  StyleSheet,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import { ar } from "date-fns/locale";
import { Ionicons } from "@expo/vector-icons";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import {
  asArray,
  analyzeCustomerSatisfaction,
  claimConversation,
  createLabel,
  getTeamRoster,
  listLabels,
  reassignConversation,
  replyToConversation,
  setConversationArchived,
  setConversationLabels,
  uploadConversationMedia,
  ATTACHMENT_TOO_LARGE_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  getPlayableMediaUrl,
  getApiErrorMessage,
  type SatisfactionAnalysisResponse,
  type ConversationLabel,
  type LabelColor,
  type ReplyAttachment,
  type TeamMemberRosterRow,
  getSalesCopilotStatus,
  sendSalesDraftFeedback,
} from "../../../lib/api";
import { SalesCopilotSheet } from "../../../components/sales-copilot-sheet";
import { feedbackForSend, type PickedDraft } from "../../../lib/sales-copilot";
import { CustomerSatisfactionModal } from "../../../components/customer-satisfaction-modal";
import { TemplateSheet } from "../../../components/template-sheet";
import { FollowUpSheet } from "../../../components/follow-up-sheet";
import {
  VoiceNoteLoading,
  VoiceNotePlayer,
} from "../../../components/voice-note-player";
import {
  useVoiceRecorder,
  VoiceRecordingBar,
  type RecordedVoiceNote,
} from "../../../components/voice-recorder";
import { labelChipClasses, labelColorOrder } from "../../../lib/label-colors";
import { supabase } from "../../../lib/supabase";
import { useSessionStore } from "../../../lib/session-store";
import { isManager } from "../../../lib/roles";
import { qk } from "../../../lib/query-keys";
import {
  SkeletonBlock,
  managerColors,
  premiumShadow,
  softShadow,
} from "../../../components/manager-ui";
import {
  escalationReasonLabel,
  escalationReasonTone,
} from "../../../lib/escalation-labels";
import { setActiveConv } from "../../../lib/active-conv";
import { captureException } from "../../../lib/observability";
import { displayMessageText } from "../../../lib/message-display";
import {
  deliveryFailureReason,
  isDeliveryFailure,
} from "../../../lib/delivery-errors";
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Pressable,
  SafeAreaView,
  ScrollView,
  Text,
  TextInput,
  View,
} from "../../../components/tw";

type TwilioStatus =
  | "queued"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "failed"
  // Meta refusals (marketing limit, closed 24h window) — not "failed".
  | "undelivered"
  | null;

type Msg = {
  id: string;
  role: "customer" | "agent" | "system";
  content: string;
  message_type: string;
  metadata?: Record<string, unknown> | null;
  created_at: string;
  delivery_status: TwilioStatus;
  error_message?: string | null;
};

type MediaSlot = {
  storage_path: string | null;
  content_type: string;
  size_bytes: number | null;
  original_filename: string | null;
  delivery_status?: "stored" | "too_large" | "failed";
  error?: string;
};

type PendingFile = { uri: string; name: string; type: string; sizeBytes?: number };

type ConvRow = {
  id: string;
  customer_name: string | null;
  customer_phone: string;
  last_inbound_at: string | null;
  handler_mode: "unassigned" | "human" | "bot";
  assigned_to: string | null;
  unread_count: number;
  archived_at: string | null;
  follow_up_at: string | null;
  follow_up_note: string | null;
  follow_up_by: string | null;
};

type PendingEscalation = {
  id: string;
  created_at: string;
  reason_code: string | null;
  message: string | null;
};

type ConvPayload = {
  conversation: ConvRow & {
    assignee_name: string | null;
    follow_up_by_name: string | null;
    is_mine: boolean;
  };
  messages: Msg[];
  /** More history exists before messages[0]; fetched on scroll-up. */
  hasOlder: boolean;
  pendingEscalation: PendingEscalation | null;
};

const MESSAGE_PAGE_SIZE = 50;
const MESSAGE_COLUMNS =
  "id, role, content, message_type, metadata, created_at, delivery_status, error_message";

const DAY_MS = 24 * 60 * 60 * 1000;
const EMPTY_MESSAGES: Msg[] = [];
const chatTheme = {
  screenBg: managerColors.bg,
  headerBg: managerColors.brand,
  headerSoft: "#3147AA",
  headerBorder: "#3C53B8",
  composerBg: managerColors.surface,
  line: managerColors.border,
  agentBubble: managerColors.brand,
  agentBubbleEdge: "#FFD34D",
  customerBubble: "#FFFFFF",
  customerBubbleText: "#10214F",
  subtleSurface: managerColors.surfaceTint,
  subtleText: managerColors.muted,
};
const WHATSAPP_MEDIA_BUCKET = "whatsapp-media";
const URL_RE = /(https?:\/\/[^\s]+)/gi;

function getWindowState(lastInboundAt: string | null) {
  if (!lastInboundAt) {
    return {
      expired: false,
      tone: "neutral" as const,
      title: "لا توجد رسالة واردة حديثة",
      description: "ستظهر نافذة الرد عند وصول رسالة من العميل.",
    };
  }

  const elapsed = Date.now() - new Date(lastInboundAt).getTime();
  const remaining = DAY_MS - elapsed;

  if (remaining <= 0) {
    return {
      expired: true,
      tone: "warning" as const,
      title: "انتهت نافذة الرد",
      description: "قد تحتاج إلى استخدام قالب واتساب معتمد قبل إرسال رد جديد.",
    };
  }

  const hours = Math.floor(remaining / (60 * 60 * 1000));
  const minutes = Math.max(1, Math.floor(remaining / (60 * 1000)));

  if (hours < 1) {
    return {
      expired: false,
      tone: "danger" as const,
      title: `تنتهي نافذة الرد خلال ${minutes} دقيقة`,
      description: "هذه المحادثة تحتاج متابعة سريعة.",
    };
  }

  if (hours <= 3) {
    return {
      expired: false,
      tone: "warning" as const,
      title: `متبقي ${hours} ساعات في نافذة الرد`,
      description: "الأفضل إنهاء الرد قبل انتهاء نافذة واتساب.",
    };
  }

  return {
    expired: false,
    tone: "success" as const,
    title: `داخل نافذة الرد - متبقي ${hours} ساعة`,
    description: "يمكنك الرد على العميل مباشرة.",
  };
}

function getOwnerLabel(conv: ConvPayload["conversation"]) {
  if (conv.handler_mode === "unassigned") return "غير مستلمة";
  if (conv.handler_mode === "bot") return "موكلة للبوت";
  if (conv.is_mine) return "معك الآن";
  return conv.assignee_name ? `مع ${conv.assignee_name}` : "مع موظف";
}

export default function ConversationDetail() {
  const { id, template: templateParam } = useLocalSearchParams<{
    id: string;
    template?: string;
  }>();
  const router = useRouter();
  const qc = useQueryClient();
  const member = useSessionStore((s) => s.activeMember);
  const teamMemberId = member?.id ?? "";
  const manager = isManager(member);
  const restaurantId = member?.restaurant_id ?? "";
  const listRef = useRef<FlatList<Msg>>(null);
  const atBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const listLaidOutRef = useRef(false);
  const contentReadyRef = useRef(false);
  // Newest message id seen at the last content-size change, so prepending
  // older history doesn't look like a new incoming message.
  const prevLatestIdRef = useRef<string | null>(null);
  const loadingOlderRef = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [claiming, setClaiming] = useState<"human" | "bot" | null>(null);
  const [reassignOpen, setReassignOpen] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [satisfactionOpen, setSatisfactionOpen] = useState(false);
  const [satisfactionResponse, setSatisfactionResponse] =
    useState<SatisfactionAnalysisResponse | null>(null);
  const [pendingFile, setPendingFile] = useState<PendingFile | null>(null);
  const [uploading, setUploading] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const autoOpenedTemplateRef = useRef(false);
  // Sales copilot (only for tenants in SALES_COPILOT_RESTAURANT_IDS).
  const [copilotOpen, setCopilotOpen] = useState(false);
  const pickedDraftRef = useRef<PickedDraft | null>(null);
  const copilotStatus = useQuery({
    queryKey: qk.salesCopilotStatus(restaurantId),
    queryFn: () => getSalesCopilotStatus(restaurantId),
    enabled: !!restaurantId,
    staleTime: 10 * 60_000,
    retry: false,
  });
  const copilotEnabled = copilotStatus.data?.enabled === true;

  const rosterQuery = useQuery({
    queryKey: qk.teamRoster(restaurantId),
    enabled: manager && !!restaurantId && reassignOpen,
    queryFn: getTeamRoster,
  });

  const satisfactionMutation = useMutation({
    mutationFn: (force: boolean) =>
      analyzeCustomerSatisfaction(id as string, force),
    onSuccess: (result) => setSatisfactionResponse(result),
  });

  const openSatisfaction = useCallback(() => {
    if (!id) return;
    setSatisfactionOpen(true);
    satisfactionMutation.mutate(false);
  }, [id, satisfactionMutation]);

  const reassignMutation = useMutation({
    mutationFn: (input: {
      conversationId: string;
      assignToTeamMemberId?: string;
      forceBot?: boolean;
      unassign?: boolean;
    }) => reassignConversation(input),
    // Optimistic: update the cached conversation + inbox row immediately so
    // the modal dismisses to a screen that already reflects the new state.
    // We snapshot the previous value and return it via the mutation context
    // so onError can roll back without extra fetches.
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey: ["conv", id] });
      const prevConv = qc.getQueryData<ConvPayload>(["conv", id]);
      const prevList = restaurantId
        ? qc.getQueryData<
            Array<
              { id: string; handler_mode: string; assigned_to: string | null } & Record<
                string,
                unknown
              >
            >
          >(["inbox", restaurantId, teamMemberId])
        : null;

      const nextMode: "unassigned" | "human" | "bot" = input.forceBot
        ? "bot"
        : input.unassign
        ? "unassigned"
        : "human";
      const nextAssigned: string | null = input.forceBot
        ? null
        : input.unassign
        ? null
        : input.assignToTeamMemberId ?? null;

      if (prevConv) {
        qc.setQueryData<ConvPayload>(["conv", id], {
          ...prevConv,
          conversation: {
            ...prevConv.conversation,
            handler_mode: nextMode,
            assigned_to: nextAssigned,
            is_mine: nextAssigned === teamMemberId,
            // `assignee_name` will be refreshed by the realtime UPDATE; clear
            // it for bot/unassigned so the header chip reads correctly.
            assignee_name:
              nextMode === "human"
                ? prevConv.conversation.assignee_name ?? null
                : null,
          },
        });
      }

      if (restaurantId && prevList) {
        qc.setQueryData(
          ["inbox", restaurantId, teamMemberId],
          prevList.map((c) =>
            c.id === input.conversationId
              ? { ...c, handler_mode: nextMode, assigned_to: nextAssigned }
              : c
          )
        );
      }

      // Close the modal the moment the mutation starts — the server round
      // trip will finish on its own.
      setReassignOpen(false);

      return { prevConv, prevList };
    },
    onError: (e: unknown, _input, ctx) => {
      // Restore the two caches we touched in onMutate.
      if (ctx?.prevConv) {
        qc.setQueryData<ConvPayload>(["conv", id], ctx.prevConv);
      }
      if (restaurantId && ctx?.prevList) {
        qc.setQueryData(
          ["inbox", restaurantId, teamMemberId],
          ctx.prevList
        );
      }
      Alert.alert("خطأ", e instanceof Error ? e.message : "تعذّر التحويل");
    },
    onSettled: () => {
      // Leave KPIs to the standard 20s cadence — the specific row patches
      // above already cover the visible surfaces. Invalidating here would
      // cause a second fetch for no user-visible gain.
    },
  });

  const queryKey = useMemo(() => ["conv", id], [id]);

  const query = useQuery({
    queryKey,
    enabled: !!id,
    queryFn: async (): Promise<ConvPayload> => {
      const { data: conv, error: convErr } = await supabase
        .from("conversations")
        .select(
          "id, customer_name, customer_phone, last_inbound_at, handler_mode, assigned_to, unread_count, archived_at, follow_up_at, follow_up_note, follow_up_by"
        )
        .eq("id", id!)
        .maybeSingle();
      if (convErr) throw convErr;
      if (!conv) throw new Error("Conversation not found");

      const [msgsRes, assigneeRes, escalationRes, followUpByRes] = await Promise.all([
        // Newest page only; older history loads as the user scrolls up.
        supabase
          .from("messages")
          .select(MESSAGE_COLUMNS)
          .eq("conversation_id", id!)
          .order("created_at", { ascending: false })
          .limit(MESSAGE_PAGE_SIZE),
        conv.assigned_to
          ? supabase
              .from("team_members")
              .select("full_name")
              .eq("id", conv.assigned_to)
              .maybeSingle()
          : Promise.resolve({ data: null as { full_name: string | null } | null, error: null }),
        // Any pending escalation approval for this conversation drives the
        // red "needs manager decision" banner in the chat header.
        supabase
          .from("orders")
          .select("id, created_at, escalation_reason, details")
          .eq("conversation_id", id!)
          .eq("type", "escalation")
          .eq("status", "pending")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
        conv.follow_up_by
          ? supabase
              .from("team_members")
              .select("full_name")
              .eq("id", conv.follow_up_by)
              .maybeSingle()
          : Promise.resolve({ data: null as { full_name: string | null } | null, error: null }),
      ]);
      if (msgsRes.error) throw msgsRes.error;

      const latest = ((msgsRes.data ?? []) as Msg[]).reverse();
      // A refetch must not throw away history the user already scrolled
      // back through: keep cached messages older than the fresh page.
      const cached = qc.getQueryData<ConvPayload>(queryKey);
      const oldestFetchedMs = latest[0]
        ? new Date(latest[0].created_at).getTime()
        : null;
      const keptOlder =
        cached && oldestFetchedMs !== null
          ? cached.messages.filter(
              (m) =>
                !m.id.startsWith("tmp:") &&
                new Date(m.created_at).getTime() < oldestFetchedMs
            )
          : [];

      const esc = (escalationRes.data ?? null) as {
        id: string;
        created_at: string;
        escalation_reason: string | null;
        details: string | null;
      } | null;

      return {
        conversation: {
          ...(conv as ConvRow),
          assignee_name: (assigneeRes.data?.full_name as string | null) ?? null,
          follow_up_by_name:
            (followUpByRes.data?.full_name as string | null) ?? null,
          is_mine: conv.assigned_to === teamMemberId,
        },
        messages: [...keptOlder, ...latest],
        hasOlder:
          keptOlder.length > 0
            ? cached?.hasOlder ?? false
            : latest.length === MESSAGE_PAGE_SIZE,
        pendingEscalation: esc
          ? {
              id: esc.id,
              created_at: esc.created_at,
              reason_code: esc.escalation_reason,
              message: esc.details,
            }
          : null,
      };
    },
  });

  const conv = query.data?.conversation;
  const messages = query.data?.messages ?? EMPTY_MESSAGES;
  const pendingEscalation = query.data?.pendingEscalation ?? null;

  const openAssignToMemberSheet = useCallback(async () => {
    const loaded =
      asArray<TeamMemberRosterRow>(rosterQuery.data).filter((m) => m.is_active);
    const members =
      loaded.length > 0
        ? loaded
        : asArray<TeamMemberRosterRow>((await rosterQuery.refetch()).data).filter(
            (m) => m.is_active
          );

    if (members.length === 0) {
      Alert.alert("لا يوجد أعضاء متاحون", "تعذّر تحميل قائمة الفريق.");
      return;
    }

    const options = [...members.map((m) => m.full_name ?? "—"), "إلغاء"];
    const cancelButtonIndex = options.length - 1;

    ActionSheetIOS.showActionSheetWithOptions(
      {
        options,
        cancelButtonIndex,
        userInterfaceStyle: "light",
      },
      (buttonIndex) => {
        if (buttonIndex === cancelButtonIndex) return;
        const member = members[buttonIndex];
        if (!member || !id) return;
        reassignMutation.mutate({
          conversationId: id as string,
          assignToTeamMemberId: member.id,
        });
      }
    );
  }, [id, reassignMutation, rosterQuery]);

  const openManageActionSheet = useCallback(() => {
    if (Platform.OS !== "ios") {
      setReassignOpen(true);
      return;
    }
    const archiveLabel = conv?.archived_at ? "إلغاء الأرشفة" : "أرشفة المحادثة";
    const options = [
      "نقل إلى موظف",
      "إرجاع للبوت",
      "إلغاء التعيين",
      "إدارة التسميات",
      archiveLabel,
      "إلغاء",
    ];
    const cancelButtonIndex = options.length - 1;

    ActionSheetIOS.showActionSheetWithOptions(
      {
        options,
        cancelButtonIndex,
        userInterfaceStyle: "light",
      },
      (buttonIndex) => {
        if (buttonIndex === cancelButtonIndex || !id) return;
        if (buttonIndex === 0) {
          void openAssignToMemberSheet();
          return;
        }
        if (buttonIndex === 1) {
          reassignMutation.mutate({
            conversationId: id as string,
            forceBot: true,
          });
          return;
        }
        if (buttonIndex === 2) {
          reassignMutation.mutate({
            conversationId: id as string,
            unassign: true,
          });
          return;
        }
        if (buttonIndex === 3) {
          setLabelsOpen(true);
          return;
        }
        if (buttonIndex === 4) {
          setReassignOpen(true);
        }
      }
    );
  }, [conv?.archived_at, id, openAssignToMemberSheet, reassignMutation]);

  const loadOlderMessages = useCallback(async () => {
    const cached = qc.getQueryData<ConvPayload>(queryKey);
    const oldest = cached?.messages.find((m) => !m.id.startsWith("tmp:"));
    if (!id || !cached?.hasOlder || !oldest || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const { data, error } = await supabase
        .from("messages")
        .select(MESSAGE_COLUMNS)
        .eq("conversation_id", id)
        .lt("created_at", oldest.created_at)
        .order("created_at", { ascending: false })
        .limit(MESSAGE_PAGE_SIZE);
      if (error) throw error;
      const older = ((data ?? []) as Msg[]).reverse();
      qc.setQueryData<ConvPayload>(queryKey, (prev) => {
        if (!prev) return prev;
        const known = new Set(prev.messages.map((m) => m.id));
        return {
          ...prev,
          messages: [...older.filter((m) => !known.has(m.id)), ...prev.messages],
          hasOlder: older.length === MESSAGE_PAGE_SIZE,
        };
      });
    } catch (err) {
      captureException(err, { source: "chat-load-older", conversationId: id });
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [id, qc, queryKey]);

  const displayMessages = useMemo(() => [...messages].reverse(), [messages]);
  const dateSeparatorIds = useMemo(() => {
    const ids = new Set<string>();
    messages.forEach((message, index) => {
      const prev = messages[index - 1];
      if (
        !prev ||
        new Date(prev.created_at).toDateString() !==
          new Date(message.created_at).toDateString()
      ) {
        ids.add(message.id);
      }
    });
    return ids;
  }, [messages]);

  // Realtime: append new messages and apply delivery_status transitions
  // directly to the cache so read-receipt ticks update without a refetch.
  useEffect(() => {
    if (!id) return;
    const ch = supabase
      .channel(`conv-msgs:${id}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${id}`,
        },
        (payload) => {
          const msg = payload.new as Msg;
          qc.setQueryData<ConvPayload>(queryKey, (prev) => {
            if (!prev) return prev;
            if (prev.messages.some((m) => m.id === msg.id)) return prev;
            return { ...prev, messages: [...prev.messages, msg] };
          });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${id}`,
        },
        (payload) => {
          const msg = payload.new as Msg;
          qc.setQueryData<ConvPayload>(queryKey, (prev) => {
            if (!prev) return prev;
            const idx = prev.messages.findIndex((m) => m.id === msg.id);
            if (idx === -1) return prev;
            const next = prev.messages.slice();
            next[idx] = { ...next[idx], ...msg };
            return { ...prev, messages: next };
          });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "conversations",
          filter: `id=eq.${id}`,
        },
        (payload) => {
          const row = payload.new as ConvRow;
          qc.setQueryData<ConvPayload>(queryKey, (prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              conversation: {
                ...prev.conversation,
                ...row,
                is_mine: row.assigned_to === teamMemberId,
              },
            };
          });
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "orders",
          filter: `conversation_id=eq.${id}`,
        },
        (payload) => {
          // New escalation inserted, or status flipped to approved/resolved.
          // Patch the banner without a full refetch.
          qc.setQueryData<ConvPayload>(queryKey, (prev) => {
            if (!prev) return prev;
            const row = payload.new as {
              id?: string;
              type?: string;
              status?: string;
              created_at?: string;
              escalation_reason?: string | null;
              details?: string | null;
            } | null;
            const isPendingEscalation =
              row?.type === "escalation" && row?.status === "pending";
            if (isPendingEscalation && row?.id && row.created_at) {
              return {
                ...prev,
                pendingEscalation: {
                  id: row.id,
                  created_at: row.created_at,
                  reason_code: row.escalation_reason ?? null,
                  message: row.details ?? null,
                },
              };
            }
            // Any other transition (resolved, dismissed, replied) clears the
            // banner if it referred to this order.
            if (
              prev.pendingEscalation &&
              (payload.old as { id?: string } | null)?.id ===
                prev.pendingEscalation.id
            ) {
              return { ...prev, pendingEscalation: null };
            }
            return prev;
          });
        }
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [id, qc, queryKey, teamMemberId]);

  // Track "this is the conversation the user is looking at right now" so the
  // push notification handler can suppress the in-app banner for inbound
  // messages on THIS conversation (the realtime cache-patcher already shows
  // them — a banner on top would be noise).
  useEffect(() => {
    if (!id) return;
    setActiveConv(id);
    return () => setActiveConv(null);
  }, [id]);

  useEffect(() => {
    didInitialScrollRef.current = false;
    contentReadyRef.current = false;
    atBottomRef.current = true;
  }, [id]);

  const scrollToLatestMessage = useCallback((animated: boolean) => {
    // The message list is inverted, so the latest message lives at offset 0.
    requestAnimationFrame(() => {
      listRef.current?.scrollToOffset({ offset: 0, animated });
    });
  }, []);

  // Initial jump-to-bottom on first load. Wait for both layout and content
  // measurement; a timeout alone can fire before FlatList knows its height.
  const tryInitialScrollToLatest = useCallback(() => {
    if (
      didInitialScrollRef.current ||
      messages.length === 0 ||
      !listLaidOutRef.current ||
      !contentReadyRef.current
    ) {
      return false;
    }
    didInitialScrollRef.current = true;
    atBottomRef.current = true;
    scrollToLatestMessage(false);
    return true;
  }, [messages.length, scrollToLatestMessage]);

  useEffect(() => {
    tryInitialScrollToLatest();
  }, [tryInitialScrollToLatest]);

  // --- Mark-as-read on scroll-to-bottom -----------------------------------
  // We clear unread_count + bump last_read_at only when the user actually
  // sees the bottom of the chat. The webhook keeps incrementing as new
  // customer messages arrive; if another one lands while the user is still
  // at the bottom, the next onMomentumScrollEnd / onContentSizeChange fires
  // and we clear again.
  //
  // We guard against echoing a zero back to our own cache patcher (which
  // would fight the realtime increment) by only writing when the cached
  // value is > 0.
  const markReadIfAtBottom = useCallback(
    async (atBottom: boolean) => {
      if (!id || !atBottom) return;
      const cached = qc.getQueryData<ConvPayload>(queryKey);
      const currentUnread = cached?.conversation.unread_count ?? 0;
      if (currentUnread === 0) return;

      // Optimistic local clear so the badge disappears immediately.
      qc.setQueryData<ConvPayload>(queryKey, (prev) =>
        prev
          ? {
              ...prev,
              conversation: {
                ...prev.conversation,
                unread_count: 0,
                last_read_at: new Date().toISOString(),
              },
            }
          : prev
      );
      if (restaurantId) {
        qc.setQueryData<
          ({ id: string; unread_count: number } & Record<string, unknown>)[]
        >(
          ["inbox", restaurantId, teamMemberId],
          (prev) =>
            prev?.map((c) =>
              c.id === id ? { ...c, unread_count: 0 } : c
            ) as typeof prev
        );
      }

      try {
        await supabase
          .from("conversations")
          .update({
            unread_count: 0,
            last_read_at: new Date().toISOString(),
          })
          .eq("id", id);
      } catch (err) {
        // Non-fatal: the next scroll-to-bottom will retry, and the realtime
        // stream reconciles if another device/window owns this conversation.
        captureException(err, { source: "chat-mark-read", conversationId: id });
      }
    },
    [id, qc, queryKey, restaurantId, teamMemberId]
  );

  // Clear on mount once the cached conversation loads.
  useEffect(() => {
    if (!conv) return;
    if (conv.unread_count > 0) {
      // Defer until after initial scrollToEnd finishes.
      const t = setTimeout(() => markReadIfAtBottom(true), 250);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [conv, markReadIfAtBottom]);

  const onClaim = useCallback(
    async (mode: "human" | "bot") => {
      if (!id) return;
      setClaiming(mode);

      // Snapshot the previous conversation shape so we can roll back on
      // failure. Flip handler_mode + assigned_to immediately so the Footer
      // switches from "unassigned" / "bot" to the send composer (or vice
      // versa) without waiting on the API.
      const prev = qc.getQueryData<ConvPayload>(queryKey);
      const prevConvRow = prev?.conversation ?? null;

      qc.setQueryData<ConvPayload>(queryKey, (p) => {
        if (!p) return p;
        const next = {
          ...p.conversation,
          handler_mode: mode,
          assigned_to: mode === "human" ? teamMemberId : null,
          is_mine: mode === "human",
        };
        return { ...p, conversation: next };
      });

      // Also patch the inbox list row so the row colour / badge reflects the
      // new state before the next refetch.
      if (member?.restaurant_id) {
        qc.setQueryData<
          Array<{ id: string; handler_mode: string; assigned_to: string | null } & Record<string, unknown>>
        >(
          ["inbox", member.restaurant_id, teamMemberId],
          (list) =>
            list?.map((c) =>
              c.id === id
                ? {
                    ...c,
                    handler_mode: mode,
                    assigned_to: mode === "human" ? teamMemberId : null,
                  }
                : c
            ) as typeof list
        );
      }

      try {
        await claimConversation(id, mode);
        // No invalidation — the realtime UPDATE subscription on
        // conversations will reconcile any server-side diffs. Invalidating
        // would cause a flicker as the fetch races the socket.
      } catch (e: unknown) {
        // Roll back the conversation row we patched above.
        if (prev && prevConvRow) {
          qc.setQueryData<ConvPayload>(queryKey, (p) =>
            p ? { ...p, conversation: prevConvRow } : p
          );
        }
        if (member?.restaurant_id) {
          qc.invalidateQueries({
            queryKey: ["inbox", member.restaurant_id],
          });
        }
        const err = e as { message?: string };
        Alert.alert("تعذّر الاستلام", err?.message ?? "حاول مرة أخرى");
      } finally {
        setClaiming(null);
      }
    },
    [id, qc, queryKey, teamMemberId, member?.restaurant_id]
  );

  const sendMessage = useCallback(async (
    body: string,
    file: PendingFile | null,
    source: "composer" | "voice"
  ) => {
    if (!id) return;
    if (!body && !file) return;

    // --- Optimistic append ---------------------------------------------------
    // Insert a placeholder message into the cache immediately so the bubble
    // appears the instant the user taps send. Later:
    //   - on success: replace the placeholder with the server's real row
    //   - on failure: remove the placeholder and restore the input text
    // The realtime INSERT handler dedupes by id, so the real row arriving
    // from the socket won't double-render.
    const tempId = `tmp:${Date.now()}`;
    const hadText = body.length > 0;
    const fileKind = !file
      ? "text"
      : file.type.startsWith("image/")
      ? "image"
      : file.type.startsWith("audio/")
      ? "audio"
      : "document";
    const optimisticMsg: Msg = {
      id: tempId,
      role: "agent",
      // If the send has only an attachment and no caption, show a placeholder
      // line so the bubble isn't empty. The server will replace it.
      content: hadText
        ? body
        : fileKind === "image"
        ? "📷 صورة"
        : fileKind === "audio"
        ? "🎤 رسالة صوتية"
        : fileKind === "document"
        ? "📎 ملف"
        : "",
      message_type: fileKind,
      created_at: new Date().toISOString(),
      delivery_status: "sending",
    };

    qc.setQueryData<ConvPayload>(queryKey, (prev) =>
      prev ? { ...prev, messages: [...prev.messages, optimisticMsg] } : prev
    );

    // Clear input/attachment right away so the UX feels snappy. If the send
    // fails we restore the text.
    if (source === "composer") {
      setText("");
      setPendingFile(null);
    }
    setSending(true);

    try {
      let attachment: ReplyAttachment | undefined;
      if (file) {
        setUploading(true);
        attachment = await uploadConversationMedia(id, {
          uri: file.uri,
          name: file.name,
          type: file.type,
        });
        setUploading(false);
      }
      const resp = (await replyToConversation(id, body, attachment)) as {
        message?: Msg;
      } | null;
      const real = resp?.message ?? null;

      // Tell the sales copilot whether its draft was sent as is or edited.
      if (source === "composer") {
        const fb = feedbackForSend(pickedDraftRef.current, body);
        const picked = pickedDraftRef.current;
        pickedDraftRef.current = null;
        if (fb && picked) {
          void sendSalesDraftFeedback(picked.draftId, fb).catch(() => {});
        }
      }

      qc.setQueryData<ConvPayload>(queryKey, (prev) => {
        if (!prev) return prev;
        const withoutTemp = prev.messages.filter((m) => m.id !== tempId);
        if (real && !withoutTemp.some((m) => m.id === real.id)) {
          return { ...prev, messages: [...withoutTemp, real] };
        }
        return { ...prev, messages: withoutTemp };
      });
    } catch (e: unknown) {
      // Roll back: drop the optimistic row, restore the typed text + file.
      qc.setQueryData<ConvPayload>(queryKey, (prev) =>
        prev
          ? {
              ...prev,
              messages: prev.messages.filter((m) => m.id !== tempId),
            }
          : prev
      );
      if (hadText && source === "composer") setText(body);
      // We can't restore the picker result (uri may be stale), so just warn
      // the user the attachment was dropped.
      const err = e as { message?: string };
      Alert.alert(
        "تعذّر الإرسال",
        err?.message ?? "حاول مرة أخرى"
      );
    } finally {
      setSending(false);
      setUploading(false);
    }
  }, [id, qc, queryKey]);

  const onSend = useCallback(() => {
    void sendMessage(text.trim(), pendingFile, "composer");
  }, [sendMessage, text, pendingFile]);

  const onSendVoice = useCallback(
    (note: RecordedVoiceNote) => {
      void sendMessage(
        "",
        { uri: note.uri, name: note.name, type: note.type },
        "voice"
      );
    },
    [sendMessage]
  );

  const pickImage = useCallback(async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      // Respect the user's decision — if they denied photo access, do nothing.
      // Showing a custom "please reconsider" alert here violates App Store
      // guideline 5.1.1(iv).
      if (!perm.granted) return;
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        quality: 0.85,
        allowsEditing: false,
      });
      if (res.canceled || !res.assets?.[0]) return;
      const a = res.assets[0];
      const ext =
        a.fileName?.split(".").pop()?.toLowerCase() ||
        (a.mimeType?.split("/")[1] ?? "jpg");
      setPendingFile({
        uri: a.uri,
        name: a.fileName ?? `image-${Date.now()}.${ext}`,
        type: a.mimeType ?? `image/${ext === "jpg" ? "jpeg" : ext}`,
        sizeBytes: a.fileSize,
      });
    } catch (e: unknown) {
      Alert.alert(
        "تعذّر اختيار الصورة",
        e instanceof Error ? e.message : "حاول مرة أخرى"
      );
    }
  }, []);

  const pickDocument = useCallback(async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        multiple: false,
        copyToCacheDirectory: true,
      });
      if (res.canceled || !res.assets?.[0]) return;
      const a = res.assets[0];
      if (a.size && a.size > MAX_ATTACHMENT_BYTES) {
        Alert.alert(
          "الملف كبير",
          `${ATTACHMENT_TOO_LARGE_MESSAGE}\n\nحجم الملف: ${formatBytes(a.size)}`
        );
        return;
      }
      setPendingFile({
        uri: a.uri,
        name: a.name,
        type: a.mimeType ?? "application/octet-stream",
        sizeBytes: a.size ?? undefined,
      });
    } catch (e: unknown) {
      Alert.alert(
        "تعذّر اختيار الملف",
        e instanceof Error ? e.message : "حاول مرة أخرى"
      );
    }
  }, []);

  // Arriving from "new chat" (?template=1): open the template picker once the
  // conversation has loaded, as long as this agent is allowed to send.
  useEffect(() => {
    if (templateParam !== "1" || !conv || autoOpenedTemplateRef.current) return;
    autoOpenedTemplateRef.current = true;
    if (manager || conv.handler_mode !== "human" || conv.is_mine) {
      setTemplateOpen(true);
    }
  }, [templateParam, conv, manager]);

  if (!id) return null;

  if (query.isLoading || !conv) {
    return <ChatSkeleton />;
  }

  const windowState = getWindowState(conv.last_inbound_at);
  const expired = windowState.expired;
  // Templates are needed for a new number or once the 24h window closes. Any
  // agent may send one unless another agent owns the conversation.
  const windowClosed = expired || !conv.last_inbound_at;
  const canSendTemplate =
    manager || conv.handler_mode !== "human" || conv.is_mine;

  return (
    <SafeAreaView
      style={styles.screen}
      edges={["top", "bottom"]}
    >
      <View
        style={styles.header}
      >
        <View style={styles.headerRow}>
          <Pressable
            onPress={() => router.back()}
            hitSlop={12}
            style={styles.headerIconButton}
          >
            <Ionicons name="arrow-forward" size={18} color="#FFFFFF" />
          </Pressable>
          <View
            style={styles.headerAvatar}
          >
            <Ionicons name="person" size={19} color={managerColors.brandDark} />
          </View>
          <View style={styles.headerContent}>
            <Text
              style={styles.headerTitle}
              numberOfLines={1}
            >
              {conv.customer_name || conv.customer_phone}
            </Text>
            {conv.customer_name ? (
              <Text
                style={styles.headerSubtitle}
                selectable
              >
                {conv.customer_phone}
              </Text>
            ) : null}
          </View>
          <Pressable
            onPress={() => setFollowUpOpen(true)}
            hitSlop={10}
            style={[
              styles.headerIconButton,
              conv.follow_up_at ? styles.headerIconButtonFlagged : null,
            ]}
            accessibilityRole="button"
            accessibilityLabel={
              conv.follow_up_at ? "تعديل المتابعة" : "إضافة للمتابعة"
            }
          >
            <Ionicons
              name={conv.follow_up_at ? "flag" : "flag-outline"}
              size={18}
              color={conv.follow_up_at ? "#16245C" : "#FFFFFF"}
            />
          </Pressable>
          {manager ? (
            <Pressable
              onPress={openSatisfaction}
              hitSlop={10}
              style={styles.headerIconButton}
              accessibilityRole="button"
              accessibilityLabel="تحليل رضا العميل"
            >
              <Ionicons name="sparkles-outline" size={19} color="#FFFFFF" />
            </Pressable>
          ) : null}
          {manager ? (
            <Pressable
              onPress={openManageActionSheet}
              hitSlop={12}
              style={styles.headerIconButton}
            >
              <Ionicons name="ellipsis-horizontal" size={20} color="#FFFFFF" />
            </Pressable>
          ) : null}
        </View>
        <View style={styles.headerStatusRow}>
          <View
            style={[
              styles.windowPill,
              windowState.tone === "danger"
                ? styles.windowPillDanger
                : windowState.tone === "warning"
                ? styles.windowPillWarning
                : styles.windowPillDefault,
            ]}
          >
            <View style={styles.windowPillRow}>
              <Ionicons
                name={
                  windowState.tone === "success"
                    ? "checkmark-circle"
                    : windowState.tone === "neutral"
                    ? "information-circle"
                    : "time"
                }
                size={16}
                color={
                  windowState.tone === "danger"
                    ? "#FFFFFF"
                    : windowState.tone === "warning"
                    ? "#273B9A"
                    : managerColors.brand
                }
              />
              <Text
                style={[
                  styles.windowPillText,
                  windowState.tone === "warning"
                    ? styles.windowPillTextWarning
                    : styles.windowPillTextDefault,
                ]}
                numberOfLines={1}
              >
                {windowState.title}
              </Text>
            </View>
          </View>
          <Text
            style={
              [
                styles.ownerPill,
                conv.handler_mode === "unassigned"
                  ? styles.ownerPillUnassigned
                  : conv.handler_mode === "bot"
                  ? styles.ownerPillBot
                  : styles.ownerPillHuman,
                conv.handler_mode === "bot"
                  ? styles.ownerPillTextBot
                  : styles.ownerPillTextDefault,
              ]
            }
          >
            {getOwnerLabel(conv)}
          </Text>
        </View>
        <EscalationBanner escalation={pendingEscalation} />
        {conv.follow_up_at ? (
          <Pressable
            onPress={() => setFollowUpOpen(true)}
            style={styles.followUpBanner}
            accessibilityRole="button"
          >
            <Ionicons name="flag" size={15} color="#8A5A00" />
            <Text style={styles.followUpBannerText} numberOfLines={2}>
              {conv.follow_up_note?.trim() || "هذه المحادثة للمتابعة"}
              {conv.follow_up_by_name ? ` — ${conv.follow_up_by_name}` : ""}
            </Text>
            <Text style={styles.followUpBannerAction}>تعديل</Text>
          </Pressable>
        ) : null}
      </View>

      <FollowUpSheet
        visible={followUpOpen}
        onClose={() => setFollowUpOpen(false)}
        conversationId={id ?? null}
        customerLabel={conv.customer_name ?? conv.customer_phone}
        current={conv}
        restaurantId={restaurantId}
        teamMemberId={teamMemberId}
        teamMemberName={member?.full_name}
      />

      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.keyboardArea}
      >
        <FlatList
          ref={listRef}
          data={displayMessages}
          inverted
          keyExtractor={(m) => m.id}
          contentContainerStyle={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 18 }}
          style={{ backgroundColor: chatTheme.screenBg }}
          onLayout={() => {
            listLaidOutRef.current = true;
            tryInitialScrollToLatest();
          }}
          onScroll={({ nativeEvent }) => {
            const atBottom = nativeEvent.contentOffset.y <= 40;
            atBottomRef.current = atBottom;
            if (atBottom) void markReadIfAtBottom(true);
          }}
          scrollEventThrottle={200}
          onContentSizeChange={() => {
            contentReadyRef.current = true;
            const didInitialScroll = tryInitialScrollToLatest();
            const latestId = messages[messages.length - 1]?.id ?? null;
            if (didInitialScroll) {
              void markReadIfAtBottom(true);
              prevLatestIdRef.current = latestId;
              return;
            }
            // A new message pushed content height. If we were already at the
            // bottom, re-pin + clear the freshly incremented unread counter.
            // (Older history prepended on scroll-up keeps the same latest id.)
            if (atBottomRef.current && latestId !== prevLatestIdRef.current) {
              scrollToLatestMessage(true);
              void markReadIfAtBottom(true);
            }
            prevLatestIdRef.current = latestId;
          }}
          // Inverted list: the "end" is the top of the chat, i.e. older history.
          onEndReached={() => void loadOlderMessages()}
          onEndReachedThreshold={0.5}
          ListFooterComponent={
            loadingOlder ? (
              <View style={{ paddingVertical: 14 }}>
                <ActivityIndicator color={managerColors.brand} />
              </View>
            ) : null
          }
          renderItem={({ item }) => {
            const showDate = dateSeparatorIds.has(item.id);
            return (
              <>
                {showDate && <DateSeparator date={item.created_at} />}
                <MessageBubble message={item} />
              </>
            );
          }}
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Text style={styles.emptyTitle}>
                لا توجد رسائل بعد
              </Text>
              <Text style={styles.emptyDescription}>
                عند وصول أول رسالة من العميل ستظهر هنا.
              </Text>
            </View>
          }
        />

        {windowClosed && canSendTemplate ? (
          <Pressable
            onPress={() => setTemplateOpen(true)}
            className="flex-row-reverse items-center gap-2 border-t px-3 py-2.5"
            style={{ borderColor: chatTheme.line, backgroundColor: chatTheme.subtleSurface }}
            accessibilityRole="button"
            accessibilityLabel="إرسال قالب واتساب"
          >
            <Ionicons name="document-text-outline" size={17} color={managerColors.brand} />
            <Text className="flex-1 text-right text-xs leading-5 text-[#16245C]">
              {conv.last_inbound_at
                ? "نافذة الرد مغلقة — أرسل قالبًا معتمدًا لإعادة فتح المحادثة."
                : "محادثة جديدة — ابدأها بإرسال قالب معتمد."}
            </Text>
            <Text className="text-xs font-bold text-[#011F91]">إرسال قالب</Text>
          </Pressable>
        ) : null}

        <Footer
          mode={conv.handler_mode}
          isMine={conv.is_mine}
          claiming={claiming}
          sending={sending}
          uploading={uploading}
          text={text}
          setText={setText}
          onClaim={onClaim}
          onSend={onSend}
          onSendVoice={onSendVoice}
          expired={expired}
          pendingFile={pendingFile}
          onPickImage={pickImage}
          onPickDocument={pickDocument}
          onClearPendingFile={() => setPendingFile(null)}
          onSuggest={copilotEnabled ? () => setCopilotOpen(true) : undefined}
        />
      </KeyboardAvoidingView>

      {copilotEnabled && id ? (
        <SalesCopilotSheet
          visible={copilotOpen}
          onClose={() => setCopilotOpen(false)}
          source={{ conversationId: id }}
          repName={member?.full_name ?? null}
          onUse={(draftText, meta) => {
            setText(draftText);
            pickedDraftRef.current = meta.draftId
              ? { draftId: meta.draftId, variantIndex: meta.variantIndex, text: draftText }
              : null;
            setCopilotOpen(false);
          }}
        />
      ) : null}

      <TemplateSheet
        visible={templateOpen}
        onClose={() => setTemplateOpen(false)}
        conversationId={id}
        restaurantId={restaurantId}
        customerName={conv.customer_name}
        senderName={member?.full_name ?? null}
        onSent={() => {
          setTemplateOpen(false);
          qc.invalidateQueries({ queryKey });
          qc.invalidateQueries({ queryKey: ["inbox"] });
        }}
      />

      {/* Manager reassign sheet */}
      <Modal
        visible={reassignOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setReassignOpen(false)}
      >
        <Pressable
          style={styles.modalBackdrop}
          onPress={() => setReassignOpen(false)}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={styles.sheet}
          >
            <Text style={styles.sheetTitle}>
              إدارة المحادثة
            </Text>
            <View style={styles.sheetSection}>
              <Text style={styles.sheetSectionTitle}>
                نقل إلى موظف
              </Text>
              {rosterQuery.isLoading ? (
                <ActivityIndicator />
              ) : (
                <ScrollView style={{ maxHeight: 220 }}>
                  {asArray<TeamMemberRosterRow>(rosterQuery.data)
                    .filter((m) => m.is_active)
                    .map((m: TeamMemberRosterRow) => (
                      <Pressable
                        key={m.id}
                        disabled={reassignMutation.isPending}
                        onPress={() =>
                          id &&
                          reassignMutation.mutate({
                            conversationId: id as string,
                            assignToTeamMemberId: m.id,
                          })
                        }
                        style={styles.sheetListRow}
                      >
                        <View style={styles.sheetListRowStart}>
                          <View
                            style={[
                              styles.staffDot,
                              m.is_available && m.on_shift_now
                                ? styles.staffDotLive
                                : m.is_available
                                ? styles.staffDotAvailable
                                : styles.staffDotOffline,
                            ]}
                          />
                          <Text style={styles.sheetListRowName}>
                            {m.full_name ?? "—"}
                          </Text>
                        </View>
                        <Text style={styles.sheetListRowMeta}>
                          {m.role === "admin" ? "مدير" : "موظف"}
                        </Text>
                      </Pressable>
                    ))}
                </ScrollView>
              )}
            </View>

            <View style={styles.sheetActionStack}>
              <Pressable
                disabled={reassignMutation.isPending}
                onPress={() =>
                  id &&
                  reassignMutation.mutate({
                    conversationId: id as string,
                    forceBot: true,
                  })
                }
                style={styles.sheetBotAction}
              >
                <Text style={styles.sheetBotActionText}>
                  إرجاع للبوت
                </Text>
                <Ionicons
                  name="hardware-chip-outline"
                  size={20}
                  color="#3730A3"
                />
              </Pressable>
              <Pressable
                disabled={reassignMutation.isPending}
                onPress={() =>
                  id &&
                  reassignMutation.mutate({
                    conversationId: id as string,
                    unassign: true,
                  })
                }
                style={styles.sheetNeutralAction}
              >
                <Text style={styles.sheetNeutralActionText}>
                  إلغاء التعيين
                </Text>
                <Ionicons name="refresh" size={20} color="#374151" />
              </Pressable>
              {/* Labels + archive — available regardless of manager role */}
              <Pressable
                onPress={() => {
                  setReassignOpen(false);
                  setLabelsOpen(true);
                }}
                style={styles.sheetStoneAction}
              >
                <Text style={styles.sheetStoneActionText}>
                  إدارة التسميات
                </Text>
                <Ionicons name="pricetags-outline" size={20} color="#44403C" />
              </Pressable>
              <ChatArchiveToggle
                conversationId={id as string}
                isArchived={!!conv?.archived_at}
                restaurantId={restaurantId}
                teamMemberId={teamMemberId}
                onDone={() => setReassignOpen(false)}
              />
              <Pressable
                onPress={() => setReassignOpen(false)}
                style={styles.sheetCloseButton}
              >
                <Text style={styles.sheetCloseButtonText}>إغلاق</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Labels picker */}
      <LabelsPickerModal
        visible={labelsOpen}
        conversationId={id as string}
        restaurantId={restaurantId}
        onClose={() => setLabelsOpen(false)}
      />
      <CustomerSatisfactionModal
        visible={satisfactionOpen}
        customerName={conv.customer_name || conv.customer_phone}
        response={satisfactionResponse}
        loading={satisfactionMutation.isPending}
        error={
          satisfactionMutation.error
            ? getApiErrorMessage(
                satisfactionMutation.error,
                "تعذّر تحليل رضا العميل."
              )
            : null
        }
        onClose={() => setSatisfactionOpen(false)}
        onRetry={() => satisfactionMutation.mutate(false)}
        onReanalyze={() => satisfactionMutation.mutate(true)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: chatTheme.screenBg,
  },
  header: {
    zIndex: 10,
    borderBottomWidth: 1,
    borderColor: chatTheme.headerBorder,
    backgroundColor: chatTheme.headerBg,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 8,
  },
  headerRow: {
    flexDirection: "row-reverse",
    alignItems: "center",
    columnGap: 8,
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  headerIconButton: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 999,
    backgroundColor: "rgba(255,255,255,0.14)",
  },
  headerIconButtonFlagged: {
    backgroundColor: "#FCBD05",
  },
  failureNote: {
    maxWidth: "84%",
    marginTop: 4,
    flexDirection: "row-reverse",
    alignItems: "flex-start",
    columnGap: 6,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#FECDCA",
    backgroundColor: "#FEF3F2",
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  failureNoteText: {
    flex: 1,
    textAlign: "right",
    fontSize: 12,
    lineHeight: 18,
    fontWeight: "600",
    color: "#B42318",
  },
  followUpBanner: {
    marginTop: 10,
    flexDirection: "row-reverse",
    alignItems: "center",
    columnGap: 8,
    borderRadius: 14,
    backgroundColor: "#FFF8E1",
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  followUpBannerText: {
    flex: 1,
    textAlign: "right",
    fontSize: 13,
    lineHeight: 19,
    fontWeight: "600",
    color: "#8A5A00",
  },
  followUpBannerAction: {
    fontSize: 12,
    fontWeight: "800",
    color: "#011F91",
  },
  headerAvatar: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 999,
    backgroundColor: managerColors.bot,
  },
  headerContent: {
    flex: 1,
    justifyContent: "center",
  },
  headerTitle: {
    textAlign: "right",
    fontSize: 16,
    fontWeight: "700",
    color: "#FFFFFF",
  },
  headerSubtitle: {
    marginTop: 2,
    textAlign: "right",
    fontSize: 11,
    color: "rgba(255,255,255,0.82)",
  },
  headerStatusRow: {
    marginTop: 8,
    flexDirection: "row-reverse",
    alignItems: "center",
    columnGap: 8,
  },
  windowPill: {
    flex: 1,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  windowPillDefault: {
    borderColor: "#D6DDF8",
    backgroundColor: "#3147AA",
  },
  windowPillDanger: {
    borderColor: "#F87171",
    backgroundColor: "#DC2626",
  },
  windowPillWarning: {
    borderColor: "#FBBF24",
    backgroundColor: "#FFC928",
  },
  windowPillRow: {
    flexDirection: "row-reverse",
    alignItems: "center",
    columnGap: 8,
  },
  windowPillText: {
    flex: 1,
    textAlign: "right",
    fontSize: 12,
    fontWeight: "600",
  },
  windowPillTextDefault: {
    color: "#FFFFFF",
  },
  windowPillTextWarning: {
    color: "#273B9A",
  },
  ownerPill: {
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 10,
    fontWeight: "600",
  },
  ownerPillUnassigned: {
    backgroundColor: "#DC2626",
  },
  ownerPillBot: {
    backgroundColor: "#FFC928",
  },
  ownerPillHuman: {
    backgroundColor: "rgba(255,255,255,0.14)",
  },
  ownerPillTextDefault: {
    color: "#FFFFFF",
  },
  ownerPillTextBot: {
    color: "#273B9A",
  },
  keyboardArea: {
    flex: 1,
  },
  emptyState: {
    alignItems: "center",
    paddingHorizontal: 32,
    paddingVertical: 80,
  },
  emptyTitle: {
    textAlign: "center",
    fontSize: 16,
    fontWeight: "600",
    color: "#16245C",
  },
  emptyDescription: {
    marginTop: 8,
    textAlign: "center",
    fontSize: 14,
    color: "#5E6A99",
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0,0,0,0.4)",
  },
  sheet: {
    borderTopLeftRadius: 12,
    borderTopRightRadius: 12,
    backgroundColor: "#FFFFFF",
    padding: 16,
    paddingBottom: 32,
  },
  sheetTitle: {
    textAlign: "right",
    fontSize: 18,
    fontWeight: "700",
    color: "#16245C",
  },
  sheetSection: {
    marginTop: 16,
  },
  sheetSectionTitle: {
    marginBottom: 8,
    textAlign: "right",
    fontSize: 12,
    fontWeight: "600",
    color: "#4B5563",
  },
  sheetListRow: {
    flexDirection: "row-reverse",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: 1,
    borderBottomColor: "#F3F4F6",
    paddingVertical: 12,
  },
  sheetListRowStart: {
    flexDirection: "row-reverse",
    alignItems: "center",
    columnGap: 8,
  },
  staffDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
  },
  staffDotLive: {
    backgroundColor: "#10B981",
  },
  staffDotAvailable: {
    backgroundColor: "#6EE7B7",
  },
  staffDotOffline: {
    backgroundColor: "#D1D5DB",
  },
  sheetListRowName: {
    textAlign: "right",
    fontSize: 14,
    fontWeight: "600",
    color: "#16245C",
  },
  sheetListRowMeta: {
    fontSize: 12,
    color: "#6B7280",
  },
  sheetActionStack: {
    marginTop: 16,
    rowGap: 8,
  },
  sheetBotAction: {
    flexDirection: "row-reverse",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#C7D2FE",
    backgroundColor: "#EEF2FF",
    padding: 12,
  },
  sheetBotActionText: {
    textAlign: "right",
    fontSize: 14,
    fontWeight: "600",
    color: "#312E81",
  },
  sheetNeutralAction: {
    flexDirection: "row-reverse",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#E5E7EB",
    backgroundColor: "#F9FAFB",
    padding: 12,
  },
  sheetNeutralActionText: {
    textAlign: "right",
    fontSize: 14,
    fontWeight: "600",
    color: "#16245C",
  },
  sheetStoneAction: {
    flexDirection: "row-reverse",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#D6D3D1",
    backgroundColor: "#FAFAF9",
    padding: 12,
  },
  sheetStoneActionText: {
    textAlign: "right",
    fontSize: 14,
    fontWeight: "600",
    color: "#44403C",
  },
  sheetCloseButton: {
    marginTop: 4,
    alignItems: "center",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#E5E7EB",
    paddingVertical: 12,
  },
  sheetCloseButtonText: {
    fontSize: 14,
    color: "#374151",
  },
});

function ChatSkeleton() {
  return (
    <SafeAreaView
      className="flex-1"
      edges={["top", "bottom"]}
      style={{ backgroundColor: chatTheme.screenBg }}
    >
      <View
        className="border-b px-3 pb-3 pt-2 z-10"
        style={{
          borderColor: chatTheme.headerBorder,
          backgroundColor: chatTheme.headerBg,
        }}
      >
        <View className="flex-row-reverse items-center gap-2">
          <SkeletonBlock className="h-9 w-9 rounded-lg" />
          <SkeletonBlock className="h-9 w-9 rounded-lg" />
          <View className="flex-1 items-end gap-1.5">
            <SkeletonBlock className="h-3.5 w-32 rounded-lg" />
            <SkeletonBlock className="h-2.5 w-24 rounded-lg" />
          </View>
          <SkeletonBlock className="h-9 w-9 rounded-lg" />
        </View>
        <View
          className="mt-2 rounded-[18px] border px-3 py-2"
          style={{
            borderColor: "rgba(255,255,255,0.16)",
            backgroundColor: "rgba(255,255,255,0.1)",
          }}
        >
          <View className="flex-row-reverse items-center gap-2">
            <SkeletonBlock className="h-4 w-4 rounded-lg" />
            <SkeletonBlock className="h-3 w-40 rounded-lg" />
            <View className="flex-1" />
            <SkeletonBlock className="h-4 w-16 rounded-lg" />
          </View>
        </View>
      </View>

      <View className="flex-1 px-4 py-4" style={{ backgroundColor: chatTheme.screenBg }}>
        <View className="mb-5 items-center">
          <SkeletonBlock className="h-6 w-28 rounded-lg bg-white" />
        </View>

        <View className="mb-4 items-start">
          <SkeletonBlock className="mb-1 h-3 w-12 rounded-lg" />
          <SkeletonBlock className="h-14 w-36 rounded-lg bg-white" />
        </View>

        <View className="mb-4 items-start">
          <SkeletonBlock className="mb-1 h-3 w-12 rounded-lg" />
          <SkeletonBlock className="h-12 w-56 rounded-lg bg-white" />
        </View>

        <View className="mb-4 items-end">
          <SkeletonBlock className="mb-1 h-3 w-12 rounded-lg" />
          <SkeletonBlock className="h-20 w-64 rounded-lg bg-emerald-200" />
        </View>

        <View className="items-end">
          <SkeletonBlock className="mb-1 h-3 w-12 rounded-lg" />
          <SkeletonBlock className="h-24 w-72 rounded-lg bg-emerald-200" />
        </View>
      </View>

      <View
        className="border-t px-3 pb-4 pt-3"
        style={{ borderColor: chatTheme.line, backgroundColor: chatTheme.composerBg }}
      >
        <View className="flex-row-reverse items-end gap-2">
          <SkeletonBlock className="h-11 w-11 rounded-lg" />
          <SkeletonBlock className="h-11 w-11 rounded-lg" />
          <SkeletonBlock className="h-11 flex-1 rounded-lg" />
          <SkeletonBlock className="h-11 w-16 rounded-lg bg-emerald-200" />
        </View>
      </View>
    </SafeAreaView>
  );
}

function DateSeparator({ date }: { date: string }) {
  return (
    <View className="my-3 items-center">
      <View
        className="rounded-full border px-3 py-1"
        style={{
          backgroundColor: "rgba(255,255,255,0.72)",
          borderColor: chatTheme.line,
        }}
      >
        <Text className="text-[11px] font-semibold text-[#5E6A99]">
          {format(new Date(date), "EEEE d MMMM", { locale: ar })}
        </Text>
      </View>
    </View>
  );
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes.toLocaleString("ar")} بايت`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} ك.ب`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} م.ب`;
}

function messageMediaSlots(message: Msg): MediaSlot[] {
  const raw = (message.metadata as { media?: MediaSlot[] } | null)?.media;
  return Array.isArray(raw) ? raw : [];
}

function MessageText({
  content,
  isCustomer,
}: {
  content: string;
  isCustomer: boolean;
}) {
  if (!content) return null;
  const parts = content.split(URL_RE);
  return (
    <Text
      className={`text-right text-sm leading-5 ${
        isCustomer ? "text-[#10214F]" : "text-white"
      }`}
      selectable
    >
      {parts.map((part, index) => {
        const isUrl = /^https?:\/\//i.test(part);
        if (!isUrl) return <Text key={`${index}:${part}`}>{part}</Text>;
        return (
          <Text
            key={`${index}:${part}`}
            onPress={() => Linking.openURL(part)}
            className={isCustomer ? "text-[#273B9A] underline" : "text-[#FDE68A] underline"}
          >
            {part}
          </Text>
        );
      })}
    </Text>
  );
}

function isMediaPlaceholderText(content: string | null | undefined) {
  const normalized = (content ?? "").trim().toLowerCase();
  return (
    normalized === "[صورة]" ||
    normalized === "[image]" ||
    normalized === "[photo]" ||
    normalized === "image" ||
    normalized === "photo" ||
    normalized === "[ملف صوتي]" ||
    normalized === "[audio]" ||
    normalized === "[voice]" ||
    normalized === "🎤 رسالة صوتية"
  );
}

function isAudioSlot(slot: MediaSlot, messageType: string) {
  return (
    messageType === "voice" ||
    messageType === "audio" ||
    (slot.content_type ?? "").toLowerCase().startsWith("audio/")
  );
}

// iOS (AVPlayer) can't decode Ogg/Opus — WhatsApp's voice-note format.
function needsPlayableCopy(slot: MediaSlot) {
  const ct = (slot.content_type ?? "").toLowerCase().split(";")[0].trim();
  return (
    Platform.OS === "ios" &&
    (ct === "audio/ogg" ||
      ct === "audio/opus" ||
      /\.(ogg|opus)$/i.test(slot.storage_path ?? ""))
  );
}

function MediaAttachment({
  slot,
  messageType,
  bubbleTone,
}: {
  slot: MediaSlot;
  messageType: string;
  bubbleTone: "customer" | "agent";
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const isAudio = isAudioSlot(slot, messageType);
  const transcode = isAudio && needsPlayableCopy(slot);

  useEffect(() => {
    let cancelled = false;
    if (!slot.storage_path) return;
    const storagePath = slot.storage_path;
    (async () => {
      if (transcode) {
        // Path convention: <restaurantId>/<conversationId>/...
        const conversationId = storagePath.split("/")[1] ?? "";
        try {
          const res = await getPlayableMediaUrl(conversationId, storagePath);
          if (!cancelled) setUrl(res.url);
        } catch (e: unknown) {
          if (!cancelled) {
            setError(e instanceof Error ? e.message : "تعذّر تحميل الملف");
          }
        }
        return;
      }
      const { data, error } = await supabase.storage
        .from(WHATSAPP_MEDIA_BUCKET)
        .createSignedUrl(storagePath, 60 * 60);
      if (cancelled) return;
      if (error || !data?.signedUrl) {
        setError(error?.message ?? "تعذّر تحميل الملف");
        return;
      }
      setUrl(data.signedUrl);
    })();
    return () => {
      cancelled = true;
    };
  }, [slot.storage_path, transcode]);

  if (slot.delivery_status === "too_large") {
    return (
      <View className="rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2">
        <Text className="text-right text-xs text-amber-800">
          الملف كبير ولم يتم حفظه. {formatBytes(slot.size_bytes)}
        </Text>
      </View>
    );
  }

  if (!slot.storage_path) {
    return (
      <View className="rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2">
        <Text className="text-right text-xs text-rose-800">
          تعذّر تحميل الملف.
        </Text>
      </View>
    );
  }

  if (error) {
    return (
      <View className="rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2">
        <Text className="text-right text-xs text-rose-800">{error}</Text>
      </View>
    );
  }

  if (!url && isAudio) {
    return <VoiceNoteLoading tone={bubbleTone} />;
  }

  if (!url) {
    return (
      <View className="flex-row-reverse items-center gap-2 rounded-2xl px-3 py-2">
        <ActivityIndicator size="small" color={bubbleTone === "customer" ? managerColors.brand : "#FFFFFF"} />
        <Text className={`text-xs ${bubbleTone === "customer" ? "text-[#5E6A99]" : "text-white/80"}`}>
          جارٍ تحميل الملف...
        </Text>
      </View>
    );
  }

  if (isAudio) {
    return <VoiceNotePlayer url={url} tone={bubbleTone} />;
  }

  if (messageType === "image") {
    return (
      <>
        <Pressable
          onPress={() => setPreviewOpen(true)}
          style={mediaStyles.imagePressable}
        >
          <Image
            source={{ uri: url }}
            style={mediaStyles.imageAttachment}
            resizeMode="cover"
          />
        </Pressable>
        <Modal
          visible={previewOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setPreviewOpen(false)}
        >
          <Pressable
            className="flex-1 items-center justify-center bg-black/92 px-4"
            onPress={() => setPreviewOpen(false)}
          >
            <Image
              source={{ uri: url }}
              className="h-[80%] w-full"
              resizeMode="contain"
            />
            <Text className="mt-4 text-sm text-white/78">
              اضغط لإغلاق الصورة
            </Text>
          </Pressable>
        </Modal>
      </>
    );
  }

  return (
    <Pressable
      onPress={() => Linking.openURL(url)}
      className={`flex-row-reverse items-center gap-2 rounded-[18px] border px-3 py-2 ${
        bubbleTone === "customer"
          ? "border-[#D6DDF8] bg-[#F5F7FF]"
          : "border-[#FFD34D] bg-white/10"
      }`}
    >
      <Ionicons
        name={messageType === "video" ? "videocam-outline" : "document-outline"}
        size={18}
        color={bubbleTone === "customer" ? managerColors.brand : "#FFFFFF"}
      />
      <View className="flex-1">
        <Text
          className={`text-right text-xs font-semibold ${
            bubbleTone === "customer" ? "text-[#16245C]" : "text-white"
          }`}
          numberOfLines={1}
        >
          {slot.original_filename || "ملف مرفق"}
        </Text>
        <Text
          className={`mt-0.5 text-right text-[11px] ${
            bubbleTone === "customer" ? "text-[#5E6A99]" : "text-white/72"
          }`}
          numberOfLines={1}
        >
          {[slot.content_type, formatBytes(slot.size_bytes)].filter(Boolean).join(" • ")}
        </Text>
      </View>
      <Ionicons
        name="open-outline"
        size={16}
        color={bubbleTone === "customer" ? managerColors.brand : "#FFFFFF"}
      />
    </Pressable>
  );
}

function MessageBubble({ message }: { message: Msg }) {
  const isCustomer = message.role === "customer";
  const isSystem = message.role === "system";
  const slots = messageMediaSlots(message);
  const displayContent = displayMessageText(message);
  const hasOnlyMediaPlaceholder =
    slots.length > 0 && isMediaPlaceholderText(message.content);
  const failureReason = isCustomer
    ? null
    : deliveryFailureReason(message.delivery_status, message.error_message);
  if (isSystem) {
    return (
      <View className="my-2 items-center">
        <View className="max-w-[90%] flex-row-reverse items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
          <Ionicons name="alert-circle-outline" size={16} color={managerColors.warning} />
          <Text className="flex-1 text-center text-xs leading-5 text-amber-800" selectable>
            {message.content}
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View className={`my-1 flex ${isCustomer ? "items-start" : "items-end"}`}>
      <View
        className={`max-w-[84%] border px-3 py-2 ${
          isCustomer
            ? "rounded-[24px] rounded-tl-md"
            : "rounded-[24px] rounded-tr-md"
        }`}
        style={[
          isCustomer
            ? {
                borderColor: chatTheme.line,
                backgroundColor: chatTheme.customerBubble,
              }
            : {
                borderColor: chatTheme.agentBubbleEdge,
                backgroundColor: chatTheme.agentBubble,
              },
          isCustomer ? softShadow : softShadow,
        ]}
      >
        {slots.length > 0 ? (
          <View className="gap-2">
            {slots.map((slot, index) => (
              <MediaAttachment
                key={`${message.id}:${slot.storage_path ?? index}`}
                slot={slot}
                messageType={message.message_type}
                bubbleTone={isCustomer ? "customer" : "agent"}
              />
            ))}
            {displayContent && !hasOnlyMediaPlaceholder ? (
              <MessageText content={displayContent} isCustomer={isCustomer} />
            ) : null}
          </View>
        ) : (
          <MessageText content={displayContent} isCustomer={isCustomer} />
        )}
        <View className="mt-1 flex-row-reverse items-center gap-1.5">
          <Text
            className={`text-[10px] ${
              isCustomer ? "text-[#7A88B8]" : "text-white/72"
            }`}
          >
            {format(new Date(message.created_at), "HH:mm")}
          </Text>
          {!isCustomer ? <DeliveryTicks status={message.delivery_status} /> : null}
        </View>
      </View>
      {failureReason ? (
        <View style={styles.failureNote}>
          <Ionicons name="alert-circle" size={14} color="#B42318" />
          <Text style={styles.failureNoteText} selectable>
            {failureReason}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const mediaStyles = StyleSheet.create({
  imagePressable: {
    alignSelf: "stretch",
    minWidth: 220,
    maxWidth: 280,
  },
  imageAttachment: {
    width: "100%",
    height: 260,
    borderRadius: 18,
    backgroundColor: "#E8EEFF",
  },
});

// Red banner in the chat header when a pending escalation/approval exists for
// this conversation. Lets the owner see at a glance that their intervention is
// required — the approvals tab is still the place to act, but the signal here
// means owners don't have to cross-reference screens.
function EscalationBanner({
  escalation,
}: {
  escalation: PendingEscalation | null;
}) {
  if (!escalation) return null;
  const reasonLabel = escalationReasonLabel(escalation.reason_code);
  const tone = escalationReasonTone(escalation.reason_code);
  const toneBg =
    tone === "danger" ? "bg-red-50" : tone === "warn" ? "bg-amber-50" : "bg-indigo-50";
  const toneBorder =
    tone === "danger"
      ? "border-red-200"
      : tone === "warn"
      ? "border-amber-200"
      : "border-indigo-200";
  const toneFg =
    tone === "danger"
      ? "text-red-900"
      : tone === "warn"
      ? "text-amber-900"
      : "text-indigo-900";
  const toneIcon =
    tone === "danger" ? "#991B1B" : tone === "warn" ? "#B45309" : "#3730A3";
  const ageLabel = formatDistanceToNowLocal(escalation.created_at);
  return (
    <View className={`mt-1.5 rounded-lg border px-2 py-1.5 ${toneBg} ${toneBorder}`}>
      <View className="flex-row-reverse items-center gap-2">
        <Ionicons name="shield-checkmark" size={16} color={toneIcon} />
        <Text className={`text-right text-xs font-semibold ${toneFg}`}>
          تصعيد:
        </Text>
        <Text
          className={`flex-1 text-right text-xs ${toneFg}`}
          numberOfLines={1}
        >
          {escalation.message || reasonLabel}
        </Text>
        <Text className="text-[10px] text-[#667085]">{ageLabel}</Text>
      </View>
    </View>
  );
}

function formatDistanceToNowLocal(iso: string): string {
  return formatDistanceToNow(new Date(iso), { addSuffix: true, locale: ar });
}

// WhatsApp-style delivery ticks for agent-sent messages.
//   queued/sending → clock icon
//   sent           → single ✓
//   delivered      → double ✓✓ (light)
//   read           → double ✓✓ (sky blue, matches WA)
//   failed/undelivered → red warning (reason shown under the bubble)
function DeliveryTicks({ status }: { status: TwilioStatus }) {
  if (isDeliveryFailure(status)) {
    return <Ionicons name="alert-circle" size={13} color="#FCA5A5" />;
  }
  if (status === "read") {
    return <Ionicons name="checkmark-done" size={14} color="#FDE68A" />;
  }
  if (status === "delivered") {
    return <Ionicons name="checkmark-done" size={14} color="#E5ECFF" />;
  }
  if (status === "sent") {
    return <Ionicons name="checkmark" size={13} color="#E5ECFF" />;
  }
  // queued, sending, null → pending
  return <Ionicons name="time-outline" size={12} color="#D6DDF8" />;
}

function Footer({
  mode,
  isMine,
  claiming,
  sending,
  uploading,
  text,
  setText,
  onClaim,
  onSend,
  onSendVoice,
  expired,
  pendingFile,
  onPickImage,
  onPickDocument,
  onClearPendingFile,
  onSuggest,
}: {
  mode: "unassigned" | "human" | "bot";
  isMine: boolean;
  claiming: "human" | "bot" | null;
  sending: boolean;
  uploading: boolean;
  text: string;
  setText: (v: string) => void;
  onClaim: (m: "human" | "bot") => void;
  onSend: () => void;
  onSendVoice: (note: RecordedVoiceNote) => void;
  expired: boolean;
  pendingFile: PendingFile | null;
  onPickImage: () => void;
  onPickDocument: () => void;
  onClearPendingFile: () => void;
  onSuggest?: () => void;
}) {
  if (mode === "unassigned") {
    return (
      <View
        className="border-t px-3 pb-4 pt-3"
        style={{ borderColor: chatTheme.line, backgroundColor: chatTheme.composerBg }}
      >
        <View className="mb-3 flex-row-reverse items-center justify-center gap-1.5">
          <Ionicons name="hand-left-outline" size={16} color={managerColors.danger} />
          <Text className="text-right text-xs text-[#667085]">
            هذه المحادثة غير مستلمة. اختر جهة الاستلام للرد.
          </Text>
        </View>
        <View className="flex-row-reverse gap-2">
          <Pressable
            onPress={() => onClaim("human")}
            disabled={claiming !== null}
            className="h-11 flex-1 items-center justify-center rounded-2xl px-3"
            style={[premiumShadow, { backgroundColor: managerColors.brand }]}
          >
            {claiming === "human" ? (
              <ActivityIndicator color="#fff" size="small" />
            ) : (
              <Text className="font-semibold text-sm text-white">استلام الآن</Text>
            )}
          </Pressable>
          <Pressable
            onPress={() => onClaim("bot")}
            disabled={claiming !== null}
            className="h-11 flex-1 items-center justify-center rounded-2xl border px-3"
            style={{ borderColor: "#FFD34D", backgroundColor: "#FFFBEF" }}
          >
            {claiming === "bot" ? (
              <ActivityIndicator size="small" />
            ) : (
              <Text className="font-semibold text-sm text-[#8A5E00]">توكيل للبوت</Text>
            )}
          </Pressable>
        </View>
      </View>
    );
  }

  if (mode === "human" && isMine) {
    return (
      <Composer
        sending={sending}
        text={text}
        setText={setText}
        onSend={onSend}
        onSendVoice={onSendVoice}
        expired={expired}
        pendingFile={pendingFile}
        onPickImage={onPickImage}
        onPickDocument={onPickDocument}
        onClearPendingFile={onClearPendingFile}
        onSuggest={onSuggest}
      />
    );
  }

  if (mode === "bot") {
    return (
      <View
        className="border-t flex-row-reverse items-center gap-3 px-3 pb-4 pt-3"
        style={{ borderColor: chatTheme.line, backgroundColor: chatTheme.composerBg }}
      >
        <View
          className="flex-1 rounded-[20px] border px-3 py-3"
          style={{ borderColor: chatTheme.line, backgroundColor: "#FFFFFF" }}
        >
          <View className="flex-row-reverse items-center gap-1.5">
            <Ionicons name="hardware-chip-outline" size={16} color={managerColors.bot} />
            <Text className="text-right text-sm font-bold text-[#16245C]">
              البوت يدير المحادثة
            </Text>
          </View>
          <Text className="mt-0.5 text-right text-xs leading-5 text-[#5E6A99]">
            استلميها يدويًا للرد على العميل.
          </Text>
        </View>
        <Pressable
          onPress={() => onClaim("human")}
          disabled={claiming !== null}
          className="h-11 px-4 items-center justify-center rounded-2xl"
          style={[premiumShadow, { backgroundColor: managerColors.brand }]}
        >
          {claiming === "human" ? (
            <ActivityIndicator color="#fff" size="small" />
          ) : (
            <Text className="font-semibold text-sm text-white">استلام يدوي</Text>
          )}
        </Pressable>
      </View>
    );
  }

  return (
    <View
      className="border-t px-3 pb-4 pt-3"
      style={{ borderColor: chatTheme.line, backgroundColor: chatTheme.composerBg }}
    >
      <View
        className="flex-row-reverse items-center gap-2 rounded-[18px] px-3 py-3"
        style={{ backgroundColor: chatTheme.subtleSurface }}
      >
        <Ionicons name="lock-closed-outline" size={18} color={managerColors.muted} />
        <Text className="flex-1 text-right text-xs leading-5 text-[#667085]">
          هذه المحادثة مستلمة من موظف آخر. يمكنك المتابعة للقراءة فقط.
        </Text>
      </View>
    </View>
  );
}

// Reply composer for the agent who owns the conversation. With nothing typed
// the send button becomes a mic: tap to record a voice note, then send or
// discard it from the recording bar.
function Composer({
  sending,
  text,
  setText,
  onSend,
  onSendVoice,
  expired,
  pendingFile,
  onPickImage,
  onPickDocument,
  onClearPendingFile,
  onSuggest,
}: {
  sending: boolean;
  text: string;
  setText: (v: string) => void;
  onSend: () => void;
  onSendVoice: (note: RecordedVoiceNote) => void;
  expired: boolean;
  pendingFile: PendingFile | null;
  onPickImage: () => void;
  onPickDocument: () => void;
  onClearPendingFile: () => void;
  onSuggest?: () => void;
}) {
  const voice = useVoiceRecorder();

  const startRecording = async () => {
    try {
      await voice.start();
    } catch (e: unknown) {
      Alert.alert(
        "تعذّر بدء التسجيل",
        e instanceof Error ? e.message : "حاول مرة أخرى"
      );
    }
  };

  const sendRecording = async () => {
    try {
      const note = await voice.finish();
      if (note) onSendVoice(note);
    } catch (e: unknown) {
      Alert.alert(
        "تعذّر حفظ التسجيل",
        e instanceof Error ? e.message : "حاول مرة أخرى"
      );
    }
  };

  const canSend = !!pendingFile || text.trim().length > 0;
  const isImage = pendingFile?.type.startsWith("image/");
  return (
    <View
      className="border-t px-3 pb-4 pt-3"
      style={{ borderColor: chatTheme.line, backgroundColor: chatTheme.composerBg }}
    >
      {expired && (
        <View className="mb-2 flex-row-reverse items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
          <Ionicons name="warning-outline" size={17} color={managerColors.warning} />
          <Text className="flex-1 text-right text-xs leading-5 text-amber-800">
            انتهت نافذة الرد المجاني. تأكد من سياسة قوالب واتساب قبل الإرسال.
          </Text>
        </View>
      )}
      {pendingFile && (
        <View
          className="mb-2 flex-row-reverse items-center gap-2 rounded-[18px] border px-3 py-2"
          style={{ borderColor: chatTheme.line, backgroundColor: chatTheme.subtleSurface }}
        >
          <Ionicons
            name={isImage ? "image-outline" : "document-outline"}
            size={18}
            color={managerColors.muted}
          />
          <Text
            className="flex-1 text-right text-xs text-[#344054]"
            numberOfLines={1}
          >
            {pendingFile.name}
          </Text>
          <Pressable
            onPress={onClearPendingFile}
            disabled={sending}
            hitSlop={8}
          >
            <Ionicons name="close-circle" size={18} color={managerColors.muted} />
          </Pressable>
        </View>
      )}
      {onSuggest && !voice.active ? (
        <Pressable
          onPress={onSuggest}
          disabled={sending}
          accessibilityRole="button"
          accessibilityLabel="اقترح رد من مساعد المبيعات"
          className="mb-2 flex-row-reverse items-center gap-1.5 self-end rounded-full border px-3 py-1.5"
          style={{ borderColor: managerColors.border, backgroundColor: managerColors.brandSoft }}
        >
          <Ionicons name="sparkles" size={14} color={managerColors.brand} />
          <Text className="text-xs font-bold text-[#011F91]">اقترح رد</Text>
        </Pressable>
      ) : null}
      {voice.active ? (
        <VoiceRecordingBar
          durationMs={voice.durationMs}
          onCancel={() => void voice.cancel()}
          onSend={() => void sendRecording()}
        />
      ) : (
        <View
          className="flex-row-reverse items-end gap-2 rounded-[24px] border px-2 py-2"
          style={{ borderColor: chatTheme.line, backgroundColor: "#FFFFFF" }}
        >
          <Pressable
            onPress={onPickImage}
            disabled={sending || !!pendingFile}
            hitSlop={6}
            className="h-10 w-10 items-center justify-center rounded-full"
            style={{ backgroundColor: chatTheme.subtleSurface }}
          >
            <Ionicons
              name="image-outline"
              size={19}
              color={sending || !!pendingFile ? "#A8A29E" : managerColors.muted}
            />
          </Pressable>
          <Pressable
            onPress={onPickDocument}
            disabled={sending || !!pendingFile}
            hitSlop={6}
            className="h-10 w-10 items-center justify-center rounded-full"
            style={{ backgroundColor: chatTheme.subtleSurface }}
          >
            <Ionicons
              name="attach-outline"
              size={19}
              color={sending || !!pendingFile ? "#A8A29E" : managerColors.muted}
            />
          </Pressable>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder={pendingFile ? "أضف تعليقًا (اختياري)..." : "اكتب ردك..."}
            placeholderTextColor="#98A2B3"
            className="min-h-11 max-h-28 flex-1 px-2 py-2 text-right text-[#16245C]"
            multiline
          />
          {canSend || sending || !voice.supported ? (
            <Pressable
              onPress={onSend}
              disabled={sending || !canSend}
              className="h-11 w-11 items-center justify-center rounded-full"
              style={
                sending || !canSend
                  ? { backgroundColor: "#D0D5DD" }
                  : [softShadow, { backgroundColor: managerColors.brand }]
              }
            >
              {sending ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Ionicons name="arrow-up" size={18} color="#FFFFFF" />
              )}
            </Pressable>
          ) : (
            <Pressable
              onPress={() => void startRecording()}
              accessibilityLabel="تسجيل رسالة صوتية"
              className="h-11 w-11 items-center justify-center rounded-full"
              style={[softShadow, { backgroundColor: managerColors.brand }]}
            >
              <Ionicons name="mic" size={20} color="#FFFFFF" />
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
}

// Archive toggle button inside the chat header's management modal. Calls the
// archive API and patches the local chat + inbox caches.
function ChatArchiveToggle({
  conversationId,
  isArchived,
  restaurantId,
  teamMemberId,
  onDone,
}: {
  conversationId: string;
  isArchived: boolean;
  restaurantId: string;
  teamMemberId: string;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: async () =>
      setConversationArchived(conversationId, !isArchived),
    onSuccess: (res) => {
      // Update the chat cache so header chip flips.
      qc.setQueryData<ConvPayload>(["conv", conversationId], (prev) =>
        prev
          ? {
              ...prev,
              conversation: {
                ...prev.conversation,
                archived_at: res.archived_at,
              },
            }
          : prev
      );
      // Invalidate both inbox lists so the row moves between tabs.
      qc.invalidateQueries({
        queryKey: ["inbox", restaurantId, teamMemberId, false],
      });
      qc.invalidateQueries({
        queryKey: ["inbox", restaurantId, teamMemberId, true],
      });
      onDone();
    },
    onError: (e: unknown) => {
      Alert.alert(
        "خطأ",
        e instanceof Error ? e.message : "تعذّر تحديث الأرشيف"
      );
    },
  });
  return (
    <Pressable
      disabled={mutation.isPending}
      onPress={() => mutation.mutate()}
      className="flex-row-reverse items-center justify-between rounded-lg border border-stone-200 bg-stone-50 p-3"
    >
      <Text className="text-right text-sm font-semibold text-stone-800">
        {isArchived ? "إلغاء الأرشفة" : "أرشفة المحادثة"}
      </Text>
      <Ionicons
        name={isArchived ? "archive" : "archive-outline"}
        size={20}
        color="#44403C"
      />
    </Pressable>
  );
}

// Modal with a toggleable list of all tenant labels. Tapping a row toggles
// assignment and calls the replace-set API once. Current assignments are
// loaded from the join table on open.
function LabelsPickerModal({
  visible,
  conversationId,
  restaurantId,
  onClose,
}: {
  visible: boolean;
  conversationId: string;
  restaurantId: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const labelsQuery = useQuery({
    queryKey: ["labels", restaurantId],
    enabled: visible && !!restaurantId,
    staleTime: 5 * 60_000,
    queryFn: () => listLabels(),
  });
  const selectedQuery = useQuery({
    queryKey: ["conv-labels", conversationId],
    enabled: visible && !!conversationId,
    queryFn: async (): Promise<string[]> => {
      const { data, error } = await supabase
        .from("conversation_label_assignments")
        .select("label_id")
        .eq("conversation_id", conversationId);
      if (error) throw error;
      return (data ?? []).map((r: { label_id: string }) => r.label_id);
    },
  });
  const [draft, setDraft] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (selectedQuery.data) setDraft(new Set(selectedQuery.data));
  }, [selectedQuery.data]);

  // Inline "create new label" form state. Hidden until the agent taps
  // the "+ تسمية جديدة" button; closes itself after a successful save.
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<LabelColor>("emerald");
  const resetCreateForm = useCallback(() => {
    setCreating(false);
    setNewName("");
    setNewColor("emerald");
  }, []);
  // Reset the create form whenever the modal is dismissed so a reopen
  // starts clean.
  useEffect(() => {
    if (!visible) resetCreateForm();
  }, [visible, resetCreateForm]);

  const createMutation = useMutation({
    mutationFn: async () => {
      const name = newName.trim();
      if (!name) throw new Error("الاسم مطلوب");
      return createLabel({ restaurantId, name, color: newColor });
    },
    onSuccess: (label) => {
      // Preselect the new label so the agent doesn't have to tap it again.
      setDraft((prev) => {
        const n = new Set(prev);
        n.add(label.id);
        return n;
      });
      qc.invalidateQueries({ queryKey: ["labels", restaurantId] });
      resetCreateForm();
    },
    onError: (e: unknown) => {
      Alert.alert(
        "تعذّر إنشاء التسمية",
        e instanceof Error ? e.message : "حدث خطأ"
      );
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () =>
      setConversationLabels(conversationId, Array.from(draft)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["conv-labels", conversationId] });
      // Also nudge the inbox caches so the row chips refresh.
      qc.invalidateQueries({
        queryKey: ["inbox", restaurantId],
        exact: false,
      });
      onClose();
    },
    onError: (e: unknown) => {
      Alert.alert("خطأ", e instanceof Error ? e.message : "تعذّر الحفظ");
    },
  });

  const labels = labelsQuery.data ?? [];

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <Pressable
        className="flex-1 justify-end bg-black/40"
        onPress={onClose}
      >
        <Pressable
          onPress={(e) => e.stopPropagation()}
          className="rounded-t-lg bg-white p-4 pb-8"
        >
          <Text className="text-right text-lg font-bold text-[#16245C]">
            التسميات
          </Text>
          <Text className="mt-1 text-right text-xs text-[#667085]">
            اختر التسميات التي تنطبق على هذه المحادثة.
          </Text>

          <View className="mt-4">
            {labelsQuery.isLoading || selectedQuery.isLoading ? (
              <ActivityIndicator />
            ) : (
              <ScrollView style={{ maxHeight: 320 }}>
                {labels.length === 0 ? (
                  <View className="items-center py-6">
                    <Text className="text-center text-sm text-[#667085]">
                      لا توجد تسميات بعد. أنشئ أول تسمية مثل &quot;بانتظار
                      الدفع&quot; أو &quot;لم يستلم بعد&quot;.
                    </Text>
                  </View>
                ) : (
                  labels.map((l: ConversationLabel) => {
                    const selected = draft.has(l.id);
                    const cls = labelChipClasses[l.color];
                    return (
                      <Pressable
                        key={l.id}
                        onPress={() =>
                          setDraft((prev) => {
                            const n = new Set(prev);
                            if (n.has(l.id)) n.delete(l.id);
                            else n.add(l.id);
                            return n;
                          })
                        }
                        className="flex-row-reverse items-center justify-between border-b border-gray-100 py-3"
                      >
                        <View className="flex-row-reverse items-center gap-2">
                          <View
                            className={`h-3 w-3 rounded-full ${cls.bg} border ${cls.border}`}
                          />
                          <Text className="text-right text-sm font-semibold text-[#16245C]">
                            {l.name}
                          </Text>
                        </View>
                        <Ionicons
                          name={selected ? "checkbox" : "square-outline"}
                          size={22}
                          color={selected ? "#00A884" : "#98A2B3"}
                        />
                      </Pressable>
                    );
                  })
                )}
              </ScrollView>
            )}
          </View>

          {/* Create new label — inline form */}
          {creating ? (
            <View className="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3">
              <Text className="text-right text-xs text-[#667085]">
                اسم التسمية
              </Text>
              <TextInput
                value={newName}
                onChangeText={setNewName}
                placeholder="مثال: بانتظار الدفع"
                maxLength={40}
                textAlign="right"
                className="mt-1 rounded-md border border-gray-200 bg-white px-3 py-2 text-right text-sm text-[#16245C]"
              />
              <Text className="mt-3 text-right text-xs text-[#667085]">
                اللون
              </Text>
              <View className="mt-2 flex-row-reverse flex-wrap gap-2">
                {labelColorOrder.map((c) => {
                  const cls = labelChipClasses[c];
                  const active = newColor === c;
                  return (
                    <Pressable
                      key={c}
                      onPress={() => setNewColor(c)}
                      className={`h-8 w-8 items-center justify-center rounded-full border ${cls.bg} ${active ? "border-[#00A884]" : cls.border}`}
                    >
                      {active ? (
                        <Ionicons name="checkmark" size={16} color="#00A884" />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
              <View className="mt-3 flex-row-reverse gap-2">
                <Pressable
                  disabled={
                    createMutation.isPending || newName.trim().length === 0
                  }
                  onPress={() => createMutation.mutate()}
                  className={`flex-1 items-center rounded-md py-2 ${
                    newName.trim().length === 0
                      ? "bg-[#B6E5D6]"
                      : "bg-[#00A884]"
                  }`}
                >
                  {createMutation.isPending ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text className="font-semibold text-white">إنشاء</Text>
                  )}
                </Pressable>
                <Pressable
                  onPress={resetCreateForm}
                  className="flex-1 items-center rounded-md border border-gray-200 py-2"
                >
                  <Text className="font-semibold text-gray-700">إلغاء</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <Pressable
              onPress={() => setCreating(true)}
              className="mt-3 flex-row-reverse items-center justify-center gap-2 rounded-lg border border-dashed border-[#00A884] py-3"
            >
              <Ionicons name="add-circle-outline" size={18} color="#00A884" />
              <Text className="font-semibold text-[#00A884]">
                تسمية جديدة
              </Text>
            </Pressable>
          )}

          <View className="mt-4 flex-row-reverse gap-2">
            <Pressable
              disabled={saveMutation.isPending}
              onPress={() => saveMutation.mutate()}
              className="flex-1 items-center rounded-lg bg-[#00A884] py-3"
            >
              {saveMutation.isPending ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text className="font-semibold text-white">حفظ</Text>
              )}
            </Pressable>
            <Pressable
              onPress={onClose}
              className="flex-1 items-center rounded-lg border border-gray-200 py-3"
            >
              <Text className="font-semibold text-gray-700">إلغاء</Text>
            </Pressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
