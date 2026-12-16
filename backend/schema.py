import json
from typing import Any, List, Literal, Optional
from pydantic import BaseModel, Field, model_validator

# خانات ثابتة للسبورة البيضاء حتى النموذج الرخيص ما يركب الكلام فوق بعضه
WhiteboardSlot = Literal[
    "header",          # العنوان الرئيسي أعلى السبورة
    "main_top",        # المساحة العلوية الكاملة (للمعادلات أو الفكرة الأساسية)
    "left_col",        # العمود الأيسر (السبب / المدخلات / الكود)
    "right_col",       # العمود الأيمن (النتيجة / المخرجات / الشرح)
    "bottom_summary",  # الشريط السفلي (الخلاصة أو التعقيد الزمني Big-O)
    "full_canvas"      # الشاشة كاملة (للكود الطويل أو المخططات الكبيرة)
]

SketchIcon = Literal["lightbulb", "brain", "check", "warning", "code", "compare"]
DiagramNodeKind = Literal["container", "box", "pill", "decision"]
DiagramTint = Literal["blue", "teal", "amber", "rose", "slate"]
DiagramStencil = Literal["force_block", "circuit", "cell", "atom", "wave", "tree_node"]
PlotExprType = Literal["linear", "quadratic", "exponential", "sine", "points"]


class DiagramNode(BaseModel):
    id: str = Field(..., description="Unique short node identifier (e.g., 'n1', 'outer_box').")
    label: str = Field(..., description="Concise node label (2-5 words).")
    sublabel: Optional[str] = Field(
        default=None,
        description="Optional short subtitle, metric, or detail (2-4 words).",
    )
    kind: DiagramNodeKind = Field(
        default="box",
        description="container=outer dashed grouping box, box=standard node, pill=start/end/tag, decision=branching diamond",
    )
    parent_id: Optional[str] = Field(
        default=None,
        description="Optional id of an enclosing container node when this node sits inside another box.",
    )
    x: int = Field(..., description="Left X coordinate in 0..1000 diagram space.")
    y: int = Field(..., description="Top Y coordinate in 0..1000 diagram space.")
    w: int = Field(..., description="Width in 40..1000 diagram space.")
    h: int = Field(..., description="Height in 40..1000 diagram space.")
    tint: Optional[DiagramTint] = Field(
        default=None,
        description="Optional whiteboard marker tint: blue, teal, amber, rose, or slate.",
    )
    stencil: Optional[DiagramStencil] = Field(
        default=None,
        description="Optional multi-layer hand-drawn vector stencil: force_block, circuit, cell, atom, wave, or tree_node.",
    )


class DiagramEdge(BaseModel):
    from_id: str = Field(..., description="Source node id.")
    to_id: str = Field(..., description="Target node id.")
    label: Optional[str] = Field(
        default=None,
        description="Optional concise edge label (e.g., 'Yes', 'No', 'Signal').",
    )
    dashed: bool = Field(
        default=False,
        description="True for feedback loops, weak links, or secondary data paths.",
    )


class PlotCurve(BaseModel):
    expr_type: PlotExprType = Field(
        default="linear",
        description="linear:[m,b], quadratic:[a,b,c], exponential:[a,b,c], sine:[A,w,phi,d], points:[x1,y1,x2,y2,...]",
    )
    params: List[float] = Field(
        ...,
        description="Numeric parameters matching expr_type.",
    )
    color: Optional[str] = Field(
        default="blue",
        description="blue, red, green, yellow, or black.",
    )
    label: Optional[str] = Field(
        default=None,
        description="Short curve legend label (e.g., 'F = 2 × a').",
    )


class PlotMarker(BaseModel):
    x: float = Field(..., description="X coordinate in mathematical units.")
    y: float = Field(..., description="Y coordinate in mathematical units.")
    label: Optional[str] = Field(
        default=None,
        description="Short point label (e.g., '(3, 6 N)').",
    )
    dashed_guides: bool = Field(
        default=True,
        description="Draw faint dashed drop-lines to the X and Y axes.",
    )


