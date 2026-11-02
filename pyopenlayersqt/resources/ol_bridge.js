(() => {
  "use strict";

  // --- Canvas readback performance hint ---
  // OpenLayers does frequent getImageData readbacks for hit-detection during selection.
  // Setting willReadFrequently reduces warnings and can improve performance.
  (function patchCanvasGetContext() {
    try {
      if (!window.OL_WILL_READ_FREQUENTLY) return;
      const orig = HTMLCanvasElement.prototype.getContext;
      if (!orig) return;
      HTMLCanvasElement.prototype.getContext = function(type, attrs) {
        if (type === "2d") {
          attrs = attrs || {};
          if (attrs.willReadFrequently == null) attrs.willReadFrequently = true;
        }
        return orig.call(this, type, attrs);
      };
    } catch (e) {
      // ignore
    }
  })();

const state = {
    map: null,
    layers: new Map(),     // layer_id -> {type, layer, source, selectable}
    layerByObj: new Map(), // layer object -> layer_id (for selection filter)
    qtBridge: null,
    selectInteraction: null,
    dragBox: null,
    vertexMoveInteraction: null,
    vertexModifyInteraction: null,
    translateInteraction: null,
    vertexMoveFeatures: null,
    vertexModifyFeatures: null,
    gradientTranslateDeltas: new Map(),
    base_layer: null,
    viewInteracting: false,
    // Measurement mode state
    measureMode: false,
    measurePoints: [],       // Array of [lon, lat] coordinates
    measureLayer: null,      // Vector layer for measurement features
    measureSource: null,     // Vector source for measurement features
    measureOverlay: null,    // Tooltip overlay
    measureTempFeature: null, // Temporary preview line while moving mouse
    measurePointerMoveKey: null,  // Event listener key for map event
    measureClickKey: null,   // Event listener key for map event
    measureKeyDownKey: null, // Flag for keydown event listener (true/false)
    // Coordinate display state
    coordinateOverlay: null,      // Overlay element for coordinates
    coordinatePointerMoveKey: null, // Event listener key for coordinate display
    // Country boundaries layer
    countryBoundariesLayer: null,
    countryBoundariesLoaded: false,
    countryBoundariesLoadPromise: null,
    countryBoundariesStrokeColor: null,
    hydrologyLayer: null,
    hydrologyLoaded: false,
    hydrologyLoadPromise: null,
    perfEnabled: false,
    readyEmitted: false,
    heldKeys: new Set(),
    mapClickKeySnapshots: new WeakMap(),
  };




  window._pyolqt_state = state;

// Binary transport helpers -------------------------------------------------
//
// Python sends large coordinate/id/color payloads as base64-encoded packed
// arrays instead of JSON lists.  Decoding once into TypedArrays avoids parsing
// millions of JSON tokens and lets the render paths read contiguous memory.
function pyolqt_b64_to_bytes(b64) {
  const binary = atob(b64 || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function pyolqt_b64_to_float64(b64) {
  const bytes = pyolqt_b64_to_bytes(b64);
  return new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8);
}

function pyolqt_b64_to_uint32(b64) {
  const bytes = pyolqt_b64_to_bytes(b64);
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

function pyolqt_b64_to_uint8(b64) {
  const bytes = pyolqt_b64_to_bytes(b64);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function pyolqt_lonlat_pair_from_msg(msg, key) {
  const b64 = msg[key + "_b64"];
  if (b64) {
    const flat = pyolqt_b64_to_float64(b64);
    return [flat[0] || 0, flat[1] || 0];
  }
  return msg[key] || [0, 0];
}

function pyolqt_lonlat_array_from_msg(msg, key, countKey) {
  const b64 = msg[key + "_b64"];
  if (b64) {
    const flat = pyolqt_b64_to_float64(b64);
    return { flat, count: msg[countKey] || Math.floor(flat.length / 2) };
  }
  const coords = msg[key] || [];
  return { coords, count: coords.length };
}

function pyolqt_lonlat_at(payload, i) {
  if (payload.flat) return [payload.flat[i * 2], payload.flat[i * 2 + 1]];
  return payload.coords[i];
}

function pyolqt_float64_values_from_msg(msg, key) {
  return msg[key + "_b64"] ? pyolqt_b64_to_float64(msg[key + "_b64"]) : (msg[key] || []);
}

function pyolqt_b64_to_strings(b64) {
  if (!b64) return null;
  const text = new TextDecoder("utf-8").decode(pyolqt_b64_to_bytes(b64));
  return text.length ? text.split("\0") : [];
}

function pyolqt_bytes_to_b64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function pyolqt_uint32_to_b64(values) {
  const arr = values instanceof Uint32Array ? values : new Uint32Array(values);
  return pyolqt_bytes_to_b64(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
}

function pyolqt_strings_to_b64(values) {
  return pyolqt_bytes_to_b64(new TextEncoder().encode((values || []).join("\0")));
}

function pyolqt_points_from_msg(msg) {
  if (msg.coords_b64) {
    const flat = pyolqt_b64_to_float64(msg.coords_b64);
    return { flat, count: msg.point_count || Math.floor(flat.length / 2) };
  }
  const coords = msg.coords || [];
  return { coords, count: coords.length };
}

function pyolqt_ids_from_msg(msg) {
  if (msg.ids_b64) return pyolqt_b64_to_strings(msg.ids_b64);
  if (msg.feature_ids_b64) return pyolqt_b64_to_strings(msg.feature_ids_b64);
  return msg.feature_ids || msg.ids || [];
}

function pyolqt_indices_from_msg(msg) {
  return msg.indices_b64 ? pyolqt_b64_to_uint32(msg.indices_b64) : (msg.indices || []);
}


// ---- Map extent API (one-shot + debounced watch) ----
function _pyolqt_view_extent_obj() {
  const st = window._pyolqt_state;
  if (!st || !st.map) return null;
  const map = st.map;
  const view = map.getView();
  const mapSize = map.getSize() || [0, 0];
  const extent3857 = view.calculateExtent(mapSize);
  const bl = ol.proj.toLonLat([extent3857[0], extent3857[1]]);
  const tr = ol.proj.toLonLat([extent3857[2], extent3857[3]]);
  return {
    lon_min: bl[0],
    lat_min: bl[1],
    lon_max: tr[0],
    lat_max: tr[1],
    zoom: view.getZoom(),
    resolution: view.getResolution(),
    width_px: mapSize[0],
    height_px: mapSize[1],
  };
}

function cmd_map_get_view_extent(msg) {
  const obj = _pyolqt_view_extent_obj();
  if (!obj) return;
  emitToPython("view_extent", obj);
}

function cmd_perf_set_enabled(msg) {
  state.perfEnabled = !!msg.enabled;
}

const _extentWatch = { enabled: false, token: 0, debounce_ms: 150, timer: null, seq: 0, installed: false };

function _extentWatch_emit_now() {
  const obj = _pyolqt_view_extent_obj();
  if (!obj) return;
  _extentWatch.seq += 1;
  obj.token = _extentWatch.token;
  obj.seq = _extentWatch.seq;
  emitToPython("view_extent_changed", obj);
}

function _extentWatch_schedule() {
  if (!_extentWatch.enabled) return;
  if (_extentWatch.timer) clearTimeout(_extentWatch.timer);
  _extentWatch.timer = setTimeout(() => {
    _extentWatch.timer = null;
    _extentWatch_emit_now();
  }, _extentWatch.debounce_ms);
}

function _extentWatch_install() {
  if (_extentWatch.installed) return;
  const st = window._pyolqt_state;
  if (!st || !st.map) return;
  const map = st.map;
  map.on("moveend", _extentWatch_schedule);
  map.on("change:size", _extentWatch_schedule);
  _extentWatch.installed = true;
}

function cmd_map_set_extent_watch(msg) {
  _extentWatch.enabled = !!msg.enabled;
  _extentWatch.token = (msg.token >>> 0);
  if (msg.debounce_ms != null) _extentWatch.debounce_ms = Math.max(0, msg.debounce_ms | 0);

  _extentWatch_install();
  if (_extentWatch.timer) { clearTimeout(_extentWatch.timer); _extentWatch.timer = null; }

  if (_extentWatch.enabled) {
    _extentWatch_emit_now();
  }
}

function cmd_map_set_view(msg) {
  const st = window._pyolqt_state;
  if (!st || !st.map) return;
  const view = st.map.getView();
  if (!view) return;
  
  const centerLonLat = msg.center_b64 ? pyolqt_lonlat_pair_from_msg(msg, "center") : msg.center;
  if (centerLonLat && Array.isArray(centerLonLat) && centerLonLat.length === 2) {
    const center = lonlat_to_3857(centerLonLat[0], centerLonLat[1]);
    view.setCenter(center);
  }
  
  if (msg.zoom !== null && msg.zoom !== undefined) {
    view.setZoom(msg.zoom);
  }
}


function _fit_options_from_msg(msg) {
  let padding = [24, 24, 24, 24];
  if (Array.isArray(msg.padding_px) && msg.padding_px.length === 4) {
    padding = msg.padding_px.map((v) => Math.max(0, v | 0));
  } else if (msg.padding_px != null) {
    const p = Math.max(0, msg.padding_px | 0);
    padding = [p, p, p, p];
  }

  const options = { padding };
  if (msg.max_zoom != null) options.maxZoom = msg.max_zoom;
  if (msg.duration_ms != null) options.duration = Math.max(0, msg.duration_ms | 0);
  return options;
}

function _entry_data_extent(entry, onlyVisibleFeatures) {
  if (!entry) return null;

  if (entry.type === 'vector') {
    const ext = entry.source.getExtent();
    return ol.extent.isEmpty(ext) ? null : ext;
  }

  if (entry.type === 'raster') {
    const combined = ol.extent.createEmpty();
    let found = false;
    // Extents are recorded before image preloading completes so a following
    // fit_to_data command sees FIFO raster updates immediately.
    for (const ext of entry.extents.values()) {
      if (!ext || ol.extent.isEmpty(ext)) continue;
      ol.extent.extend(combined, ext);
      found = true;
    }
    return found ? combined : null;
  }

  if (entry.type === 'fast_points' || entry.type === 'fast_geopoints') {
    if (!entry.x || entry.x.length === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let found = false;
    for (let i = 0; i < entry.x.length; i++) {
      if (entry.deleted && entry.deleted[i]) continue;
      if (onlyVisibleFeatures && entry.hidden && entry.hidden[i]) continue;
      const x = entry.x[i], y = entry.y[i];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      found = true;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (!found) return null;
    return [minX, minY, maxX, maxY];
  }

  return null;
}

function cmd_map_fit_to_data(msg) {
  const st = window._pyolqt_state;
  if (!st || !st.map) return;
  const map = st.map;
  const view = map.getView();
  if (!view) return;

  const onlyVisibleLayers = msg.only_visible_layers !== false;
  const onlyVisibleFeatures = msg.only_visible_features !== false;
  const requestedLayerIds = Array.isArray(msg.layer_ids) ? new Set(msg.layer_ids.map(String)) : null;

  const combined = ol.extent.createEmpty();
  let hasAny = false;

  for (const [layer_id, entry] of st.layers.entries()) {
    if (requestedLayerIds && !requestedLayerIds.has(String(layer_id))) continue;
    if (onlyVisibleLayers && entry.layer && typeof entry.layer.getVisible === 'function' && !entry.layer.getVisible()) continue;

    const ext = _entry_data_extent(entry, onlyVisibleFeatures);
    if (!ext) continue;

    ol.extent.extend(combined, ext);
    hasAny = true;
  }

  if (!hasAny || ol.extent.isEmpty(combined)) return;

  view.fit(combined, _fit_options_from_msg(msg));
}

function cmd_map_fit_bounds(msg) {
  const st = window._pyolqt_state;
  if (!st || !st.map) return;
  const map = st.map;
  const view = map.getView();
  if (!view) return;

  const b = msg && msg.bounds;
  if (!Array.isArray(b) || b.length !== 2) return;
  const a = b[0], c = b[1];
  if (!Array.isArray(a) || a.length !== 2 || !Array.isArray(c) || c.length !== 2) return;

  const extent = extent_from_bounds(b);
  view.fit(extent, _fit_options_from_msg(msg));
}



  function debugLoggingEnabled() {
    return !!(
      window.PYOPENLAYERSQT_DEBUG ||
      state.perfEnabled
    );
  }

  function log(...args) {
    if (debugLoggingEnabled()) console.log("JS:", ...args);
  }
  function jsError(...args) { console.error("JS:", ...args); }

  function emitToPython(event_type, payloadObj) {
    try {
      if (state.qtBridge && typeof state.qtBridge.emitEvent === "function") {
        state.qtBridge.emitEvent(event_type, JSON.stringify(payloadObj || {}));
      }
    } catch (e) {
      jsError("emitToPython failed:", e);
    }
  }

  function pyolqt_perf_enabled() {
    return !!(
      state.perfEnabled ||
      window.PYOLQT_RENDER_PERF ||
      window.PYOLQT_SELECTION_PERF
    );
  }

  function emitPerf(payloadObj) {
    if (pyolqt_perf_enabled()) emitToPython("perf", payloadObj);
  }




  function emitReadyIfNeeded() {
    if (state.readyEmitted) return;
    if (!state.qtBridge || typeof state.qtBridge.emitEvent !== "function") return;
    state.readyEmitted = true;
    emitToPython("ready", { ok: true });
  }

  function ensureMap() {
    if (state.map) return;
    // initMap emits "ready" once it finishes, if qtBridge exists.
    initMap();
  }


// --- FastPoints (index-backed canvas layer) ---
function rgba_from_u32(u) {
  const r = (u >>> 24) & 255;
  const g = (u >>> 16) & 255;
  const b = (u >>> 8) & 255;
  const a = (u) & 255;
  return [r, g, b, a];
}

function rgba_to_css(rgba) {
  const r = rgba[0], g = rgba[1], b = rgba[2], a = rgba[3];
  return "rgba(" + r + "," + g + "," + b + "," + (a / 255.0) + ")";
}

function rgba_to_css_with_opacity(rgba, opacity) {
  const rawOpacity = Number(opacity);
  const effectiveOpacity = Number.isFinite(rawOpacity)
    ? Math.max(0, Math.min(1, rawOpacity))
    : 1.0;
  const r = rgba[0], g = rgba[1], b = rgba[2], a = rgba[3];
  return "rgba(" + r + "," + g + "," + b + "," +
    ((a / 255.0) * effectiveOpacity) + ")";
}

const FP_QT_WORLD = 20037508.342789244;
const _PYOLQT_WORLD_WIDTH = 2 * FP_QT_WORLD;
function pyolqt_wrap_x_for_extent(x3857, extent) {
  // OpenLayers can render wrapped worlds with extents shifted by multiples of
  // the WebMercator world width.  Draw each fast-layer object in the world copy
  // nearest the current viewport so objects crossing +/-180 remain visible.
  if (!extent || !Number.isFinite(x3857)) return x3857;
  const centerX = (extent[0] + extent[2]) * 0.5;
  return x3857 + Math.round((centerX - x3857) / _PYOLQT_WORLD_WIDTH) * _PYOLQT_WORLD_WIDTH;
}
function pyolqt_query_extents_for_render(extent) {
  if (!extent) return [];
  const centerX = (extent[0] + extent[2]) * 0.5;
  const shift = Math.round(centerX / _PYOLQT_WORLD_WIDTH) * _PYOLQT_WORLD_WIDTH;
  const minX = extent[0] - shift;
  const maxX = extent[2] - shift;
  const minY = extent[1];
  const maxY = extent[3];
  if (minX < -FP_QT_WORLD) {
    return [
      [minX + _PYOLQT_WORLD_WIDTH, minY, FP_QT_WORLD, maxY],
      [-FP_QT_WORLD, minY, maxX, maxY],
    ];
  }
  if (maxX > FP_QT_WORLD) {
    return [
      [minX, minY, FP_QT_WORLD, maxY],
      [-FP_QT_WORLD, minY, maxX - _PYOLQT_WORLD_WIDTH, maxY],
    ];
  }
  return [[minX, minY, maxX, maxY]];
}
const FP_QT_MAX_DEPTH = 18;
const FP_QT_LEAF_CAPACITY = 32;

// FastPoints quadtree -------------------------------------------------------
//
// The tree is maintained in WebMercator meters.  Each node keeps a
// `visibleCount` so hide/show/filter operations can skip entire invisible
// subtrees.  Rendering traverses the tree breadth-first by view extent:
//
//   1. Reject nodes outside the current map extent.
//   2. Collapse nodes whose projected size is below the pixel threshold.
//   3. Scan leaf items only when the node is too large to collapse.
//
// `firstIndex` gives "first color wins" representative selection for collapsed
// nodes while preserving deterministic color/category output.

function fp_project_lonlat_to_mercator(lon, rawLat) {
  if (!Number.isFinite(lon) || !Number.isFinite(rawLat)) return null;
  const world = FP_QT_WORLD;
  const lat = Math.max(-85.05112878, Math.min(85.05112878, rawLat));
  const x3857 = lon * (world / 180.0);
  const y3857 = Math.log(Math.tan((90.0 + lat) * Math.PI / 360.0)) * (world / Math.PI);
  if (!Number.isFinite(x3857) || !Number.isFinite(y3857)) return null;
  return [x3857, y3857];
}

function fp_add_projected_point(entry, x3857, y3857, fid, colorU32, extrasFn) {
  const idx = entry.x.length;
  entry.x.push(x3857);
  entry.y.push(y3857);
  entry.ids.push(fid);
  entry.idIndex.set(String(fid), idx);
  entry.deleted.push(false);
  entry.hidden.push(false);
  entry.color_u32.push(colorU32 >>> 0);
  if (extrasFn) extrasFn(idx, x3857, y3857);
  fp_qt_insert(entry, idx);
  return idx;
}

function fp_add_decoded_points(entry, pointData, ids, colors, extrasFn) {
  const coords = pointData.coords || null;
  const coordsFlat = pointData.flat || null;
  const pointCount = pointData.count;
  let skippedInvalidCount = 0;
  for (let i = 0; i < pointCount; i++) {
    const lon = coordsFlat ? coordsFlat[i * 2] : coords[i][0];
    const rawLat = coordsFlat ? coordsFlat[i * 2 + 1] : coords[i][1];
    const merc = fp_project_lonlat_to_mercator(lon, rawLat);
    if (!merc) {
      skippedInvalidCount++;
      continue;
    }
    const idx = entry.x.length;
    const fid = (ids ? ids[i] : String(idx));
    fp_add_projected_point(
      entry, merc[0], merc[1], fid, colors ? (colors[i] >>> 0) : 0,
      extrasFn ? ((newIdx, x3857, y3857) => extrasFn(newIdx, i, x3857, y3857)) : null
    );
  }
  return { pointCount, skippedInvalidCount, acceptedPointCount: pointCount - skippedInvalidCount };
}

function fp_pixel_dedupe_key(entry, i, extent, scaleX, scaleY, styleKeyFn) {
  const x = (entry.x[i] - extent[0]) * scaleX;
  const y = (extent[3] - entry.y[i]) * scaleY;
  const styleKey = styleKeyFn ? styleKeyFn(i) : '';
  return { x, y, key: styleKey + '|' + Math.round(x) + '|' + Math.round(y) };
}

function fp_qt_new_node(minX, minY, maxX, maxY, depth) {
  return {
    minX, minY, maxX, maxY, depth,
    visibleCount: 0,
    firstIndex: -1,
    items: [],
    children: null,
  };
}

function fp_qt_init(entry) {
  entry.qtRoot = fp_qt_new_node(
    -FP_QT_WORLD, -FP_QT_WORLD, FP_QT_WORLD, FP_QT_WORLD, 0
  );
}

function fp_qt_child_slot(node, x, y) {
  const midX = (node.minX + node.maxX) * 0.5;
  const midY = (node.minY + node.maxY) * 0.5;
  return (x >= midX ? 1 : 0) + (y >= midY ? 2 : 0);
}

function fp_qt_make_children(node) {
  if (node.children) return;
  const midX = (node.minX + node.maxX) * 0.5;
  const midY = (node.minY + node.maxY) * 0.5;
  const d = node.depth + 1;
  node.children = [
    fp_qt_new_node(node.minX, node.minY, midX, midY, d),
    fp_qt_new_node(midX, node.minY, node.maxX, midY, d),
    fp_qt_new_node(node.minX, midY, midX, node.maxY, d),
    fp_qt_new_node(midX, midY, node.maxX, node.maxY, d),
  ];
}

function fp_qt_insert_into_child(entry, node, i) {
  fp_qt_make_children(node);
  const slot = fp_qt_child_slot(node, entry.x[i], entry.y[i]);
  fp_qt_insert_node(entry, node.children[slot], i);
}

function fp_qt_insert_node(entry, node, i) {
  node.visibleCount++;
  if (node.firstIndex < 0) node.firstIndex = i;
  if (node.children) {
    fp_qt_insert_into_child(entry, node, i);
    return;
  }
  if (node.items.length < FP_QT_LEAF_CAPACITY || node.depth >= FP_QT_MAX_DEPTH) {
    node.items.push(i);
    return;
  }
  const oldItems = node.items;
  node.items = [];
  for (let k = 0; k < oldItems.length; k++) {
    fp_qt_insert_into_child(entry, node, oldItems[k]);
  }
  fp_qt_insert_into_child(entry, node, i);
}

function fp_qt_insert(entry, i) {
  if (!entry.qtRoot) fp_qt_init(entry);
  fp_qt_insert_node(entry, entry.qtRoot, i);
}

function fp_qt_update_visibility(entry, i, delta) {
  let node = entry.qtRoot;
  while (node) {
    node.visibleCount += delta;
    if (!node.children) return;
    node = node.children[fp_qt_child_slot(node, entry.x[i], entry.y[i])];
  }
}

function fp_qt_clear_visibility(node) {
  if (!node) return;
  node.visibleCount = 0;
  if (!node.children) return;
  for (let c = 0; c < 4; c++) fp_qt_clear_visibility(node.children[c]);
}

function fp_qt_rebuild_visibility_node(entry, node) {
  if (!node) return 0;
  if (node.children) {
    let total = 0;
    for (let c = 0; c < 4; c++) {
      total += fp_qt_rebuild_visibility_node(entry, node.children[c]);
    }
    node.visibleCount = total;
    return total;
  }
  let total = 0;
  for (let k = 0; k < node.items.length; k++) {
    const i = node.items[k];
    if (!entry.deleted[i] && !entry.hidden[i]) total++;
  }
  node.visibleCount = total;
  return total;
}

function fp_qt_rebuild_visibility(entry) {
  // Bulk filters can change millions of visibility bits at once.  Rebuilding
  // counts bottom-up is O(points + nodes), while per-index updates are
  // O(changed_points * tree_depth) and visibly stall full-range restores.
  fp_qt_rebuild_visibility_node(entry, entry.qtRoot);
}

function fp_qt_intersects(node, extent) {
  return !(node.maxX < extent[0] || node.minX > extent[2] ||
           node.maxY < extent[1] || node.minY > extent[3]);
}

function fp_qt_point_in_extent(entry, i, extent) {
  const x = entry.x[i];
  const y = entry.y[i];
  return x >= extent[0] && x <= extent[2] && y >= extent[1] && y <= extent[3];
}

function fp_qt_is_drawable_representative(entry, i, skipSelected, extent) {
  return i >= 0 &&
    !entry.deleted[i] &&
    !entry.hidden[i] &&
    fp_qt_point_in_extent(entry, i, extent) &&
    (!skipSelected || !fp_selection_has(entry, i));
}

function fp_qt_pick_representative(entry, node, skipSelected, extent) {
  // Collapsed nodes can straddle a viewport edge.  Pick a representative that
  // is itself inside the current extent; otherwise a partially visible node
  // could collapse to an off-screen point and hide on-screen children.
  if (!node || node.visibleCount <= 0) return -1;
  const first = node.firstIndex;
  if (fp_qt_is_drawable_representative(entry, first, skipSelected, extent)) {
    return first;
  }
  if (node.children) {
    for (let c = 0; c < 4; c++) {
      const child = node.children[c];
      if (!fp_qt_intersects(child, extent)) continue;
      const idx = fp_qt_pick_representative(entry, child, skipSelected, extent);
      if (idx >= 0) return idx;
    }
    return -1;
  }
  for (let k = 0; k < node.items.length; k++) {
    const i = node.items[k];
    if (fp_qt_is_drawable_representative(entry, i, skipSelected, extent)) return i;
  }
  return -1;
}

function fp_qt_query_extent(entry, extent) {
  const out = [];
  const seen = new Set();
  const stats = {
    visitedNodeCount: 0,
    skippedNodeCount: 0,
    scannedLeafPointCount: 0,
  };
  const root = entry.qtRoot || null;
  if (!root) {
    return { indices: out, stats };
  }
  const queryExtents = pyolqt_query_extents_for_render(extent);
  for (const queryExtent of queryExtents) {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (!node || node.visibleCount <= 0 || !fp_qt_intersects(node, queryExtent)) {
        stats.skippedNodeCount++;
        continue;
      }
      stats.visitedNodeCount++;
      if (node.children) {
        for (let c = 0; c < 4; c++) stack.push(node.children[c]);
        continue;
      }
      for (let k = 0; k < node.items.length; k++) {
        const i = node.items[k];
        stats.scannedLeafPointCount++;
        if (entry.deleted[i] || entry.hidden[i] || seen.has(i)) continue;
        if (fp_qt_point_in_extent(entry, i, queryExtent)) {
          seen.add(i);
          out.push(i);
        }
      }
    }
  }
  return { indices: out, stats };
}

function fp_pick_nearest(entry, coord3857, radius_m) {
  const r = radius_m;
  const ext = [coord3857[0]-r, coord3857[1]-r, coord3857[0]+r, coord3857[1]+r];
  const query = fp_qt_query_extent(entry, ext);
  const cand = query.indices;
  let best = -1;
  let bestd2 = r*r;
  for (let k = 0; k < cand.length; k++) {
    const i = cand[k];
    if (entry.deleted[i] || entry.hidden[i]) continue;
    const wrappedX = pyolqt_wrap_x_for_extent(entry.x[i], ext);
    const dx = wrappedX - coord3857[0];
    const dy = entry.y[i] - coord3857[1];
    const d2 = dx*dx + dy*dy;
    if (d2 <= bestd2) { bestd2 = d2; best = i; }
  }
  return best;
}


function fp_selection_visible_ids(entry, ids) {
  const visible = [];
  for (const id of ids || []) {
    const fid = String(id);
    const i = entry.idIndex.get(fid);
    if (i == null || entry.deleted[i] || entry.hidden[i]) continue;
    visible.push(fid);
  }
  return visible;
}

function fp_ensure_selection_mask(entry) {
  if (!entry.selectedMask || entry.selectedMask.length !== entry.ids.length) {
    const nextMask = new Uint8Array(entry.ids.length);
    if (entry.selectedMask) {
      nextMask.set(entry.selectedMask.subarray(0, Math.min(entry.selectedMask.length, nextMask.length)));
    }
    for (const i of entry.selectedIndices || []) {
      if (i >= 0 && i < nextMask.length && !entry.deleted[i] && !entry.hidden[i]) nextMask[i] = 1;
    }
    entry.selectedMask = nextMask;
  }
  if (!entry.selectedIndices) entry.selectedIndices = [];
}

function fp_selection_has(entry, i) {
  return !!(entry.selectedMask && entry.selectedMask[i]);
}

function fp_apply_selected_indices(entry, indices) {
  fp_ensure_selection_mask(entry);
  entry.selectedMask.fill(0);
  entry.selectedIndices = [];
  entry.selectedIds = new Set();
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    if (i == null || i < 0 || entry.deleted[i] || entry.hidden[i] || entry.selectedMask[i]) continue;
    entry.selectedMask[i] = 1;
    entry.selectedIndices.push(i);
  }
}

function fp_apply_selected_ids(entry, ids) {
  fp_ensure_selection_mask(entry);
  entry.selectedMask.fill(0);
  entry.selectedIndices = [];
  entry.selectedIds = new Set();
  for (const id of ids || []) {
    const fid = String(id);
    const i = entry.idIndex.get(fid);
    if (i == null || entry.deleted[i] || entry.hidden[i] || entry.selectedMask[i]) continue;
    entry.selectedMask[i] = 1;
    entry.selectedIndices.push(i);
  }
}

function fp_remove_selected_index(entry, i) {
  if (!entry.selectedMask || !entry.selectedMask[i]) return false;
  entry.selectedMask[i] = 0;
  entry.selectedIds.delete(entry.ids[i]);
  entry.selectedIndices = (entry.selectedIndices || []).filter((idx) => idx !== i);
  return true;
}

function fp_toggle_selected_index(entry, i) {
  fp_ensure_selection_mask(entry);
  const fid = entry.ids[i];
  if (entry.selectedMask[i]) {
    fp_remove_selected_index(entry, i);
  } else {
    entry.selectedMask[i] = 1;
    entry.selectedIds.add(fid);
    entry.selectedIndices.push(i);
  }
}

function fp_qt_pick_selected_representative(entry, node, extent) {
  if (!node || node.visibleCount <= 0) return -1;
  if (node.children) {
    for (let c = 0; c < 4; c++) {
      const child = node.children[c];
      if (!fp_qt_intersects(child, extent)) continue;
      const idx = fp_qt_pick_selected_representative(entry, child, extent);
      if (idx >= 0) return idx;
    }
    return -1;
  }
  for (let k = 0; k < node.items.length; k++) {
    const i = node.items[k];
    if (!entry.deleted[i] && !entry.hidden[i] && fp_selection_has(entry, i) && fp_qt_point_in_extent(entry, i, extent)) return i;
  }
  return -1;
}

function fp_prune_hidden_selection(entry) {
  if (!entry.selectedIndices || entry.selectedIndices.length === 0) return false;
  let changed = false;
  for (const i of Array.from(entry.selectedIndices)) {
    if (i == null || entry.deleted[i] || entry.hidden[i]) {
      changed = fp_remove_selected_index(entry, i) || changed;
    }
  }
  return changed;
}

function fp_emit_selection(entry) {
  const perfStart = performance.now();
  const selectedIndices = entry.selectedIndices || [];
  const featureIds = selectedIndices.map((i) => entry.ids[i]);
  const featureIdsB64 = pyolqt_strings_to_b64(featureIds);
  const indicesB64 = pyolqt_uint32_to_b64(selectedIndices);
  const arrayMs = performance.now() - perfStart;
  emitToPython("selection", {
    layer_id: entry.layer_id,
    feature_ids: [],
    feature_ids_b64: featureIdsB64,
    indices_b64: indicesB64,
    count: selectedIndices.length,
  });
  emitPerf({
      side: "javascript",
      layer_id: entry.layer_id,
      operation: "fast_points_emit_selection",
      selection_count: selectedIndices.length,
      times: {
        array_ms: arrayMs.toFixed(2),
        total_ms: (performance.now() - perfStart).toFixed(2)
      }
    });
}

function fp_emit_singleclick(entry, ctrl_key, meta_key, shift_key, alt_key) {
  emitToPython("singleclick", {
    coord: entry,
    ctrl_key: ctrl_key,
    meta_key: meta_key,
    shift_key: shift_key,
    alt_key: alt_key
  });
}

function fp_redraw(entry) {
  if (entry.source) entry.source.changed();
  if (entry.layer) entry.layer.changed();
  if (state.map) state.map.render();
}

function fp_make_canvas_layer(entry) {
  const source = new ol.source.ImageCanvas({
    projection: state.map.getView().getProjection(),
    ratio: 1,
    canvasFunction: function(extent, resolution, pixelRatio, size, projection) {
      const perfStart = performance.now();
      
      // Track render calls during interactions
      if (state.viewInteracting) {
        state.renderCount = (state.renderCount || 0) + 1;
      }
      
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(size[0] * pixelRatio));
      canvas.height = Math.max(1, Math.floor(size[1] * pixelRatio));
      const ctx = canvas.getContext("2d", { willReadFrequently: !!window.OL_WILL_READ_FREQUENTLY });
      if (!ctx) return canvas;

      // Fold layer opacity into every rendered color instead of relying on
      // ctx.globalAlpha.  This keeps exact, collapsed-quadtree, and any
      // future direct pixel paths visually consistent.
      ctx.globalAlpha = 1.0;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const scaleX = canvas.width / (extent[2] - extent[0]);
      const scaleY = canvas.height / (extent[3] - extent[1]);

      const queryStart = performance.now();
      const root = entry.qtRoot || null;
      const queryExtents = pyolqt_query_extents_for_render(extent);
      const visiblePointCount = root ? root.visibleCount : entry.x.length;
      const queryTime = performance.now() - queryStart;

      const defCss = rgba_to_css_with_opacity(
        entry.style.default_rgba,
        entry.opacity
      );
      const selCss = rgba_to_css_with_opacity(
        entry.style.selected_rgba,
        entry.opacity
      );

      // Render algorithm:
      //
      // - Traverse the quadtree for the current extent rather than scanning
      //   every point.
      // - Collapse dense nodes to one representative when the node is smaller
      //   than the configured pixel threshold.
      // - Batch point draws by color/radius and skip duplicate pixel locations.
      // - Draw unselected points first, then selected points on top.
      const batchStart = performance.now();
      const unselectedBatches = new Map(); // key: "color|radius" -> array of {x, y}
      const selectedBatches = new Map(); // key: "color|radius" -> array of {x, y}
      const seenDrawPixels = new Set(); // key: "color|radius|px|py"
      let skippedDuplicatePixels = 0;
      let drawPointCount = 0;
      let visitedNodeCount = 0;
      let collapsedNodeCount = 0;
      let scannedLeafPointCount = 0;

      function addPointToBatch(i, selectedOverride) {
        if (entry.deleted[i] || entry.hidden[i]) return;
        const mercX = entry.x[i];
        const mercY = entry.y[i];
        if (!Number.isFinite(mercX) || !Number.isFinite(mercY)) return;
        const fid = entry.ids[i];
        const isSel = selectedOverride || fp_selection_has(entry, i);
        if (!selectedOverride && isSel) return;
        const radius = (isSel ? entry.style.selected_radius : entry.style.radius) * pixelRatio;
        const radiusMap = radius / Math.max(pixelRatio, 1e-9) * resolution;
        const wrappedX = pyolqt_wrap_x_for_extent(mercX, extent);
        if (wrappedX < extent[0] - radiusMap || wrappedX > extent[2] + radiusMap ||
            mercY < extent[1] - radiusMap || mercY > extent[3] + radiusMap) return;

        let fill = defCss;
        const u = entry.color_u32[i];
        if (u !== 0) fill = rgba_to_css_with_opacity(
          rgba_from_u32(u),
          entry.opacity
        );
        if (isSel) fill = selCss;

        const key = fill + "|" + radius;
        const x = (wrappedX - extent[0]) * scaleX;
        const y = (extent[3] - mercY) * scaleY;
        const pixelKey = key + "|" + Math.round(x) + "|" + Math.round(y);
        if (seenDrawPixels.has(pixelKey)) {
          skippedDuplicatePixels++;
          return;
        }
        seenDrawPixels.add(pixelKey);
        drawPointCount++;

        const batches = isSel ? selectedBatches : unselectedBatches;
        let batch = batches.get(key);
        if (!batch) {
          batch = { fill, radius, points: [] };
          batches.set(key, batch);
        }
        batch.points.push({ x, y });
      }

      function renderLeafItems(node) {
        for (let k = 0; k < node.items.length; k++) {
          scannedLeafPointCount++;
          addPointToBatch(node.items[k], false);
        }
      }

      function traverseNode(node, queryExtent) {
        if (!node || node.visibleCount <= 0 || !fp_qt_intersects(node, queryExtent)) return;
        visitedNodeCount++;
        const pxW = (node.maxX - node.minX) * scaleX;
        const pxH = (node.maxY - node.minY) * scaleY;
        if (pxW <= 1.0 && pxH <= 1.0) {
          const i = fp_qt_pick_representative(entry, node, true, queryExtent);
          if (i >= 0) {
            collapsedNodeCount++;
            addPointToBatch(i, false);
          }
          return;
        }
        if (node.children) {
          for (let c = 0; c < 4; c++) traverseNode(node.children[c], queryExtent);
          return;
        }
        renderLeafItems(node);
      }

      if (root) {
        for (const queryExtent of queryExtents) traverseNode(root, queryExtent);
      }

      if ((entry.selectedIndices || []).length > 0) {
        for (const i of entry.selectedIndices) {
          if (i == null || entry.deleted[i] || entry.hidden[i]) continue;
          addPointToBatch(i, true);
        }
      }
      const batchTime = performance.now() - batchStart;

      // Draw unselected batches first
      const drawStart = performance.now();
      for (const batch of unselectedBatches.values()) {
        ctx.fillStyle = batch.fill;
        ctx.beginPath();
        for (const pt of batch.points) {
          ctx.moveTo(pt.x + batch.radius, pt.y);
          ctx.arc(pt.x, pt.y, batch.radius, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      
      // Draw selected batches on top
      for (const batch of selectedBatches.values()) {
        ctx.fillStyle = batch.fill;
        ctx.beginPath();
        for (const pt of batch.points) {
          ctx.moveTo(pt.x + batch.radius, pt.y);
          ctx.arc(pt.x, pt.y, batch.radius, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      const drawTime = performance.now() - drawStart;
      
      const totalTime = performance.now() - perfStart;
      
      // Emit performance data to Python side
      if (visiblePointCount > 100) {  // Only log when there are significant points
        emitPerf({
          layer_id: entry.layer_id,
          operation: "fast_points_render",
          point_count: visiblePointCount,
          visited_node_count: visitedNodeCount,
          collapsed_node_count: collapsedNodeCount,
          scanned_leaf_point_count: scannedLeafPointCount,
          draw_point_count: drawPointCount,
          skipped_duplicate_pixels: skippedDuplicatePixels,
          batch_count: unselectedBatches.size + selectedBatches.size,
          times: {
            query_ms: queryTime.toFixed(2),
            batch_ms: batchTime.toFixed(2),
            draw_ms: drawTime.toFixed(2),
            total_ms: totalTime.toFixed(2)
          }
        });
      }
      
      return canvas;
    },
  });

  const layer = new ol.layer.Image({ source, visible: entry.visible });
  entry.source = source;
  entry.layer = layer;
}

function cmd_fast_points_add_layer(msg) {
  const perfStart = performance.now();
  const layer_id = msg.layer_id;
  const entry = {
    type: "fast_points",
    layer_id,
    name: msg.name || layer_id,
    visible: (msg.visible !== false),
    opacity: (msg.opacity == null ? 1.0 : msg.opacity),
    selectable: (msg.selectable === true),
    x: [],
    y: [],
    ids: [],
    color_u32: [],
    deleted: [],
    hidden: [],
    qtRoot: null,
    selectedIds: new Set(),
    selectedIndices: [],
    selectedMask: new Uint8Array(0),
    idIndex: new Map(),
    style: msg.style || { radius: 3, default_rgba: [255,51,51,204], selected_radius: 6, selected_rgba: [0,255,255,255] },
    source: null,
    layer: null,
  };
  fp_qt_init(entry);

  fp_make_canvas_layer(entry);
  state.map.addLayer(entry.layer);
  state.layers.set(layer_id, entry);
  state.layerByObj.set(entry.layer, layer_id);
  emitPerf({
    side: "javascript",
    layer_id,
    operation: "fast_points_add_layer",
    elapsed_ms: (performance.now() - perfStart).toFixed(2)
  });
}

function cmd_fast_points_add_points(msg) {
  const perfStart = performance.now();
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  const decodeStart = performance.now();
  const pointData = pyolqt_points_from_msg(msg);
  const ids = msg.ids_b64 ? pyolqt_b64_to_strings(msg.ids_b64) : (msg.ids || null);
  const colors = msg.colors_b64 ? pyolqt_b64_to_uint32(msg.colors_b64) : (msg.colors || null);
  const decodeMs = performance.now() - decodeStart;
  const startIndex = entry.x.length;
  const convertStart = performance.now();
  const addResult = fp_add_decoded_points(entry, pointData, ids, colors);
  const pointCount = addResult.pointCount;
  const skippedInvalidCount = addResult.skippedInvalidCount;
  const convertIndexMs = performance.now() - convertStart;
  const redrawStart = performance.now();
  const shouldRedraw = (msg.redraw !== false);
  if (shouldRedraw) fp_redraw(entry);
  const redrawMs = performance.now() - redrawStart;
  const acceptedPointCount = pointCount - skippedInvalidCount;
  emitPerf({
    side: "javascript",
    layer_id: entry.layer_id,
    operation: "fast_points_add_points",
    point_count: pointCount,
    accepted_point_count: acceptedPointCount,
    skipped_invalid_count: skippedInvalidCount,
    start_index: startIndex,
    total_points: entry.x.length,
    times: {
      decode_ms: decodeMs.toFixed(2),
      convert_index_ms: convertIndexMs.toFixed(2),
      accepted_point_us: acceptedPointCount
        ? ((convertIndexMs * 1000.0) / acceptedPointCount).toFixed(2)
        : "0.00",
      redraw_requested: shouldRedraw,
      redraw_request_ms: redrawMs.toFixed(2),
      total_ms: (performance.now() - perfStart).toFixed(2)
    }
  });
}

function cmd_fast_points_redraw(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  fp_redraw(entry);
}

function cmd_fast_points_clear(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  entry.x = []; entry.y = []; entry.ids = []; entry.color_u32 = []; entry.deleted = []; entry.hidden = [];
  fp_qt_init(entry);
  entry.idIndex = new Map();
  entry.selectedIds = new Set();
  entry.selectedIndices = [];
  entry.selectedMask = new Uint8Array(entry.ids.length);
  fp_redraw(entry);
  fp_emit_selection(entry);
}

function cmd_fast_points_remove_ids(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  const raw = pyolqt_ids_from_msg(msg);
  const ids = new Set(raw.map(x => String(x)));
  if (ids.size === 0) return;
  for (const id of ids) {
    const i = entry.idIndex.get(id);
    if (i == null || entry.deleted[i]) continue;
    if (!entry.hidden[i]) fp_qt_update_visibility(entry, i, -1);
    entry.deleted[i] = true;
    fp_remove_selected_index(entry, i);
  }
  fp_redraw(entry);
  fp_emit_selection(entry);
}


function cmd_fast_points_set_opacity(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  entry.opacity = msg.opacity;
  fp_redraw(entry);
}

function cmd_base_set_opacity(msg) {
  if (!state.base_layer) return;
  const op = (msg.opacity == null) ? 1.0 : msg.opacity;
  state.base_layer.setOpacity(op);
}


function cmd_base_set_url(msg) {
  if (!state.base_layer) return;
  const url = typeof msg.url === "string" && msg.url.trim() ? msg.url.trim() : null;
  const source = url
    ? new ol.source.OSM({ transition: 0, url })
    : new ol.source.OSM({ transition: 0 });
  state.base_layer.setSource(source);
}


function cmd_base_set_visible(msg) {
  if (!state.base_layer) return;
  state.base_layer.setVisible(!!msg.visible);
}

function parseOsmUrlOverride() {
  const params = new URLSearchParams(window.location.search || "");
  const raw = params.get("pyolqt_osm_url");
  if (!raw) return null;
  const url = String(raw).trim();
  return url || null;
}

function cmd_map_set_background(msg) {
  const el = document.getElementById('map');
  if (!el) return;
  const color = (msg && msg.color != null) ? String(msg.color) : '#ffffff';
  el.style.background = color;
}


function cmd_fast_points_set_visible(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  entry.visible = !!msg.visible;
  entry.layer.setVisible(entry.visible);
}

function cmd_fast_points_set_selectable(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  entry.selectable = !!msg.selectable;
}

function cmd_fast_points_select_set(msg) {
    const perfStart = performance.now();
    const entry = getLayerEntry(msg.layer_id);
    if (entry.type !== "fast_points") return;
    const ids = fp_selection_visible_ids(entry, pyolqt_ids_from_msg(msg));
    const setStart = performance.now();
    fp_apply_selected_ids(entry, ids);
    const setMs = performance.now() - setStart;
    const redrawStart = performance.now();
    fp_redraw(entry);
    const redrawMs = performance.now() - redrawStart;
    let emitMs = 0.0;
    if (msg.emit !== false) {
      const emitStart = performance.now();
      fp_emit_selection(entry);
      emitMs = performance.now() - emitStart;
    }
    if (ids.length > 100 || window.PYOLQT_SELECTION_PERF) {
      emitPerf({
        side: "javascript",
        layer_id: entry.layer_id,
        operation: "fast_points_select_set",
        selection_count: ids.length,
        emit_requested: msg.emit !== false,
        times: {
          set_ms: setMs.toFixed(2),
          redraw_request_ms: redrawMs.toFixed(2),
          emit_ms: emitMs.toFixed(2),
          total_ms: (performance.now() - perfStart).toFixed(2)
        }
      });
    }
}

function cmd_fast_points_hide_ids(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  const raw = pyolqt_ids_from_msg(msg);
  const ids = new Set(raw.map(x => String(x)));
  if (ids.size === 0) return;
  let selectionChanged = false;
  for (const id of ids) {
    const i = entry.idIndex.get(id);
    if (i == null || entry.deleted[i] || entry.hidden[i]) continue;
    entry.hidden[i] = true;
    selectionChanged = fp_remove_selected_index(entry, i) || selectionChanged;
    fp_qt_update_visibility(entry, i, -1);
  }
  fp_redraw(entry);
  if (selectionChanged) fp_emit_selection(entry);
}

function cmd_fast_points_show_ids(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  const raw = pyolqt_ids_from_msg(msg);
  const ids = new Set(raw.map(x => String(x)));
  if (ids.size === 0) return;
  for (const id of ids) {
    const i = entry.idIndex.get(id);
    if (i == null || entry.deleted[i] || !entry.hidden[i]) continue;
    entry.hidden[i] = false;
    fp_qt_update_visibility(entry, i, 1);
  }
  fp_redraw(entry);
}

function cmd_fast_points_show_all(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points" && entry.type !== "fast_geopoints") return;
  entry.hidden.fill(false);
  fp_qt_rebuild_visibility(entry);
  if (entry.type === "fast_geopoints") fgp_redraw(entry); else fp_redraw(entry);
}

function cmd_fast_points_hide_indices(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points" && entry.type !== "fast_geopoints") return;
  const indices = pyolqt_indices_from_msg(msg);
  let selectionChanged = false;
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    if (i == null || i >= entry.hidden.length || entry.deleted[i] || entry.hidden[i]) continue;
    entry.hidden[i] = true;
    selectionChanged = fp_remove_selected_index(entry, i) || selectionChanged;
    fp_qt_update_visibility(entry, i, -1);
  }
  if (entry.type === "fast_geopoints") fgp_redraw(entry); else fp_redraw(entry);
  if (selectionChanged) {
    if (entry.type === "fast_geopoints") fgp_emit_selection(entry); else fp_emit_selection(entry);
  }
}

function cmd_fast_points_show_indices(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points" && entry.type !== "fast_geopoints") return;
  const indices = pyolqt_indices_from_msg(msg);
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    if (i == null || i >= entry.hidden.length || entry.deleted[i] || !entry.hidden[i]) continue;
    entry.hidden[i] = false;
    fp_qt_update_visibility(entry, i, 1);
  }
  if (entry.type === "fast_geopoints") fgp_redraw(entry); else fp_redraw(entry);
}

function cmd_fast_points_show_only_indices(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points" && entry.type !== "fast_geopoints") return;
  const indices = pyolqt_indices_from_msg(msg);
  entry.hidden = new Array(entry.hidden.length).fill(true);
  fp_qt_clear_visibility(entry.qtRoot);
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    if (i == null || i >= entry.hidden.length || entry.deleted[i]) continue;
    if (!entry.hidden[i]) continue;
    entry.hidden[i] = false;
    fp_qt_update_visibility(entry, i, 1);
  }
  const selectionChanged = fp_prune_hidden_selection(entry);
  if (entry.type === "fast_geopoints") fgp_redraw(entry); else fp_redraw(entry);
  if (selectionChanged) {
    if (entry.type === "fast_geopoints") fgp_emit_selection(entry); else fp_emit_selection(entry);
  }
}

function cmd_fast_points_show_only_index_ranges(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points" && entry.type !== "fast_geopoints") return;
  const ranges = msg.ranges_b64 ? pyolqt_b64_to_uint32(msg.ranges_b64) : (msg.ranges || []);
  entry.hidden.fill(true);
  for (let k = 0; k + 1 < ranges.length; k += 2) {
    const start = Math.min(ranges[k], entry.hidden.length);
    const end = Math.min(ranges[k + 1], entry.hidden.length - 1);
    for (let i = start; i <= end; i++) {
      if (!entry.deleted[i]) entry.hidden[i] = false;
    }
  }
  fp_qt_rebuild_visibility(entry);
  const selectionChanged = fp_prune_hidden_selection(entry);
  if (entry.type === "fast_geopoints") fgp_redraw(entry); else fp_redraw(entry);
  if (selectionChanged) {
    if (entry.type === "fast_geopoints") fgp_emit_selection(entry); else fp_emit_selection(entry);
  }
}

function cmd_fast_points_set_colors(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  const fids = msg.feature_ids_b64 ? pyolqt_b64_to_strings(msg.feature_ids_b64) : (msg.feature_ids || []);
  const colors = msg.colors_b64 ? pyolqt_b64_to_uint32(msg.colors_b64) : (msg.colors || []);
  if (fids.length !== colors.length) return;
  
  // Update colors for the specified features
  for (let k = 0; k < fids.length; k++) {
    const idx = entry.idIndex.get(String(fids[k]));
    if (idx != null) {
      entry.color_u32[idx] = colors[k] >>> 0;
    }
  }
  
  fp_redraw(entry);
}

function cmd_fast_points_set_all_colors(msg) {
  const perfStart = performance.now();
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  const colors = msg.colors_b64 ? pyolqt_b64_to_uint32(msg.colors_b64) : (msg.colors || []);
  if (colors.length !== entry.color_u32.length) return;
  const updateStart = performance.now();
  for (let i = 0; i < colors.length; i++) {
    entry.color_u32[i] = colors[i] >>> 0;
  }
  const updateMs = performance.now() - updateStart;
  const redrawStart = performance.now();
  fp_redraw(entry);
  const redrawMs = performance.now() - redrawStart;
  emitPerf({
    side: "javascript",
    operation: "fast_points_set_all_colors",
    layer_id: entry.layer_id,
    color_count: colors.length,
    times: {
      update_ms: updateMs.toFixed(2),
      redraw_ms: redrawMs.toFixed(2),
      total_ms: (performance.now() - perfStart).toFixed(2),
    },
  });
}

function cmd_fast_points_clear_colors(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_points") return;
  entry.color_u32.fill(0);
  fp_redraw(entry);
}

// --- FastGeoPoints (points + uncertainty ellipses; index-backed canvas layer) ---
const _FGP_EARTH_R = 6378137.0;
function _fgp_lat_from_y(y3857) {
  // inverse WebMercator (spherical) latitude
  return Math.atan(Math.sinh(y3857 / _FGP_EARTH_R));
}
function _fgp_sec(lat) {
  const c = Math.cos(lat);
  return c === 0 ? 1e9 : (1.0 / c);
}

function fgp_redraw(entry) {
  entry.renderVersion = (entry.renderVersion || 0) + 1;
  entry.renderCache = null;
  if (entry.source) entry.source.changed();
}
function fgp_emit_selection(entry) {
  const perfStart = performance.now();
  const selectedIndices = entry.selectedIndices || [];
  const featureIds = selectedIndices.map((i) => entry.ids[i]);
  const featureIdsB64 = pyolqt_strings_to_b64(featureIds);
  const indicesB64 = pyolqt_uint32_to_b64(selectedIndices);
  const arrayMs = performance.now() - perfStart;
  emitToPython("selection", {
    layer_id: entry.layer_id,
    feature_ids: [],
    feature_ids_b64: featureIdsB64,
    indices_b64: indicesB64,
    count: selectedIndices.length,
  });
  emitPerf({
      side: "javascript",
      layer_id: entry.layer_id,
      operation: "fast_geopoints_emit_selection",
      selection_count: selectedIndices.length,
      times: {
        array_ms: arrayMs.toFixed(2),
        total_ms: (performance.now() - perfStart).toFixed(2)
      }
    });
}

function fgp_make_canvas_layer(entry) {
  const source = new ol.source.ImageCanvas({
    projection: state.map.getView().getProjection(),
    ratio: 1,
    canvasFunction: function(extent, resolution, pixelRatio, size, projection) {
      const perfStart = performance.now();
      // FastGeoPoints uses the same quadtree traversal as FastPoints, but it
      // also caches the rendered canvas for identical extent/resolution/style
      // inputs.  Panning/zooming invalidates the key; selection/color/filter
      // changes bump `renderVersion` from Python or command handlers.
      const cacheKey = [
        entry.renderVersion || 0,
        state.viewInteracting ? 1 : 0,
        resolution.toPrecision(12),
        pixelRatio,
        size[0],
        size[1],
        extent.map((v) => v.toFixed(2)).join(',')
      ].join('|');
      if (entry.renderCache && entry.renderCache.key === cacheKey) {
        if (window.PYOLQT_RENDER_PERF) {
          emitPerf({
            layer_id: entry.layer_id,
            operation: "fast_geopoints_render_cache_hit",
            elapsed_ms: (performance.now() - perfStart).toFixed(2)
          });
        }
        return entry.renderCache.canvas;
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(size[0] * pixelRatio));
      canvas.height = Math.max(1, Math.floor(size[1] * pixelRatio));
      const ctx = canvas.getContext('2d', { willReadFrequently: !!window.OL_WILL_READ_FREQUENTLY });
      if (!ctx) return canvas;

      // Keep FastGeoPoints opacity consistent with FastPoints by folding the
      // layer opacity into stroke/fill colors.  This avoids special cases for
      // cached or quadtree-collapsed renders.
      ctx.globalAlpha = 1.0;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const scaleX = canvas.width / (extent[2] - extent[0]);
      const scaleY = canvas.height / (extent[3] - extent[1]);
      const TAU = Math.PI * 2;
      const st = entry.style || {};
      const selectedSet = entry.selectedIds || new Set();

      const queryStart = performance.now();
      const root = entry.qtRoot;
      const queryExtents = pyolqt_query_extents_for_render(extent);
      const queryTime = performance.now() - queryStart;

      let visitedNodeCount = 0;
      let collapsedNodeCount = 0;
      let scannedLeafPointCount = 0;
      let skippedDuplicatePixels = 0;
      let representativeCount = 0;
      let ellipseDrawCount = 0;
      let pointDrawCount = 0;

      function inExtent(i) {
        const wrappedX = pyolqt_wrap_x_for_extent(entry.x[i], extent);
        const ellipseRadius = Math.max(entry.a[i] || 0, entry.b[i] || 0);
        return wrappedX >= extent[0] - ellipseRadius && wrappedX <= extent[2] + ellipseRadius &&
               entry.y[i] >= extent[1] - ellipseRadius && entry.y[i] <= extent[3] + ellipseRadius;
      }

      function nodePixelSize(node) {
        return {
          w: ((node.maxX - node.minX) / resolution) * pixelRatio,
          h: ((node.maxY - node.minY) / resolution) * pixelRatio,
        };
      }

      // Dense views are handled by quadtree traversal/collapse at render time,
      // not by a separate pre-aggregation or raw ImageData branch.
      const collapsePx = Math.max(
        1.0,
        Number(st.collapse_pixel_size || st.point_radius || 3.0) * pixelRatio
      );
      const drawIndices = [];
      const selectedDrawIndices = [];
      const seenCenterPixels = new Set();
      const seenSelectedCenterPixels = new Set();

      function centerPixelKey(i, selected) {
        const radius = (selected ? (st.selected_point_radius || 6.0) : (st.point_radius || 3.0)) * pixelRatio;
        const colorKey = pointCssForIndex(i, selected);
        const wrappedX = pyolqt_wrap_x_for_extent(entry.x[i], extent);
        const x = (wrappedX - extent[0]) * scaleX;
        const y = (extent[3] - entry.y[i]) * scaleY;
        return colorKey + '|' + radius + '|' + Math.round(x) + '|' + Math.round(y);
      }

      function addUnselectedDrawIndex(i, fromCollapsedNode) {
        if (entry.deleted[i] || entry.hidden[i] || fp_selection_has(entry, i) || !inExtent(i)) return;
        const pixelKey = centerPixelKey(i, false);
        if (seenCenterPixels.has(pixelKey)) {
          skippedDuplicatePixels++;
          return;
        }
        seenCenterPixels.add(pixelKey);
        drawIndices.push(i);
        if (fromCollapsedNode) representativeCount++;
      }

      function addSelectedDrawIndex(i) {
        if (i == null || entry.deleted[i] || entry.hidden[i] || !fp_selection_has(entry, i) || !inExtent(i)) return;
        const pixelKey = centerPixelKey(i, true);
        if (seenSelectedCenterPixels.has(pixelKey)) {
          skippedDuplicatePixels++;
          return;
        }
        seenSelectedCenterPixels.add(pixelKey);
        selectedDrawIndices.push(i);
      }

      function collectSelectedDrawIndices() {
        const selectedIndices = entry.selectedIndices || [];
        if (!root) {
          for (const i of selectedIndices) addSelectedDrawIndex(i);
          return;
        }
        for (const queryExtent of queryExtents) {
          const stack = [root];
          while (stack.length) {
            const node = stack.pop();
            if (!node || node.visibleCount <= 0 || !fp_qt_intersects(node, queryExtent)) continue;
            const px = nodePixelSize(node);
            if (px.w <= collapsePx && px.h <= collapsePx) {
              addSelectedDrawIndex(fp_qt_pick_selected_representative(entry, node, queryExtent));
              continue;
            }
            if (node.children) {
              for (let c = 0; c < 4; c++) stack.push(node.children[c]);
              continue;
            }
            for (let k = 0; k < node.items.length; k++) addSelectedDrawIndex(node.items[k]);
          }
        }
      }

      function collectDrawIndices() {
        if (!root) return;
        for (const queryExtent of queryExtents) {
          const stack = [root];
          while (stack.length) {
            const node = stack.pop();
            if (!node || node.visibleCount <= 0 || !fp_qt_intersects(node, queryExtent)) continue;
            visitedNodeCount++;
            const px = nodePixelSize(node);
            if (px.w <= collapsePx && px.h <= collapsePx) {
              const rep = fp_qt_pick_representative(entry, node, true, queryExtent);
              if (rep >= 0) {
                collapsedNodeCount++;
                addUnselectedDrawIndex(rep, true);
              }
              continue;
            }
            if (node.children) {
              for (let c = 0; c < 4; c++) stack.push(node.children[c]);
              continue;
            }
            for (let k = 0; k < node.items.length; k++) {
              scannedLeafPointCount++;
              addUnselectedDrawIndex(node.items[k], false);
            }
          }
        }
      }

      collectDrawIndices();
      collectSelectedDrawIndices();

      function pointRgbaForIndex(i, selected) {
        if (selected) return st.selected_point_rgba || [0,255,255,255];
        const u = entry.color_u32[i];
        return u !== 0 ? rgba_from_u32(u) : (st.default_point_rgba || [255,51,51,204]);
      }

      function pointCssForIndex(i, selected) {
        return rgba_to_css_with_opacity(pointRgbaForIndex(i, selected), entry.opacity);
      }

      function ellipseStrokeRgbaForIndex(i, selected) {
        if (selected) {
          // Keep selected FastGeo ellipses visually tied to their selected
          // point marker so the two selection highlights never disagree.
          return pointRgbaForIndex(i, true);
        }
        if (entry.color_u32[i] !== 0) {
          return pointRgbaForIndex(i, false);
        }
        return st.ellipse_stroke_rgba || pointRgbaForIndex(i, false);
      }

      function ellipseStrokeCssForIndex(i, selected) {
        return rgba_to_css_with_opacity(
          ellipseStrokeRgbaForIndex(i, selected),
          entry.opacity
        );
      }

      function ellipseFillCssForIndex(i, selected) {
        const configuredFill = selected
          ? (st.selected_ellipse_fill_rgba || st.ellipse_fill_rgba)
          : st.ellipse_fill_rgba;
        if (configuredFill && (selected || entry.color_u32[i] === 0)) {
          return rgba_to_css_with_opacity(configuredFill, entry.opacity);
        }
        const rgba = pointRgbaForIndex(i, selected).slice();
        rgba[3] = (configuredFill || [255,204,0,40])[3];
        return rgba_to_css_with_opacity(rgba, entry.opacity);
      }

      // ---- Ellipses (batched, quadtree-collapsed for unselected points) ----
      const unselectedEllipsesVisible = entry.ellipsesVisible && st.ellipses_visible !== false;
      const selectedEllipsesVisible = entry.selectedEllipsesVisible && st.selected_ellipses_visible !== false;
      const canDrawEllipses = unselectedEllipsesVisible || selectedEllipsesVisible;
      const ellipseStart = performance.now();
      if (canDrawEllipses) {
        const minPx = Math.max(0.0, Number(st.min_ellipse_px || 0.0));
        const maxPerPath = Math.max(250, (st.max_ellipses_per_path | 0) || 2000);

        function addEllipsePath(i, selected) {
          const rx = (entry.a[i] / resolution) * pixelRatio;
          const ry = (entry.b[i] / resolution) * pixelRatio;
          if (rx < minPx && ry < minPx) return false;
          const wrappedX = pyolqt_wrap_x_for_extent(entry.x[i], extent);
          const x = (wrappedX - extent[0]) * scaleX;
          const y = (extent[3] - entry.y[i]) * scaleY;
          const rot = entry.rot[i];
          ctx.moveTo(x + rx * Math.cos(rot), y + rx * Math.sin(rot));
          ctx.ellipse(x, y, rx, ry, rot, 0, TAU);
          ellipseDrawCount++;
          return true;
        }

        function drawEllipseBatch(indices, selected, lineWidth) {
          const fillEll = !!st.fill_ellipses && !selected;
          const batches = new Map();
          for (let k = 0; k < indices.length; k++) {
            const i = indices[k];
            const stroke = ellipseStrokeCssForIndex(i, selected);
            const fill = fillEll ? ellipseFillCssForIndex(i, selected) : "";
            const key = stroke + "|" + fill;
            let batch = batches.get(key);
            if (!batch) {
              batch = { stroke, fill, indices: [] };
              batches.set(key, batch);
            }
            batch.indices.push(i);
          }

          ctx.lineWidth = lineWidth;
          for (const batch of batches.values()) {
            ctx.strokeStyle = batch.stroke;
            if (fillEll) ctx.fillStyle = batch.fill;
            let nInPath = 0;
            ctx.beginPath();
            for (let k = 0; k < batch.indices.length; k++) {
              if (!addEllipsePath(batch.indices[k], selected)) continue;
              nInPath++;
              if (nInPath >= maxPerPath) {
                if (fillEll) ctx.fill();
                ctx.stroke();
                ctx.beginPath();
                nInPath = 0;
              }
            }
            if (nInPath > 0) {
              if (fillEll) ctx.fill();
              ctx.stroke();
            }
          }
        }

        if (unselectedEllipsesVisible) {
          drawEllipseBatch(
            drawIndices,
            false,
            Number(st.ellipse_stroke_width || 1.5) * pixelRatio
          );
        }

        if (selectedEllipsesVisible) {
          drawEllipseBatch(
            selectedDrawIndices,
            true,
            Number(st.selected_ellipse_stroke_width || (st.ellipse_stroke_width || 1.5) * 1.8) * pixelRatio
          );
        }
      }
      const ellipseTime = performance.now() - ellipseStart;

      // ---- Points (batched, quadtree-collapsed for unselected points) ----
      const pointStart = performance.now();
      const batches = new Map();

      function addPointToBatch(i, selectedOverride) {
        const fid = entry.ids[i];
        const selected = selectedOverride === true || fp_selection_has(entry, i);
        if (!selectedOverride && selected) return;
        const wrappedX = pyolqt_wrap_x_for_extent(entry.x[i], extent);
        const x = (wrappedX - extent[0]) * scaleX;
        const y = (extent[3] - entry.y[i]) * scaleY;
        const px = Math.round(x);
        const py = Math.round(y);
        const radius = (selected ? (st.selected_point_radius || 6.0) : (st.point_radius || 3.0)) * pixelRatio;
        const colorKey = pointCssForIndex(i, selected);
        const batchKey = colorKey + '|' + radius;
        let batch = batches.get(batchKey);
        if (!batch) {
          batch = { color: colorKey, radius: radius, points: [] };
          batches.set(batchKey, batch);
        }
        batch.points.push([x, y]);
        pointDrawCount++;
      }

      for (let k = 0; k < drawIndices.length; k++) addPointToBatch(drawIndices[k], false);
      for (let k = 0; k < selectedDrawIndices.length; k++) addPointToBatch(selectedDrawIndices[k], true);

      for (const batch of batches.values()) {
        ctx.fillStyle = batch.color;
        ctx.beginPath();
        for (let k = 0; k < batch.points.length; k++) {
          const pt = batch.points[k];
          ctx.moveTo(pt[0] + batch.radius, pt[1]);
          ctx.arc(pt[0], pt[1], batch.radius, 0, TAU);
        }
        ctx.fill();
      }
      const pointTime = performance.now() - pointStart;
      const totalTime = performance.now() - perfStart;

      if ((entry.x.length > 100) || window.PYOLQT_RENDER_PERF) {
        emitPerf({
          layer_id: entry.layer_id,
          operation: "fast_geopoints_render",
          point_count: entry.x.length,
          visited_node_count: visitedNodeCount,
          collapsed_node_count: collapsedNodeCount,
          scanned_leaf_point_count: scannedLeafPointCount,
          representative_count: representativeCount,
          quadtree_draw_candidate_count: drawIndices.length,
          selected_draw_candidate_count: selectedDrawIndices.length,
          collapse_pixel_threshold: collapsePx.toFixed(2),
          ellipse_draw_count: ellipseDrawCount,
          point_draw_count: pointDrawCount,
          skipped_duplicate_pixels: skippedDuplicatePixels,
          batch_count: batches.size,
          ellipses_visible: !!entry.ellipsesVisible,
          selected_ellipses_visible: !!entry.selectedEllipsesVisible,
          times: {
            query_ms: queryTime.toFixed(2),
            ellipse_ms: ellipseTime.toFixed(2),
            point_ms: pointTime.toFixed(2),
            total_ms: totalTime.toFixed(2)
          }
        });
      }

      entry.renderCache = { key: cacheKey, canvas: canvas };
      return canvas;
    },
  });

  const layer = new ol.layer.Image({ source, visible: entry.visible });
  entry.source = source;
  entry.layer = layer;
}

function cmd_fast_geopoints_add_layer(msg) {
  const layer_id = msg.layer_id;
  const style = msg.style || {};
  const entry = {
    type: 'fast_geopoints',
    layer_id,
    name: msg.name || layer_id,
    visible: (msg.visible !== false),
    opacity: (msg.opacity == null ? 1.0 : msg.opacity),
    selectable: (msg.selectable === true),
    ellipsesVisible: (msg.ellipses_visible != null ? !!msg.ellipses_visible : (style.ellipses_visible !== false)),
    selectedEllipsesVisible: (msg.selected_ellipses_visible != null ? !!msg.selected_ellipses_visible : (style.selected_ellipses_visible !== false)),
    x: [],
    y: [],
    ids: [],
    color_u32: [],
    deleted: [],
    hidden: [],
    a: [],
    b: [],
    rot: [],
    qtRoot: null,
    selectedIds: new Set(),
    selectedIndices: [],
    selectedMask: new Uint8Array(0),
    idIndex: new Map(),
    style,
    source: null,
    layer: null,
    renderVersion: 0,
    renderCache: null,
  };

  fp_qt_init(entry);
  fgp_make_canvas_layer(entry);
  state.map.addLayer(entry.layer);
  state.layers.set(layer_id, entry);
  state.layerByObj.set(entry.layer, layer_id);
}

function cmd_fast_geopoints_add_points(msg) {
  const perfStart = performance.now();
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  const decodeStart = performance.now();
  const pointData = pyolqt_points_from_msg(msg);
  const sma_m = msg.sma_m_b64 ? pyolqt_b64_to_float64(msg.sma_m_b64) : (msg.sma_m || []);
  const smi_m = msg.smi_m_b64 ? pyolqt_b64_to_float64(msg.smi_m_b64) : (msg.smi_m || []);
  const tilt_deg = msg.tilt_deg_b64 ? pyolqt_b64_to_float64(msg.tilt_deg_b64) : (msg.tilt_deg || []);
  const ids = msg.ids_b64 ? pyolqt_b64_to_strings(msg.ids_b64) : (msg.ids || null);
  const colors = msg.colors_b64 ? pyolqt_b64_to_uint32(msg.colors_b64) : (msg.colors || null);
  const decodeMs = performance.now() - decodeStart;

  const startIndex = entry.x.length;
  const convertStart = performance.now();
  const addResult = fp_add_decoded_points(
    entry, pointData, ids, colors,
    (_idx, sourceIndex, _x3857, y3857) => {
      const latRad = _fgp_lat_from_y(y3857);
      const k = _fgp_sec(latRad);
      entry.a.push((Number(sma_m[sourceIndex] || 0.0)) * k);
      entry.b.push((Number(smi_m[sourceIndex] || 0.0)) * k);
      entry.rot.push((90.0 - Number(tilt_deg[sourceIndex] || 0.0)) * Math.PI / 180.0);
    }
  );
  const pointCount = addResult.pointCount;
  const skippedInvalidCount = addResult.skippedInvalidCount;
  const convertIndexMs = performance.now() - convertStart;
  const shouldRedraw = (msg.redraw !== false);
  const redrawStart = performance.now();
  if (shouldRedraw) fgp_redraw(entry);
  const redrawMs = performance.now() - redrawStart;
  const acceptedPointCount = pointCount - skippedInvalidCount;
  emitPerf({
    side: "javascript",
    layer_id: entry.layer_id,
    operation: "fast_geopoints_add_points",
    point_count: pointCount,
    accepted_point_count: acceptedPointCount,
    skipped_invalid_count: skippedInvalidCount,
    start_index: startIndex,
    total_points: entry.x.length,
    times: {
      decode_ms: decodeMs.toFixed(2),
      convert_index_ms: convertIndexMs.toFixed(2),
      accepted_point_us: acceptedPointCount
        ? ((convertIndexMs * 1000.0) / acceptedPointCount).toFixed(2)
        : "0.00",
      redraw_requested: shouldRedraw,
      redraw_request_ms: redrawMs.toFixed(2),
      total_ms: (performance.now() - perfStart).toFixed(2)
    }
  });
}

function cmd_fast_geopoints_redraw(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  fgp_redraw(entry);
}

function cmd_fast_geopoints_clear(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  entry.x = []; entry.y = []; entry.ids = []; entry.color_u32 = []; entry.deleted = []; entry.hidden = [];
  entry.a = []; entry.b = []; entry.rot = [];
  fp_qt_init(entry);
  entry.idIndex = new Map();
  entry.selectedIds = new Set();
  entry.selectedIndices = [];
  entry.selectedMask = new Uint8Array(entry.ids.length);
  fgp_redraw(entry);
  if (msg.emit !== false) fgp_emit_selection(entry);
}

function cmd_fast_geopoints_remove_ids(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  const raw = pyolqt_ids_from_msg(msg);
  const ids = new Set(raw.map(x => String(x)));
  if (ids.size === 0) return;
  for (const id of ids) {
    const i = entry.idIndex.get(id);
    if (i == null || entry.deleted[i]) continue;
    if (!entry.hidden[i]) fp_qt_update_visibility(entry, i, -1);
    entry.deleted[i] = true;
    fp_remove_selected_index(entry, i);
  }
  fgp_redraw(entry);
  fgp_emit_selection(entry);
}

function cmd_fast_geopoints_set_opacity(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  entry.opacity = msg.opacity;
  fgp_redraw(entry);
}

function cmd_fast_geopoints_set_visible(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  entry.visible = !!msg.visible;
  entry.layer.setVisible(entry.visible);
}

function cmd_fast_geopoints_set_selectable(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  entry.selectable = !!msg.selectable;
}

function cmd_fast_geopoints_set_ellipses_visible(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  entry.ellipsesVisible = !!msg.visible;
  fgp_redraw(entry);
}

function cmd_fast_geopoints_set_selected_ellipses_visible(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  entry.selectedEllipsesVisible = !!msg.visible;
  fgp_redraw(entry);
}

function cmd_fast_geopoints_select_set(msg) {
    const perfStart = performance.now();
    const entry = getLayerEntry(msg.layer_id);
    if (entry.type !== "fast_geopoints") return;
    const ids = fp_selection_visible_ids(entry, pyolqt_ids_from_msg(msg));
    const setStart = performance.now();
    fp_apply_selected_ids(entry, ids);
    const setMs = performance.now() - setStart;
    const redrawStart = performance.now();
    fgp_redraw(entry);
    const redrawMs = performance.now() - redrawStart;
    let emitMs = 0.0;
    if (msg.emit !== false) {
      const emitStart = performance.now();
      fgp_emit_selection(entry);
      emitMs = performance.now() - emitStart;
    }
    if (ids.length > 100 || window.PYOLQT_SELECTION_PERF) {
      emitPerf({
        side: "javascript",
        layer_id: entry.layer_id,
        operation: "fast_geopoints_select_set",
        selection_count: ids.length,
        emit_requested: msg.emit !== false,
        times: {
          set_ms: setMs.toFixed(2),
          redraw_request_ms: redrawMs.toFixed(2),
          emit_ms: emitMs.toFixed(2),
          total_ms: (performance.now() - perfStart).toFixed(2)
        }
      });
    }
}

function cmd_fast_geopoints_hide_ids(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  const raw = pyolqt_ids_from_msg(msg);
  const ids = new Set(raw.map(x => String(x)));
  if (ids.size === 0) return;
  let selectionChanged = false;
  for (const id of ids) {
    const i = entry.idIndex.get(id);
    if (i == null || entry.deleted[i] || entry.hidden[i]) continue;
    entry.hidden[i] = true;
    selectionChanged = fp_remove_selected_index(entry, i) || selectionChanged;
    fp_qt_update_visibility(entry, i, -1);
  }
  fgp_redraw(entry);
  if (selectionChanged) fgp_emit_selection(entry);
}

function cmd_fast_geopoints_show_ids(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  const raw = pyolqt_ids_from_msg(msg);
  const ids = new Set(raw.map(x => String(x)));
  if (ids.size === 0) return;
  for (const id of ids) {
    const i = entry.idIndex.get(id);
    if (i == null || entry.deleted[i] || !entry.hidden[i]) continue;
    entry.hidden[i] = false;
    fp_qt_update_visibility(entry, i, 1);
  }
  fgp_redraw(entry);
}

function cmd_fast_geopoints_show_all(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  entry.hidden.fill(false);
  fp_qt_rebuild_visibility(entry);
  fgp_redraw(entry);
}

function cmd_fast_geopoints_set_colors(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== 'fast_geopoints') return;
  const fids = msg.feature_ids_b64 ? pyolqt_b64_to_strings(msg.feature_ids_b64) : (msg.feature_ids || []);
  const colors = msg.colors_b64 ? pyolqt_b64_to_uint32(msg.colors_b64) : (msg.colors || []);
  if (fids.length !== colors.length) return;
  
  // Update colors for the specified features
  for (let k = 0; k < fids.length; k++) {
    const idx = entry.idIndex.get(String(fids[k]));
    if (idx != null) {
      entry.color_u32[idx] = colors[k] >>> 0;
    }
  }
  
  fgp_redraw(entry);
}

function cmd_fast_geopoints_set_all_colors(msg) {
  const perfStart = performance.now();
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_geopoints") return;
  const colors = msg.colors_b64 ? pyolqt_b64_to_uint32(msg.colors_b64) : (msg.colors || []);
  if (colors.length !== entry.color_u32.length) return;
  const updateStart = performance.now();
  for (let i = 0; i < colors.length; i++) {
    entry.color_u32[i] = colors[i] >>> 0;
  }
  const updateMs = performance.now() - updateStart;
  const redrawStart = performance.now();
  fgp_redraw(entry);
  const redrawMs = performance.now() - redrawStart;
  emitPerf({
    side: "javascript",
    operation: "fast_geopoints_set_all_colors",
    layer_id: entry.layer_id,
    color_count: colors.length,
    times: {
      update_ms: updateMs.toFixed(2),
      redraw_ms: redrawMs.toFixed(2),
      total_ms: (performance.now() - perfStart).toFixed(2),
    },
  });
}

function cmd_fast_geopoints_clear_colors(msg) {
  const entry = getLayerEntry(msg.layer_id);
  if (entry.type !== "fast_geopoints") return;
  entry.color_u32.fill(0);
  fgp_redraw(entry);
}

function fp_install_interactions() {
  state.map.on("singleclick", function(evt) {
    const orig = evt.originalEvent;
    const mod = orig && (orig.ctrlKey || orig.metaKey);
    const coord = evt.coordinate;
    const ll_coord = p3857_to_lonlat(coord);
    fp_emit_singleclick(
      ll_coord,
      orig.ctrlKey,
      orig.metaKey,
      orig.shiftKey,
      orig.altKey
    );
    if (!mod) return;
    for (const [layer_id, entry] of state.layers.entries()) {
      if ((entry.type !== "fast_points" && entry.type !== "fast_geopoints") || !entry.selectable) continue;
      const perfStart = performance.now();
      const res = state.map.getView().getResolution() || 1.0;
      const radius_m = Math.max(5.0, res * 8.0);
      const pickStart = performance.now();
      const idx = fp_pick_nearest(entry, coord, radius_m);
      const pickMs = performance.now() - pickStart;
      if (idx < 0) continue;
      const fid = entry.ids[idx];
      fp_toggle_selected_index(entry, idx);
      const redrawStart = performance.now();
      if (entry.type === "fast_geopoints") fgp_redraw(entry);
      else fp_redraw(entry);
      const redrawMs = performance.now() - redrawStart;
      const emitStart = performance.now();
      fp_emit_selection(entry);
      const emitMs = performance.now() - emitStart;
      emitPerf({
        side: "javascript",
        layer_id: entry.layer_id,
        operation: "fast_points_singleclick_selection",
        selection_count: (entry.selectedIndices || []).length,
        times: {
          pick_ms: pickMs.toFixed(2),
          redraw_request_ms: redrawMs.toFixed(2),
          emit_ms: emitMs.toFixed(2),
          total_ms: (performance.now() - perfStart).toFixed(2)
        }
      });
      break;
    }
  });

  const dragBox = new ol.interaction.DragBox({
    condition: function(evt) {
      const oe = evt.originalEvent;
      return oe && (oe.ctrlKey || oe.metaKey);
    }
  });
  state.map.addInteraction(dragBox);

  dragBox.on("boxend", function() {
    const perfStart = performance.now();
    const extent = dragBox.getGeometry().getExtent();
    let handledLayerCount = 0;
    for (const [layer_id, entry] of state.layers.entries()) {
      if ((entry.type !== "fast_points" && entry.type !== "fast_geopoints") || !entry.selectable) continue;
      const queryStart = performance.now();
      const query = fp_qt_query_extent(entry, extent);
      const cand = query.indices;
      const queryMs = performance.now() - queryStart;
      const buildStart = performance.now();
      const nextIndices = [];
      for (let k = 0; k < cand.length; k++) {
        const i = cand[k];
        if (entry.deleted[i] || entry.hidden[i]) continue;
        const x = pyolqt_wrap_x_for_extent(entry.x[i], extent), y = entry.y[i];
        if (x >= extent[0] && x <= extent[2] && y >= extent[1] && y <= extent[3]) nextIndices.push(i);
      }
      const buildMs = performance.now() - buildStart;
      // Only emit selection if something was selected in this layer or if clearing previous selection
      if (nextIndices.length > 0 || (entry.selectedIndices || []).length > 0) {
        fp_apply_selected_indices(entry, nextIndices);
        const redrawStart = performance.now();
        if (entry.type === "fast_geopoints") fgp_redraw(entry);
        else fp_redraw(entry);
        const redrawMs = performance.now() - redrawStart;
        const emitStart = performance.now();
        fp_emit_selection(entry);
        const emitMs = performance.now() - emitStart;
        emitPerf({
          side: "javascript",
          layer_id: entry.layer_id,
          operation: "fast_points_dragbox_selection",
          layer_type: entry.type,
          query_index: "quadtree",
          candidate_count: cand.length,
          selection_count: nextIndices.length,
          visited_node_count: query.stats.visitedNodeCount,
          skipped_node_count: query.stats.skippedNodeCount,
          scanned_leaf_point_count: query.stats.scannedLeafPointCount,
          times: {
            query_ms: queryMs.toFixed(2),
            build_ms: buildMs.toFixed(2),
            redraw_request_ms: redrawMs.toFixed(2),
            emit_ms: emitMs.toFixed(2),
            total_ms: (performance.now() - perfStart).toFixed(2)
          }
        });
      }
      handledLayerCount++;
    }
    emitPerf({
      side: "javascript",
      operation: "fast_layer_dragbox_selection_exit",
      handled_layer_count: handledLayerCount,
      elapsed_ms: (performance.now() - perfStart).toFixed(2)
    });
  });
}
function lonlat_to_3857(lon, lat) { return ol.proj.fromLonLat([lon, lat]); }
function p3857_to_lonlat(coord) { return ol.proj.toLonLat(coord); }

function _pick_context_feature(pixel) {
  const st = window._pyolqt_state;
  if (!st || !st.map) return null;
  let picked = null;
  st.map.forEachFeatureAtPixel(pixel, function(feature, layer) {
    if (picked) return picked;
    if (!feature) return null;
    const layer_id = feature.get('_layer_id') || st.layerByObj.get(layer) || null;
    const feature_id = feature.getId();
    if (!layer_id || feature_id == null) return null;
    picked = {
      layer_id: String(layer_id),
      feature_id: String(feature_id),
    };
    return feature;
  });
  return picked;
}

function _install_map_click_bridge() {
  const st = window._pyolqt_state;
  if (!st || !st.map || st.mapClickInstalled) return;
  const viewport = st.map.getViewport();
  if (!viewport) return;

  // A focused viewport makes ordinary key holds available to the map without
  // intercepting keyboard input intended for the rest of the Qt application.
  viewport.tabIndex = 0;
  viewport.addEventListener('pointerdown', () => viewport.focus());
  // Listen on window so a user can hold a key *before* their first map click.
  // We only observe the event; typing and browser defaults are left untouched.
  window.addEventListener('keydown', (evt) => st.heldKeys.add(String(evt.key || '').toLowerCase()), true);
  window.addEventListener('keyup', (evt) => st.heldKeys.delete(String(evt.key || '').toLowerCase()), true);
  window.addEventListener('blur', () => st.heldKeys.clear());

  // OpenLayers waits briefly before emitting ``singleclick`` to distinguish it
  // from a double click.  Snapshot now, at the immediate map ``click`` event,
  // so a key released during that delay remains associated with this click.
  st.map.on('click', function(evt) {
    if (evt.originalEvent) {
      st.mapClickKeySnapshots.set(evt.originalEvent, Array.from(st.heldKeys));
    }
  });
  st.map.on('singleclick', function(evt) {
    const original = evt.originalEvent || {};
    const lonlat = p3857_to_lonlat(evt.coordinate);
    const picked = _pick_context_feature(evt.pixel) || {};
    emitToPython('map_click', {
      lon: lonlat[0], lat: lonlat[1],
      ctrl_key: !!original.ctrlKey, meta_key: !!original.metaKey,
      shift_key: !!original.shiftKey, alt_key: !!original.altKey,
      keys: st.mapClickKeySnapshots.get(original) || Array.from(st.heldKeys),
      layer_id: picked.layer_id || null, feature_id: picked.feature_id || null,
    });
  });
  st.mapClickInstalled = true;
}

function _install_context_menu_bridge() {
  const st = window._pyolqt_state;
  if (!st || !st.map || st.contextMenuInstalled) return;
  const viewport = st.map.getViewport();
  if (!viewport) return;
  viewport.addEventListener('contextmenu', function(evt) {
    evt.preventDefault();
    const pixel = st.map.getEventPixel(evt);
    const coord = st.map.getCoordinateFromPixel(pixel);
    const lonlat = p3857_to_lonlat(coord);
    const picked = _pick_context_feature(pixel) || {};
    emitToPython('contextmenu', {
      lon: lonlat[0],
      lat: lonlat[1],
      client_x: evt.clientX,
      client_y: evt.clientY,
      layer_id: picked.layer_id || null,
      feature_id: picked.feature_id || null,
    });
  });
  st.contextMenuInstalled = true;
}

// ---- Measurement Mode Functions ----

// Calculate geodesic distance using Haversine formula
function geodesicDistance(lon1, lat1, lon2, lat2) {
  const R = 6371000; // Earth's radius in meters
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const deltaPhi = (lat2 - lat1) * Math.PI / 180;
  const deltaLambda = (lon2 - lon1) * Math.PI / 180;

  const a = Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
            Math.cos(phi1) * Math.cos(phi2) *
            Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // Distance in meters
}

// Generate intermediate points along a great-circle path
// Returns array of [lon, lat] coordinates including start and end points
function interpolateGeodesicLine(lon1, lat1, lon2, lat2, numSegments = null) {
  // Segment distance threshold for determining number of interpolation segments
  const SEGMENT_DISTANCE_METERS = 100000; // 100 km
  
  // Calculate distance to determine number of segments if not provided
  const distance = geodesicDistance(lon1, lat1, lon2, lat2);
  
  // Handle very short distances - just return start and end points
  if (distance < 1.0) {
    return [[lon1, lat1], [lon2, lat2]];
  }
  
  // Use one segment per ~100km for smooth curves, minimum 1, maximum 100
  if (numSegments === null) {
    numSegments = Math.max(1, Math.min(100, Math.floor(distance / SEGMENT_DISTANCE_METERS)));
  }
  
  const points = [];
  
  // Convert to radians
  const lat1Rad = lat1 * Math.PI / 180;
  const lon1Rad = lon1 * Math.PI / 180;
  const lat2Rad = lat2 * Math.PI / 180;
  const lon2Rad = lon2 * Math.PI / 180;
  
  // Calculate angular distance
  const d = distance / 6371000; // Angular distance in radians
  
  // Handle very small angular distances - just return start and end points
  // This prevents division by zero in slerp calculation
  if (d < 1e-10) {
    return [[lon1, lat1], [lon2, lat2]];
  }
  
  for (let i = 0; i <= numSegments; i++) {
    const f = i / numSegments;
    
    // Spherical linear interpolation (slerp)
    const a = Math.sin((1 - f) * d) / Math.sin(d);
    const b = Math.sin(f * d) / Math.sin(d);
    
    const x = a * Math.cos(lat1Rad) * Math.cos(lon1Rad) + b * Math.cos(lat2Rad) * Math.cos(lon2Rad);
    const y = a * Math.cos(lat1Rad) * Math.sin(lon1Rad) + b * Math.cos(lat2Rad) * Math.sin(lon2Rad);
    const z = a * Math.sin(lat1Rad) + b * Math.sin(lat2Rad);
    
    const latRad = Math.atan2(z, Math.sqrt(x * x + y * y));
    const lonRad = Math.atan2(y, x);
    
    points.push([lonRad * 180 / Math.PI, latRad * 180 / Math.PI]);
  }
  
  return points;
}

// Format distance for display
function formatDistance(meters) {
  if (meters < 1000) {
    return meters.toFixed(1) + ' m';
  } else if (meters < 100000) {
    return (meters / 1000).toFixed(2) + ' km';
  } else {
    return (meters / 1000).toFixed(0) + ' km';
  }
}

function initMeasurementLayer() {
  if (state.measureSource) return; // Already initialized
  
  state.measureSource = new ol.source.Vector();
  state.measureLayer = new ol.layer.Vector({
    source: state.measureSource,
    style: new ol.style.Style({
      stroke: new ol.style.Stroke({
        color: 'rgba(255, 0, 0, 0.8)',
        width: 2,
        lineDash: [10, 5]
      }),
      fill: new ol.style.Fill({
        color: 'rgba(255, 0, 0, 0.1)'
      }),
      image: new ol.style.Circle({
        radius: 5,
        fill: new ol.style.Fill({
          color: 'rgba(255, 0, 0, 0.8)'
        }),
        stroke: new ol.style.Stroke({
          color: 'rgba(255, 255, 255, 0.8)',
          width: 2
        })
      })
    }),
    zIndex: 1000 // Ensure measurement layer is on top
  });
  
  if (state.map) {
    state.map.addLayer(state.measureLayer);
  }
  
  // Create tooltip overlay
  const tooltipElement = document.createElement('div');
  tooltipElement.className = 'ol-tooltip ol-tooltip-measure';
  tooltipElement.style.cssText = 'position: absolute; background-color: rgba(0, 0, 0, 0.7); color: white; padding: 6px 10px; border-radius: 4px; font-size: 12px; white-space: nowrap; pointer-events: none;';
  
  state.measureOverlay = new ol.Overlay({
    element: tooltipElement,
    offset: [0, -15],
    positioning: 'bottom-center',
    stopEvent: false
  });
  
  if (state.map) {
    state.map.addOverlay(state.measureOverlay);
  }
}

function updateMeasurementTooltip(coord3857, segmentDistance, cumulativeDistance) {
  if (!state.measureOverlay) return;
  
  const element = state.measureOverlay.getElement();
  if (!element) return;
  
  let html = '';
  if (segmentDistance !== null) {
    html += '<div>Segment: ' + formatDistance(segmentDistance) + '</div>';
  }
  if (cumulativeDistance !== null) {
    html += '<div>Total: ' + formatDistance(cumulativeDistance) + '</div>';
  }
  
  element.innerHTML = html;
  state.measureOverlay.setPosition(coord3857);
}

function calculateMeasurementDistances(mouseCoord) {
  if (state.measurePoints.length === 0) {
    return { segment: null, cumulative: null };
  }
  
  const lastPoint = state.measurePoints[state.measurePoints.length - 1];
  const segmentDistance = geodesicDistance(
    lastPoint[0], lastPoint[1],
    mouseCoord[0], mouseCoord[1]
  );
  
  let cumulativeDistance = 0;
  for (let i = 0; i < state.measurePoints.length - 1; i++) {
    cumulativeDistance += geodesicDistance(
      state.measurePoints[i][0], state.measurePoints[i][1],
      state.measurePoints[i + 1][0], state.measurePoints[i + 1][1]
    );
  }
  cumulativeDistance += segmentDistance;
  
  return { segment: segmentDistance, cumulative: cumulativeDistance };
}

function updateMeasurementGeometry(mouseCoord3857) {
  if (!state.measureSource) return;

  // Clear previous temp geometry without scanning all features.
  if (state.measureTempFeature) {
    state.measureSource.removeFeature(state.measureTempFeature);
    state.measureTempFeature = null;
  }
  
  if (state.measurePoints.length === 0) return;
  
  // Draw great-circle line from last point to mouse cursor
  const lastPoint = state.measurePoints[state.measurePoints.length - 1];
  const mouseCoord = ol.proj.toLonLat(mouseCoord3857);
  
  // Generate intermediate points along the great-circle path
  const geodesicPoints = interpolateGeodesicLine(
    lastPoint[0], lastPoint[1],
    mouseCoord[0], mouseCoord[1]
  );
  
  // Convert all points to Web Mercator projection
  const coords3857 = geodesicPoints.map(pt => lonlat_to_3857(pt[0], pt[1]));
  
  const lineFeature = new ol.Feature({
    geometry: new ol.geom.LineString(coords3857),
    _temp: true
  });

  state.measureTempFeature = lineFeature;
  state.measureSource.addFeature(lineFeature);
}

function onMeasurementPointerMove(evt) {
  if (!state.measureMode) return;
  
  const coord3857 = evt.coordinate;
  const coord = ol.proj.toLonLat(coord3857);
  
  updateMeasurementGeometry(coord3857);
  
  const distances = calculateMeasurementDistances(coord);
  updateMeasurementTooltip(coord3857, distances.segment, distances.cumulative);
}

function onMeasurementClick(evt) {
  if (!state.measureMode) return;
  
  const coord3857 = evt.coordinate;
  const coord = ol.proj.toLonLat(coord3857); // [lon, lat]
  
  // Add point marker
  const pointFeature = new ol.Feature({
    geometry: new ol.geom.Point(coord3857),
    _permanent: true
  });
  state.measureSource.addFeature(pointFeature);
  
  // Calculate distances
  let segmentDistance = null;
  let cumulativeDistance = 0;
  
  if (state.measurePoints.length > 0) {
    const lastPoint = state.measurePoints[state.measurePoints.length - 1];
    segmentDistance = geodesicDistance(
      lastPoint[0], lastPoint[1],
      coord[0], coord[1]
    );
    
    // Calculate cumulative distance
    for (let i = 0; i < state.measurePoints.length - 1; i++) {
      cumulativeDistance += geodesicDistance(
        state.measurePoints[i][0], state.measurePoints[i][1],
        state.measurePoints[i + 1][0], state.measurePoints[i + 1][1]
      );
    }
    cumulativeDistance += segmentDistance;
    
    // Draw permanent great-circle line from previous point to new point
    const geodesicPoints = interpolateGeodesicLine(
      lastPoint[0], lastPoint[1],
      coord[0], coord[1]
    );
    
    // Convert all points to Web Mercator projection
    const coords3857 = geodesicPoints.map(pt => lonlat_to_3857(pt[0], pt[1]));
    
    const lineFeature = new ol.Feature({
      geometry: new ol.geom.LineString(coords3857),
      _permanent: true
    });
    state.measureSource.addFeature(lineFeature);
  }
  
  // Add point to measurement
  state.measurePoints.push(coord);
  
  // Emit event to Python
  emitToPython('measurement', {
    segment_distance_m: segmentDistance,
    cumulative_distance_m: cumulativeDistance,
    lon: coord[0],
    lat: coord[1],
    point_index: state.measurePoints.length - 1
  });
}

function onMeasurementKeyDown(evt) {
  if (!state.measureMode) return;
  
  // Exit measurement mode on Escape key
  if (evt.key === 'Escape' || evt.keyCode === 27) {
    setMeasureMode(false);
    evt.preventDefault();
  }
}

function setMeasureMode(enabled) {
  if (!state.map) return;
  
  // Initialize measurement layer if needed
  if (enabled && !state.measureSource) {
    initMeasurementLayer();
  }
  
  state.measureMode = enabled;
  
  if (enabled) {
    // Reset measurement state
    state.measurePoints = [];
    state.measureTempFeature = null;
    
    // Hide tooltip initially
    if (state.measureOverlay) {
      state.measureOverlay.setPosition(undefined);
    }
    
    // Add event listeners
    state.measurePointerMoveKey = state.map.on('pointermove', onMeasurementPointerMove);
    state.measureClickKey = state.map.on('singleclick', onMeasurementClick);
    // For keydown, just set a flag since addEventListener returns undefined
    document.addEventListener('keydown', onMeasurementKeyDown);
    state.measureKeyDownKey = true; // Flag to track if listener is active
    
    // Disable selection interactions while measuring
    if (state.selectInteraction) {
      state.selectInteraction.setActive(false);
    }
    if (state.dragBox) {
      state.dragBox.setActive(false);
    }
    
    // Change cursor
    if (state.map.getTargetElement()) {
      state.map.getTargetElement().style.cursor = 'crosshair';
    }
  } else {
    // Remove event listeners
    if (state.measurePointerMoveKey) {
      ol.Observable.unByKey(state.measurePointerMoveKey);
      state.measurePointerMoveKey = null;
    }
    if (state.measureClickKey) {
      ol.Observable.unByKey(state.measureClickKey);
      state.measureClickKey = null;
    }
    if (state.measureKeyDownKey) {
      document.removeEventListener('keydown', onMeasurementKeyDown);
      state.measureKeyDownKey = null;
    }
    
    // Re-enable selection interactions
    if (state.selectInteraction) {
      state.selectInteraction.setActive(true);
    }
    if (state.dragBox) {
      state.dragBox.setActive(true);
    }
    
    // Reset cursor
    if (state.map.getTargetElement()) {
      state.map.getTargetElement().style.cursor = '';
    }
    
    // Hide tooltip
    if (state.measureOverlay) {
      state.measureOverlay.setPosition(undefined);
    }
    
    // Remove temp feature
    if (state.measureSource && state.measureTempFeature) {
      state.measureSource.removeFeature(state.measureTempFeature);
      state.measureTempFeature = null;
    }
  }
}

function clearMeasurements() {
  state.measurePoints = [];
  state.measureTempFeature = null;
  
  if (state.measureSource) {
    state.measureSource.clear();
  }
  
  if (state.measureOverlay) {
    state.measureOverlay.setPosition(undefined);
  }
}

function cmd_measure_set_mode(msg) {
  setMeasureMode(!!msg.enabled);
}

function cmd_measure_clear(msg) {
  clearMeasurements();
}

// ---- End Measurement Mode Functions ----


  function extent_from_bounds(boundsLonLat) {
    const a = boundsLonLat[0], b = boundsLonLat[1];
    const minLon = Math.min(a[0], b[0]);
    const minLat = Math.min(a[1], b[1]);
    const maxLon = Math.max(a[0], b[0]);
    const maxLat = Math.max(a[1], b[1]);
    const bl = lonlat_to_3857(minLon, minLat);
    const tr = lonlat_to_3857(maxLon, maxLat);
    return [bl[0], bl[1], tr[0], tr[1]];
  }

  const VECTOR_SELECTION_RGBA = [0, 255, 255, 255];
  const VECTOR_SELECTION_CSS = rgba_to_css(VECTOR_SELECTION_RGBA);

  function can_tint_icon_src(src, crossOrigin) {
    const lowerSrc = String(src).toLowerCase();
    if (crossOrigin != null) return true;
    if (lowerSrc.startsWith("data:") || lowerSrc.startsWith("blob:")) return true;
    try {
      return new URL(src, window.location.href).origin === window.location.origin;
    } catch (e) {
      return false;
    }
  }

  function style_from_simple(s, selected) {
    selected = !!selected;
    if (typeof s.icon_src === "string" && s.icon_src.length > 0) {
      const baseScale = (typeof s.scale === "number" ? s.scale : 1.0);
      const selectedIconSrc = (
        typeof s.selected_icon_src === "string" && s.selected_icon_src.length > 0
      ) ? s.selected_icon_src : null;
      const iconSrc = (selected && selectedIconSrc) ? selectedIconSrc : s.icon_src;
      const crossOrigin = s.cross_origin;
      const hasSelectedIcon = selected && !!selectedIconSrc;
      const canTint = selected && !hasSelectedIcon && can_tint_icon_src(iconSrc, crossOrigin);
      const iconOptions = {
        src: iconSrc,
        scale: selected ? baseScale * 1.15 : baseScale,
        opacity: (typeof s.opacity === "number" ? s.opacity : 1.0),
        anchor: (Array.isArray(s.anchor) && s.anchor.length === 2)
          ? s.anchor
          : [0.5, 1.0],
        anchorXUnits: s.anchor_x_units || "fraction",
        anchorYUnits: s.anchor_y_units || "fraction",
        rotation: (typeof s.rotation_deg === "number"
          ? s.rotation_deg * Math.PI / 180.0
          : 0.0),
        rotateWithView: !!s.rotate_with_view,
      };
      if (canTint) iconOptions.color = VECTOR_SELECTION_CSS;
      if (crossOrigin != null) iconOptions.crossOrigin = crossOrigin;
      const iconStyle = new ol.style.Style({
        image: new ol.style.Icon(iconOptions),
      });
      if (!selected || canTint) return iconStyle;
      const haloRadius = Math.max(8, 12 * Math.max(1, baseScale));
      return [
        new ol.style.Style({
          image: new ol.style.Circle({
            radius: haloRadius,
            fill: new ol.style.Fill({ color: "rgba(0,255,255,0.35)" }),
            stroke: new ol.style.Stroke({ color: VECTOR_SELECTION_CSS, width: 2 }),
          }),
        }),
        iconStyle,
      ];
    }

    const stroke = new ol.style.Stroke({
      color: selected ? VECTOR_SELECTION_CSS : (s.stroke || "rgba(0,0,0,1)"),
      width: selected
        ? Math.max(2, (s.stroke_width || 1) + 1)
        : (s.stroke_width || 1),
    });
    const fill = new ol.style.Fill({
      color: selected ? "rgba(0,255,255,0.35)" : (s.fill || "rgba(0,0,0,0)"),
    });

    if (typeof s.radius === "number") {
      return new ol.style.Style({
        image: new ol.style.Circle({
          radius: selected ? s.radius + 2 : s.radius,
          fill,
          stroke,
        }),
      });
    }
    return new ol.style.Style({ stroke, fill });
  }

  function selected_style_for_feature(feature) {
    const styleSpec = feature && feature.get ? feature.get("_pyolqt_style") : null;
    if (styleSpec) return style_from_simple(styleSpec, true);
    return style_from_simple({}, true);
  }

  function circle_polygon_lonlat(centerLonLat, radius_m, segments) {
    const center = lonlat_to_3857(centerLonLat[0], centerLonLat[1]);
    const coords = [];
    const n = Math.max(12, segments | 0);
    for (let i = 0; i <= n; i++) {
      const t = (i / n) * 2 * Math.PI;
      coords.push([center[0] + radius_m * Math.cos(t), center[1] + radius_m * Math.sin(t)]);
    }
    return new ol.geom.Polygon([coords]);
  }
 function ellipse_polygon_lonlat(centerLonLat, sma_m, smi_m, tilt_deg, segments) {
   const center = lonlat_to_3857(centerLonLat[0], centerLonLat[1]);
   // tilt_deg is bearing clockwise from TRUE NORTH.
   // Convert to math angle from +X (EAST):
   const tilt = (90.0 - (tilt_deg || 0)) * Math.PI / 180.0;
   const n = Math.max(24, segments | 0);
   const coords = [];
   const c = Math.cos(tilt), s = Math.sin(tilt);
   for (let i = 0; i <= n; i++) {
     const t = (i / n) * 2 * Math.PI;
     const ex = sma_m * Math.cos(t);
     const ey = smi_m * Math.sin(t);
     const rx = ex * c - ey * s;
     const ry = ex * s + ey * c;
     coords.push([center[0] + rx, center[1] + ry]);
   }
   return new ol.geom.Polygon([coords]);
 }


// ---- Coordinate Display ----
function initCoordinateDisplay() {
  if (state.coordinateOverlay) return; // Already initialized
  
  // Create coordinate overlay element
  const coordElement = document.createElement('div');
  coordElement.className = 'ol-coordinate-display';
  coordElement.style.cssText = 
    'position: absolute; ' +
    'bottom: 8px; ' +
    'right: 8px; ' +
    'background-color: rgba(255, 255, 255, 0.9); ' +
    'color: #333; ' +
    'padding: 6px 10px; ' +
    'border-radius: 4px; ' +
    'font-size: 12px; ' +
    'font-family: monospace; ' +
    'white-space: nowrap; ' +
    'pointer-events: none; ' +
    'box-shadow: 0 1px 4px rgba(0,0,0,0.3); ' +
    'z-index: 1000; ' +
    'display: none; ' +
    'min-width: 270px; ' +
    'box-sizing: border-box;';
  
  state.coordinateOverlay = coordElement;
  
  if (state.map) {
    state.map.getTargetElement().appendChild(coordElement);
  }
}

function updateCoordinateDisplay(pixel) {
  if (!state.coordinateOverlay || !state.map) return;
  
  const coord3857 = state.map.getCoordinateFromPixel(pixel);
  if (!coord3857) {
    state.coordinateOverlay.style.display = 'none';
    return;
  }
  
  const lonlat = ol.proj.toLonLat(coord3857);
  const lon = lonlat[0].toFixed(6);
  const lat = lonlat[1].toFixed(6);
  
  state.coordinateOverlay.textContent = 'Lat: ' + lat + ', Lon: ' + lon;
  state.coordinateOverlay.style.display = 'block';
}

function setCoordinateDisplayVisible(visible) {
  initCoordinateDisplay(); // Ensure it's initialized
  
  if (!state.map || !state.coordinateOverlay) return;
  
  if (visible) {
    // Add pointer move listener with throttling for better performance
    if (!state.coordinatePointerMoveKey) {
      let lastUpdate = 0;
      const throttleMs = 50; // Update at most every 50ms (20fps)
      
      state.coordinatePointerMoveKey = state.map.on('pointermove', function(evt) {
        const now = Date.now();
        if (now - lastUpdate >= throttleMs) {
          lastUpdate = now;
          updateCoordinateDisplay(evt.pixel);
        }
      });
    }
  } else {
    // Remove pointer move listener
    if (state.coordinatePointerMoveKey) {
      ol.Observable.unByKey(state.coordinatePointerMoveKey);
      state.coordinatePointerMoveKey = null;
    }
    // Hide the overlay
    if (state.coordinateOverlay) {
      state.coordinateOverlay.style.display = 'none';
    }
  }
}

function cmd_coordinates_set_visible(msg) {
  setCoordinateDisplayVisible(!!msg.visible);
}

function countryBoundariesStyle(strokeColorOverride) {
  const strokeColor = strokeColorOverride || '#334155';
  const strokeWidth = 1.0;
  return new ol.style.Style({
    fill: new ol.style.Fill({ color: 'rgba(0, 0, 0, 0.0)' }),
    stroke: new ol.style.Stroke({ color: strokeColor, width: strokeWidth }),
  });
}

function createCountryBoundariesLayer() {
  if (state.countryBoundariesLayer) return state.countryBoundariesLayer;

  const source = new ol.source.Vector();
  const layer = new ol.layer.Vector({
    source,
    visible: false,
    style: countryBoundariesStyle(state.countryBoundariesStrokeColor),
  });
  layer.set('id', '_country_boundaries');
  layer.setZIndex(50);
  state.countryBoundariesLayer = layer;
  return layer;
}

function hydrologyStyle(feature) {
  const featureClass = (feature.get('featurecla') || '').toLowerCase();
  const geometry = feature.getGeometry();
  const geometryType = geometry ? geometry.getType() : '';
  const isRiver = featureClass.includes('river');
  const isPolygon = geometryType === 'Polygon' || geometryType === 'MultiPolygon';

  if (isRiver) {
    return new ol.style.Style({
      stroke: new ol.style.Stroke({ color: '#1d4ed8', width: 1.5 }),
    });
  }

  if (isPolygon) {
    return new ol.style.Style({
      fill: new ol.style.Fill({ color: 'rgba(59, 130, 246, 0.35)' }),
      stroke: new ol.style.Stroke({ color: '#2563eb', width: 1.0 }),
    });
  }

  return new ol.style.Style({
    stroke: new ol.style.Stroke({ color: '#2563eb', width: 2.5 }),
  });
}

function createHydrologyLayer() {
  if (state.hydrologyLayer) return state.hydrologyLayer;

  const source = new ol.source.Vector();
  const layer = new ol.layer.Vector({
    source,
    visible: false,
    style: hydrologyStyle,
  });
  layer.set('id', '_hydrology');
  layer.setZIndex(51);
  state.hydrologyLayer = layer;
  return layer;
}

async function fetchGeoJSONText(resourceName) {
  const gzResp = await fetch(`/resources/${resourceName}.geojson.gz`);
  if (!gzResp.ok) {
    throw new Error(resourceName + '.geojson.gz not available');
  }

  if (typeof DecompressionStream !== 'undefined' && gzResp.body) {
    const stream = gzResp.body.pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }

  const fallbackResp = await fetch(`/resources/${resourceName}.geojson`);
  if (!fallbackResp.ok) {
    throw new Error(resourceName + '.geojson fallback not available');
  }
  return await fallbackResp.text();
}

function setCountryBoundariesVisible(visible) {
  if (!state.map) return;

  const countryLayer = createCountryBoundariesLayer();
  const hydrologyLayer = createHydrologyLayer();
  countryLayer.setVisible(!!visible);
  hydrologyLayer.setVisible(!!visible);

  if (!visible) return;

  if (!state.countryBoundariesLoaded && !state.countryBoundariesLoadPromise) {
    state.countryBoundariesLoadPromise = fetchGeoJSONText('countries')
      .then((geojsonText) => {
        const geojson = JSON.parse(geojsonText);
        const fmt = new ol.format.GeoJSON();
        const features = fmt.readFeatures(geojson, {
          featureProjection: 'EPSG:3857',
        });

        countryLayer.getSource().clear(true);
        countryLayer.getSource().addFeatures(features);
        state.countryBoundariesLoaded = true;
        log('countries layer loaded (' + features.length + ' features)');
      })
      .catch((err) => {
        console.warn('[pyopenlayersqt]', 'unable to load country boundaries', err);
      })
      .finally(() => {
        state.countryBoundariesLoadPromise = null;
      });
  }

  if (!state.hydrologyLoaded && !state.hydrologyLoadPromise) {
    state.hydrologyLoadPromise = fetchGeoJSONText('lakes')
      .then((geojsonText) => {
        const geojson = JSON.parse(geojsonText);
        const fmt = new ol.format.GeoJSON();
        const features = fmt.readFeatures(geojson, {
          featureProjection: 'EPSG:3857',
        });

        hydrologyLayer.getSource().clear(true);
        hydrologyLayer.getSource().addFeatures(features);
        state.hydrologyLoaded = true;
        log('hydrology layer loaded (' + features.length + ' features)');
      })
      .catch((err) => {
        console.warn('[pyopenlayersqt]', 'unable to load hydrology data', err);
      })
      .finally(() => {
        state.hydrologyLoadPromise = null;
      });
  }
}
function cmd_countries_set_visible(msg) {
  if (Object.prototype.hasOwnProperty.call(msg, 'stroke_color')) {
    state.countryBoundariesStrokeColor = msg.stroke_color || null;
    const layer = createCountryBoundariesLayer();
    layer.setStyle(countryBoundariesStyle(state.countryBoundariesStrokeColor));
  }
  setCountryBoundariesVisible(!!msg.visible);
}


  function normalize_vertex_editing_mode(value, fallback) {
    const raw = (value == null) ? fallback : value;
    if (raw === true) return "move";
    if (raw === false) return "none";
    const mode = String(raw == null ? "move" : raw).toLowerCase();
    if (["none", "off", "false", "disabled"].includes(mode)) return "none";
    if (["move", "vertices", "existing", "existing_vertices"].includes(mode)) return "move";
    if (["modify", "full", "insert", "insert_delete", "all"].includes(mode)) return "modify";
    return "move";
  }

  function vector_feature_is_movable(feature, layer) {
    if (!feature || feature.get("_pyolqt_handle")) return false;
    const layer_id = feature.get("_layer_id") || (layer ? state.layerByObj.get(layer) : null);
    if (!layer_id) return false;
    const e = state.layers.get(layer_id);
    if (!e || e.type !== "vector" || !e.movable) return false;
    return feature.get("_pyolqt_movable") !== false;
  }

  function vector_feature_vertex_mode(feature) {
    if (!feature || feature.get("_pyolqt_handle")) return "none";
    if (feature.get("_gradient_parent")) return "none";
    const shapeKind = feature.get("_pyolqt_shape_kind") || "";
    if (shapeKind === "circle" || shapeKind === "ellipse") return "none";
    const layer_id = feature.get("_layer_id") || "";
    const e = state.layers.get(layer_id);
    if (!e || e.type !== "vector" || !e.movable) return "none";
    if (feature.get("_pyolqt_movable") === false) return "none";
    return normalize_vertex_editing_mode(feature.get("_pyolqt_vertex_editing"), e.vertex_editing);
  }

  function collection_has(coll, feature) {
    return coll && coll.getArray().indexOf(feature) !== -1;
  }

  function update_vector_edit_collection_for_feature(feature) {
    if (!state.vertexMoveFeatures || !state.vertexModifyFeatures || !feature) return;
    if (collection_has(state.vertexMoveFeatures, feature)) state.vertexMoveFeatures.remove(feature);
    if (collection_has(state.vertexModifyFeatures, feature)) state.vertexModifyFeatures.remove(feature);
    const mode = vector_feature_vertex_mode(feature);
    if (mode === "move") state.vertexMoveFeatures.push(feature);
    else if (mode === "modify") state.vertexModifyFeatures.push(feature);
  }

  function update_vector_edit_collections_for_layer(entry) {
    if (!entry || entry.type !== "vector") return;
    entry.source.forEachFeature(update_vector_edit_collection_for_feature);
  }

  function set_vector_edit_metadata(feature, msg, movableValue) {
    if (movableValue !== undefined && movableValue !== null) feature.set("_pyolqt_movable", !!movableValue);
    if (msg.vertex_editing !== undefined && msg.vertex_editing !== null) {
      feature.set("_pyolqt_vertex_editing", normalize_vertex_editing_mode(msg.vertex_editing, null));
    }
  }

  function lonlatlat(coord3857) {
    const ll = ol.proj.toLonLat(coord3857);
    return [ll[1], ll[0]];
  }

  function gradient_parent_geometry_payload(feature) {
    const parent = feature.get("_gradient_parent");
    const layer_id = feature.get("_layer_id") || "";
    const e = state.layers.get(layer_id);
    if (!parent || !e || e.type !== "vector") return null;

    const segments = [];
    e.source.forEachFeature((candidate) => {
      if (candidate.get("_gradient_parent") !== parent) return;
      const geom = candidate.getGeometry();
      if (!geom || geom.getType() !== "LineString") return;
      segments.push({
        index: Number(candidate.get("_gradient_segment_index") || 0),
        coords: geom.getCoordinates(),
      });
    });
    segments.sort((a, b) => a.index - b.index);
    if (!segments.length) return null;

    const coords = [];
    for (let i = 0; i < segments.length; i++) {
      const segCoords = segments[i].coords;
      if (!segCoords.length) continue;
      if (coords.length === 0) coords.push(segCoords[0]);
      if (segCoords.length > 1) coords.push(segCoords[segCoords.length - 1]);
    }
    return { type: "LineString", coordinates: coords.map(lonlatlat) };
  }

  function vector_geometry_payload(feature) {
    const gradientPayload = gradient_parent_geometry_payload(feature);
    if (gradientPayload) return gradientPayload;

    const geom = feature.getGeometry();
    const shapeKind = feature.get("_pyolqt_shape_kind") || "";
    const params = feature.get("_pyolqt_shape_params") || {};
    if (shapeKind === "circle" || shapeKind === "ellipse") {
      const center = ol.extent.getCenter(geom.getExtent());
      if (shapeKind === "circle") return { type: "Circle", center: lonlatlat(center), radius_m: params.radius_m, segments: params.segments };
      return { type: "Ellipse", center: lonlatlat(center), sma_m: params.sma_m, smi_m: params.smi_m, tilt_deg: params.tilt_deg, segments: params.segments };
    }
    const type = geom.getType();
    if (type === "Point") return { type: "Point", coordinates: lonlatlat(geom.getCoordinates()) };
    if (type === "LineString") return { type: "LineString", coordinates: geom.getCoordinates().map(lonlatlat) };
    if (type === "Polygon") return { type: "Polygon", coordinates: geom.getCoordinates().map((ring) => ring.map(lonlatlat)) };
    return { type };
  }

  function emit_vector_feature_changed(feature, reason) {
    if (!feature) return;
    emitToPython("vector_feature_changed", {
      layer_id: feature.get("_layer_id") || "",
      feature_id: vector_logical_feature_id(feature),
      reason,
      geometry: vector_geometry_payload(feature),
    });
  }

  function install_vector_edit_interactions() {
    if (!state.map || state.translateInteraction) return;
    state.vertexMoveFeatures = new ol.Collection();
    state.vertexModifyFeatures = new ol.Collection();
    state.translateInteraction = new ol.interaction.Translate({
      layers: (layer) => {
        const layer_id = state.layerByObj.get(layer);
        const e = layer_id ? state.layers.get(layer_id) : null;
        return !!(e && e.type === "vector" && e.movable);
      },
      filter: vector_feature_is_movable,
    });
    state.map.addInteraction(state.translateInteraction);
    state.translateInteraction.on("translatestart", () => state.gradientTranslateDeltas.clear());
    state.translateInteraction.on("translating", (evt) => translate_gradient_siblings(evt.features, evt.coordinate, evt.startCoordinate));
    state.translateInteraction.on("translateend", (evt) => {
      const emitted = new Set();
      evt.features.forEach((f) => {
        const fid = vector_logical_feature_id(f);
        if (emitted.has(fid)) return;
        emitted.add(fid);
        emit_vector_feature_changed(f, "translate");
      });
      state.gradientTranslateDeltas.clear();
    });
    state.vertexMoveInteraction = new ol.interaction.Modify({
      features: state.vertexMoveFeatures,
      insertVertexCondition: () => false,
      deleteCondition: () => false,
    });
    state.vertexModifyInteraction = new ol.interaction.Modify({ features: state.vertexModifyFeatures });
    state.map.addInteraction(state.vertexMoveInteraction);
    state.map.addInteraction(state.vertexModifyInteraction);
    state.vertexMoveInteraction.on("modifyend", (evt) => evt.features.forEach((f) => emit_vector_feature_changed(f, "vertex_move")));
    state.vertexModifyInteraction.on("modifyend", (evt) => evt.features.forEach((f) => emit_vector_feature_changed(f, "vertex_modify")));
  }

  function translate_gradient_siblings(features, coordinate, startCoordinate) {
    if (!features || !coordinate || !startCoordinate) return;
    const totalDx = coordinate[0] - startCoordinate[0];
    const totalDy = coordinate[1] - startCoordinate[1];
    features.forEach((f) => {
      const parent = f.get("_gradient_parent");
      if (!parent) return;
      const key = `${f.get("_layer_id")}::${parent}`;
      const prev = state.gradientTranslateDeltas.get(key) || [0, 0];
      const dx = totalDx - prev[0], dy = totalDy - prev[1];
      state.gradientTranslateDeltas.set(key, [totalDx, totalDy]);
      const e = state.layers.get(f.get("_layer_id"));
      if (!e) return;
      e.source.forEachFeature((sib) => {
        if (sib === f || sib.get("_gradient_parent") !== parent) return;
        if (features.getArray().indexOf(sib) !== -1) return;
        const g = sib.getGeometry();
        if (g) g.translate(dx, dy);
      });
    });
  }


  function initMap() {
    if (state.map) {
      emitReadyIfNeeded();
      return;
    }

    // Disable tile transition for better pan/zoom performance
    const countryBoundaries = createCountryBoundariesLayer();
    const hydrology = createHydrologyLayer();
    const osmUrl = parseOsmUrlOverride();
    const baseSource = osmUrl
      ? new ol.source.OSM({ transition: 0, url: osmUrl })
      : new ol.source.OSM({ transition: 0 });
    const base = new ol.layer.Tile({ source: baseSource });


    state.base_layer = base;
    base.setZIndex(0);

    state.map = new ol.Map({
      target: "map",
      layers: [countryBoundaries, hydrology, base],
      view: new ol.View({
        center: lonlat_to_3857(0, 0),
        zoom: 2,
      }),
    });


    // Select: Ctrl/Cmd toggles; plain click replaces.
    state.selectInteraction = new ol.interaction.Select({
      condition: (evt) => ol.events.condition.singleClick(evt),
      toggleCondition: (evt) => ol.events.condition.platformModifierKeyOnly(evt),
      multi: true,
      style: selected_style_for_feature,
      layers: (layer) => {
        const layer_id = state.layerByObj.get(layer);
        if (!layer_id) return false;
        const e = state.layers.get(layer_id);
        return !!(e && e.type === "vector" && e.selectable);
      },
    });
    state.map.addInteraction(state.selectInteraction);

    state.selectInteraction.on("select", function (event) {
      const affected = new Set(
        [...event.selected, ...event.deselected].map(f => f.get("_layer_id"))
      );
      for (const layer_id of affected) {
        if (layer_id) emit_vector_selection(layer_id);
      }
    });

    // DragBox: Ctrl/Cmd + drag selects intersecting features.
    state.dragBox = new ol.interaction.DragBox({
      condition: (evt) => ol.events.condition.platformModifierKeyOnly(evt) && ol.events.condition.primaryAction(evt),
    });
    state.map.addInteraction(state.dragBox);

    state.dragBox.on("boxend", function () {
      const extent = state.dragBox.getGeometry().getExtent();
      const selected = state.selectInteraction.getFeatures();
      for (const [layer_id, entry] of state.layers.entries()) {
        if (entry.type !== "vector" || !entry.selectable) continue;
        entry.source.forEachFeatureIntersectingExtent(extent, function (feature) {
          if (selected.getArray().indexOf(feature) === -1) selected.push(feature);
        });
      }
      // trigger emission
      const features = state.selectInteraction.getFeatures().getArray();
      const outByLayer = new Map();
      for (const f of features) {
        const lid = f.get("_layer_id") || "";
        const fid = vector_logical_feature_id(f);
        if (!lid || !fid) continue;
        if (!outByLayer.has(lid)) outByLayer.set(lid, []);
        outByLayer.get(lid).push(String(fid));
      }
      for (const [lid, fids] of outByLayer.entries()) {
        const logical = Array.from(new Set(fids));
        emitToPython("selection", { layer_id: lid, feature_ids: logical, count: logical.length });
      }
    });

    log("OpenLayers map initialized");
    state.viewInteracting = false;
    state.interactionStartTime = null;
    state.renderCount = 0;
    
    state.map.on("movestart", function(){ 
      state.viewInteracting = true; 
      state.interactionStartTime = performance.now();
      state.renderCount = 0;
    });
    
    state.map.on("moveend", function(){ 
      const interactionTime = performance.now() - state.interactionStartTime;
      
      emitPerf({
        operation: "map_interaction",
        interaction_time_ms: interactionTime.toFixed(2),
        render_calls: state.renderCount,
        avg_render_ms: state.renderCount > 0 ? (interactionTime / state.renderCount).toFixed(2) : 0
      });
      
      state.viewInteracting = false;
      // FastGeo ellipses are rendered throughout pan/zoom like point markers;
      // no post-interaction clear/redraw cycle is needed.
    });
    fp_install_interactions();
    install_vector_edit_interactions();
    _install_map_click_bridge();
    _install_context_menu_bridge();
    emitReadyIfNeeded();
  }

  function getLayerEntry(layer_id) {
    const e = state.layers.get(layer_id);
    if (!e) throw new Error("Unknown layer_id: " + layer_id);
    return e;
  }

  function cmd_add_vector(msg) {
    const source = new ol.source.Vector();
    const layer = new ol.layer.Vector({ source });
    layer.setOpacity(1.0);
    state.map.addLayer(layer);
    state.layers.set(msg.layer_id, { type: "vector", layer, source, selectable: !!msg.selectable, movable: !!msg.movable, vertex_editing: normalize_vertex_editing_mode(msg.vertex_editing, "move") });
    state.layerByObj.set(layer, msg.layer_id);
  }

  function cmd_add_wms(msg) {
    const wms = msg.wms || {};
    const source = new ol.source.TileWMS({ url: wms.url, params: wms.params || {}, projection: wms.projection || null, transition: 0 });
    const layer = new ol.layer.Tile({ source });
    layer.setOpacity(typeof wms.opacity === "number" ? wms.opacity : 1.0);
    state.map.addLayer(layer);
    state.layers.set(msg.layer_id, { type: "wms", layer, source, selectable: false });
    state.layerByObj.set(layer, msg.layer_id);
  }

  function _make_tile_source(tile) {
    const attrs = [];
    if (tile && tile.attribution) attrs.push(String(tile.attribution));
    if (tile && tile.url) {
      return new ol.source.XYZ({ url: String(tile.url), attributions: attrs, transition: 0 });
    }
    return new ol.source.OSM({ attributions: attrs, transition: 0 });
  }

  function cmd_add_tile(msg) {
    const tile = msg.tile || {};
    const source = _make_tile_source(tile);
    const layer = new ol.layer.Tile({ source });
    layer.setOpacity(typeof tile.opacity === "number" ? tile.opacity : 1.0);
    state.map.addLayer(layer);
    state.layers.set(msg.layer_id, {
      type: "tile",
      layer,
      source,
      selectable: false,
      attribution: tile.attribution || null,
    });
    state.layerByObj.set(layer, msg.layer_id);
  }

  function cmd_add_raster(msg) {
    const layer = new ol.layer.Group({ layers: [] });
    const op = msg.style && typeof msg.style.opacity === "number" ? msg.style.opacity : 0.6;
    layer.setOpacity(op);
    state.map.addLayer(layer);
    state.layers.set(msg.layer_id, {
      type: "raster",
      layer,
      images: new Map(),
      imageOpacities: new Map(),
      extents: new Map(),
      swapSeq: new Map(),
      selectable: false,
    });
    state.layerByObj.set(layer, msg.layer_id);
  }

  function cmd_layer_remove(msg) {
    const e = state.layers.get(msg.layer_id);
    if (!e) return;
    if (e.type === "vector") {
      if (remove_vector_selection(msg.layer_id)) emit_vector_selection(msg.layer_id);
      e.source.forEachFeature((f) => {
        if (state.vertexMoveFeatures && collection_has(state.vertexMoveFeatures, f)) state.vertexMoveFeatures.remove(f);
        if (state.vertexModifyFeatures && collection_has(state.vertexModifyFeatures, f)) state.vertexModifyFeatures.remove(f);
      });
    }
    state.map.removeLayer(e.layer);
    state.layerByObj.delete(e.layer);
    state.layers.delete(msg.layer_id);
  }

  function cmd_layer_opacity(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (typeof msg.opacity === "number") e.layer.setOpacity(msg.opacity);
  }

  function cmd_map_base_opacity(msg) {
    if (!state.base_layer) return;
    const op = Number(msg.opacity);
    if (Number.isFinite(op)) state.base_layer.setOpacity(op);
  }

  function cmd_vector_clear(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    const selectionChanged = remove_vector_selection(msg.layer_id);
    e.source.clear();
    if (state.vertexMoveFeatures) state.vertexMoveFeatures.clear();
    if (state.vertexModifyFeatures) state.vertexModifyFeatures.clear();
    for (const entry of state.layers.values()) update_vector_edit_collections_for_layer(entry);
    if (selectionChanged) emit_vector_selection(msg.layer_id);
  }

  function cmd_wms_set_opacity(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "wms") return;
    if (typeof msg.opacity === "number") e.layer.setOpacity(msg.opacity);
  }

  function cmd_wms_set_visible(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "wms") return;
    e.layer.setVisible(!!msg.visible);
  }

  function cmd_tile_set_url(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "tile") return;
    const old = e.layer.getOpacity();
    const attribution = (msg.attribution != null) ? msg.attribution : e.attribution;
    const src = _make_tile_source({ url: msg.url, attribution });
    e.layer.setSource(src);
    e.layer.setOpacity(old);
    e.source = src;
    e.attribution = attribution;
  }

  function cmd_tile_set_opacity(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "tile") return;
    if (typeof msg.opacity === "number") e.layer.setOpacity(msg.opacity);
  }

  function cmd_tile_set_visible(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "tile") return;
    e.layer.setVisible(!!msg.visible);
  }

  function cmd_vector_add_points(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    const style = style_from_simple(msg.style || {});
    const coordsPayload = pyolqt_lonlat_array_from_msg(msg, "coords", "point_count");
    const ids = pyolqt_ids_from_msg(msg);
    const props = msg.properties || [];
    const movableFlags = msg.movable_b64 ? pyolqt_b64_to_uint8(msg.movable_b64) : null;
    for (let i = 0; i < coordsPayload.count; i++) {
      const coord = pyolqt_lonlat_at(coordsPayload, i);
      const lon = coord[0], lat = coord[1];
      const f = new ol.Feature({ geometry: new ol.geom.Point(lonlat_to_3857(lon, lat)) });
      f.setId(ids[i] || ("pt" + i));
      f.set("_layer_id", msg.layer_id);
      if (props[i]) for (const [k, v] of Object.entries(props[i])) f.set(k, v);
      f.set("_pyolqt_style", msg.style || {});
      set_vector_edit_metadata(f, msg, movableFlags ? !!movableFlags[i] : (Array.isArray(msg.movable) ? msg.movable[i] : msg.movable));
      f.setStyle(style);
      e.source.addFeature(f);
      update_vector_edit_collection_for_feature(f);
    }
  }

  function cmd_vector_add_polygon(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    const ringPayload = pyolqt_lonlat_array_from_msg(msg, "ring", "ring_count");
    const coords = [];
    for (let i = 0; i < ringPayload.count; i++) {
      const p = pyolqt_lonlat_at(ringPayload, i);
      coords.push(lonlat_to_3857(p[0], p[1]));
    }
    if (coords.length > 0) coords.push(coords[0]);
    const f = new ol.Feature({ geometry: new ol.geom.Polygon([coords]) });
    f.setId(msg.id || "poly0");
    f.set("_layer_id", msg.layer_id);
    if (msg.properties) for (const [k, v] of Object.entries(msg.properties)) f.set(k, v);
    f.set("_pyolqt_style", msg.style || {});
    set_vector_edit_metadata(f, msg, msg.movable);
    f.setStyle(style_from_simple(msg.style || {}));
    e.source.addFeature(f);
    update_vector_edit_collection_for_feature(f);
  }

  function cmd_vector_add_circle(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    const geom = circle_polygon_lonlat(pyolqt_lonlat_pair_from_msg(msg, "center"), msg.radius_m, msg.segments || 72);
    const f = new ol.Feature({ geometry: geom });
    f.setId(msg.id || "circle0");
    f.set("_layer_id", msg.layer_id);
    if (msg.properties) for (const [k, v] of Object.entries(msg.properties)) f.set(k, v);
    f.set("_pyolqt_style", msg.style || {});
    set_vector_edit_metadata(f, msg, msg.movable);
    f.set("_pyolqt_shape_kind", "circle");
    f.set("_pyolqt_shape_params", { radius_m: msg.radius_m, segments: msg.segments || 72 });
    f.setStyle(style_from_simple(msg.style || {}));
    e.source.addFeature(f);
    update_vector_edit_collection_for_feature(f);
  }

  function cmd_vector_add_line(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    const coordsPayload = pyolqt_lonlat_array_from_msg(msg, "coords", "point_count");
    const coords = [];
    for (let i = 0; i < coordsPayload.count; i++) {
      const c = pyolqt_lonlat_at(coordsPayload, i);
      coords.push(lonlat_to_3857(c[0], c[1]));
    }
    const geom = new ol.geom.LineString(coords);
    const f = new ol.Feature({ geometry: geom });
    f.setId(msg.id || "line0");
    f.set("_layer_id", msg.layer_id);
    if (msg.properties) for (const [k, v] of Object.entries(msg.properties)) f.set(k, v);
    f.set("_pyolqt_style", msg.style || {});
    set_vector_edit_metadata(f, msg, msg.movable);
    f.setStyle(style_from_simple(msg.style || {}));
    e.source.addFeature(f);
    update_vector_edit_collection_for_feature(f);
  }


  function cmd_vector_add_gradient_line(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;

    const coordsPayload = pyolqt_lonlat_array_from_msg(msg, "coords", "point_count");
    const packed = msg.segment_colors_b64 ? pyolqt_b64_to_uint32(msg.segment_colors_b64) : (msg.segment_colors || []);
    const values = pyolqt_float64_values_from_msg(msg, "values");
    const baseStyle = msg.style || {};
    const strokeWidth = Number(baseStyle.stroke_width || 3.0);
    const baseProps = msg.properties || {};
    const baseId = msg.id || "gradient_line0";

    // Respect base stroke opacity encoded in style.stroke (e.g. rgba(..., alpha)).
    let baseStrokeAlpha = 1.0;
    if (typeof baseStyle.stroke === "string") {
      const m = baseStyle.stroke.match(/^rgba?\(([^)]+)\)$/i);
      if (m) {
        const parts = m[1].split(",").map((x) => x.trim());
        if (parts.length >= 4) {
          const a = Number(parts[3]);
          if (Number.isFinite(a)) baseStrokeAlpha = Math.max(0, Math.min(1, a));
        }
      }
    }

    for (let i = 0; i < coordsPayload.count - 1; i++) {
      const c0 = pyolqt_lonlat_at(coordsPayload, i), c1 = pyolqt_lonlat_at(coordsPayload, i + 1);
      const segGeom = new ol.geom.LineString([
        lonlat_to_3857(c0[0], c0[1]),
        lonlat_to_3857(c1[0], c1[1])
      ]);
      const segFeature = new ol.Feature({ geometry: segGeom });
      segFeature.setId(`${baseId}__seg_${i}`);
      segFeature.set("_layer_id", msg.layer_id);
      for (const [k, v] of Object.entries(baseProps)) segFeature.set(k, v);
      segFeature.set("_gradient_parent", baseId);
      segFeature.set("_gradient_segment_index", i);
      if (values && i < values.length) segFeature.set("_gradient_value", values[i]);

      const packedColor = (packed[i] ?? 0xff3333ff);
      const rgba = rgba_from_u32(packedColor);
      rgba[3] = Math.round(rgba[3] * baseStrokeAlpha);
      const color = rgba_to_css(rgba);
      set_vector_edit_metadata(segFeature, msg, msg.movable);
      segFeature.setStyle(new ol.style.Style({
        stroke: new ol.style.Stroke({ color: color, width: strokeWidth })
      }));
      e.source.addFeature(segFeature);
      update_vector_edit_collection_for_feature(segFeature);
    }
  }

  function cmd_vector_add_ellipse(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    const geom = ellipse_polygon_lonlat(pyolqt_lonlat_pair_from_msg(msg, "center"), msg.sma_m, msg.smi_m, msg.tilt_deg || 0, msg.segments || 96);
    const f = new ol.Feature({ geometry: geom });
    f.setId(msg.id || "ell0");
    f.set("_layer_id", msg.layer_id);
    if (msg.properties) for (const [k, v] of Object.entries(msg.properties)) f.set(k, v);
    f.set("_pyolqt_style", msg.style || {});
    set_vector_edit_metadata(f, msg, msg.movable);
    f.set("_pyolqt_shape_kind", "ellipse");
    f.set("_pyolqt_shape_params", { sma_m: msg.sma_m, smi_m: msg.smi_m, tilt_deg: msg.tilt_deg || 0, segments: msg.segments || 96 });
    f.setStyle(style_from_simple(msg.style || {}));
    e.source.addFeature(f);
    update_vector_edit_collection_for_feature(f);
  }

  function cmd_vector_set_opacity(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    if (typeof msg.opacity === "number") e.layer.setOpacity(msg.opacity);
  }

  function cmd_vector_set_visible(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    e.layer.setVisible(!!msg.visible);
  }

  function cmd_vector_set_selectable(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    e.selectable = !!msg.selectable;
  }


  function cmd_vector_set_movable(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    e.movable = !!msg.movable;
    update_vector_edit_collections_for_layer(e);
  }

  function cmd_vector_set_vertex_editing(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    e.vertex_editing = normalize_vertex_editing_mode(msg.vertex_editing, e.vertex_editing);
    update_vector_edit_collections_for_layer(e);
  }

  function cmd_vector_set_features_movable(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    for (const id of pyolqt_ids_from_msg(msg)) {
      for (const f of vector_features_for_id(e.source, id)) {
        f.set("_pyolqt_movable", !!msg.movable);
        update_vector_edit_collection_for_feature(f);
      }
    }
  }

  function cmd_vector_set_features_vertex_editing(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "vector") return;
    const mode = normalize_vertex_editing_mode(msg.vertex_editing, e.vertex_editing);
    for (const id of pyolqt_ids_from_msg(msg)) {
      for (const f of vector_features_for_id(e.source, id)) {
        f.set("_pyolqt_vertex_editing", mode);
        update_vector_edit_collection_for_feature(f);
      }
    }
  }

  function cmd_wms_set_params(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "wms") return;
    e.source.updateParams(msg.params || {});
  }

  function cmd_raster_set_image(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "raster") return;

    const name = String(msg.name == null ? "image" : msg.name);
    const extent = extent_from_bounds(msg.bounds);
    const projection = state.map.getView().getProjection();
    const seq = (e.swapSeq.get(name) || 0) + 1;
    e.swapSeq.set(name, seq);
    e.extents.set(name, extent);
    e.imageOpacities.set(
      name, typeof msg.opacity === "number" ? msg.opacity : 1.0
    );

    // Preload before replacing the named child, preserving every other image
    // (and the current named image) while the replacement is loading.
    const swapToNewImage = function() {
      if (e.swapSeq.get(name) !== seq) return;
      const source = new ol.source.ImageStatic({
        url: msg.url,
        imageExtent: extent,
        projection: projection,
      });
      // A set_image_opacity command may have run while this URL preloaded.
      const opacity = e.imageOpacities.get(name);
      const previous = e.images.get(name);
      if (previous) {
        // Keep the child layer in the group and replace only its source.  A
        // remove/push sequence leaves the group empty for a render frame and
        // visibly flickers during frequent delayed-render updates.
        previous.setSource(source);
        previous.setOpacity(opacity);
      } else {
        const imageLayer = new ol.layer.Image({ source });
        imageLayer.setOpacity(opacity);
        e.images.set(name, imageLayer);
        e.layer.getLayers().push(imageLayer);
      }
      e.layer.changed();
    };

    const img = new Image();
    img.onload = swapToNewImage;
    img.onerror = swapToNewImage; // expose failed URLs as normal OL image failures
    img.src = msg.url;
  }

  function cmd_raster_remove_image(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "raster") return;
    const name = String(msg.name == null ? "image" : msg.name);
    e.swapSeq.set(name, (e.swapSeq.get(name) || 0) + 1);
    const imageLayer = e.images.get(name);
    if (imageLayer) e.layer.getLayers().remove(imageLayer);
    e.images.delete(name);
    e.imageOpacities.delete(name);
    e.extents.delete(name);
    e.layer.changed();
  }

  function cmd_raster_clear(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "raster") return;
    for (const name of e.extents.keys()) {
      e.swapSeq.set(name, (e.swapSeq.get(name) || 0) + 1);
    }
    e.layer.getLayers().clear();
    e.images.clear();
    e.imageOpacities.clear();
    e.extents.clear();
    e.layer.changed();
  }

  function cmd_raster_set_image_opacity(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "raster") return;
    const name = String(msg.name == null ? "image" : msg.name);
    if (typeof msg.opacity !== "number") return;
    // Store this even when the image is still preloading.  The preload
    // callback reads it when it creates or replaces the child layer.
    e.imageOpacities.set(name, msg.opacity);
    const imageLayer = e.images.get(name);
    if (imageLayer) imageLayer.setOpacity(msg.opacity);
  }

  function cmd_raster_set_opacity(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "raster") return;
    if (typeof msg.opacity === "number") e.layer.setOpacity(msg.opacity);
  }

  function cmd_raster_set_visible(msg) {
    const e = getLayerEntry(msg.layer_id);
    if (e.type !== "raster") return;
    e.layer.setVisible(!!msg.visible);
  }



  function vector_features_for_id(source, featureId) {
    const target = String(featureId);
    const direct = source.getFeatureById(target);
    if (direct) return [direct];

    const out = [];
    source.forEachFeature(function(f) {
      if (String(f.get("_gradient_parent") || "") === target) out.push(f);
    });
    return out;
  }

  function vector_logical_feature_id(f) {
    const parent = f.get("_gradient_parent");
    if (parent != null && parent !== "") return String(parent);
    const fid = f.getId();
    return fid == null ? "" : String(fid);
  }

  function remove_vector_selection(layer_id, features) {
    if (!state.selectInteraction) return false;
    const selected = state.selectInteraction.getFeatures();
    let changed = false;
    for (const feature of selected.getArray().slice()) {
      if (feature.get("_layer_id") === layer_id && (!features || features.has(feature))) {
        selected.remove(feature);
        changed = true;
      }
    }
    return changed;
  }

  function emit_vector_selection(layer_id) {
    const features = state.selectInteraction.getFeatures().getArray();
    const ids = features.filter(f => f.get("_layer_id") === layer_id)
      .map(vector_logical_feature_id).filter(Boolean);
    const feature_ids = Array.from(new Set(ids));
    emitToPython("selection", { layer_id, feature_ids, count: feature_ids.length });
  }

  function cmd_select_set(msg) {
    if (!state.selectInteraction) return;
    const selected = state.selectInteraction.getFeatures();
    const layer_id = msg.layer_id || "";
    const ids = pyolqt_ids_from_msg(msg);
    if (!layer_id) return;

    const e = state.layers.get(layer_id);
    if (!e || e.type !== "vector") return;
    remove_vector_selection(layer_id);

    for (const fid of ids) {
      const features = vector_features_for_id(e.source, String(fid));
      for (const f of features) {
        if (selected.getArray().indexOf(f) === -1) selected.push(f);
      }
    }
    if (msg.emit !== false) {
      emit_vector_selection(layer_id);
    }
  }

  function dispatch(msg) {
    const perfStart = performance.now();
    const t = msg.type;
    try {
    switch (t) {
      case "perf.set_enabled": return cmd_perf_set_enabled(msg);
      case "layer.add_vector": return cmd_add_vector(msg);
      case "layer.add_wms": return cmd_add_wms(msg);
      case "layer.add_tile": return cmd_add_tile(msg);
      case "layer.add_raster": return cmd_add_raster(msg);
      case "layer.remove": return cmd_layer_remove(msg);
      case "layer.opacity": return cmd_layer_opacity(msg);

      case "vector.clear": return cmd_vector_clear(msg);
      case "vector.add_points": return cmd_vector_add_points(msg);
      case "vector.add_polygon": return cmd_vector_add_polygon(msg);
      case "vector.add_circle": return cmd_vector_add_circle(msg);
      case "vector.add_ellipse": return cmd_vector_add_ellipse(msg);
      case "vector.add_line": return cmd_vector_add_line(msg);
      case "vector.add_gradient_line": return cmd_vector_add_gradient_line(msg);
      case "vector.set_opacity": return cmd_vector_set_opacity(msg);
      case "vector.set_visible": return cmd_vector_set_visible(msg);
      case "vector.set_selectable": return cmd_vector_set_selectable(msg);
      case "vector.set_movable": return cmd_vector_set_movable(msg);
      case "vector.set_vertex_editing": return cmd_vector_set_vertex_editing(msg);
      case "vector.set_features_movable": return cmd_vector_set_features_movable(msg);
      case "vector.set_features_vertex_editing": return cmd_vector_set_features_vertex_editing(msg);

      case "wms.set_params": return cmd_wms_set_params(msg);
      case "wms.set_opacity": return cmd_wms_set_opacity(msg);
      case "wms.set_visible": return cmd_wms_set_visible(msg);
      case "tile.set_url": return cmd_tile_set_url(msg);
      case "tile.set_opacity": return cmd_tile_set_opacity(msg);
      case "tile.set_visible": return cmd_tile_set_visible(msg);
      case "raster.set_image": return cmd_raster_set_image(msg);
      case "raster.remove_image": return cmd_raster_remove_image(msg);
      case "raster.clear": return cmd_raster_clear(msg);
      case "raster.set_image_opacity": return cmd_raster_set_image_opacity(msg);
      case "raster.set_opacity": return cmd_raster_set_opacity(msg);
      case "raster.set_visible": return cmd_raster_set_visible(msg);

      case "select.set": return cmd_select_set(msg);
    case "map.get_view_extent": return cmd_map_get_view_extent(msg);
    case "map.set_view": return cmd_map_set_view(msg);
    case "map.fit_bounds": return cmd_map_fit_bounds(msg);
    case "map.fit_to_data": return cmd_map_fit_to_data(msg);
      case "map.base.opacity": return cmd_map_base_opacity(msg);
    case "map.set_extent_watch": return cmd_map_set_extent_watch(msg);
    case "map.set_background": return cmd_map_set_background(msg);

    // --- Coordinate Display ---
    case "coordinates.set_visible": return cmd_coordinates_set_visible(msg);
    case "countries.set_visible": return cmd_countries_set_visible(msg);

    // --- Measurement Mode ---
    case "measure.set_mode": return cmd_measure_set_mode(msg);
    case "measure.clear": return cmd_measure_clear(msg);

    // --- FastPoints ---
    case "fast_points.add_layer": return cmd_fast_points_add_layer(msg);
    case "fast_points.add_points": return cmd_fast_points_add_points(msg);
    case "fast_points.redraw": return cmd_fast_points_redraw(msg);
    case "fast_points.clear": return cmd_fast_points_clear(msg);
    case "fast_points.set_opacity": return cmd_fast_points_set_opacity(msg);
    case "fast_points.set_visible": return cmd_fast_points_set_visible(msg);
    case "fast_points.set_selectable": return cmd_fast_points_set_selectable(msg);
    case "fast_points.select.set": return cmd_fast_points_select_set(msg);
    case "fast_points.remove_ids": return cmd_fast_points_remove_ids(msg);
    case "fast_points.hide_ids": return cmd_fast_points_hide_ids(msg);
    case "fast_points.show_ids": return cmd_fast_points_show_ids(msg);
    case "fast_points.hide_indices": return cmd_fast_points_hide_indices(msg);
    case "fast_points.show_indices": return cmd_fast_points_show_indices(msg);
    case "fast_points.show_only_indices": return cmd_fast_points_show_only_indices(msg);
    case "fast_points.show_only_index_ranges": return cmd_fast_points_show_only_index_ranges(msg);
    case "fast_points.show_all": return cmd_fast_points_show_all(msg);
    case "fast_points.set_colors": return cmd_fast_points_set_colors(msg);
    case "fast_points.set_all_colors": return cmd_fast_points_set_all_colors(msg);
    case "fast_points.clear_colors": return cmd_fast_points_clear_colors(msg);
    case "base.set_opacity": return cmd_base_set_opacity(msg);
    case "base.set_url": return cmd_base_set_url(msg);
    case "base.set_visible": return cmd_base_set_visible(msg);
    case "vector.remove_features": return cmd_vector_remove_features(msg);
    case "vector.update_styles": return cmd_vector_update_styles(msg);

    // --- FastGeoPoints ---
    case "fast_geopoints.add_layer": return cmd_fast_geopoints_add_layer(msg);
    case "fast_geopoints.add_points": return cmd_fast_geopoints_add_points(msg);
    case "fast_geopoints.redraw": return cmd_fast_geopoints_redraw(msg);
    case "fast_geopoints.clear": return cmd_fast_geopoints_clear(msg);
    case "fast_geopoints.remove_ids": return cmd_fast_geopoints_remove_ids(msg);
    case "fast_geopoints.set_opacity": return cmd_fast_geopoints_set_opacity(msg);
    case "fast_geopoints.set_visible": return cmd_fast_geopoints_set_visible(msg);
    case "fast_geopoints.set_selectable": return cmd_fast_geopoints_set_selectable(msg);
    case "fast_geopoints.set_ellipses_visible": return cmd_fast_geopoints_set_ellipses_visible(msg);
    case "fast_geopoints.set_selected_ellipses_visible": return cmd_fast_geopoints_set_selected_ellipses_visible(msg);
    case "fast_geopoints.select.set": return cmd_fast_geopoints_select_set(msg);
    case "fast_geopoints.hide_ids": return cmd_fast_geopoints_hide_ids(msg);
    case "fast_geopoints.show_ids": return cmd_fast_geopoints_show_ids(msg);
    case "fast_geopoints.show_all": return cmd_fast_geopoints_show_all(msg);
    case "fast_geopoints.hide_indices": return cmd_fast_points_hide_indices(msg);
    case "fast_geopoints.show_indices": return cmd_fast_points_show_indices(msg);
    case "fast_geopoints.show_only_indices": return cmd_fast_points_show_only_indices(msg);
    case "fast_geopoints.show_only_index_ranges": return cmd_fast_points_show_only_index_ranges(msg);
    case "fast_geopoints.set_colors": return cmd_fast_geopoints_set_colors(msg);
    case "fast_geopoints.set_all_colors": return cmd_fast_geopoints_set_all_colors(msg);
    case "fast_geopoints.clear_colors": return cmd_fast_geopoints_clear_colors(msg);

      default:
        jsError("Unknown command:", t, msg);
    }
    } finally {
      if (t && (t.indexOf("fast_points.") === 0 || t === "fast_points.add_layer")) {
        emitPerf({
          side: "javascript",
          operation: "dispatch",
          type: t,
          layer_id: msg.layer_id || null,
          elapsed_ms: (performance.now() - perfStart).toFixed(2)
        });
      }
    }
  }

  window.pyolqt_send = function (jsonOrObj) {
    try {
      ensureMap();
      const obj = (typeof jsonOrObj === "string") ? JSON.parse(jsonOrObj) : jsonOrObj;
      dispatch(obj);
    } catch (e) {
      jsError("pyolqt_send failed:", e);
    }
  };

  window.pyolqt_is_ready = function () {
    return !!(state.map && state.qtBridge && state.readyEmitted);
  };

  function connectQWebChannel() {
    if (!window.qt || !qt.webChannelTransport) return false;
    if (typeof QWebChannel !== "function") return false;

    new QWebChannel(qt.webChannelTransport, function (channel) {
      state.qtBridge = channel.objects.qtBridge || null;
      if (state.map) {
        emitReadyIfNeeded();
      } else {
        initMap();
      }
    });
    return true;
  }

  // Bootstrap: try until available.
  (function boot() {
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      if (connectQWebChannel()) {
        clearInterval(timer);
      } else if (tries > 40) {
        clearInterval(timer);
        initMap();
      }
    }, 50);
  })();

