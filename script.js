// script.js
document.addEventListener('DOMContentLoaded', () => {
  const video = document.getElementById('video');
  const drawCanvas = document.getElementById('draw');
  const overlayCanvas = document.getElementById('overlay');
  const drawCtx = drawCanvas.getContext('2d');
  const octx = overlayCanvas.getContext('2d');

  const clearBtn = document.getElementById('clearBtn');
  const toggleBtn = document.getElementById('toggleBtn');
  const undoBtn = document.getElementById('undoBtn');
  const redoBtn = document.getElementById('redoBtn');
  const saveBtn = document.getElementById('saveBtn');
  const eraserBtn = document.getElementById('eraserBtn');

  const penStateEl = document.getElementById('penState');
  const modeStateEl = document.getElementById('modeState');
  const colorEl = document.getElementById('color');
  const widthEl = document.getElementById('width');
  const smoothEl = document.getElementById('smooth');
  const debugToggle = document.getElementById('debugToggle');
  const fpsEl = document.getElementById('fps');

  let running = true;

  // Stroke state
  let penDown = false;
  let lastPoint = null;
  let smoothPoint = null;

  // Latch states
  let drawActive = false;   // caneta ON
  let eraseActive = false;  // borracha ON
  let mode = 'draw';

  // Debounce / single-fire per gesture
  let gestureCandidate = 'none';
  let gestureSince = 0;

  // dispara apenas 1x por gesto sustentado
  let firedGesture = null;
  let noneSince = 0;
  const REARM_NONE_MS = 180;

  // Hold por gesto (punho mais estável)
  const HOLD_DEFAULT_MS = 260;
  const HOLD_FIST_MS = 650;

  // Novo: gesto transitório (levantar caneta) — dois dedos “V”
  const HOLD_LIFT_MS = 120; // bem curto só pra evitar tremedeira
  let liftCandidate = false;
  let liftSince = 0;

  // Undo/Redo snapshots
  const undoStack = [];
  const redoStack = [];
  const MAX_HISTORY = 25;

  // FPS
  let lastTS = performance.now();
  let frames = 0;

  function safeGetImageData() {
    try {
      if (!drawCanvas.width || !drawCanvas.height) return null;
      return drawCtx.getImageData(0, 0, drawCanvas.width, drawCanvas.height);
    } catch {
      return null;
    }
  }

  function pushUndoSnapshot() {
    const img = safeGetImageData();
    if (!img) return;
    undoStack.push(img);
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack.length = 0;
  }

  function undo() {
    const prev = undoStack.pop();
    if (!prev) return;
    const current = safeGetImageData();
    if (current) redoStack.push(current);
    drawCtx.putImageData(prev, 0, 0);
    resetStroke();
  }

  function redo() {
    const next = redoStack.pop();
    if (!next) return;
    const current = safeGetImageData();
    if (current) undoStack.push(current);
    drawCtx.putImageData(next, 0, 0);
    resetStroke();
  }

  function resetStroke() {
    penDown = false;
    lastPoint = null;
    smoothPoint = null;
  }

  function resizeCanvases() {
    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;

    const img = safeGetImageData();
    drawCanvas.width = w; drawCanvas.height = h;
    overlayCanvas.width = w; overlayCanvas.height = h;
    if (img) drawCtx.putImageData(img, 0, 0);
  }

  function setPenUI(isOn) {
    penStateEl.textContent = isOn ? 'ON' : 'OFF';
    penStateEl.classList.toggle('on', isOn);
    penStateEl.classList.toggle('off', !isOn);
  }

  function setModeUI(m) {
    const isErase = (m === 'erase');
    modeStateEl.textContent = isErase ? 'BORRACHA' : 'DESENHO';
    modeStateEl.classList.toggle('on', isErase);
    modeStateEl.classList.toggle('off', !isErase);
    eraserBtn.style.borderColor = isErase ? '#ef4444' : '#243244';
  }

  function downloadPNG() {
    drawCanvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `desenho_${new Date().toISOString().replace(/[:.]/g,'-')}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }, 'image/png', 1.0);
  }

  // Coordenadas (sem inverter aqui — você já resolveu o espelhado corretamente)
  function toPx(lm) {
    const x = lm.x * drawCanvas.width;
    const y = lm.y * drawCanvas.height;
    return { x, y };
  }

  // Suavização EMA
  function smooth(p) {
    const a = Number(smoothEl.value);
    if (!smoothPoint) {
      smoothPoint = { ...p };
      return { ...smoothPoint };
    }
    smoothPoint.x = a * smoothPoint.x + (1 - a) * p.x;
    smoothPoint.y = a * smoothPoint.y + (1 - a) * p.y;
    return { ...smoothPoint };
  }

  function drawLine(from, to, isEraser) {
    drawCtx.save();

    if (isEraser) {
      drawCtx.globalCompositeOperation = 'destination-out';
      drawCtx.strokeStyle = 'rgba(0,0,0,1)';
      drawCtx.lineWidth = Number(widthEl.value) * 1.6;
    } else {
      drawCtx.globalCompositeOperation = 'source-over';
      drawCtx.strokeStyle = colorEl.value;
      drawCtx.lineWidth = Number(widthEl.value);
    }

    drawCtx.lineCap = 'round';
    drawCtx.lineJoin = 'round';

    drawCtx.beginPath();
    drawCtx.moveTo(from.x, from.y);
    drawCtx.lineTo(to.x, to.y);
    drawCtx.stroke();
    drawCtx.restore();
  }

  // ----- Gestos -----
  // Para dedos (exceto polegar): estendido se TIP.y < PIP.y (y cresce para baixo)
  function fingerExtended(lm, tipIdx, pipIdx, margin = 0.02) {
    return lm[tipIdx].y < (lm[pipIdx].y - margin);
  }

  function thumbExtended(lm, handedLabel, margin = 0.02) {
    // usa lm.x cru (0..1)
    if (handedLabel === 'Left') return lm[4].x > (lm[3].x + margin);
    return lm[4].x < (lm[3].x - margin);
  }

  function isOpenHand(lm, handedLabel) {
    const i = fingerExtended(lm, 8, 6);
    const m = fingerExtended(lm, 12, 10);
    const r = fingerExtended(lm, 16, 14);
    const p = fingerExtended(lm, 20, 18);
    const t = thumbExtended(lm, handedLabel);
    return i && m && r && p && t;
  }

  function isFist(lm, handedLabel) {
    const i = fingerExtended(lm, 8, 6);
    const m = fingerExtended(lm, 12, 10);
    const r = fingerExtended(lm, 16, 14);
    const p = fingerExtended(lm, 20, 18);
    const t = thumbExtended(lm, handedLabel);
    return (!i && !m && !r && !p && !t);
  }

  // Indicador sozinho: toggle caneta
  function isIndexOnly(lm) {
    const indexUp = fingerExtended(lm, 8, 6);
    const midUp   = fingerExtended(lm, 12, 10);
    const ringUp  = fingerExtended(lm, 16, 14);
    const pinkUp  = fingerExtended(lm, 20, 18);
    return indexUp && !midUp && !ringUp && !pinkUp;
  }

  // Dois dedos (indicador + médio) = levantar caneta (transitório)
  function isVSign(lm) {
    const indexUp = fingerExtended(lm, 8, 6);
    const midUp   = fingerExtended(lm, 12, 10);
    const ringUp  = fingerExtended(lm, 16, 14);
    const pinkUp  = fingerExtended(lm, 20, 18);
    return indexUp && midUp && !ringUp && !pinkUp;
  }

  function resolveGesture(open, fist, indexOnly) {
    if (open) return 'open';
    if (fist) return 'fist';
    if (indexOnly) return 'index';
    return 'none';
  }

  function holdFor(gesture) {
    return gesture === 'fist' ? HOLD_FIST_MS : HOLD_DEFAULT_MS;
  }

  function stableGesture(gesture, now) {
    if (gesture !== gestureCandidate) {
      gestureCandidate = gesture;
      gestureSince = now;
      return null;
    }
    const need = holdFor(gestureCandidate);
    return (now - gestureSince) >= need ? gestureCandidate : null;
  }

  function applyActionOnce(stable, now) {
    // Rearm só depois de "none" por um tempinho
    if (gestureCandidate === 'none') {
      if (!noneSince) noneSince = now;
      if (now - noneSince >= REARM_NONE_MS) firedGesture = null;
      return false;
    } else {
      noneSince = 0;
    }

    if (!stable || stable === 'none') return false;
    if (stable === firedGesture) return false;

    const prevDraw = drawActive;
    const prevErase = eraseActive;

    if (stable === 'fist') {
      drawActive = false;
      eraseActive = false;
    }
    if (stable === 'open') {
      eraseActive = true;
      drawActive = false;
    }
    if (stable === 'index') {
      eraseActive = false;
      drawActive = !drawActive;
    }

    firedGesture = stable;

    const changed = (prevDraw !== drawActive) || (prevErase !== eraseActive);
    if (changed) resetStroke();
    return changed;
  }

  // Lift pen (V) com debounce curto
  function isLiftStable(vNow, now) {
    if (vNow !== liftCandidate) {
      liftCandidate = vNow;
      liftSince = now;
      return false;
    }
    if (!vNow) return false;
    return (now - liftSince) >= HOLD_LIFT_MS;
  }

  // ----- UI events -----
  clearBtn.addEventListener('click', () => {
    pushUndoSnapshot();
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
    resetStroke();
  });

  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);
  saveBtn.addEventListener('click', downloadPNG);

  toggleBtn.addEventListener('click', () => {
    running = !running;
    toggleBtn.textContent = running ? '⏸️ Pausar detecção' : '▶️ Retomar detecção';
    if (!running) {
      resetStroke();
      setPenUI(false);
      drawActive = false;
      eraseActive = false;
      mode = 'draw';
      setModeUI(mode);

      gestureCandidate = 'none';
      gestureSince = 0;
      firedGesture = null;
      noneSince = 0;

      liftCandidate = false;
      liftSince = 0;
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space') {
      e.preventDefault();
      toggleBtn.click();
    }

    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.key && e.key.toLowerCase() === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
    }

    if ((mod && e.key && e.key.toLowerCase() === 'y') || (mod && e.shiftKey && e.key && e.key.toLowerCase() === 'z')) {
      e.preventDefault();
      redo();
    }
  });

  // ----- MediaPipe init -----
  if (!window.Hands || !window.Camera) {
    alert('MediaPipe não carregou. Verifique sua conexão e tente recarregar a página.');
    return;
  }

  const hands = new window.Hands({
    locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
  });

  hands.setOptions({
    maxNumHands: 1,
    modelComplexity: 1,
    minDetectionConfidence: 0.6,
    minTrackingConfidence: 0.6,
  });

  hands.onResults((results) => {
    // FPS
    frames++;
    const now = performance.now();
    if (now - lastTS >= 500) {
      fpsEl.textContent = Math.round(frames * 1000 / (now - lastTS));
      frames = 0;
      lastTS = now;
    }

    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    if (!running) return;

    const hasHand = !!(results.multiHandLandmarks && results.multiHandLandmarks.length);
    if (!hasHand) {
      resetStroke();
      setPenUI(false);
      drawActive = false;
      eraseActive = false;
      mode = 'draw';
      setModeUI(mode);

      gestureCandidate = 'none';
      gestureSince = 0;
      firedGesture = null;
      noneSince = now;

      liftCandidate = false;
      liftSince = 0;
      return;
    }

    const lm = results.multiHandLandmarks[0];
    const handedLabel = results.multiHandedness?.[0]?.label || 'Right';

    const indexTipRawPx = toPx(lm[8]);
    const indexTipPx = smooth(indexTipRawPx);

    // gestos do frame
    const open = isOpenHand(lm, handedLabel);
    const fist = isFist(lm, handedLabel);
    const indexOnly = isIndexOnly(lm);
    const vNow = isVSign(lm);

    // 1) Se estiver fazendo V (levantar caneta), para de desenhar imediatamente
    const liftStable = isLiftStable(vNow, now);
    if (liftStable) {
      // levanta a caneta (não mexe nos latches)
      resetStroke();

      // atualiza UI mesmo assim
      mode = eraseActive ? 'erase' : 'draw';
      setModeUI(mode);
      setPenUI(false);

      // cursor/overlay
      if (!debugToggle.checked) {
        octx.beginPath();
        octx.arc(indexTipPx.x, indexTipPx.y, 10, 0, Math.PI * 2);
        octx.strokeStyle = 'rgba(250,204,21,.9)'; // amarelo = pen lift
        octx.lineWidth = 2;
        octx.stroke();
      } else {
        window.drawConnectors(octx, lm, window.HAND_CONNECTIONS, { lineWidth: 2 });
        window.drawLandmarks(octx, lm, { lineWidth: 1 });
      }
      return; // não desenha neste frame
    }

    // 2) Se começou a “entrar” em punho, PARA de desenhar já (evita rabisco ao desligar)
    if (fist) {
      resetStroke();
    }

    // 3) Latch actions (open/fist/index) com estabilidade
    const gestureNow = resolveGesture(open, fist, indexOnly);
    const stable = stableGesture(gestureNow, now);

    const prevPen = (eraseActive || drawActive);

    applyActionOnce(stable, now);

    // modo/pen via latch
    mode = eraseActive ? 'erase' : 'draw';
    setModeUI(mode);

    // penDown só se estiver ativo e não estiver em punho (mesmo antes do stable)
    const activeNow = (eraseActive || drawActive);
    penDown = activeNow && !fist;  // <- evita desenhar durante o punho
    setPenUI(penDown);

    // snapshot quando liga
    if (!prevPen && penDown) pushUndoSnapshot();

    // desenha/apaga
    if (penDown) {
      if (lastPoint) drawLine(lastPoint, indexTipPx, mode === 'erase');
      lastPoint = indexTipPx;
    } else {
      lastPoint = null;
      smoothPoint = null;
    }

    // overlay
    if (debugToggle.checked && window.drawConnectors && window.drawLandmarks) {
      window.drawConnectors(octx, lm, window.HAND_CONNECTIONS, { lineWidth: 2 });
      window.drawLandmarks(octx, lm, { lineWidth: 1 });
    } else {
      octx.beginPath();
      octx.arc(indexTipPx.x, indexTipPx.y, 10, 0, Math.PI * 2);
      octx.strokeStyle =
        (mode === 'erase') ? 'rgba(239,68,68,.9)' :
        (penDown) ? 'rgba(34,197,94,.9)' : 'rgba(96,165,250,.85)';
      octx.lineWidth = 2;
      octx.stroke();
    }
  });

  async function start() {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    video.srcObject = stream;

    await new Promise((res) => (video.onloadedmetadata = res));
    resizeCanvases();

    const camera = new window.Camera(video, {
      onFrame: async () => {
        if (running) await hands.send({ image: video });
      },
      width: video.videoWidth,
      height: video.videoHeight,
    });
    camera.start();

    window.addEventListener('resize', resizeCanvases);

    setPenUI(false);
    setModeUI('draw');
  }

  start().catch((e) => {
    console.error(e);
    alert('Erro ao iniciar webcam. Veja o console.');
  });
});
