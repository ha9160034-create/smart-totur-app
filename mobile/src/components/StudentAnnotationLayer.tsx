import React, { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  Canvas,
  Circle,
  DashPathEffect,
  Path,
  RoundedRect,
  Skia,
} from "@shopify/react-native-skia";
import type { SkPath } from "@shopify/react-native-skia";

// ---------------------------------------------------------------------------
// Public Types (Stage 22 Contract)
// ---------------------------------------------------------------------------

export type StudentAnnotationTool = "highlighter" | "pen";

export interface StudentPoint {
  x: number;
  y: number;
}

export interface StudentStroke {
  id: string;
  tool: StudentAnnotationTool;
  color: string;
  strokeWidth: number;
  opacity: number;
  points: StudentPoint[];
}

export interface AnnotationBBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface StudentAnnotationFocusPayload {
  mode: "whiteboard" | "pdf_overlay";
  bbox: AnnotationBBox | null;
  active_step_id: number | null;
  selected_elements: string[];
  note: string | null;
}

export interface HitTestableBlock {
  blockId: string;
  stepId: number;
  slot: string;
  rect: { x: number; y: number; width: number; height: number };
  summary: string;
}

export interface StrokePreset {
  color: string;
  strokeWidth: number;
  opacity: number;
}

export interface StrokesBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface BuildAnnotationFocusContextParams {
  mode: "whiteboard" | "pdf_overlay";
  strokes: StudentStroke[];
  activeStepId: number | null;
  containerRect: { x: number; y: number; width: number; height: number };
  blocks?: HitTestableBlock[];
}

export interface StudentAnnotationCanvasOverlayProps {
  width: number;
  height: number;
  strokes: StudentStroke[];
  activeStroke?: StudentStroke | null;
  showFocusHalo?: boolean;
}

export interface StudentAnnotationToolbarProps {
  annotationMode: boolean;
  tool: StudentAnnotationTool;
  strokeCount: number;
  bottomOffset: number;
  disabled?: boolean;
  onToggleAnnotationMode: () => void;
  onSelectTool: (tool: StudentAnnotationTool) => void;
  onUndo: () => void;
  onClear: () => void;
  onDone: () => void;
}

// ---------------------------------------------------------------------------
// Pure Geometry & Focus Helpers
// ---------------------------------------------------------------------------

const HIT_TEST_MARGIN_PX = 20;
const NEARBY_BLOCK_MAX_DISTANCE_PX = 80;
const MAX_NEARBY_FALLBACK_BLOCKS = 2;
const MAX_SELECTED_ELEMENTS = 8;
const MAX_ELEMENT_SUMMARY_CHARS = 260;
const MAX_NOTE_CHARS = 200;
const DEGENERATE_TAP_NORMALIZED_RADIUS = 18;
const DEGENERATE_SPAN_THRESHOLD = 12;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, Math.max(0, maxChars));
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Returns default visual styling preset for a student annotation tool.
 */
export function getStrokePreset(tool: StudentAnnotationTool): StrokePreset {
  if (tool === "pen") {
    return { color: "#E11D48", strokeWidth: 3.5, opacity: 0.92 };
  }
  return { color: "#FACC15", strokeWidth: 18, opacity: 0.42 };
}

/**
 * Converts a viewport-space gesture coordinate into world-space coordinates
 * by inverting React Native's center-pivoted [translateX, translateY, scale] transform.
 */
export function screenToWorldPoint(
  sx: number,
  sy: number,
  viewportWidth: number,
  viewportHeight: number,
  translateX: number,
  translateY: number,
  scale: number
): StudentPoint {
  const safeScale = Math.abs(scale) > 1e-4 ? scale : 1;
  const cx = viewportWidth / 2;
  const cy = viewportHeight / 2;
  return {
    x: cx + (sx - cx - translateX) / safeScale,
    y: cy + (sy - cy - translateY) / safeScale,
  };
}

/**
 * Computes the union axis-aligned bounding box across all stroke points,
 * accounting for half strokeWidth padding. Returns null if no valid points exist.
 */
