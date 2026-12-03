// ============================================================================
// Unified SVG Graph, Camera & Packet Animation Engine
// Designed for Max-Flow (Augmenting Paths, Level Graphs, Preflow, Dual-Tree, Planar)
// ============================================================================

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  if (parent) parent.appendChild(node);
  return node;
}

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

export class StageEngine {
  constructor(
    hostEl,
    { onEdgeClick = null, onNodeClick = null, onCanvasClick = null, onDrawChange = null, onPencilOnlyChange = null } = {}
  ) {
    this.host = hostEl;
    this.onEdgeClick = onEdgeClick;
    this.onNodeClick = onNodeClick;
    this.onCanvasClick = onCanvasClick;
    this.onDrawChange = onDrawChange;
    this.onPencilOnlyChange = onPencilOnlyChange;
    this.showResidual = true;
    this.paused = false;
    this.drawMode = false;
    this.pencilOnly = false;
    this.drawColor = '#e5534b';
    this.drawSize = 2; // 1=thin, 2=medium, 3=thick, 4=extra-thick
    this.drawHighlight = false;
    this.drawEraser = false;
    this.strokes = [];
    this.drawHistory = [];

    this.svg = el('svg', { class: 'stage-svg' }, hostEl);
    this.defs = el('defs', {}, this.svg);
    this._buildMarkers();

    this.gZones = el('g', { class: 'layer-zones' }, this.svg);
    this.gBackLinks = el('g', { class: 'layer-back-links' }, this.svg);
    this.gLinks = el('g', { class: 'layer-links' }, this.svg);
    this.gPackets = el('g', { class: 'layer-packets' }, this.svg);
    this.gNodes = el('g', { class: 'layer-nodes' }, this.svg);
    this.gDraw = el('g', { class: 'layer-draw' }, this.svg);

    this.scene = null;
    this.view = { x: 0, y: 0, w: 720, h: 420 };
    this.camAnim = null;
    this.userMoved = false;

    this.packets = [];
    this.pathMap = new Map();
    this.lastTime = performance.now();

    this._bindGestures();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  _buildMarkers() {
    const specs = [
      { id: 'arrow-normal', color: 'var(--line-strong)' },
      { id: 'arrow-augment', color: 'var(--amber-2)' },
      { id: 'arrow-saturated', color: 'var(--green-3)' },
      { id: 'arrow-cut', color: 'var(--rust-2)' },
      { id: 'arrow-back', color: 'var(--violet-2)' },
      { id: 'arrow-off', color: 'var(--line-strong)' },
    ];
    for (const s of specs) {
      const m = el(
        'marker',
        {
          id: s.id,
          viewBox: '0 0 10 10',
          refX: '8.5',
          refY: '5',
          markerWidth: '6.5',
          markerHeight: '6.5',
          orient: 'auto-start-reverse',
        },
        this.defs
      );
      el('path', { d: 'M 0 1.2 L 9 5 L 0 8.8 z', fill: s.color }, m);
    }
  }

  setShowResidual(flag) {
    this.showResidual = flag;
    if (this.scene) this.render(this.scene, { animateCam: false });
  }

  setPaused(flag) {
    this.paused = flag;
  }

  setDrawMode(flag) {
    this.drawMode = Boolean(flag);
    this.host.classList.toggle('is-drawing', this.drawMode);
    this.host.classList.toggle('is-erasing', this.drawMode && this.drawEraser);
  }

  setDrawStyle({ color, highlight, eraser, pencilOnly, size } = {}) {
    if (color) this.drawColor = color;
    if (typeof size === 'number') this.drawSize = clamp(Math.round(size), 1, 4);
    if (typeof highlight === 'boolean') this.drawHighlight = highlight;
    if (typeof eraser === 'boolean') {
      this.drawEraser = eraser;
      this.host.classList.toggle('is-erasing', this.drawMode && this.drawEraser);
    }
    if (typeof pencilOnly === 'boolean') {
      this.setPencilOnly(pencilOnly);
    }
  }

  setPencilOnly(flag) {
    const next = Boolean(flag);
    if (this.pencilOnly === next) return;
    this.pencilOnly = next;
    if (this.onPencilOnlyChange) this.onPencilOnlyChange(next);
  }

  undoDrawing() {
    const action = this.drawHistory.pop();
    if (!action) return;
    if (action.type === 'add') {
      const idx = this.strokes.indexOf(action.stroke);
      if (idx >= 0) this.strokes.splice(idx, 1);
      action.stroke.el.remove();
    } else if (action.type === 'erase') {
      for (const s of action.strokes) {
        this.strokes.push(s);
        this.gDraw.appendChild(s.el);
      }
    }
    if (this.onDrawChange) this.onDrawChange(this.strokes.length, this.drawHistory.length);
  }

  clearDrawing() {
    this.strokes = [];
    this.drawHistory = [];
    this.gDraw.innerHTML = '';
    if (this.onDrawChange) this.onDrawChange(0, 0);
  }

  fit() {
    this.userMoved = false;
    if (this.scene) this._animateCamTo(this._computeBounds(this.scene), 380);
  }

  zoomBy(factor, clientX = null, clientY = null) {
    this.camAnim = null;
    this.userMoved = true;
    const base = this.view;
    const minF = Math.min(1, Math.max(240 / base.w, 180 / base.h));
    const maxF = Math.max(1, Math.min(1800 / base.w, 1300 / base.h));
    const f = clamp(factor, minF, maxF);
    const nw = base.w * f;
    const nh = base.h * f;

    if (clientX !== null && clientY !== null) {
      const rect = this.host.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const focal = this._clientToSvg(clientX, clientY, false);
        const newScale = Math.max(nw / rect.width, nh / rect.height);
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        this._setView({
          x: focal.x - nw / 2 - (clientX - cx) * newScale,
          y: focal.y - nh / 2 - (clientY - cy) * newScale,
          w: nw,
          h: nh,
        });
        return;
      }
    }

    const dx = (base.w - nw) / 2;
    const dy = (base.h - nh) / 2;
    this._setView({ x: base.x + dx, y: base.y + dy, w: nw, h: nh });
  }

