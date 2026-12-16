import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import type {
  QuizDifficulty,
  QuizPlan,
  QuizQuestion,
} from "../types/schema";

export interface QuizModalProps {
  visible: boolean;
  loading: boolean;
  error: string | null;
  quiz: QuizPlan | null;
  onClose: () => void;
  onRetry: () => void;
  onStartNewQuiz: () => void;
  onExplainOnWhiteboard: (
    question: QuizQuestion,
    selectedIndex: number | null
  ) => void;
}

const ARABIC_OPTION_LETTERS = ["أ", "ب", "ج", "د", "هـ", "و"] as const;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const LTR_TECH_RUN_RE =
  /(?:[A-Za-z]|[0-9]+(?:\.[0-9]+)?\s*[A-Za-z])[A-Za-z0-9_+#./:=*^<>%()-]*(?:[ \t]+[A-Za-z0-9_+#./:=*^<>%()-]+)*/g;

/**
 * Wraps embedded Latin/technical runs in Unicode Left-to-Right Isolate
 * (\u2066...\u2069) so mixed Arabic + English formulas/terms never scramble
 * or clip punctuation in Android/iOS RTL Text views.
 */
function isolateBidiTerms(raw: string | null | undefined): string {
  if (!raw) return "";
  const cleaned = raw.replace(/[\u2066\u2069]/g, "");
  if (!ARABIC_CHAR_RE.test(cleaned)) {
    return `\u2066${cleaned}\u2069`;
  }

  return cleaned.replace(LTR_TECH_RUN_RE, (match) => {
    let core = match;
    let trailing = "";

    // Keep trailing sentence punctuation outside the LTR isolate so it stays in RTL flow.
    while (core.length > 0 && /[,;:.!?]$/.test(core)) {
      trailing = core.slice(-1) + trailing;
      core = core.slice(0, -1);
    }

    // Keep unbalanced closing parentheses (e.g. Arabic "(DNA)") outside the isolate.
    while (core.endsWith(")")) {
      const openCount = (core.match(/\(/g) ?? []).length;
      const closeCount = (core.match(/\)/g) ?? []).length;
      if (closeCount > openCount) {
        trailing = ")" + trailing;
        core = core.slice(0, -1);
      } else {
        break;
      }
    }

    if (!core) {
      return match;
    }
    return `\u2066${core}\u2069${trailing}`;
  });
}

interface DifficultyStyleMeta {
  label: string;
  bg: string;
  border: string;
  text: string;
}

const DIFFICULTY_META: Record<QuizDifficulty, DifficultyStyleMeta> = {
  easy: {
    label: "سهل",
    bg: "#ECFDF5",
    border: "#A7F3D0",
    text: "#047857",
  },
  medium: {
    label: "متوسط",
    bg: "#FFFBEB",
    border: "#FDE68A",
    text: "#B45309",
  },
  hard: {
    label: "صعب",
    bg: "#FFF1F2",
    border: "#FECDD3",
    text: "#BE123C",
  },
};

function getScoreEncouragement(percentage: number): {
  title: string;
  subtitle: string;
} {
  if (percentage === 100) {
    return {
      title: "ممتاز! درجة كاملة ★",
      subtitle: "إتقان رائع للموضوع — استمر بهذا المستوى المتألق!",
    };
  }
  if (percentage >= 75) {
    return {
      title: "أحسنت! فهم قوي جداً",
      subtitle:
        "خطوة بسيطة وتصل للكمال — يمكنك مراجعة أي سؤال على السبورة الذكية.",
    };
  }
  if (percentage >= 50) {
    return {
      title: "أداء جيد! أنت على الطريق الصحيح",
      subtitle:
        "راجع الأسئلة التي أخطأت بها على السبورة لترسيخ المفاهيم بشكل أعمق.",
    };
  }
  return {
    title: "بداية طيبة! لا بأس بالخطأ",
    subtitle:
      "اضغط «اشرح على السبورة» لأي سؤال لم يوضح لك وسنشرحه لك خطوة بخطوة.",
  };
}

export const QuizModal: React.FC<QuizModalProps> = ({
  visible,
  loading,
  error,
  quiz,
  onClose,
  onRetry,
  onStartNewQuiz,
  onExplainOnWhiteboard,
}) => {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [selectedAnswers, setSelectedAnswers] = useState<
    Record<number, number>
  >({});
  const [showSummary, setShowSummary] = useState(false);

  const scrollRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const lastQuizRef = useRef<QuizPlan | null>(null);

  // Reset quiz progress whenever a fresh quiz arrives, loading begins,
  // or the modal opens with new quiz data.
  useEffect(() => {
    if (loading) {
      setCurrentIndex(0);
      setSelectedAnswers({});
      setShowSummary(false);
      return;
    }
    if (quiz !== lastQuizRef.current) {
      lastQuizRef.current = quiz;
      setCurrentIndex(0);
      setSelectedAnswers({});
      setShowSummary(false);
    }
  }, [quiz, loading]);

  useEffect(() => {
    if (visible && quiz !== lastQuizRef.current) {
      lastQuizRef.current = quiz;
      setCurrentIndex(0);
      setSelectedAnswers({});
      setShowSummary(false);
    }
  }, [visible, quiz]);

  // Scroll back to top smoothly when changing question or entering summary.
  useEffect(() => {
    if (visible) {
      scrollRef.current?.scrollTo({ y: 0, animated: true });
    }
  }, [currentIndex, showSummary, visible]);

  const questions = useMemo(
    () => (Array.isArray(quiz?.questions) ? quiz.questions : []),
    [quiz]
  );
  const totalQuestions = questions.length;
  const safeIndex =
    totalQuestions > 0 ? Math.min(currentIndex, totalQuestions - 1) : 0;
  const currentQuestion: QuizQuestion | null =
    totalQuestions > 0 ? questions[safeIndex] : null;

  const selectedIdx: number | null =
    selectedAnswers[safeIndex] !== undefined
      ? selectedAnswers[safeIndex]
      : null;
  const isAnswered = selectedIdx !== null;
  const isCurrentCorrect =
    isAnswered &&
    currentQuestion !== null &&
    selectedIdx === currentQuestion.correct_index;

  const scoreCount = useMemo(() => {
    return questions.reduce((acc, q, idx) => {
      return selectedAnswers[idx] === q.correct_index ? acc + 1 : acc;
    }, 0);
  }, [questions, selectedAnswers]);

  const scorePercentage =
    totalQuestions > 0 ? Math.round((scoreCount / totalQuestions) * 100) : 0;

  const handleSelectOption = (optionIndex: number) => {
    if (!currentQuestion || isAnswered) {
      return;
    }
    setSelectedAnswers((prev) => ({
      ...prev,
      [safeIndex]: optionIndex,
    }));

    const isCorrect = optionIndex === currentQuestion.correct_index;
    void Haptics.notificationAsync(
      isCorrect
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error
    ).catch(() => {});
  };

  const handleNextOrFinish = () => {
    if (safeIndex + 1 < totalQuestions) {
      setCurrentIndex(safeIndex + 1);
    } else {
      setShowSummary(true);
    }
  };

  const renderLoadingState = () => (
    <View style={styles.stateCenterCard}>
      <View style={styles.loadingSpinnerRing}>
        <ActivityIndicator size="large" color="#2563EB" />
      </View>
      <Text style={styles.loadingTitle}>
        {isolateBidiTerms("جاري إعداد أسئلة الاختبار... • Generating quiz...")}
      </Text>
      <Text style={styles.loadingSub}>
        يتم صياغة أسئلة تفاعلية مركّزة لاختبار فهمك مع شروحات فورية
      </Text>
    </View>
  );

  const renderErrorState = () => (
    <View style={styles.errorStateWrap}>
      <View style={styles.errorCard}>
        <View style={styles.errorIconCircle}>
          <Text style={styles.errorIconGlyph}>!</Text>
        </View>
        <Text style={styles.errorCardTitle}>
          تعذر إنشاء الاختبار • Could not generate quiz
        </Text>
        <Text style={styles.errorCardMessage}>
          {isolateBidiTerms(
            error || "حدث خطأ غير متوقع أثناء إعداد الأسئلة، يرجى المحاولة مرة أخرى."
          )}
        </Text>
      </View>

      <View style={styles.errorActionsStack}>
        <Pressable
          style={({ pressed }) => [
            styles.primaryBtn,
            pressed && styles.btnPressed,
          ]}
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel="Retry generating quiz"
        >
          <Text style={styles.primaryBtnText}>
            {isolateBidiTerms("↻ إعادة المحاولة • Retry")}
          </Text>
        </Pressable>

        <Pressable
          style={({ pressed }) => [
            styles.secondaryBtn,
            pressed && styles.btnPressed,
          ]}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close quiz modal"
        >
          <Text style={styles.secondaryBtnText}>
            {isolateBidiTerms("إغلاق • Close")}
          </Text>
        </Pressable>
      </View>
    </View>
  );

  const renderEmptyState = () => (
    <View style={styles.errorStateWrap}>
      <View style={styles.stateCenterCard}>
        <Text style={styles.emptyGlyph}>✦</Text>
        <Text style={styles.loadingTitle}>لا توجد أسئلة متاحة حالياً</Text>
        <Text style={styles.loadingSub}>
          اضغط إعادة المحاولة لتوليد اختبار جديد من الدرس الحالي.
        </Text>
      </View>
      <Pressable
        style={({ pressed }) => [
          styles.primaryBtn,
          pressed && styles.btnPressed,
        ]}
        onPress={onRetry}
        accessibilityRole="button"
        accessibilityLabel="Retry generating quiz"
      >
        <Text style={styles.primaryBtnText}>
          {isolateBidiTerms("↻ إعادة المحاولة • Retry")}
        </Text>
      </Pressable>
    </View>
  );

  const renderActiveQuestion = () => {
    if (!quiz || !currentQuestion) {
      return renderEmptyState();
    }

    const diffMeta =
      DIFFICULTY_META[currentQuestion.difficulty] ?? DIFFICULTY_META.medium;
    const progressPercent = Math.max(
      0,
      Math.min(100, ((safeIndex + 1) / totalQuestions) * 100)
    );
    const isLastQuestion = safeIndex === totalQuestions - 1;

    return (
      <View style={styles.questionFlow}>
        {/* Progress Header + Difficulty Pill */}
        <View style={styles.progressBlock}>
          <View style={styles.progressTopRow}>
            <Text style={styles.progressCounterText}>
              سؤال {safeIndex + 1} من {totalQuestions}
            </Text>

            <View
              style={[
                styles.difficultyPill,
                {
                  backgroundColor: diffMeta.bg,
                  borderColor: diffMeta.border,
                },
              ]}
            >
              <Text
                style={[styles.difficultyPillText, { color: diffMeta.text }]}
              >
                {diffMeta.label}
              </Text>
            </View>
          </View>

          <View style={styles.progressTrack}>
            <View
              style={[
                styles.progressFill,
                { width: `${progressPercent}%` },
              ]}
            />
          </View>
        </View>

        {/* Topic Eyebrow + Question Card */}
        <View style={styles.questionCard}>
          {!!quiz.topic_title && (
            <View style={styles.topicPill}>
              <Text style={styles.topicPillText}>
                {isolateBidiTerms(quiz.topic_title)}
              </Text>
            </View>
          )}

          <Text style={styles.questionText}>
            {isolateBidiTerms(currentQuestion.question)}
          </Text>
        </View>

        {/* 4 Option Cards with Arabic Letter Badges (أ، ب، ج، د) */}
        <View style={styles.optionsList}>
          {currentQuestion.options.map((optionText, optIdx) => {
            const letter =
              ARABIC_OPTION_LETTERS[optIdx] ?? String(optIdx + 1);
            const isCorrectOption = optIdx === currentQuestion.correct_index;
            const isUserSelected = selectedIdx === optIdx;
            const isWrongSelected = isAnswered && isUserSelected && !isCorrectOption;
            const isHighlightedCorrect = isAnswered && isCorrectOption;
            const isMutedAfterAnswer =
              isAnswered && !isHighlightedCorrect && !isWrongSelected;

            return (
              <Pressable
                key={`${currentQuestion.id}-opt-${optIdx}`}
                style={({ pressed }) => [
                  styles.optionCard,
                  isHighlightedCorrect && styles.optionCardCorrect,
                  isWrongSelected && styles.optionCardWrong,
                  isMutedAfterAnswer && styles.optionCardMuted,
                  !isAnswered && pressed && styles.optionCardPressed,
                ]}
                onPress={() => handleSelectOption(optIdx)}
                disabled={isAnswered}
                accessibilityRole="button"
                accessibilityState={{
                  selected: isUserSelected,
                  disabled: isAnswered,
                }}
                accessibilityLabel={`Option ${letter}: ${optionText}`}
              >
                {/* Right side in RTL (row-reverse): Arabic Letter Badge */}
                <View
                  style={[
                    styles.optionLetterBadge,
                    isHighlightedCorrect && styles.optionLetterBadgeCorrect,
                    isWrongSelected && styles.optionLetterBadgeWrong,
                  ]}
                >
                  <Text
                    style={[
                      styles.optionLetterText,
                      (isHighlightedCorrect || isWrongSelected) &&
                        styles.optionLetterTextActive,
                    ]}
                  >
                    {letter}
                  </Text>
                </View>

                {/* Option Text */}
                <Text
                  style={[
                    styles.optionText,
                    isHighlightedCorrect && styles.optionTextCorrect,
                    isWrongSelected && styles.optionTextWrong,
                  ]}
                >
                  {isolateBidiTerms(optionText)}
                </Text>

                {/* Left side in RTL: Result Glyph once answered */}
                {isHighlightedCorrect && (
                  <View style={styles.optionStatusCorrect}>
                    <Text style={styles.optionStatusCorrectText}>✓</Text>
                  </View>
                )}
                {isWrongSelected && (
                  <View style={styles.optionStatusWrong}>
                    <Text style={styles.optionStatusWrongText}>✕</Text>
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>

        {/* Explanation Card + Explain on Whiteboard + Next / View Score */}
        {isAnswered && (
          <View style={styles.postAnswerSection}>
            <View
              style={[
                styles.explanationCard,
                isCurrentCorrect
                  ? styles.explanationCardCorrect
                  : styles.explanationCardWrong,
              ]}
            >
              <View style={styles.explanationHeaderRow}>
                <View
                  style={[
                    styles.resultTag,
                    isCurrentCorrect
                      ? styles.resultTagCorrect
                      : styles.resultTagWrong,
                  ]}
                >
                  <Text
                    style={[
                      styles.resultTagText,
                      isCurrentCorrect
                        ? styles.resultTagTextCorrect
                        : styles.resultTagTextWrong,
                    ]}
                  >
                    {isCurrentCorrect
                      ? isolateBidiTerms("✓ إجابة صحيحة • Correct")
                      : isolateBidiTerms("✕ إجابة غير صحيحة • Incorrect")}
                  </Text>
                </View>
              </View>

              <Text style={styles.explanationText}>
                {isolateBidiTerms(currentQuestion.explanation)}
              </Text>
            </View>

            {/* Explain on Whiteboard CTA (prominent amber/royal-blue when wrong, sleek outline when right) */}
            <Pressable
              style={({ pressed }) => [
                isCurrentCorrect
                  ? styles.explainOutlineBtn
                  : styles.explainProminentBtn,
                pressed && styles.btnPressed,
              ]}
              onPress={() =>
                onExplainOnWhiteboard(currentQuestion, selectedIdx)
              }
              accessibilityRole="button"
              accessibilityLabel="Explain this question on whiteboard"
            >
              <Text
                style={
                  isCurrentCorrect
                    ? styles.explainOutlineBtnText
                    : styles.explainProminentBtnText
                }
              >
                {isolateBidiTerms(
                  "✦ اشرح لي على السبورة • Explain on Whiteboard"
                )}
              </Text>
            </Pressable>

            {/* Next Question / View Score CTA */}
            <Pressable
              style={({ pressed }) => [
                styles.primaryBtn,
                pressed && styles.btnPressed,
              ]}
              onPress={handleNextOrFinish}
              accessibilityRole="button"
              accessibilityLabel={
                isLastQuestion ? "View quiz score" : "Go to next question"
              }
            >
              <Text style={styles.primaryBtnText}>
                {isLastQuestion
                  ? isolateBidiTerms("عرض النتيجة • View Score")
                  : isolateBidiTerms("السؤال التالي • Next")}
              </Text>
            </Pressable>
          </View>
        )}
      </View>
    );
  };

  const renderSummaryView = () => {
    if (!quiz) {
      return renderEmptyState();
    }

    const encouragement = getScoreEncouragement(scorePercentage);
    const highPass = scorePercentage >= 75;
    const midPass = scorePercentage >= 50 && scorePercentage < 75;

    return (
      <View style={styles.summaryFlow}>
        {/* Hero Score Card */}
        <View style={styles.scoreHeroCard}>
          {!!quiz.topic_title && (
            <Text style={styles.summaryTopicLabel}>
              {isolateBidiTerms(quiz.topic_title)}
            </Text>
          )}

          <View style={styles.scorePillRow}>
            <View
              style={[
                styles.scoreBigPill,
                highPass
                  ? styles.scoreBigPillHigh
                  : midPass
                  ? styles.scoreBigPillMid
                  : styles.scoreBigPillLow,
              ]}
            >
              <Text
                style={[
                  styles.scoreBigPillText,
                  highPass
                    ? styles.scoreBigPillTextHigh
                    : midPass
                    ? styles.scoreBigPillTextMid
                    : styles.scoreBigPillTextLow,
                ]}
              >
                {scoreCount} / {totalQuestions}
              </Text>
            </View>

            <View style={styles.percentageBadge}>
              <Text style={styles.percentageBadgeText}>{scorePercentage}%</Text>
            </View>
          </View>

          <Text style={styles.encouragementTitle}>
            {isolateBidiTerms(encouragement.title)}
          </Text>
          <Text style={styles.encouragementSub}>
            {isolateBidiTerms(encouragement.subtitle)}
          </Text>
        </View>

        {/* Compact Per-Question Review List */}
        <View style={styles.reviewSection}>
          <Text style={styles.reviewSectionHeading}>
            {isolateBidiTerms("مراجعة الأسئلة • Question Review")}
          </Text>

          <View style={styles.reviewList}>
            {questions.map((q, idx) => {
              const chosen =
                selectedAnswers[idx] !== undefined
                  ? selectedAnswers[idx]
                  : null;
              const wasCorrect = chosen === q.correct_index;

              return (
                <View
                  key={`review-${q.id}-${idx}`}
                  style={[
                    styles.reviewItemCard,
                    wasCorrect
                      ? styles.reviewItemCardCorrect
                      : styles.reviewItemCardWrong,
                  ]}
                >
                  <View style={styles.reviewItemTopRow}>
                    <View
                      style={[
                        styles.reviewStatusBadge,
                        wasCorrect
                          ? styles.reviewStatusBadgeCorrect
                          : styles.reviewStatusBadgeWrong,
                      ]}
                    >
                      <Text
                        style={[
                          styles.reviewStatusGlyph,
                          wasCorrect
                            ? styles.reviewStatusGlyphCorrect
                            : styles.reviewStatusGlyphWrong,
                        ]}
                      >
                        {wasCorrect ? "✓" : "✕"}
                      </Text>
                    </View>

                    <View style={styles.reviewCopyWrap}>
                      <Text style={styles.reviewQuestionNumber}>
                        سؤال {idx + 1}
                      </Text>
                      <Text style={styles.reviewQuestionText} numberOfLines={2}>
                        {isolateBidiTerms(q.question)}
                      </Text>
                    </View>
                  </View>

                  {!wasCorrect && (
                    <Pressable
                      style={({ pressed }) => [
                        styles.reviewExplainBtn,
                        pressed && styles.btnPressed,
                      ]}
                      onPress={() => onExplainOnWhiteboard(q, chosen)}
                      accessibilityRole="button"
                      accessibilityLabel={`Explain missed question ${idx + 1} on whiteboard`}
                    >
                      <Text style={styles.reviewExplainBtnText}>
                        ✦ اشرح على السبورة
                      </Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
          </View>
        </View>

        {/* Summary Action Footer */}
        <View style={styles.summaryActions}>
          <Pressable
            style={({ pressed }) => [
              styles.primaryBtn,
              pressed && styles.btnPressed,
            ]}
            onPress={onStartNewQuiz}
            accessibilityRole="button"
            accessibilityLabel="Start a new quiz"
          >
            <Text style={styles.primaryBtnText}>↻ إعادة اختبار جديد</Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.secondaryBtn,
              pressed && styles.btnPressed,
            ]}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Return to whiteboard"
          >
            <Text style={styles.secondaryBtnText}>العودة للسبورة</Text>
          </Pressable>
        </View>
      </View>
    );
  };

  return (
    <Modal
      visible={visible}
      animationType="fade"
      transparent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={styles.card}>
          {/* Pinned Modal Header */}
          <View style={styles.headerRow}>
            <View style={styles.headerTitleGroup}>
              <View style={styles.headerBadge}>
                <Text style={styles.headerBadgeGlyph}>✦</Text>
              </View>
              <Text style={styles.headerTitle}>
                {isolateBidiTerms("اختبار سريع • Quick Quiz")}
              </Text>
            </View>

            <Pressable
              style={({ pressed }) => [
                styles.closeBtn,
                pressed && styles.btnPressed,
              ]}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close quiz modal"
            >
              <Text style={styles.closeBtnText}>✕</Text>
            </Pressable>
          </View>

          {/* Scrollable Body */}
          <ScrollView
            ref={scrollRef}
            style={styles.bodyScroll}
            contentContainerStyle={styles.bodyScrollContent}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            {loading
              ? renderLoadingState()
              : error
              ? renderErrorState()
              : !quiz || totalQuestions === 0
              ? renderEmptyState()
              : showSummary
              ? renderSummaryView()
              : renderActiveQuestion()}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(15, 23, 42, 0.52)",
    justifyContent: "center",
    paddingHorizontal: 14,
    paddingVertical: Platform.OS === "ios" ? 36 : 20,
  },
  card: {
    width: "100%",
    maxWidth: 480,
    maxHeight: "92%",
    alignSelf: "center",
    backgroundColor: "#FAF8F5",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    paddingTop: 18,
    paddingHorizontal: 18,
    paddingBottom: 16,
    shadowColor: "#0F172A",
    shadowOpacity: 0.24,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 14,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#ECE7DE",
    marginBottom: 12,
    gap: 10,
  },
  headerTitleGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  headerBadge: {
    width: 30,
    height: 30,
    borderRadius: 10,
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    alignItems: "center",
    justifyContent: "center",
  },
  headerBadgeGlyph: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: "800",
    color: "#2563EB",
    includeFontPadding: false,
  },
  headerTitle: {
    flex: 1,
    fontSize: 17.5,
    lineHeight: 26,
    fontWeight: "800",
    color: "#0F172A",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#EFECE6",
    alignItems: "center",
    justifyContent: "center",
  },
  closeBtnText: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: "800",
    color: "#475569",
    includeFontPadding: false,
  },
  bodyScroll: {
    flexShrink: 1,
  },
  bodyScrollContent: {
    paddingBottom: 6,
  },

  // Loading & Empty States
  stateCenterCard: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 30,
    paddingHorizontal: 14,
    gap: 12,
  },
  loadingSpinnerRing: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  emptyGlyph: {
    fontSize: 28,
    lineHeight: 36,
    color: "#2563EB",
    includeFontPadding: false,
  },
  loadingTitle: {
    fontSize: 15,
    lineHeight: 24,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  loadingSub: {
    fontSize: 13,
    lineHeight: 21,
    fontWeight: "500",
    color: "#64748B",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },

  // Error State
  errorStateWrap: {
    gap: 14,
    paddingVertical: 8,
  },
  errorCard: {
    backgroundColor: "#FEF2F2",
    borderWidth: 1,
    borderColor: "#FCA5A5",
    borderRadius: 16,
    padding: 18,
    alignItems: "center",
    gap: 10,
  },
  errorIconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "#FEE2E2",
    borderWidth: 1.5,
    borderColor: "#DC2626",
    alignItems: "center",
    justifyContent: "center",
  },
  errorIconGlyph: {
    fontSize: 20,
    lineHeight: 24,
    fontWeight: "900",
    color: "#DC2626",
    includeFontPadding: false,
  },
  errorCardTitle: {
    fontSize: 15,
    lineHeight: 24,
    fontWeight: "800",
    color: "#991B1B",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  errorCardMessage: {
    fontSize: 13.5,
    lineHeight: 22,
    fontWeight: "600",
    color: "#B91C1C",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  errorActionsStack: {
    gap: 10,
  },

  // Active Question Flow
  questionFlow: {
    gap: 14,
  },
  progressBlock: {
    gap: 8,
  },
  progressTopRow: {
    flexDirection: "row-reverse",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  progressCounterText: {
    fontSize: 13.5,
    lineHeight: 21,
    fontWeight: "800",
    color: "#334155",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  difficultyPill: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 3,
  },
  difficultyPillText: {
    fontSize: 12,
    lineHeight: 19,
    fontWeight: "800",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  progressTrack: {
    width: "100%",
    height: 6,
    borderRadius: 999,
    backgroundColor: "#E7E2D9",
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 999,
    backgroundColor: "#2563EB",
  },

  // Topic + Question Card
  questionCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    paddingHorizontal: 16,
    paddingVertical: 15,
    gap: 10,
    shadowColor: "#0F172A",
    shadowOpacity: 0.05,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  topicPill: {
    alignSelf: "flex-end",
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#DBEAFE",
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 4,
    maxWidth: "100%",
  },
  topicPillText: {
    fontSize: 12.5,
    lineHeight: 20,
    fontWeight: "700",
    color: "#1D4ED8",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  questionText: {
    fontSize: 16,
    lineHeight: 26,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },

  // Option Cards
  optionsList: {
    gap: 10,
  },
  optionCard: {
    flexDirection: "row-reverse",
    alignItems: "center",
    gap: 12,
    backgroundColor: "#FFFFFF",
    borderWidth: 1.5,
    borderColor: "#E2DDD4",
    borderRadius: 15,
    paddingHorizontal: 13,
    paddingVertical: 12,
    minHeight: 54,
  },
  optionCardPressed: {
    backgroundColor: "#EFF6FF",
    borderColor: "#93C5FD",
  },
  optionCardCorrect: {
    backgroundColor: "#F0FDF4",
    borderColor: "#16A34A",
  },
  optionCardWrong: {
    backgroundColor: "#FEF2F2",
    borderColor: "#DC2626",
  },
  optionCardMuted: {
    opacity: 0.65,
  },
  optionLetterBadge: {
    width: 32,
    height: 32,
    borderRadius: 10,
    backgroundColor: "#F4F1EA",
    borderWidth: 1,
    borderColor: "#E2DDD4",
    alignItems: "center",
    justifyContent: "center",
  },
  optionLetterBadgeCorrect: {
    backgroundColor: "#16A34A",
    borderColor: "#16A34A",
  },
  optionLetterBadgeWrong: {
    backgroundColor: "#DC2626",
    borderColor: "#DC2626",
  },
  optionLetterText: {
    fontSize: 14,
    lineHeight: 21,
    fontWeight: "800",
    color: "#334155",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  optionLetterTextActive: {
    color: "#FFFFFF",
  },
  optionText: {
    flex: 1,
    fontSize: 14.5,
    lineHeight: 23,
    fontWeight: "600",
    color: "#1E293B",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  optionTextCorrect: {
    color: "#14532D",
    fontWeight: "700",
  },
  optionTextWrong: {
    color: "#7F1D1D",
    fontWeight: "700",
  },
  optionStatusCorrect: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: "#DCFCE7",
    alignItems: "center",
    justifyContent: "center",
  },
  optionStatusCorrectText: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: "900",
    color: "#16A34A",
    includeFontPadding: false,
  },
  optionStatusWrong: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: "#FEE2E2",
    alignItems: "center",
    justifyContent: "center",
  },
  optionStatusWrongText: {
    fontSize: 13,
    lineHeight: 17,
    fontWeight: "900",
    color: "#DC2626",
    includeFontPadding: false,
  },

  // Post-Answer Explanation & Actions
  postAnswerSection: {
    gap: 11,
  },
  explanationCard: {
    borderRadius: 15,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 8,
  },
  explanationCardCorrect: {
    backgroundColor: "#F0FDF4",
    borderColor: "#86EFAC",
  },
  explanationCardWrong: {
    backgroundColor: "#FFFBEB",
    borderColor: "#FCD34D",
  },
  explanationHeaderRow: {
    flexDirection: "row-reverse",
    alignItems: "center",
  },
  resultTag: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  resultTagCorrect: {
    backgroundColor: "#DCFCE7",
  },
  resultTagWrong: {
    backgroundColor: "#FEE2E2",
  },
  resultTagText: {
    fontSize: 12,
    lineHeight: 19,
    fontWeight: "800",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  resultTagTextCorrect: {
    color: "#15803D",
  },
  resultTagTextWrong: {
    color: "#B91C1C",
  },
  explanationText: {
    fontSize: 13.5,
    lineHeight: 22,
    fontWeight: "600",
    color: "#1E293B",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  explainProminentBtn: {
    backgroundColor: "#D97706",
    borderWidth: 1.5,
    borderColor: "#B45309",
    borderRadius: 14,
    paddingVertical: 13,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#D97706",
    shadowOpacity: 0.28,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  explainProminentBtnText: {
    fontSize: 14,
    lineHeight: 22,
    fontWeight: "800",
    color: "#FFFFFF",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  explainOutlineBtn: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1.5,
    borderColor: "#93C5FD",
    borderRadius: 14,
    paddingVertical: 11.5,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  explainOutlineBtnText: {
    fontSize: 13.5,
    lineHeight: 21,
    fontWeight: "800",
    color: "#1D4ED8",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },

  // Score Summary View
  summaryFlow: {
    gap: 15,
  },
  scoreHeroCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#E7E2D9",
    paddingHorizontal: 16,
    paddingVertical: 18,
    alignItems: "center",
    gap: 10,
  },
  summaryTopicLabel: {
    fontSize: 13,
    lineHeight: 21,
    fontWeight: "700",
    color: "#2563EB",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  scorePillRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    marginVertical: 2,
  },
  scoreBigPill: {
    borderRadius: 999,
    borderWidth: 1.5,
    paddingHorizontal: 22,
    paddingVertical: 9,
  },
  scoreBigPillHigh: {
    backgroundColor: "#ECFDF5",
    borderColor: "#16A34A",
  },
  scoreBigPillMid: {
    backgroundColor: "#EFF6FF",
    borderColor: "#2563EB",
  },
  scoreBigPillLow: {
    backgroundColor: "#FFFBEB",
    borderColor: "#D97706",
  },
  scoreBigPillText: {
    fontSize: 24,
    lineHeight: 32,
    fontWeight: "900",
    includeFontPadding: false,
  },
  scoreBigPillTextHigh: {
    color: "#15803D",
  },
  scoreBigPillTextMid: {
    color: "#1D4ED8",
  },
  scoreBigPillTextLow: {
    color: "#B45309",
  },
  percentageBadge: {
    backgroundColor: "#2563EB",
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  percentageBadgeText: {
    fontSize: 15,
    lineHeight: 21,
    fontWeight: "800",
    color: "#FFFFFF",
    includeFontPadding: false,
  },
  encouragementTitle: {
    fontSize: 16.5,
    lineHeight: 26,
    fontWeight: "800",
    color: "#0F172A",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  encouragementSub: {
    fontSize: 13.5,
    lineHeight: 22,
    fontWeight: "500",
    color: "#475569",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },

  // Review List
  reviewSection: {
    gap: 9,
  },
  reviewSectionHeading: {
    fontSize: 13.5,
    lineHeight: 21,
    fontWeight: "800",
    color: "#334155",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  reviewList: {
    gap: 9,
  },
  reviewItemCard: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 11,
    gap: 9,
  },
  reviewItemCardCorrect: {
    backgroundColor: "#FFFFFF",
    borderColor: "#BBF7D0",
  },
  reviewItemCardWrong: {
    backgroundColor: "#FFFDFB",
    borderColor: "#FECACA",
  },
  reviewItemTopRow: {
    flexDirection: "row-reverse",
    alignItems: "flex-start",
    gap: 10,
  },
  reviewStatusBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  reviewStatusBadgeCorrect: {
    backgroundColor: "#DCFCE7",
  },
  reviewStatusBadgeWrong: {
    backgroundColor: "#FEE2E2",
  },
  reviewStatusGlyph: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: "900",
    includeFontPadding: false,
  },
  reviewStatusGlyphCorrect: {
    color: "#16A34A",
  },
  reviewStatusGlyphWrong: {
    color: "#DC2626",
  },
  reviewCopyWrap: {
    flex: 1,
    gap: 2,
  },
  reviewQuestionNumber: {
    fontSize: 11.5,
    lineHeight: 18,
    fontWeight: "800",
    color: "#64748B",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  reviewQuestionText: {
    fontSize: 13.5,
    lineHeight: 22,
    fontWeight: "600",
    color: "#0F172A",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  reviewExplainBtn: {
    alignSelf: "flex-start",
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#93C5FD",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  reviewExplainBtnText: {
    fontSize: 12.5,
    lineHeight: 19,
    fontWeight: "800",
    color: "#1D4ED8",
    writingDirection: "rtl",
    includeFontPadding: false,
  },

  // Shared Action Buttons
  summaryActions: {
    gap: 10,
    marginTop: 2,
  },
  primaryBtn: {
    backgroundColor: "#2563EB",
    borderRadius: 14,
    paddingVertical: 13,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 48,
    shadowColor: "#2563EB",
    shadowOpacity: 0.26,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  primaryBtnText: {
    fontSize: 14.5,
    lineHeight: 22,
    fontWeight: "800",
    color: "#FFFFFF",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  secondaryBtn: {
    backgroundColor: "#FFFFFF",
    borderWidth: 1.5,
    borderColor: "#CBD5E1",
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 46,
  },
  secondaryBtnText: {
    fontSize: 14,
    lineHeight: 22,
    fontWeight: "800",
    color: "#334155",
    textAlign: "center",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  btnPressed: {
    opacity: 0.85,
  },
});

export default QuizModal;
