"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isPublicStatus } from "../lib/public-status";
import { BOUNDS_DEBOUNCE_MS, escapeHtml, longitudeInCopy, viewportCenterLongitude, type MapView, type ViewportBounds } from "../lib/map-viewport";
import { MAX_INDIVIDUAL_MARKERS, markersForViewport } from "../lib/map-grid";
import { useDomainMessages } from "../lib/use-domain-messages";
import { mapByLocale } from "../lib/i18n/map";
import { useLatest } from "../lib/hooks/use-latest";
import { useMapViewHeight } from "../lib/hooks/use-map-view-height";
import { isDomeKind } from "../lib/camera-kinds";
import { FOV_MIN_ZOOM, fovCircleRadiusMeters, fovPolygonPoints } from "../lib/field-of-view";
import { formatDirection } from "../lib/compass";
import { mountPopupActions, unmountPopupActions } from "../lib/popup-actions";
import { popupGeometryFor, type PopupGeometry } from "../lib/map-popup";

export type MapCamera = {
  id: number;
  title: string;
  kind: string;
  status: string;
  latitude: number;
  longitude: number;
  /**
   * Field-of-view bearing (migration 0035, t_1b08fe12): 0-359 clockwise
   * from north for DIRECTIONAL cameras; NULL/absent for domes (which are
   * never directional) and for unknown directions. The map draws a cone
   * from it, or a 360° circle for domes (t_f8b775ec).
   */
  direction?: number | null;
  /** Optional popup fields (present on real API records and the seed). */
  address?: string | null;
  description?: string;
  /**
   * Import provenance (FASE C, t_4dbce318): the raw source value
   * ('import:<slug>' for imported rows, 'Community report' for reports,
   * 'Development seed' for the offline demo seed). Present on real API
   * records and the seed; the popup provenance line resolves it.
   */
  source?: string;
  /** Creation date (ISO, `cameras.created_at`). Present on real API records. */
  createdAt?: string;
  /**
   * Community-action counts (ADR 0021 §10.2, FASE 3 UI): the popup action
   * widget renders them from the shared record payload. Optional — the
   * demo seed omits them and the widget falls back to zero.
   */
  usefulCount?: number;
  confirmCount?: number;
  goneCount?: number;
  problemCount?: number;
  privacyCount?: number;
};
export type MapLocation = { latitude: number; longitude: number };
type Props = {
  cameras: MapCamera[];
  selectedId: number | null;
  onSelect: (id: number) => void;
  onPick: (latitude: number, longitude: number) => void;
  focusLocation?: MapLocation | null;
  /**
   * B01: a validated administrative bounding box (geocoder place selection).
   * When present the map frames the AREA with fitBounds (capped at zoom 15
   * so it stays readable) instead of the centroid point; a small / invalid
   * box is never passed here — the point fallback (focusLocation) is used.
   */
  focusBounds?: ViewportBounds | null;
  /**
   * B09: a monotonic token that changes on EVERY explicit focus command (a
   * place selection, including re-selecting an identical position). The focus
   * effect keys on it so repeating the same place after a pan recentres the
   * map instead of being a silent no-op — the coordinates alone are stable
   * across such a repeat. Default 0 (no explicit re-command).
   */
  focusIntent?: number;
  /**
   * R2/B10: reported ONCE each time the map actually APPLIES a focus command
   * (initial framing on readiness, or a place/?focus focus), with that
   * command's intent token AND the RAW bounds captured IMMEDIATELY AFTER the
   * fitBounds/setView (the real post-fit viewport). Only the shared framing
   * path calls this — never a data arrival, a filter change or an ordinary pan
   * — so a caller gets the EXACT destination instead of guessing it from a
   * later debounced bounds report (which a user pan can retarget).
   */
  onFocusApplied?: (intent: number, geometry: ViewportBounds) => void;
  /**
   * Shareable viewport (?lat&lng&zoom): read ONCE at map creation to set the
   * initial centre + zoom (a deep link reproduces the exact view). Null /
   * absent keeps the Rome/13 default. It is NOT re-applied on later changes —
   * the map owns the view, and the parent mirrors it back through
   * onViewChange.
   */
  initialView?: MapView | null;
  /**
   * Shareable viewport (?lat&lng&zoom): called with the current centre + zoom
   * after moveend/zoomend (the SAME debounce as onBoundsChange), so the parent
   * can mirror it into the URL. Not called for the initial emission — an
   * initial load is not a pan/zoom.
   */
  onViewChange?: (view: MapView) => void;
  /**
   * Where the sr-only "accessible directory" link points: home anchor (#records) or /directory.
   */
  directoryHref?: string;
  /**
   * Viewport→list sync (t_702c10af): called with the current bounds after
   * moveend/zoomend (debounced) and once after the map is created, so the
   * sidebar list always matches what the map frames. Debouncing is owned
   * here — a pan/zoom burst commits a single list update.
   */
  onBoundsChange?: (bounds: ViewportBounds) => void;
  /**
   * Popup content for a marker (t_702c10af). The parent page builds it with
   * the localized labels and the public-status label helper; the default is
   * a minimal escaped title+kind so the component stays usable standalone.
   */
  popupHtmlFor?: (camera: MapCamera) => string;
};

type LeafletModule = typeof import("leaflet");
/**
 * `content` is the marker's LAZY popup content: Leaflet invokes it only when
 * the popup is rendered (open / update), reading the entry's CURRENT camera,
 * so no popup HTML is built for the hundreds of markers that are never opened.
 */
type MarkerEntry = {
  marker: import("leaflet").Marker | import("leaflet").CircleMarker;
  /**
   * Render path (perf, dense z>=12 views): "icon" = the focusable divIcon
   * marker (role=button, tab stop, focus ring, popup); "dot" = a shared-canvas
   * circle with tooltip + click only (no DOM node, no tab stop, no popup —
   * a click promotes it to an "icon" entry, which carries the popup).
   */
  kind: "icon" | "dot";
  camera: MapCamera;
  content: () => string;
};

/**
 * Canvas rendering threshold (perf: desktop z12 = ~1,070 divIcon DOM nodes,
 * phone pans 185-456 ms scripting). Up to this many individual markers in
 * view every record stays a focusable divIcon (the documented keyboard
 * contract: "markers are focusable and open their popup with Enter/Space").
 * ABOVE it — only reachable at z >= GRID_MAX_ZOOM, where the grid is off by
 * design — non-selected records draw on ONE shared canvas; the selected
 * record and the record whose popup is open stay divIcons, grid badges stay
 * focusable, and the side list / directory remain the keyboard text
 * alternative (docs/ACCESSIBILITY_STATEMENT.md). Same budget as the grid's
 * DOM-marker cap, so the page never holds more than ~150 camera DOM nodes.
 */
export const CANVAS_MARKER_THRESHOLD = MAX_INDIVIDUAL_MARKERS;
/** Custom pane for the canvas markers: above the FOV overlayPane (400, whose
 * CSS sets pointer-events:none), below the divIcon markerPane (600). */
const CAMERA_CANVAS_PANE = "osmCameraCanvas";

/** Marker palette, resolved ONCE per map from the same CSS tokens as
 * .osm-camera-marker (globals.css): --marker fill (active / non-public),
 * --status-demo for .demo, a white 3px ring and the --mint inner dot. */
type DotPalette = { marker: string; demo: string; ring: string; inner: string };
const DOT_PALETTE_FALLBACK: DotPalette = { marker: "rgb(26 124 96)", demo: "rgb(97 119 172)", ring: "#ffffff", inner: "rgb(203 247 218)" };

function readDotPalette(element: Element | null | undefined): DotPalette {
  if (!element || typeof getComputedStyle !== "function") return DOT_PALETTE_FALLBACK;
  const style = getComputedStyle(element);
  const read = (name: string, fallback: string) => style.getPropertyValue(name)?.trim() || fallback;
  return {
    marker: read("--marker", DOT_PALETTE_FALLBACK.marker),
    demo: read("--status-demo", DOT_PALETTE_FALLBACK.demo),
    ring: DOT_PALETTE_FALLBACK.ring,
    inner: read("--mint", DOT_PALETTE_FALLBACK.inner),
  };
}

/**
 * Canvas style matching .osm-camera-marker: 25px box (border-box) with a
 * 3px white border → stroke centred at radius 11 (outer edge 12.5px). The
 * status whitelist is the same as buildMarkerIcon: only a PUBLIC status may
 * pick the status colour; anything else is the plain marker colour.
 */
export function cameraDotStyle(camera: Pick<MapCamera, "status">, palette: DotPalette = DOT_PALETTE_FALLBACK) {
  const status = isPublicStatus(camera.status) ? camera.status : "";
  return {
    radius: 11,
    weight: 3,
    color: palette.ring,
    opacity: 1,
    fill: true,
    fillColor: status === "demo" ? palette.demo : palette.marker,
    fillOpacity: 1,
    innerColor: palette.inner,
    innerRadius: 4,
  };
}

type DotOptions = import("leaflet").CircleMarkerOptions & { innerColor?: string; innerRadius?: number };
type CameraDotClass = new (latlng: [number, number], options: DotOptions) => import("leaflet").CircleMarker;
type DotInternals = {
  _renderer?: { _ctx?: CanvasRenderingContext2D; _drawing?: boolean };
  _point?: { x: number; y: number };
  _empty?: () => boolean;
  options: DotOptions;
};
const cameraDotClasses = new WeakMap<object, CameraDotClass>();