  render(scene, { animateCam = true } = {}) {
    const prevNodes = this.scene ? new Map(this.scene.nodes.map((n) => [n.id, n])) : new Map();
    this.scene = scene;

    // Clear layers
    this.gZones.innerHTML = '';
    this.gBackLinks.innerHTML = '';
    this.gLinks.innerHTML = '';
    this.gNodes.innerHTML = '';
    this.gPackets.innerHTML = '';
    this.pathMap.clear();
    this.packets = [];

    const nodeMap = new Map(scene.nodes.map((n) => [n.id, n]));

    // 1. Zones (Min-Cut S/T hulls or Planar faces)
    if (scene.zones && scene.zones.length) {
      for (const z of scene.zones) {
        const pts = z.nodes.map((id) => nodeMap.get(id)).filter(Boolean);
        if (!pts.length) continue;
        const pad = 48;
        const minX = Math.min(...pts.map((p) => p.x)) - pad;
        const maxX = Math.max(...pts.map((p) => p.x)) + pad;
        const minY = Math.min(...pts.map((p) => p.y)) - pad;
        const maxY = Math.max(...pts.map((p) => p.y)) + pad;
        el(
          'rect',
          {
            x: minX,
            y: minY,
            width: maxX - minX,
            height: maxY - minY,
            rx: 18,
            class: `zone-poly zone-poly--${z.kind || 's'}`,
          },
          this.gZones
        );
        const lbl = el(
          'text',
          {
            x: minX + 12,
            y: minY + 18,
            class: 'zone-label',
            fill: z.kind === 't' ? 'var(--rust-ink)' : 'var(--green-ink)',
          },
          this.gZones
        );
        lbl.textContent = z.label || '';
      }
    }

    // 2. Forward Edges & Residual Back-Edges
    const activeFlows = [];
    for (const edge of scene.edges) {
      const a = nodeMap.get(edge.from);
      const b = nodeMap.get(edge.to);
      if (!a || !b) continue;

      const kind = edge.kind || (edge.flow >= edge.cap && edge.cap > 0 ? 'saturated' : 'normal');
      const curve = edge.curve || 0;
      const { d, midX, midY } = this._edgeGeometry(a, b, curve);

      const g = el(
        'g',
        {
          class: `link-group${scene.interactiveEdges ? ' is-clickable' : ''}`,
          'data-kind': kind,
          'data-id': edge.id,
        },
        this.gLinks
      );

      if (scene.interactiveEdges && this.onEdgeClick) {
        g.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.onEdgeClick(edge.id, ev);
        });
      }