export function computeStrokesBounds(
  strokes: StudentStroke[]
): StrokesBounds | null {
  if (!strokes || strokes.length === 0) return null;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let hasPoint = false;

  for (const stroke of strokes) {
    if (!stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) {
      continue;
    }
    const halfWidth =
      Number.isFinite(stroke.strokeWidth) && stroke.strokeWidth > 0
        ? stroke.strokeWidth / 2
        : 0;

    for (const pt of stroke.points) {
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      hasPoint = true;
      if (pt.x - halfWidth < minX) minX = pt.x - halfWidth;
      if (pt.y - halfWidth < minY) minY = pt.y - halfWidth;
      if (pt.x + halfWidth > maxX) maxX = pt.x + halfWidth;
      if (pt.y + halfWidth > maxY) maxY = pt.y + halfWidth;
    }
  }

  if (!hasPoint) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * Builds the normalized backend annotation_focus payload from world-space student strokes
 * and optional hit-testable whiteboard/PDF blocks.
 */
export function buildAnnotationFocusContext({
  mode,
  strokes,
  activeStepId,
  containerRect,
  blocks,
}: BuildAnnotationFocusContextParams): StudentAnnotationFocusPayload | null {
  if (!strokes || strokes.length === 0) return null;
  const bounds = computeStrokesBounds(strokes);
  if (!bounds) return null;

  let bbox: AnnotationBBox | null = null;
  if (
    containerRect &&
    Number.isFinite(containerRect.width) &&
    Number.isFinite(containerRect.height) &&
    containerRect.width > 0 &&
    containerRect.height > 0
  ) {
    const rawXmin =
      ((bounds.minX - containerRect.x) / containerRect.width) * 1000;
    const rawXmax =
      ((bounds.maxX - containerRect.x) / containerRect.width) * 1000;
    const rawYmin =
      ((bounds.minY - containerRect.y) / containerRect.height) * 1000;
    const rawYmax =
      ((bounds.maxY - containerRect.y) / containerRect.height) * 1000;

    let xmin = clamp(rawXmin, 0, 1000);
    let xmax = clamp(rawXmax, 0, 1000);
    let ymin = clamp(rawYmin, 0, 1000);
    let ymax = clamp(rawYmax, 0, 1000);

    if (xmin > xmax) {
      const tmp = xmin;
      xmin = xmax;
      xmax = tmp;
    }
    if (ymin > ymax) {
      const tmp = ymin;
      ymin = ymax;
      ymax = tmp;
    }

    // Expand degenerate 0-area / single-tap pointers by a small ±18 normalized radius
    if (xmax - xmin < DEGENERATE_SPAN_THRESHOLD) {
      const cx = (xmin + xmax) / 2;
      xmin = clamp(cx - DEGENERATE_TAP_NORMALIZED_RADIUS, 0, 1000);
      xmax = clamp(cx + DEGENERATE_TAP_NORMALIZED_RADIUS, 0, 1000);
    }
    if (ymax - ymin < DEGENERATE_SPAN_THRESHOLD) {
      const cy = (ymin + ymax) / 2;
      ymin = clamp(cy - DEGENERATE_TAP_NORMALIZED_RADIUS, 0, 1000);
      ymax = clamp(cy + DEGENERATE_TAP_NORMALIZED_RADIUS, 0, 1000);
    }

    const finalXmin = Math.round(clamp(xmin, 0, 1000));
    const finalXmax = Math.round(clamp(Math.max(finalXmin, xmax), 0, 1000));
    const finalYmin = Math.round(clamp(ymin, 0, 1000));
    const finalYmax = Math.round(clamp(Math.max(finalYmin, ymax), 0, 1000));

    bbox = {
      ymin: finalYmin,
      xmin: finalXmin,
      ymax: finalYmax,
      xmax: finalXmax,
    };
  }

  // Hit-test blocks against expanded stroke bounds (±20px margin), falling back to nearby blocks (<= 80px)
  const selectedElements: string[] = [];
  if (Array.isArray(blocks) && blocks.length > 0) {
    const hitMinX = bounds.minX - HIT_TEST_MARGIN_PX;
    const hitMinY = bounds.minY - HIT_TEST_MARGIN_PX;
    const hitMaxX = bounds.maxX + HIT_TEST_MARGIN_PX;
    const hitMaxY = bounds.maxY + HIT_TEST_MARGIN_PX;

    const intersecting: Array<{ block: HitTestableBlock; overlapArea: number }> =
      [];
    const nearby: Array<{ block: HitTestableBlock; distance: number }> = [];

    for (const block of blocks) {
      if (!block || !block.rect) continue;
      const { x, y, width, height } = block.rect;
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
      ) {
        continue;
      }

      const bx1 = x;
      const by1 = y;
      const bx2 = x + width;
      const by2 = y + height;

      const interW = Math.min(hitMaxX, bx2) - Math.max(hitMinX, bx1);
      const interH = Math.min(hitMaxY, by2) - Math.max(hitMinY, by1);

      if (interW > 0 && interH > 0) {
        intersecting.push({ block, overlapArea: interW * interH });
      } else {
        const dx = Math.max(0, bx1 - bounds.maxX, bounds.minX - bx2);
        const dy = Math.max(0, by1 - bounds.maxY, bounds.minY - by2);
        const edgeDistance = Math.hypot(dx, dy);
        if (edgeDistance <= NEARBY_BLOCK_MAX_DISTANCE_PX) {
          nearby.push({ block, distance: edgeDistance });
        }
      }
    }

    let rankedBlocks: HitTestableBlock[];
    if (intersecting.length > 0) {
      intersecting.sort((a, b) => b.overlapArea - a.overlapArea);
      rankedBlocks = intersecting.map((item) => item.block);
    } else if (nearby.length > 0) {
      nearby.sort((a, b) => a.distance - b.distance);
      rankedBlocks = nearby
        .slice(0, MAX_NEARBY_FALLBACK_BLOCKS)
        .map((item) => item.block);
    } else {
      rankedBlocks = [];
    }

    const seen = new Set<string>();
    for (const block of rankedBlocks) {
      if (selectedElements.length >= MAX_SELECTED_ELEMENTS) break;
      const summary = truncateText(
        block.summary ?? "",
        MAX_ELEMENT_SUMMARY_CHARS
      );
      if (!summary || seen.has(summary)) continue;
      seen.add(summary);
      selectedElements.push(summary);
    }
  }

  const toolNames: string[] = [];
  for (const stroke of strokes) {
    if (stroke?.tool && !toolNames.includes(stroke.tool)) {
      toolNames.push(stroke.tool);
    }
  }
  const toolsUsed = toolNames.length > 0 ? toolNames.join(", ") : "highlighter";
  const rawNote = `Student highlighted ${strokes.length} stroke(s) using ${toolsUsed}`;
  const note = truncateText(rawNote, MAX_NOTE_CHARS);

  return {
    mode,
    bbox,
    active_step_id: activeStepId ?? null,
    selected_elements: selectedElements,
    note,
  };
}