/**
 * L.CircleMarker that also paints the inner mint dot (the `<i>` of
 * .osm-camera-marker) on the canvas right after Leaflet draws the circle.
 * Falls back to a plain L.circleMarker where the class API is unavailable.
 */
function createCameraDot(L: LeafletModule, latlng: [number, number], options: DotOptions): import("leaflet").CircleMarker {
  const Base = (L as unknown as { CircleMarker?: { extend?: (proto: object) => CameraDotClass; prototype?: { _updatePath?: () => void } } }).CircleMarker;
  const baseUpdate = Base?.prototype?._updatePath;
  if (!Base?.extend || !baseUpdate) return L.circleMarker(latlng, options);
  let Cls = cameraDotClasses.get(L);
  if (!Cls) {
    Cls = Base.extend({
      _updatePath(this: DotInternals) {
        baseUpdate.call(this);
        const renderer = this._renderer;
        const ctx = renderer?._ctx;
        const point = this._point;
        if (!ctx || !renderer?._drawing || !point || this._empty?.()) return;
        ctx.beginPath();
        ctx.arc(point.x, point.y, this.options.innerRadius ?? 4, 0, Math.PI * 2, false);
        ctx.globalAlpha = 1;
        ctx.fillStyle = this.options.innerColor ?? DOT_PALETTE_FALLBACK.inner;
        ctx.fill();
      },
    });
    cameraDotClasses.set(L, Cls);
  }
  return new Cls(latlng, options);
}

function markerTooltipHtml(camera: MapCamera): string {
  return `${escapeHtml(camera.title)}<br/><small>${escapeHtml(camera.kind)}</small>`;
}