class BoundingBox(BaseModel):
    ymin: int = Field(..., ge=0, le=1000, description="Top Y (0-1000)")
    xmin: int = Field(..., ge=0, le=1000, description="Left X (0-1000)")
    ymax: int = Field(..., ge=0, le=1000, description="Bottom Y (0-1000)")
    xmax: int = Field(..., ge=0, le=1000, description="Right X (0-1000)")

class VisualAction(BaseModel):
    type: Literal[
        "clear_board",     # مسح السبورة البيضاء لبدء فكرة جديدة
        "pdf_highlight",   # تظليل أصفر/ملون فوق سطر أو فقرة بالملزمة
        "pdf_circle",      # رسم دائرة أو إطار حول رسمة تشريحية أو كلمة بالملزمة
        "wb_heading",      # كتابة عنوان مفتوح على الورق مع خط تحتي مرسوم يدوياً
        "wb_bullet",       # كتابة نقطة شرح مفتوحة على الورق
        "wb_text",         # فقرة شرح مفتوحة بخط يدوي بدون صندوق
        "wb_highlight",    # نتيجة أو عبارة رئيسية مع مسحة قلم تمييز أصفر خلفها
        "wb_equation",     # كتابة معادلة رياضية أو فيزيائية برموز Unicode نظيفة
        "wb_code",         # عرض بلوك كود برمجي ملون
        "wb_flow_card",    # رسم بطاقة مخطط انسيابي (طبي أو خوارزمي)
        "wb_table",        # رسم جدول مقارنة منظم على السبورة (2-4 أعمدة)
        "wb_note",         # ملاحظة هامشية سريعة بخط يدوي (قاعدة، تنبيه، نصيحة)
        "wb_diagram",      # إعادة رسم مخطط تفاعلي كامل (صناديق متداخلة، قرارات، أسهم)
        "wb_plot"          # رسم بياني رياضي/فيزيائي ديكارتي (محاور، منحنيات، نقاط)
    ]

    color: Literal["blue", "red", "green", "yellow", "black"] = Field(
        default="blue",
        description="blue=structure/normal, red=pathology/bug/alert, green=solution/activation, yellow=highlight"
    )

    # يُستخدم حصراً عندما يكون النوع pdf_highlight أو pdf_circle
    bbox: Optional[BoundingBox] = Field(
        default=None,
        description="Required ONLY for pdf_highlight and pdf_circle."
    )

    # يُستخدم حصراً لأوامر السبورة البيضاء (wb_*)
    slot: Optional[WhiteboardSlot] = Field(
        default=None,
        description="Required ONLY for wb_* actions. Places element cleanly without overlap."
    )

    # ميزة ذكية: تخلي الموبايل يرسم سهم أوتوماتيكياً من خانة سابقة إلى الخانة الحالية
    connect_from_slot: Optional[WhiteboardSlot] = Field(
        default=None,
        description="Optional for wb_flow_card: draws an animated arrow from a previous slot to this slot."
    )

    icon: Optional[SketchIcon] = Field(
        default=None,
        description="Optional small hand-drawn icon badge for wb_heading or wb_flow_card."
    )

    code_lang: Optional[Literal["python", "cpp", "java", "r", "sql", "pseudocode"]] = None
    highlight_lines: Optional[List[int]] = Field(
        default=None,
        description="Optional 1-based line numbers (at most 3 lines, e.g. [2, 3]) to highlight inside wb_code."
    )

    text: Optional[str] = Field(
        default=None,
        description="Text, LaTeX equation, card body, or short margin callout (for wb_heading, wb_bullet, wb_equation, wb_flow_card, wb_note)."
    )

    code: Optional[str] = Field(
        default=None,
        description="REQUIRED for wb_code actions: 3 to 8 lines of real, runnable source code separated by newlines (never empty or placeholder)."
    )

    headers: Optional[List[str]] = Field(
        default=None,
        description="REQUIRED for wb_table actions: 2 to 4 concise column header titles."
    )

    rows: Optional[List[List[str]]] = Field(
        default=None,
        description="REQUIRED for wb_table actions: 2 to 5 concise data rows (2-5 words per cell) aligned with headers."
    )

    diagram_title: Optional[str] = Field(
        default=None,
        description="Optional handwritten header title rendered above a wb_diagram."
    )

    diagram_aspect: Optional[float] = Field(
        default=None,
        description="Optional height/width aspect ratio for wb_diagram (clamped 0.65..1.5, default 0.85)."
    )

    nodes: Optional[List[DiagramNode]] = Field(
        default=None,
        description="REQUIRED for wb_diagram actions: 2 to 18 DiagramNode objects positioned in 0..1000 space."
    )

    edges: Optional[List[DiagramEdge]] = Field(
        default=None,
        description="Optional directed DiagramEdge connectors (0 to 24) referencing valid node ids."
    )

    highlight: Optional[bool] = Field(
        default=None,
        description="Optional for wb_equation, wb_text, or wb_heading: sweeps a translucent yellow highlighter behind key results."
    )

    x_label: Optional[str] = Field(
        default=None,
        description="X-axis title for wb_plot (e.g., 'Time t (s)')."
    )

    y_label: Optional[str] = Field(
        default=None,
        description="Y-axis title for wb_plot (e.g., 'Force F (N)')."
    )

    x_range: Optional[List[float]] = Field(
        default=None,
        description="2-element [x_min, x_max] mathematical range for wb_plot (default [-5, 5])."
    )

    y_range: Optional[List[float]] = Field(
        default=None,
        description="2-element [y_min, y_max] mathematical range for wb_plot (default [-5, 5])."
    )

    curves: Optional[List[PlotCurve]] = Field(
        default=None,
        description="REQUIRED for wb_plot: 1 to 4 PlotCurve definitions evaluated client-side."
    )

    markers: Optional[List[PlotMarker]] = Field(
        default=None,
        description="Optional 0 to 6 PlotMarker key points with dashed axis guides for wb_plot."
    )

    @model_validator(mode="after")
    def validate_action_payload(self) -> "VisualAction":
        if self.type == "wb_code":
            resolved = (self.code or self.text or "").strip()
            if not resolved:
                raise ValueError(
                    "wb_code action must provide non-empty source code in `code` (or `text`)."
                )
            self.code = resolved
            if not (self.text or "").strip():
                self.text = resolved
        elif self.type == "wb_table":
            if not self.headers:
                raise ValueError(
                    "wb_table action must provide 2 to 4 non-empty column headers."
                )
            cleaned_headers = [str(h).strip() for h in self.headers]
            if not (2 <= len(cleaned_headers) <= 4) or any(not h for h in cleaned_headers):
                raise ValueError(
                    "wb_table action must provide between 2 and 4 non-empty headers."
                )
            if not self.rows:
                raise ValueError(
                    "wb_table action must provide at least one non-empty data row."
                )
            col_count = len(cleaned_headers)
            normalized_rows: List[List[str]] = []
            for row in self.rows:
                cells = [("" if cell is None else str(cell).strip()) for cell in row]
                if len(cells) < col_count:
                    cells.extend([""] * (col_count - len(cells)))
                elif len(cells) > col_count:
                    cells = cells[:col_count]
                if not any(cells):
                    raise ValueError(
                        "wb_table rows cannot be completely blank."
                    )
                normalized_rows.append(cells)
            self.headers = cleaned_headers
            self.rows = normalized_rows
        elif self.type == "wb_diagram":
            raw_nodes = self.nodes or []
            cleaned_nodes: List[DiagramNode] = []
            seen_ids: set[str] = set()
            for node in raw_nodes:
                nid = str(node.id or "").strip()
                label = str(node.label or "").strip()
                if not nid or not label or nid in seen_ids:
                    continue
                seen_ids.add(nid)
                cx = max(0, min(960, int(node.x)))
                cy = max(0, min(960, int(node.y)))
                cw = max(40, min(1000 - cx, int(node.w)))
                ch = max(40, min(1000 - cy, int(node.h)))
                sub = str(node.sublabel).strip() if node.sublabel is not None else None
                cleaned_nodes.append(
                    DiagramNode(
                        id=nid,
                        label=label,
                        sublabel=sub or None,
                        kind=node.kind,
                        parent_id=str(node.parent_id).strip() if node.parent_id else None,
                        x=cx,
                        y=cy,
                        w=cw,
                        h=ch,
                        tint=node.tint,
                        stencil=node.stencil,
                    )
                )
                if len(cleaned_nodes) >= 18:
                    break

            if len(cleaned_nodes) < 2:
                raise ValueError(
                    "wb_diagram action must provide at least 2 valid nodes with non-empty id and label."
                )

            valid_ids = {n.id for n in cleaned_nodes}
            for node in cleaned_nodes:
                if node.parent_id and (node.parent_id not in valid_ids or node.parent_id == node.id):
                    node.parent_id = None

            cleaned_edges: List[DiagramEdge] = []
            for edge in (self.edges or []):
                src = str(edge.from_id or "").strip()
                dst = str(edge.to_id or "").strip()
                if src in valid_ids and dst in valid_ids and src != dst:
                    elabel = str(edge.label).strip() if edge.label is not None else None
                    cleaned_edges.append(
                        DiagramEdge(
                            from_id=src,
                            to_id=dst,
                            label=elabel or None,
                            dashed=bool(edge.dashed),
                        )
                    )
                    if len(cleaned_edges) >= 24:
                        break

            aspect = 0.85 if self.diagram_aspect is None else float(self.diagram_aspect)
            self.diagram_aspect = max(0.65, min(1.5, aspect))
            if self.diagram_title is not None:
                self.diagram_title = str(self.diagram_title).strip() or None
            self.nodes = cleaned_nodes
            self.edges = cleaned_edges
        elif self.type == "wb_plot":
            raw_curves = self.curves or []
            cleaned_curves: List[PlotCurve] = []
            for curve in raw_curves:
                params = [float(v) for v in (curve.params or []) if isinstance(v, (int, float))]
                if curve.expr_type == "points":
                    if len(params) < 4:
                        continue
                    if len(params) % 2 == 1:
                        params = params[:-1]
                elif len(params) < 1:
                    continue
                cleaned_curves.append(
                    PlotCurve(
                        expr_type=curve.expr_type,
                        params=params[:40],
                        color=(str(curve.color or "blue").strip().lower() or "blue"),
                        label=(str(curve.label).strip() if curve.label is not None else None) or None,
                    )
                )
                if len(cleaned_curves) >= 4:
                    break

            if not cleaned_curves:
                raise ValueError(
                    "wb_plot action must provide at least 1 valid curve with numeric params."
                )

            def _normalize_range(rng: Optional[List[float]]) -> List[float]:
                if isinstance(rng, list) and len(rng) >= 2:
                    lo, hi = float(rng[0]), float(rng[1])
                    if lo > hi:
                        lo, hi = hi, lo
                    if hi - lo < 1e-3:
                        lo, hi = lo - 5.0, hi + 5.0
                    return [lo, hi]
                return [-5.0, 5.0]

            self.x_range = _normalize_range(self.x_range)
            self.y_range = _normalize_range(self.y_range)
            self.x_label = (str(self.x_label).strip() if self.x_label is not None else None) or "x"
            self.y_label = (str(self.y_label).strip() if self.y_label is not None else None) or "y"
            self.curves = cleaned_curves

            cleaned_markers: List[PlotMarker] = []
            for mk in (self.markers or []):
                cleaned_markers.append(
                    PlotMarker(
                        x=float(mk.x),
                        y=float(mk.y),
                        label=(str(mk.label).strip() if mk.label is not None else None) or None,
                        dashed_guides=bool(mk.dashed_guides),
                    )
                )
                if len(cleaned_markers) >= 6:
                    break
            self.markers = cleaned_markers
        return self

