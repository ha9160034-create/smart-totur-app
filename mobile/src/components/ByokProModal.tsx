import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  isPlausibleGeminiKey,
  maskApiKey,
  sanitizeGeminiApiKey,
} from "../lib/byok";

export interface RedeemResult {
  success: boolean;
  plan?: "free" | "pro";
  pro_expires_at?: string | null;
  message: string;
}

export interface ByokProModalProps {
  visible: boolean;
  isAuthenticated: boolean;
  isAdmin: boolean;
  userEmail?: string | null;
  userPlan: "free" | "pro";
  proExpiresAt?: string | null;
  remainingCredits: number;
  maxCredits: number;
  byokApiKey: string;
  byokEnabled: boolean;
  onClose: () => void;
  onSignInPress: () => void;
  onSaveByokKey: (apiKey: string) => Promise<void>;
  onToggleByokEnabled: (enabled: boolean) => Promise<void>;
  onClearByokKey: () => Promise<void>;
  onRedeemCode: (code: string) => Promise<RedeemResult>;
}

type ModalTab = "byok" | "pro";

interface FeedbackState {
  type: "success" | "error";
  text: string;
}

const GOOGLE_AI_STUDIO_KEY_URL = "https://aistudio.google.com/apikey";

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

function formatExpiryDate(iso?: string | null): string {
  if (!iso) {
    return "تفعيل دائم • Active";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const day = date.getDate();
  const month = SHORT_MONTHS[date.getMonth()];
  const year = date.getFullYear();
  return `صالح حتى ${day} ${month} ${year} • Valid until ${day} ${month} ${year}`;
}

export const ByokProModal: React.FC<ByokProModalProps> = ({
  visible,
  isAuthenticated,
  isAdmin,
  userEmail,
  userPlan,
  proExpiresAt,
  remainingCredits,
  maxCredits,
  byokApiKey,
  byokEnabled,
  onClose,
  onSignInPress,
  onSaveByokKey,
  onToggleByokEnabled,
  onClearByokKey,
  onRedeemCode,
}) => {
  const [activeTab, setActiveTab] = useState<ModalTab>("byok");

  // BYOK tab state
  const [keyInput, setKeyInput] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [togglingByok, setTogglingByok] = useState(false);
  const [clearingKey, setClearingKey] = useState(false);
  const [byokFeedback, setByokFeedback] = useState<FeedbackState | null>(null);

  // Pro redeem tab state
  const [codeInput, setCodeInput] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [redeemFeedback, setRedeemFeedback] = useState<FeedbackState | null>(
    null
  );

  const trimmedSavedKey = sanitizeGeminiApiKey(byokApiKey);
  const hasSavedKey = trimmedSavedKey.length > 0;
  const byokBusy = savingKey || togglingByok || clearingKey;

  useEffect(() => {
    if (visible) {
      setByokFeedback(null);
      setRedeemFeedback(null);
    }
  }, [visible]);

  const handleSaveKey = async () => {
    const cleaned = sanitizeGeminiApiKey(keyInput);
    if (!cleaned) {
      setByokFeedback({
        type: "error",
        text: "الرجاء لصق مفتاح Gemini API أولاً • Please paste your Gemini API key first.",
      });
      return;
    }
    if (!isPlausibleGeminiKey(cleaned)) {
      setByokFeedback({
        type: "error",
        text: "صيغة المفتاح غير صالحة (يجب أن يكون 20–128 حرفاً إنجليزياً بدون مسافات) • Invalid Gemini API key format.",
      });
      return;
    }

    setSavingKey(true);
    setByokFeedback(null);
    try {
      await onSaveByokKey(cleaned);
      setKeyInput("");
      setByokFeedback({
        type: "success",
        text: "تم حفظ وتفعيل مفتاح Gemini بنجاح • API key saved and enabled.",
      });
    } catch (err) {
      setByokFeedback({
        type: "error",
        text:
          err instanceof Error && err.message
            ? err.message
            : "تعذر حفظ المفتاح في SecureStore • Could not save API key.",
      });
    } finally {
      setSavingKey(false);
    }
  };

  const handleToggleByok = async (nextValue: boolean) => {
    if (!hasSavedKey || byokBusy) {
      return;
    }
    setTogglingByok(true);
    setByokFeedback(null);
    try {
      await onToggleByokEnabled(nextValue);
      setByokFeedback({
        type: "success",
        text: nextValue
          ? "تم تفعيل وضع BYOK — ستُرسل الطلبات بمفتاحك الشخصي • BYOK enabled."
          : "تم إيقاف وضع BYOK مؤقتاً — تم الرجوع لرصيد الحساب • BYOK paused.",
      });
    } catch (err) {
      setByokFeedback({
        type: "error",
        text:
          err instanceof Error && err.message
            ? err.message
            : "تعذر تحديث حالة المفتاح • Could not update BYOK setting.",
      });
    } finally {
      setTogglingByok(false);
    }
  };

  const handleClearKey = async () => {
    if (!hasSavedKey || byokBusy) {
      return;
    }
    setClearingKey(true);
    setByokFeedback(null);
    try {
      await onClearByokKey();
      setKeyInput("");
      setByokFeedback({
        type: "success",
        text: "تم مسح المفتاح من الجهاز نهائياً • API key cleared from device.",
      });
    } catch (err) {
      setByokFeedback({
        type: "error",
        text:
          err instanceof Error && err.message
            ? err.message
            : "تعذر مسح المفتاح • Could not clear API key.",
      });
    } finally {
      setClearingKey(false);
    }
  };

  const handleOpenAiStudio = async () => {
    try {
      await Linking.openURL(GOOGLE_AI_STUDIO_KEY_URL);
    } catch {
      setByokFeedback({
        type: "error",
        text: "تعذر فتح الرابط تلقائياً — افتح aistudio.google.com/apikey من المتصفح • Open aistudio.google.com/apikey in your browser.",
      });
    }
  };

  const handleRedeemCode = async () => {
    const cleanedCode = codeInput.trim().toUpperCase();
    if (!cleanedCode) {
      setRedeemFeedback({
        type: "error",
        text: "أدخل كود التفعيل أولاً • Please enter an activation code.",
      });
      return;
    }

    setRedeeming(true);
    setRedeemFeedback(null);
    try {
      const result = await onRedeemCode(cleanedCode);
      if (result.success) {
        setCodeInput("");
        setRedeemFeedback({
          type: "success",
          text:
            result.message ||
            "تم تفعيل اشتراك لَوح برو بنجاح! • Lawh Pro activated successfully!",
        });
      } else {
        setRedeemFeedback({
          type: "error",
          text:
            result.message ||
            "الكود غير صالح أو تم استخدامه مسبقاً • Invalid or expired code.",
        });
      }
    } catch (err) {
      setRedeemFeedback({
        type: "error",
        text:
          err instanceof Error && err.message
            ? err.message
            : "تعذر الاتصال بالخادم لتفعيل الكود • Could not redeem code right now.",
      });
    } finally {
      setRedeeming(false);
    }
  };

  const renderStatusBanner = () => {
    if (isAdmin) {
      return (
        <View style={[styles.statusBanner, styles.statusBannerAdmin]}>
          <View style={styles.statusHeaderRow}>
            <View style={[styles.statusPill, styles.statusPillAdmin]}>
              <Text style={styles.statusPillAdminText}>
                🛡️ Admin • بلا حدود
              </Text>
            </View>
          </View>
          <Text style={styles.statusBannerSubAdmin} numberOfLines={1}>
            {userEmail ? userEmail : "حساب مشرف بصلاحيات غير محدودة"}
          </Text>
        </View>
      );
    }

    if (userPlan === "pro") {
      return (
        <View style={[styles.statusBanner, styles.statusBannerPro]}>
          <View style={styles.statusHeaderRow}>
            <View style={[styles.statusPill, styles.statusPillPro]}>
              <Text style={styles.statusPillProText}>
                ★ لَوح برو • Lawh Pro
              </Text>
            </View>
          </View>
          <Text style={styles.statusBannerSubPro}>
            {formatExpiryDate(proExpiresAt)}
          </Text>
        </View>
      );
    }

    if (byokEnabled && hasSavedKey) {
      return (
        <View style={[styles.statusBanner, styles.statusBannerByok]}>
          <View style={styles.statusHeaderRow}>
            <View style={[styles.statusPill, styles.statusPillByok]}>
              <Text style={styles.statusPillByokText}>
                🔑 وضع BYOK مفعّل • مفتاحك الشخصي
              </Text>
            </View>
          </View>
          <Text style={styles.statusBannerSubByok}>
            يتم استخدام مفتاح Gemini الخاص بك مباشرةً دون استهلاك الرصيد اليومي
          </Text>
        </View>
      );
    }

    const safeRemaining = Math.max(0, remainingCredits);
    const safeMax = Math.max(1, maxCredits);
    return (
      <View style={[styles.statusBanner, styles.statusBannerFree]}>
        <View style={styles.statusFreeRow}>
          <View style={styles.creditsBadge}>
            <Text style={styles.creditsBadgeText}>
              {safeRemaining} / {safeMax}
            </Text>
          </View>
          <View style={styles.statusFreeCopy}>
            <Text style={styles.statusFreeTitle}>
              ⚡ الرصيد الحالي • Current Credits
            </Text>
            <Text style={styles.statusFreeSub}>
              {isAuthenticated
                ? "خطة مجانية — أضف مفتاحك الشخصي أو فعّل لَوح برو بلا حدود"
                : "وضع الزائر — سجّل دخولك أو أضف مفتاح Gemini الشخصي"}
            </Text>
          </View>
        </View>
      </View>
    );
  };

  const renderByokTab = () => (
    <View style={styles.tabBody}>
      {/* Enable / Disable Switch Card */}
      <View style={styles.sectionCard}>
        <View style={styles.switchRow}>
          <Switch
            value={hasSavedKey && byokEnabled}
            onValueChange={(val) => void handleToggleByok(val)}
            disabled={!hasSavedKey || byokBusy}
            trackColor={{ false: "#CBD5E1", true: "#93C5FD" }}
            thumbColor={hasSavedKey && byokEnabled ? "#2563EB" : "#F8FAFC"}
            accessibilityLabel="Toggle BYOK personal Gemini key"
          />
          <View style={styles.switchCopy}>
            <Text style={styles.sectionTitle}>
              تفعيل مفتاحي الشخصي • Enable BYOK
            </Text>
            <Text style={styles.sectionHint}>
              {hasSavedKey
                ? byokEnabled
                  ? "مفعّل — تُستخدم حصتك الخاصة من Google AI Studio"
                  : "متوقف مؤقتاً — فعّله لاستخدام مفتاحك المحفوظ"
                : "أضف مفتاح Gemini أدناه لتفعيل هذا الخيار"}
            </Text>
          </View>
        </View>

        {/* Saved Masked Key Pill + Clear Button */}
        {hasSavedKey && (
          <View style={styles.savedKeyBox}>
            <View style={styles.savedKeyTopRow}>
              <Pressable
                style={[styles.clearBtn, byokBusy && styles.btnDisabled]}
                onPress={() => void handleClearKey()}
                disabled={byokBusy}
                accessibilityRole="button"
                accessibilityLabel="Clear saved Gemini API key"
              >
                {clearingKey ? (
                  <ActivityIndicator size="small" color="#B91C1C" />
                ) : (
                  <Text style={styles.clearBtnText}>مسح المفتاح • Clear</Text>
                )}
              </Pressable>

              <View style={styles.maskedKeyPill}>
                <Text style={styles.maskedKeyLabel}>🔑</Text>
                <Text style={styles.maskedKeyText} numberOfLines={1}>
                  {maskApiKey(trimmedSavedKey)}
                </Text>
              </View>
            </View>
          </View>
        )}
      </View>

      {/* Key Input & Save Button */}
      <View style={styles.sectionCard}>
        <Text style={styles.fieldLabel}>
          {hasSavedKey
            ? "تحديث مفتاح Gemini API • Replace Key"
            : "مفتاح Gemini API • Your Gemini Key"}
        </Text>
        <TextInput
          value={keyInput}
          onChangeText={(text) => {
            setKeyInput(text);
            if (byokFeedback) setByokFeedback(null);
          }}
          placeholder="AIzaSy..."
          placeholderTextColor="#94A3B8"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!byokBusy}
          style={styles.input}
          returnKeyType="done"
          onSubmitEditing={() => void handleSaveKey()}
        />

        {byokFeedback && (
          <View
            style={
              byokFeedback.type === "success"
                ? styles.successBox
                : styles.errorBox
            }
          >
            <Text
              style={
                byokFeedback.type === "success"
                  ? styles.successText
                  : styles.errorText
              }
            >
              {byokFeedback.text}
            </Text>
          </View>
        )}

        <Pressable
          style={[styles.primaryBtn, byokBusy && styles.btnDisabled]}
          onPress={() => void handleSaveKey()}
          disabled={byokBusy}
          accessibilityRole="button"
          accessibilityLabel="Save and enable Gemini API key"
        >
          {savingKey ? (
            <ActivityIndicator size="small" color="#FFFFFF" />
          ) : (
            <Text style={styles.primaryBtnText}>
              حفظ وتفعيل المفتاح • Save Key
            </Text>
          )}
        </Pressable>
      </View>

      {/* Compact Google AI Studio Guide & Privacy Reassurance */}
      <View style={styles.guideBox}>
        <Text style={styles.guideTitle}>
          كيف تحصل على مفتاح Gemini مجاني؟ • Get a Free Key
        </Text>
        <Text style={styles.guideStep}>
          1. افتح Google AI Studio وسجّل بحسابك في Google.
        </Text>
        <Text style={styles.guideStep}>
          2. اضغط «Create API key» وانسخ المفتاح الذي يبدأ بـ AIzaSy ثم الصقه
          أعلاه.
        </Text>

        <Pressable
          style={styles.studioLinkBtn}
          onPress={() => void handleOpenAiStudio()}
          accessibilityRole="link"
          accessibilityLabel="Open Google AI Studio API Key page"
        >
          <Text style={styles.studioLinkBtnText}>
            ↗ فتح aistudio.google.com/apikey
          </Text>
        </Pressable>

        <View style={styles.privacyNote}>
          <Text style={styles.privacyNoteText}>
            🔒 يُحفظ مفتاحك محلياً بتشفير SecureStore على جهازك فقط، ولا يُخزّن
            أبداً على خوادم لَوح. Stored locally in encrypted SecureStore — never
            saved on Lawh servers.
          </Text>
        </View>
      </View>
    </View>
  );

  const renderProTab = () => (
    <View style={styles.tabBody}>
      {/* Lawh Pro Benefits Card */}
      <View style={styles.proBenefitsCard}>
        <Text style={styles.proBenefitsTitle}>
          ★ مزايا لَوح برو • Lawh Pro Benefits
        </Text>
        <View style={styles.benefitItem}>
          <Text style={styles.benefitCheck}>✓</Text>
          <View style={styles.benefitCopy}>
            <Text style={styles.benefitTitle}>
              دروس سبورة ذكية و Vision OCR بلا حدود يومياً
            </Text>
            <Text style={styles.benefitSub}>
              Unlimited daily whiteboard lessons & Vision OCR
            </Text>
          </View>
        </View>

        <View style={styles.benefitItem}>
          <Text style={styles.benefitCheck}>✓</Text>
          <View style={styles.benefitCopy}>
            <Text style={styles.benefitTitle}>
              مكتبة PDF سحابية حتى 25 ميغابايت لكل ملف
            </Text>
            <Text style={styles.benefitSub}>
              Cloud PDF library up to 25 MB per lecture
            </Text>
          </View>
        </View>

        <View style={styles.benefitItem}>
          <Text style={styles.benefitCheck}>✓</Text>
          <View style={styles.benefitCopy}>
            <Text style={styles.benefitTitle}>
              مزامنة السبورات والمحاضرات المحفوظة عبر أجهزتك
            </Text>
            <Text style={styles.benefitSub}>
              Synced saved sessions across all your devices
            </Text>
          </View>
        </View>
      </View>

      {/* Sign-in Prompt OR Activation Code Form */}
      {!isAuthenticated ? (
        <View style={styles.signInPromptCard}>
          <Text style={styles.signInPromptTitle}>
            سجّل دخولك أولاً لتفعيل كود لَوح برو
          </Text>
          <Text style={styles.signInPromptSub}>
            يلزم وجود حساب مجاني في لَوح لربط اشتراك Pro بحسابك ومزامنته عبر
            أجهزتك.
          </Text>
          <Pressable
            style={styles.primaryBtn}
            onPress={onSignInPress}
            accessibilityRole="button"
            accessibilityLabel="Sign in to redeem Lawh Pro code"
          >
            <Text style={styles.primaryBtnText}>
              تسجيل الدخول لتفعيل الكود • Sign In to Redeem
            </Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.sectionCard}>
          <Text style={styles.fieldLabel}>
            كود تفعيل لَوح برو • Activation Code
          </Text>
          <TextInput
            value={codeInput}
            onChangeText={(text) => {
              setCodeInput(text);
              if (redeemFeedback) setRedeemFeedback(null);
            }}
            placeholder="LAWH-PRO-XXXX-XXXX"
            placeholderTextColor="#94A3B8"
            autoCapitalize="characters"
            autoCorrect={false}
            editable={!redeeming}
            style={[styles.input, styles.codeInput]}
            returnKeyType="go"
            onSubmitEditing={() => void handleRedeemCode()}
          />

          {redeemFeedback && (
            <View
              style={
                redeemFeedback.type === "success"
                  ? styles.successBox
                  : styles.errorBox
              }
            >
              <Text
                style={
                  redeemFeedback.type === "success"
                    ? styles.successText
                    : styles.errorText
                }
              >
                {redeemFeedback.text}
              </Text>
            </View>
          )}

          <Pressable
            style={[styles.primaryBtn, redeeming && styles.btnDisabled]}
            onPress={() => void handleRedeemCode()}
            disabled={redeeming}
            accessibilityRole="button"
            accessibilityLabel="Redeem Lawh Pro activation code"
          >
            {redeeming ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <Text style={styles.primaryBtnText}>
                تفعيل الكود • Redeem Code
              </Text>
            )}
          </Pressable>
        </View>
      )}
    </View>
  );

  return (
    <Modal
      visible={visible}
      animationType="fade"
      transparent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={styles.kavWrap}
        >
          <ScrollView
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.card}>
              {/* Header */}
              <View style={styles.headerRow}>
                <Text style={styles.headerTitle}>BYOK & لَوح برو</Text>
                <Pressable
                  style={styles.closeBtn}
                  onPress={onClose}
                  accessibilityRole="button"
                  accessibilityLabel="Close BYOK and Lawh Pro modal"
                >
                  <Text style={styles.closeBtnText}>✕</Text>
                </Pressable>
              </View>

              {/* Account Status Banner */}
              {renderStatusBanner()}

              {/* Segmented Tab Control */}
              <View style={styles.segmentTrack}>
                <Pressable
                  style={[
                    styles.segmentBtn,
                    activeTab === "byok" && styles.segmentBtnActive,
                  ]}
                  onPress={() => {
                    setActiveTab("byok");
                    setRedeemFeedback(null);
                  }}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: activeTab === "byok" }}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      activeTab === "byok" && styles.segmentTextActive,
                    ]}
                    numberOfLines={1}
                  >
                    مفتاحي • BYOK
                  </Text>
                </Pressable>

                <Pressable
                  style={[
                    styles.segmentBtn,
                    activeTab === "pro" && styles.segmentBtnActive,
                  ]}
                  onPress={() => {
                    setActiveTab("pro");
                    setByokFeedback(null);
                  }}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: activeTab === "pro" }}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      activeTab === "pro" && styles.segmentTextActive,
                    ]}
                    numberOfLines={1}
                  >
                    لَوح برو • Pro
                  </Text>
                </Pressable>
              </View>

              {/* Active Tab Content */}
              {activeTab === "byok" ? renderByokTab() : renderProTab()}
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(15, 23, 42, 0.48)",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  kavWrap: {
    flex: 1,
    justifyContent: "center",
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: "center",
    paddingVertical: 22,
  },
  card: {
    width: "100%",
    maxWidth: 440,
    alignSelf: "center",
    backgroundColor: "#FAF8F5",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    paddingHorizontal: 20,
    paddingVertical: 20,
    gap: 14,
    shadowColor: "#0F172A",
    shadowOpacity: 0.22,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  headerTitle: {
    fontSize: 19,
    fontWeight: "800",
    color: "#0F172A",
    includeFontPadding: false,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "#EFECE6",
    alignItems: "center",
    justifyContent: "center",
  },
  closeBtnText: {
    fontSize: 13.5,
    fontWeight: "800",
    color: "#475569",
    includeFontPadding: false,
  },
  // Account Status Banner
  statusBanner: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 11,
    gap: 5,
  },
  statusBannerAdmin: {
    backgroundColor: "#EEF2FF",
    borderColor: "#C7D2FE",
  },
  statusBannerPro: {
    backgroundColor: "#EFF6FF",
    borderColor: "#93C5FD",
  },
  statusBannerByok: {
    backgroundColor: "#ECFDF5",
    borderColor: "#6EE7B7",
  },
  statusBannerFree: {
    backgroundColor: "#FFFFFF",
    borderColor: "#E2DDD4",
  },
  statusHeaderRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  statusPill: {
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 4,
    borderWidth: 1,
  },
  statusPillAdmin: {
    backgroundColor: "#312E81",
    borderColor: "#F59E0B",
  },
  statusPillAdminText: {
    fontSize: 12,
    fontWeight: "800",
    color: "#FEF3C7",
    includeFontPadding: false,
  },
  statusPillPro: {
    backgroundColor: "#1D4ED8",
    borderColor: "#FBBF24",
  },
  statusPillProText: {
    fontSize: 12,
    fontWeight: "800",
    color: "#FEF9C3",
    includeFontPadding: false,
  },
  statusPillByok: {
    backgroundColor: "#047857",
    borderColor: "#34D399",
  },
  statusPillByokText: {
    fontSize: 12,
    fontWeight: "800",
    color: "#FFFFFF",
    includeFontPadding: false,
  },
  statusBannerSubAdmin: {
    fontSize: 12,
    fontWeight: "600",
    color: "#3730A3",
    textAlign: "right",
    includeFontPadding: false,
  },
  statusBannerSubPro: {
    fontSize: 12,
    fontWeight: "600",
    color: "#1E40AF",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  statusBannerSubByok: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "600",
    color: "#065F46",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  statusFreeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  creditsBadge: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 12,
    paddingHorizontal: 11,
    paddingVertical: 7,
    minWidth: 64,
    alignItems: "center",
  },
  creditsBadgeText: {
    fontSize: 14,
    fontWeight: "800",
    color: "#2563EB",
    includeFontPadding: false,
  },
  statusFreeCopy: {
    flex: 1,
    gap: 2,
  },
  statusFreeTitle: {
    fontSize: 12.5,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "right",
    includeFontPadding: false,
  },
  statusFreeSub: {
    fontSize: 11.5,
    lineHeight: 16,
    fontWeight: "500",
    color: "#64748B",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  // Segmented Tabs
  segmentTrack: {
    flexDirection: "row",
    backgroundColor: "#EFECE6",
    borderRadius: 12,
    padding: 3,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 9,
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
  segmentText: {
    fontSize: 12.5,
    fontWeight: "700",
    color: "#64748B",
    includeFontPadding: false,
  },
  segmentTextActive: {
    color: "#2563EB",
  },
  // Tab Body & Cards
  tabBody: {
    gap: 12,
  },
  sectionCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    padding: 14,
    gap: 10,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  switchCopy: {
    flex: 1,
    gap: 3,
  },
  sectionTitle: {
    fontSize: 13.5,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "right",
    includeFontPadding: false,
  },
  sectionHint: {
    fontSize: 11.5,
    lineHeight: 16,
    color: "#64748B",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  savedKeyBox: {
    borderTopWidth: 1,
    borderTopColor: "#F1EDE6",
    paddingTop: 10,
  },
  savedKeyTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  maskedKeyPill: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
    backgroundColor: "#F8FAFC",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  maskedKeyLabel: {
    fontSize: 12,
    includeFontPadding: false,
  },
  maskedKeyText: {
    fontSize: 12.5,
    fontWeight: "700",
    color: "#1E293B",
    fontFamily: Platform.select({
      ios: "Menlo",
      android: "monospace",
      default: "monospace",
    }),
    includeFontPadding: false,
  },
  clearBtn: {
    backgroundColor: "#FEF2F2",
    borderWidth: 1,
    borderColor: "#FCA5A5",
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 7,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 34,
  },
  clearBtnText: {
    fontSize: 11.5,
    fontWeight: "800",
    color: "#B91C1C",
    includeFontPadding: false,
  },
  fieldLabel: {
    fontSize: 12.5,
    fontWeight: "700",
    color: "#334155",
    textAlign: "right",
    includeFontPadding: false,
  },
  input: {
    backgroundColor: "#FAF8F5",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 12,
    paddingHorizontal: 13,
    paddingVertical: 11,
    fontSize: 14,
    color: "#0F172A",
    includeFontPadding: false,
  },
  codeInput: {
    textAlign: "center",
    fontWeight: "700",
    letterSpacing: 1.1,
    fontFamily: Platform.select({
      ios: "Menlo",
      android: "monospace",
      default: "monospace",
    }),
  },
  primaryBtn: {
    backgroundColor: "#2563EB",
    borderRadius: 13,
    paddingVertical: 12.5,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#2563EB",
    shadowOpacity: 0.25,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
    minHeight: 45,
  },
  primaryBtnText: {
    fontSize: 13.5,
    fontWeight: "800",
    color: "#FFFFFF",
    textAlign: "center",
    includeFontPadding: false,
  },
  btnDisabled: {
    opacity: 0.6,
  },
  successBox: {
    backgroundColor: "#F0FDF4",
    borderWidth: 1,
    borderColor: "#86EFAC",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  successText: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "700",
    color: "#166534",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  errorBox: {
    backgroundColor: "#FEF2F2",
    borderWidth: 1,
    borderColor: "#FCA5A5",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "700",
    color: "#B91C1C",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  // Google AI Studio Guide Box
  guideBox: {
    backgroundColor: "#F4F1EA",
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#E2DDD4",
    padding: 13,
    gap: 7,
  },
  guideTitle: {
    fontSize: 12.5,
    fontWeight: "800",
    color: "#1E293B",
    textAlign: "right",
    includeFontPadding: false,
  },
  guideStep: {
    fontSize: 11.5,
    lineHeight: 17,
    color: "#475569",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  studioLinkBtn: {
    alignSelf: "flex-end",
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
    marginTop: 2,
  },
  studioLinkBtnText: {
    fontSize: 12,
    fontWeight: "800",
    color: "#2563EB",
    includeFontPadding: false,
  },
  privacyNote: {
    marginTop: 2,
    borderTopWidth: 1,
    borderTopColor: "#E2DDD4",
    paddingTop: 8,
  },
  privacyNoteText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "600",
    color: "#475569",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  // Pro Tab
  proBenefitsCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#BFDBFE",
    padding: 14,
    gap: 10,
  },
  proBenefitsTitle: {
    fontSize: 14,
    fontWeight: "800",
    color: "#1D4ED8",
    textAlign: "right",
    includeFontPadding: false,
  },
  benefitItem: {
    flexDirection: "row-reverse",
    alignItems: "flex-start",
    gap: 9,
  },
  benefitCheck: {
    fontSize: 13,
    fontWeight: "900",
    color: "#2563EB",
    marginTop: 1,
    includeFontPadding: false,
  },
  benefitCopy: {
    flex: 1,
    gap: 2,
  },
  benefitTitle: {
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: "700",
    color: "#0F172A",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  benefitSub: {
    fontSize: 11,
    lineHeight: 15,
    color: "#64748B",
    textAlign: "right",
    includeFontPadding: false,
  },
  signInPromptCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    padding: 16,
    gap: 10,
  },
  signInPromptTitle: {
    fontSize: 14,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  signInPromptSub: {
    fontSize: 12,
    lineHeight: 18,
    color: "#475569",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
});

export default ByokProModal;