function buildMarkerIcon(L: LeafletModule, camera: MapCamera, isSelected: boolean) {
  // Defense in depth: only whitelisted public statuses may style a
  // marker; a non-public status renders a plain marker (the parent page
  // already filters through publicRecords(), this is a second gate).
  const statusClass = isPublicStatus(camera.status) ? camera.status : "";
  return L.divIcon({
    className: "",
    html: `<span class="osm-camera-marker ${statusClass} ${isSelected ? "selected" : ""}" aria-hidden="true"><i></i></span>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

/**
 * Grid-badge icon (t_26ce96f3): ONE divIcon per 48px screen cell showing
 * the record count instead of one divIcon per record. The badge is a real
 * interactive marker (Leaflet gives it role=button + tabindex + the title
 * below); the count is the visible text, the tooltip/aria-label carry the
 * same message for screen readers. Clicking zooms in toward the centroid
 * (see the marker-population effect).
 */
function buildGridBadgeIcon(L: LeafletModule, count: number) {
  return L.divIcon({
    className: "osm-grid-badge-wrap",
    html: `<span class="osm-grid-badge" aria-hidden="true">${count}</span>`,
    iconSize: [44, 44],
    iconAnchor: [22, 22],
  });
}

function defaultPopupHtml(camera: MapCamera): string {
  // Field-of-view direction (t_f8b775ec): even the minimal standalone
  // fallback keeps the direction as TEXT (the a11y contract — the cone is
  // decorative, the popup is the accessible source). Language-neutral:
  // wind name + degrees, no label needed.
  const direction =
    typeof camera.direction === "number" && Number.isFinite(camera.direction)
      ? ` · ${formatDirection(camera.direction)}`
      : "";
  return `<div class="osm-popup"><h3>${escapeHtml(camera.title)}</h3><p class="osm-popup-kind">${escapeHtml(camera.kind)}${direction}</p></div>`;
}

// Mobile balloon sizing (CEO 2026-08-07, corrected M01 2026-10-22): the
// popup must not swallow the map on phones AND must never exceed the map
// surface it is drawn on. The old helper read `window.innerWidth` (260px on
// phones), which is a lie about the 320px phone: its map is only 286px wide,
// so a 260px balloon plus the fixed [60, 48] autopan padding could never
// fit — the balloon rendered clipped and the impossible autopan pushed the
// selected marker out of view. The geometry now comes from the actual map
// box through the ONE owner in lib/map-popup (popupGeometryFor).
function measuredPopupGeometry(map: import("leaflet").Map | null): PopupGeometry {
  return popupGeometryFor(typeof map?.getSize === "function" ? map.getSize() : null);
}

export function SurveillanceMap({ cameras, selectedId, onSelect, onPick, focusLocation, focusBounds = null, focusIntent = 0, initialView = null, directoryHref = "#records", onBoundsChange, onViewChange, onFocusApplied, popupHtmlFor }: Props) {
  const [mapUnavailable, setMapUnavailable] = useState(false);
  const [offline, setOffline] = useState(false);
  // True once the lazy leaflet import has resolved and the layer group
  // exists. The marker-population effect below depends on it: at mount the
  // import is still in flight (leafletRef.current === null), so without
  // this flag a stable `cameras` array (prototype seed, unreachable API —
  // the realistic case) would make the effect early-return once and never
  // run again, leaving .leaflet-marker-pane empty while the sidebar shows
  // the same records (t_eb2e33a3 regression after #202).
  const [mapReady, setMapReady] = useState(false);
  // Viewport culling (QA#5 F3, t_ab0d4c75 — project directive: ZERO new
  // libraries, no Leaflet.markercluster, no supercluster): only the records
  // inside the CURRENT map viewport (padded) get a marker. The full dataset
  // is never materialised as N DOM nodes — on a realistic civic DB
  // (thousands of cameras) rendering every record as a divIcon marker is
  // what degraded Leaflet pan/zoom and blew the DOM. The culled set is
  // recomputed on every moveend/zoomend (debounced, same cadence as the
  // sidebar list), so panning/zooming lazily loads exactly the markers the
  // user can see. Null = viewport not emitted yet: keep every marker (the
  // same contract as recordsInBounds, so the first paint is never blank).
  const [viewportBounds, setViewportBounds] = useState<ViewportBounds | null>(null);
  // Field-of-view layer (t_f8b775ec): the cones/circles live in their own
  // layer group so they can be cleared/redrawn independently of the markers.
  // The group renders into Leaflet's overlayPane (z-index below the marker
  // pane), so the wedge/circle always sits UNDER the marker icon.
  const fovLayerRef = useRef<import("leaflet").LayerGroup | null>(null);
  // Current map zoom (t_f8b775ec): cones/circles are only drawn above
  // FOV_MIN_ZOOM (performance — the geometry is never materialised at
  // street-unreadable zooms). Kept in state so the FOV effect re-runs when
  // the user zooms across the threshold even if the bounds object identity
  // does not change.
  //
  // Initialised from the INITIAL view (perf): the map's first setView runs
  // before the moveend/zoomend listener exists, so a 13 default made a z6
  // deep link render every record as an individual divIcon (grid off) and a
  // z17 one show no cones until the first pan. createMap also re-syncs it
  // from map.getZoom() right after creation.
  const [mapZoom, setMapZoom] = useState(() => initialView?.zoom ?? 13);
  const t = useDomainMessages(mapByLocale);
  // Geolocation button (t_18259daa, CEO): a floating custom control stacked
  // ABOVE the zoom buttons shows the user's own position on the map. All
  // client-side (privacy by design — the position never leaves the
  // browser). geoNotice is a discreet toast (role=status) for permission
  // denied / location errors; the active state is carried by aria-pressed
  // on the button element (it lives outside the React tree, so it is
  // updated via DOM in the toggle handler).
  const [geoNotice, setGeoNotice] = useState("");
  const geoActiveRef = useRef(false);
  const geoButtonRef = useRef<HTMLButtonElement | null>(null);
  const geoToggleRef = useRef<() => void>(() => {});
  const geoLabelRef = useRef(t.geolocateLabel);
  // User-location layer (t_18259daa): separate layerGroup so the marker
  // reconcile / FOV effects never touch it.
  const userLayerRef = useRef<import("leaflet").LayerGroup | null>(null);
  const mapElement = useRef<HTMLDivElement | null>(null);
  // M02: the mobile map height is measured from this element's REAL offset
  // (the fixed calc(100svh - 250px) guess pushed the zoom control and the
  // points toggle below the fold). CSS keeps a fallback for the first frame.
  useMapViewHeight(mapElement);
  const mapRef = useRef<import("leaflet").Map | null>(null);
  const markersRef = useRef<import("leaflet").LayerGroup | null>(null);
  const markersByIdRef = useRef<Map<number, MarkerEntry> | null>(null);
  // Shared canvas renderer for dense individual views (CANVAS_MARKER_THRESHOLD)
  // and the marker palette read once (lazily) from the CSS tokens.
  const canvasRendererRef = useRef<import("leaflet").Canvas | null>(null);
  const dotPaletteRef = useRef<DotPalette | null>(null);
  // Grid badges (t_26ce96f3, reconcile t_bb310428): tracked SEPARATELY from
  // the individual markers — a badge is keyed by its 48px cell, never by a
  // record id, and never carries a popup, so badge churn (zoom/density
  // changes) must not touch the marker/popup bookkeeping.
  const badgesRef = useRef<Map<string, import("leaflet").Marker>>(new Map());
  const leafletRef = useRef<LeafletModule | null>(null);
  const onPickRef = useLatest(onPick);
  const focusLocationRef = useLatest(focusLocation);
  const focusBoundsRef = useLatest(focusBounds);
  const focusIntentRef = useLatest(focusIntent);
  const onFocusAppliedRef = useLatest(onFocusApplied);
  // R1/R2: the last focus command this map actually APPLIED. Keyed by the
  // commanded geometry + the intent token, so the createMap framing and the
  // readiness effect (or two renders) never double-apply the SAME command,
  // while a NEW intent (a repeat of an identical place) still re-frames.
  const appliedFocusRef = useRef<string | null>(null);
  const selectedIdRef = useLatest(selectedId);
  const prevSelectedIdRef = useRef(selectedId);
  const onBoundsChangeRef = useLatest(onBoundsChange);
  const onViewChangeRef = useLatest(onViewChange);
  const initialViewRef = useLatest(initialView);
  const popupHtmlForRef = useLatest(popupHtmlFor);
  // Balloon geometry for the CURRENT map surface (M01). Read at popup-bind
  // time AND re-applied on map resize, so kept markers never hold stale
  // dimensions — one helper, one contract (lib/map-popup).
  const popupGeometry = useCallback((): PopupGeometry => measuredPopupGeometry(mapRef.current), []);
  // The coordinate picker is opened by the MAP (Map.openPopup), not by a
  // marker: it has no entry in markersByIdRef and Leaflet exposes no public
  // Map.getPopup(), so its Popup instance is captured from the 'popupopen'
  // payload (cleared on 'popupclose'). A real map resize then re-fits the
  // balloon that is ALREADY open — a closed picker is never reopened and the
  // selection/lifecycle is untouched.
  const pickPopupRef = useRef<import("leaflet").Popup | null>(null);
  // Re-fit every popup that already exists (M01): a map that changes size
  // with a balloon open must hand the fresh width/padding/height to the
  // KEPT markers, not only to markers created afterwards. Only the balloon
  // already on screen is updated — a closed popup stays closed (no
  // auto-open on resize) and no selection/lifecycle state is touched.
  // R1 (controller browser pass): the FIRST fit must run against the map
  // that was just created — the old zero-argument call fired BEFORE
  // `mapRef.current = map`, so on a fresh load it no-oped and the vertical
  // budget stayed unset until some later resize (the first balloon then
  // rendered ~34px above the map with the close button unreachable). The map
  // is now passed in for the creation-time fit.
  const applyPopupFit = useCallback((target?: import("leaflet").Map | null) => {
    const map = target ?? mapRef.current;
    if (!map) return;
    const geometry = measuredPopupGeometry(map);
    // Vertical budget for CSS (the CSS keeps the old svh rule as fallback).
    // ONLY a MEASURED surface publishes it: from a 0x0 pre-layout map the
    // helper returns its 360px fallback, which can EXCEED a phone map's real
    // height (a 320x568 map is ~340px) and would clip the balloon. Leaving
    // the variable unset there keeps the viewport-bounded CSS fallback
    // (min(60svh, 100svh - 140px)) in charge until a real size exists.
    const size = typeof map.getSize === "function" ? map.getSize() : null;
    if (size && size.x > 0 && size.y > 0) {
      map.getContainer?.()?.style?.setProperty?.("--osm-popup-max-height", `${geometry.maxHeight}px`);
    }
    // The picker balloon shares ONE option set with the markers (width,
    // minWidth, autopan padding + reserved lanes, keepInView). It is refreshed
    // through the SAME path: only when it is still open, and update() re-lays
    // it out in place (no close/reopen, no re-open of a dismissed picker).
    const pickPopup = pickPopupRef.current;
    if (pickPopup?.options && pickPopup.isOpen?.()) {
      pickPopup.options.maxWidth = geometry.maxWidth;
      pickPopup.options.minWidth = geometry.minWidth;
      pickPopup.options.autoPan = true;
      pickPopup.options.autoPanPadding = geometry.autoPanPadding;
      pickPopup.options.autoPanPaddingBottomRight = geometry.autoPanPaddingBottomRight;
      pickPopup.options.keepInView = true;
      pickPopup.update?.();
    }
    const byId = markersByIdRef.current;
    if (!byId) return;
    for (const entry of byId.values()) {
      const popup = entry.marker.getPopup?.();
      if (!popup?.options) continue;
      popup.options.maxWidth = geometry.maxWidth;
      popup.options.minWidth = geometry.minWidth;
      popup.options.autoPan = true;
      popup.options.autoPanPadding = geometry.autoPanPadding;
      popup.options.autoPanPaddingBottomRight = geometry.autoPanPaddingBottomRight;
      popup.options.keepInView = true;
      if (entry.marker.isPopupOpen?.()) popup.update?.();
    }
  }, []);
  const pickPopupHtmlRef = useRef<(latitude: number, longitude: number) => string>(() => "");
  // Latest cameras for the popupopen handler: the map-creation effect runs
  // once and would otherwise close over the FIRST camera list (same pattern
  // as popupHtmlForRef — the popup mount needs the CURRENT counts).
  const camerasRef = useLatest(cameras);
  const boundsTimerRef = useRef<number | null>(null);
  // Popup lifecycle (t_33b82720): WHICH record's popup is currently open.
  // Updated by the popupopen/popupclose handlers and read by the marker
  // rebuild so a clearLayers (viewport/cameras/grid change) can restore
  // EXACTLY the popup the user had open — and nothing else.
  const activePopupIdRef = useRef<number | null>(null);
  // Deep-link ?focus: the selected popup opens ONCE per focus value (first
  // rebuild after the pan). Keyed by "lat,lng" so a NEW focus reopens it,
  // while plain moveend rebuilds never pop it open out of the blue.
  const focusPopupShownRef = useRef<string | null>(null);
  // Set around the rebuild's clearLayers: removing a marker closes its
  // popup (popupclose fires), but that close is NOT a user action — the
  // active popup must survive the rebuild so it can be restored when the
  // record is visible again ("pan keeps the selected popup", Leaflet
  // native behaviour).
  const rebuildingRef = useRef(false);

  // Geolocation toggle (t_18259daa, CEO): the floating button above the
  // zoom controls turns ON/OFF the user's own position. ON → ask the
  // browser for the position (client-side ONLY — the coordinate never
  // leaves the browser, privacy by design), pan/zoom to it (zoom ≥15) and
  // draw a precision marker: an accuracy circle (radius = accuracy meters)
  // + a small centred dot. OFF → remove the layer. The active state lives
  // in aria-pressed on the button element (it is outside the React tree,
  // so the handler writes the attribute directly). Errors are a discreet
  // toast (role=status), never a crash; the button itself is hidden at
  // creation when the browser has no geolocation API.
  const toggleGeolocation = useCallback(() => {
    const map = mapRef.current;
    const L = leafletRef.current;
    const layer = userLayerRef.current;
    if (!map || !L || !layer) return;
    if (geoActiveRef.current) {
      layer.clearLayers();
      geoActiveRef.current = false;
      geoButtonRef.current?.setAttribute("aria-pressed", "false");
      setGeoNotice("");
      return;
    }
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGeoNotice(t.geolocateError);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude, accuracy } = position.coords;
        layer.clearLayers();
        // Precision circle: radius = the browser's accuracy estimate in
        // metres (min 5 m so a 0/undefined estimate still renders).
        L.circle([latitude, longitude], {
          radius: Number.isFinite(accuracy) && accuracy > 0 ? accuracy : 25,
          className: "osm-user-accuracy",
          interactive: false,
          weight: 1.5,
          opacity: 0.55,
          fillOpacity: 0.15,
          color: "rgb(11 112 92)",
          fillColor: "rgb(11 112 92)",
        }).addTo(layer);
        // Centred dot — deliberately NOT a camera marker (distinct style).
        L.marker([latitude, longitude], {
          icon: L.divIcon({
            className: "osm-user-location",
            html: '<span class="osm-user-dot" aria-hidden="true"></span>',
            iconSize: [16, 16],
            iconAnchor: [8, 8],
          }),
          keyboard: false,
          interactive: false,
          zIndexOffset: 1000,
        }).addTo(layer);
        map.setView([latitude, longitude], Math.max(map.getZoom(), 15), { animate: true });
        geoActiveRef.current = true;
        geoButtonRef.current?.setAttribute("aria-pressed", "true");
        setGeoNotice("");
      },
      (error) => {
        // code 1 = PERMISSION_DENIED (user denied / no permission prompt
        // possible); codes 2/3 = position unavailable / timeout.
        const denied = error?.code === 1 || error?.code === error?.PERMISSION_DENIED;
        setGeoNotice(denied ? t.geolocateDenied : t.geolocateError);
        geoActiveRef.current = false;
        geoButtonRef.current?.setAttribute("aria-pressed", "false");
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }, [t]);

  useEffect(() => {
    geoToggleRef.current = toggleGeolocation;
  }, [toggleGeolocation]);
  useEffect(() => {
    geoLabelRef.current = t.geolocateLabel;
    geoButtonRef.current?.setAttribute("aria-label", t.geolocateLabel);
    if (geoButtonRef.current) geoButtonRef.current.title = t.geolocateLabel;
  }, [t.geolocateLabel]);

  useEffect(() => {
    pickPopupHtmlRef.current = (latitude: number, longitude: number) => {
      const lat = latitude.toFixed(5);
      const lng = longitude.toFixed(5);
      return [
        `<div class="osm-popup">`,
        `<h3>${t.pickTitle}</h3>`,
        `<dl><div><dt>${t.pickCoordinates}</dt><dd>${lat}, ${lng}</dd></div></dl>`,
        `<p class="osm-popup-actions"><a href="/segnala?lat=${lat}&lng=${lng}">${t.pickReportHere} <span aria-hidden="true">→</span></a></p>`,
        `</div>`,
      ].join("");
    };
  }, [t]);

  // Empty-map click handler (PR #326 UX — kept strictly): clicking empty
  // map space is a DIRECT shortcut to reporting a precise position — the
  // coordinate picker opens on every empty click (no explicit "Add here"
  // mode; the legend explains the interaction). Marker clicks never reach
  // this handler (they stop propagation in the marker population effect),
  // so it can never replace a marker popup. Leaflet does not fire click
  // after a drag, so panning/zooming stays silent. Reads the CURRENT
  // picker HTML and onPick through refs.
  const handleMapClick = useCallback((event: { latlng: { lat: number; lng: number } }) => {
    // Balloon geometry (M01): the picker uses the SAME helper as the marker
    // popups — width/padding derived from the actual map surface, so a tap
    // near the edge of a 286px map still leaves the balloon and its ×
    // reachable. Applying the fit first keeps both popup kinds consistent
    // after a resize that happened while no popup was open.
    applyPopupFit();
    const geometry = popupGeometry();
    onPickRef.current(event.latlng.lat, event.latlng.lng);
    mapRef.current?.openPopup(pickPopupHtmlRef.current(event.latlng.lat, event.latlng.lng), event.latlng, {
      maxWidth: geometry.maxWidth,
      minWidth: geometry.minWidth,
      // autoPan is Leaflet's default; declared so the creation-time fit and
      // the resize re-fit (applyPopupFit) carry the SAME option set.
      autoPan: true,
      className: "osm-camera-popup",
      // Clipping fix (empirical review 2026-08-07): same keepInView /
      // autoPanPadding as the marker popup, so a picker near the map edge
      // never renders cut off.
      keepInView: true,
      autoPanPadding: geometry.autoPanPadding,
      autoPanPaddingBottomRight: geometry.autoPanPaddingBottomRight,
    });
  }, [applyPopupFit, popupGeometry, onPickRef]);

  // Offline state: the tiles cannot load and the records are the last ones
  // the browser received. The map stays visible (the markers are already on
  // the page); a status notice explains why nothing refreshes. SSR-safe:
  // navigator is undefined on the server, so first paint never shows it.
  useEffect(() => {
    if (typeof navigator === "undefined" || typeof window === "undefined") return;
    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // Viewport→list sync: read the current bounds and hand them to the parent
  // (the sidebar list) AND keep a local copy for marker culling (QA#5 F3).
  // Called debounced on moveend/zoomend and once after the map is created
  // so the list starts in sync with the initial view.
  //
  // `withView` (shareable ?lat&lng&zoom): report the centre + zoom too, so the
  // parent can mirror them into the URL. ONLY the debounced moveend/zoomend
  // path asks for it — the initial (non-debounced) emission must stay silent
  // on the URL, both because an initial load isn't a pan/zoom and because a
  // spurious initial history.replaceState would race the pure-history ?q=
  // timing contract other suites assert (t_3c4b188e). ONE timer for both.
  const emitBounds = useCallback((withView = false) => {
    const map = mapRef.current;
    if (!map) return;
    const bounds = map.getBounds();
    const next = { south: bounds.getSouth(), north: bounds.getNorth(), west: bounds.getWest(), east: bounds.getEast() };
    onBoundsChangeRef.current?.(next);
    if (withView) {
      const center = map.getCenter();
      onViewChangeRef.current?.({ lat: center.lat, lng: center.lng, zoom: map.getZoom() });
    }
    // Identity-guarded: a moveend burst during a pan emits the same
    // rectangle; skipping the state write avoids a pointless marker
    // rebuild (the culling effect keys on this object).
    setViewportBounds((current) => (
      current && current.south === next.south && current.north === next.north && current.west === next.west && current.east === next.east
        ? current
        : next
    ));
  }, [onBoundsChangeRef, onViewChangeRef]);

  // Shared focus framing (R1/B01, R2/B10): apply the CURRENT focus command —
  // an administrative AREA via fitBounds (capped readable) or a point via
  // setView — then report the RESULTING geometry through onFocusApplied. This
  // is the ONLY place framing happens, so it runs both from createMap (a focus
  // already present BEFORE the lazy Leaflet import resolves) and from the
  // readiness/change effect below. appliedFocusRef keyed by command+intent
  // guarantees each command is applied exactly once (no duplicate deep-link
  // framing) while a repeated identical place (new intent) re-frames.
  const applyFocus = useCallback((map: import("leaflet").Map) => {
    const area = focusBoundsRef.current;
    const point = focusLocationRef.current;
    if ((!area && !point) || !map) return;
    const command = area
      ? `b:${area.south},${area.north},${area.west},${area.east}`
      : `p:${point!.latitude},${point!.longitude}`;
    const token = `${command}|${focusIntentRef.current}`;
    if (appliedFocusRef.current === token) return;
    appliedFocusRef.current = token;
    if (area) {
      map.fitBounds([[area.south, area.west], [area.north, area.east]], { animate: false, maxZoom: 15 });
    } else {
      map.setView([point!.latitude, point!.longitude], Math.max(map.getZoom(), 15), { animate: false });
    }
    // Capture the ACTUAL post-fit viewport IMMEDIATELY (R3b): the caller ties
    // the landing to this exact geometry, not to a later debounced report that
    // a user pan could have retargeted.
    const after = map.getBounds();
    onFocusAppliedRef.current?.(focusIntentRef.current, {
      south: after.getSouth(),
      north: after.getNorth(),
      west: after.getWest(),
      east: after.getEast(),
    });
    // The useLatest refs are stable references; listed to satisfy exhaustive-deps.
  }, [focusBoundsRef, focusIntentRef, focusLocationRef, onFocusAppliedRef]);

  useEffect(() => {
    let disposed = false;
    const badges = badgesRef.current;
    async function createMap() {
      if (!mapElement.current || mapRef.current) return;
      try {
        // The map bundle is loaded lazily. If it (or the tile layer) cannot
        // start — blocked script, offline tile host, runtime error — the map
        // must degrade to a visible text alternative instead of an empty box.
        const L = await import("leaflet");
        if (disposed || !mapElement.current) return;
        leafletRef.current = L;
        // Shareable viewport (?lat&lng&zoom, read ONCE here): a ?lat&lng&zoom
        // deep link reproduces the exact view as the FIRST setView — Leaflet
        // never paints a Rome/13 frame first — with the Rome/13 fallback when
        // no valid view was supplied. Subsequent pan/zoom is owned by the map
        // and mirrored back via onViewChange (no re-apply on prop change).
        const start = initialViewRef.current;
        const map = L.map(mapElement.current, { zoomControl: false, scrollWheelZoom: true })
          .setView(start ? [start.lat, start.lng] : [41.9028, 12.4964], start ? start.zoom : 13);
        // Geolocation button (t_18259daa, CEO): a custom Leaflet control
        // that must render ABOVE the zoom buttons ("sopra i tasti
        // aumenta/diminuisci zoom"). Leaflet stacks same-corner controls
        // with `flex-direction: column-reverse` on bottom corners, so the
        // LAST control added renders on TOP — the zoom control is added
        // first, then this control. The button lives outside the React
        // tree; the click handler reads the CURRENT toggle through a ref
        // (same pattern as onPickRef), and aria-pressed is written
        // directly on the element.
        const GeoLocateControl = L.Control.extend({
          options: { position: "bottomright" },
          onAdd() {
            const container = document.createElement("div");
            container.className = "leaflet-bar leaflet-control osm-geolocate";
            const button = document.createElement("button");
            button.type = "button";
            button.className = "osm-geolocate-btn";
            button.setAttribute("aria-pressed", "false");
            button.setAttribute("aria-label", geoLabelRef.current);
            button.title = geoLabelRef.current;
            // Locate icon (decorative — the aria-label carries the name).
            button.innerHTML =
              '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/></svg>';
            container.appendChild(button);
            geoButtonRef.current = button;
            // Fallback (geolocation unsupported / not allowed in this
            // context): hide the button instead of failing on click.
            if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
              button.hidden = true;
            }
            // The click must NEVER reach the map handler (which would open
            // the coordinate picker) or start a drag — stop propagation.
            button.addEventListener("click", (event) => {
              L.DomEvent.stopPropagation(event);
              event.stopPropagation?.();
              geoToggleRef.current();
            });
            return container;
          },
        });
        L.control.zoom({ position: "bottomright" }).addTo(map);
        new GeoLocateControl().addTo(map);
        // Native distance scale bar (Batch C, zero new dependency — Leaflet
        // ships L.control.scale in the core package). "topleft" is the only
        // corner with nothing else: .map-legend is CSS-absolute at the
        // panel's bottom-left and bottomright already stacks the zoom +
        // geolocate controls. imperial:false — this is a European/OSM-sourced
        // public dataset, so metric only (no dual-unit clutter).
        L.control.scale({ position: "topleft", imperial: false, maxWidth: 120 }).addTo(map);
        // Tiles are served through the same-origin tile proxy
        // (/api/tiles/{z}/{x}/{y}.png, see docs/OSM_INTEGRATION.md): the
        // client never hotlinks a tile server directly, the upstream request
        // carries an identifying User-Agent and the end user's Referer, and
        // responses are cached server-side. The upstream provider is switched
        // with the TILE_PROVIDER_URL environment variable, no rebuild needed.
        L.tileLayer("/api/tiles/{z}/{x}/{y}.png", {
          maxZoom: 19,
          // The default desktop GridLayer eagerly updates during pan/zoom and
          // keeps two extra tile rings (roughly 80 tiles on a 1400×900 view).
          // This is a same-origin, rate-limited proxy: wait for the gesture
          // to settle, skip intermediate smooth-zoom levels, and retain one
          // ring for a smooth pan without the request burst.
          updateWhenIdle: true,
          updateWhenZooming: false,
          keepBuffer: 1,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a> &middot; <a href="https://www.openstreetmap.org/fixthemap">Fix the map</a>',
        }).addTo(map);
        markersRef.current = L.layerGroup().addTo(map);
        // Dense individual views (> CANVAS_MARKER_THRESHOLD at z >= 12): ONE
        // shared canvas for the non-selected camera markers, in its own pane
        // between the FOV overlay (400, pointer-events:none) and the divIcon
        // marker pane (600), so the selected divIcon and the grid badges stay
        // on top. The canvas is a visual duplicate of the records the side
        // list exposes as text — hidden from assistive tech like the FOV pane.
        const canvasPane = map.createPane?.(CAMERA_CANVAS_PANE);
        if (canvasPane) {
          canvasPane.style.zIndex = "450";
          canvasPane.setAttribute("aria-hidden", "true");
        }
        canvasRendererRef.current = L.canvas({ padding: 0.5, pane: canvasPane ? CAMERA_CANVAS_PANE : "overlayPane" });
        // Field-of-view layer (t_f8b775ec): separate group so the cones and
        // circles can be cleared/redrawn without touching the markers. The
        // default renderer draws paths into the overlayPane, which sits
        // BELOW the marker pane in Leaflet's z-index stack — the wedge is
        // always under the marker icon, never on top of it.
        fovLayerRef.current = L.layerGroup().addTo(map);
        // User-location layer (t_18259daa): separate group for the
        // geolocation dot + accuracy circle so the marker reconcile and the
        // FOV redraws never touch it.
        userLayerRef.current = L.layerGroup().addTo(map);
        // A11y (t_f8b775ec, project directive): the FOV geometry is purely
        // decorative — the same information is available as TEXT inside the
        // marker popup (popupHtmlFor renders "Field of view: NE 45°" when a
        // direction exists). Marking the whole overlay pane aria-hidden
        // removes every path (cones AND circles) from the accessibility
        // tree; markers live in a separate pane and stay exposed.
        map.getPane?.("overlayPane")?.setAttribute?.("aria-hidden", "true");
        // Empty-map click (PR #326 UX — kept strictly): the coordinate
        // picker opens on EVERY empty click as a direct shortcut to
        // reporting a precise position. Marker clicks never reach this
        // handler (they stop propagation in the marker population effect),
        // so the picker can never replace a marker popup. Leaflet does not
        // fire click after a drag, so panning/zooming stays silent.
        map.on("click", handleMapClick);
        // Community action widget mount (ADR 0021 §3, FASE 3 UI): when a
        // marker popup opens, render the compact widget into its mount node
        // (a separate React root — see lib/popup-actions). The pick popup
        // has no mount node and is skipped; popupclose unmounts the root so
        // a destroyed Leaflet popup never leaks a React tree.
        //
        // Popup lifecycle (t_33b82720): the same handler tracks WHICH
        // record's popup is open (activePopupIdRef) so a marker rebuild can
        // restore exactly that popup — never a random one.
        map.on("popupopen", (event: { popup?: import("leaflet").Popup }) => {
          const content = event.popup?.getElement?.();
          // P2-9 (review 2026-08-07): the Leaflet popup is a plain div —
          // announce it as a dialog and label it with the record title (or
          // the picker heading) so assistive tech treats it as a modal-ish
          // surface, not anonymous content.
          content?.setAttribute?.("role", "dialog");
          const heading = content?.querySelector?.("h3")?.textContent;
          if (heading) content?.setAttribute?.("aria-label", heading);
          const node = content?.querySelector?.(".osm-popup-community");
          // M01 R4: no community mount node means the balloon belongs to the
          // MAP (the coordinate picker). Track ITS Popup instance — the only
          // handle on an open picker — so applyPopupFit can refresh the
          // geometry on a real resize, exactly like the retained markers. A
          // marker popup clears it: the map keeps one popup at a time.
          if (!node) {
            pickPopupRef.current = event.popup ?? null;
            return;
          }
          pickPopupRef.current = null;
          const raw = node.getAttribute("data-record-id");
          const id = raw ? Number(raw) : NaN;
          if (!Number.isInteger(id) || id <= 0) return;
          activePopupIdRef.current = id;
          const camera = camerasRef.current.find((item) => item.id === id);
          try {
            mountPopupActions(
              node as HTMLElement,
              id,
              camera
                ? {
                    like: camera.usefulCount,
                    confirm: camera.confirmCount,
                    gone: camera.goneCount,
                    problem: camera.problemCount,
                    privacy: camera.privacyCount,
                  }
                : undefined,
            );
          } catch (error) {
            console.error("popup action widget mount failed", error);
          }
        });
        map.on("popupclose", (event?: { popup?: import("leaflet").Popup }) => {
          // The picker was dismissed (× / click outside): forget the instance
          // so a later resize never touches a closed balloon.
          if (event?.popup && pickPopupRef.current === event.popup) pickPopupRef.current = null;
          unmountPopupActions();
          // The user closed the popup (close button / click outside): the
          // rebuild must not re-open it afterwards. A popup closed by the
          // rebuild's own clearLayers (rebuildingRef) is NOT a user action
          // — the active id survives so the popup can be restored when its
          // record is visible again.
          if (!rebuildingRef.current) activePopupIdRef.current = null;
        });
        // Popup fit on resize (M01): the map box changes with rotation, the
        // keyboard or the desktop breakpoint while a balloon is open. Leaflet
        // fires "resize" after its own invalidateSize, so the balloon and its
        // autopan padding are re-derived here and handed to the KEPT markers
        // (see applyPopupFit — never an auto-open, never a lifecycle change).
        // Order matters (R1): the ref must be set BEFORE anything that reads
        // it, and the initial fit must run with the real map object.
        mapRef.current = map;
        // Sync the zoom state with the view the map actually starts at (the
        // setView above ran before the moveend/zoomend listener below exists).
        setMapZoom(map.getZoom());
        // The listener ignores Leaflet's event object — passing it straight
        // through would be mistaken for a map argument.
        map.on("resize", () => applyPopupFit());
        // R1: fit the freshly created map NOW, so the very first balloon (and
        // the CSS height budget) already match the real surface.
        applyPopupFit(map);
        // The layer group now exists: the marker-population effect can run
        // (it also depends on this flag, see the state declaration above).
        // Must be set AFTER markersRef so the effect never observes a ready
        // flag with a missing layer.
        setMapReady(true);
        // moveend fires after every pan/zoom settles; zoomend is redundant
        // with it in Leaflet but cheap to listen to as a belt-and-braces
        // trigger. The list refresh is debounced so a drag never spams it.
        map.on("moveend zoomend", () => {
          // Zoom is read synchronously (cheap) so the FOV layer can cross
          // the FOV_MIN_ZOOM threshold immediately; the bounds/list update
          // below stays debounced at its usual cadence.
          setMapZoom(map.getZoom());
          if (boundsTimerRef.current !== null) window.clearTimeout(boundsTimerRef.current);
          boundsTimerRef.current = window.setTimeout(() => emitBounds(true), BOUNDS_DEBOUNCE_MS);
        });
        // The initial viewport (Rome) is emitted below, then the readiness-aware
        // focus effect (which depends on `mapReady`) applies any focus that was
        // already present — including a valid area that arrived BEFORE the lazy
        // Leaflet import resolved (R1). Framing lives in ONE place (applyFocus).
        window.setTimeout(() => map.invalidateSize(), 100);
        // Initial viewport: the sidebar list must match the first frame.
        emitBounds();
      } catch {
        if (!disposed) setMapUnavailable(true);
      }
    }
    createMap();
    return () => {
      disposed = true;
      if (boundsTimerRef.current !== null) {
        window.clearTimeout(boundsTimerRef.current);
        boundsTimerRef.current = null;
      }
      mapRef.current?.remove(); mapRef.current = null; markersRef.current = null; fovLayerRef.current = null; markersByIdRef.current = null; pickPopupRef.current = null; canvasRendererRef.current = null; dotPaletteRef.current = null;
      userLayerRef.current = null; geoButtonRef.current = null; geoActiveRef.current = false;
      badges.clear();
      // Reset the ready flag so a StrictMode remount (or any future
      // recreate) re-runs the population effect against the fresh layer
      // group — otherwise mapReady stays true, the deps do not change and
      // the new map would render with an empty marker pane again.
      setMapReady(false);
    };
  }, [emitBounds, handleMapClick, applyPopupFit, camerasRef, initialViewRef]);

  // Marker population depends on the camera list, the click handler, the
  // viewport culling rectangle and the CURRENT ZOOM (the grid-vs-individual
  // decision reads it) — NOT on the selection. Rebuilding every marker on
  // each selection change would recreate N Leaflet DOM nodes per click; the
  // selection is applied by the dedicated effect below.
  //
  // B06: `selectedId` IS a dependency. The reconcile already materialises the
  // selected record as an individual marker even when the rest of the view is
  // aggregated (the selected-overlay block) — but only when the effect re-runs.
  // Selecting an AGGREGATED sidebar row changes only `selectedId`, so without
  // this dependency the marker was never created and the selection effect
  // found nothing (0 markers / no popup). The reconcile is a DIFF (no
  // clearLayers), so a selection re-run touches no DOM node that did not
  // actually change and keeps identity/popup state.
  //
  // `mapReady` guards the first run: leaflet is imported lazily, so at
  // mount `leafletRef.current` is null and the effect must no-op; once the
  // map creation effect flips the flag, this effect re-runs and populates
  // the markers even when `cameras` never changes identity (prototype seed
  // with an unreachable/empty API — the t_eb2e33a3 marker-pane regression
  // after #202: the sidebar listed the records while .leaflet-marker-pane
  // stayed empty because the effect had early-returned before the import
  // resolved and no later render re-triggered it).
  //
  // t_26ce96f3 (CEO 2026-08-05, "visualizzazione lenta" with 7.374+
  // points): two changes over the QA#5 F3 culling.
  //
  //  VIEWPORT-FIRST — the OLD first paint materialised EVERY record: at
  //  mount viewportBounds is null, recordsInBounds(null) returns the full
  //  dataset and the effect created 7.374 divIcon DOM nodes before the
  //  first emitBounds culled them (measured: 7.378 nodes at z5, pan fell
  //  to ~6-14 fps). Now bounds === null renders an EMPTY pane: the first
  //  emitBounds arrives one frame after the map is created (end of
  //  createMap), so the wait is invisible, and the full dataset is NEVER
  //  materialised. The sidebar list keeps its "never blank" contract
  //  (recordsInBounds(records, null) — text, cheap).
  //
  //  PIXEL-GRID AGGREGATION — zero new libraries (project directive): above the
  //  density threshold (or below GRID_MAX_ZOOM) markersForViewport buckets
  //  the visible records into 48px screen cells; each cell renders ONE
  //  badge divIcon with the count, and clicking it zooms in 2 levels toward
  //  the centroid (the rebuild then shows smaller cells or individual
  //  markers). Individual markers (popup + tooltip + click->select) render
  //  only when the visible set is small (<= MAX_INDIVIDUAL_MARKERS) or the
  //  zoom is high (>= GRID_MAX_ZOOM). No record is lost: every visible
  //  record lands in exactly one cell, and a deep-linked selectedId is
  //  ALWAYS rendered as an individual marker on top of the grid (see the
  //  selected-overlay block below), so ?focus=ID keeps its popup.
  //
  //  RECONCILE, NOT clearLayers (P0 t_bb310428 — popup flicker): the OLD
  //  rebuild called layer.clearLayers() on every viewport/cameras/grid
  //  change, which DESTROYED every marker DOM node — including the one
  //  with the open popup. Leaflet closed the popup (popupclose fired),
  //  React mounted the community widget, then the restore logic re-opened
  //  it (popupopen fired again): measured as popup destroy/recreate around
  //  288ms/518ms after a click, with the widget buttons resetting. This
  //  effect now DIFFS the desired set against the existing markers: kept
  //  markers (same record id still visible) are NEVER removed, so an open
  //  popup survives the rebuild with its DOM intact — zero close/reopen,
  //  zero widget resets. Only markers that genuinely leave the desired set
  //  (record out of view / filtered out / aggregated into a cell) are
  //  removed, and only they can close a popup — and that close is the
  //  rebuild path (rebuildingRef), so the active popup is restored when
  //  the record comes back into view.
  // ONE viewport split per (cameras, bounds, zoom) change, shared by the
  // marker reconcile and the field-of-view layer (it used to be computed
  // twice per change). Viewport-first: null bounds -> empty.
  const viewportCenterLng = viewportBounds ? viewportCenterLongitude(viewportBounds) : 0;
  const viewport = useMemo(
    () => markersForViewport(cameras, viewportBounds, mapZoom, viewportCenterLng),
    [cameras, viewportBounds, mapZoom, viewportCenterLng],
  );

  useEffect(() => {
    const L = leafletRef.current; const layer = markersRef.current; if (!L || !layer || !mapReady) return;
    rebuildingRef.current = true;
    try {
      // Balloon geometry for THIS surface (M01): read once per rebuild so
      // every marker created here starts with dimensions that fit the map.
      const geometry = measuredPopupGeometry(mapRef.current);
      // B03: the world COPY the map is showing. Geometry is placed on that
      // copy, so a dateline-crossing view (raw 170..190) renders records from
      // BOTH sides near the centre instead of one side projecting off the
      // visible copy (Leaflet projects longitude linearly, no wrap).
      const centerLng = viewportCenterLng;
      const positionOf = (camera: MapCamera): [number, number] => [camera.latitude, longitudeInCopy(camera.longitude, centerLng)];
      // 1) Desired set: grid badges (keyed by 48px cell) + individual
      //    markers (keyed by record id) + the selected-overlay marker.
      const desiredBadges = new Map<string, { lat: number; lng: number; count: number }>();
      const desiredMarkers = new Map<number, MapCamera>();
      // P1-6: the viewport-visible set, needed OUTSIDE the bounds branch to
      // classify popup-close reasons (out-of-view vs filter vs grid cell).
      let visible: MapCamera[] = [];
      if (viewportBounds) {
        visible = viewport.visible;
        const { cells, individual } = viewport;
        cells.forEach((cell) => desiredBadges.set(`${cell.x}:${cell.y}`, { lat: cell.centroidLat, lng: cell.centroidLng, count: cell.count }));
        individual.forEach((camera) => desiredMarkers.set(camera.id, camera));
        // Deep-link contract (t_26ce96f3): the selected record is ALWAYS
        // rendered as an individual marker, even when the rest of the view
        // is aggregated into a grid cell — a ?focus=ID deep link must be
        // visible and its popup must open.
        //
        // D1 (review A, pre-existing): the record whose popup is OPEN is
        // pinned too. A tap runs `onSelect(id)` (parent state, committed
        // later) + `openPopup()` (synchronous), so a reconcile fired in the
        // settle window — the initial viewport/data arrival, or the debounced
        // emitBounds after the popup's own autopan — saw a selectedIdRef that
        // had not caught up yet, aggregated the view, removed the tapped
        // marker and dropped the restore intent: the balloon vanished with no
        // user action. Pinning the OPEN popup's record keeps its marker alive
        // while the record is visible; it is NOT a pin for offscreen records —
        // `visible` is the current viewport rectangle, so a real pan/zoom out
        // of view still removes it and closes the popup (user action).
        const pinned = [selectedIdRef.current, activePopupIdRef.current];
        for (const pinnedId of pinned) {
          if (pinnedId === null || desiredMarkers.has(pinnedId)) continue;
          const camera = visible.find((item) => item.id === pinnedId);
          if (camera) desiredMarkers.set(pinnedId, camera);
        }
      }
      // 2) Reconcile badges. Badges never carry popups, so removing/
      //    recreating them on zoom/density changes is popup-safe; a kept
      //    badge only updates its count label when the count changed.
      const badges = badgesRef.current;
      for (const [key, badge] of badges) {
        if (!desiredBadges.has(key)) {
          layer.removeLayer(badge);
          badges.delete(key);
        }
      }
      for (const [key, spec] of desiredBadges) {
        const existing = badges.get(key);
        if (existing) {
          // B03: keep a retained badge on the visible world copy (a pan across
          // the dateline moves it without a count change).
          existing.setLatLng?.([spec.lat, spec.lng]);
          const el = existing.getElement?.();
          const text = el?.querySelector?.(".osm-grid-badge")?.textContent;
          if (text !== String(spec.count)) {
            existing.setIcon(buildGridBadgeIcon(L, spec.count));
            existing.setTooltipContent(t.gridBadgeTooltip(spec.count));
            el?.setAttribute?.("aria-label", t.gridBadgeLabel(spec.count));
          }
        } else {
          const badge = L.marker([spec.lat, spec.lng], {
            icon: buildGridBadgeIcon(L, spec.count),
            title: t.gridBadgeTooltip(spec.count),
          });
          badge.bindTooltip(t.gridBadgeTooltip(spec.count), { direction: "top", offset: [0, -16] });
          const zoomToBadge = () => {
            const map = mapRef.current;
            if (!map) return;
            map.setView([spec.lat, spec.lng], map.getZoom() + 2, { animate: true });
          };
          badge.on("click", (event) => {
            // P0 popup contract: a grid badge is NOT empty map space — stop
            // the click from bubbling to the map handler, which would open
            // the coordinate picker OVER the zoom animation (review
            // 2026-08-07, P0-1). Same pattern as the individual marker.
            L.DomEvent.stopPropagation(event);
            zoomToBadge();
          });
          // B07: the badge is a focusable role=button Leaflet marker, so
          // Enter/Space must run the SAME zoom action as a click. Stop the key
          // event's propagation + default so the map's empty-click report
          // shortcut never fires from bubbling and the page does not scroll.
          badge.on("keydown", (event) => {
            const key = event.originalEvent?.key;
            if (key !== "Enter" && key !== " ") return;
            L.DomEvent.stopPropagation(event);
            event.originalEvent?.preventDefault?.();
            zoomToBadge();
          });
          badge.addTo(layer);
          badge.getElement?.()?.setAttribute?.("aria-label", t.gridBadgeLabel(spec.count));
          badges.set(key, badge);
        }
      }
      // 3) Reconcile individual markers (popup-bearing).
      const byId = markersByIdRef.current ?? new Map<number, MarkerEntry>();
      // Canvas mode (perf, see CANVAS_MARKER_THRESHOLD): a dense individual
      // view draws the non-selected records on the shared canvas. The
      // SELECTED record and the record whose popup is open (D1 pin) always
      // stay focusable divIcons, so the focus ring / aria / selection styling
      // and the popup are exactly the divIcon ones.
      const renderer = canvasRendererRef.current;
      const canvasMode = renderer !== null && desiredMarkers.size > CANVAS_MARKER_THRESHOLD;
      const kindFor = (id: number): MarkerEntry["kind"] => (
        !canvasMode || id === selectedIdRef.current || id === activePopupIdRef.current || byId.get(id)?.marker.isPopupOpen?.()
          ? "icon"
          : "dot"
      );
      // Palette resolved lazily, ONCE per map, the first time a dot is drawn
      // (getComputedStyle is skipped entirely for sparse views).
      const dotPalette = () => (dotPaletteRef.current ??= readDotPalette(mapRef.current?.getContainer?.()));
      const createEntry = (camera: MapCamera, kind: MarkerEntry["kind"], isSelected: boolean, popupFit: PopupGeometry): MarkerEntry => {
        const id = camera.id;
        if (kind === "dot" && renderer) {
          // Canvas marker: tooltip + click only. No popup is bound (Leaflet's
          // bindPopup would open a balloon on the dot that the promotion
          // below immediately destroys) — the click PROMOTES the record to a
          // divIcon entry, which carries the lazy popup.
          const dot = createCameraDot(L, positionOf(camera), {
            ...cameraDotStyle(camera, dotPalette()),
            renderer,
            pane: renderer.options?.pane,
            interactive: true,
            bubblingMouseEvents: false,
          });
          const dotEntry: MarkerEntry = { marker: dot, kind: "dot", camera, content: () => "" };
          dot.bindTooltip(markerTooltipHtml(camera), { direction: "top", offset: [0, -12] });
          dot.on("click", (event) => {
            // Never the coordinate picker (same contract as the divIcon).
            L.DomEvent.stopPropagation(event);
            onSelect(id);
            const live = markersByIdRef.current;
            const current = live?.get(id);
            if (!live || !current) return;
            let target = current;
            if (current.kind === "dot") {
              layer.removeLayer(current.marker);
              target = createEntry(current.camera, "icon", true, measuredPopupGeometry(mapRef.current));
              target.marker.addTo(layer);
              live.set(id, target);
            }
            if (!target.marker.isPopupOpen()) target.marker.openPopup();
            activePopupIdRef.current = id;
          });
          return dotEntry;
        }
        const marker = L.marker(positionOf(camera), { icon: buildMarkerIcon(L, camera, isSelected), title: camera.title });
        marker.bindTooltip(markerTooltipHtml(camera), { direction: "top", offset: [0, -12] });
        // Lazy popup content (perf): Leaflet calls this only when the popup
        // is rendered — the HTML (and its formatPublicDate) is never built for
        // markers nobody opens. It reads the entry's CURRENT camera and the
        // CURRENT popupHtmlFor, so a refreshed record / locale shows on open.
        const entry: MarkerEntry = {
          marker,
          kind: "icon",
          camera,
          content: () => (popupHtmlForRef.current ? popupHtmlForRef.current(entry.camera) : defaultPopupHtml(entry.camera)),
        };
        marker.bindPopup(entry.content, {
          // Balloon geometry (M01): identical options to the coordinate
          // picker — ONE helper, derived from the actual map surface.
          maxWidth: popupFit.maxWidth,
          minWidth: popupFit.minWidth,
          autoPan: true,
          className: "osm-camera-popup",
          // Clipping fix (empirical review 2026-08-07): markers near the map
          // top opened a popup cut off above the container edge (title
          // invisible, top=-72px). keepInView forces the popup fully inside
          // the map bounds; autoPanPadding gives the view margin so the
          // balloon never sits flush against an edge.
          keepInView: true,
          autoPanPadding: popupFit.autoPanPadding,
          autoPanPaddingBottomRight: popupFit.autoPanPaddingBottomRight,
        });
        // Keyboard accessibility (P2-9, review 2026-08-07): Leaflet markers
        // are focusable (role=button, tabindex) but had no keydown handler
        // — Enter/Space left keyboard users in a focus trap. Open the popup
        // and select the record exactly like a click does.
        marker.on("keydown", (event) => {
          const key = event.originalEvent?.key;
          if (key !== "Enter" && key !== " ") return;
          L.DomEvent.stopPropagation(event);
          event.originalEvent?.preventDefault?.();
          onSelect(id);
          if (!marker.isPopupOpen()) marker.openPopup();
          activePopupIdRef.current = id;
        });
        // Popup lifecycle (t_33b82720): stop the click from bubbling to the
        // map — Leaflet bubbles marker clicks by default, and the map click
        // handler would open the coordinate picker OVER the marker popup
        // (the "popup appears and disappears" report). Open idempotently:
        // one click opens once and stays open; a second click on the SAME
        // marker keeps it open (the default bindPopup toggle is neutralised
        // by re-opening here); a click on another marker transfers the
        // popup once.
        marker.on("click", (event) => {
          L.DomEvent.stopPropagation(event);
          onSelect(id);
          if (!marker.isPopupOpen()) marker.openPopup();
          // D1: record the OPEN popup synchronously, at the user action.
          // The popupopen handler also sets this from the community mount
          // node, but that mounts only when the popup carries the widget —
          // the rebuild pin must not depend on the popup's HTML shape.
          activePopupIdRef.current = id;
        });
        return entry;
      };
      // P1-6 (review 2026-08-07): a record can leave the desired set for
      // THREE different reasons — out of view (pan), filtered out
      // (data-driven), or aggregated into a grid cell. Only the FIRST
      // must keep the popup-restore intent: a filter change or grid
      // aggregation is not a pan, and restoring the popup when the record
      // comes back would be an auto-open the user never asked for. Track
      // the visible set (viewport-arriving) separately from the cameras
      // prop (post-filter) to tell them apart.
      const visibleIds = new Set(visible.map((item) => item.id));
      // Built lazily, only when a marker is actually removed (O(1) lookups
      // instead of a cameras.some scan per removed marker).
      let cameraIds: Set<number> | null = null;
      for (const [id, entry] of byId) {
        const camera = desiredMarkers.get(id);
        if (!camera) {
          // The record left the view / the filters / the grid threshold:
          // remove ONLY this marker. If its popup was open, Leaflet closes it —
          // rebuildingRef keeps activePopupIdRef so it is restored when the
          // record comes back INTO VIEW; but a filter-driven or grid-cell
          // removal must NOT survive (no auto-open on filter reset / zoom).
          cameraIds ??= new Set(cameras.map((item) => item.id));
          const stillInCameras = cameraIds.has(id);
          const stillVisible = visibleIds.has(id);
          layer.removeLayer(entry.marker);
          byId.delete(id);
          if (!stillInCameras || stillVisible) {
            // Data-driven removal (filtered out) or grid aggregation:
            // drop the restore intent — the popup must not re-open on its
            // own when the record reappears (P1-5/P1-6, review 2026-08-07).
            if (activePopupIdRef.current === id) activePopupIdRef.current = null;
          }
        } else {
          const kind = kindFor(id);
          if (entry.kind !== kind) {
            // Render-path swap (canvas threshold crossed, or a record became
            // / stopped being the selected one). Never the open-popup record:
            // kindFor pins it as an icon, so no balloon is closed here.
            layer.removeLayer(entry.marker);
            const swapped = createEntry(camera, kind, id === selectedIdRef.current, geometry);
            swapped.marker.addTo(layer);
            byId.set(id, swapped);
            continue;
          }
          // B03: keep the retained marker on the visible world copy — a pan
          // across the dateline moves it even when the record is unchanged.
          entry.marker.setLatLng?.(positionOf(camera));
          if (entry.camera === camera) continue;
          // Kept marker with refreshed data: update IN PLACE. An open popup
          // keeps its DOM — setPopupContent swaps the content without
          // closing, so no popupclose/popupopen churn (P0 t_bb310428). The
          // swap destroys the community widget's mount node though, so when
          // this marker's popup is currently OPEN we must remount the
          // React root on the fresh node (P0-3, review 2026-08-07) — the
          // widget would otherwise vanish mid-view until close/reopen.
          //
          // Perf: the popup content is LAZY (entry.content reads entry.camera
          // when Leaflet renders it), so a CLOSED popup needs no refresh — it
          // picks the new data up on its next open. The tooltip and icon are
          // only rebuilt when the fields they render actually changed.
          const previous = entry.camera;
          entry.camera = camera;
          if (previous.title !== camera.title || previous.kind !== camera.kind) {
            entry.marker.setTooltipContent(markerTooltipHtml(camera));
          }
          if (previous.status !== camera.status) {
            if (entry.kind === "icon") {
              (entry.marker as import("leaflet").Marker).setIcon(buildMarkerIcon(L, camera, camera.id === selectedIdRef.current));
            } else {
              (entry.marker as import("leaflet").CircleMarker).setStyle(cameraDotStyle(camera, dotPalette()));
            }
          }
          if (entry.kind === "icon" && (entry.marker.isPopupOpen?.() || activePopupIdRef.current === id)) {
            // Popup.setContent (not Marker.setPopupContent, whose typings
            // reject a function) keeps the content LAZY and re-renders the
            // open balloon in place — no popupclose/popupopen churn.
            entry.marker.getPopup()?.setContent(entry.content);
            const openElement = entry.marker.getPopup?.()?.getElement?.();
            const freshNode = openElement?.querySelector?.(".osm-popup-community");
            if (freshNode) {
              try {
                mountPopupActions(freshNode as HTMLElement, id, {
                  like: camera.usefulCount,
                  confirm: camera.confirmCount,
                  gone: camera.goneCount,
                  problem: camera.problemCount,
                  privacy: camera.privacyCount,
                });
              } catch (error) {
                console.error("popup action widget remount failed", error);
              }
            }
          }
        }
      }
      for (const [id, camera] of desiredMarkers) {
        if (byId.has(id)) continue;
        const entry = createEntry(camera, kindFor(id), camera.id === selectedIdRef.current, geometry);
        entry.marker.addTo(layer);
        byId.set(id, entry);
      }
      markersByIdRef.current = byId;
      // 4) Deep-link ?focus (t_26ce96f3, popup lifecycle t_33b82720): the
      //    selected popup opens ONCE per focus value — the first rebuild
      //    after the pan (the selected-overlay marker above). Later
      //    moveend rebuilds must NOT reopen it: that unconditional open on
      //    every rebuild was the "pan/zoom makes popups appear" bug with a
      //    ?focus deep link.
      const current = selectedIdRef.current;
      const focus = focusLocationRef.current;
      let focusOpened = false;
      if (focus) {
        const focusKey = `${focus.latitude},${focus.longitude}`;
        if (focusPopupShownRef.current !== focusKey) {
          // Popup policy (PR #326): a focus location only opens a popup
          // when a record is actually selected — a null selection (no
          // deep link, selection filtered out) never auto-opens.
          const focusEntry = current !== null ? byId.get(current) : undefined;
          if (focusEntry) {
            focusEntry.marker.openPopup();
            focusPopupShownRef.current = focusKey;
            focusOpened = true;
          }
        }
      }
      // 5) Popup lifecycle (t_33b82720): restore ONLY the popup that was
      //    closed BY THIS REBUILD (its marker was removed and is back in
      //    view). A popup on a KEPT marker is untouched (still open, DOM
      //    intact); a popup closed by the user stays closed
      //    (activePopupIdRef was cleared by its popupclose). If the focus
      //    just opened its own popup, it wins (explicit navigation intent).
      const restoreId = activePopupIdRef.current;
      if (restoreId != null && !focusOpened) {
        const restoreEntry = byId.get(restoreId);
        if (restoreEntry && !restoreEntry.marker.isPopupOpen()) restoreEntry.marker.openPopup();
      }
    } finally {
      rebuildingRef.current = false;
    }
  }, [cameras, onSelect, mapReady, viewportBounds, viewport, viewportCenterLng, t, selectedId, focusLocationRef, popupHtmlForRef, selectedIdRef]);

  // Field-of-view layer (t_f8b775ec): draw the camera's field of view with
  // native Leaflet only — a ~60°/35 m wedge (L.polygon, points computed by
  // field-of-view.ts trig) for directional cameras with a stored direction,
  // a 360° circle (L.circle) for domes. Performance contracts, same as the
  // marker culling: geometry is drawn ONLY above FOV_MIN_ZOOM and ONLY for
  // records inside the current viewport, so a city-wide zoom never
  // materialises hundreds of paths. The layer is decorative — the overlay
  // pane carries aria-hidden and the same information is textual inside the
  // marker popup (map-popup.ts renders "Field of view: NE 45°"). Colors
  // come from the status CSS classes (.fov-cone.<status>), never from JS.
  useEffect(() => {
    const L = leafletRef.current; const layer = fovLayerRef.current; if (!L || !layer || !mapReady) return;
    layer.clearLayers();
    if (mapZoom < FOV_MIN_ZOOM) return;
    // t_26ce96f3 viewport-first: FOV geometry follows the SAME marker
    // contract (markersForViewport) — never materialise geometry for
    // records before the first bounds, and only for the records that are
    // actually rendered individually (at FOV_MIN_ZOOM=16 the grid is
    // inactive by construction: GRID_MAX_ZOOM=14 < 16).
    const centerLng = viewportCenterLng;
    const { visible } = viewport;
    visible.forEach((camera) => {
      const lng = longitudeInCopy(camera.longitude, centerLng);
      // Same whitelist as buildMarkerIcon: only public statuses may style a
      // field-of-view shape.
      const statusClass = isPublicStatus(camera.status) ? camera.status : "";
      if (isDomeKind(camera.kind)) {
        // Dome: 360° vision — a circle around the marker (same radius as the
        // wedge, so both render at the same visual scale).
        L.circle([camera.latitude, lng], {
          radius: fovCircleRadiusMeters(),
          className: `fov-cone fov-circle ${statusClass}`,
          interactive: false,
          weight: 1,
          opacity: 0.55,
          fillOpacity: 0.3,
        }).addTo(layer);
      } else if (typeof camera.direction === "number" && Number.isFinite(camera.direction)) {
        // Directional camera with a known bearing: the cone points TOWARDS
        // the direction the camera looks (vertex on the marker).
        const points = fovPolygonPoints(camera.latitude, lng, camera.direction);
        L.polygon(points, {
          className: `fov-cone ${statusClass}`,
          interactive: false,
          weight: 1,
          opacity: 0.55,
          fillOpacity: 0.3,
        }).addTo(layer);
      }
    });
  }, [mapReady, mapZoom, viewport, viewportCenterLng]);

  // Selection: swap the `selected` class only on the previously and the
  // newly selected marker (two setIcon calls, no layer rebuild). When the
  // selection comes from the sidebar list (or a deep link) the marker is
  // panned into view and its popup opens — the reverse direction of the
  // marker click, which already selects + opens the popup natively.
  // P0 t_bb310428: opening is IDEMPOTENT — a marker click already opened
  // the popup, so the selection effect must not re-open it (that second
  // open was the measured double popupopen after a click).
  useEffect(() => {
    const L = leafletRef.current; const byId = markersByIdRef.current; if (!L || !byId) return;
    const prev = prevSelectedIdRef.current;
    if (prev === selectedId) return;
    // Only divIcon entries carry the selection class: in canvas mode the
    // reconcile (which runs first, it also keys on selectedId) has already
    // demoted the previous selection to a dot and promoted the new one.
    if (prev !== null) {
      const prevEntry = byId.get(prev);
      if (prevEntry?.kind === "icon") (prevEntry.marker as import("leaflet").Marker).setIcon(buildMarkerIcon(L, prevEntry.camera, false));
    }
    const nextEntry = selectedId !== null ? byId.get(selectedId) : undefined;
    if (nextEntry) {
      if (nextEntry.kind === "icon") (nextEntry.marker as import("leaflet").Marker).setIcon(buildMarkerIcon(L, nextEntry.camera, true));
      const map = mapRef.current;
      if (map) {
        const latlng = nextEntry.marker.getLatLng();
        if (!map.getBounds().contains(latlng)) map.panTo(latlng);
        if (!nextEntry.marker.isPopupOpen()) nextEntry.marker.openPopup();
      }
    }
    prevSelectedIdRef.current = selectedId;
  }, [selectedId]);

  const focusLat = focusLocation?.latitude;
  const focusLng = focusLocation?.longitude;
  const boundsSouth = focusBounds?.south;
  const boundsNorth = focusBounds?.north;
  const boundsWest = focusBounds?.west;
  const boundsEast = focusBounds?.east;
  useEffect(() => {
    const map = mapRef.current;
    // R1: not ready yet (lazy Leaflet import in flight) — the effect re-runs
    // when `mapReady` flips, and `applyFocus` (the shared framing root) then
    // applies the focus that was already present BEFORE readiness, so a valid
    // area is never silently degraded to its centroid.
    if (!map || !mapReady) return;
    applyFocus(map);
    // B01: an administrative place selection frames the AREA (fitBounds,
    // capped at zoom 15); a record ?focus= deep link and a point/address keep
    // the point + zoom fallback. B09: `focusIntent` is a dependency so
    // repeating an identical place (same coordinates) still re-frames.
  }, [focusLat, focusLng, boundsSouth, boundsNorth, boundsWest, boundsEast, focusIntent, mapReady, applyFocus]);
  const label = t.mapLabel;
  const description = t.mapDescription;
  const directoryLink = t.mapDirectoryLink;
  const fallbackTitle = t.mapFallbackTitle;
  const fallbackBody = t.mapFallbackBody;
  const offlineTitle = t.offlineTitle;
  const offlineBody = t.offlineBody;
  const offlineAction = t.offlineAction;

  return <div className="map-region" id="map-region" role="region" aria-label={label} aria-describedby="map-accessibility-description" tabIndex={-1}>
    <p className="sr-only" id="map-accessibility-description">{description} <a href={directoryHref}>{directoryLink}</a>.</p>
    {offline && <div className="offline-state" role="status"><b>{offlineTitle}.</b> {offlineBody} <button type="button" className="text-button" onClick={() => window.location.reload()}>{offlineAction} <span aria-hidden="true">→</span></button></div>}
    {/* Geolocation toast (t_18259daa): a discreet, non-blocking notice for
        permission-denied / location errors. role=status announces it to
        assistive tech; it is inline (never a modal) and only rendered when
        an error exists, so SSR emits nothing. */}
    {geoNotice && <div className="map-geo-notice" role="status">{geoNotice}</div>}
    {mapUnavailable
      ? <div className="map-fallback" role="note"><p className="map-fallback-title">{fallbackTitle}</p><p>{fallbackBody}</p><p><a className="text-button" href={directoryHref}>{directoryLink} <span aria-hidden="true">→</span></a></p></div>
      : <div ref={mapElement} className="live-map" />}
  </div>;
}
