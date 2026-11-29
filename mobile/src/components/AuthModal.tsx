import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { MAX_DAILY_USER_CREDITS, supabase } from "../lib/supabase";

const LAWH_ICON = require("../../assets/icon.png");

export interface AuthModalProps {
  visible: boolean;
  /** Optional contextual banner (e.g., when 3 free guest credits finish -> AUTH_REQUIRED) */
  promptReason?: string | null;
  /** Remaining local/server guest trial credits (0..3) */
  guestCreditsRemaining: number;
  /** True when opened from Options/HUD while already browsing as guest (shows Close button) */
  canDismiss?: boolean;
  onContinueAsGuest: () => void;
  onAuthSuccess: () => void;
  onClose?: () => void;
}

function mapAuthErrorToMessage(rawMessage: string): string {
  const msg = rawMessage.toLowerCase();
  if (msg.includes("invalid login credentials")) {
    return "البريد الإلكتروني أو كلمة المرور غير صحيحة • Invalid email or password.";
  }
  if (msg.includes("email not confirmed")) {
    return "يرجى تأكيد بريدك الإلكتروني أولاً من الرابط المرسل إليك • Please confirm your email first.";
  }
  if (msg.includes("user already registered") || msg.includes("already been registered")) {
    return "هذا البريد مسجل مسبقاً — جرّب تسجيل الدخول • Email already registered, please sign in.";
  }
  if (msg.includes("password should be at least") || msg.includes("weak password")) {
    return "كلمة المرور يجب أن تكون 6 أحرف على الأقل • Password must be at least 6 characters.";
  }
  if (msg.includes("invalid email") || msg.includes("unable to validate email")) {
    return "صيغة البريد الإلكتروني غير صحيحة • Please enter a valid email address.";
  }
  if (msg.includes("rate limit") || msg.includes("too many requests")) {
    return "محاولات كثيرة خلال وقت قصير، انتظر قليلاً ثم حاول • Too many requests, please wait a moment.";
  }
  return rawMessage || "حدث خطأ غير متوقع، حاول مرة أخرى.";
}