// ---------------------------------------------------------------------------
// Skia Smooth Stroke Path Builder (Skia v2.14 PathBuilder + Legacy Fallback)
// ---------------------------------------------------------------------------

interface PathDrawOps {
  moveTo: (x: number, y: number) => unknown;
  lineTo: (x: number, y: number) => unknown;
  quadTo: (x1: number, y1: number, x2: number, y2: number) => unknown;
}

function makePathFromBuilder(draw: (builder: PathDrawOps) => void): SkPath {
  if (typeof Skia?.PathBuilder?.Make === "function") {
    const builder = Skia.PathBuilder.Make();
    draw(builder);
    return builder.build();
  }

  const legacyPath = Skia.Path.Make() as unknown as Partial<PathDrawOps>;
  if (typeof legacyPath?.moveTo === "function") {
    draw(legacyPath as PathDrawOps);
  }
  return legacyPath as SkPath;
}

interface RenderableStroke {
  id: string;
  color: string;
  strokeWidth: number;
  opacity: number;
  dot: { x: number; y: number; r: number } | null;
  path: SkPath | null;
}

function buildRenderableStroke(stroke: StudentStroke): RenderableStroke | null {
  if (!stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) {
    return null;
  }

  const validPoints = stroke.points.filter(
    (pt) => pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)
  );
  if (validPoints.length === 0) return null;

  const strokeWidth =
    Number.isFinite(stroke.strokeWidth) && stroke.strokeWidth > 0
      ? stroke.strokeWidth
      : 3.5;
  const opacity = clamp(stroke.opacity, 0.05, 1);

  // Treat single-point taps (or zero-distance taps) as a crisp filled dot
  const first = validPoints[0];
  let isSingleSpot = validPoints.length === 1;
  if (!isSingleSpot && validPoints.length === 2) {
    const dist = Math.hypot(
      validPoints[1].x - first.x,
      validPoints[1].y - first.y
    );
    if (dist < 0.75) {
      isSingleSpot = true;
    }
  }

  if (isSingleSpot) {
    return {
      id: stroke.id,
      color: stroke.color,
      strokeWidth,
      opacity,
      dot: {
        x: first.x,
        y: first.y,
        r: Math.max(strokeWidth / 2, 2.5),
      },
      path: null,
    };
  }

  const path = makePathFromBuilder((b) => {
    b.moveTo(first.x, first.y);
    if (validPoints.length === 2) {
      b.lineTo(validPoints[1].x, validPoints[1].y);
      return;
    }

    for (let i = 1; i < validPoints.length - 1; i++) {
      const curr = validPoints[i];
      const next = validPoints[i + 1];
      const midX = (curr.x + next.x) / 2;
      const midY = (curr.y + next.y) / 2;
      b.quadTo(curr.x, curr.y, midX, midY);
    }

    const last = validPoints[validPoints.length - 1];
    b.lineTo(last.x, last.y);
  });

  return {
    id: stroke.id,
    color: stroke.color,
    strokeWidth,
    opacity,
    dot: null,
    path,
  };
}