function cmd_vector_remove_features(msg) {
  const e = getLayerEntry(msg.layer_id);
  if (e.type !== "vector") return;
  const ids = pyolqt_ids_from_msg(msg);
  let selectionChanged = false;
  for (let i = 0; i < ids.length; i++) {
    const features = vector_features_for_id(e.source, ids[i]);
    selectionChanged = remove_vector_selection(msg.layer_id, new Set(features)) || selectionChanged;
    for (const f of features) {
      if (state.vertexMoveFeatures && collection_has(state.vertexMoveFeatures, f)) state.vertexMoveFeatures.remove(f);
      if (state.vertexModifyFeatures && collection_has(state.vertexModifyFeatures, f)) state.vertexModifyFeatures.remove(f);
      e.source.removeFeature(f);
    }
  }
  if (selectionChanged) emit_vector_selection(msg.layer_id);
}

function cmd_vector_update_styles(msg) {
  const e = getLayerEntry(msg.layer_id);
  if (!e || e.type !== "vector") return;
  const ids = pyolqt_ids_from_msg(msg);
  const styles = msg.styles || [];
  if (ids.length !== styles.length) return;
  
  for (let i = 0; i < ids.length; i++) {
    const features = vector_features_for_id(e.source, String(ids[i]));
    const styleSpec = styles[i] || {};
    const style = style_from_simple(styleSpec);
    for (const f of features) {
      f.set("_pyolqt_style", styleSpec);
      f.setStyle(style);
    }
  }
}
})();
