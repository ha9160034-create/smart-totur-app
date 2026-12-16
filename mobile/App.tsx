import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import { useFonts } from "expo-font";
import * as ImagePicker from "expo-image-picker";
import {
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
} from "expo-audio";
import type { Session } from "@supabase/supabase-js";
import { AuthModal } from "./src/components/AuthModal";
import { ByokProModal, type RedeemResult } from "./src/components/ByokProModal";
import { CircularWheelPagePicker } from "./src/components/CircularWheelPagePicker";
import {
  LibraryModal,
  type BoardSessionSummary,
  type CachedPageSummary,
  type LectureSummary,
} from "./src/components/LibraryModal";
import { QuizModal } from "./src/components/QuizModal";
import { SmartBoardCanvas } from "./src/components/SmartBoardCanvas";
import {
  StudentAnnotationToolbar,
  type StudentAnnotationFocusPayload,
  type StudentAnnotationTool,
  type StudentStroke,
} from "./src/components/StudentAnnotationLayer";
import {
  clearByokKey,
  loadByokConfig,
  saveByokKey,
  setByokEnabled,
} from "./src/lib/byok";
import {
  getLocalGuestCredits,
  getOrCreateGuestId,
  MAX_DAILY_USER_CREDITS,
  MAX_GUEST_CREDITS,
  setLocalGuestCredits,
  supabase,
} from "./src/lib/supabase";
import { extractLocalPdfPageCount } from "./src/utils/pdfPageCount";
import type {
  ExplainSlideResponse,
  ExportWhiteboardRequest,
  ExportWhiteboardResponse,
  GenerateQuizRequest,
  GenerateQuizResponse,
  QuizPlan,
  QuizQuestion,
  TeachingStep,
  WordTiming,
} from "./src/types/schema";

// ---------------------------------------------------------------------------
// Configuration: Env-driven with live Railway production fallback (never LAN IP)
// ---------------------------------------------------------------------------
const PRODUCTION_API_URL = "https://smart-totur-app-production.up.railway.app";
const API_BASE_URL = (
  process.env.EXPO_PUBLIC_API_URL || PRODUCTION_API_URL
)
  .trim()
  .replace(/^["']|["']$/g, "")
  .replace(/\/+$/, "");
const APP_API_KEY = (process.env.EXPO_PUBLIC_APP_API_KEY || "")
  .trim()
  .replace(/^["']|["']$/g, "");
const REQUEST_TIMEOUT_MS = 90_000;

type BoardMode = "auto" | "whiteboard" | "pdf_overlay";
type PlaybackSpeed = 1.0 | 1.25 | 1.5;

interface PickedPdf {
  uri: string;
  name: string;
  mimeType: string;
}

interface PickedImage {
  uri: string;
  name: string;
  mimeType: string;
}

interface SessionMessageEntry {
  question: string;
  summary: string;
}

interface BoardSnapshotPayload {
  plan: ExplainSlideResponse["plan"];
  page_number: number;
  total_pages: number;
  slide_width: number;
  slide_height: number;
  slide_image_data_uri: string;
  board_mode?: BoardMode;
  is_free_mode?: boolean;
  lecture_id?: string | null;
}

interface BoardSessionDetail {
  id: string;
  title: string;
  messages: Array<Record<string, unknown>>;
  board_snapshot: Partial<BoardSnapshotPayload> & Record<string, unknown>;
  active_lecture_id?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

interface BoardSessionListResponse {
  sessions: BoardSessionSummary[];
  supabase_configured: boolean;
}

interface StepAudioPayload {
  step_id: number;
  audio_base64: string | null;
  word_timings?: WordTiming[];
}

interface ExplainSlideWithAudioResponse extends ExplainSlideResponse {
  step_audio?: StepAudioPayload[];
  cached?: boolean;
  lecture_id?: string | null;
  remaining_credits?: number | null;
  is_admin?: boolean;
  byok_active?: boolean;
  user_plan?: "free" | "pro";
}

interface MeResponse {
  authenticated: boolean;
  user_id?: string | null;
  email?: string | null;
  remaining_credits: number;
  max_credits: number;
  credits_reset_at?: string | null;
  is_admin?: boolean;
  byok_active?: boolean;
  plan?: "free" | "pro";
  pro_expires_at?: string | null;
}

interface RequestAuthHeaders {
  accessToken?: string | null;
  guestId?: string | null;
  userGeminiKey?: string | null;
}

class ApiRequestError extends Error {
  status: number;
  code?: string;
  remainingCredits?: number;

  constructor(
    message: string,
    status: number,
    code?: string,
    remainingCredits?: number
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.remainingCredits = remainingCredits;
  }
}

function parseApiError(httpStatus: number, payload: unknown): ApiRequestError {
  if (typeof payload === "object" && payload !== null && "detail" in payload) {
    const rawDetail = (payload as { detail: unknown }).detail;
    if (typeof rawDetail === "string") {
      return new ApiRequestError(rawDetail, httpStatus);
    }
    if (typeof rawDetail === "object" && rawDetail !== null) {
      const obj = rawDetail as {
        code?: unknown;
        detail?: unknown;
        remaining_credits?: unknown;
      };
      const msg =
        typeof obj.detail === "string"
          ? obj.detail
          : `Server error (HTTP ${httpStatus})`;
      const code = typeof obj.code === "string" ? obj.code : undefined;
      const rem =
        typeof obj.remaining_credits === "number"
          ? obj.remaining_credits
          : undefined;
      return new ApiRequestError(msg, httpStatus, code, rem);
    }
  }
  return new ApiRequestError(`Server error (HTTP ${httpStatus})`, httpStatus);
}

function applyAuthHeadersToXhr(
  xhr: XMLHttpRequest,
  authHeaders?: RequestAuthHeaders
): void {
  if (APP_API_KEY) {
    xhr.setRequestHeader("X-App-Key", APP_API_KEY);
  }
  if (authHeaders?.accessToken) {
    xhr.setRequestHeader("Authorization", `Bearer ${authHeaders.accessToken}`);
  } else if (authHeaders?.guestId) {
    xhr.setRequestHeader("X-Guest-Id", authHeaders.guestId);
  }
  if (authHeaders?.userGeminiKey) {
    xhr.setRequestHeader("X-User-Gemini-Key", authHeaders.userGeminiKey);
  }
}

interface RecentLecturesResponse {
  lectures: LectureSummary[];
  supabase_configured: boolean;
}

const BOARD_MODE_CYCLE: BoardMode[] = ["auto", "whiteboard", "pdf_overlay"];

const BOARD_MODE_SHORT_LABELS: Record<BoardMode, string> = {
  auto: "AUTO",
  whiteboard: "WB",
  pdf_overlay: "PDF",
};

const PLAYBACK_SPEEDS: PlaybackSpeed[] = [1.0, 1.25, 1.5];
const DEFAULT_ANNOTATION_QUESTION =
  "اشرح لي هذا الجزء المحدد بالتفصيل خطوة بخطوة";

/**
 * Wrap embedded English phrases with Unicode Left-to-Right Isolate markers (\u2066...\u2069)
 * so multi-word English technical terms read cleanly left-to-right inside RTL Arabic captions.
 */
function formatBidiArabicCaption(text: string): string {
  if (!text) return "";
  return text.replace(
    /[A-Za-z][A-Za-z0-9_/\-+.]*(?:\s+[A-Za-z0-9][A-Za-z0-9_/\-+.]*)*/g,
    (match) => `\u2066${match}\u2069`
  );
}

function requestJson<T>(
  url: string,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  authHeaders?: RequestAuthHeaders
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader("Accept", "application/json");
    applyAuthHeadersToXhr(xhr, authHeaders);

    xhr.onload = () => {
      const rawText = xhr.responseText ?? "";
      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        reject(
          new ApiRequestError(
            `Unexpected non-JSON response (HTTP ${xhr.status}): ${rawText.slice(0, 140)}`,
            xhr.status
          )
        );
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload as T);
        return;
      }

      reject(parseApiError(xhr.status, payload));
    };

    xhr.onerror = () => {
      reject(
        new Error(
          `Network request failed. Verify API_BASE_URL (${API_BASE_URL}) and Wi-Fi firewall.`
        )
      );
    };

    xhr.ontimeout = () => {
      reject(
        new Error(
          `Request timed out after ${timeoutMs / 1000}s. Verify API_BASE_URL (${API_BASE_URL}) and Wi-Fi firewall.`
        )
      );
    };

    xhr.onabort = () => {
      reject(new Error("Request was aborted."));
    };

    xhr.send();
  });
}

function postJson<T>(
  url: string,
  body: object,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  authHeaders?: RequestAuthHeaders
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader("Accept", "application/json");
    xhr.setRequestHeader("Content-Type", "application/json");
    applyAuthHeadersToXhr(xhr, authHeaders);

    xhr.onload = () => {
      const rawText = xhr.responseText ?? "";
      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        reject(
          new ApiRequestError(
            `Unexpected non-JSON response (HTTP ${xhr.status}): ${rawText.slice(0, 140)}`,
            xhr.status
          )
        );
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload as T);
        return;
      }

      reject(parseApiError(xhr.status, payload));
    };

    xhr.onerror = () => {
      reject(
        new Error(
          `Network request failed. Verify API_BASE_URL (${API_BASE_URL}) and connection.`
        )
      );
    };

    xhr.ontimeout = () => {
      reject(
        new Error(
          `Request timed out after ${timeoutMs / 1000}s. Verify API_BASE_URL (${API_BASE_URL}) and server status.`
        )
      );
    };

    xhr.onabort = () => {
      reject(new Error("Request was aborted."));
    };

    xhr.send(JSON.stringify(body));
  });
}

function deleteJson<T>(
  url: string,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  authHeaders?: RequestAuthHeaders
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("DELETE", url);
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader("Accept", "application/json");
    applyAuthHeadersToXhr(xhr, authHeaders);

    xhr.onload = () => {
      const rawText = xhr.responseText ?? "";
      let payload: unknown;
      try {
        payload = rawText ? JSON.parse(rawText) : {};
      } catch {
        reject(
          new ApiRequestError(
            `Unexpected non-JSON response (HTTP ${xhr.status}): ${rawText.slice(0, 140)}`,
            xhr.status
          )
        );
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload as T);
        return;
      }

      reject(parseApiError(xhr.status, payload));
    };

    xhr.onerror = () => {
      reject(
        new Error(
          `Network request failed. Verify API_BASE_URL (${API_BASE_URL}) and connection.`
        )
      );
    };

    xhr.ontimeout = () => {
      reject(
        new Error(
          `Request timed out after ${timeoutMs / 1000}s. Verify API_BASE_URL (${API_BASE_URL}) and server status.`
        )
      );
    };

    xhr.onabort = () => {
      reject(new Error("Request was aborted."));
    };

    xhr.send();
  });
}

interface ActiveLectureMeta {
  id: string;
  title: string;
  totalPages: number;
  cachedPages: CachedPageSummary[];
  hasCloudPdf?: boolean;
}

interface PdfInfoResponse {
  total_pages: number;
  title: string;
}

/**
 * Lightweight native XMLHttpRequest upload to POST /api/pdf-info (<20ms PyMuPDF check)
 * returning authoritative total_pages even for PDF 1.5+ compressed object streams.
 */