// ---------------------------------------------------------------------------
// Component 1: World-Locked Skia Annotation Canvas Overlay
// ---------------------------------------------------------------------------

export const StudentAnnotationCanvasOverlay: React.FC<
  StudentAnnotationCanvasOverlayProps
> = ({ width, height, strokes, activeStroke = null, showFocusHalo = false }) => {
  const committedRenderables = useMemo(() => {
    if (!strokes || strokes.length === 0) return [];
    const items: RenderableStroke[] = [];
    for (const stroke of strokes) {
      const built = buildRenderableStroke(stroke);
      if (built) items.push(built);
    }
    return items;
  }, [strokes]);

  const activeRenderable = useMemo(() => {
    if (!activeStroke) return null;
    return buildRenderableStroke(activeStroke);
  }, [activeStroke]);

  const haloRect = useMemo(() => {
    if (!showFocusHalo || !strokes || strokes.length === 0) return null;
    if (width <= 0 || height <= 0) return null;
    const bounds = computeStrokesBounds(strokes);
    if (!bounds) return null;

    const pad = 8;
    const minHaloSize = 24;

    let x1 = bounds.minX - pad;
    let y1 = bounds.minY - pad;
    let x2 = bounds.maxX + pad;
    let y2 = bounds.maxY + pad;

    if (x2 - x1 < minHaloSize) {
      const cx = (x1 + x2) / 2;
      x1 = cx - minHaloSize / 2;
      x2 = cx + minHaloSize / 2;
    }
    if (y2 - y1 < minHaloSize) {
      const cy = (y1 + y2) / 2;
      y1 = cy - minHaloSize / 2;
      y2 = cy + minHaloSize / 2;
    }

    const clampedX = clamp(x1, 2, Math.max(2, width - 4));
    const clampedY = clamp(y1, 2, Math.max(2, height - 4));
    const clampedX2 = clamp(x2, clampedX + 4, Math.max(clampedX + 4, width - 2));
    const clampedY2 = clamp(
      y2,
      clampedY + 4,
      Math.max(clampedY + 4, height - 2)
    );

    return {
      x: clampedX,
      y: clampedY,
      width: clampedX2 - clampedX,
      height: clampedY2 - clampedY,
    };
  }, [showFocusHalo, strokes, width, height]);

  if (
    width <= 0 ||
    height <= 0 ||
    (strokes.length === 0 && !activeStroke)
  ) {
    return null;
  }

  const renderStroke = (item: RenderableStroke, key: string) => {
    if (item.dot) {
      return (
        <Circle
          key={key}
          cx={item.dot.x}
          cy={item.dot.y}
          r={item.dot.r}
          color={item.color}
          opacity={item.opacity}
        />
      );
    }
    if (!item.path) return null;
    return (
      <Path
        key={key}
        path={item.path}
        color={item.color}
        style="stroke"
        strokeWidth={item.strokeWidth}
        strokeCap="round"
        strokeJoin="round"
        opacity={item.opacity}
      />
    );
  };

  return (
    <Canvas
      style={{ position: "absolute", left: 0, top: 0, width, height }}
      pointerEvents="none"
    >
      {committedRenderables.map((item, idx) =>
        renderStroke(item, `committed-${item.id || idx}`)
      )}
      {activeRenderable
        ? renderStroke(activeRenderable, `active-${activeRenderable.id}`)
        : null}
      {haloRect ? (
        <RoundedRect
          x={haloRect.x}
          y={haloRect.y}
          width={haloRect.width}
          height={haloRect.height}
          r={10}
          color="#2563EB"
          style="stroke"
          strokeWidth={1.75}
          opacity={0.45}
        >
          <DashPathEffect intervals={[7, 5]} />
        </RoundedRect>
      ) : null}
    </Canvas>
  );
};

