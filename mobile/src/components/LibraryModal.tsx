import React, { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

export interface CachedPageSummary {
  page_number: number;
  board_mode: "auto" | "whiteboard" | "pdf_overlay";
  use_deep_model: boolean;
  title?: string | null;
  created_at?: string | null;
}

export interface LectureSummary {
  id: string;
  title: string;
  total_pages: number;
  created_at?: string | null;
  cached_page_numbers: number[];
  cached_pages: CachedPageSummary[];
  has_cloud_pdf?: boolean;
  storage_path?: string | null;
  file_size_bytes?: number | null;
}

export interface BoardSessionSummary {
  id: string;
  title: string;
  active_lecture_id?: string | null;
  message_count: number;
  step_count: number;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface LibraryModalProps {
  visible: boolean;
  isAuthenticated: boolean;
  supabaseConfigured: boolean;
  loading: boolean;
  uploadingPdf: boolean;
  error: string | null;
  sessions: BoardSessionSummary[];
  lectures: LectureSummary[];
  activeSessionId?: string | null;
  activeLectureId?: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onSignInPress: () => void;
  onSelectSession: (session: BoardSessionSummary) => void;
  onDeleteSession: (sessionId: string) => void;
  onSelectCachedPage: (
    lecture: LectureSummary,
    cachedPage: CachedPageSummary
  ) => void;
  onOpenCloudLecture: (lecture: LectureSummary) => void;
  onDeleteLecture: (lectureId: string) => void;
  onUploadPdfToLibrary: () => void;
}

type LibraryTab = "sessions" | "lectures";

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatFileSize(bytes?: number | null): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRelativeDate(iso?: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;

  const diffMs = Date.now() - date.getTime();
  if (diffMs < 60_000 && diffMs >= -60_000) {
    return "الآن";
  }
  if (diffMs > 0 && diffMs < 3_600_000) {
    const mins = Math.max(1, Math.floor(diffMs / 60_000));
    return `منذ ${mins} د`;
  }
  if (diffMs > 0 && diffMs < 86_400_000) {
    const hours = Math.max(1, Math.floor(diffMs / 3_600_000));
    return `منذ ${hours} س`;
  }
  if (diffMs > 0 && diffMs < 7 * 86_400_000) {
    const days = Math.max(1, Math.floor(diffMs / 86_400_000));
    return days === 1 ? "أمس" : `منذ ${days} أيام`;
  }
  return `${date.getDate()} ${SHORT_MONTHS[date.getMonth()]}`;
}

function formatBoardModeLabel(
  mode: CachedPageSummary["board_mode"]
): string {
  switch (mode) {
    case "whiteboard":
      return "BOARD";
    case "pdf_overlay":
      return "PDF";
    case "auto":
    default:
      return "AUTO";
  }
}

export const LibraryModal: React.FC<LibraryModalProps> = ({
  visible,
  isAuthenticated,
  supabaseConfigured,
  loading,
  uploadingPdf,
  error,
  sessions,
  lectures,
  activeSessionId,
  activeLectureId,
  onClose,
  onRefresh,
  onSignInPress,
  onSelectSession,
  onDeleteSession,
  onSelectCachedPage,
  onOpenCloudLecture,
  onDeleteLecture,
  onUploadPdfToLibrary,
}) => {
  const [activeTab, setActiveTab] = useState<LibraryTab>("sessions");

  const confirmDeleteSession = (session: BoardSessionSummary) => {
    const displayTitle = session.title?.trim() || "هذه السبورة";
    Alert.alert(
      "حذف السبورة • Delete Session",
      `هل أنت متأكد من حذف «${displayTitle}»؟ لا يمكن التراجع عن هذا الإجراء.\n\nDelete this saved whiteboard session?`,
      [
        { text: "إلغاء • Cancel", style: "cancel" },
        {
          text: "حذف • Delete",
          style: "destructive",
          onPress: () => onDeleteSession(session.id),
        },
      ]
    );
  };

  const confirmDeleteLecture = (lecture: LectureSummary) => {
    const displayTitle = lecture.title?.trim() || "هذا الملف";
    Alert.alert(
      "حذف الملف • Delete PDF",
      `هل أنت متأكد من حذف «${displayTitle}» وجميع صفحاته المحفوظة من السحابة؟\n\nDelete this PDF and its cached pages?`,
      [
        { text: "إلغاء • Cancel", style: "cancel" },
        {
          text: "حذف • Delete",
          style: "destructive",
          onPress: () => onDeleteLecture(lecture.id),
        },
      ]
    );
  };

  const renderNotConfiguredCard = () => (
    <View style={styles.noticeCard}>
      <Text style={styles.noticeEmoji}>☁️</Text>
      <Text style={styles.noticeTitle}>
        المكتبة السحابية غير مفعّلة حالياً
      </Text>
      <Text style={styles.noticeBody}>
        لم يتم ربط خدمة السحابة (Supabase) في هذا الإصدار بعد. يمكنك متابعة
        استخدام السبورة محلياً.
      </Text>
      <Text style={styles.noticeSubEn}>
        Cloud library sync is not configured in this environment.
      </Text>
    </View>
  );

  const renderSignInPromptCard = () => (
    <View style={styles.signInCard}>
      <View style={styles.signInBadge}>
        <Text style={styles.signInBadgeText}>☁️ لَوح السحابي • Cloud Sync</Text>
      </View>
      <Text style={styles.signInTitle}>
        احفظ سبوراتك وملفاتك في السحابة
      </Text>
      <Text style={styles.signInBody}>
        سجّل دخولك لفتح حفظ السبورات التلقائي، ومكتبة PDF سحابية حتى 25 MB
        متزامنة عبر أجهزتك، بالإضافة إلى 15 رصيد يومي مجاني.
      </Text>
      <Text style={styles.signInSubEn}>
        Sign in to unlock cloud-saved whiteboards, 25 MB PDF library sync across
        devices, and 15 daily credits.
      </Text>
      <Pressable style={styles.primaryBtn} onPress={onSignInPress}>
        <Text style={styles.primaryBtnText}>تسجيل الدخول • Sign In</Text>
      </Pressable>
    </View>
  );

  const renderLoadingState = () => (
    <View style={styles.centerState}>
      <ActivityIndicator size="large" color="#2563EB" />
      <Text style={styles.centerStateTitle}>
        جاري تحميل مكتبتك السحابية...
      </Text>
      <Text style={styles.centerStateSub}>Loading your cloud library...</Text>
    </View>
  );

  const renderSessionsTab = () => {
    if (!supabaseConfigured) {
      return renderNotConfiguredCard();
    }
    if (!isAuthenticated) {
      return renderSignInPromptCard();
    }
    if (loading && sessions.length === 0) {
      return renderLoadingState();
    }
    if (sessions.length === 0) {
      return (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyEmoji}>📝</Text>
          <Text style={styles.emptyTitle}>لا توجد سبورات محفوظة بعد...</Text>
          <Text style={styles.emptyBody}>
            عندما تبدأ بشرح أي مسألة أو محاضرة على السبورة، سيتم حفظ جلستك هنا
            تلقائياً لتعود إليها في أي وقت.
          </Text>
          <Text style={styles.emptySubEn}>
            No saved whiteboard sessions yet. Start a lesson and it will appear
            here automatically.
          </Text>
        </View>
      );
    }

    return (
      <View style={styles.listStack}>
        {sessions.map((session) => {
          const isActive =
            Boolean(activeSessionId) && session.id === activeSessionId;
          const formattedDate = formatRelativeDate(
            session.updated_at || session.created_at
          );
          const sessionTitle = session.title?.trim() || "سبورة بدون عنوان";

          return (
            <View
              key={session.id}
              style={[styles.itemCard, isActive && styles.itemCardActive]}
            >
              <Pressable
                style={styles.cardMainPress}
                onPress={() => onSelectSession(session)}
                accessibilityRole="button"
                accessibilityLabel={`Open session ${sessionTitle}`}
              >
                <View style={styles.cardTopRow}>
                  <View style={styles.cardTitleWrap}>
                    <Text
                      style={[
                        styles.cardTitle,
                        isActive && styles.cardTitleActive,
                      ]}
                      numberOfLines={2}
                    >
                      {sessionTitle}
                    </Text>
                  </View>
                  {isActive && (
                    <View style={styles.activePill}>
                      <Text style={styles.activePillText}>● نشط</Text>
                    </View>
                  )}
                </View>

                <View style={styles.metaRow}>
                  <View style={styles.metaChip}>
                    <Text style={styles.metaChipText}>
                      ✏️ {session.step_count} خطوات
                    </Text>
                  </View>
                  <View style={styles.metaChip}>
                    <Text style={styles.metaChipText}>
                      💬 {session.message_count} محادثات
                    </Text>
                  </View>
                  {!!formattedDate && (
                    <Text style={styles.dateText}>{formattedDate}</Text>
                  )}
                </View>
              </Pressable>

              <View style={styles.cardFooterRow}>
                <Pressable
                  style={styles.resumeLinkBtn}
                  onPress={() => onSelectSession(session)}
                >
                  <Text style={styles.resumeLinkText}>
                    {isActive
                      ? "مفتوحة حالياً • Active"
                      : "فتح السبورة • Resume"}
                  </Text>
                </Pressable>
                <Pressable
                  style={styles.deleteBtn}
                  onPress={() => confirmDeleteSession(session)}
                  accessibilityRole="button"
                  accessibilityLabel={`Delete session ${sessionTitle}`}
                >
                  <Text style={styles.deleteBtnText}>🗑 حذف</Text>
                </Pressable>
              </View>
            </View>
          );
        })}
      </View>
    );
  };

  const renderLecturesTab = () => {
    if (!supabaseConfigured) {
      return renderNotConfiguredCard();
    }
    if (!isAuthenticated) {
      return renderSignInPromptCard();
    }

    return (
      <View style={styles.listStack}>
        <Pressable
          style={[
            styles.uploadActionBtn,
            uploadingPdf && styles.btnDisabled,
          ]}
          onPress={onUploadPdfToLibrary}
          disabled={uploadingPdf}
          accessibilityRole="button"
          accessibilityLabel="Upload PDF to cloud library"
        >
          {uploadingPdf ? (
            <View style={styles.uploadActionLoadingRow}>
              <ActivityIndicator size="small" color="#FFFFFF" />
              <Text style={styles.uploadActionText}>
                جاري رفع الملف للسحابة... • Uploading PDF...
              </Text>
            </View>
          ) : (
            <Text style={styles.uploadActionText}>
              + رفع ملف PDF للسحابة (≤ 25MB) • Upload PDF
            </Text>
          )}
        </Pressable>

        {loading && lectures.length === 0 ? (
          renderLoadingState()
        ) : lectures.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyEmoji}>📚</Text>
            <Text style={styles.emptyTitle}>لا توجد ملفات PDF محفوظة بعد...</Text>
            <Text style={styles.emptyBody}>
              ارفع محاضراتك وكتبك بصيغة PDF لتصفحها وشرح صفحاتها بالذكاء
              الاصطناعي من أي جهاز.
            </Text>
            <Text style={styles.emptySubEn}>
              Upload a PDF (up to 25 MB) to keep your lectures synced and jump
              back to explained pages instantly.
            </Text>
          </View>
        ) : (
          lectures.map((lecture) => {
            const isActive =
              Boolean(activeLectureId) && lecture.id === activeLectureId;
            const sizeLabel = formatFileSize(lecture.file_size_bytes);
            const dateLabel = formatRelativeDate(lecture.created_at);
            const cachedPages = Array.isArray(lecture.cached_pages)
              ? lecture.cached_pages
              : [];
            const lectureTitle = lecture.title?.trim() || "محاضرة PDF";

            return (
              <View
                key={lecture.id}
                style={[styles.itemCard, isActive && styles.itemCardActive]}
              >
                <View style={styles.cardMainContent}>
                  <View style={styles.cardTopRow}>
                    <View style={styles.cardTitleWrap}>
                      <Text
                        style={[
                          styles.cardTitle,
                          isActive && styles.cardTitleActive,
                        ]}
                        numberOfLines={2}
                      >
                        📄 {lectureTitle}
                      </Text>
                    </View>
                    {isActive && (
                      <View style={styles.activePill}>
                        <Text style={styles.activePillText}>● نشط</Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.metaRow}>
                    <View style={styles.metaChip}>
                      <Text style={styles.metaChipText}>
                        {lecture.total_pages} صفحات
                      </Text>
                    </View>
                    {!!sizeLabel && (
                      <View style={styles.metaChip}>
                        <Text style={styles.metaChipText}>{sizeLabel}</Text>
                      </View>
                    )}
                    {lecture.has_cloud_pdf && (
                      <View style={styles.cloudBadge}>
                        <Text style={styles.cloudBadgeText}>☁️ سحابي</Text>
                      </View>
                    )}
                    {!!dateLabel && (
                      <Text style={styles.dateText}>{dateLabel}</Text>
                    )}
                  </View>

                  {cachedPages.length > 0 && (
                    <View style={styles.cachedSection}>
                      <Text style={styles.cachedSectionLabel}>
                        صفحات مشروحة • Cached Pages ({cachedPages.length})
                      </Text>
                      <View style={styles.cachedChipsWrap}>
                        {cachedPages.map((cp) => {
                          const modeTag = formatBoardModeLabel(cp.board_mode);
                          const speedGlyph = cp.use_deep_model ? "✨" : "⚡";
                          const chipKey = `${lecture.id}-p${cp.page_number}-${cp.board_mode}-${cp.use_deep_model ? "deep" : "fast"}`;
                          return (
                            <Pressable
                              key={chipKey}
                              style={styles.cachedChip}
                              onPress={() => onSelectCachedPage(lecture, cp)}
                              accessibilityRole="button"
                              accessibilityLabel={`Open cached page ${cp.page_number}`}
                            >
                              <Text style={styles.cachedChipText}>
                                P.{cp.page_number} • {modeTag} {speedGlyph}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  )}
                </View>

                <View style={styles.cardFooterRow}>
                  <Pressable
                    style={styles.openLectureBtn}
                    onPress={() => onOpenCloudLecture(lecture)}
                    accessibilityRole="button"
                    accessibilityLabel={`Open lecture ${lectureTitle}`}
                  >
                    <Text style={styles.openLectureBtnText}>
                      فتح الملف • Open
                    </Text>
                  </Pressable>
                  <Pressable
                    style={styles.deleteBtn}
                    onPress={() => confirmDeleteLecture(lecture)}
                    accessibilityRole="button"
                    accessibilityLabel={`Delete lecture ${lectureTitle}`}
                  >
                    <Text style={styles.deleteBtnText}>🗑 حذف</Text>
                  </Pressable>
                </View>
              </View>
            );
          })
        )}
      </View>
    );
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropDismissArea}
          onPress={onClose}
          accessibilityLabel="Close library overlay"
        />

        <View style={styles.sheet}>
          <View style={styles.handleBar} />

          {/* Header */}
          <View style={styles.headerRow}>
            <View style={styles.headerTitleWrap}>
              <Text style={styles.headerTitle}>المكتبة • Library</Text>
            </View>
            <View style={styles.headerActions}>
              <Pressable
                style={[
                  styles.headerIconBtn,
                  (loading || !supabaseConfigured || !isAuthenticated) &&
                    styles.headerIconBtnMuted,
                ]}
                onPress={onRefresh}
                disabled={loading || !supabaseConfigured || !isAuthenticated}
                accessibilityRole="button"
                accessibilityLabel="Refresh library"
              >
                {loading ? (
                  <ActivityIndicator size="small" color="#2563EB" />
                ) : (
                  <Text style={styles.headerIconText}>↻</Text>
                )}
              </Pressable>
              <Pressable
                style={styles.headerIconBtn}
                onPress={onClose}
                accessibilityRole="button"
                accessibilityLabel="Close library"
              >
                <Text style={styles.headerIconText}>✕</Text>
              </Pressable>
            </View>
          </View>

          {/* Segmented Tabs */}
          <View style={styles.segmentTrack}>
            <Pressable
              style={[
                styles.segmentBtn,
                activeTab === "sessions" && styles.segmentBtnActive,
              ]}
              onPress={() => setActiveTab("sessions")}
              accessibilityRole="tab"
              accessibilityState={{ selected: activeTab === "sessions" }}
            >
              <View style={styles.segmentInnerRow}>
                <Text
                  style={[
                    styles.segmentText,
                    activeTab === "sessions" && styles.segmentTextActive,
                  ]}
                  numberOfLines={1}
                >
                  سبوراتي المحفوظة
                </Text>
                {isAuthenticated && supabaseConfigured && (
                  <View
                    style={[
                      styles.countBadge,
                      activeTab === "sessions" && styles.countBadgeActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.countBadgeText,
                        activeTab === "sessions" && styles.countBadgeTextActive,
                      ]}
                    >
                      {sessions.length}
                    </Text>
                  </View>
                )}
              </View>
            </Pressable>

            <Pressable
              style={[
                styles.segmentBtn,
                activeTab === "lectures" && styles.segmentBtnActive,
              ]}
              onPress={() => setActiveTab("lectures")}
              accessibilityRole="tab"
              accessibilityState={{ selected: activeTab === "lectures" }}
            >
              <View style={styles.segmentInnerRow}>
                <Text
                  style={[
                    styles.segmentText,
                    activeTab === "lectures" && styles.segmentTextActive,
                  ]}
                  numberOfLines={1}
                >
                  ملفاتي
                </Text>
                {isAuthenticated && supabaseConfigured && (
                  <View
                    style={[
                      styles.countBadge,
                      activeTab === "lectures" && styles.countBadgeActive,
                    ]}
                  >
                    <Text
                      style={[
                        styles.countBadgeText,
                        activeTab === "lectures" && styles.countBadgeTextActive,
                      ]}
                    >
                      {lectures.length}
                    </Text>
                  </View>
                )}
              </View>
            </Pressable>
          </View>

          {/* Error Banner */}
          {!!error && (
            <View style={styles.errorBanner}>
              <Text style={styles.errorBannerText}>{error}</Text>
              {isAuthenticated && supabaseConfigured && !loading && (
                <Pressable style={styles.errorRetryBtn} onPress={onRefresh}>
                  <Text style={styles.errorRetryText}>↻ إعادة المحاولة</Text>
                </Pressable>
              )}
            </View>
          )}

          {/* Scrollable Tab Body */}
          <ScrollView
            style={styles.bodyScroll}
            contentContainerStyle={styles.bodyScrollContent}
            showsVerticalScrollIndicator={false}
          >
            {activeTab === "sessions"
              ? renderSessionsTab()
              : renderLecturesTab()}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(15, 23, 42, 0.48)",
    justifyContent: "flex-end",
  },
  backdropDismissArea: {
    flex: 1,
  },
  sheet: {
    width: "100%",
    maxWidth: 640,
    alignSelf: "center",
    maxHeight: "88%",
    minHeight: "56%",
    backgroundColor: "#FAF8F5",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: 1,
    borderBottomWidth: 0,
    borderColor: "#E7E2D9",
    paddingTop: 10,
    paddingHorizontal: 18,
    paddingBottom: Platform.OS === "ios" ? 28 : 16,
    shadowColor: "#0F172A",
    shadowOpacity: 0.24,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: -8 },
    elevation: 16,
  },
  handleBar: {
    width: 42,
    height: 4,
    borderRadius: 2,
    backgroundColor: "#D6D1C7",
    alignSelf: "center",
    marginBottom: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 14,
  },
  headerTitleWrap: {
    flex: 1,
    paddingRight: 10,
  },
  headerTitle: {
    fontSize: 19,
    fontWeight: "800",
    color: "#0F172A",
    includeFontPadding: false,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  headerIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#EFECE6",
    alignItems: "center",
    justifyContent: "center",
  },
  headerIconBtnMuted: {
    opacity: 0.55,
  },
  headerIconText: {
    fontSize: 15,
    fontWeight: "800",
    color: "#334155",
    includeFontPadding: false,
  },
  segmentTrack: {
    flexDirection: "row",
    backgroundColor: "#EFECE6",
    borderRadius: 13,
    padding: 3,
    gap: 4,
    marginBottom: 12,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 9,
    paddingHorizontal: 8,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentBtnActive: {
    backgroundColor: "#FFFFFF",
    shadowColor: "#0F172A",
    shadowOpacity: 0.08,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  segmentInnerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  segmentText: {
    fontSize: 13,
    fontWeight: "700",
    color: "#64748B",
    includeFontPadding: false,
  },
  segmentTextActive: {
    color: "#2563EB",
  },
  countBadge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 10,
    backgroundColor: "#E2DDD4",
    alignItems: "center",
    justifyContent: "center",
  },
  countBadgeActive: {
    backgroundColor: "#EFF6FF",
  },
  countBadgeText: {
    fontSize: 11,
    fontWeight: "800",
    color: "#475569",
    includeFontPadding: false,
  },
  countBadgeTextActive: {
    color: "#2563EB",
  },
  errorBanner: {
    backgroundColor: "#FEF2F2",
    borderWidth: 1,
    borderColor: "#FCA5A5",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 12,
    gap: 6,
  },
  errorBannerText: {
    fontSize: 12.5,
    lineHeight: 18,
    fontWeight: "600",
    color: "#B91C1C",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  errorRetryBtn: {
    alignSelf: "flex-start",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: "#FEE2E2",
  },
  errorRetryText: {
    fontSize: 11.5,
    fontWeight: "700",
    color: "#991B1B",
    includeFontPadding: false,
  },
  bodyScroll: {
    flex: 1,
  },
  bodyScrollContent: {
    paddingBottom: 18,
    flexGrow: 1,
  },
  listStack: {
    gap: 12,
  },
  noticeCard: {
    backgroundColor: "#FEF3C7",
    borderWidth: 1,
    borderColor: "#FDE68A",
    borderRadius: 18,
    paddingHorizontal: 18,
    paddingVertical: 22,
    alignItems: "center",
    gap: 8,
    marginTop: 8,
  },
  noticeEmoji: {
    fontSize: 28,
  },
  noticeTitle: {
    fontSize: 15.5,
    fontWeight: "800",
    color: "#92400E",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  noticeBody: {
    fontSize: 13,
    lineHeight: 19,
    color: "#92400E",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  noticeSubEn: {
    fontSize: 11.5,
    lineHeight: 16,
    color: "#B45309",
    textAlign: "center",
    includeFontPadding: false,
  },
  signInCard: {
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "#E7E2D9",
    borderRadius: 20,
    paddingHorizontal: 20,
    paddingVertical: 22,
    alignItems: "center",
    gap: 10,
    marginTop: 6,
    shadowColor: "#0F172A",
    shadowOpacity: 0.06,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 2,
  },
  signInBadge: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  signInBadgeText: {
    fontSize: 11.5,
    fontWeight: "800",
    color: "#1D4ED8",
    includeFontPadding: false,
  },
  signInTitle: {
    fontSize: 17,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  signInBody: {
    fontSize: 13.5,
    lineHeight: 20,
    color: "#334155",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  signInSubEn: {
    fontSize: 12,
    lineHeight: 17,
    color: "#64748B",
    textAlign: "center",
    marginBottom: 4,
    includeFontPadding: false,
  },
  primaryBtn: {
    width: "100%",
    backgroundColor: "#2563EB",
    borderRadius: 14,
    paddingVertical: 13,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#2563EB",
    shadowOpacity: 0.25,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  primaryBtnText: {
    fontSize: 14.5,
    fontWeight: "800",
    color: "#FFFFFF",
    includeFontPadding: false,
  },
  uploadActionBtn: {
    backgroundColor: "#2563EB",
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#2563EB",
    shadowOpacity: 0.22,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 3,
  },
  uploadActionLoadingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  uploadActionText: {
    fontSize: 13.5,
    fontWeight: "800",
    color: "#FFFFFF",
    textAlign: "center",
    includeFontPadding: false,
  },
  btnDisabled: {
    opacity: 0.65,
  },
  centerState: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 42,
    gap: 10,
  },
  centerStateTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: "#334155",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  centerStateSub: {
    fontSize: 12,
    color: "#64748B",
    textAlign: "center",
    includeFontPadding: false,
  },
  emptyCard: {
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "#E7E2D9",
    borderRadius: 18,
    paddingHorizontal: 20,
    paddingVertical: 26,
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  emptyEmoji: {
    fontSize: 30,
  },
  emptyTitle: {
    fontSize: 15.5,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  emptyBody: {
    fontSize: 13,
    lineHeight: 19,
    color: "#475569",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  emptySubEn: {
    fontSize: 11.5,
    lineHeight: 16,
    color: "#94A3B8",
    textAlign: "center",
    includeFontPadding: false,
  },
  itemCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    overflow: "hidden",
    shadowColor: "#0F172A",
    shadowOpacity: 0.05,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  itemCardActive: {
    borderColor: "#2563EB",
    borderWidth: 1.5,
    backgroundColor: "#F8FBFF",
  },
  cardMainPress: {
    paddingHorizontal: 14,
    paddingTop: 13,
    paddingBottom: 11,
    gap: 9,
  },
  cardMainContent: {
    paddingHorizontal: 14,
    paddingTop: 13,
    paddingBottom: 11,
    gap: 9,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitleWrap: {
    flex: 1,
  },
  cardTitle: {
    fontSize: 15,
    lineHeight: 21,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  cardTitleActive: {
    color: "#1D4ED8",
  },
  activePill: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#93C5FD",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  activePillText: {
    fontSize: 11,
    fontWeight: "800",
    color: "#2563EB",
    includeFontPadding: false,
  },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  metaChip: {
    backgroundColor: "#F5F2EC",
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  metaChipText: {
    fontSize: 11.5,
    fontWeight: "700",
    color: "#475569",
    includeFontPadding: false,
  },
  cloudBadge: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  cloudBadgeText: {
    fontSize: 11,
    fontWeight: "700",
    color: "#1D4ED8",
    includeFontPadding: false,
  },
  dateText: {
    fontSize: 11.5,
    fontWeight: "600",
    color: "#94A3B8",
    marginLeft: "auto",
    includeFontPadding: false,
  },
  cachedSection: {
    marginTop: 2,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: "#EFECE6",
    gap: 6,
  },
  cachedSectionLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: "#64748B",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  cachedChipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  cachedChip: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 9,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  cachedChipText: {
    fontSize: 11.5,
    fontWeight: "700",
    color: "#1E40AF",
    includeFontPadding: false,
  },
  cardFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 9,
    backgroundColor: "#FAF8F5",
    borderTopWidth: 1,
    borderTopColor: "#EFECE6",
    gap: 10,
  },
  resumeLinkBtn: {
    flex: 1,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 9,
    backgroundColor: "#EFF6FF",
    alignItems: "center",
    justifyContent: "center",
  },
  resumeLinkText: {
    fontSize: 12.5,
    fontWeight: "800",
    color: "#2563EB",
    includeFontPadding: false,
  },
  openLectureBtn: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: "#2563EB",
    alignItems: "center",
    justifyContent: "center",
  },
  openLectureBtnText: {
    fontSize: 12.5,
    fontWeight: "800",
    color: "#FFFFFF",
    includeFontPadding: false,
  },
  deleteBtn: {
    paddingVertical: 7,
    paddingHorizontal: 11,
    borderRadius: 9,
    backgroundColor: "#FEF2F2",
    borderWidth: 1,
    borderColor: "#FECACA",
    alignItems: "center",
    justifyContent: "center",
  },
  deleteBtnText: {
    fontSize: 12,
    fontWeight: "700",
    color: "#B91C1C",
    includeFontPadding: false,
  },
});

export default LibraryModal;
