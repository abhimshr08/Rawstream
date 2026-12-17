/**
 * Double-sided 360° WebGL1 3D Cylindrical Carousel Renderer.
 * Renders a 6-card cylinder ring in painter's order (z back-to-front):
 * - Front-facing cards (0°, ±60°): crisp rounded-square poster artwork + baked title.
 * - Back-facing cards (±120°, 180°): flipped warm off-white card backs moving
 *   physically behind the posters as the cylinder rotates.
 */

const VS_SRC = `
  attribute vec3 aPos;
  attribute vec2 aUv;
  uniform mat4 uProj;
  uniform float uCamZ;
  varying vec2 vUv;
  varying float vDepth;
  void main() {
    vec4 viewPos = vec4(aPos.x, aPos.y, aPos.z - uCamZ, 1.0);
    gl_Position = uProj * viewPos;
    vUv = aUv;
    vDepth = aPos.z;
  }
`;

const FS_SRC = `
  precision mediump float;
  uniform sampler2D uTex;
  uniform float uShade;
  uniform float uAlpha;
  varying vec2 vUv;
  varying float vDepth;
  void main() {
    if (gl_FrontFacing) {
      vec4 col = texture2D(uTex, vUv);
      if (col.a < 0.02) discard;
      float light = mix(uShade, 1.0, clamp((vDepth + 0.25) / 1.4, 0.0, 1.0));
      gl_FragColor = vec4(col.rgb * light, col.a * uAlpha);
    } else {
      // Sample mirrored U for rounded silhouette mask + faint flipped artwork bleed
      vec4 flipped = texture2D(uTex, vec2(1.0 - vUv.x, vUv.y));
      if (flipped.a < 0.02) discard;
      // Crisp warm matte off-white card back matching ElevenLabs cylinder back-faces
      vec3 paper = vec3(0.988, 0.984, 0.974);
      vec3 tint = mix(paper, flipped.rgb, 0.05);
      float backLight = mix(0.96, 1.0, clamp((vDepth + 1.2) / 1.2, 0.0, 1.0));
      gl_FragColor = vec4(tint * backLight, flipped.a * 0.98 * uAlpha);
    }
  }
`;

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(s) || 'Shader compile error');
  }
  return s;
}