      // Base capacity path
      const markerId =
        kind === 'augment'
          ? 'arrow-augment'
          : kind === 'saturated' || kind === 'tree-s'
          ? 'arrow-saturated'
          : kind === 'cut' || kind === 'dual'
          ? 'arrow-cut'
          : kind === 'tree-t'
          ? 'arrow-back'
          : kind === 'off'
          ? 'arrow-off'
          : 'arrow-normal';

      if (scene.interactiveEdges) {
        el(
          'path',
          {
            d,
            class: 'link-hit',
            fill: 'none',
            stroke: 'transparent',
            'stroke-width': '24',
          },
          g
        );
      }

      const basePath = el(
        'path',
        {
          d,
          class: 'link-path',
          'marker-end': `url(#${markerId})`,
        },
        g
      );
      this.pathMap.set(edge.id, basePath);

      // Proportional Flow Overlay
      if (edge.flow > 0 && kind !== 'off') {
        const ratio = clamp(edge.flow / Math.max(1, edge.cap), 0.15, 1);
        el(
          'path',
          {
            d,
            class: 'link-flow-bar',
            'stroke-width': (2 + ratio * 5.5).toFixed(1),
            stroke: kind === 'cut' ? 'var(--rust-2)' : kind === 'augment' ? 'var(--amber-2)' : 'var(--green-3)',
          },
          g
        );
      }

      // Pill Label: flow/cap (skip when edge.label === '')
      const labelText = edge.label !== undefined ? edge.label : `${edge.flow}/${edge.cap}`;
      if (labelText !== '') {
        const pillW = Math.max(42, labelText.length * 7.2 + 12);
        el(
          'rect',
          {
            x: midX - pillW / 2,
            y: midY - 10,
            width: pillW,
            height: 20,
            class: 'link-pill-bg',
          },
          g
        );
        const tEl = el('text', { x: midX, y: midY, class: 'link-pill-text' }, g);
        tEl.textContent = labelText;
      }

      // Packet streams for active forward edges
      if (kind !== 'off' && (edge.flow > 0 || kind === 'augment')) {
        const pktKind = kind === 'augment' ? 'augment' : kind === 'cut' ? 'cut' : 'req';
        const count = kind === 'augment' ? 3 : clamp(Math.ceil((edge.flow / Math.max(1, edge.cap)) * 3), 1, 3);
        activeFlows.push({
          pathEl: basePath,
          kind: pktKind,
          count,
          speed: kind === 'augment' ? 0.58 : 0.34,
        });
      }