// ---------------------------------------------------------------------------
// Component 2: Floating Student Annotation Toolbar
// ---------------------------------------------------------------------------

export const StudentAnnotationToolbar: React.FC<
  StudentAnnotationToolbarProps
> = ({
  annotationMode,
  tool,
  strokeCount,
  bottomOffset,
  disabled = false,
  onToggleAnnotationMode,
  onSelectTool,
  onUndo,
  onClear,
  onDone,
}) => {
  const hasStrokes = strokeCount > 0;
  const actionsDisabled = disabled || !hasStrokes;

  if (!annotationMode) {
    return (
      <View
        style={[styles.anchor, { bottom: bottomOffset }]}
        pointerEvents="box-none"
      >
        <Pressable
          onPress={onToggleAnnotationMode}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="أشر على السبورة أو الشريحة"
          hitSlop={4}
          style={({ pressed }) => [
            styles.collapsedPill,
            hasStrokes && styles.collapsedPillHasStrokes,
            pressed && !disabled && styles.pillPressed,
            disabled && styles.controlDisabled,
          ]}
        >
          <Text style={styles.collapsedIcon}>✏️</Text>
          <Text style={styles.collapsedLabel}>أشر</Text>
          {hasStrokes ? (
            <View style={styles.countBadge}>
              <Text style={styles.countBadgeText}>
                {strokeCount > 99 ? "99+" : String(strokeCount)}
              </Text>
            </View>
          ) : null}
        </Pressable>
      </View>
    );
  }

  return (
    <View
      style={[styles.anchor, { bottom: bottomOffset }]}
      pointerEvents="box-none"
    >
      <View style={styles.expandedPill}>
        <Pressable
          onPress={() => onSelectTool("highlighter")}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="أداة التظليل"
          accessibilityState={{ selected: tool === "highlighter" }}
          hitSlop={4}
          style={({ pressed }) => [
            styles.toolButton,
            tool === "highlighter" && styles.toolButtonActive,
            pressed && !disabled && styles.pillPressed,
            disabled && styles.controlDisabled,
          ]}
        >
          <Text style={styles.toolIcon}>🖍</Text>
        </Pressable>

        <Pressable
          onPress={() => onSelectTool("pen")}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="أداة القلم"
          accessibilityState={{ selected: tool === "pen" }}
          hitSlop={4}
          style={({ pressed }) => [
            styles.toolButton,
            tool === "pen" && styles.toolButtonActive,
            pressed && !disabled && styles.pillPressed,
            disabled && styles.controlDisabled,
          ]}
        >
          <Text style={styles.toolIcon}>✏️</Text>
        </Pressable>

        <View style={styles.divider} />

        <Pressable
          onPress={onUndo}
          disabled={actionsDisabled}
          accessibilityRole="button"
          accessibilityLabel="تراجع عن آخر تحديد"
          hitSlop={4}
          style={({ pressed }) => [
            styles.toolButton,
            pressed && !actionsDisabled && styles.pillPressed,
            actionsDisabled && styles.controlDisabled,
          ]}
        >
          <Text style={styles.actionIcon}>↩</Text>
        </Pressable>

        <Pressable
          onPress={onClear}
          disabled={actionsDisabled}
          accessibilityRole="button"
          accessibilityLabel="مسح كل التحديدات"
          hitSlop={4}
          style={({ pressed }) => [
            styles.toolButton,
            pressed && !actionsDisabled && styles.pillPressed,
            actionsDisabled && styles.controlDisabled,
          ]}
        >
          <Text style={styles.actionIcon}>🗑</Text>
        </Pressable>

        <Pressable
          onPress={onDone}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="إنهاء وضع التأشير"
          hitSlop={4}
          style={({ pressed }) => [
            styles.doneButton,
            pressed && !disabled && styles.doneButtonPressed,
            disabled && styles.controlDisabled,
          ]}
        >
          <Text style={styles.doneButtonText}>✓</Text>
        </Pressable>
      </View>
    </View>
  );
};

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const styles = StyleSheet.create({
  anchor: {
    position: "absolute",
    right: 14,
    zIndex: 34,
  },
  collapsedPill: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#FAF8F5",
    borderRadius: 999,
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: "#E2DDD4",
    gap: 5,
    shadowColor: "#0F172A",
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.14,
    shadowRadius: 8,
    elevation: 6,
  },
  collapsedPillHasStrokes: {
    backgroundColor: "#FFFFFF",
    borderColor: "#93C5FD",
  },
  collapsedIcon: {
    fontSize: 14,
    lineHeight: 18,
  },
  collapsedLabel: {
    fontSize: 13,
    fontWeight: "700",
    color: "#1E293B",
  },
  countBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: "#2563EB",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 5,
    marginLeft: 2,
  },
  countBadgeText: {
    color: "#FFFFFF",
    fontSize: 10,
    fontWeight: "800",
  },
  expandedPill: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#FAF8F5",
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: "#CBD5E1",
    gap: 4,
    shadowColor: "#0F172A",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.18,
    shadowRadius: 10,
    elevation: 7,
  },
  toolButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "transparent",
  },
  toolButtonActive: {
    backgroundColor: "#DBEAFE",
    borderColor: "#2563EB",
  },
  toolIcon: {
    fontSize: 15,
    lineHeight: 19,
  },
  actionIcon: {
    fontSize: 15,
    lineHeight: 19,
    color: "#334155",
  },
  divider: {
    width: 1,
    height: 20,
    backgroundColor: "#DDD6CC",
    marginHorizontal: 2,
  },
  doneButton: {
    width: 36,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#2563EB",
    alignItems: "center",
    justifyContent: "center",
    marginLeft: 2,
  },
  doneButtonPressed: {
    backgroundColor: "#1D4ED8",
  },
  doneButtonText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "800",
    lineHeight: 19,
  },
  pillPressed: {
    opacity: 0.82,
    transform: [{ scale: 0.96 }],
  },
  controlDisabled: {
    opacity: 0.36,
  },
});