class TeachingStep(BaseModel):
    step_id: int = Field(..., ge=1)
    mode: Literal["whiteboard", "pdf_overlay"]
    speech_ar: str = Field(
        ...,
        description="1 to 3 concise sentences in natural White Saudi Educational Arabic, keeping domain-specific technical terms in English when applicable."
    )
    en_terms: List[str] = Field(
        default_factory=list,
        description="Exact English technical terms spoken in speech_ar (for accurate bilingual TTS)."
    )
    actions: List[VisualAction] = Field(..., min_length=1)

class LecturePlan(BaseModel):
    title: str
    subject: Literal["medical", "programming", "bioinformatics", "general"]
    needs_deep_reasoning: bool = Field(
        default=False,
        description="True if this slide contains complex multi-step derivations, dense legal/clinical synthesis, or intricate debugging."
    )
    steps: List[TeachingStep] = Field(..., min_length=1)
    quiz_question_ar: str = Field(
        ...,
        description="One practical application question in White Saudi Educational Arabic at the end of the explanation."
    )
    sources: Optional[List[str]] = Field(
        default=None,
        description="Optional verified web source titles/domains used to ground a standalone free-form explanation."
    )


class StudentAnnotationFocus(BaseModel):
    """Optional student pointer/highlight focus on the active whiteboard or PDF slide."""
    mode: Literal["whiteboard", "pdf_overlay"] = "whiteboard"
    bbox: Optional[BoundingBox] = None
    active_step_id: Optional[int] = Field(default=None, ge=1, le=500)
    selected_elements: List[str] = Field(default_factory=list, max_length=12)
    note: Optional[str] = Field(default=None, max_length=400)

    @model_validator(mode="after")
    def normalize_annotation_focus(self) -> "StudentAnnotationFocus":
        if self.bbox is not None:
            if self.bbox.ymin > self.bbox.ymax:
                self.bbox.ymin, self.bbox.ymax = self.bbox.ymax, self.bbox.ymin
            if self.bbox.xmin > self.bbox.xmax:
                self.bbox.xmin, self.bbox.xmax = self.bbox.xmax, self.bbox.xmin

        cleaned_elements: List[str] = []
        for item in self.selected_elements:
            text = str(item or "").strip()
            if text:
                cleaned_elements.append(text[:280])
                if len(cleaned_elements) >= 12:
                    break
        self.selected_elements = cleaned_elements

        if self.note is not None:
            cleaned_note = self.note.strip()
            self.note = cleaned_note or None

        return self