export const AuthModal: React.FC<AuthModalProps> = ({
  visible,
  promptReason,
  guestCreditsRemaining,
  canDismiss = false,
  onContinueAsGuest,
  onAuthSuccess,
  onClose,
}) => {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setErrorMsg(null);
      setInfoMsg(null);
    }
  }, [visible, mode]);

  const handleSubmit = async () => {
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !trimmedEmail.includes("@") || !trimmedEmail.includes(".")) {
      setErrorMsg("أدخل بريداً إلكترونياً صحيحاً • Enter a valid email address.");
      return;
    }
    if (password.length < 6) {
      setErrorMsg(
        "كلمة المرور يجب أن تكون 6 أحرف على الأقل • Password must be at least 6 characters."
      );
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    setInfoMsg(null);

    try {
      if (mode === "signin") {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: trimmedEmail,
          password,
        });
        if (error) {
          setErrorMsg(mapAuthErrorToMessage(error.message));
          return;
        }
        if (data.session) {
          setPassword("");
          onAuthSuccess();
        }
      } else {
        const { data, error } = await supabase.auth.signUp({
          email: trimmedEmail,
          password,
        });
        if (error) {
          setErrorMsg(mapAuthErrorToMessage(error.message));
          return;
        }
        if (data.session) {
          setPassword("");
          onAuthSuccess();
        } else {
          // Email confirmation enabled in Supabase Auth settings
          setInfoMsg(
            "تم إنشاء الحساب! تحقق من بريدك الإلكتروني لتأكيد الحساب ثم سجّل الدخول • Check your email to verify your account, then sign in."
          );
          setMode("signin");
        }
      }
    } catch (err) {
      setErrorMsg(
        mapAuthErrorToMessage(
          err instanceof Error ? err.message : "Network error"
        )
      );
    } finally {
      setSubmitting(false);
    }
  };

  const guestExhausted = guestCreditsRemaining <= 0;

  return (
    <Modal
      visible={visible}
      animationType="fade"
      transparent
      onRequestClose={() => {
        if (canDismiss && onClose) {
          onClose();
        } else if (!guestExhausted) {
          onContinueAsGuest();
        }
      }}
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
              {canDismiss && onClose && (
                <Pressable
                  style={styles.closeIconBtn}
                  onPress={onClose}
                  disabled={submitting}
                  accessibilityLabel="Close sign in dialog"
                >
                  <Text style={styles.closeIconText}>✕</Text>
                </Pressable>
              )}

              {/* Brand Header */}
              <View style={styles.brandBlock}>
                <Image
                  source={LAWH_ICON}
                  style={styles.brandIcon}
                  resizeMode="contain"
                />
                <Text style={styles.brandTitle}>لَوح</Text>
                <Text style={styles.brandSubtitle}>
                  سجّل دخولك لفتح {MAX_DAILY_USER_CREDITS} رصيد يومي وحفظ محاضراتك
                  سحابياً عبر جميع أجهزتك
                </Text>
              </View>

              {/* Contextual Trial-Exhausted Banner */}
              {!!promptReason && (
                <View style={styles.promptBanner}>
                  <Text style={styles.promptBannerText}>{promptReason}</Text>
                </View>
              )}

              {/* Segmented Sign In / Sign Up Switch */}
              <View style={styles.segmentTrack}>
                <Pressable
                  style={[
                    styles.segmentBtn,
                    mode === "signin" && styles.segmentBtnActive,
                  ]}
                  onPress={() => setMode("signin")}
                  disabled={submitting}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      mode === "signin" && styles.segmentTextActive,
                    ]}
                  >
                    تسجيل الدخول • Sign In
                  </Text>
                </Pressable>
                <Pressable
                  style={[
                    styles.segmentBtn,
                    mode === "signup" && styles.segmentBtnActive,
                  ]}
                  onPress={() => setMode("signup")}
                  disabled={submitting}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      mode === "signup" && styles.segmentTextActive,
                    ]}
                  >
                    حساب جديد • Sign Up
                  </Text>
                </Pressable>
              </View>

              {/* Email & Password Form */}
              <View style={styles.formGroup}>
                <Text style={styles.fieldLabel}>البريد الإلكتروني • Email</Text>
                <TextInput
                  value={email}
                  onChangeText={setEmail}
                  placeholder="name@example.com"
                  placeholderTextColor="#94A3B8"
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="emailAddress"
                  editable={!submitting}
                  style={styles.input}
                />

                <Text style={styles.fieldLabel}>كلمة المرور • Password</Text>
                <TextInput
                  value={password}
                  onChangeText={setPassword}
                  placeholder="••••••••"
                  placeholderTextColor="#94A3B8"
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType={mode === "signup" ? "newPassword" : "password"}
                  editable={!submitting}
                  style={styles.input}
                  returnKeyType="go"
                  onSubmitEditing={() => void handleSubmit()}
                />
              </View>

              {errorMsg && (
                <View style={styles.errorBox}>
                  <Text style={styles.errorText}>{errorMsg}</Text>
                </View>
              )}

              {infoMsg && (
                <View style={styles.infoBox}>
                  <Text style={styles.infoText}>{infoMsg}</Text>
                </View>
              )}

              {/* Royal Blue Primary Submit Button */}
              <Pressable
                style={[styles.primaryBtn, submitting && styles.btnDisabled]}
                onPress={() => void handleSubmit()}
                disabled={submitting}
              >
                {submitting ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Text style={styles.primaryBtnText}>
                    {mode === "signin"
                      ? "دخول • Sign In"
                      : "إنشاء حساب مجاني • Create Account"}
                  </Text>
                )}
              </Pressable>

              {/* Continue as Guest Button (3 Free Trial Credits) */}
              <View style={styles.dividerRow}>
                <View style={styles.dividerLine} />
                <Text style={styles.dividerLabel}>أو</Text>
                <View style={styles.dividerLine} />
              </View>

              {!guestExhausted ? (
                <Pressable
                  style={styles.guestBtn}
                  onPress={onContinueAsGuest}
                  disabled={submitting}
                >
                  <Text style={styles.guestBtnText}>
                    جرّب كزائر ({guestCreditsRemaining} رصيد تجريبي)
                  </Text>
                  <Text style={styles.guestBtnSub}>Continue as Guest</Text>
                </Pressable>
              ) : (
                <View style={styles.guestLockedBox}>
                  <Text style={styles.guestLockedText}>
                    انتهت تجربة الزائر المجانية — سجّل دخولك مجاناً للاستمرار بـ{" "}
                    {MAX_DAILY_USER_CREDITS} رصيد يومي
                  </Text>
                </View>
              )}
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
    paddingHorizontal: 18,
  },
  kavWrap: {
    flex: 1,
    justifyContent: "center",
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: "center",
    paddingVertical: 24,
  },
  card: {
    width: "100%",
    maxWidth: 420,
    alignSelf: "center",
    backgroundColor: "#FAF8F5",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    paddingHorizontal: 22,
    paddingVertical: 22,
    gap: 14,
    shadowColor: "#0F172A",
    shadowOpacity: 0.22,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
    position: "relative",
  },
  closeIconBtn: {
    position: "absolute",
    top: 14,
    right: 14,
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: "#EFECE6",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 5,
  },
  closeIconText: {
    fontSize: 13,
    fontWeight: "800",
    color: "#475569",
    includeFontPadding: false,
  },
  brandBlock: {
    alignItems: "center",
    gap: 6,
  },
  brandIcon: {
    width: 64,
    height: 64,
    borderRadius: 16,
  },
  brandTitle: {
    fontSize: 24,
    fontWeight: "800",
    color: "#1D4ED8",
    includeFontPadding: false,
  },
  brandSubtitle: {
    fontSize: 13,
    lineHeight: 19,
    color: "#475569",
    textAlign: "center",
    writingDirection: "rtl",
    paddingHorizontal: 6,
    includeFontPadding: false,
  },
  promptBanner: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  promptBannerText: {
    fontSize: 12.5,
    lineHeight: 18,
    fontWeight: "700",
    color: "#1E40AF",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  segmentTrack: {
    flexDirection: "row",
    backgroundColor: "#EFECE6",
    borderRadius: 12,
    padding: 3,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 9,
    alignItems: "center",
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
    fontSize: 12,
    fontWeight: "700",
    color: "#64748B",
    includeFontPadding: false,
  },
  segmentTextActive: {
    color: "#2563EB",
  },
  formGroup: {
    gap: 7,
  },
  fieldLabel: {
    fontSize: 12,
    fontWeight: "700",
    color: "#334155",
    textAlign: "right",
    includeFontPadding: false,
  },
  input: {
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 12,
    paddingHorizontal: 13,
    paddingVertical: 11,
    fontSize: 14.5,
    color: "#0F172A",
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
    fontWeight: "600",
    color: "#B91C1C",
    textAlign: "center",
    includeFontPadding: false,
  },
  infoBox: {
    backgroundColor: "#F0FDF4",
    borderWidth: 1,
    borderColor: "#86EFAC",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  infoText: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "600",
    color: "#166534",
    textAlign: "center",
    includeFontPadding: false,
  },
  primaryBtn: {
    backgroundColor: "#2563EB",
    borderRadius: 14,
    paddingVertical: 13,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#2563EB",
    shadowOpacity: 0.28,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  primaryBtnText: {
    fontSize: 14.5,
    fontWeight: "800",
    color: "#FFFFFF",
    includeFontPadding: false,
  },
  btnDisabled: {
    opacity: 0.6,
  },
  dividerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: "#E2DDD4",
  },
  dividerLabel: {
    fontSize: 11.5,
    fontWeight: "700",
    color: "#94A3B8",
    includeFontPadding: false,
  },
  guestBtn: {
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 14,
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: "center",
    gap: 2,
  },
  guestBtnText: {
    fontSize: 13.5,
    fontWeight: "800",
    color: "#0F172A",
    includeFontPadding: false,
  },
  guestBtnSub: {
    fontSize: 11,
    fontWeight: "600",
    color: "#64748B",
    includeFontPadding: false,
  },
  guestLockedBox: {
    backgroundColor: "#FEF3C7",
    borderWidth: 1,
    borderColor: "#FDE68A",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  guestLockedText: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "700",
    color: "#92400E",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
});

export default AuthModal;