function uploadPdfForInfo(
  asset: PickedPdf,
  authHeaders?: RequestAuthHeaders
): Promise<{ info: PdfInfoResponse | null; authError?: ApiRequestError }> {
  return new Promise((resolve) => {
    try {
      const formData = new FormData();
      formData.append("file", {
        uri: asset.uri,
        name: asset.name ?? "lecture.pdf",
        type: "application/pdf",
      } as any);

      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${API_BASE_URL}/api/pdf-info`);
      xhr.timeout = 18_000;
      xhr.setRequestHeader("Accept", "application/json");
      applyAuthHeadersToXhr(xhr, authHeaders);

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const parsed = JSON.parse(xhr.responseText ?? "") as PdfInfoResponse;
            if (parsed && typeof parsed.total_pages === "number" && parsed.total_pages >= 1) {
              resolve({ info: parsed });
              return;
            }
          } catch {
            // Fall through to null
          }
        } else if (xhr.status === 401 || xhr.status === 402) {
          try {
            const errPayload = JSON.parse(xhr.responseText ?? "");
            resolve({ info: null, authError: parseApiError(xhr.status, errPayload) });
            return;
          } catch {
            // Ignore malformed error
          }
        }
        resolve({ info: null });
      };
      xhr.onerror = () => resolve({ info: null });
      xhr.ontimeout = () => resolve({ info: null });
      xhr.onabort = () => resolve({ info: null });
      xhr.send(formData);
    } catch {
      resolve({ info: null });
    }
  });
}

function TutorWorkspace() {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const isTablet = width >= 600;
  const hudMaxWidth = isTablet ? 640 : undefined;

  // Non-blocking bundled handwritten whiteboard fonts (falls back gracefully to system fonts)
  const [fontsLoaded, fontError] = useFonts({
    "PlaypenSansArabic-Regular": require("./assets/fonts/PlaypenSansArabic-Regular.ttf"),
    "PlaypenSansArabic-SemiBold": require("./assets/fonts/PlaypenSansArabic-SemiBold.ttf"),
    "PatrickHand-Regular": require("./assets/fonts/PatrickHand-Regular.ttf"),
  });
  const handwrittenFontsReady = Boolean(fontsLoaded && !fontError);

  const [pdfFile, setPdfFile] = useState<PickedPdf | null>(null);
  const [activeLectureMeta, setActiveLectureMeta] =
    useState<ActiveLectureMeta | null>(null);
  const [selectedPage, setSelectedPage] = useState<number>(1);
  const [totalPages, setTotalPages] = useState<number | null>(null);
  const [boardMode, setBoardMode] = useState<BoardMode>("auto");
  const [useDeepModel, setUseDeepModel] = useState<boolean>(false);
  const [showCaptions, setShowCaptions] = useState<boolean>(false);

  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExplainSlideWithAudioResponse | null>(
    null
  );
  const [stepIndex, setStepIndex] = useState<number>(0);

  // Stage 16 & Stage 20 Popover, Library, & Vision States
  const [optionsMenuOpen, setOptionsMenuOpen] = useState<boolean>(false);
  const [pageWheelOpen, setPageWheelOpen] = useState<boolean>(false);
  const [imageSourceMenuOpen, setImageSourceMenuOpen] = useState<boolean>(false);
  const [pickedImage, setPickedImage] = useState<PickedImage | null>(null);
  const [visionLoading, setVisionLoading] = useState<boolean>(false);
  const [libraryModalVisible, setLibraryModalVisible] = useState<boolean>(false);
  const [libraryLoading, setLibraryLoading] = useState<boolean>(false);
  const [uploadingPdfToLibrary, setUploadingPdfToLibrary] =
    useState<boolean>(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [recentLectures, setRecentLectures] = useState<LectureSummary[]>([]);
  const [savedSessions, setSavedSessions] = useState<BoardSessionSummary[]>([]);
  const [supabaseConfigured, setSupabaseConfigured] = useState<boolean>(true);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [boardSessionNonce, setBoardSessionNonce] = useState<number>(0);

  // Stage 18: Supabase Cloud Auth, Daily Credits (15), & Guest Trial Mode (3)
  const [authSession, setAuthSession] = useState<Session | null>(null);
  const [remainingCredits, setRemainingCredits] = useState<number>(MAX_GUEST_CREDITS);
  const [maxCredits, setMaxCredits] = useState<number>(MAX_GUEST_CREDITS);
  const [authModalVisible, setAuthModalVisible] = useState<boolean>(false);
  const [authPromptReason, setAuthPromptReason] = useState<string | null>(null);
  const [authCanDismiss, setAuthCanDismiss] = useState<boolean>(false);
  const guestIdRef = useRef<string>("");
  const authTokenRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const saveSessionQueueRef = useRef<Promise<void>>(Promise.resolve());

  // Stage 21: Admin Account, Lawh Pro Plan, & On-Device BYOK Gemini Key
  const [isAdmin, setIsAdmin] = useState<boolean>(false);
  const [userPlan, setUserPlan] = useState<"free" | "pro">("free");
  const [proExpiresAt, setProExpiresAt] = useState<string | null>(null);
  const [byokApiKey, setByokApiKey] = useState<string>("");
  const [byokEnabled, setByokEnabledState] = useState<boolean>(false);
  const [byokProModalVisible, setByokProModalVisible] = useState<boolean>(false);
  const byokKeyRef = useRef<string>("");
  const byokEnabledRef = useRef<boolean>(false);

  // Unified Bottom Chat Dock State (Free Q&A + Slide Q&A + Explain)
  const [chatInput, setChatInput] = useState<string>("");
  const [askLoading, setAskLoading] = useState<boolean>(false);
  const [isFreeMode, setIsFreeMode] = useState<boolean>(true);
  const [freeSearchEnabled, setFreeSearchEnabled] = useState<boolean>(true);

  // Stage 22: Student Pointer & Annotation Tool State
  const [annotationMode, setAnnotationMode] = useState<boolean>(false);
  const [annotationTool, setAnnotationTool] =
    useState<StudentAnnotationTool>("highlighter");
  const [studentStrokes, setStudentStrokes] = useState<StudentStroke[]>([]);
  const [annotationFocus, setAnnotationFocus] =
    useState<StudentAnnotationFocusPayload | null>(null);

  // Stage 23: Interactive "Test Me" Quiz Mode State
  const [quizModalVisible, setQuizModalVisible] = useState<boolean>(false);
  const [quizLoading, setQuizLoading] = useState<boolean>(false);
  const [quizError, setQuizError] = useState<string | null>(null);
  const [quizPlan, setQuizPlan] = useState<QuizPlan | null>(null);
  const quizRequestSeqRef = useRef<number>(0);

  // Stage 24: Export & Share Whiteboard Study Sheet PDF State + Synchronous Double-Tap Lock
  const [exportingPdf, setExportingPdf] = useState<boolean>(false);
  const exportingPdfRef = useRef<boolean>(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const exportNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Audio-Visual Sync Engine State (expo-audio at 50ms update cadence for smooth progressive drawing)
  const player = useAudioPlayer(null, { updateInterval: 50 });
  const status = useAudioPlayerStatus(player);
  const [stepAudioUris, setStepAudioUris] = useState<Array<string | null>>([]);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackSpeed, setPlaybackSpeed] = useState<PlaybackSpeed>(1.0);
  const [replayToken, setReplayToken] = useState<number>(0);

  // Atomic locks: prevent stale didJustFinish skipping & stale PDF info responses
  const advancedFromStepRef = useRef<number | null>(null);
  const shouldAutoPlayRef = useRef<boolean>(false);
  const playbackSpeedRef = useRef<PlaybackSpeed>(1.0);
  const cacheSessionRef = useRef<number>(0);
  const pdfPickSeqRef = useRef<number>(0);
  // Per-lecture page summary map for seamless cross-page continuity (Page N-1 -> Page N)
  const pageSummariesRef = useRef<Map<number, string>>(new Map());
  // Multi-turn history for standalone Free Q&A whiteboard sessions
  const freeHistoryRef = useRef<Array<{ question: string; summary: string }>>([]);

  const steps = result?.plan.steps ?? [];
  const currentStep = steps[stepIndex] ?? null;
  const currentStepAudioUri = stepAudioUris[stepIndex] ?? null;

  const currentStepWordTimings = useMemo<WordTiming[]>(() => {
    if (!result?.step_audio || !currentStep) return [];
    const byIndex = result.step_audio[stepIndex];
    if (
      byIndex &&
      byIndex.step_id === currentStep.step_id &&
      Array.isArray(byIndex.word_timings)
    ) {
      return byIndex.word_timings;
    }
    const byStepId = result.step_audio.find(
      (item) => item.step_id === currentStep.step_id
    );
    if (byStepId && Array.isArray(byStepId.word_timings)) {
      return byStepId.word_timings;
    }
    return Array.isArray(byIndex?.word_timings) ? byIndex.word_timings : [];
  }, [result, currentStep, stepIndex]);

  const slideAspectRatio = useMemo(() => {
    if (!result || result.slide_height <= 0) return 16 / 9;
    return result.slide_width / result.slide_height;
  }, [result]);

  // Normalized 0..1 audio progress driving live progressive board drawing & typewriter reveal
  const stepProgress = useMemo(() => {
    if (!result || !currentStep) return 1;
    if (!currentStepAudioUri) return 1;
    // Prevent 1-frame flash at 1.0 when transitioning into a new step before AVPlayer resets didJustFinish
    if (
      advancedFromStepRef.current === stepIndex &&
      isPlaying &&
      !status.playing
    ) {
      return 0;
    }
    if (status.didJustFinish) {
      return 1;
    }
    if (status.duration > 0) {
      const ratio = status.currentTime / status.duration;
      if (!status.playing && !isPlaying && ratio >= 0.95) {
        return 1;
      }
      return Math.max(0, Math.min(1, ratio));
    }
    return 0;
  }, [
    result,
    currentStep,
    currentStepAudioUri,
    stepIndex,
    isPlaying,
    status.currentTime,
    status.duration,
    status.playing,
    status.didJustFinish,
  ]);

  // Unified continuous lecture progress across all steps (0.0 -> 1.0)
  const overallProgress =
    steps.length > 0
      ? Math.max(0, Math.min(1, (stepIndex + stepProgress) / steps.length))
      : 0;

  // Configure expo-audio session on mount so iOS plays audio even with mute switch on
  useEffect(() => {
    setAudioModeAsync({ playsInSilentMode: true }).catch(() => {
      // Non-fatal if audio mode configuration is restricted
    });
    return () => {
      if (exportNoticeTimerRef.current) {
        clearTimeout(exportNoticeTimerRef.current);
        exportNoticeTimerRef.current = null;
      }
    };
  }, []);

  const showExportNotice = useCallback((message: string) => {
    if (exportNoticeTimerRef.current) {
      clearTimeout(exportNoticeTimerRef.current);
    }
    setExportNotice(message);
    exportNoticeTimerRef.current = setTimeout(() => {
      setExportNotice(null);
      exportNoticeTimerRef.current = null;
    }, 4000);
  }, []);

  const getAuthHeaders = (): RequestAuthHeaders => ({
    accessToken: authTokenRef.current,
    guestId: guestIdRef.current || null,
    userGeminiKey:
      byokEnabledRef.current && byokKeyRef.current
        ? byokKeyRef.current
        : null,
  });

  const applyCreditsFromResponse = (nextRemaining?: number | null) => {
    if (typeof nextRemaining !== "number" || !Number.isFinite(nextRemaining)) {
      return;
    }
    const clamped = Math.max(0, Math.floor(nextRemaining));
    setRemainingCredits(clamped);
    if (!authTokenRef.current) {
      void setLocalGuestCredits(clamped);
    }
  };

  const applyAccountMetaFromResponse = (
    resp?: Pick<ExplainSlideWithAudioResponse, "is_admin" | "user_plan"> | null
  ) => {
    if (!resp) return;
    if (typeof resp.is_admin === "boolean") {
      setIsAdmin(resp.is_admin);
    }
    if (resp.user_plan === "pro" || resp.user_plan === "free") {
      setUserPlan(resp.user_plan);
    }
  };

  const syncAccountFromServer = async (accessToken: string | null) => {
    try {
      const me = await requestJson<MeResponse>(
        `${API_BASE_URL}/api/me`,
        12_000,
        {
          accessToken,
          guestId: guestIdRef.current || null,
          userGeminiKey:
            byokEnabledRef.current && byokKeyRef.current
              ? byokKeyRef.current
              : null,
        }
      );
      setRemainingCredits(me.remaining_credits);
      setMaxCredits(me.max_credits);
      setIsAdmin(Boolean(me.is_admin));
      setUserPlan(me.plan === "pro" ? "pro" : "free");
      setProExpiresAt(me.pro_expires_at ?? null);
      if (!me.authenticated) {
        void setLocalGuestCredits(me.remaining_credits);
      }
    } catch {
      // Non-fatal if offline or backend not yet redeployed
    }
  };

  const handleApiError = (err: unknown, fallbackMessage: string) => {
    if (err instanceof ApiRequestError) {
      if (
        err.code === "INVALID_USER_API_KEY" ||
        err.code === "USER_API_KEY_QUOTA"
      ) {
        setError(err.message);
        return;
      }
      if (typeof err.remainingCredits === "number") {
        applyCreditsFromResponse(err.remainingCredits);
      }
      if (err.code === "AUTH_REQUIRED") {
        setRemainingCredits(0);
        void setLocalGuestCredits(0);
        setAuthPromptReason(err.message);
        setAuthCanDismiss(false);
        setAuthModalVisible(true);
        return;
      }
      if (err.code === "INVALID_TOKEN") {
        authTokenRef.current = null;
        setAuthSession(null);
        setIsAdmin(false);
        setUserPlan("free");
        setProExpiresAt(null);
        void supabase.auth.signOut().catch(() => {});
        setAuthPromptReason(err.message);
        setAuthCanDismiss(true);
        setAuthModalVisible(true);
        return;
      }
    }
    setError(err instanceof Error ? err.message : fallbackMessage);
  };

  // Stage 18 + Stage 21: Restore persistent SecureStore Supabase session, BYOK key, & sync account/credits
  useEffect(() => {
    let mounted = true;
    const bootstrapAuth = async () => {
      const gid = await getOrCreateGuestId();
      guestIdRef.current = gid;
      const localGuest = await getLocalGuestCredits();

      const byokCfg = await loadByokConfig();
      if (!mounted) return;
      byokKeyRef.current = byokCfg.apiKey;
      byokEnabledRef.current = byokCfg.enabled;
      setByokApiKey(byokCfg.apiKey);
      setByokEnabledState(byokCfg.enabled);

      const { data } = await supabase.auth.getSession();
      if (!mounted) return;

      const sess = data.session ?? null;
      authTokenRef.current = sess?.access_token ?? null;
      setAuthSession(sess);

      if (sess) {
        setMaxCredits(MAX_DAILY_USER_CREDITS);
        setRemainingCredits(MAX_DAILY_USER_CREDITS);
        setAuthModalVisible(false);
        void syncAccountFromServer(sess.access_token);
      } else {
        setIsAdmin(false);
        setUserPlan("free");
        setProExpiresAt(null);
        setMaxCredits(MAX_GUEST_CREDITS);
        setRemainingCredits(localGuest);
        setAuthCanDismiss(
          localGuest > 0 || Boolean(byokCfg.enabled && byokCfg.apiKey)
        );
        setAuthModalVisible(true);
        void syncAccountFromServer(null);
      }
    };

    void bootstrapAuth();

    const { data: sub } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!mounted) return;
      authTokenRef.current = nextSession?.access_token ?? null;
      setAuthSession(nextSession ?? null);
      if (nextSession) {
        setMaxCredits(MAX_DAILY_USER_CREDITS);
        setAuthPromptReason(null);
        setAuthModalVisible(false);
        void syncAccountFromServer(nextSession.access_token);
      } else {
        setIsAdmin(false);
        setUserPlan("free");
        setProExpiresAt(null);
        setMaxCredits(MAX_GUEST_CREDITS);
        void getLocalGuestCredits().then((localRem) => {
          if (mounted) setRemainingCredits(localRem);
        });
        void syncAccountFromServer(null);
      }
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const setActiveSessionTracking = (nextId: string | null) => {
    activeSessionIdRef.current = nextId;
    setActiveSessionId(nextId);
  };

  const handleOpenAuthModal = (reason: string | null = null, dismissible = true) => {
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    setAuthPromptReason(reason);
    setAuthCanDismiss(dismissible);
    setAuthModalVisible(true);
  };

  const handleOpenByokProModal = () => {
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    setByokProModalVisible(true);
  };

  const handleSaveByokKey = async (rawKey: string) => {
    const saved = await saveByokKey(rawKey, true);
    byokKeyRef.current = saved.apiKey;
    byokEnabledRef.current = saved.enabled;
    setByokApiKey(saved.apiKey);
    setByokEnabledState(saved.enabled);
    await syncAccountFromServer(authTokenRef.current);
  };

  const handleToggleByokEnabled = async (next: boolean) => {
    const effectiveNext = Boolean(next && byokKeyRef.current);
    await setByokEnabled(effectiveNext);
    byokEnabledRef.current = effectiveNext;
    setByokEnabledState(effectiveNext);
    await syncAccountFromServer(authTokenRef.current);
  };

  const handleClearByokKey = async () => {
    await clearByokKey();
    byokKeyRef.current = "";
    byokEnabledRef.current = false;
    setByokApiKey("");
    setByokEnabledState(false);
    await syncAccountFromServer(authTokenRef.current);
  };

  const handleRedeemCode = async (code: string): Promise<RedeemResult> => {
    const cleaned = code.trim();
    try {
      const resp = await postJson<{
        success: boolean;
        plan: "free" | "pro";
        pro_expires_at?: string | null;
        message: string;
      }>(
        `${API_BASE_URL}/api/subscription/redeem`,
        { code: cleaned },
        20_000,
        getAuthHeaders()
      );
      if (resp.plan === "pro" || resp.plan === "free") {
        setUserPlan(resp.plan);
      }
      setProExpiresAt(resp.pro_expires_at ?? null);
      await syncAccountFromServer(authTokenRef.current);
      return {
        success: Boolean(resp.success),
        plan: resp.plan,
        pro_expires_at: resp.pro_expires_at ?? null,
        message: resp.message,
      };
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === "AUTH_REQUIRED") {
        setByokProModalVisible(false);
        handleOpenAuthModal(err.message, true);
      }
      return {
        success: false,
        message:
          err instanceof Error
            ? err.message
            : "تعذر تفعيل الكود. تحقق من الاتصال وحاول مجدداً. • Failed to redeem code.",
      };
    }
  };

  const resetStudentAnnotations = useCallback(() => {
    setAnnotationMode(false);
    setStudentStrokes([]);
    setAnnotationFocus(null);
  }, []);

  const resetQuizState = useCallback(() => {
    quizRequestSeqRef.current += 1;
    setQuizModalVisible(false);
    setQuizLoading(false);
    setQuizError(null);
    setQuizPlan(null);
  }, []);

  const handleAddStudentStroke = useCallback((stroke: StudentStroke) => {
    setStudentStrokes((prev) => [...prev.slice(-24), stroke]);
  }, []);

  const handleUndoStudentStroke = () => {
    if (studentStrokes.length <= 1) {
      setAnnotationFocus(null);
    }
    setStudentStrokes((prev) => prev.slice(0, -1));
  };

  const handleClearStudentAnnotations = () => {
    setStudentStrokes([]);
    setAnnotationFocus(null);
  };

  const handleAnnotationContextChange = useCallback(
    (focus: StudentAnnotationFocusPayload | null) => {
      setAnnotationFocus(focus);
    },
    []
  );

  const handleToggleAnnotationMode = () => {
    setAnnotationMode((prev) => {
      const next = !prev;
      if (next) {
        Keyboard.dismiss();
        setOptionsMenuOpen(false);
        setPageWheelOpen(false);
        setImageSourceMenuOpen(false);
      }
      return next;
    });
  };

  const handleSignOut = async () => {
    resetStudentAnnotations();
    resetQuizState();
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    setLibraryModalVisible(false);
    setByokProModalVisible(false);
    try {
      await supabase.auth.signOut();
    } catch {
      // Ignore network sign-out errors
    }
    authTokenRef.current = null;
    setAuthSession(null);
    setIsAdmin(false);
    setUserPlan("free");
    setProExpiresAt(null);
    setRecentLectures([]);
    setSavedSessions([]);
    setActiveLectureMeta(null);
    setActiveSessionTracking(null);
    handleClearBoard();
    const localGuest = await getLocalGuestCredits();
    setMaxCredits(MAX_GUEST_CREDITS);
    setRemainingCredits(localGuest);
    setAuthPromptReason(null);
    setAuthCanDismiss(
      localGuest > 0 || Boolean(byokEnabledRef.current && byokKeyRef.current)
    );
    setAuthModalVisible(true);
  };

  // Load and play the pre-cached MP3 URI synchronously whenever stepIndex or result changes
  useEffect(() => {
    // Lock auto-advance for this step until the new track actually starts playing
    advancedFromStepRef.current = stepIndex;

    try {
      player.pause();
    } catch {
      // Ignore if player has no loaded source yet
    }

    if (!result || !currentStep || !currentStepAudioUri) {
      setIsPlaying(false);
      return;
    }

    try {
      player.replace({ uri: currentStepAudioUri });
      player.setPlaybackRate(playbackSpeedRef.current);
      if (shouldAutoPlayRef.current) {
        setIsPlaying(true);
        player.play();
      } else {
        setIsPlaying(false);
      }
    } catch (err) {
      console.warn("Step audio playback error:", err);
      setIsPlaying(false);
    }
  }, [result, stepIndex, currentStep, currentStepAudioUri, player]);

  // Ensure iOS AVPlayer reliably starts playing once the replaced step finishes loading
  useEffect(() => {
    if (status.playing) {
      setIsPlaying(true);
      if (!status.didJustFinish) {
        advancedFromStepRef.current = null;
      }
      return;
    }

    if (
      shouldAutoPlayRef.current &&
      currentStepAudioUri &&
      status.isLoaded &&
      !status.didJustFinish
    ) {
      try {
        player.setPlaybackRate(playbackSpeedRef.current);
        player.play();
        setIsPlaying(true);
      } catch (err) {
        console.warn("Auto-play on isLoaded failed:", err);
      }
      return;
    }

    if (!shouldAutoPlayRef.current) {
      setIsPlaying(false);
    }
  }, [
    status.isLoaded,
    status.playing,
    status.didJustFinish,
    currentStepAudioUri,
    player,
  ]);

  // Watch status.didJustFinish to advance strictly once per completed TeachingStep
  useEffect(() => {
    if (!result || steps.length === 0) return;
    if (!status.didJustFinish) return;
    if (advancedFromStepRef.current !== null) return;

    // Atomically lock this step so subsequent re-renders cannot double-advance
    advancedFromStepRef.current = stepIndex;

    if (stepIndex < steps.length - 1) {
      // Keep auto-play armed across step transitions
      shouldAutoPlayRef.current = true;
      setIsPlaying(true);
      setStepIndex((prev) =>
        prev === stepIndex && prev < steps.length - 1 ? prev + 1 : prev
      );
    } else {
      // Final step finished naturally
      shouldAutoPlayRef.current = false;
      setIsPlaying(false);
    }
  }, [result, status.didJustFinish, stepIndex, steps.length]);

  const handleTogglePlayPause = () => {
    if (!currentStepAudioUri) return;

    try {
      if (isPlaying || status.playing) {
        shouldAutoPlayRef.current = false;
        setIsPlaying(false);
        player.pause();
      } else {
        shouldAutoPlayRef.current = true;
        setIsPlaying(true);
        const atEnd =
          status.didJustFinish ||
          (status.duration > 0 && status.currentTime >= status.duration - 0.15);
        if (atEnd) {
          advancedFromStepRef.current = stepIndex;
          player.seekTo(0);
        }
        player.setPlaybackRate(playbackSpeedRef.current);
        player.play();
      }
    } catch (err) {
      console.warn("Toggle play/pause failed:", err);
    }
  };

  const handleReplayStep = () => {
    if (!result || !currentStep) return;
    advancedFromStepRef.current = stepIndex;
    setReplayToken((t) => t + 1);

    if (currentStepAudioUri) {
      shouldAutoPlayRef.current = true;
      setIsPlaying(true);
      try {
        player.seekTo(0);
        player.setPlaybackRate(playbackSpeedRef.current);
        player.play();
      } catch (err) {
        console.warn("Replay step audio failed:", err);
      }
    }
  };

  const handleSelectStep = (nextIndex: number) => {
    if (nextIndex < 0 || nextIndex >= steps.length) return;
    // Preserve continuous playback if user taps Next/Prev while playing
    if (isPlaying || status.playing) {
      shouldAutoPlayRef.current = true;
    }
    advancedFromStepRef.current = nextIndex;
    setStepIndex(nextIndex);
  };

  const handleCycleSpeed = () => {
    const idx = PLAYBACK_SPEEDS.indexOf(playbackSpeed);
    const nextSpeed = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length];
    playbackSpeedRef.current = nextSpeed;
    setPlaybackSpeed(nextSpeed);

    try {
      player.setPlaybackRate(nextSpeed);
    } catch {
      // Speed will apply when the next step loads
    }
  };

  const handleSelectBoardMode = (mode: BoardMode) => {
    if (!pdfFile && !activeLectureMeta) {
      setBoardMode("whiteboard");
      return;
    }
    setBoardMode(mode);
  };

  const handleClearBoard = () => {
    resetStudentAnnotations();
    resetQuizState();
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    setPickedImage(null);
    setActiveSessionTracking(null);
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    advancedFromStepRef.current = 0;
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }
    // Refinement #3: Clear canvas drawings, audio state, result & freeHistoryRef
    // while preserving any currently attached PDF chip (pdfFile / activeLectureMeta)
    setResult(null);
    setStepAudioUris([]);
    setStepIndex(0);
    setError(null);
    setExportNotice(null);
    setChatInput("");
    freeHistoryRef.current = [];
    setIsFreeMode(!pdfFile && !activeLectureMeta);
  };

  const handleDetachPdf = () => {
    resetStudentAnnotations();
    pdfPickSeqRef.current += 1;
    setPdfFile(null);
    setActiveLectureMeta(null);
    setTotalPages(null);
    setSelectedPage(1);
    setPageWheelOpen(false);
    setIsFreeMode(true);
    setBoardMode("whiteboard");
  };

  const handlePickPdf = async () => {
    setError(null);
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: "application/pdf",
        copyToCacheDirectory: true,
        multiple: false,
      });

      if (picked.canceled || !picked.assets || picked.assets.length === 0) {
        return;
      }

      const asset = picked.assets[0];
      const nextPdf: PickedPdf = {
        uri: asset.uri,
        name: asset.name ?? "lecture.pdf",
        mimeType: asset.mimeType ?? "application/pdf",
      };

      const pickSeq = ++pdfPickSeqRef.current;
      resetStudentAnnotations();
      pageSummariesRef.current.clear();
      setPickedImage(null);
      setActiveSessionTracking(null);
      setPdfFile(nextPdf);
      setActiveLectureMeta(null);
      setIsFreeMode(false);
      setSelectedPage(1);
      setTotalPages(null);

      // Run instant local PDF page estimator + authoritative <20ms PyMuPDF /api/pdf-info in parallel
      let resolvedByServer = false;
      void extractLocalPdfPageCount(nextPdf.uri).then((localCount) => {
        if (pickSeq !== pdfPickSeqRef.current || resolvedByServer) return;
        if (localCount && localCount >= 1) {
          setTotalPages((prev) => prev ?? localCount);
        }
      });

      void uploadPdfForInfo(nextPdf, getAuthHeaders()).then(({ info, authError }) => {
        if (pickSeq !== pdfPickSeqRef.current) return;
        if (authError) {
          handleApiError(authError, authError.message);
          return;
        }
        if (info && info.total_pages >= 1) {
          resolvedByServer = true;
          setTotalPages(info.total_pages);
        }
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to select PDF file."
      );
    }
  };

  const handlePickImage = async (source: "camera" | "library") => {
    setImageSourceMenuOpen(false);
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setError(null);

    try {
      if (source === "camera") {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          setError(
            "يرجى السماح للَوح بالوصول إلى الكاميرا من إعدادات الجهاز • Please grant camera permission in device settings."
          );
          return;
        }
        const captured = await ImagePicker.launchCameraAsync({
          mediaTypes: ["images"],
          quality: 0.8,
        });
        if (captured.canceled || !captured.assets || captured.assets.length === 0) {
          return;
        }
        const asset = captured.assets[0];
        const lowerUri = asset.uri.toLowerCase();
        const mimeType =
          asset.mimeType ||
          (lowerUri.endsWith(".png")
            ? "image/png"
            : lowerUri.endsWith(".webp")
              ? "image/webp"
              : "image/jpeg");
        const defaultName =
          mimeType === "image/png"
            ? "problem.png"
            : mimeType === "image/webp"
              ? "problem.webp"
              : "problem.jpg";
        setPickedImage({
          uri: asset.uri,
          name: asset.fileName || defaultName,
          mimeType,
        });
      } else {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!perm.granted) {
          setError(
            "يرجى السماح للَوح بالوصول إلى معرض الصور من إعدادات الجهاز • Please grant photo library permission in device settings."
          );
          return;
        }
        const picked = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ["images"],
          quality: 0.8,
          allowsMultipleSelection: false,
        });
        if (picked.canceled || !picked.assets || picked.assets.length === 0) {
          return;
        }
        const asset = picked.assets[0];
        const lowerUri = asset.uri.toLowerCase();
        const mimeType =
          asset.mimeType ||
          (lowerUri.endsWith(".png")
            ? "image/png"
            : lowerUri.endsWith(".webp")
              ? "image/webp"
              : "image/jpeg");
        const defaultName =
          mimeType === "image/png"
            ? "problem.png"
            : mimeType === "image/webp"
              ? "problem.webp"
              : "problem.jpg";
        setPickedImage({
          uri: asset.uri,
          name: asset.fileName || defaultName,
          mimeType,
        });
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "تعذر فتح الكاميرا أو الصور • Failed to pick image."
      );
    }
  };

  const buildTurnSummary = (data: ExplainSlideWithAudioResponse): string =>
    [
      data.plan.title,
      ...data.plan.steps
        .slice(0, 4)
        .map((s) => s.speech_ar.trim().slice(0, 95)),
    ]
      .filter(Boolean)
      .join(" | ")
      .slice(0, 420);

  const autoSaveCurrentSession = (
    nextResult: ExplainSlideWithAudioResponse,
    messages: SessionMessageEntry[],
    lectureId: string | null,
    overrides?: { boardMode?: BoardMode; isFreeMode?: boolean }
  ): Promise<void> => {
    if (!authTokenRef.current) {
      return Promise.resolve();
    }

    const effectiveBoardMode = overrides?.boardMode ?? boardMode;
    const effectiveIsFreeMode = overrides?.isFreeMode ?? isFreeMode;
    const safeTitle = (nextResult.plan?.title || "جلسة لَوح").trim().slice(0, 200) || "جلسة لَوح";
    const safeMessages = messages.slice(-50).map((m) => ({
      question: String(m.question ?? "").slice(0, 1000),
      summary: String(m.summary ?? "").slice(0, 600),
    }));

    // Keep board_snapshot compact (~5-30 KB): never store audio_base64 and drop >400KB slide images
    const boardSnapshot: BoardSnapshotPayload = {
      plan: nextResult.plan,
      page_number: nextResult.page_number,
      total_pages: nextResult.total_pages,
      slide_width: nextResult.slide_width,
      slide_height: nextResult.slide_height,
      slide_image_data_uri:
        (nextResult.slide_image_data_uri?.length ?? 0) < 400_000
          ? nextResult.slide_image_data_uri
          : "",
      board_mode: effectiveBoardMode,
      is_free_mode: effectiveIsFreeMode,
      lecture_id: lectureId ?? null,
    };

    const queued = saveSessionQueueRef.current
      .catch(() => {})
      .then(async () => {
        if (!authTokenRef.current) return;
        try {
          const saved = await postJson<BoardSessionDetail>(
            `${API_BASE_URL}/api/sessions`,
            {
              session_id: activeSessionIdRef.current,
              title: safeTitle,
              messages: safeMessages,
              board_snapshot: boardSnapshot,
              active_lecture_id: lectureId ?? null,
            },
            20_000,
            getAuthHeaders()
          );
          if (saved?.id) {
            setActiveSessionTracking(saved.id);
          }
        } catch {
          // Silent background persistence — never interrupt active learning
        }
      });

    saveSessionQueueRef.current = queued;
    return queued;
  };

  const preCacheStepAudios = async (
    targetSteps: TeachingStep[],
    audioPayloads?: StepAudioPayload[]
  ): Promise<Array<string | null>> => {
    const cacheSessionId = ++cacheSessionRef.current;
    const batchTs = Date.now();
    const cacheDir = FileSystem.cacheDirectory;

    return Promise.all(
      targetSteps.map(async (step, idx): Promise<string | null> => {
        if (!cacheDir) return null;
        const byIndex = audioPayloads?.[idx];
        const rawBase64 =
          byIndex?.audio_base64 ??
          audioPayloads?.find((item) => item.step_id === step.step_id)
            ?.audio_base64 ??
          null;
        if (!rawBase64) return null;

        try {
          const cleanBase64 = rawBase64.includes("base64,")
            ? rawBase64.split("base64,")[1]
            : rawBase64;
          // Unique timestamped filename prevents iOS AVPlayer from playing stale cached audio
          const fileUri = `${cacheDir}step_${step.step_id}_${idx}_${cacheSessionId}_${batchTs}.mp3`;
          await FileSystem.writeAsStringAsync(fileUri, cleanBase64, {
            encoding: FileSystem.EncodingType.Base64,
          });
          return fileUri;
        } catch (writeErr) {
          console.warn(
            `Failed to cache audio for step ${step.step_id}:`,
            writeErr
          );
          return null;
        }
      })
    );
  };

  const activateSlideResponse = async (
    data: ExplainSlideWithAudioResponse,
    options?: { forceFreeMode?: boolean }
  ) => {
    if (!data.plan?.steps?.length) {
      throw new Error("Server returned a LecturePlan with zero steps.");
    }

    // Store a compact summary of this page so the next slide (page N+1) transitions seamlessly
    const summaryParts = [
      `Title: ${data.plan.title}`,
      ...data.plan.steps
        .slice(0, 5)
        .map((s) => s.speech_ar.trim().slice(0, 110))
        .filter((s) => s.length > 0),
    ];
    pageSummariesRef.current.set(
      data.page_number,
      summaryParts.join(" | ").slice(0, 650)
    );

    const stampedInitialData: ExplainSlideWithAudioResponse = {
      ...data,
      plan: {
        ...data.plan,
        steps: data.plan.steps.map((step) => ({
          ...step,
          turnIndex: step.turnIndex ?? 0,
        })),
      },
    };

    const cachedUris = await preCacheStepAudios(
      stampedInitialData.plan.steps,
      stampedInitialData.step_audio
    );

    const effectiveFreeMode = options?.forceFreeMode ?? isFreeMode;
    if (stampedInitialData.total_pages >= 1 && !effectiveFreeMode) {
      setTotalPages(stampedInitialData.total_pages);
      setSelectedPage(stampedInitialData.page_number);
    }
    applyCreditsFromResponse(stampedInitialData.remaining_credits);
    applyAccountMetaFromResponse(stampedInitialData);

    shouldAutoPlayRef.current = true;
    advancedFromStepRef.current = 0;
    setIsPlaying(Boolean(cachedUris[0]));
    setStepAudioUris(cachedUris);
    setResult(stampedInitialData);
    setStepIndex(0);
    setReplayToken((t) => t + 1);
    return stampedInitialData;
  };

  const handleAskImage = async (
    image: PickedImage,
    optionalQuestion?: string
  ) => {
    if (loading || askLoading) return;
    const cleanedQuestion = (optionalQuestion ?? "").trim();

    Keyboard.dismiss();
    resetStudentAnnotations();
    setImageSourceMenuOpen(false);
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    advancedFromStepRef.current = 0;
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    setLoading(true);
    setVisionLoading(true);
    setError(null);
    pdfPickSeqRef.current += 1;
    setPdfFile(null);
    setActiveLectureMeta(null);
    setTotalPages(null);
    setSelectedPage(1);
    setActiveSessionTracking(null);
    setIsFreeMode(true);
    setBoardMode("whiteboard");
    freeHistoryRef.current = [];

    try {
      const formData = new FormData();
      formData.append("file", {
        uri: image.uri,
        name: image.name || "problem.jpg",
        type: image.mimeType || "image/jpeg",
      } as any);
      if (cleanedQuestion) {
        formData.append("question", cleanedQuestion);
      }
      formData.append("language", "ar");

      const data = await new Promise<ExplainSlideWithAudioResponse>(
        (resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", `${API_BASE_URL}/api/ask-image`);
          xhr.timeout = REQUEST_TIMEOUT_MS;
          // IMPORTANT: Never set Content-Type manually for multipart FormData in React Native XHR
          xhr.setRequestHeader("Accept", "application/json");
          applyAuthHeadersToXhr(xhr, getAuthHeaders());

          xhr.onload = () => {
            const rawText = xhr.responseText ?? "";
            let payload: unknown;
            try {
              payload = JSON.parse(rawText);
            } catch {
              reject(
                new ApiRequestError(
                  `Unexpected non-JSON response (HTTP ${xhr.status}): ${rawText.slice(0, 140)}`,
                  xhr.status
                )
              );
              return;
            }

            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(payload as ExplainSlideWithAudioResponse);
              return;
            }

            reject(parseApiError(xhr.status, payload));
          };

          xhr.onerror = () => {
            reject(
              new Error(
                `Network request failed. Verify API_BASE_URL (${API_BASE_URL}) and connection.`
              )
            );
          };

          xhr.ontimeout = () => {
            reject(
              new Error(
                `Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s. Verify API_BASE_URL (${API_BASE_URL}) and server status.`
              )
            );
          };

          xhr.onabort = () => {
            reject(new Error("Request was aborted."));
          };

          xhr.send(formData);
        }
      );

      if (!data.plan?.steps?.length) {
        throw new Error("Server returned an empty photo explanation.");
      }

      const turnSummary = buildTurnSummary(data);
      freeHistoryRef.current = [
        {
          question: cleanedQuestion || "شرح مسألة من صورة",
          summary: turnSummary,
        },
      ];

      setPickedImage(null);
      setChatInput("");
      const activated = await activateSlideResponse(data, {
        forceFreeMode: true,
      });
      void autoSaveCurrentSession(activated, freeHistoryRef.current, null, {
        boardMode: "whiteboard",
        isFreeMode: true,
      });
    } catch (err) {
      handleApiError(err, "Failed to analyze photo.");
    } finally {
      setLoading(false);
      setVisionLoading(false);
    }
  };

  const handleStartFreeAsk = async (questionText?: string) => {
    if (loading || askLoading) return;
    const cleanedQuestion = (questionText ?? chatInput).trim();
    if (!cleanedQuestion) return;

    Keyboard.dismiss();
    resetStudentAnnotations();
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    advancedFromStepRef.current = 0;
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    setLoading(true);
    setError(null);
    setActiveSessionTracking(null);
    setIsFreeMode(true);
    setBoardMode("whiteboard");
    freeHistoryRef.current = [];

    try {
      const data = await postJson<ExplainSlideWithAudioResponse>(
        `${API_BASE_URL}/api/ask-free`,
        {
          question: cleanedQuestion,
          search_sources: freeSearchEnabled,
          history: [],
        },
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );

      if (!data.plan?.steps?.length) {
        throw new Error("Server returned an empty explanation.");
      }

      const turnSummary = buildTurnSummary(data);
      freeHistoryRef.current = [{ question: cleanedQuestion, summary: turnSummary }];

      setChatInput("");
      const activated = await activateSlideResponse(data, {
        forceFreeMode: true,
      });
      void autoSaveCurrentSession(activated, freeHistoryRef.current, null, {
        boardMode: "whiteboard",
        isFreeMode: true,
      });
    } catch (err) {
      handleApiError(err, "Failed to answer question.");
    } finally {
      setLoading(false);
    }
  };

  const handleAskQuestion = async (
    questionOverride?: string,
    baseResultOverride?: ExplainSlideWithAudioResponse | null,
    targetPageOverride?: number,
    annotationFocusOverride?: StudentAnnotationFocusPayload | null
  ) => {
    const activeResult = baseResultOverride ?? result;
    if (!activeResult || askLoading) return;
    const cleanedQuestion = (questionOverride ?? chatInput).trim();
    if (!cleanedQuestion) return;
    const effectiveAnnotationFocus =
      annotationFocusOverride !== undefined
        ? annotationFocusOverride
        : annotationFocus;

    Keyboard.dismiss();
    setAskLoading(true);
    setError(null);

    // Pause active narration while fetching the professor's answer
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    try {
      const existingSteps = activeResult.plan.steps;
      const askFreeSession =
        isFreeMode && !pdfFile && !activeLectureMeta;
      let qaData: ExplainSlideWithAudioResponse;

      if (askFreeSession) {
        qaData = await postJson<ExplainSlideWithAudioResponse>(
          `${API_BASE_URL}/api/ask-free`,
          {
            question: cleanedQuestion,
            search_sources: freeSearchEnabled,
            history: freeHistoryRef.current,
            ...(effectiveAnnotationFocus
              ? { annotation_focus: effectiveAnnotationFocus }
              : {}),
          },
          REQUEST_TIMEOUT_MS,
          getAuthHeaders()
        );
      } else {
        const contextLines = [
          `Slide Title: ${activeResult.plan.title}`,
          ...existingSteps
            .slice(-6)
            .map((s) => `Step ${s.step_id}: ${s.speech_ar}`),
        ];
        const currentPlanContext = contextLines.join("\n").slice(0, 1800);

        qaData = await postJson<ExplainSlideWithAudioResponse>(
          `${API_BASE_URL}/api/ask`,
          {
            lecture_id: activeResult.lecture_id ?? activeLectureMeta?.id ?? null,
            page_number: targetPageOverride ?? activeResult.page_number ?? selectedPage,
            question: cleanedQuestion,
            board_mode: boardMode,
            current_plan_context: currentPlanContext,
            ...(effectiveAnnotationFocus
              ? { annotation_focus: effectiveAnnotationFocus }
              : {}),
          },
          REQUEST_TIMEOUT_MS,
          getAuthHeaders()
        );
      }

      if (!qaData.plan?.steps?.length) {
        throw new Error("Server returned an empty Q&A explanation.");
      }

      const qaSummary = buildTurnSummary(qaData);
      if (askFreeSession) {
        freeHistoryRef.current = [
          ...freeHistoryRef.current.slice(-5),
          { question: cleanedQuestion, summary: qaSummary },
        ];
      }

      // Renumber incoming Q&A step_ids sequentially and stamp chronological turnIndex
      const startIndex = existingSteps.length;
      const nextTurnIndex =
        (existingSteps[existingSteps.length - 1]?.turnIndex ?? 0) + 1;
      const renumberedSteps: TeachingStep[] = qaData.plan.steps.map(
        (step, idx) => ({
          ...step,
          step_id: startIndex + idx + 1,
          turnIndex: nextTurnIndex,
        })
      );
      const alignedAudioPayloads: StepAudioPayload[] = renumberedSteps.map(
        (step, idx) => {
          const originalStep = qaData.plan.steps[idx];
          const matchedAudio =
            qaData.step_audio?.[idx] ??
            qaData.step_audio?.find(
              (item) => item.step_id === originalStep?.step_id
            );
          return {
            step_id: step.step_id,
            audio_base64: matchedAudio?.audio_base64 ?? null,
            word_timings: Array.isArray(matchedAudio?.word_timings)
              ? matchedAudio.word_timings
              : [],
          };
        }
      );

      const newCachedUris = await preCacheStepAudios(
        renumberedSteps,
        alignedAudioPayloads
      );

      const mergedResult: ExplainSlideWithAudioResponse = {
        ...activeResult,
        plan: {
          ...activeResult.plan,
          steps: [...activeResult.plan.steps, ...renumberedSteps],
          quiz_question_ar:
            qaData.plan.quiz_question_ar || activeResult.plan.quiz_question_ar,
          sources: qaData.plan.sources ?? activeResult.plan.sources,
        },
        step_audio: [
          ...(activeResult.step_audio ?? []),
          ...alignedAudioPayloads,
        ],
      };

      setChatInput("");
      resetStudentAnnotations();
      shouldAutoPlayRef.current = true;
      advancedFromStepRef.current = startIndex;
      setIsPlaying(Boolean(newCachedUris[0]));

      setResult(mergedResult);
      applyCreditsFromResponse(qaData.remaining_credits);
      applyAccountMetaFromResponse(qaData);
      setStepAudioUris((prev) => [...prev, ...newCachedUris]);
      setStepIndex(startIndex);

      const sessionMessages: SessionMessageEntry[] = askFreeSession
        ? freeHistoryRef.current
        : [
            ...freeHistoryRef.current.slice(-11),
            { question: cleanedQuestion, summary: qaSummary },
          ];
      if (!askFreeSession) {
        freeHistoryRef.current = sessionMessages;
      }
      void autoSaveCurrentSession(
        mergedResult,
        sessionMessages,
        askFreeSession
          ? null
          : (mergedResult.lecture_id ?? activeLectureMeta?.id ?? null),
        {
          boardMode: askFreeSession ? "whiteboard" : boardMode,
          isFreeMode: askFreeSession,
        }
      );
    } catch (err) {
      handleApiError(err, "Failed to answer question.");
    } finally {
      setAskLoading(false);
    }
  };

  const fetchLibraryData = async () => {
    setLibraryLoading(true);
    setLibraryError(null);
    const headers = getAuthHeaders();
    const isSignedIn = Boolean(headers.accessToken);

    try {
      const [lecturesOutcome, sessionsOutcome] = await Promise.allSettled([
        requestJson<RecentLecturesResponse>(
          `${API_BASE_URL}/api/lectures`,
          REQUEST_TIMEOUT_MS,
          headers
        ),
        isSignedIn
          ? requestJson<BoardSessionListResponse>(
              `${API_BASE_URL}/api/sessions`,
              REQUEST_TIMEOUT_MS,
              headers
            )
          : Promise.resolve<BoardSessionListResponse>({
              sessions: [],
              supabase_configured: false,
            }),
      ]);

      let nextConfigured = false;
      const errors: string[] = [];

      if (lecturesOutcome.status === "fulfilled") {
        setRecentLectures(lecturesOutcome.value.lectures ?? []);
        if (lecturesOutcome.value.supabase_configured) {
          nextConfigured = true;
        }
      } else {
        errors.push(
          lecturesOutcome.reason instanceof Error
            ? lecturesOutcome.reason.message
            : "Failed to load lectures."
        );
      }

      if (sessionsOutcome.status === "fulfilled") {
        setSavedSessions(sessionsOutcome.value.sessions ?? []);
        if (isSignedIn && sessionsOutcome.value.supabase_configured) {
          nextConfigured = true;
        }
      } else {
        errors.push(
          sessionsOutcome.reason instanceof Error
            ? sessionsOutcome.reason.message
            : "Failed to load saved sessions."
        );
      }

      if (
        lecturesOutcome.status === "fulfilled" ||
        (isSignedIn && sessionsOutcome.status === "fulfilled")
      ) {
        setSupabaseConfigured(nextConfigured);
      }

      if (errors.length > 0) {
        setLibraryError(errors[0]);
      }
    } finally {
      setLibraryLoading(false);
    }
  };

  const handleOpenLibrary = () => {
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    setLibraryModalVisible(true);
    void fetchLibraryData();
  };

  const handleSelectSession = async (session: BoardSessionSummary) => {
    resetStudentAnnotations();
    setLibraryModalVisible(false);
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    advancedFromStepRef.current = 0;
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    setLoading(true);
    setError(null);
    try {
      const detail = await requestJson<BoardSessionDetail>(
        `${API_BASE_URL}/api/sessions/${encodeURIComponent(session.id)}`,
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );

      const snapshot = detail.board_snapshot;
      const restoredPlan = snapshot?.plan;
      if (!restoredPlan?.steps?.length) {
        throw new Error("Saved session does not contain whiteboard steps.");
      }

      const restoredIsFreeMode =
        typeof snapshot.is_free_mode === "boolean"
          ? snapshot.is_free_mode
          : !detail.active_lecture_id;
      const restoredBoardMode: BoardMode =
        snapshot.board_mode === "auto" ||
        snapshot.board_mode === "whiteboard" ||
        snapshot.board_mode === "pdf_overlay"
          ? snapshot.board_mode
          : restoredIsFreeMode
            ? "whiteboard"
            : "auto";

      const restoredResult: ExplainSlideWithAudioResponse = {
        plan: {
          ...restoredPlan,
          steps: restoredPlan.steps.map((step) => ({
            ...step,
            turnIndex: step.turnIndex ?? 0,
          })),
        },
        page_number:
          typeof snapshot.page_number === "number" && snapshot.page_number >= 1
            ? snapshot.page_number
            : 1,
        total_pages:
          typeof snapshot.total_pages === "number" && snapshot.total_pages >= 1
            ? snapshot.total_pages
            : 1,
        slide_width:
          typeof snapshot.slide_width === "number" && snapshot.slide_width > 0
            ? snapshot.slide_width
            : 1280,
        slide_height:
          typeof snapshot.slide_height === "number" && snapshot.slide_height > 0
            ? snapshot.slide_height
            : 720,
        slide_image_data_uri:
          typeof snapshot.slide_image_data_uri === "string"
            ? snapshot.slide_image_data_uri
            : "",
        lecture_id:
          detail.active_lecture_id ??
          (typeof snapshot.lecture_id === "string" ? snapshot.lecture_id : null),
        step_audio: [],
      };

      const restoredMessages: SessionMessageEntry[] = Array.isArray(detail.messages)
        ? detail.messages
            .map((entry) => {
              const q =
                typeof entry.question === "string" ? entry.question : "";
              const s =
                typeof entry.summary === "string" ? entry.summary : "";
              return { question: q, summary: s };
            })
            .filter((entry) => entry.question.length > 0 || entry.summary.length > 0)
        : [];
      freeHistoryRef.current = restoredMessages;

      const linkedLectureId = detail.active_lecture_id ?? restoredResult.lecture_id;
      const matchedLecture = linkedLectureId
        ? recentLectures.find((item) => item.id === linkedLectureId) ?? null
        : null;

      setPdfFile(null);
      setPickedImage(null);
      if (matchedLecture) {
        setActiveLectureMeta({
          id: matchedLecture.id,
          title: matchedLecture.title,
          totalPages: Math.max(1, matchedLecture.total_pages || 1),
          cachedPages: matchedLecture.cached_pages ?? [],
          hasCloudPdf: Boolean(matchedLecture.has_cloud_pdf),
        });
        setTotalPages(Math.max(1, matchedLecture.total_pages || 1));
        setSelectedPage(restoredResult.page_number);
      } else {
        setActiveLectureMeta(null);
        setTotalPages(restoredIsFreeMode ? null : restoredResult.total_pages);
        setSelectedPage(restoredResult.page_number);
      }

      setIsFreeMode(restoredIsFreeMode);
      setBoardMode(restoredBoardMode);
      setActiveSessionTracking(detail.id);
      setStepAudioUris([]);
      setResult(restoredResult);
      setStepIndex(Math.max(0, restoredResult.plan.steps.length - 1));
      setBoardSessionNonce((n) => n + 1);
      setReplayToken((t) => t + 1);
    } catch (err) {
      handleApiError(err, "Failed to restore saved whiteboard session.");
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    setLibraryError(null);
    try {
      await deleteJson<{ deleted: boolean; session_id: string }>(
        `${API_BASE_URL}/api/sessions/${encodeURIComponent(sessionId)}`,
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );
      setSavedSessions((prev) => prev.filter((item) => item.id !== sessionId));
      if (activeSessionIdRef.current === sessionId) {
        setActiveSessionTracking(null);
      }
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        (err.code === "AUTH_REQUIRED" || err.code === "INVALID_TOKEN")
      ) {
        setLibraryModalVisible(false);
        handleApiError(err, err.message);
      } else {
        setLibraryError(
          err instanceof Error ? err.message : "Failed to delete session."
        );
      }
    }
  };

  const handleOpenCloudLecture = (lecture: LectureSummary) => {
    setLibraryModalVisible(false);
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);

    const isSwitchingLecture =
      activeLectureMeta?.id !== lecture.id || result?.lecture_id !== lecture.id;
    if (isSwitchingLecture) {
      resetStudentAnnotations();
      shouldAutoPlayRef.current = false;
      setIsPlaying(false);
      advancedFromStepRef.current = 0;
      try {
        player.pause();
      } catch {
        // Ignore if idle
      }
      pageSummariesRef.current.clear();
      setResult(null);
      setStepAudioUris([]);
      setStepIndex(0);
    }

    setPdfFile(null);
    setPickedImage(null);
    setActiveSessionTracking(null);
    setActiveLectureMeta({
      id: lecture.id,
      title: lecture.title,
      totalPages: Math.max(1, lecture.total_pages || 1),
      cachedPages: lecture.cached_pages ?? [],
      hasCloudPdf: Boolean(lecture.has_cloud_pdf),
    });
    setTotalPages(Math.max(1, lecture.total_pages || 1));
    setSelectedPage(1);
    setIsFreeMode(false);
    setBoardMode("auto");
    freeHistoryRef.current = [];
  };

  const handleExplainCloudLecture = async (
    lectureId: string,
    pageNumber: number
  ): Promise<ExplainSlideWithAudioResponse | null> => {
    const safePage = Math.max(1, Math.floor(pageNumber));

    resetStudentAnnotations();
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    advancedFromStepRef.current = 0;
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    setIsFreeMode(false);
    freeHistoryRef.current = [];
    setLoading(true);
    setError(null);

    try {
      const body: Record<string, unknown> = {
        page_number: safePage,
        board_mode: boardMode,
        use_deep_model: useDeepModel,
      };
      if (safePage > 1) {
        const prevSummary = pageSummariesRef.current.get(safePage - 1);
        if (prevSummary) {
          body.prev_page_summary = prevSummary;
        }
      }

      const data = await postJson<ExplainSlideWithAudioResponse>(
        `${API_BASE_URL}/api/lectures/${encodeURIComponent(lectureId)}/explain`,
        body,
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );

      const activated = await activateSlideResponse(data, {
        forceFreeMode: false,
      });

      const nextCachedEntry: CachedPageSummary = {
        page_number: safePage,
        board_mode: boardMode,
        use_deep_model: useDeepModel,
        title: activated.plan.title,
      };
      setActiveLectureMeta((prev) => {
        if (!prev || prev.id !== lectureId) return prev;
        const alreadyCached = prev.cachedPages.some(
          (cp) =>
            cp.page_number === safePage &&
            cp.board_mode === boardMode &&
            cp.use_deep_model === useDeepModel
        );
        if (alreadyCached) return prev;
        return {
          ...prev,
          cachedPages: [...prev.cachedPages, nextCachedEntry],
        };
      });

      const lectureLabel = activeLectureMeta?.title || activated.plan.title;
      void autoSaveCurrentSession(
        activated,
        [
          {
            question: `${lectureLabel} • P.${safePage}`,
            summary: buildTurnSummary(activated),
          },
        ],
        activated.lecture_id ?? lectureId,
        { boardMode, isFreeMode: false }
      );

      return activated;
    } catch (err) {
      handleApiError(err, "Failed to explain cloud lecture page.");
      return null;
    } finally {
      setLoading(false);
    }
  };

  const handleUploadPdfToLibrary = async () => {
    if (uploadingPdfToLibrary) return;
    if (!authTokenRef.current) {
      setLibraryModalVisible(false);
      handleOpenAuthModal(
        "سجّل الدخول لحفظ ملفات PDF في مكتبتك السحابية • Sign in to save PDFs to your cloud library.",
        true
      );
      return;
    }

    setLibraryError(null);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: "application/pdf",
        copyToCacheDirectory: true,
        multiple: false,
      });

      if (picked.canceled || !picked.assets || picked.assets.length === 0) {
        return;
      }

      const asset = picked.assets[0];
      setUploadingPdfToLibrary(true);

      const formData = new FormData();
      formData.append("file", {
        uri: asset.uri,
        name: asset.name ?? "lecture.pdf",
        type: "application/pdf",
      } as any);

      await new Promise<LectureSummary>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", `${API_BASE_URL}/api/lectures/upload`);
        xhr.timeout = REQUEST_TIMEOUT_MS;
        xhr.setRequestHeader("Accept", "application/json");
        applyAuthHeadersToXhr(xhr, getAuthHeaders());

        xhr.onload = () => {
          const rawText = xhr.responseText ?? "";
          let payload: unknown;
          try {
            payload = JSON.parse(rawText);
          } catch {
            reject(
              new ApiRequestError(
                `Unexpected non-JSON response (HTTP ${xhr.status}): ${rawText.slice(0, 140)}`,
                xhr.status
              )
            );
            return;
          }

          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(payload as LectureSummary);
            return;
          }

          reject(parseApiError(xhr.status, payload));
        };

        xhr.onerror = () => {
          reject(
            new Error(
              `Network request failed. Verify API_BASE_URL (${API_BASE_URL}) and connection.`
            )
          );
        };

        xhr.ontimeout = () => {
          reject(
            new Error(
              `Upload timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`
            )
          );
        };

        xhr.onabort = () => {
          reject(new Error("Upload was aborted."));
        };

        xhr.send(formData);
      });

      await fetchLibraryData();
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        (err.code === "AUTH_REQUIRED" || err.code === "INVALID_TOKEN")
      ) {
        setLibraryModalVisible(false);
        handleApiError(err, err.message);
      } else {
        setLibraryError(
          err instanceof Error ? err.message : "Failed to upload PDF to library."
        );
      }
    } finally {
      setUploadingPdfToLibrary(false);
    }
  };

  const handleDeleteLecture = async (lectureId: string) => {
    setLibraryError(null);
    try {
      await deleteJson<{ deleted: boolean; lecture_id: string }>(
        `${API_BASE_URL}/api/lectures/${encodeURIComponent(lectureId)}`,
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );
      setRecentLectures((prev) => prev.filter((item) => item.id !== lectureId));
      if (activeLectureMeta?.id === lectureId) {
        resetStudentAnnotations();
        setActiveLectureMeta(null);
        setTotalPages(null);
        setSelectedPage(1);
        setPageWheelOpen(false);
        setIsFreeMode(true);
        setBoardMode("whiteboard");
      }
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        (err.code === "AUTH_REQUIRED" || err.code === "INVALID_TOKEN")
      ) {
        setLibraryModalVisible(false);
        handleApiError(err, err.message);
      } else {
        setLibraryError(
          err instanceof Error ? err.message : "Failed to delete lecture."
        );
      }
    }
  };

  const handleSelectCachedPage = async (
    lecture: LectureSummary,
    cachedPage: CachedPageSummary
  ) => {
    resetStudentAnnotations();
    setLibraryModalVisible(false);
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    advancedFromStepRef.current = 0;
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    if (result?.lecture_id && lecture.id !== result.lecture_id) {
      pageSummariesRef.current.clear();
    }

    setPdfFile(null);
    setPickedImage(null);
    setActiveSessionTracking(null);
    setActiveLectureMeta({
      id: lecture.id,
      title: lecture.title,
      totalPages: Math.max(1, lecture.total_pages || 1),
      cachedPages: lecture.cached_pages ?? [],
      hasCloudPdf: Boolean(lecture.has_cloud_pdf),
    });
    setIsFreeMode(false);
    freeHistoryRef.current = [];
    setLoading(true);
    setError(null);
    setSelectedPage(cachedPage.page_number);
    setTotalPages(Math.max(1, lecture.total_pages || 1));
    setBoardMode(cachedPage.board_mode);
    setUseDeepModel(cachedPage.use_deep_model);

    try {
      const url =
        `${API_BASE_URL}/api/lectures/${encodeURIComponent(lecture.id)}` +
        `/pages/${cachedPage.page_number}` +
        `?board_mode=${encodeURIComponent(cachedPage.board_mode)}` +
        `&use_deep_model=${String(cachedPage.use_deep_model)}`;
      const data = await requestJson<ExplainSlideWithAudioResponse>(
        url,
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );
      await activateSlideResponse(data, { forceFreeMode: false });
    } catch (err) {
      handleApiError(err, "Failed to load cached lecture page.");
    } finally {
      setLoading(false);
    }
  };

  const handleExplain = async (
    overridePage?: number
  ): Promise<ExplainSlideWithAudioResponse | null> => {
    if (!pdfFile) {
      setError("Please attach a lecture PDF first using +.");
      return null;
    }

    const pageNumber = Math.max(1, Math.floor(overridePage ?? selectedPage));

    // Pause any playing audio and lock auto-advance before fetching the new slide
    resetStudentAnnotations();
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    advancedFromStepRef.current = 0;
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    setIsFreeMode(false);
    freeHistoryRef.current = [];
    setLoading(true);
    setError(null);

    try {
      const asset = pdfFile;
      const formData = new FormData();
      formData.append("file", {
        uri: asset.uri,
        name: asset.name ?? "lecture.pdf",
        type: "application/pdf",
      } as any);
      formData.append("page_number", String(pageNumber));
      formData.append("board_mode", boardMode);
      formData.append("use_deep_model", String(useDeepModel));
      if (pageNumber > 1) {
        const prevSummary = pageSummariesRef.current.get(pageNumber - 1);
        if (prevSummary) {
          formData.append("prev_page_summary", prevSummary);
        }
      }

      const data = await new Promise<ExplainSlideWithAudioResponse>(
        (resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", `${API_BASE_URL}/api/explain`);
          xhr.timeout = REQUEST_TIMEOUT_MS;
          // IMPORTANT: Do NOT set Content-Type manually; XHR must generate the multipart boundary
          xhr.setRequestHeader("Accept", "application/json");
          applyAuthHeadersToXhr(xhr, getAuthHeaders());

          xhr.onload = () => {
            const rawText = xhr.responseText ?? "";
            let payload: unknown;
            try {
              payload = JSON.parse(rawText);
            } catch {
              reject(
                new ApiRequestError(
                  `Unexpected non-JSON response (HTTP ${xhr.status}): ${rawText.slice(0, 140)}`,
                  xhr.status
                )
              );
              return;
            }

            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(payload as ExplainSlideWithAudioResponse);
              return;
            }

            reject(parseApiError(xhr.status, payload));
          };

          xhr.onerror = () => {
            reject(
              new Error(
                `Network request failed. Verify API_BASE_URL (${API_BASE_URL}) and Wi-Fi firewall.`
              )
            );
          };

          xhr.ontimeout = () => {
            reject(
              new Error(
                `Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s. Verify API_BASE_URL (${API_BASE_URL}) and Wi-Fi firewall.`
              )
            );
          };

          xhr.onabort = () => {
            reject(new Error("Request was aborted."));
          };

          xhr.send(formData);
        }
      );

      const activated = await activateSlideResponse(data, {
        forceFreeMode: false,
      });
      void autoSaveCurrentSession(
        activated,
        [
          {
            question: `${asset.name} • P.${pageNumber}`,
            summary: buildTurnSummary(activated),
          },
        ],
        activated.lecture_id ?? null,
        { boardMode, isFreeMode: false }
      );
      return activated;
    } catch (err) {
      handleApiError(err, "Network request failed.");
      return null;
    } finally {
      setLoading(false);
    }
  };

  /**
   * Unified Smart Send Router (Stage 16 + Refinement #2 + Stage 20 Vision/Cloud PDF):
   * - Staged photo -> POST /api/ask-image (with optional typed question)
   * - No PDF attached & non-empty text -> /api/ask-free (initial or follow-up)
   * - PDF / Cloud lecture attached & empty text -> Explain selectedPage (local, cached, or cloud PDF)
   * - PDF / Cloud lecture attached & non-empty text:
   *     * If !result yet (or page changed on local or cloud PDF), explain selectedPage first
   *       to initialize slide context and IMMEDIATELY chain POST /api/ask so no prompt is dropped!
   */
  const handleUnifiedSend = async () => {
    if (loading || askLoading) return;
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    const trimmed = chatInput.trim();

    // Stage 20 Vision OCR: staged photo takes top routing priority
    if (pickedImage) {
      await handleAskImage(pickedImage, trimmed);
      return;
    }

    const attached = Boolean(pdfFile || activeLectureMeta);

    // Stage 22: Context-aware annotated follow-up (even with empty text input)
    if (result && annotationFocus && !pickedImage) {
      const promptText = trimmed || DEFAULT_ANNOTATION_QUESTION;
      const sameActiveSlide =
        !isFreeMode &&
        result.page_number === selectedPage &&
        (!activeLectureMeta || result.lecture_id === activeLectureMeta.id);

      if (!attached || sameActiveSlide) {
        await handleAskQuestion(
          promptText,
          attached ? result : undefined,
          attached ? selectedPage : undefined,
          annotationFocus
        );
        return;
      }
    }

    if (!attached) {
      if (!trimmed) return;
      if (!result || !isFreeMode) {
        await handleStartFreeAsk(trimmed);
      } else {
        await handleAskQuestion(trimmed);
      }
      return;
    }

    // PDF or cloud/cached lecture attached + EMPTY input -> Explain selectedPage
    if (!trimmed) {
      if (pdfFile) {
        await handleExplain(selectedPage);
        return;
      }
      if (activeLectureMeta) {
        const cachedMatch = activeLectureMeta.cachedPages.find(
          (cp) => cp.page_number === selectedPage
        );
        if (cachedMatch) {
          await handleSelectCachedPage(
            {
              id: activeLectureMeta.id,
              title: activeLectureMeta.title,
              total_pages: activeLectureMeta.totalPages,
              cached_page_numbers: activeLectureMeta.cachedPages.map(
                (p) => p.page_number
              ),
              cached_pages: activeLectureMeta.cachedPages,
              has_cloud_pdf: activeLectureMeta.hasCloudPdf,
            },
            cachedMatch
          );
          return;
        }
        if (activeLectureMeta.hasCloudPdf) {
          await handleExplainCloudLecture(activeLectureMeta.id, selectedPage);
          return;
        }
        setError(
          `Page ${selectedPage} is not cached yet. Tap + to attach the PDF file to explain it, or type a question.`
        );
      }
      return;
    }

    // Local PDF attached + NON-EMPTY question
    if (pdfFile) {
      const needsExplainFirst =
        !result || isFreeMode || result.page_number !== selectedPage;
      if (needsExplainFirst) {
        const explained = await handleExplain(selectedPage);
        if (explained) {
          await handleAskQuestion(trimmed, explained, selectedPage, null);
        }
        return;
      }
      await handleAskQuestion(trimmed, result, selectedPage);
      return;
    }

    // Cloud or cached lecture from Library + typed question
    if (activeLectureMeta) {
      const needsExplainFirst =
        !result ||
        isFreeMode ||
        result.lecture_id !== activeLectureMeta.id ||
        result.page_number !== selectedPage;
      if (needsExplainFirst && activeLectureMeta.hasCloudPdf) {
        const explained = await handleExplainCloudLecture(
          activeLectureMeta.id,
          selectedPage
        );
        if (explained) {
          await handleAskQuestion(trimmed, explained, selectedPage, null);
        }
        return;
      }

      if (result && !isFreeMode && result.lecture_id === activeLectureMeta.id) {
        await handleAskQuestion(trimmed, result, selectedPage);
      } else {
        // Ask directly against the cached lecture's Supabase RAG chunks & page
        Keyboard.dismiss();
        setAskLoading(true);
        setError(null);
        try {
          const qaData = await postJson<ExplainSlideWithAudioResponse>(
            `${API_BASE_URL}/api/ask`,
            {
              lecture_id: activeLectureMeta.id,
              page_number: selectedPage,
              question: trimmed,
              board_mode: boardMode,
              current_plan_context: `Lecture: ${activeLectureMeta.title}, Page ${selectedPage}`,
            },
            REQUEST_TIMEOUT_MS,
            getAuthHeaders()
          );
          setChatInput("");
          const activated = await activateSlideResponse(qaData, {
            forceFreeMode: false,
          });
          void autoSaveCurrentSession(
            activated,
            [{ question: trimmed, summary: buildTurnSummary(activated) }],
            activeLectureMeta.id,
            { boardMode, isFreeMode: false }
          );
        } catch (err) {
          handleApiError(err, "Failed to answer question.");
        } finally {
          setAskLoading(false);
        }
      }
    }
  };

  const isByokActive = Boolean(byokEnabled && byokApiKey);
  const accountStatusSubtitle = isAdmin
    ? "🛡️ Admin • بلا حدود"
    : userPlan === "pro"
      ? "★ لَوح برو • بلا حدود"
      : isByokActive
        ? "🔑 وضع BYOK مفعّل"
        : authSession
          ? `⚡ ${remainingCredits} / ${maxCredits} daily credits`
          : `⚡ ${remainingCredits} / ${maxCredits} trial credits left`;

  const canGoPrev = stepIndex > 0;
  const canGoNext = stepIndex < steps.length - 1;
  const isLastStep = steps.length > 0 && stepIndex === steps.length - 1;
  const isPdfOverlayActive = currentStep?.mode === "pdf_overlay";

  const hasAttachedPdf = Boolean(pdfFile || activeLectureMeta);
  const attachedPdfName = pdfFile?.name || activeLectureMeta?.title || "";
  const effectiveTotalPages = Math.max(
    1,
    totalPages ?? activeLectureMeta?.totalPages ?? result?.total_pages ?? 1
  );
  const isBoardModeLocked = !hasAttachedPdf;
  const isBusy = loading || askLoading;
  const hasAttachedAnnotation = Boolean(
    result && annotationFocus && studentStrokes.length > 0
  );
  const annotationPreviewText = useMemo(() => {
    const firstElement = annotationFocus?.selected_elements?.[0]?.trim();
    if (firstElement) {
      return firstElement.length > 48
        ? `${firstElement.slice(0, 48)}…`
        : firstElement;
    }
    return `منطقة محددة (${studentStrokes.length})`;
  }, [annotationFocus, studentStrokes.length]);
  const canSend =
    !isBusy &&
    (hasAttachedPdf ||
      Boolean(pickedImage) ||
      Boolean(result && annotationFocus) ||
      chatInput.trim().length > 0);

  const topHudInset = insets.top + 90;
  const activeBottomStackHeight =
    72 + // Unified chat dock
    (hasAttachedAnnotation ? 38 : 0) + // Stage 22 Attached highlight focus chip
    (pickedImage ? 54 : 0) + // Staged Vision OCR photo preview chip
    (hasAttachedPdf ? 42 : 0) + // Dynamic PDF filename + P. X / N chip row
    (result && currentStep ? 48 : 0) + // Slim light playback strip
    (result && currentStep && showCaptions ? 92 : 0); // Captions card
  const bottomHudInset = Math.max(
    insets.bottom + 140,
    insets.bottom + activeBottomStackHeight
  );
  const annotationToolbarBottomOffset = Math.max(
    bottomHudInset - 4,
    insets.bottom + activeBottomStackHeight + 10
  );

  // Stage 23: Build concise structured board summary (<= 3000 chars) for /api/quiz
  const buildBoardSummaryForQuiz = (): string => {
    if (!result?.plan?.steps?.length) return "";
    const MAX_SUMMARY_CHARS = 3000;
    const lines: string[] = [];
    const title = result.plan.title?.trim();
    if (title) {
      lines.push(`Topic: ${title}`);
    }

    for (const step of result.plan.steps) {
      const stepParts: string[] = [];
      const speech = step.speech_ar?.trim();
      if (speech) {
        stepParts.push(speech.slice(0, 260));
      }

      if (Array.isArray(step.actions)) {
        for (const action of step.actions) {
          if (!action) continue;
          switch (action.type) {
            case "wb_heading":
            case "wb_equation":
            case "wb_highlight":
            case "wb_bullet":
            case "wb_text":
            case "wb_note":
            case "wb_flow_card": {
              const textVal = action.text?.trim();
              if (textVal) {
                stepParts.push(`[${action.type}] ${textVal.slice(0, 220)}`);
              }
              break;
            }
            case "wb_code": {
              const codeVal = (action.code ?? action.text ?? "").trim();
              if (codeVal) {
                const langTag = action.code_lang ? `(${action.code_lang}) ` : "";
                stepParts.push(`[wb_code] ${langTag}${codeVal.slice(0, 220)}`);
              }
              break;
            }
            case "wb_table": {
              const headers = Array.isArray(action.headers)
                ? action.headers
                    .map((h) => String(h ?? "").trim())
                    .filter(Boolean)
                : [];
              const rows = Array.isArray(action.rows)
                ? action.rows
                    .slice(0, 5)
                    .map((row) =>
                      Array.isArray(row)
                        ? row.map((c) => String(c ?? "").trim()).join(" | ")
                        : ""
                    )
                    .filter(Boolean)
                : [];
              const tableSummary = [
                headers.length > 0 ? `Headers: ${headers.join(" | ")}` : "",
                rows.length > 0 ? `Rows: ${rows.join(" ; ")}` : "",
              ]
                .filter(Boolean)
                .join(" — ");
              if (tableSummary) {
                stepParts.push(`[wb_table] ${tableSummary.slice(0, 260)}`);
              }
              break;
            }
            case "wb_diagram": {
              const diagTitle =
                action.diagram_title?.trim() || action.text?.trim() || "";
              const nodeLabels = Array.isArray(action.nodes)
                ? action.nodes
                    .slice(0, 10)
                    .map((n) =>
                      n?.sublabel
                        ? `${n.label} (${n.sublabel})`
                        : n?.label ?? ""
                    )
                    .map((s) => s.trim())
                    .filter(Boolean)
                : [];
              const diagSummary = [
                diagTitle ? `Title: ${diagTitle}` : "",
                nodeLabels.length > 0 ? `Nodes: ${nodeLabels.join(", ")}` : "",
              ]
                .filter(Boolean)
                .join(" — ");
              if (diagSummary) {
                stepParts.push(`[wb_diagram] ${diagSummary.slice(0, 260)}`);
              }
              break;
            }
            case "wb_plot": {
              const plotTitle =
                action.diagram_title?.trim() || action.text?.trim() || "";
              const axisLabels = [
                action.x_label?.trim() ? `X=${action.x_label.trim()}` : "",
                action.y_label?.trim() ? `Y=${action.y_label.trim()}` : "",
              ]
                .filter(Boolean)
                .join(", ");
              const curveLabels = Array.isArray(action.curves)
                ? action.curves
                    .map((c) => c?.label?.trim() || c?.expr_type || "")
                    .filter(Boolean)
                : [];
              const markerLabels = Array.isArray(action.markers)
                ? action.markers
                    .map((m) => m?.label?.trim() || "")
                    .filter(Boolean)
                : [];
              const plotSummary = [
                plotTitle ? `Title: ${plotTitle}` : "",
                axisLabels ? `Axes: ${axisLabels}` : "",
                curveLabels.length > 0
                  ? `Curves: ${curveLabels.join(", ")}`
                  : "",
                markerLabels.length > 0
                  ? `Markers: ${markerLabels.join(", ")}`
                  : "",
              ]
                .filter(Boolean)
                .join(" — ");
              if (plotSummary) {
                stepParts.push(`[wb_plot] ${plotSummary.slice(0, 260)}`);
              }
              break;
            }
            default:
              break;
          }
        }
      }

      if (stepParts.length > 0) {
        lines.push(`Step ${step.step_id}: ${stepParts.join(" | ")}`);
      }
    }

    const joined = lines.join("\n").trim();
    return joined.length <= MAX_SUMMARY_CHARS
      ? joined
      : joined.slice(0, MAX_SUMMARY_CHARS).trimEnd();
  };

  const handleCloseQuizModal = () => {
    if (quizLoading) {
      quizRequestSeqRef.current += 1;
      setQuizLoading(false);
    }
    setQuizModalVisible(false);
  };

  const handleStartQuiz = async (questionCount: number = 3) => {
    if (!result || !currentStep || quizLoading || isBusy) return;

    Keyboard.dismiss();
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);
    setAnnotationMode(false);

    // Pause active whiteboard audio cleanly before entering quiz mode
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    const reqSeq = ++quizRequestSeqRef.current;
    setQuizModalVisible(true);
    setQuizLoading(true);
    setQuizError(null);
    setQuizPlan(null);

    try {
      const isPdfContext =
        !isFreeMode && Boolean(pdfFile || activeLectureMeta || result.lecture_id);
      const payload: GenerateQuizRequest = {
        mode: isPdfContext ? "pdf_slide" : "free_board",
        lecture_id: isPdfContext
          ? (result.lecture_id ?? activeLectureMeta?.id ?? null)
          : null,
        page_number: isPdfContext ? (result.page_number ?? selectedPage) : null,
        board_summary: buildBoardSummaryForQuiz(),
        question_count: questionCount,
      };

      const resp = await postJson<GenerateQuizResponse>(
        `${API_BASE_URL}/api/quiz`,
        payload,
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );
      if (reqSeq !== quizRequestSeqRef.current) return;

      if (!resp?.quiz?.questions?.length) {
        throw new Error(
          "تعذر توليد أسئلة الاختبار حالياً. حاول مرة أخرى • Server returned an empty quiz."
        );
      }

      setQuizPlan(resp.quiz);
      applyCreditsFromResponse(resp.credits_remaining);
      if (typeof resp.is_admin === "boolean") {
        setIsAdmin(resp.is_admin);
      }
      if (resp.plan === "pro" || resp.plan === "free") {
        setUserPlan(resp.plan);
      }
    } catch (err) {
      if (reqSeq !== quizRequestSeqRef.current) return;
      if (
        err instanceof ApiRequestError &&
        (err.code === "AUTH_REQUIRED" || err.code === "INVALID_TOKEN")
      ) {
        setQuizModalVisible(false);
        setQuizError(null);
        handleApiError(err, err.message);
        return;
      }
      if (
        err instanceof ApiRequestError &&
        typeof err.remainingCredits === "number"
      ) {
        applyCreditsFromResponse(err.remainingCredits);
      }
      setQuizError(
        err instanceof Error
          ? err.message
          : "تعذر إعداد الاختبار حالياً. تحقق من الاتصال وحاول مجدداً • Failed to generate quiz."
      );
    } finally {
      if (reqSeq === quizRequestSeqRef.current) {
        setQuizLoading(false);
      }
    }
  };

  // STRICT GUARDRAIL #3: Clean audio handoff BEFORE closing QuizModal & asking professor on board
  const handleExplainQuizQuestionOnBoard = (
    question: QuizQuestion,
    selectedIndex: number | null
  ) => {
    // 1. FIRST stop/pause any currently playing whiteboard audio so audio never overlaps
    shouldAutoPlayRef.current = false;
    setIsPlaying(false);
    try {
      player.pause();
    } catch {
      // Ignore if idle
    }

    // 2. Close QuizModal
    setQuizModalVisible(false);

    // 3. Build targeted Arabic follow-up prompt safely capped under 900 chars
    const safeQuestion = (question.question ?? "").trim();
    const correctOption =
      question.options?.[question.correct_index]?.trim() ?? "";
    const hasValidSelection =
      selectedIndex !== null &&
      selectedIndex >= 0 &&
      selectedIndex < (question.options?.length ?? 0);
    const chosenOption = hasValidSelection
      ? question.options[selectedIndex].trim()
      : "";
    const answeredWrong =
      hasValidSelection && selectedIndex !== question.correct_index;

    const rawPrompt =
      answeredWrong && chosenOption
        ? `اشرح لي على السبورة خطوة بخطوة لماذا إجابة هذا السؤال هي "${correctOption}" وليس "${chosenOption}":\nالسؤال: ${safeQuestion}`
        : correctOption
          ? `اشرح لي على السبورة بالتفصيل مفهوم هذا السؤال ولماذا الإجابة الصحيحة هي "${correctOption}":\nالسؤال: ${safeQuestion}`
          : `اشرح لي على السبورة بالتفصيل مفهوم هذا السؤال:\nالسؤال: ${safeQuestion}`;

    const prompt =
      rawPrompt.length <= 880
        ? rawPrompt
        : `${rawPrompt.slice(0, 877).trimEnd()}...`;

    // 4. Trigger live zero-wipe whiteboard explanation via /api/ask or /api/ask-free
    if (!result) return;
    void handleAskQuestion(
      prompt,
      result,
      result.page_number ?? selectedPage,
      null
    );
  };

  // Stage 24: Export & Share Whiteboard Study Sheet PDF (Zero new native deps)
  const handleExportPdf = async () => {
    // STRICT DOUBLE-TAP GUARD (ref + state)
    if (
      exportingPdf ||
      exportingPdfRef.current ||
      !result ||
      !result.plan?.steps?.length
    ) {
      return;
    }

    exportingPdfRef.current = true;
    setExportingPdf(true);
    setError(null);
    setExportNotice(null);
    setOptionsMenuOpen(false);
    setPageWheelOpen(false);
    setImageSourceMenuOpen(false);

    try {
      const payload: ExportWhiteboardRequest = {
        title: result.plan.title || attachedPdfName || "ملخص السبورة",
        steps: result.plan.steps,
        include_narrations: true,
      };
      const resp = await postJson<ExportWhiteboardResponse>(
        `${API_BASE_URL}/api/export-pdf`,
        payload,
        REQUEST_TIMEOUT_MS,
        getAuthHeaders()
      );

      const rawFilename =
        typeof resp?.filename === "string" ? resp.filename.trim() : "";
      const safeStem = rawFilename
        .replace(/\.pdf$/i, "")
        .replace(/[^A-Za-z0-9._-]/g, "_")
        .replace(/^[_.-]+|[_.-]+$/g, "");
      const safeName = safeStem ? `${safeStem}.pdf` : "Lawh_Study_Sheet.pdf";
      const pageCount =
        typeof resp?.page_count === "number" && resp.page_count > 0
          ? resp.page_count
          : 1;

      if (Platform.OS === "ios") {
        if (!FileSystem.cacheDirectory || !resp?.pdf_base64) {
          throw new Error(
            "تعذر حفظ ملف PDF مؤقتاً على الجهاز. • Unable to access local cache directory for PDF export."
          );
        }
        const localUri = `${FileSystem.cacheDirectory}${safeName}`;
        await FileSystem.writeAsStringAsync(localUri, resp.pdf_base64, {
          encoding: FileSystem.EncodingType.Base64,
        });
        await Share.share({ url: localUri, title: safeName });
        showExportNotice(
          `تم تجهيز ملف PDF (${pageCount} صفحة) • Study sheet PDF ready`
        );
      } else {
        const rawPath =
          typeof resp?.download_path === "string"
            ? resp.download_path.trim()
            : "";
        const normalizedPath = rawPath
          ? rawPath.startsWith("/")
            ? rawPath
            : `/${rawPath}`
          : "";
        const downloadUrl = normalizedPath
          ? `${API_BASE_URL}${normalizedPath}`
          : "";

        let openedBrowser = false;
        if (downloadUrl) {
          try {
            await Linking.openURL(downloadUrl);
            openedBrowser = true;
            showExportNotice(
              `تم فتح ملف PDF للتنزيل (${pageCount} صفحة) • Opening PDF download`
            );
          } catch {
            openedBrowser = false;
          }
        }

        if (!openedBrowser) {
          let savedLocal = false;
          if (FileSystem.cacheDirectory && resp?.pdf_base64) {
            try {
              const fallbackUri = `${FileSystem.cacheDirectory}${safeName}`;
              await FileSystem.writeAsStringAsync(
                fallbackUri,
                resp.pdf_base64,
                {
                  encoding: FileSystem.EncodingType.Base64,
                }
              );
              savedLocal = true;
            } catch {
              savedLocal = false;
            }
          }
          setError(
            savedLocal
              ? `تعذر فتح رابط التحميل في المتصفح، تم حفظ نسخة مؤقتة (${safeName}). • Could not open browser download; saved a local cache copy.`
              : "تعذر فتح رابط تحميل ملف PDF على هذا الجهاز. حاول مرة أخرى. • Could not open PDF download link on this device."
          );
        }
      }
    } catch (err) {
      handleApiError(
        err,
        "فشل تصدير ملف PDF. حاول مرة أخرى. • Failed to export PDF."
      );
    } finally {
      exportingPdfRef.current = false;
      setExportingPdf(false);
    }
  };

  return (
    <View style={styles.root}>
      <StatusBar
        barStyle={isPdfOverlayActive ? "light-content" : "dark-content"}
      />

      {/* ================================================================= */}
      {/* LAYER 0: 100% Full-Screen Clean #FAF8F5 Paper / Spatial Canvas    */}
      {/* ================================================================= */}
      <View style={styles.canvasFullScreen}>
        {result && currentStep ? (
          <SmartBoardCanvas
            key={
              isFreeMode
                ? `board-free-qa-${boardSessionNonce}`
                : `board-${result.page_number}-${boardSessionNonce}`
            }
            steps={steps}
            currentStepIndex={stepIndex}
            slideImageUri={result.slide_image_data_uri}
            slideAspectRatio={slideAspectRatio}
            stepProgress={stepProgress}
            currentTimeMs={status.currentTime * 1000}
            wordTimings={currentStepWordTimings}
            isPlaying={isPlaying || status.playing}
            replayToken={replayToken}
            handwrittenFontsReady={handwrittenFontsReady}
            topInset={topHudInset}
            bottomInset={bottomHudInset}
            annotationMode={annotationMode}
            annotationTool={annotationTool}
            studentStrokes={studentStrokes}
            onAddStudentStroke={handleAddStudentStroke}
            onAnnotationContextChange={handleAnnotationContextChange}
          />
        ) : (
          <Pressable
            style={styles.emptyCleanPaper}
            onPress={() => {
              Keyboard.dismiss();
              setOptionsMenuOpen(false);
              setPageWheelOpen(false);
              setImageSourceMenuOpen(false);
            }}
            accessibilityLabel="Open whiteboard paper canvas"
          />
        )}
      </View>

      {/* ================================================================= */}
      {/* LAYER 1: Decluttered 2-Pill Top Header (المكتبة | Options ▾)      */}
      {/* ================================================================= */}
      <View
        pointerEvents="box-none"
        style={[styles.topHudOuter, { top: insets.top + 10 }]}
      >
        <View
          pointerEvents="box-none"
          style={[styles.topHudRow, { maxWidth: hudMaxWidth }]}
        >
          {/* Top-Left: Single Sleek Library Pill */}
          <Pressable
            style={styles.headerPillBtn}
            onPress={handleOpenLibrary}
            accessibilityLabel="Open library of saved whiteboards and cloud PDFs"
          >
            <Text style={styles.headerPillIcon}>▤</Text>
            <Text style={styles.headerPillText}>المكتبة</Text>
          </Pressable>

          {/* Top-Right: Credits / Admin / BYOK / Pro Badge + Options ▾ Pill */}
          <View style={styles.topRightCluster}>
            <Pressable
              style={[
                styles.creditsBadgePill,
                isAdmin
                  ? styles.creditsBadgePillAdmin
                  : isByokActive
                    ? styles.creditsBadgePillByok
                    : userPlan === "pro"
                      ? styles.creditsBadgePillPro
                      : !authSession && styles.creditsBadgePillGuest,
              ]}
              onPress={() => {
                if (isAdmin || isByokActive || userPlan === "pro") {
                  handleOpenByokProModal();
                } else if (authSession) {
                  setPageWheelOpen(false);
                  setImageSourceMenuOpen(false);
                  setOptionsMenuOpen((v) => !v);
                } else {
                  handleOpenAuthModal(null, remainingCredits > 0);
                }
              }}
              accessibilityLabel={
                isAdmin
                  ? "Admin account with unlimited access, tap to view status"
                  : isByokActive
                    ? "Personal BYOK Gemini API key active, tap to manage"
                    : userPlan === "pro"
                      ? "Lawh Pro active, tap to manage subscription"
                      : authSession
                        ? `${remainingCredits} daily credits remaining`
                        : `Guest mode, ${remainingCredits} trial credits remaining, tap to sign in`
              }
            >
              <Text
                style={[
                  styles.creditsBadgeText,
                  isAdmin
                    ? styles.creditsBadgeTextAdmin
                    : isByokActive
                      ? styles.creditsBadgeTextByok
                      : userPlan === "pro"
                        ? styles.creditsBadgeTextPro
                        : !authSession && styles.creditsBadgeTextGuest,
                ]}
              >
                {isAdmin
                  ? "Admin • بلا حدود"
                  : isByokActive
                    ? "🔑 BYOK"
                    : userPlan === "pro"
                      ? "★ Pro"
                      : authSession
                        ? `⚡ ${remainingCredits}`
                        : `زائر • ${remainingCredits}⚡`}
              </Text>
            </Pressable>

            <Pressable
              style={[
                styles.headerPillBtn,
                optionsMenuOpen && styles.headerPillBtnActive,
              ]}
              onPress={() => {
                setPageWheelOpen(false);
                setImageSourceMenuOpen(false);
                setOptionsMenuOpen((v) => !v);
              }}
              accessibilityLabel="Open board options"
            >
              <Text style={styles.headerPillIcon}>☰</Text>
              <Text style={styles.headerPillText}>Options</Text>
              <Text style={styles.headerPillChevron}>
                {optionsMenuOpen ? "▴" : "▾"}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>

      {/* ================================================================= */}
      {/* LAYER 1B: Floating White Options Popover (Auto-Closes Outside)    */}
      {/* ================================================================= */}
      {optionsMenuOpen && (
        <View style={styles.popoverOverlayRoot} pointerEvents="box-none">
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setOptionsMenuOpen(false)}
            accessibilityLabel="Close options menu"
          />
          <View
            pointerEvents="box-none"
            style={[styles.optionsAnchorWrap, { top: insets.top + 54 }]}
          >
            <View style={styles.optionsPopoverCard}>
              {/* Account & Credits Header Section */}
              <View style={styles.accountPopoverBox}>
                {authSession ? (
                  <>
                    <View style={styles.accountInfoCol}>
                      <Text
                        style={styles.accountEmailText}
                        numberOfLines={1}
                        ellipsizeMode="middle"
                      >
                        {authSession.user.email ?? "Signed In"}
                      </Text>
                      <Text
                        style={[
                          styles.accountCreditsSub,
                          isAdmin && styles.accountCreditsSubAdmin,
                          !isAdmin &&
                            userPlan === "pro" &&
                            styles.accountCreditsSubPro,
                          !isAdmin &&
                            userPlan !== "pro" &&
                            isByokActive &&
                            styles.accountCreditsSubByok,
                        ]}
                      >
                        {accountStatusSubtitle}
                      </Text>
                    </View>
                    <Pressable
                      style={styles.signOutPillBtn}
                      onPress={() => void handleSignOut()}
                      accessibilityLabel="Sign out"
                    >
                      <Text style={styles.signOutPillText}>Sign Out</Text>
                    </Pressable>
                  </>
                ) : (
                  <>
                    <View style={styles.accountInfoCol}>
                      <Text style={styles.accountEmailText}>وضع الزائر • Guest</Text>
                      <Text
                        style={[
                          styles.accountCreditsSub,
                          isByokActive && styles.accountCreditsSubByok,
                        ]}
                      >
                        {accountStatusSubtitle}
                      </Text>
                    </View>
                    <Pressable
                      style={styles.signInPillBtn}
                      onPress={() =>
                        handleOpenAuthModal(
                          null,
                          remainingCredits > 0 || isByokActive
                        )
                      }
                      accessibilityLabel="Sign in or create account"
                    >
                      <Text style={styles.signInPillText}>Sign In</Text>
                    </Pressable>
                  </>
                )}
              </View>

              <View style={styles.optionsDivider} />

              {/* Stage 21: BYOK API Key & Lawh Pro Settings Entry */}
              <Pressable
                style={styles.byokOptionsRow}
                onPress={handleOpenByokProModal}
                accessibilityLabel="Open BYOK Gemini API key and Lawh Pro settings"
              >
                <Text style={styles.byokOptionsLabel} numberOfLines={2}>
                  🔑 مفتاح API & لَوح برو • BYOK / Pro
                </Text>
                <Text style={styles.byokOptionsChevron}>›</Text>
              </Pressable>

              {/* Stage 23: Interactive "Test Me" Quiz Mode Entry */}
              <Pressable
                style={[
                  styles.quizOptionsRow,
                  (!result || !currentStep || isBusy || quizLoading) &&
                    styles.quizOptionsRowDisabled,
                ]}
                onPress={() => void handleStartQuiz(3)}
                disabled={!result || !currentStep || isBusy || quizLoading}
                accessibilityLabel="Start interactive Test Me quiz"
              >
                <View style={styles.quizOptionsTextCol}>
                  <Text
                    style={[
                      styles.quizOptionsLabel,
                      (!result || !currentStep) &&
                        styles.quizOptionsLabelDisabled,
                    ]}
                    numberOfLines={1}
                  >
                    🧠 اختبرني • Test Me
                  </Text>
                  {!result && (
                    <Text style={styles.quizOptionsHint} numberOfLines={1}>
                      اشرح شريحة أو اسأل سؤالاً أولاً
                    </Text>
                  )}
                </View>
                <Text
                  style={[
                    styles.quizOptionsChevron,
                    (!result || !currentStep) &&
                      styles.quizOptionsLabelDisabled,
                  ]}
                >
                  ›
                </Text>
              </Pressable>

              {/* Stage 24: Export & Share Whiteboard Study Sheet PDF */}
              <Pressable
                style={[
                  styles.exportOptionsRow,
                  (!result || !result.plan?.steps?.length || exportingPdf) &&
                    styles.quizOptionsRowDisabled,
                ]}
                onPress={() => void handleExportPdf()}
                disabled={!result || !result.plan?.steps?.length || exportingPdf}
                accessibilityLabel="Export whiteboard study sheet as PDF"
              >
                <View style={styles.quizOptionsTextCol}>
                  <Text
                    style={[
                      styles.exportOptionsLabel,
                      (!result || !result.plan?.steps?.length) &&
                        styles.quizOptionsLabelDisabled,
                    ]}
                    numberOfLines={1}
                  >
                    {exportingPdf
                      ? "جاري تجهيز ملف PDF..."
                      : "📄 تصدير PDF • Export PDF"}
                  </Text>
                  {!result && (
                    <Text style={styles.quizOptionsHint} numberOfLines={1}>
                      اشرح شريحة أو اسأل سؤالاً أولاً
                    </Text>
                  )}
                </View>
                {exportingPdf ? (
                  <ActivityIndicator size="small" color="#2563EB" />
                ) : (
                  <Text
                    style={[
                      styles.exportOptionsChevron,
                      (!result || !result.plan?.steps?.length) &&
                        styles.quizOptionsLabelDisabled,
                    ]}
                  >
                    ›
                  </Text>
                )}
              </Pressable>

              <View style={styles.optionsDivider} />

              {/* Row 1: Board Mode (AUTO | WB | PDF, locked to WB when no PDF loaded) */}
              <View style={styles.optionsRow}>
                <View style={styles.optionsLabelCol}>
                  <Text style={styles.optionsRowLabel}>Board Mode</Text>
                  {isBoardModeLocked && (
                    <Text style={styles.optionsSubHint}>WB locked (No PDF)</Text>
                  )}
                </View>
                <View style={styles.modeSegmentWrap}>
                  {BOARD_MODE_CYCLE.map((mode) => {
                    const effectiveSelected = isBoardModeLocked
                      ? mode === "whiteboard"
                      : boardMode === mode;
                    const disabled = isBoardModeLocked && mode !== "whiteboard";
                    return (
                      <Pressable
                        key={mode}
                        style={[
                          styles.modeSegmentBtn,
                          effectiveSelected && styles.modeSegmentBtnActive,
                          disabled && styles.modeSegmentBtnDisabled,
                        ]}
                        onPress={() => handleSelectBoardMode(mode)}
                        disabled={disabled}
                      >
                        <Text
                          style={[
                            styles.modeSegmentText,
                            effectiveSelected && styles.modeSegmentTextActive,
                            disabled && styles.modeSegmentTextDisabled,
                          ]}
                        >
                          {BOARD_MODE_SHORT_LABELS[mode]}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              {/* Row 2: Captions (CC) Toggle Switch */}
              <View style={styles.optionsRow}>
                <Text style={styles.optionsRowLabel}>Captions (CC)</Text>
                <Switch
                  value={showCaptions}
                  onValueChange={setShowCaptions}
                  trackColor={{ false: "#E2E8F0", true: "#93C5FD" }}
                  thumbColor={showCaptions ? "#2563EB" : "#FFFFFF"}
                  ios_backgroundColor="#E2E8F0"
                />
              </View>

              {/* Thin Divider + Row 3: Clear Board Action */}
              <View style={styles.optionsDivider} />
              <Pressable
                style={styles.clearBoardRow}
                onPress={handleClearBoard}
                accessibilityLabel="Clear whiteboard"
              >
                <Text style={styles.clearBoardIcon}>⌫</Text>
                <Text style={styles.clearBoardText}>Clear Board</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {/* Dismissible Floating Error Toast */}
      {error && (
        <View
          pointerEvents="box-none"
          style={[styles.floatingErrorWrap, { top: insets.top + 56 }]}
        >
          <Pressable
            style={[styles.floatingErrorToast, { maxWidth: hudMaxWidth }]}
            onPress={() => setError(null)}
          >
            <Text style={styles.floatingErrorText} numberOfLines={3}>
              {error}
            </Text>
            <Text style={styles.floatingErrorDismiss}>✕</Text>
          </Pressable>
        </View>
      )}

      {/* Stage 24: Dismissible Floating Export Confirmation Toast */}
      {!error && exportNotice && (
        <View
          pointerEvents="box-none"
          style={[styles.floatingErrorWrap, { top: insets.top + 56 }]}
        >
          <Pressable
            style={[styles.floatingNoticeToast, { maxWidth: hudMaxWidth }]}
            onPress={() => setExportNotice(null)}
          >
            <Text style={styles.floatingNoticeText} numberOfLines={2}>
              {exportNotice}
            </Text>
            <Text style={styles.floatingNoticeDismiss}>✕</Text>
          </Pressable>
        </View>
      )}

      {/* ================================================================= */}
      {/* LAYER 2: Unified Bottom Stack (Captions, Slim Player, PDF Chip,   */}
      {/*          & Unified Bottom Chat Dock with + and Smart Glowing ↑)   */}
      {/* ================================================================= */}
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        pointerEvents="box-none"
        style={[styles.bottomStackOuter, { bottom: insets.bottom + 10 }]}
      >
        <View
          pointerEvents="box-none"
          style={[styles.bottomStackInner, { maxWidth: hudMaxWidth }]}
        >
          {/* 2A. Compact Arabic Captions Strip (Only when active & CC enabled) */}
          {result && currentStep && showCaptions && (
            <View style={styles.captionStripCard}>
              <ScrollView
                style={styles.captionScroll}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
              >
                <Text style={styles.captionSpeechAr}>
                  {formatBidiArabicCaption(currentStep.speech_ar)}
                </Text>

                {isLastStep && !!result.plan.quiz_question_ar && (
                  <View style={styles.captionQuizRow}>
                    <Text style={styles.captionQuizText}>
                      سؤال تطبيقي:{" "}
                      {formatBidiArabicCaption(result.plan.quiz_question_ar)}
                    </Text>
                  </View>
                )}
              </ScrollView>
            </View>
          )}

          {/* 2B. Slim Light Playback / Status Strip (Only while loading, exporting PDF, or lecture active) */}
          {isBusy || exportingPdf ? (
            <View style={styles.slimStatusPill}>
              <ActivityIndicator size="small" color="#2563EB" />
              <Text style={styles.slimStatusText} numberOfLines={1}>
                {exportingPdf
                  ? "جاري تجهيز ملف PDF... • Generating study sheet PDF..."
                  : visionLoading
                    ? "جاري قراءة الصورة وشرحها... • Analyzing photo..."
                    : askLoading
                      ? "Answering & voicing follow-up..."
                      : hasAttachedPdf
                        ? `Analyzing & voicing page ${selectedPage}...`
                        : freeSearchEnabled
                          ? "Researching & voicing explanation..."
                          : "Thinking & voicing explanation..."}
              </Text>
            </View>
          ) : result && currentStep ? (
            <View style={styles.slimPlayerPill}>
              <Pressable
                style={[styles.playerJumpBtn, !canGoPrev && styles.dockDisabled]}
                onPress={() => canGoPrev && handleSelectStep(stepIndex - 1)}
                disabled={!canGoPrev}
                accessibilityLabel="Previous step"
              >
                <Text style={styles.playerJumpText}>‹</Text>
              </Pressable>

              <Pressable
                style={[
                  styles.playerPlayBtn,
                  !currentStepAudioUri && styles.dockDisabled,
                ]}
                onPress={handleTogglePlayPause}
                disabled={!currentStepAudioUri}
                accessibilityLabel={
                  isPlaying || status.playing ? "Pause lecture" : "Play lecture"
                }
              >
                <Text style={styles.playerPlayText}>
                  {isPlaying || status.playing ? "⏸" : "▶"}
                </Text>
              </Pressable>

              <Pressable
                style={styles.playerReplayBtn}
                onPress={handleReplayStep}
                accessibilityLabel="Replay current step"
              >
                <Text style={styles.playerReplayText}>↺</Text>
              </Pressable>

              {/* Continuous Lecture Progress Bar */}
              <View style={styles.playerProgressWrap}>
                <View style={styles.playerProgressTrack}>
                  <View
                    style={[
                      styles.playerProgressFill,
                      { width: `${(overallProgress * 100).toFixed(2)}%` },
                    ]}
                  />
                  {steps.length > 1 &&
                    steps.slice(1).map((step, boundaryIdx) => {
                      const ratio = (boundaryIdx + 1) / steps.length;
                      const isPassed = overallProgress >= ratio;
                      return (
                        <View
                          key={`tick-${step.step_id}-${boundaryIdx}`}
                          pointerEvents="none"
                          style={[
                            styles.playerProgressTick,
                            isPassed && styles.playerProgressTickPassed,
                            { left: `${(ratio * 100).toFixed(2)}%` },
                          ]}
                        />
                      );
                    })}
                </View>
                <Text style={styles.playerMicroLabel} numberOfLines={1}>
                  {isTablet
                    ? `${Math.round(overallProgress * 100)}% • ${stepIndex + 1}/${steps.length}`
                    : `${stepIndex + 1}/${steps.length}`}
                </Text>
              </View>

              <Pressable
                style={[styles.playerJumpBtn, !canGoNext && styles.dockDisabled]}
                onPress={() => canGoNext && handleSelectStep(stepIndex + 1)}
                disabled={!canGoNext}
                accessibilityLabel="Next step"
              >
                <Text style={styles.playerJumpText}>›</Text>
              </Pressable>

              <Pressable
                style={styles.playerSpeedBtn}
                onPress={handleCycleSpeed}
              >
                <Text style={styles.playerSpeedText}>
                  {playbackSpeed.toFixed(playbackSpeed === 1.25 ? 2 : 1)}x
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* 2C. Dynamic Real PDF Filename Chip & Real Page Counter Pill (Only when PDF/lecture loaded) */}
          {hasAttachedPdf && (
            <View style={styles.pdfAttachmentRow}>
              <View style={styles.pdfFileChip}>
                <View style={styles.pdfBadgeIcon}>
                  <Text style={styles.pdfBadgeIconText}>PDF</Text>
                </View>
                <Text
                  style={styles.pdfFileNameText}
                  numberOfLines={1}
                  ellipsizeMode="middle"
                >
                  {attachedPdfName}
                </Text>
                <Pressable
                  style={styles.pdfDetachBtn}
                  onPress={handleDetachPdf}
                  disabled={isBusy}
                  hitSlop={6}
                  accessibilityLabel="Detach PDF and return to Free Q&A mode"
                >
                  <Text style={styles.pdfDetachBtnText}>×</Text>
                </Pressable>
              </View>

              <Pressable
                style={[
                  styles.pageCounterPill,
                  pageWheelOpen && styles.pageCounterPillActive,
                ]}
                onPress={() => {
                  Keyboard.dismiss();
                  setOptionsMenuOpen(false);
                  setPageWheelOpen((v) => !v);
                }}
                disabled={isBusy}
                accessibilityLabel="Open circular page wheel picker"
              >
                <Text style={styles.pageCounterText}>
                  P. {selectedPage} / {totalPages ?? effectiveTotalPages}
                </Text>
                <Text style={styles.pageCounterChevron}>
                  {pageWheelOpen ? "▴" : "▾"}
                </Text>
              </Pressable>
            </View>
          )}

          {/* 2C-2. Floating Camera / Photo Library Chooser Popover (Stage 20 Vision OCR) */}
          {imageSourceMenuOpen && (
            <View style={styles.imageSourcePopover}>
              <Pressable
                style={styles.imageSourceBtn}
                onPress={() => void handlePickImage("camera")}
                accessibilityLabel="Take photo with camera"
              >
                <Text style={styles.imageSourceBtnIcon}>📷</Text>
                <Text style={styles.imageSourceBtnText}>
                  التقاط صورة • Take Photo
                </Text>
              </Pressable>

              <View style={styles.imageSourceDivider} />

              <Pressable
                style={styles.imageSourceBtn}
                onPress={() => void handlePickImage("library")}
                accessibilityLabel="Choose photo from library"
              >
                <Text style={styles.imageSourceBtnIcon}>🖼</Text>
                <Text style={styles.imageSourceBtnText}>
                  معرض الصور • Photo Library
                </Text>
              </Pressable>
            </View>
          )}

          {/* 2C-3. Staged Vision OCR Photo Preview Chip */}
          {pickedImage && (
            <View style={styles.imagePreviewChip}>
              <Image
                source={{ uri: pickedImage.uri }}
                style={styles.imagePreviewThumb}
                resizeMode="cover"
              />
              <Text style={styles.imagePreviewLabel} numberOfLines={1}>
                صورة جاهزة للشرح • Photo ready
              </Text>
              <Pressable
                style={styles.imagePreviewClearBtn}
                onPress={() => setPickedImage(null)}
                disabled={isBusy}
                hitSlop={6}
                accessibilityLabel="Remove staged photo"
              >
                <Text style={styles.imagePreviewClearText}>×</Text>
              </Pressable>
            </View>
          )}

          {/* 2C-4. Stage 22 Attached Student Annotation / Highlight Focus Chip */}
          {hasAttachedAnnotation && (
            <View style={styles.annotationFocusChip}>
              <View style={styles.annotationFocusBadge}>
                <Text style={styles.annotationFocusBadgeIcon}>🎯</Text>
              </View>
              <Text
                style={styles.annotationFocusLabel}
                numberOfLines={1}
                ellipsizeMode="tail"
              >
                {`تحديد مرفق • Highlight attached — ${annotationPreviewText}`}
              </Text>
              <Pressable
                style={styles.annotationFocusClearBtn}
                onPress={handleClearStudentAnnotations}
                disabled={isBusy}
                hitSlop={6}
                accessibilityLabel="Clear attached highlight"
              >
                <Text style={styles.annotationFocusClearText}>×</Text>
              </Pressable>
            </View>
          )}

          {/* 2D. Unified Bottom Chat Dock (🌐 + اسأل أي سؤال + 📷 + Circular + + Smart Glowing ↑) */}
          <View style={styles.unifiedChatPill}>
            <Pressable
              style={[
                styles.webToggleBtn,
                freeSearchEnabled && styles.webToggleBtnActive,
              ]}
              onPress={() => setFreeSearchEnabled((v) => !v)}
              disabled={isBusy}
              accessibilityLabel="Toggle web search sources"
            >
              <Text
                style={[
                  styles.webToggleIcon,
                  freeSearchEnabled && styles.webToggleIconActive,
                ]}
              >
                🌐
              </Text>
            </Pressable>

            <TextInput
              value={chatInput}
              onChangeText={setChatInput}
              placeholder={
                pickedImage
                  ? "أضف سؤالاً للصورة (اختياري)..."
                  : hasAttachedAnnotation
                    ? "اسأل عن الجزء المحدد (أو اضغط إرسال)..."
                    : "اسأل أي سؤال"
              }
              placeholderTextColor="#94A3B8"
              style={styles.unifiedChatInput}
              returnKeyType="send"
              editable={!isBusy}
              onSubmitEditing={() => void handleUnifiedSend()}
            />

            {/* Side-by-side 📷 (Camera/Gallery OCR), + (PDF Upload), & Smart Glowing ↑ (Send) */}
            <View style={styles.dockRightActions}>
              <Pressable
                style={[
                  styles.dockCameraBtn,
                  (imageSourceMenuOpen || Boolean(pickedImage)) &&
                    styles.dockCameraBtnActive,
                  isBusy && styles.dockDisabled,
                ]}
                onPress={() => {
                  Keyboard.dismiss();
                  setOptionsMenuOpen(false);
                  setPageWheelOpen(false);
                  setImageSourceMenuOpen((v) => !v);
                }}
                disabled={isBusy}
                accessibilityLabel="Capture or choose problem photo"
              >
                <Text style={styles.dockCameraBtnText}>📷</Text>
              </Pressable>

              <Pressable
                style={[styles.dockPlusBtn, isBusy && styles.dockDisabled]}
                onPress={() => void handlePickPdf()}
                disabled={isBusy}
                accessibilityLabel="Attach lecture PDF"
              >
                <Text style={styles.dockPlusBtnText}>+</Text>
              </Pressable>

              <Pressable
                style={[
                  styles.dockSendBtn,
                  canSend ? styles.dockSendBtnActive : styles.dockSendBtnDimmed,
                ]}
                onPress={() => void handleUnifiedSend()}
                disabled={!canSend}
                accessibilityLabel={
                  pickedImage
                    ? "Explain photo on whiteboard"
                    : hasAttachedAnnotation && !chatInput.trim()
                      ? "Explain highlighted region"
                      : hasAttachedPdf && !chatInput.trim()
                        ? `Explain page ${selectedPage}`
                        : "Send question"
                }
              >
                {isBusy ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Text style={styles.dockSendBtnText}>↑</Text>
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>

      {/* ================================================================= */}
      {/* LAYER 2B: Stage 22 Floating Student Pointer & Annotation Toolbar  */}
      {/* ================================================================= */}
      {result && currentStep && (
        <StudentAnnotationToolbar
          annotationMode={annotationMode}
          tool={annotationTool}
          strokeCount={studentStrokes.length}
          bottomOffset={annotationToolbarBottomOffset}
          disabled={isBusy}
          onToggleAnnotationMode={handleToggleAnnotationMode}
          onSelectTool={setAnnotationTool}
          onUndo={handleUndoStudentStroke}
          onClear={handleClearStudentAnnotations}
          onDone={() => setAnnotationMode(false)}
        />
      )}

      {/* ================================================================= */}
      {/* LAYER 2C: Stage 23 Floating "اختبرني" Quick Quiz Pill             */}
      {/* ================================================================= */}
      {result && currentStep && !annotationMode && !isBusy && (
        <View
          style={[
            styles.floatingQuizAnchor,
            { bottom: annotationToolbarBottomOffset },
          ]}
          pointerEvents="box-none"
        >
          <Pressable
            onPress={() => void handleStartQuiz(3)}
            disabled={quizLoading}
            accessibilityRole="button"
            accessibilityLabel="اختبرني في محتوى السبورة • Test Me"
            hitSlop={4}
            style={({ pressed }) => [
              styles.floatingQuizPill,
              pressed && !quizLoading && styles.floatingQuizPillPressed,
              quizLoading && styles.dockDisabled,
            ]}
          >
            <Text style={styles.floatingQuizIcon}>🧠</Text>
            <Text style={styles.floatingQuizLabel}>اختبرني</Text>
          </Pressable>
        </View>
      )}

      {/* ================================================================= */}
      {/* LAYER 3: Floating 3D Cylindrical Circular Gear Page Wheel Picker  */}
      {/* ================================================================= */}
      <CircularWheelPagePicker
        visible={pageWheelOpen && hasAttachedPdf}
        totalPages={effectiveTotalPages}
        selectedPage={selectedPage}
        bottomOffset={insets.bottom + 114}
        onChangePage={(page) => setSelectedPage(page)}
        onClose={() => setPageWheelOpen(false)}
      />

      {/* ================================================================= */}
      {/* LAYER 4: Supabase Auth & Guest Trial Modal (Warm Paper #FAF8F5)   */}
      {/* ================================================================= */}
      <AuthModal
        visible={authModalVisible}
        promptReason={authPromptReason}
        guestCreditsRemaining={authSession ? MAX_GUEST_CREDITS : remainingCredits}
        canDismiss={authCanDismiss}
        onContinueAsGuest={() => {
          setAuthPromptReason(null);
          setAuthModalVisible(false);
        }}
        onAuthSuccess={() => {
          setAuthPromptReason(null);
          setAuthModalVisible(false);
        }}
        onClose={() => setAuthModalVisible(false)}
      />

      {/* ================================================================= */}
      {/* LAYER 5: Stage 20 Cloud Library & Saved Whiteboards Modal         */}
      {/* ================================================================= */}
      <LibraryModal
        visible={libraryModalVisible}
        isAuthenticated={Boolean(authSession)}
        supabaseConfigured={supabaseConfigured}
        loading={libraryLoading}
        uploadingPdf={uploadingPdfToLibrary}
        error={libraryError}
        sessions={savedSessions}
        lectures={recentLectures}
        activeSessionId={activeSessionId}
        activeLectureId={activeLectureMeta?.id ?? null}
        onClose={() => setLibraryModalVisible(false)}
        onRefresh={() => void fetchLibraryData()}
        onSignInPress={() => {
          setLibraryModalVisible(false);
          handleOpenAuthModal(null, true);
        }}
        onSelectSession={(session) => void handleSelectSession(session)}
        onDeleteSession={(sessionId) => void handleDeleteSession(sessionId)}
        onSelectCachedPage={(lecture, cachedPage) =>
          void handleSelectCachedPage(lecture, cachedPage)
        }
        onOpenCloudLecture={handleOpenCloudLecture}
        onDeleteLecture={(lectureId) => void handleDeleteLecture(lectureId)}
        onUploadPdfToLibrary={() => void handleUploadPdfToLibrary()}
      />

      {/* ================================================================= */}
      {/* LAYER 6: Stage 21 BYOK Gemini Key & Lawh Pro Redemption Modal     */}
      {/* ================================================================= */}
      <ByokProModal
        visible={byokProModalVisible}
        isAuthenticated={Boolean(authSession)}
        isAdmin={isAdmin}
        userEmail={authSession?.user?.email ?? null}
        userPlan={userPlan}
        proExpiresAt={proExpiresAt}
        remainingCredits={remainingCredits}
        maxCredits={maxCredits}
        byokApiKey={byokApiKey}
        byokEnabled={byokEnabled}
        onClose={() => setByokProModalVisible(false)}
        onSignInPress={() => {
          setByokProModalVisible(false);
          handleOpenAuthModal(null, true);
        }}
        onSaveByokKey={handleSaveByokKey}
        onToggleByokEnabled={handleToggleByokEnabled}
        onClearByokKey={handleClearByokKey}
        onRedeemCode={handleRedeemCode}
      />

      {/* ================================================================= */}
      {/* LAYER 7: Stage 23 Interactive "Test Me" Quiz Modal                */}
      {/* ================================================================= */}
      <QuizModal
        visible={quizModalVisible}
        loading={quizLoading}
        error={quizError}
        quiz={quizPlan}
        onClose={handleCloseQuizModal}
        onRetry={() => void handleStartQuiz(3)}
        onStartNewQuiz={() => void handleStartQuiz(3)}
        onExplainOnWhiteboard={handleExplainQuizQuestionOnBoard}
      />
    </View>
  );
}

export default function App() {
  return (
    <GestureHandlerRootView style={styles.gestureRoot}>
      <SafeAreaProvider>
        <TutorWorkspace />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  gestureRoot: {
    flex: 1,
  },
  root: {
    flex: 1,
    backgroundColor: "#FAF8F5",
  },
  canvasFullScreen: {
    flex: 1,
  },
  emptyCleanPaper: {
    flex: 1,
    backgroundColor: "#FAF8F5",
  },

  // Stage 16 Decluttered 2-Pill Top Header
  topHudOuter: {
    position: "absolute",
    left: 14,
    right: 14,
    zIndex: 30,
    alignItems: "center",
  },
  topHudRow: {
    width: "100%",
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  topRightCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  creditsBadgePill: {
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 7,
    shadowColor: "#0F172A",
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  creditsBadgePillGuest: {
    backgroundColor: "#FFFBEB",
    borderColor: "#FDE68A",
  },
  creditsBadgePillAdmin: {
    backgroundColor: "#312E81",
    borderColor: "#F59E0B",
  },
  creditsBadgePillByok: {
    backgroundColor: "#ECFDF5",
    borderColor: "#6EE7B7",
  },
  creditsBadgePillPro: {
    backgroundColor: "#EFF6FF",
    borderColor: "#F59E0B",
  },
  creditsBadgeText: {
    fontSize: 12,
    fontWeight: "800",
    color: "#1D4ED8",
    includeFontPadding: false,
  },
  creditsBadgeTextGuest: {
    color: "#B45309",
  },
  creditsBadgeTextAdmin: {
    color: "#FEF3C7",
  },
  creditsBadgeTextByok: {
    color: "#047857",
  },
  creditsBadgeTextPro: {
    color: "#1D4ED8",
  },
  accountPopoverBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  accountInfoCol: {
    flex: 1,
    gap: 2,
  },
  accountEmailText: {
    fontSize: 12.5,
    fontWeight: "800",
    color: "#0F172A",
    includeFontPadding: false,
  },
  accountCreditsSub: {
    fontSize: 11,
    fontWeight: "600",
    color: "#2563EB",
    includeFontPadding: false,
  },
  accountCreditsSubAdmin: {
    color: "#4338CA",
    fontWeight: "800",
  },
  accountCreditsSubPro: {
    color: "#B45309",
    fontWeight: "800",
  },
  accountCreditsSubByok: {
    color: "#047857",
    fontWeight: "700",
  },
  byokOptionsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    backgroundColor: "#F8FAFC",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 11,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  byokOptionsLabel: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: "700",
    color: "#1E293B",
    includeFontPadding: false,
  },
  byokOptionsChevron: {
    fontSize: 18,
    fontWeight: "700",
    color: "#64748B",
    marginTop: -1,
    includeFontPadding: false,
  },
  quizOptionsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 11,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  quizOptionsRowDisabled: {
    backgroundColor: "#F8FAFC",
    borderColor: "#E2E8F0",
    opacity: 0.65,
  },
  quizOptionsTextCol: {
    flex: 1,
    gap: 2,
  },
  quizOptionsLabel: {
    fontSize: 12.5,
    lineHeight: 19,
    fontWeight: "800",
    color: "#1D4ED8",
    includeFontPadding: false,
  },
  quizOptionsLabelDisabled: {
    color: "#64748B",
  },
  quizOptionsHint: {
    fontSize: 10.5,
    lineHeight: 16,
    fontWeight: "600",
    color: "#64748B",
    includeFontPadding: false,
  },
  quizOptionsChevron: {
    fontSize: 18,
    fontWeight: "700",
    color: "#2563EB",
    marginTop: -1,
    includeFontPadding: false,
  },
  exportOptionsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    backgroundColor: "#F0FDF4",
    borderWidth: 1,
    borderColor: "#BBF7D0",
    borderRadius: 11,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  exportOptionsLabel: {
    fontSize: 12.5,
    lineHeight: 19,
    fontWeight: "800",
    color: "#047857",
    includeFontPadding: false,
  },
  exportOptionsChevron: {
    fontSize: 18,
    fontWeight: "700",
    color: "#059669",
    marginTop: -1,
    includeFontPadding: false,
  },
  signInPillBtn: {
    backgroundColor: "#2563EB",
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  signInPillText: {
    fontSize: 11.5,
    fontWeight: "800",
    color: "#FFFFFF",
    includeFontPadding: false,
  },
  signOutPillBtn: {
    backgroundColor: "#F1F5F9",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  signOutPillText: {
    fontSize: 11,
    fontWeight: "700",
    color: "#475569",
    includeFontPadding: false,
  },
  headerPillBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderColor: "#E7E2D9",
    borderRadius: 999,
    paddingHorizontal: 13,
    paddingVertical: 8,
    shadowColor: "#0F172A",
    shadowOpacity: 0.08,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  headerPillBtnActive: {
    borderColor: "#BFDBFE",
    backgroundColor: "#EFF6FF",
  },
  headerPillIcon: {
    fontSize: 13,
    color: "#334155",
    includeFontPadding: false,
  },
  headerPillText: {
    fontSize: 13,
    fontWeight: "700",
    color: "#0F172A",
    includeFontPadding: false,
  },
  headerPillChevron: {
    fontSize: 11,
    color: "#64748B",
    marginLeft: -2,
    includeFontPadding: false,
  },

  // Floating Options Popover Card
  popoverOverlayRoot: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 42,
  },
  optionsAnchorWrap: {
    position: "absolute",
    right: 14,
    alignItems: "flex-end",
  },
  optionsPopoverCard: {
    width: 264,
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#E2E8F0",
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 12,
    shadowColor: "#0F172A",
    shadowOpacity: 0.14,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 10,
  },
  optionsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  optionsLabelCol: {
    flex: 1,
    gap: 2,
  },
  optionsRowLabel: {
    fontSize: 13.5,
    fontWeight: "700",
    color: "#0F172A",
    includeFontPadding: false,
  },
  optionsSubHint: {
    fontSize: 10,
    fontWeight: "600",
    color: "#64748B",
    includeFontPadding: false,
  },
  modeSegmentWrap: {
    flexDirection: "row",
    backgroundColor: "#F1F5F9",
    borderRadius: 10,
    padding: 3,
    gap: 2,
  },
  modeSegmentBtn: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 7,
  },
  modeSegmentBtnActive: {
    backgroundColor: "#2563EB",
  },
  modeSegmentBtnDisabled: {
    opacity: 0.35,
  },
  modeSegmentText: {
    fontSize: 11,
    fontWeight: "800",
    color: "#475569",
    includeFontPadding: false,
  },
  modeSegmentTextActive: {
    color: "#FFFFFF",
  },
  modeSegmentTextDisabled: {
    color: "#94A3B8",
  },
  optionsDivider: {
    height: 1,
    backgroundColor: "#E2E8F0",
  },
  clearBoardRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 2,
  },
  clearBoardIcon: {
    fontSize: 15,
    color: "#DC2626",
    includeFontPadding: false,
  },
  clearBoardText: {
    fontSize: 13.5,
    fontWeight: "700",
    color: "#DC2626",
    includeFontPadding: false,
  },

  // Floating Error Toast
  floatingErrorWrap: {
    position: "absolute",
    left: 16,
    right: 16,
    zIndex: 35,
    alignItems: "center",
  },
  floatingErrorToast: {
    width: "100%",
    alignSelf: "center",
    backgroundColor: "#FEF2F2",
    borderWidth: 1,
    borderColor: "#FCA5A5",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    shadowColor: "#991B1B",
    shadowOpacity: 0.12,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 5,
  },
  floatingErrorText: {
    flex: 1,
    color: "#B91C1C",
    fontSize: 12,
    fontWeight: "600",
    includeFontPadding: false,
  },
  floatingErrorDismiss: {
    color: "#991B1B",
    fontSize: 13,
    fontWeight: "800",
    paddingHorizontal: 4,
    includeFontPadding: false,
  },
  floatingNoticeToast: {
    width: "100%",
    alignSelf: "center",
    backgroundColor: "#ECFDF5",
    borderWidth: 1,
    borderColor: "#6EE7B7",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    shadowColor: "#065F46",
    shadowOpacity: 0.12,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 5,
  },
  floatingNoticeText: {
    flex: 1,
    color: "#047857",
    fontSize: 12,
    fontWeight: "700",
    includeFontPadding: false,
  },
  floatingNoticeDismiss: {
    color: "#065F46",
    fontSize: 13,
    fontWeight: "800",
    paddingHorizontal: 4,
    includeFontPadding: false,
  },

  // Stage 16 Unified Bottom Stack
  bottomStackOuter: {
    position: "absolute",
    left: 14,
    right: 14,
    zIndex: 30,
    alignItems: "center",
  },
  bottomStackInner: {
    width: "100%",
    alignSelf: "center",
    gap: 8,
  },
  captionStripCard: {
    width: "100%",
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderColor: "#E7E2D9",
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 9,
    maxHeight: 92,
    shadowColor: "#0F172A",
    shadowOpacity: 0.08,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  captionScroll: {
    maxHeight: 74,
  },
  captionSpeechAr: {
    fontSize: 13.5,
    lineHeight: 20,
    color: "#0F172A",
    fontWeight: "600",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },
  captionQuizRow: {
    marginTop: 5,
    paddingTop: 5,
    borderTopWidth: 1,
    borderTopColor: "#DCFCE7",
  },
  captionQuizText: {
    fontSize: 12.5,
    color: "#166534",
    fontWeight: "700",
    textAlign: "right",
    writingDirection: "rtl",
    includeFontPadding: false,
  },

  // Slim Light Playback & Status Pills (Replaces Dark Bottom Bar)
  slimStatusPill: {
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderColor: "#DBEAFE",
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
    shadowColor: "#0F172A",
    shadowOpacity: 0.08,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  slimStatusText: {
    fontSize: 12.5,
    fontWeight: "600",
    color: "#1E293B",
    includeFontPadding: false,
  },
  slimPlayerPill: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.94)",
    borderWidth: 1,
    borderColor: "#E7E2D9",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 6,
    shadowColor: "#0F172A",
    shadowOpacity: 0.07,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 3,
  },
  playerJumpBtn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#F1F5F9",
  },
  playerJumpText: {
    color: "#334155",
    fontSize: 16,
    fontWeight: "700",
    marginTop: -1,
    includeFontPadding: false,
  },
  playerPlayBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: "#2563EB",
    alignItems: "center",
    justifyContent: "center",
  },
  playerPlayText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "700",
    includeFontPadding: false,
  },
  playerReplayBtn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#F1F5F9",
  },
  playerReplayText: {
    color: "#334155",
    fontSize: 13,
    fontWeight: "700",
    includeFontPadding: false,
  },
  playerProgressWrap: {
    flex: 1,
    minWidth: 56,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 4,
    gap: 2,
  },
  playerProgressTrack: {
    width: "100%",
    height: 5,
    borderRadius: 999,
    backgroundColor: "#E2E8F0",
    overflow: "hidden",
    justifyContent: "center",
    position: "relative",
  },
  playerProgressFill: {
    height: "100%",
    borderRadius: 999,
    backgroundColor: "#2563EB",
  },
  playerProgressTick: {
    position: "absolute",
    top: 1.25,
    width: 2.5,
    height: 2.5,
    borderRadius: 1.25,
    marginLeft: -1.25,
    backgroundColor: "rgba(100, 116, 139, 0.35)",
  },
  playerProgressTickPassed: {
    backgroundColor: "rgba(255, 255, 255, 0.85)",
  },
  playerMicroLabel: {
    color: "#64748B",
    fontSize: 9.5,
    fontWeight: "700",
    includeFontPadding: false,
  },
  playerSpeedBtn: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: "#EFF6FF",
  },
  playerSpeedText: {
    color: "#1D4ED8",
    fontSize: 11,
    fontWeight: "800",
    includeFontPadding: false,
  },

  // Dynamic Real PDF Filename Chip & Page Counter Pill
  pdfAttachmentRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pdfFileChip: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 999,
    paddingLeft: 8,
    paddingRight: 8,
    paddingVertical: 6,
    shadowColor: "#0F172A",
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  pdfBadgeIcon: {
    backgroundColor: "#FEE2E2",
    borderRadius: 6,
    paddingHorizontal: 5,
    paddingVertical: 2,
  },
  pdfBadgeIconText: {
    fontSize: 9,
    fontWeight: "900",
    color: "#DC2626",
    letterSpacing: 0.4,
    includeFontPadding: false,
  },
  pdfFileNameText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: "700",
    color: "#0F172A",
    includeFontPadding: false,
  },
  pdfDetachBtn: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: "#F1F5F9",
    alignItems: "center",
    justifyContent: "center",
  },
  pdfDetachBtnText: {
    fontSize: 14,
    fontWeight: "800",
    color: "#64748B",
    marginTop: -1,
    includeFontPadding: false,
  },
  pageCounterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
    shadowColor: "#0F172A",
    shadowOpacity: 0.07,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  pageCounterPillActive: {
    backgroundColor: "#EFF6FF",
    borderColor: "#2563EB",
  },
  pageCounterText: {
    fontSize: 12.5,
    fontWeight: "800",
    color: "#1D4ED8",
    includeFontPadding: false,
  },
  pageCounterChevron: {
    fontSize: 10.5,
    color: "#2563EB",
    includeFontPadding: false,
  },

  // Unified Bottom Chat Dock
  unifiedChatPill: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.98)",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 999,
    paddingLeft: 8,
    paddingRight: 7,
    paddingVertical: 6,
    gap: 7,
    shadowColor: "#0F172A",
    shadowOpacity: 0.12,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 5 },
    elevation: 6,
  },
  unifiedChatInput: {
    flex: 1,
    fontSize: 14.5,
    color: "#0F172A",
    paddingVertical: 6,
    paddingHorizontal: 4,
    textAlign: "right",
    includeFontPadding: false,
  },
  webToggleBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#F1F5F9",
    alignItems: "center",
    justifyContent: "center",
  },
  webToggleBtnActive: {
    backgroundColor: "#CCFBF1",
    borderWidth: 1,
    borderColor: "#5EEAD4",
  },
  webToggleIcon: {
    fontSize: 15,
    opacity: 0.45,
    includeFontPadding: false,
  },
  webToggleIconActive: {
    opacity: 1,
  },
  dockRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dockPlusBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "#F1F5F9",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    alignItems: "center",
    justifyContent: "center",
  },
  dockPlusBtnText: {
    fontSize: 20,
    fontWeight: "600",
    color: "#334155",
    marginTop: -1,
    includeFontPadding: false,
  },
  dockCameraBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#F1F5F9",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    alignItems: "center",
    justifyContent: "center",
  },
  dockCameraBtnActive: {
    backgroundColor: "#EFF6FF",
    borderColor: "#93C5FD",
  },
  dockCameraBtnText: {
    fontSize: 15,
    includeFontPadding: false,
  },
  dockSendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  dockSendBtnActive: {
    backgroundColor: "#2563EB",
    shadowColor: "#2563EB",
    shadowOpacity: 0.35,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  dockSendBtnDimmed: {
    backgroundColor: "#CBD5E1",
  },
  dockSendBtnText: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "800",
    includeFontPadding: false,
  },
  dockDisabled: {
    opacity: 0.38,
  },

  // Stage 20 Vision OCR: Camera/Library Chooser Popover & Staged Photo Chip
  imageSourcePopover: {
    alignSelf: "flex-end",
    backgroundColor: "rgba(255, 255, 255, 0.98)",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 16,
    paddingHorizontal: 10,
    paddingVertical: 6,
    shadowColor: "#0F172A",
    shadowOpacity: 0.14,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  imageSourceBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 8,
  },
  imageSourceBtnIcon: {
    fontSize: 15,
    includeFontPadding: false,
  },
  imageSourceBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: "#0F172A",
    includeFontPadding: false,
  },
  imageSourceDivider: {
    height: 1,
    backgroundColor: "#E2E8F0",
    marginHorizontal: 4,
  },
  imagePreviewChip: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    borderRadius: 16,
    paddingHorizontal: 8,
    paddingVertical: 6,
    shadowColor: "#0F172A",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  imagePreviewThumb: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: "#E2E8F0",
  },
  imagePreviewLabel: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: "700",
    color: "#1E3A8A",
    textAlign: "right",
    includeFontPadding: false,
  },
  imagePreviewClearBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "#EFF6FF",
    alignItems: "center",
    justifyContent: "center",
  },
  imagePreviewClearText: {
    fontSize: 16,
    fontWeight: "800",
    color: "#2563EB",
    marginTop: -1,
    includeFontPadding: false,
  },

  // Stage 22 Attached Student Annotation / Highlight Focus Chip
  annotationFocusChip: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "rgba(255, 251, 235, 0.97)",
    borderWidth: 1,
    borderColor: "#FCD34D",
    borderRadius: 999,
    paddingLeft: 7,
    paddingRight: 7,
    paddingVertical: 5,
    shadowColor: "#0F172A",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  annotationFocusBadge: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "#EFF6FF",
    borderWidth: 1,
    borderColor: "#BFDBFE",
    alignItems: "center",
    justifyContent: "center",
  },
  annotationFocusBadgeIcon: {
    fontSize: 12.5,
    includeFontPadding: false,
  },
  annotationFocusLabel: {
    flex: 1,
    fontSize: 12,
    fontWeight: "700",
    color: "#1E3A8A",
    textAlign: "right",
    includeFontPadding: false,
  },
  annotationFocusClearBtn: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: "#FEF3C7",
    borderWidth: 1,
    borderColor: "#FDE68A",
    alignItems: "center",
    justifyContent: "center",
  },
  annotationFocusClearText: {
    fontSize: 15,
    fontWeight: "800",
    color: "#B45309",
    marginTop: -1,
    includeFontPadding: false,
  },

  // Stage 23 Floating "اختبرني" Quick Quiz Pill (Bottom-Left)
  floatingQuizAnchor: {
    position: "absolute",
    left: 14,
    zIndex: 34,
  },
  floatingQuizPill: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#FAF8F5",
    borderRadius: 999,
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: "#BFDBFE",
    gap: 5,
    shadowColor: "#1D4ED8",
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.14,
    shadowRadius: 8,
    elevation: 6,
  },
  floatingQuizPillPressed: {
    opacity: 0.84,
    transform: [{ scale: 0.96 }],
  },
  floatingQuizIcon: {
    fontSize: 14,
    lineHeight: 18,
    includeFontPadding: false,
  },
  floatingQuizLabel: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: "800",
    color: "#1D4ED8",
    includeFontPadding: false,
  },
});