class FreeAskHistoryTurn(BaseModel):
    """Validated prior conversation turn for standalone free-form tutor continuity."""
    question: str = Field(default="", max_length=1200)
    summary: str = Field(default="", max_length=800)


class FreeAskRequest(BaseModel):
    """Request payload for standalone no-PDF free-form tutor & follow-up chat."""
    question: str = Field(
        ...,
        min_length=1,
        max_length=1200,
        description="Student's standalone or follow-up question.",
    )
    search_sources: bool = Field(
        default=True,
        description="Whether to run Stage 1 Google Search grounding before generating the whiteboard plan.",
    )
    history: Optional[List[FreeAskHistoryTurn]] = Field(
        default=None,
        max_length=12,
        description="Optional prior conversation turns [{question, summary}] for multi-turn continuity.",
    )
    annotation_focus: Optional[StudentAnnotationFocus] = Field(
        default=None,
        description="Optional student whiteboard highlight/pointer focus region.",
    )


class ExplainSlideResponse(BaseModel):
    """API response envelope pairing the locked LecturePlan with the exact rendered slide image."""
    plan: LecturePlan
    slide_image_data_uri: str = Field(
        ...,
        description="Base64 JPEG data URI (data:image/jpeg;base64,...) of the exact image analyzed by Gemini."
    )
    slide_width: int = Field(..., gt=0, description="Rendered slide width in pixels.")
    slide_height: int = Field(..., gt=0, description="Rendered slide height in pixels.")
    page_number: int = Field(..., ge=1)
    total_pages: int = Field(..., ge=1)