function makePerspective(fovRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function paintPosterCanvas(canvas, { title, img, fallbackColors, isCenter }) {
  const size = 1024;
  if (canvas.width !== size || canvas.height !== size) {
    canvas.width = size;
    canvas.height = size;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  ctx.save();
  roundRectPath(ctx, 4, 4, size - 8, size - 8, 64);
  ctx.clip();

  const grad = ctx.createLinearGradient(0, 0, size, size);
  grad.addColorStop(0, fallbackColors[0]);
  grad.addColorStop(1, fallbackColors[1]);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  if (img && img.complete && img.naturalWidth > 0) {
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const scale = Math.max(size / iw, size / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
  } else {
    // Subtle cinema film-frame emblem so posterless titles still feel cohesive
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(size / 2, size * 0.42, 118, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(size / 2 - 34, size * 0.42 - 44);
    ctx.lineTo(size / 2 + 54, size * 0.42);
    ctx.lineTo(size / 2 - 34, size * 0.42 + 44);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.fill();
    ctx.restore();
  }

  const scrim = ctx.createLinearGradient(0, size * 0.44, 0, size);
  scrim.addColorStop(0, 'rgba(10, 14, 28, 0)');
  scrim.addColorStop(0.55, 'rgba(10, 14, 28, 0.36)');
  scrim.addColorStop(1, 'rgba(10, 14, 28, 0.88)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  ctx.lineWidth = 4;
  roundRectPath(ctx, 6, 6, size - 12, size - 12, 62);
  ctx.stroke();

  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'bottom';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 4;

  const fontSize = title.length > 22 ? 62 : (title.length > 14 ? 74 : 84);
  ctx.font = `700 ${fontSize}px "Instrument Sans", system-ui, -apple-system, sans-serif`;

  const maxWidth = size - 120;
  const words = (title || 'Untitled').split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width <= maxWidth) {
      line = test;
    } else {
      if (line) lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  const visibleLines = lines.slice(-3);

  const bottomPad = isCenter ? 225 : 88;
  const lineHeight = fontSize * 1.12;
  visibleLines.forEach((ln, idx) => {
    const y = size - bottomPad - (visibleLines.length - 1 - idx) * lineHeight;
    ctx.fillText(ln, 64, y, maxWidth);
  });

  ctx.restore();
  return canvas;
}

export function createCylinderEngine(canvas) {
  const gl = canvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: false });
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VS_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_SRC);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;

  const aPos = gl.getAttribLocation(prog, 'aPos');
  const aUv = gl.getAttribLocation(prog, 'aUv');
  const uProj = gl.getUniformLocation(prog, 'uProj');
  const uCamZ = gl.getUniformLocation(prog, 'uCamZ');
  const uTex = gl.getUniformLocation(prog, 'uTex');
  const uShade = gl.getUniformLocation(prog, 'uShade');
  const uAlpha = gl.getUniformLocation(prog, 'uAlpha');

  const vbo = gl.createBuffer();
  const textures = new Map();

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  // Render both front and back faces so cards wrapping past ±90° show their off-white flipped backs
  gl.disable(gl.CULL_FACE);

  const SEGS = 36;
  const vertBuf = new Float32Array((SEGS + 1) * 2 * 5);

  function uploadTexture(key, sourceCanvas) {
    let tex = textures.get(key);
    if (!tex) {
      tex = gl.createTexture();
      textures.set(key, tex);
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
    return tex;
  }

  function renderFrame({ width, height, radius, camZ, fovDeg, cardArc, cardHeight, slotAngle, scrollPos, cards, openProgress = 0, openingIdx = -1 }) {
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(prog);
    const proj = makePerspective((fovDeg * Math.PI) / 180, width / Math.max(1, height), 0.1, 20);
    gl.uniformMatrix4fv(uProj, false, proj);
    gl.uniform1f(uCamZ, camZ);
    gl.uniform1i(uTex, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(aUv);
    gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 20, 12);

    const n = cards.length;
    if (n === 0) return { hitBoxes: [], leftArrowPct: 0.25, rightArrowPct: 0.75 };

    // Populate a full 6-slot 360° ring (60° spacing) so there are always
    // 3 front posters (0°, ±60°) AND back-facing off-white flipped cards (±120°, 180°)
    const RING_SLOTS = 6;
    const baseIdx = Math.round(scrollPos);
    const frac = scrollPos - baseIdx;
    const drawList = [];

    for (let s = -2; s <= 3; s += 1) {
      const slotPos = s - frac;
      // Wrap relative slot smoothly into (-3, +3]
      let wrapped = slotPos;
      while (wrapped > 3) wrapped -= RING_SLOTS;
      while (wrapped <= -3) wrapped += RING_SLOTS;

      const angle = wrapped * slotAngle;
      const itemIdx = (((baseIdx + s) % n) + n) % n;
      drawList.push({
        itemIdx,
        delta: wrapped,
        angle,
        depth: Math.cos(angle),
      });
    }

    // Painter's order: farthest back-facing cards first (-cos), front-center last (+cos)
    drawList.sort((a, b) => a.depth - b.depth);

    const halfH = cardHeight / 2;
    const hitBoxes = [];

    const projectX = (a) => {
      const x = radius * Math.sin(a);
      const z = radius * Math.cos(a);
      const viewZ = camZ - z;
      const ndcX = (x * proj[0]) / viewZ;
      return (ndcX * 0.5 + 0.5);
    };

    const clampedOpen = Math.max(0, Math.min(1, openProgress));
    const openEase = clampedOpen <= 0 ? 0 : 1 - Math.pow(1 - clampedOpen, 3);
    const sideFade = clampedOpen <= 0 ? 1 : Math.max(0, 1 - clampedOpen / 0.55);

    for (const slot of drawList) {
      const tex = textures.get(slot.itemIdx);
      if (!tex) continue;

      const isOpeningCenter = clampedOpen > 0 && (
        openingIdx >= 0
          ? slot.itemIdx === openingIdx && Math.abs(slot.delta) < 0.5
          : Math.abs(slot.delta) < 0.35
      );
      const alpha = isOpeningCenter ? 1 : sideFade;
      if (alpha <= 0.01) continue;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const baseShade = Math.abs(slot.delta) < 0.25 ? 0.97 : 0.88;
      gl.uniform1f(uShade, isOpeningCenter ? baseShade + (1.0 - baseShade) * openEase : baseShade);
      gl.uniform1f(uAlpha, alpha);

      const angleShift = (!isOpeningCenter && openEase > 0)
        ? Math.sign(slot.angle || 1) * 0.16 * openEase
        : 0;
      const startA = slot.angle + angleShift - cardArc / 2;
      const endA = slot.angle + angleShift + cardArc / 2;
      const arcLen = radius * cardArc;
      const flatW = arcLen * 1.24;
      const flatHalfH = halfH * 1.06;
      const curHalfH = isOpeningCenter ? halfH + (flatHalfH - halfH) * openEase : halfH;
      const zFlat = radius + 0.38;

      let ptr = 0;
      for (let seg = 0; seg <= SEGS; seg += 1) {
        const u = seg / SEGS;
        const a = startA + u * (endA - startA);
        const xCyl = radius * Math.sin(a);
        const zCyl = radius * Math.cos(a);
        const xFlat = (u - 0.5) * flatW;
        const x = isOpeningCenter ? xCyl + (xFlat - xCyl) * openEase : xCyl;
        const z = isOpeningCenter ? zCyl + (zFlat - zCyl) * openEase : zCyl;

        // Top vertex (v = 0)
        vertBuf[ptr++] = x;
        vertBuf[ptr++] = curHalfH;
        vertBuf[ptr++] = z;
        vertBuf[ptr++] = u;
        vertBuf[ptr++] = 0;

        // Bottom vertex (v = 1)
        vertBuf[ptr++] = x;
        vertBuf[ptr++] = -curHalfH;
        vertBuf[ptr++] = z;
        vertBuf[ptr++] = u;
        vertBuf[ptr++] = 1;
      }

      gl.bufferData(gl.ARRAY_BUFFER, vertBuf, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, (SEGS + 1) * 2);

      // Only register front-hemisphere cards as interactive hit targets
      if (Math.abs(slot.delta) <= 1.25) {
        const x0 = projectX(startA);
        const x1 = projectX(endA);
        hitBoxes.push({
          idx: slot.itemIdx,
          delta: slot.delta,
          minX: Math.min(x0, x1),
          maxX: Math.max(x0, x1),
        });
      }
    }

    // Exact midpoints between center card and left/right front cards on any screen aspect ratio
    const leftEdgeCenter = projectX(-cardArc / 2);
    const rightEdgeCenter = projectX(cardArc / 2);
    const innerEdgeLeft = projectX(-slotAngle + cardArc / 2);
    const innerEdgeRight = projectX(slotAngle - cardArc / 2);

    const leftArrowPct = (innerEdgeLeft + leftEdgeCenter) / 2;
    const rightArrowPct = (rightEdgeCenter + innerEdgeRight) / 2;

    return { hitBoxes, leftArrowPct, rightArrowPct };
  }

  function destroy() {
    for (const tex of textures.values()) gl.deleteTexture(tex);
    textures.clear();
    gl.deleteBuffer(vbo);
    gl.deleteProgram(prog);
  }

  return { uploadTexture, renderFrame, destroy };
}