      // Residual Back-Edge (v -> u) whenever flow > 0 and (showResidual or actively back-augmenting)
      const isBackAug = edge.backAugment === true;
      if (edge.flow > 0 && (this.showResidual || isBackAug) && kind !== 'off') {
        const backCurve = curve >= 0 ? -38 : 38;
        const backGeom = this._edgeGeometry(b, a, backCurve);
        const bg = el(
          'g',
          {
            class: 'link-group',
            'data-kind': isBackAug ? 'back-augment' : 'back',
          },
          this.gBackLinks
        );
        const backPath = el(
          'path',
          {
            d: backGeom.d,
            class: 'link-path',
            'marker-end': 'url(#arrow-back)',
          },
          bg
        );
        const bText = `↩ ${edge.flow}`;
        const bw = bText.length * 7 + 12;
        el(
          'rect',
          {
            x: backGeom.midX - bw / 2,
            y: backGeom.midY - 9,
            width: bw,
            height: 18,
            class: 'link-pill-bg',
          },
          bg
        );
        const bt = el('text', { x: backGeom.midX, y: backGeom.midY, class: 'link-pill-text' }, bg);
        bt.textContent = bText;

        if (isBackAug) {
          activeFlows.push({
            pathEl: backPath,
            kind: 'back',
            count: 3,
            speed: 0.56,
          });
        }
      }
    }

    // 3. Nodes
    for (const node of scene.nodes) {
      const prev = prevNodes.get(node.id);
      const liftY = node.lift ? -node.lift * 12 : 0;
      const g = el(
        'g',
        {
          class: 'node-group',
          'data-state': node.state || 'idle',
          'data-id': node.id,
          transform: `translate(${node.x}, ${node.y + liftY})`,
        },
        this.gNodes
      );

      if (this.onNodeClick) {
        g.style.cursor = 'pointer';
        g.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.onNodeClick(node.id, ev);
        });
      }

      // Spot ring when newly highlighted/discovered
      if (node.spot || (prev && prev.state !== node.state && (node.state === 'active' || node.state === 'visited'))) {
        el('circle', { cx: 0, cy: 0, r: 28, class: 'spot-ring' }, g);
      }

      // Selection ring when picked as source in "+ Cạnh" mode
      if (node.selected) {
        el('circle', {
          cx: 0,
          cy: 0,
          r: 30,
          fill: 'none',
          stroke: 'var(--violet-2)',
          'stroke-width': 2.6,
          'stroke-dasharray': '5 3',
        }, g);
      }

      // Hard offset shadow (tactile paper card look)
      if (node.shape === 'box') {
        const w = node.w || Math.max(76, (node.label || '').length * 8.2 + 24);
        const h = node.h || 38;
        el('rect', { x: -w / 2 + 2.5, y: -h / 2 + 3.5, width: w, height: h, rx: 8, class: 'node-shadow' }, g);
        el('rect', { x: -w / 2, y: -h / 2, width: w, height: h, rx: 8, class: 'node-body' }, g);
      } else {
        el('circle', { cx: 2.5, cy: 3.5, r: 24, class: 'node-shadow' }, g);
        el('circle', { cx: 0, cy: 0, r: 24, class: 'node-body' }, g);
      }

      const lbl = el('text', { x: 0, y: 0, class: 'node-label' }, g);
      lbl.textContent = node.label;

      if (node.sub) {
        const subY = node.shape === 'box' ? (node.h || 38) / 2 + 14 : 38;
        const sub = el('text', { x: 0, y: subY, class: 'node-sub' }, g);
        sub.textContent = node.sub;
      }

      // Optional Badge (BFS dist, height, excess, potential, buffer size, high-key)
      if (node.badge !== undefined && node.badge !== null && node.badge !== '') {
        const bText = String(node.badge);
        const bw = Math.max(24, bText.length * 6.5 + 10);
        const bx = node.shape === 'box' ? (node.w || Math.max(76, (node.label || '').length * 8.2 + 24)) / 2 - bw + 6 : 12;
        const by = node.shape === 'box' ? -(node.h || 38) / 2 - 12 : -30;
        el(
          'rect',
          {
            x: bx,
            y: by,
            width: bw,
            height: 17,
            rx: 5,
            class: 'node-badge-bg',
          },
          g
        );
        const bt = el('text', { x: bx + bw / 2, y: by + 8.5, class: 'node-badge-text' }, g);
        bt.textContent = bText;
      }
    }

    // 4. Spawn continuous packet particles
    for (const f of activeFlows) {
      const len = f.pathEl.getTotalLength();
      if (len < 10) continue;
      for (let i = 0; i < f.count; i++) {
        const circle = el(
          'circle',
          {
            r: f.kind === 'augment' || f.kind === 'back' ? 4.4 : 3.5,
            class: `pkt pkt--${f.kind}`,
          },
          this.gPackets
        );
        this.packets.push({
          el: circle,
          pathEl: f.pathEl,
          len,
          t: i / f.count,
          speed: f.speed,
        });
      }
    }

    // 5. Auto-fit camera unless user manually panned/zoomed
    if (!this.userMoved) {
      const target = this._computeBounds(scene);
      if (animateCam) this._animateCamTo(target, 420);
      else this._setView(target);
    }
  }

  _nodeTrimDist(node, ux, uy, extra = 0) {
    if (node.shape !== 'box') return 27 + extra;
    const hw = (node.w || Math.max(76, (node.label || '').length * 8.2 + 24)) / 2 + 3 + extra;
    const hh = (node.h || 38) / 2 + 3 + extra;
    const tx = Math.abs(ux) > 1e-4 ? hw / Math.abs(ux) : 1e9;
    const ty = Math.abs(uy) > 1e-4 ? hh / Math.abs(uy) : 1e9;
    return Math.min(tx, ty);
  }

  _edgeGeometry(a, b, curve = 0) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const nx = -uy;
    const ny = ux;

    if (Math.abs(curve) < 1) {
      const r1 = this._nodeTrimDist(a, ux, uy, 0);
      const r2 = this._nodeTrimDist(b, -ux, -uy, 4);
      const x1 = a.x + ux * r1;
      const y1 = a.y + uy * r1;
      const x2 = b.x - ux * r2;
      const y2 = b.y - uy * r2;
      return {
        d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`,
        midX: (x1 + x2) / 2,
        midY: (y1 + y2) / 2,
      };
    }

    const cx = (a.x + b.x) / 2 + nx * curve;
    const cy = (a.y + b.y) / 2 + ny * curve;

    const t1x = cx - a.x;
    const t1y = cy - a.y;
    const t1d = Math.hypot(t1x, t1y) || 1;
    const r1 = this._nodeTrimDist(a, t1x / t1d, t1y / t1d, 0);
    const x1 = a.x + (t1x / t1d) * r1;
    const y1 = a.y + (t1y / t1d) * r1;

    const t2x = cx - b.x;
    const t2y = cy - b.y;
    const t2d = Math.hypot(t2x, t2y) || 1;
    const r2 = this._nodeTrimDist(b, t2x / t2d, t2y / t2d, 4);
    const x2 = b.x + (t2x / t2d) * r2;
    const y2 = b.y + (t2y / t2d) * r2;

    const midX = 0.25 * x1 + 0.5 * cx + 0.25 * x2;
    const midY = 0.25 * y1 + 0.5 * cy + 0.25 * y2;

    return {
      d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`,
      midX,
      midY,
    };
  }

  _computeBounds(scene) {
    const halfW = (n) => (n.shape === 'box' ? (n.w || Math.max(76, (n.label || '').length * 8.2 + 24)) / 2 : 28);
    const minX = Math.min(...scene.nodes.map((n) => n.x - halfW(n))) - 70;
    const maxX = Math.max(...scene.nodes.map((n) => n.x + halfW(n))) + 70;
    const minY = Math.min(...scene.nodes.map((n) => n.y)) - 85;
    const maxY = Math.max(...scene.nodes.map((n) => n.y)) + 85;
    return {
      x: minX,
      y: minY,
      w: Math.max(360, maxX - minX),
      h: Math.max(240, maxY - minY),
    };
  }

  _setView(v) {
    this.view = { ...v };
    this.svg.setAttribute('viewBox', `${v.x.toFixed(1)} ${v.y.toFixed(1)} ${v.w.toFixed(1)} ${v.h.toFixed(1)}`);
  }

  _animateCamTo(target, dur = 400) {
    this.camAnim = {
      from: { ...this.view },
      to: target,
      start: performance.now(),
      dur,
    };
  }

  _clientToSvg(clientX, clientY, round = true) {
    const pt = this.svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const ctm = this.svg.getScreenCTM();
    if (!ctm) return { x: 350, y: 200 };
    const out = pt.matrixTransform(ctm.inverse());
    return round
      ? { x: Math.round(out.x), y: Math.round(out.y) }
      : { x: Number(out.x.toFixed(1)), y: Number(out.y.toFixed(1)) };
  }

  _bindGestures() {
    let dragging = false;
    let dragPointerId = null;
    let moved = false;
    let sx = 0;
    let sy = 0;
    let startView = null;
    let drawing = null; // { stroke }
    let erasing = null; // Stroke[] erased in current pointer gesture
    let drawPointerId = null;
    let drawPointerType = null;
    let activePenId = null;
    const activeTouchPointers = new Map(); // touch pointerId -> { x, y }
    let pinch = null; // { startDist, startView, startSvgMid }

    const capturePointer = (id) => {
      try {
        this.host.setPointerCapture(id);
      } catch {
        // Ignore if pointer cannot be captured
      }
    };

    const discardDrawing = () => {
      if (!drawing) return;
      const idx = this.strokes.indexOf(drawing);
      if (idx >= 0) this.strokes.splice(idx, 1);
      drawing.el.remove();
      const lastAct = this.drawHistory[this.drawHistory.length - 1];
      if (lastAct && lastAct.type === 'add' && lastAct.stroke === drawing) {
        this.drawHistory.pop();
      }
      drawing = null;
      drawPointerId = null;
      drawPointerType = null;
      if (this.onDrawChange) this.onDrawChange(this.strokes.length, this.drawHistory.length);
    };

    const startPinch = () => {
      if (activePenId !== null) return;
      if (drawing) {
        if (drawing.pts.length <= 4) {
          discardDrawing();
        } else {
          drawing = null;
          drawPointerId = null;
          drawPointerType = null;
          if (this.onDrawChange) this.onDrawChange(this.strokes.length, this.drawHistory.length);
        }
      }
      if (erasing) {
        if (erasing.length) this.drawHistory.push({ type: 'erase', strokes: erasing });
        erasing = null;
        drawPointerId = null;
        drawPointerType = null;
        if (this.onDrawChange) this.onDrawChange(this.strokes.length, this.drawHistory.length);
      }
      dragging = false;
      dragPointerId = null;
      moved = true;
      this.host.classList.remove('is-dragging');

      const entries = [...activeTouchPointers.entries()];
      if (entries.length < 2) return;
      const [[id1, p1], [id2, p2]] = entries;
      capturePointer(id1);
      capturePointer(id2);
      const startDist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;
      this.camAnim = null;
      this.userMoved = true;
      pinch = {
        startDist,
        startView: { ...this.view },
        startSvgMid: this._clientToSvg(midX, midY, false),
      };
    };

    const distToSegSq = (px, py, ax, ay, bx, by) => {
      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq ? clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1) : 0;
      const cx = ax + t * dx;
      const cy = ay + t * dy;
      return (px - cx) * (px - cx) + (py - cy) * (py - cy);
    };

    const eraseAt = (pt) => {
      for (let i = this.strokes.length - 1; i >= 0; i--) {
        const s = this.strokes[i];
        const rSq = s.hitR * s.hitR;
        let hit = false;
        const pts = s.pts;
        if (pts.length === 1) {
          hit = (pt.x - pts[0].x) ** 2 + (pt.y - pts[0].y) ** 2 <= rSq;
        } else {
          for (let j = 0; j < pts.length - 1; j++) {
            if (distToSegSq(pt.x, pt.y, pts[j].x, pts[j].y, pts[j + 1].x, pts[j + 1].y) <= rSq) {
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          this.strokes.splice(i, 1);
          s.el.remove();
          erasing.push(s);
          if (this.onDrawChange) this.onDrawChange(this.strokes.length, this.drawHistory.length + 1);
        }
      }
    };

    const buildSmoothPath = (pts) => {
      if (pts.length === 1) {
        const p = pts[0];
        return `M ${p.x} ${p.y} L ${(p.x + 0.1).toFixed(1)} ${p.y}`;
      }
      let d = `M ${pts[0].x} ${pts[0].y}`;
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = ((pts[i].x + pts[i + 1].x) / 2).toFixed(1);
        const my = ((pts[i].y + pts[i + 1].y) / 2).toFixed(1);
        d += ` Q ${pts[i].x} ${pts[i].y} ${mx} ${my}`;
      }
      const last = pts[pts.length - 1];
      return `${d} L ${last.x} ${last.y}`;
    };

    this.host.addEventListener(
      'touchstart',
      (e) => {
        if (this.drawMode) e.preventDefault();
      },
      { passive: false }
    );

    const beginDrawOrErase = (e) => {
      e.preventDefault();
      const pt = this._clientToSvg(e.clientX, e.clientY, false);
      drawPointerId = e.pointerId;
      drawPointerType = e.pointerType;
      if (this.drawEraser) {
        erasing = [];
        eraseAt(pt);
        capturePointer(e.pointerId);
        return;
      }
      const penSizes = [2, 3.5, 6, 10];
      const hlSizes = [10, 16, 24, 34];
      const idx = clamp((this.drawSize || 2) - 1, 0, 3);
      const strokeWidth = this.drawHighlight ? hlSizes[idx] : penSizes[idx];
      const pathEl = el(
        'path',
        {
          d: buildSmoothPath([pt]),
          fill: 'none',
          stroke: this.drawColor,
          'stroke-width': strokeWidth,
          'stroke-opacity': this.drawHighlight ? 0.36 : 0.92,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        },
        this.gDraw
      );
      const stroke = { el: pathEl, pts: [pt], hitR: strokeWidth / 2 + 11 };
      drawing = stroke;
      this.strokes.push(stroke);
      this.drawHistory.push({ type: 'add', stroke });
      capturePointer(e.pointerId);
    };

    this.host.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      // Apple Pencil / Stylus priority with automatic palm rejection
      if (e.pointerType === 'pen') {
        activePenId = e.pointerId;
        this.setPencilOnly(true);

        // Cancel any accidental palm touch stroke, pan, or pinch
        if (drawing && drawPointerType === 'touch') discardDrawing();
        if (erasing && drawPointerType === 'touch') {
          erasing = null;
          drawPointerId = null;
          drawPointerType = null;
        }
        pinch = null;
        dragging = false;
        dragPointerId = null;
        this.host.classList.remove('is-dragging');

        if (this.drawMode) {
          beginDrawOrErase(e);
          return;
        }
        if (e.target.closest('.link-group.is-clickable') || e.target.closest('.node-group')) return;
        dragging = true;
        dragPointerId = e.pointerId;
        moved = false;
        sx = e.clientX;
        sy = e.clientY;
        startView = { ...this.view };
        this.host.classList.add('is-dragging');
        capturePointer(e.pointerId);
        return;
      }

      if (e.pointerType === 'touch') {
        activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        // Ignore palm / finger touches completely while Apple Pencil is active
        if (activePenId !== null) return;

        if (activeTouchPointers.size === 2) {
          e.preventDefault();
          startPinch();
          return;
        }
        if (activeTouchPointers.size > 2) return;

        // In drawMode: only draw with finger when pencilOnly is OFF;
        // when pencilOnly is ON, finger pans the canvas while Apple Pencil draws.
        if (this.drawMode && !this.pencilOnly) {
          beginDrawOrErase(e);
          return;
        }
        if (!this.drawMode && (e.target.closest('.link-group.is-clickable') || e.target.closest('.node-group'))) {
          return;
        }
        dragging = true;
        dragPointerId = e.pointerId;
        moved = false;
        sx = e.clientX;
        sy = e.clientY;
        startView = { ...this.view };
        this.host.classList.add('is-dragging');
        capturePointer(e.pointerId);
        return;
      }

      // Mouse pointer
      if (this.drawMode) {
        beginDrawOrErase(e);
        return;
      }
      if (e.target.closest('.link-group.is-clickable') || e.target.closest('.node-group')) return;
      dragging = true;
      dragPointerId = e.pointerId;
      moved = false;
      sx = e.clientX;
      sy = e.clientY;
      startView = { ...this.view };
      this.host.classList.add('is-dragging');
      capturePointer(e.pointerId);
    });

    this.host.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch' && activeTouchPointers.has(e.pointerId)) {
        activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (pinch && activePenId === null && activeTouchPointers.size >= 2) {
        e.preventDefault();
        const [p1, p2] = [...activeTouchPointers.values()];
        const curDist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const curMidX = (p1.x + p2.x) / 2;
        const curMidY = (p1.y + p2.y) / 2;
        const base = pinch.startView;
        const minF = Math.min(1, Math.max(240 / base.w, 180 / base.h));
        const maxF = Math.max(1, Math.min(1800 / base.w, 1300 / base.h));
        const f = clamp(pinch.startDist / curDist, minF, maxF);
        const nw = base.w * f;
        const nh = base.h * f;
        const rect = this.host.getBoundingClientRect();
        const newScale = Math.max(nw / Math.max(1, rect.width), nh / Math.max(1, rect.height));
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        this.camAnim = null;
        this.userMoved = true;
        this._setView({
          x: pinch.startSvgMid.x - nw / 2 - (curMidX - cx) * newScale,
          y: pinch.startSvgMid.y - nh / 2 - (curMidY - cy) * newScale,
          w: nw,
          h: nh,
        });
        return;
      }
      if (erasing) {
        if (e.pointerId !== drawPointerId) return;
        eraseAt(this._clientToSvg(e.clientX, e.clientY, false));
        return;
      }
      if (drawing) {
        if (e.pointerId !== drawPointerId) return;
        const pt = this._clientToSvg(e.clientX, e.clientY, false);
        const prev = drawing.pts[drawing.pts.length - 1];
        if (Math.hypot(pt.x - prev.x, pt.y - prev.y) < 1.5) return;
        drawing.pts.push(pt);
        drawing.el.setAttribute('d', buildSmoothPath(drawing.pts));
        return;
      }
      if (activePenId !== null && e.pointerId !== activePenId) return;
      if (!dragging || !startView || e.pointerId !== dragPointerId) return;
      if (Math.hypot(e.clientX - sx, e.clientY - sy) > 4) moved = true;
      if (!moved) return;
      const rect = this.host.getBoundingClientRect();
      const scaleX = startView.w / Math.max(1, rect.width);
      const scaleY = startView.h / Math.max(1, rect.height);
      const scale = Math.max(scaleX, scaleY);
      this.camAnim = null;
      this.userMoved = true;
      this._setView({
        x: startView.x - (e.clientX - sx) * scale,
        y: startView.y - (e.clientY - sy) * scale,
        w: startView.w,
        h: startView.h,
      });
    });

    const endDrag = (e) => {
      if (e.pointerType === 'pen' && e.pointerId === activePenId) {
        activePenId = null;
      }
      if (e.pointerType === 'touch') {
        activeTouchPointers.delete(e.pointerId);
      }

      if (pinch) {
        if (activeTouchPointers.size >= 2 && activePenId === null) {
          startPinch();
          return;
        }
        pinch = null;
        if (activeTouchPointers.size === 1 && activePenId === null && (!this.drawMode || this.pencilOnly)) {
          const [[remId, rem]] = activeTouchPointers.entries();
          dragging = true;
          dragPointerId = remId;
          moved = true;
          sx = rem.x;
          sy = rem.y;
          startView = { ...this.view };
          this.host.classList.add('is-dragging');
        }
        return;
      }
      if (erasing && e.pointerId === drawPointerId) {
        if (erasing.length) this.drawHistory.push({ type: 'erase', strokes: erasing });
        erasing = null;
        drawPointerId = null;
        drawPointerType = null;
        if (this.onDrawChange) this.onDrawChange(this.strokes.length, this.drawHistory.length);
        return;
      }
      if (drawing && e.pointerId === drawPointerId) {
        drawing = null;
        drawPointerId = null;
        drawPointerType = null;
        if (this.onDrawChange) this.onDrawChange(this.strokes.length, this.drawHistory.length);
        return;
      }
      if (dragging && e.pointerId === dragPointerId) {
        if (!moved && !this.drawMode && this.onCanvasClick && e.type === 'pointerup') {
          const pt = this._clientToSvg(e.clientX, e.clientY);
          this.onCanvasClick(pt.x, pt.y, e);
        }
        dragging = false;
        dragPointerId = null;
        this.host.classList.remove('is-dragging');
      }
    };
    this.host.addEventListener('pointerup', endDrag);
    this.host.addEventListener('pointercancel', endDrag);

    this.host.addEventListener(
      'gesturestart',
      (e) => {
        e.preventDefault();
      },
      { passive: false }
    );

    this.host.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 1.1 : 0.9;
        this.zoomBy(factor, e.clientX, e.clientY);
      },
      { passive: false }
    );
  }

  _loop(now) {
    const dt = Math.min(0.05, (now - this.lastTime) / 1000);
    this.lastTime = now;

    if (this.camAnim) {
      const p = clamp((now - this.camAnim.start) / this.camAnim.dur, 0, 1);
      const k = easeInOut(p);
      this._setView({
        x: lerp(this.camAnim.from.x, this.camAnim.to.x, k),
        y: lerp(this.camAnim.from.y, this.camAnim.to.y, k),
        w: lerp(this.camAnim.from.w, this.camAnim.to.w, k),
        h: lerp(this.camAnim.from.h, this.camAnim.to.h, k),
      });
      if (p >= 1) this.camAnim = null;
    }

    if (!this.paused && this.packets.length) {
      for (const pkt of this.packets) {
        pkt.t = (pkt.t + dt * pkt.speed) % 1;
        const pt = pkt.pathEl.getPointAtLength(pkt.t * pkt.len);
        pkt.el.setAttribute('cx', pt.x.toFixed(1));
        pkt.el.setAttribute('cy', pt.y.toFixed(1));
      }
    }

    requestAnimationFrame(this._loop);
  }
}