# ---------------------------------------------------------------------------
# Stage 20: Cloud PDF Library & Saved Whiteboard Sessions Schemas
# ---------------------------------------------------------------------------
MAX_BOARD_SESSION_PAYLOAD_BYTES = 1_500_000  # 1.5 MB UTF-8 serialized cap


class ExplainCloudLectureRequest(BaseModel):
    """Request payload for explaining a page directly from a cloud-stored lecture PDF."""
    page_number: int = Field(..., ge=1, description="1-based page number to explain.")
    board_mode: Literal["auto", "whiteboard", "pdf_overlay"] = "auto"
    use_deep_model: bool = False
    prev_page_summary: Optional[str] = Field(
        default=None,
        max_length=1200,
        description="Optional brief summary of page N-1 for seamless cross-page transitions.",
    )


class SaveBoardSessionRequest(BaseModel):
    """Request payload for creating or updating a saved whiteboard + chat session."""
    session_id: Optional[str] = Field(default=None, max_length=64)
    title: str = Field(..., min_length=1, max_length=200)
    messages: List[dict[str, Any]] = Field(default_factory=list, max_length=50)
    board_snapshot: dict[str, Any] = Field(default_factory=dict)
    active_lecture_id: Optional[str] = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def validate_session_payload(self) -> "SaveBoardSessionRequest":
        cleaned_title = self.title.strip()
        if not cleaned_title:
            raise ValueError("Session title cannot be blank.")
        self.title = cleaned_title

        if self.session_id is not None:
            stripped_sid = self.session_id.strip()
            self.session_id = stripped_sid or None

        if self.active_lecture_id is not None:
            stripped_lid = self.active_lecture_id.strip()
            self.active_lecture_id = stripped_lid or None

        messages_bytes = len(
            json.dumps(self.messages, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        snapshot_bytes = len(
            json.dumps(self.board_snapshot, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        total_bytes = messages_bytes + snapshot_bytes
        if total_bytes > MAX_BOARD_SESSION_PAYLOAD_BYTES:
            raise ValueError(
                f"Session payload size ({total_bytes} bytes) exceeds maximum allowed limit "
                f"of {MAX_BOARD_SESSION_PAYLOAD_BYTES} bytes (1.5 MB)."
            )
        return self


class BoardSessionSummary(BaseModel):
    """Lightweight summary entry for listing a user's saved whiteboard sessions."""
    id: str
    title: str
    active_lecture_id: Optional[str] = None
    message_count: int = 0
    step_count: int = 0
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class BoardSessionDetail(BaseModel):
    """Full saved whiteboard session including chat messages and board snapshot."""
    id: str
    title: str
    messages: List[dict[str, Any]] = Field(default_factory=list)
    board_snapshot: dict[str, Any] = Field(default_factory=dict)
    active_lecture_id: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class BoardSessionListResponse(BaseModel):
    """Envelope returned by GET /api/sessions."""
    sessions: List[BoardSessionSummary] = Field(default_factory=list)
    supabase_configured: bool = False


# ---------------------------------------------------------------------------
# Stage 21: Lawh Pro Activation Code Redemption Schemas
# ---------------------------------------------------------------------------
class RedeemCodeRequest(BaseModel):
    """Request payload for redeeming a Lawh Pro activation code."""
    code: str = Field(
        ...,
        min_length=6,
        max_length=64,
        description="Lawh Pro activation code.",
    )


class RedeemCodeResponse(BaseModel):
    """Response payload returned after redeeming a Lawh Pro activation code."""
    success: bool
    plan: Literal["free", "pro"]
    pro_expires_at: Optional[str] = None
    message: str


# ---------------------------------------------------------------------------
# Stage 23: Interactive "Test Me" Quiz Mode Schemas
# ---------------------------------------------------------------------------
class QuizQuestion(BaseModel):
    """Single multiple-choice quiz question (lightweight schema for Gemini JSON output)."""
    id: int = Field(..., description="1-based sequential question identifier.")
    question: str = Field(
        ...,
        description="Sharp conceptual exam question in White Saudi Educational Arabic with English technical terms.",
    )
    options: List[str] = Field(
        ...,
        description="Strictly 4 plausible, distinct answer choices.",
    )
    correct_index: int = Field(
        ...,
        description="0-based index (0..3) of the single correct option inside options.",
    )
    explanation: str = Field(
        ...,
        description="Concise 1-2 sentence explanation of why the correct option is right.",
    )
    difficulty: Literal["easy", "medium", "hard"] = Field(
        default="medium",
        description="Difficulty level: easy, medium, or hard.",
    )

    @model_validator(mode="after")
    def validate_quiz_question(self) -> "QuizQuestion":
        self.id = max(1, int(self.id))

        cleaned_question = str(self.question or "").strip()
        if not cleaned_question:
            raise ValueError("QuizQuestion.question cannot be empty.")
        self.question = cleaned_question

        cleaned_explanation = str(self.explanation or "").strip()
        if not cleaned_explanation:
            raise ValueError("QuizQuestion.explanation cannot be empty.")
        self.explanation = cleaned_explanation

        cleaned_options = [str(opt or "").strip() for opt in (self.options or [])]
        if len(cleaned_options) != 4 or any(not opt for opt in cleaned_options):
            raise ValueError("QuizQuestion.options must contain strictly 4 non-empty options.")
        self.options = cleaned_options

        if isinstance(self.correct_index, bool) or not (0 <= int(self.correct_index) <= 3):
            raise ValueError("QuizQuestion.correct_index must be between 0 and 3.")
        self.correct_index = int(self.correct_index)

        return self


class QuizPlan(BaseModel):
    """Structured interactive MCQ quiz payload returned by Gemini."""
    topic_title: str = Field(..., description="Concise quiz topic title.")
    questions: List[QuizQuestion] = Field(
        ...,
        description="Ordered list of 3 to 5 exam-style multiple-choice questions.",
    )

    @model_validator(mode="after")
    def validate_quiz_plan(self) -> "QuizPlan":
        cleaned_title = str(self.topic_title or "").strip()
        if not cleaned_title:
            raise ValueError("QuizPlan.topic_title cannot be empty.")
        self.topic_title = cleaned_title

        if len(self.questions) < 3:
            raise ValueError("QuizPlan.questions must contain at least 3 questions.")
        if len(self.questions) > 5:
            self.questions = self.questions[:5]

        for idx, q in enumerate(self.questions, start=1):
            q.id = idx

        return self


class GenerateQuizRequest(BaseModel):
    """Request payload for POST /api/quiz."""
    mode: Literal["pdf_slide", "free_board"]
    lecture_id: Optional[str] = Field(default=None, max_length=64)
    page_number: Optional[int] = Field(default=None, ge=1, le=5000)
    board_summary: Optional[str] = Field(default=None, max_length=4000)
    question_count: int = Field(default=3)

    @model_validator(mode="after")
    def normalize_quiz_request(self) -> "GenerateQuizRequest":
        self.question_count = max(3, min(5, int(self.question_count)))

        if self.lecture_id is not None:
            stripped_lid = self.lecture_id.strip()
            self.lecture_id = stripped_lid or None

        if self.board_summary is not None:
            stripped_summary = self.board_summary.strip()
            self.board_summary = stripped_summary or None

        return self


class GenerateQuizResponse(BaseModel):
    """Response payload returned by POST /api/quiz."""
    quiz: QuizPlan
    credits_remaining: Optional[int] = None
    plan: Optional[str] = None
    is_admin: bool = False
    byok_active: bool = False


# ---------------------------------------------------------------------------
# Stage 24: Export & Share Whiteboard Study Sheet Schemas
# ---------------------------------------------------------------------------
MAX_EXPORT_PAYLOAD_BYTES = 1_000_000  # 1 MB UTF-8 serialized cap


class ExportWhiteboardRequest(BaseModel):
    """Request payload for POST /api/export-pdf."""
    title: str = Field(..., min_length=1, max_length=200)
    steps: List[TeachingStep] = Field(..., min_length=1, max_length=60)
    include_narrations: bool = True

    @model_validator(mode="after")
    def validate_export_payload(self) -> "ExportWhiteboardRequest":
        cleaned_title = self.title.strip()
        if not cleaned_title:
            raise ValueError("Export title cannot be blank.")
        self.title = cleaned_title

        serialized_payload = {
            "title": self.title,
            "steps": [step.model_dump(mode="json") for step in self.steps],
        }
        total_bytes = len(
            json.dumps(
                serialized_payload,
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")
        )
        if total_bytes > MAX_EXPORT_PAYLOAD_BYTES:
            raise ValueError(
                f"Export payload size ({total_bytes} bytes) exceeds maximum allowed limit "
                f"of {MAX_EXPORT_PAYLOAD_BYTES} bytes (1 MB)."
            )
        return self


class ExportWhiteboardResponse(BaseModel):
    """Response payload returned by POST /api/export-pdf."""
    filename: str
    pdf_base64: str
    download_path: str
    page_count: int





